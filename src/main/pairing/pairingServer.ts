import { EventEmitter } from 'node:events'
import http, { type IncomingMessage, type Server as HttpServer } from 'node:http'
import https, { type Server as HttpsServer } from 'node:https'
import { isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { app } from 'electron'
import WebSocket, { type RawData, WebSocketServer } from 'ws'
import {
  type CapabilitiesMessage,
  type DataFrameHeader,
  decodeBinaryFrame,
  MAX_BLOCK_BYTES,
  MAX_MESSAGE_SIZE_BYTES,
  type ProtocolMessage,
  validateMessage
} from '../../shared/protocol'
import { getOrCreateCertificate } from './cert'
import { DeviceStore } from './deviceStore'
import { PairingManager, type PairingSession } from './pairingManager'

export interface PairingServerOptions {
  host?: string
  port?: number
  useTls?: boolean
  deviceStore?: DeviceStore
  certStoragePath?: string
  deviceStoreStoragePath?: string
  allowLoopback?: boolean
  allowTestFallback?: boolean
}

export interface PairingServerEvents {
  'device-connected': (event: { address: string }) => void
  'device-paired': (event: { deviceId: string; name: string }) => void
  'device-authenticated': (event: { deviceId: string; name: string }) => void
  'device-disconnected': (event: { deviceId: string; reason?: string }) => void
  'auth-failed': (event: { reason: string; address?: string; deviceId?: string }) => void
  capabilities: (event: { deviceId: string; capabilities: CapabilitiesMessage }) => void
  'data-frame': (event: { deviceId: string; header: DataFrameHeader; payload: Uint8Array }) => void
  message: (event: { deviceId: string; message: ProtocolMessage }) => void
}

/**
 * Normalizes IPv4 and IPv4-mapped IPv6 strings into a standard IPv4 address.
 */
export function normalizeIp(rawIp: string): string {
  if (rawIp.startsWith('::ffff:')) {
    return rawIp.slice(7)
  }
  return rawIp
}

/**
 * Checks if an IP is within RFC 1918 private ranges, link-local, or loopback.
 * In production, loopback connections are rejected by default (allowLoopback = false).
 */
export function isPrivateOrLocalIp(ip: string, allowLoopback = false): boolean {
  const normalized = normalizeIp(ip)

  const isLoopback =
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === 'localhost' ||
    normalized.startsWith('127.')

  if (isLoopback) {
    return allowLoopback
  }

  const family = isIP(normalized)
  if (family !== 4) {
    return false
  }

  const parts = normalized.split('.').map(Number)
  if (parts.length !== 4 || parts.some((p) => isNaN(p) || p < 0 || p > 255)) {
    return false
  }

  const [b0, b1] = parts

  // 10.0.0.0/8 (10.0.0.0 - 10.255.255.255)
  if (b0 === 10) return true

  // 172.16.0.0/12 (172.16.0.0 - 172.31.255.255)
  if (b0 === 172 && b1 >= 16 && b1 <= 31) return true

  // 192.168.0.0/16 (192.168.0.0 - 192.168.255.255)
  if (b0 === 192 && b1 === 168) return true

  // 169.254.0.0/16 (Link-local)
  if (b0 === 169 && b1 === 254) return true

  return false
}

/**
 * Finds all active private IPv4 LAN addresses on this machine.
 * Filters out virtual adapters (vEthernet, docker, wsl, tailscale, tap, tun, vmnet, vbox)
 * and prioritizes physical adapters (Wi-Fi, Ethernet).
 */
export function getPrivateLanAddresses(): string[] {
  const result: string[] = []
  const all = networkInterfaces()
  const wifiMatches: string[] = []
  const ethernetMatches: string[] = []
  const otherMatches: string[] = []

  for (const [name, addrs] of Object.entries(all)) {
    if (!addrs) continue
    if (/vEthernet|docker|wsl|tailscale|tap|tun|vmnet|vbox|wireguard|zerotier|hamachi/i.test(name)) continue

    const isWifi = /wi-fi|wifi|wlan/i.test(name)
    const isEthernet = /eth|ethernet|en[0-9]/i.test(name)

    for (const addr of addrs) {
      if (addr.family === 'IPv4' && !addr.internal && isPrivateOrLocalIp(addr.address, false)) {
        if (isWifi) {
          wifiMatches.push(addr.address)
        } else if (isEthernet) {
          ethernetMatches.push(addr.address)
        } else {
          otherMatches.push(addr.address)
        }
      }
    }
  }

  result.push(...wifiMatches, ...ethernetMatches, ...otherMatches)

  // Fallback to any private non-internal IPv4 if all were filtered
  if (result.length === 0) {
    for (const addrs of Object.values(all)) {
      if (!addrs) continue
      for (const addr of addrs) {
        if (addr.family === 'IPv4' && !addr.internal && isPrivateOrLocalIp(addr.address, false)) {
          result.push(addr.address)
        }
      }
    }
  }

  return [...new Set(result)]
}

interface ClientConnectionState {
  ws: WebSocket
  id: string
  ip: string
  deviceId?: string
  authenticated: boolean
}

export class PairingServer extends EventEmitter {
  readonly deviceStore: DeviceStore
  readonly pairingManager: PairingManager

  private httpServer: HttpServer | HttpsServer | null = null
  private wss: WebSocketServer | null = null
  private port = 0
  private host = '127.0.0.1'
  private certFingerprint?: string
  private useTls: boolean
  private certStoragePath?: string
  private allowLoopback: boolean

  private clients = new Map<WebSocket, ClientConnectionState>()
  private cleanupTimer: NodeJS.Timeout | null = null
  private nextConnId = 1

  constructor(options: PairingServerOptions = {}) {
    super()
    this.useTls = options.useTls ?? true
    this.allowLoopback =
      options.allowLoopback ??
      (!app?.isPackaged &&
        (process.env.NODE_ENV === 'test' || Boolean(process.env.LIGHTNING_TEST)))
    const allowTestFallback = options.allowTestFallback ?? this.allowLoopback
    let defaultDevicePath: string | undefined
    let defaultCertPath: string | undefined
    try {
      if (app && typeof app.getPath === 'function') {
        defaultDevicePath = join(app.getPath('userData'), 'paired-devices.json')
        defaultCertPath = join(app.getPath('userData'), 'lan-cert.json')
      }
    } catch {
      // app not ready or in headless test environment
    }
    this.certStoragePath =
      options.certStoragePath ?? (this.allowLoopback ? undefined : defaultCertPath)
    const deviceStoreStoragePath =
      options.deviceStoreStoragePath ?? (this.allowLoopback ? undefined : defaultDevicePath)
    this.deviceStore =
      options.deviceStore ??
      new DeviceStore({
        allowTestFallback,
        storagePath: deviceStoreStoragePath
      })
    this.pairingManager = new PairingManager(this.deviceStore)
  }

  getPort(): number {
    return this.port
  }

  getHost(): string {
    return this.host
  }

  getCertFingerprint(): string | undefined {
    return this.certFingerprint
  }

  isTls(): boolean {
    return this.useTls
  }

  /**
   * Cancels any active pairing session.
   */
  cancelPairingSession(): void {
    this.pairingManager.cancelPairingSession()
  }

  /**
   * Revokes trust for a paired device: disconnects it if connected and removes its secret.
   */
  revokeDevice(deviceId: string): void {
    this.deviceStore.revokeDevice(deviceId)
    // Disconnect if currently connected — search the clients map by deviceId.
    for (const [ws, state] of this.clients) {
      if (state.deviceId === deviceId) {
        try {
          ws.close(1008, 'Device revoked')
        } catch {
          // Best-effort
        }
        break
      }
    }
  }

  /**
   * Starts a new pairing session and returns its QR payload and expiration.
   */
  startPairingSession(
    ttlMs?: number,
    preferredAddress?: string
  ): PairingSession & { selectedAddress: string; addresses: string[] } {
    let addresses = getPrivateLanAddresses()
    if (addresses.length === 0) {
      addresses = [this.host === '0.0.0.0' ? '127.0.0.1' : this.host]
    }
    if (preferredAddress && addresses.includes(preferredAddress)) {
      addresses = [preferredAddress, ...addresses.filter((a) => a !== preferredAddress)]
    }
    const session = this.pairingManager.startPairingSession(
      addresses,
      this.port,
      this.certFingerprint,
      ttlMs
    )
    return {
      ...session,
      selectedAddress: addresses[0],
      addresses
    }
  }

  /**
   * Starts the pairing server.
   */
  async start(preferredHost?: string, preferredPort = 0): Promise<void> {
    if (this.httpServer) return

    // Pick a deliberate host interface:
    if (preferredHost) {
      this.host = preferredHost
    } else if (this.allowLoopback) {
      this.host = '127.0.0.1'
    } else {
      this.host = '0.0.0.0'
    }

    if (this.useTls) {
      const cert = getOrCreateCertificate(this.certStoragePath)
      this.certFingerprint = cert.fingerprint256
      this.httpServer = https.createServer({
        key: cert.keyPem,
        cert: cert.certPem
      })
    } else {
      this.httpServer = http.createServer()
    }

    // Attach WebSocket server
    this.wss = new WebSocketServer({
      server: this.httpServer,
      maxPayload: Math.max(MAX_MESSAGE_SIZE_BYTES, MAX_BLOCK_BYTES + 8192),
      verifyClient: (info, callback) => {
        const remoteIp = info.req.socket.remoteAddress ?? ''
        if (!isPrivateOrLocalIp(remoteIp, this.allowLoopback)) {
          this.emit('auth-failed', {
            reason: 'Connection rejected: not an allowed private LAN address',
            address: remoteIp
          })
          callback(false, 403, 'Forbidden: LAN access only')
          return
        }
        callback(true)
      }
    })

    this.wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
      this.handleConnection(ws, req)
    })

    await new Promise<void>((resolve, reject) => {
      const tryListen = (portToTry: number): void => {
        const onError = (err: unknown): void => {
          if (portToTry !== 0 && (err as NodeJS.ErrnoException).code === 'EADDRINUSE') {
            this.httpServer!.removeListener('error', onError)
            tryListen(0)
            return
          }
          reject(err)
        }
        this.httpServer!.once('error', onError)
        this.httpServer!.listen(portToTry, this.host, () => {
          this.httpServer!.removeListener('error', onError)
          const addr = this.httpServer!.address()
          if (typeof addr === 'object' && addr !== null) {
            this.port = addr.port
          }
          resolve()
        })
      }
      tryListen(preferredPort)
    })

    this.cleanupTimer = setInterval(() => {
      this.pairingManager.cleanup()
    }, 30_000)
  }

  /**
   * Stops the pairing server and cleans up all active connections and timers.
   */
  async stop(): Promise<void> {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer)
      this.cleanupTimer = null
    }

    for (const [ws] of this.clients) {
      try {
        ws.terminate()
      } catch {
        // Ignored during shutdown
      }
    }
    this.clients.clear()

    if (this.wss) {
      await new Promise<void>((resolve) => {
        this.wss!.close(() => resolve())
      })
      this.wss = null
    }

    if (this.httpServer) {
      await new Promise<void>((resolve) => {
        this.httpServer!.close(() => resolve())
      })
      this.httpServer = null
    }
  }

  private handleConnection(ws: WebSocket, req: IncomingMessage): void {
    const rawIp = req.socket.remoteAddress ?? 'unknown'
    const ip = normalizeIp(rawIp)
    const connId = `conn-${this.nextConnId++}`

    if (!isPrivateOrLocalIp(ip, this.allowLoopback)) {
      this.emit('auth-failed', {
        reason: 'Connection rejected: non-private source IP',
        address: ip
      })
      ws.terminate()
      return
    }

    const state: ClientConnectionState = {
      ws,
      id: connId,
      ip,
      authenticated: false
    }

    this.clients.set(ws, state)
    this.emit('device-connected', { address: ip })

    ws.on('message', (rawData: RawData) => {
      this.handleClientMessage(state, rawData)
    })

    ws.on('close', (code, reason) => {
      this.clients.delete(ws)
      if (state.authenticated && state.deviceId && !this.getConnectedDevice(state.deviceId)) {
        this.emit('device-disconnected', {
          deviceId: state.deviceId,
          reason: reason?.toString('utf8') || `Closed code ${code}`
        })
      }
    })

    ws.on('error', (err) => {
      this.clients.delete(ws)
      if (state.authenticated && state.deviceId && !this.getConnectedDevice(state.deviceId)) {
        this.emit('device-disconnected', {
          deviceId: state.deviceId,
          reason: err.message
        })
      }
    })
  }

  private handleClientMessage(state: ClientConnectionState, rawData: RawData): void {
    // Check if rawData is a binary frame (HTTP data block or TCP/UDP tunnel frame)
    if (Buffer.isBuffer(rawData) && rawData.length >= 4) {
      const decoded = decodeBinaryFrame(rawData)
      if (decoded) {
        if (!state.authenticated) {
          this.sendError(state.ws, 'UNAUTHENTICATED', 'Must complete handshake first', true)
          state.ws.close(1008, 'Unauthenticated')
          return
        }
        if (decoded.header.type === 'data_header') {
          this.emit('data-frame', {
            deviceId: state.deviceId!,
            header: decoded.header,
            payload: decoded.payload
          })
        } else {
          this.emit('tunnel-frame', {
            deviceId: state.deviceId!,
            header: decoded.header,
            payload: decoded.payload
          })
        }
        return
      }
    }

    let parsed: unknown
    try {
      const text = rawData.toString('utf8')
      parsed = JSON.parse(text)
    } catch {
      this.sendError(state.ws, 'MALFORMED_JSON', 'Could not parse message as JSON')
      return
    }

    const result = validateMessage(parsed)
    if (!result.valid) {
      this.sendError(state.ws, 'INVALID_MESSAGE', result.error)
      return
    }

    const msg = result.message

    // Prior to authentication, only 'hello' and 'auth_response' are permitted
    if (!state.authenticated) {
      if (msg.type === 'hello') {
        this.handleHello(state, msg)
        return
      }
      if (msg.type === 'auth_response') {
        this.handleAuthResponse(state, msg)
        return
      }
      if (msg.type === 'capabilities') {
        console.warn(
          `[PairingServer] Capabilities arrived before auth completed from ${state.ip}; ignoring`
        )
        return
      }
      this.sendError(state.ws, 'UNAUTHENTICATED', 'Must complete handshake first', true)
      state.ws.close(1008, 'Unauthenticated')
      return
    }

    // Authenticated connection handlers:
    if (msg.type === 'ping') {
      this.sendMessage(state.ws, { type: 'pong', timestamp: msg.timestamp })
      return
    }

    if (msg.type === 'capabilities') {
      this.emit('capabilities', { deviceId: state.deviceId!, capabilities: msg })
    }

    this.emit('message', { deviceId: state.deviceId!, message: msg })
  }

  private handleHello(
    state: ClientConnectionState,
    msg: Extract<ProtocolMessage, { type: 'hello' }>
  ): void {
    state.deviceId = msg.deviceId

    if (msg.token) {
      // Pairing flow with one-time token
      const pairing = this.pairingManager.consumePairingToken(
        msg.token,
        msg.deviceId,
        msg.deviceName,
        state.ip
      )

      if (!pairing.success) {
        this.emit('auth-failed', {
          reason: pairing.error,
          address: state.ip,
          deviceId: msg.deviceId
        })
        this.sendError(state.ws, 'PAIRING_FAILED', pairing.error, true)
        state.ws.close(1008, 'Pairing failed')
        return
      }

      this.closeSupersedingConnections(msg.deviceId, state.ws)
      state.authenticated = true
      this.emit('device-paired', { deviceId: msg.deviceId, name: msg.deviceName })
      this.emit('device-authenticated', { deviceId: msg.deviceId, name: msg.deviceName })

      this.sendMessage(state.ws, {
        type: 'auth_success',
        deviceSecret: pairing.deviceSecret
      })
      return
    }

    // Reconnection flow: issue challenge nonce
    const nonce = this.pairingManager.createChallenge(state.id, msg.deviceId)
    if (!nonce) {
      this.emit('auth-failed', {
        reason: 'Unknown or unapproved device',
        address: state.ip,
        deviceId: msg.deviceId
      })
      this.sendError(state.ws, 'UNKNOWN_DEVICE', 'Device not registered. Pairing required.', true)
      state.ws.close(1008, 'Unknown device')
      return
    }

    this.sendMessage(state.ws, { type: 'auth_challenge', nonce })
  }

  private handleAuthResponse(
    state: ClientConnectionState,
    msg: Extract<ProtocolMessage, { type: 'auth_response' }>
  ): void {
    const auth = this.pairingManager.verifyChallenge(state.id, msg.hmac, state.ip)
    if (!auth.success) {
      this.emit('auth-failed', {
        reason: auth.error,
        address: state.ip,
        deviceId: msg.deviceId
      })
      this.sendError(state.ws, 'AUTH_FAILED', auth.error, true)
      state.ws.close(1008, 'Authentication failed')
      return
    }

    this.closeSupersedingConnections(auth.info.deviceId, state.ws)
    state.authenticated = true
    state.deviceId = auth.info.deviceId
    this.emit('device-authenticated', { deviceId: auth.info.deviceId, name: auth.info.name })
    this.sendMessage(state.ws, { type: 'auth_success' })
  }

  sendMessage(ws: WebSocket, message: ProtocolMessage): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(message))
    }
  }

  /**
   * Retrieves an active connected authenticated socket for a deviceId.
   */
  getConnectedDevice(deviceId: string): { ws: WebSocket; ip: string } | null {
    for (const [, state] of this.clients) {
      if (state.deviceId === deviceId && state.authenticated) {
        return { ws: state.ws, ip: state.ip }
      }
    }
    return null
  }

  /**
   * Sends a typed protocol message or binary frame directly to a connected device.
   */
  sendToDevice(deviceId: string, message: ProtocolMessage | Uint8Array): boolean {
    const dev = this.getConnectedDevice(deviceId)
    if (!dev || dev.ws.readyState !== WebSocket.OPEN) return false
    if (message instanceof Uint8Array) {
      dev.ws.send(message)
    } else {
      dev.ws.send(JSON.stringify(message))
    }
    return true
  }

  private closeSupersedingConnections(deviceId: string, keepWs: WebSocket): void {
    for (const [ws, clientState] of this.clients) {
      if (ws !== keepWs && clientState.deviceId === deviceId) {
        clientState.authenticated = false
        this.clients.delete(ws)
        try {
          ws.close(1000, 'Superseded by newer connection')
        } catch {
          // Best-effort
        }
      }
    }
  }

  private sendError(ws: WebSocket, code: string, message: string, fatal = false): void {
    this.sendMessage(ws, { type: 'error', code, message, fatal })
  }
}
