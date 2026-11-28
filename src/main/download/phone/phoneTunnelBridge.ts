import { randomBytes, randomUUID } from 'node:crypto'
import dgram from 'node:dgram'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import https from 'node:https'
import { createServer, isIP, type Server, type Socket as NetSocket } from 'node:net'
import { Duplex } from 'node:stream'
import tls from 'node:tls'
import {
  encodeBinaryFrame,
  type PhoneTransportKind,
  type ProtocolMessage,
  type TcpDataFrameHeader,
  type UdpDataFrameHeader
} from '../../../shared/protocol'
import type { PairingServer } from '../../pairing/pairingServer'
import { parsePhoneNetworkId, type PhoneBridge } from './phoneBridge'

const CONNECT_TIMEOUT_MS = 12_000
const DNS_TIMEOUT_MS = 8_000
const DNS_CACHE_TTL_MS = 60_000

/**
 * Virtual net.Socket-compatible Duplex stream tunneled over the authenticated
 * desktop <-> phone WSS channel and bound on the phone to Android's cellular Network.
 */
export class PhoneTunnelSocket extends Duplex {
  remoteAddress?: string
  remotePort?: number
  localAddress = '127.0.0.1'
  localPort = 0
  connecting = true
  pending = true

  private opened = false
  private closedSent = false
  private pendingWrites: { chunk: Buffer; cb: (err?: Error | null) => void }[] = []
  private connectTimer: NodeJS.Timeout | null = null
  private idleTimer: NodeJS.Timeout | null = null
  private idleTimeoutMs = 0

  constructor(
    readonly connId: string,
    readonly deviceId: string,
    private readonly host: string,
    private readonly port: number,
    private readonly sendFrame: (msg: ProtocolMessage | Uint8Array) => boolean,
    private readonly onRecordUsage: (bytes: number) => void,
    private readonly isLimitExceeded: () => boolean,
    private readonly onDispose: (connId: string) => void,
    readonly transport: PhoneTransportKind = 'cellular'
  ) {
    super()
    this.remoteAddress = isIP(host) ? host : undefined
    this.remotePort = port

    this.connectTimer = setTimeout(() => {
      if (!this.opened && !this.destroyed) {
        this.destroy(new Error(`Phone ${this.transport} TCP connect timeout (${host}:${port})`))
      }
    }, CONNECT_TIMEOUT_MS)

    const sent = this.sendFrame({
      type: 'tcp_open',
      connId: this.connId,
      host: this.host,
      port: this.port,
      ...(this.transport !== 'cellular' ? { transport: this.transport } : {})
    })
    if (!sent) {
      process.nextTick(() => {
        if (!this.destroyed) {
          this.destroy(new Error('Phone is not connected'))
        }
      })
    }
  }

  get readyState(): 'opening' | 'open' | 'closed' {
    if (this.destroyed) return 'closed'
    return this.opened ? 'open' : 'opening'
  }

  address(): { address: string; family: string; port: number } {
    return { address: this.localAddress, family: 'IPv4', port: this.localPort }
  }

  setNoDelay(): this {
    return this
  }

  setKeepAlive(): this {
    return this
  }

  ref(): this {
    return this
  }

  unref(): this {
    return this
  }

  connect(): this {
    return this
  }

  setTimeout(msecs: number, callback?: () => void): this {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    this.idleTimeoutMs = msecs
    if (callback) this.once('timeout', callback)
    this.bumpIdleTimer()
    return this
  }

  private bumpIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    if (this.idleTimeoutMs > 0 && !this.destroyed) {
      this.idleTimer = setTimeout(() => {
        this.emit('timeout')
      }, this.idleTimeoutMs)
    }
  }

  handleOpened(remoteAddress?: string, remotePort?: number): void {
    if (this.destroyed || this.opened) return
    if (this.connectTimer) {
      clearTimeout(this.connectTimer)
      this.connectTimer = null
    }
    this.opened = true
    this.connecting = false
    this.pending = false
    if (remoteAddress) this.remoteAddress = remoteAddress
    if (remotePort) this.remotePort = remotePort

    const queued = this.pendingWrites.splice(0)
    for (const item of queued) {
      this.sendChunk(item.chunk, item.cb)
    }
    this.emit('connect')
    this.emit('ready')
    this.bumpIdleTimer()
  }

  handleData(payload: Uint8Array): void {
    if (this.destroyed) return
    this.bumpIdleTimer()
    this.onRecordUsage(payload.byteLength)
    if (this.isLimitExceeded()) {
      this.destroy(new Error('Phone mobile data limit reached'))
      return
    }
    this.push(Buffer.from(payload))
  }

  handleRemoteClose(reason?: string): void {
    if (this.connectTimer) {
      clearTimeout(this.connectTimer)
      this.connectTimer = null
    }
    this.closedSent = true
    if (!this.opened && !this.destroyed) {
      this.destroy(new Error(reason || 'Phone TCP connection failed'))
      return
    }
    if (!this.destroyed) {
      if (reason && reason !== 'EOF') {
        this.destroy(new Error(reason))
      } else {
        this.push(null)
        this.destroy()
      }
    }
  }

  private sendChunk(chunk: Buffer, cb: (err?: Error | null) => void): void {
    if (this.destroyed) {
      cb(new Error('Socket destroyed'))
      return
    }
    if (this.isLimitExceeded()) {
      const err = new Error('Phone mobile data limit reached')
      cb(err)
      this.destroy(err)
      return
    }
    // Split chunks above 64 KiB so control frames stay responsive
    const MAX_CHUNK = 64 * 1024
    for (let offset = 0; offset < chunk.length; offset += MAX_CHUNK) {
      const slice = chunk.subarray(offset, Math.min(chunk.length, offset + MAX_CHUNK))
      const frame = encodeBinaryFrame(
        {
          type: 'tcp_data',
          connId: this.connId,
          length: slice.byteLength
        },
        slice
      )
      if (!this.sendFrame(frame)) {
        cb(new Error('Phone disconnected'))
        return
      }
      this.onRecordUsage(slice.byteLength)
    }
    this.bumpIdleTimer()
    cb(null)
  }

  override _read(): void {
    // Push-driven by incoming WebSocket tcp_data frames
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, cb: (error?: Error | null) => void): void {
    if (this.destroyed) {
      cb(new Error('Socket is closed'))
      return
    }
    if (!this.opened) {
      this.pendingWrites.push({ chunk: Buffer.from(chunk), cb })
      return
    }
    this.sendChunk(chunk, cb)
  }

  override _final(cb: (error?: Error | null) => void): void {
    if (!this.closedSent) {
      this.closedSent = true
      this.sendFrame({ type: 'tcp_close', connId: this.connId, reason: 'EOF' })
    }
    cb()
  }

  override _destroy(error: Error | null, cb: (error: Error | null) => void): void {
    if (this.connectTimer) {
      clearTimeout(this.connectTimer)
      this.connectTimer = null
    }
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    const queued = this.pendingWrites.splice(0)
    for (const item of queued) {
      item.cb(error ?? new Error('Socket destroyed'))
    }
    if (!this.closedSent) {
      this.closedSent = true
      this.sendFrame({
        type: 'tcp_close',
        connId: this.connId,
        reason: error?.message ?? 'Closed'
      })
    }
    this.onDispose(this.connId)
    cb(error)
  }
}

/**
 * Virtual dgram.Socket-compatible EventEmitter tunneled over the phone's cellular
 * DatagramSocket (used by bittorrent-dht / k-rpc-socket and SOCKS5 UDP relay).
 */
export class PhoneUdpSocket extends EventEmitter {
  private boundPort = 0
  private boundAddress = '0.0.0.0'
  private closed = false
  private opened = false
  private pendingSends: { buf: Buffer; host: string; port: number; cb?: (err: Error | null) => void }[] = []

  constructor(
    readonly sockId: string,
    readonly deviceId: string,
    private readonly sendFrame: (msg: ProtocolMessage | Uint8Array) => boolean,
    private readonly onRecordUsage: (bytes: number) => void,
    private readonly isLimitExceeded: () => boolean,
    private readonly onDispose: (sockId: string) => void,
    readonly transport: PhoneTransportKind = 'cellular'
  ) {
    super()
  }

  bind(portOrCb?: number | (() => void), addrOrCb?: string | (() => void), cb?: () => void): this {
    const listener =
      typeof portOrCb === 'function' ? portOrCb : typeof addrOrCb === 'function' ? addrOrCb : cb
    if (listener) this.once('listening', listener)
    if (this.closed) return this

    const sent = this.sendFrame({
      type: 'udp_open',
      sockId: this.sockId,
      ...(this.transport !== 'cellular' ? { transport: this.transport } : {})
    })
    if (!sent) {
      process.nextTick(() => {
        if (!this.closed) {
          this.emit('error', new Error('Phone is not connected'))
        }
      })
    }
    return this
  }

  handleOpened(port: number, address?: string): void {
    if (this.closed || this.opened) return
    this.opened = true
    this.boundPort = port
    if (address) this.boundAddress = address
    const queued = this.pendingSends.splice(0)
    for (const item of queued) {
      this.sendNow(item.buf, item.host, item.port, item.cb)
    }
    this.emit('listening')
  }

  handleData(host: string, port: number, payload: Uint8Array): void {
    if (this.closed) return
    this.onRecordUsage(payload.byteLength)
    const buf = Buffer.from(payload)
    this.emit('message', buf, {
      address: host,
      family: isIP(host) === 6 ? 'IPv6' : 'IPv4',
      port,
      size: buf.length
    })
  }

  handleRemoteClose(): void {
    if (this.closed) return
    this.close()
  }

  address(): { address: string; family: string; port: number } {
    return {
      address: this.boundAddress,
      family: 'IPv4',
      port: this.boundPort
    }
  }

  send(
    msg: Buffer | Uint8Array | string,
    offsetOrPort?: number,
    lengthOrHost?: number | string,
    portOrCb?: number | ((err: Error | null) => void),
    hostOrCb?: string | ((err: Error | null) => void),
    maybeCb?: (err: Error | null) => void
  ): void {
    if (this.closed) {
      const cb = typeof portOrCb === 'function' ? portOrCb : typeof hostOrCb === 'function' ? hostOrCb : maybeCb
      cb?.(new Error('UDP socket is closed'))
      return
    }
    const raw = typeof msg === 'string' ? Buffer.from(msg) : Buffer.from(msg.buffer, msg.byteOffset, msg.byteLength)
    let slice: Buffer
    let port: number
    let host: string
    let cb: ((err: Error | null) => void) | undefined

    if (typeof lengthOrHost === 'number') {
      const offset = offsetOrPort ?? 0
      const length = lengthOrHost
      slice = raw.subarray(offset, offset + length)
      port = portOrCb as number
      host = typeof hostOrCb === 'string' ? hostOrCb : '127.0.0.1'
      cb = maybeCb
    } else {
      slice = raw
      port = offsetOrPort as number
      host = typeof lengthOrHost === 'string' ? lengthOrHost : '127.0.0.1'
      cb = typeof portOrCb === 'function' ? portOrCb : undefined
    }

    if (!this.opened) {
      this.pendingSends.push({ buf: Buffer.from(slice), host, port, cb })
      return
    }
    this.sendNow(slice, host, port, cb)
  }

  private sendNow(buf: Buffer, host: string, port: number, cb?: (err: Error | null) => void): void {
    if (this.isLimitExceeded()) {
      cb?.(new Error('Phone mobile data limit reached'))
      return
    }
    if (buf.length === 0 || buf.length > 65535) {
      cb?.(new Error(`Invalid UDP datagram length: ${buf.length}`))
      return
    }
    const frame = encodeBinaryFrame(
      {
        type: 'udp_data',
        sockId: this.sockId,
        host,
        port,
        length: buf.length
      },
      buf
    )
    const ok = this.sendFrame(frame)
    if (ok) {
      this.onRecordUsage(buf.length)
      cb?.(null)
    } else {
      cb?.(new Error('Phone disconnected'))
    }
  }

  setBroadcast(): this {
    return this
  }

  ref(): this {
    return this
  }

  unref(): this {
    return this
  }

  close(cb?: () => void): void {
    if (this.closed) {
      cb?.()
      return
    }
    this.closed = true
    if (cb) this.once('close', cb)
    this.pendingSends.splice(0)
    this.sendFrame({ type: 'udp_close', sockId: this.sockId })
    this.onDispose(this.sockId)
    process.nextTick(() => this.emit('close'))
  }
}

/**
 * Loopback-only, per-session password-authenticated SOCKS5 server (TCP CONNECT + UDP ASSOCIATE)
 * that relays bittorrent-tracker UDP/TCP/WS requests over the PhoneTunnelBridge.
 */
class PhoneSocks5Relay {
  private server: Server | null = null
  private readonly username = randomBytes(12).toString('hex')
  private readonly password = randomBytes(12).toString('hex')
  private relays = new Set<dgram.Socket>()

  constructor(
    private readonly deviceId: string,
    private readonly bridge: PhoneTunnelBridge
  ) {}

  async start(): Promise<{
    host: string
    port: number
    type: 5
    userId: string
    password: string
  }> {
    if (this.server) {
      const addr = this.server.address() as { port: number }
      return {
        host: '127.0.0.1',
        port: addr.port,
        type: 5,
        userId: this.username,
        password: this.password
      }
    }
    this.server = createServer((client) => this.handleClient(client))
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject)
      this.server!.listen(0, '127.0.0.1', () => resolve())
    })
    const addr = this.server.address() as { port: number }
    return {
      host: '127.0.0.1',
      port: addr.port,
      type: 5,
      userId: this.username,
      password: this.password
    }
  }

  stop(): void {
    for (const udp of this.relays) {
      try {
        udp.close()
      } catch (err) {
        void err
      }
    }
    this.relays.clear()
    try {
      this.server?.close()
    } catch (err) {
      void err
    }
    this.server = null
  }

  private handleClient(client: NetSocket): void {
    let stage: 'greeting' | 'auth' | 'request' | 'streaming' = 'greeting'
    let buf = Buffer.alloc(0)

    const cleanup = (): void => {
      client.removeAllListeners('data')
    }

    client.on('error', () => cleanup())

    client.on('data', (chunk: Buffer) => {
      if (stage === 'streaming') return
      buf = Buffer.concat([buf, chunk])

      if (stage === 'greeting') {
        if (buf.length < 2) return
        const ver = buf[0]
        const nMethods = buf[1]
        if (ver !== 0x05 || buf.length < 2 + nMethods) return
        const methods = buf.subarray(2, 2 + nMethods)
        buf = buf.subarray(2 + nMethods)
        if (!methods.includes(0x02)) {
          client.end(Buffer.from([0x05, 0xff]))
          return
        }
        stage = 'auth'
        client.write(Buffer.from([0x05, 0x02]))
      }

      if (stage === 'auth') {
        if (buf.length < 2) return
        const uLen = buf[1]
        if (buf.length < 2 + uLen + 1) return
        const pLen = buf[2 + uLen]
        if (buf.length < 3 + uLen + pLen) return
        const user = buf.subarray(2, 2 + uLen).toString('utf8')
        const pass = buf.subarray(3 + uLen, 3 + uLen + pLen).toString('utf8')
        buf = buf.subarray(3 + uLen + pLen)
        if (user !== this.username || pass !== this.password) {
          client.end(Buffer.from([0x01, 0x01]))
          return
        }
        stage = 'request'
        client.write(Buffer.from([0x01, 0x00]))
      }

      if (stage === 'request') {
        if (buf.length < 4) return
        const cmd = buf[1]
        const atyp = buf[3]
        let addrLen = 0
        let offset = 4
        let host = ''

        if (atyp === 0x01) {
          addrLen = 4
          if (buf.length < offset + addrLen + 2) return
          host = Array.from(buf.subarray(offset, offset + 4)).join('.')
        } else if (atyp === 0x03) {
          if (buf.length < offset + 1) return
          addrLen = buf[offset]
          offset += 1
          if (buf.length < offset + addrLen + 2) return
          host = buf.subarray(offset, offset + addrLen).toString('utf8')
        } else if (atyp === 0x04) {
          addrLen = 16
          if (buf.length < offset + addrLen + 2) return
          const parts: string[] = []
          for (let i = 0; i < 16; i += 2) {
            parts.push(buf.readUInt16BE(offset + i).toString(16))
          }
          host = parts.join(':')
        } else {
          client.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
          return
        }

        const port = buf.readUInt16BE(offset + addrLen)
        const leftover = buf.subarray(offset + addrLen + 2)
        stage = 'streaming'
        cleanup()

        if (cmd === 0x01) {
          // TCP CONNECT
          const remote = this.bridge.openTcpSocket(this.deviceId, host, port)
          remote.once('connect', () => {
            client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
            if (leftover.length > 0) remote.write(leftover)
            client.pipe(remote)
            remote.pipe(client)
          })
          remote.once('error', () => {
            if (!client.destroyed) {
              client.end(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
            }
          })
          client.once('close', () => remote.destroy())
        } else if (cmd === 0x03) {
          // UDP ASSOCIATE
          const localRelay = dgram.createSocket('udp4')
          const phoneUdp = this.bridge.openUdpSocket(this.deviceId)
          this.relays.add(localRelay)
          let clientUdpEndpoint: { address: string; port: number } | null = null

          localRelay.on('message', (pkt, rinfo) => {
            clientUdpEndpoint = { address: rinfo.address, port: rinfo.port }
            const parsed = parseSocks5UdpPacket(pkt)
            if (parsed) {
              phoneUdp.send(parsed.data, 0, parsed.data.length, parsed.port, parsed.host)
            }
          })

          phoneUdp.on('message', (data: Buffer, rinfo: { address: string; port: number }) => {
            if (!clientUdpEndpoint) return
            const wrapped = wrapSocks5UdpPacket(rinfo.address, rinfo.port, data)
            if (wrapped) {
              localRelay.send(wrapped, clientUdpEndpoint.port, clientUdpEndpoint.address)
            }
          })

          const closeAssoc = (): void => {
            this.relays.delete(localRelay)
            try {
              localRelay.close()
            } catch (err) {
              void err
            }
            phoneUdp.close()
          }
          client.once('close', closeAssoc)
          client.once('error', closeAssoc)

          phoneUdp.bind(0, () => {
            localRelay.bind(0, '127.0.0.1', () => {
              const addr = localRelay.address()
              const reply = Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0])
              reply.writeUInt16BE(addr.port, 8)
              client.write(reply)
            })
          })
        } else {
          client.end(Buffer.from([0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
        }
      }
    })
  }
}

function parseSocks5UdpPacket(pkt: Buffer): { host: string; port: number; data: Buffer } | null {
  if (pkt.length < 10) return null
  if (pkt[2] !== 0x00) return null // Fragmentation unsupported
  const atyp = pkt[3]
  let offset = 4
  let host = ''
  if (atyp === 0x01) {
    if (pkt.length < offset + 4 + 2) return null
    host = Array.from(pkt.subarray(offset, offset + 4)).join('.')
    offset += 4
  } else if (atyp === 0x03) {
    const len = pkt[offset]
    offset += 1
    if (pkt.length < offset + len + 2) return null
    host = pkt.subarray(offset, offset + len).toString('utf8')
    offset += len
  } else if (atyp === 0x04) {
    if (pkt.length < offset + 16 + 2) return null
    const parts: string[] = []
    for (let i = 0; i < 16; i += 2) parts.push(pkt.readUInt16BE(offset + i).toString(16))
    host = parts.join(':')
    offset += 16
  } else {
    return null
  }
  const port = pkt.readUInt16BE(offset)
  const data = pkt.subarray(offset + 2)
  return { host, port, data }
}

function wrapSocks5UdpPacket(host: string, port: number, data: Buffer): Buffer | null {
  const family = isIP(host)
  if (family === 4) {
    const header = Buffer.alloc(10)
    header[3] = 0x01
    const octets = host.split('.').map(Number)
    for (let i = 0; i < 4; i++) header[4 + i] = octets[i] ?? 0
    header.writeUInt16BE(port, 8)
    return Buffer.concat([header, data])
  }
  const hostBuf = Buffer.from(host, 'utf8')
  const header = Buffer.alloc(4 + 1 + hostBuf.length + 2)
  header[3] = 0x03
  header[4] = hostBuf.length
  hostBuf.copy(header, 5)
  header.writeUInt16BE(port, 5 + hostBuf.length)
  return Buffer.concat([header, data])
}

/**
 * Coordinates wireless TCP/UDP/DNS cellular tunnels between PairingServer and TorrentTransfer.
 */
export class PhoneTunnelBridge {
  private tcpSockets = new Map<string, PhoneTunnelSocket>()
  private udpSockets = new Map<string, PhoneUdpSocket>()
  private dnsWaiters = new Map<
    string,
    { resolve: (addr: string) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >()
  private dnsCache = new Map<string, { address: string; expiresAt: number }>()
  private server: PairingServer | null = null

  constructor(private readonly phoneBridge: PhoneBridge) {}

  attachServer(server: PairingServer): void {
    this.server = server

    server.on('message', (event: { deviceId: string; message: ProtocolMessage }) => {
      const msg = event.message
      switch (msg.type) {
        case 'tcp_opened':
          this.tcpSockets.get(msg.connId)?.handleOpened(msg.remoteAddress, msg.remotePort)
          break
        case 'tcp_close':
          this.tcpSockets.get(msg.connId)?.handleRemoteClose(msg.reason)
          break
        case 'udp_opened':
          this.udpSockets.get(msg.sockId)?.handleOpened(msg.port, msg.address)
          break
        case 'udp_close':
          this.udpSockets.get(msg.sockId)?.handleRemoteClose()
          break
        case 'dns_result': {
          const waiter = this.dnsWaiters.get(msg.reqId)
          if (!waiter) break
          this.dnsWaiters.delete(msg.reqId)
          clearTimeout(waiter.timer)
          if (msg.address) waiter.resolve(msg.address)
          else waiter.reject(new Error(msg.error ?? 'Cellular DNS lookup failed'))
          break
        }
      }
    })

    server.on(
      'tunnel-frame',
      (event: {
        deviceId: string
        header: TcpDataFrameHeader | UdpDataFrameHeader
        payload: Uint8Array
      }) => {
        if (event.header.type === 'tcp_data') {
          this.tcpSockets.get(event.header.connId)?.handleData(event.payload)
        } else if (event.header.type === 'udp_data') {
          this.udpSockets
            .get(event.header.sockId)
            ?.handleData(event.header.host, event.header.port, event.payload)
        }
      }
    )

    server.on('device-disconnected', (event: { deviceId: string; reason?: string }) => {
      this.closeDeviceTunnels(event.deviceId, event.reason ?? 'Phone disconnected')
    })
  }

  closeDeviceTunnels(deviceId: string, reason: string): void {
    for (const sock of this.tcpSockets.values()) {
      if (sock.deviceId === deviceId) sock.handleRemoteClose(reason)
    }
    for (const udp of this.udpSockets.values()) {
      if (udp.deviceId === deviceId) udp.handleRemoteClose()
    }
  }

  closeTransportTunnels(deviceId: string, transport: PhoneTransportKind, reason: string): void {
    for (const sock of this.tcpSockets.values()) {
      if (sock.deviceId === deviceId && sock.transport === transport) sock.handleRemoteClose(reason)
    }
    for (const udp of this.udpSockets.values()) {
      if (udp.deviceId === deviceId && udp.transport === transport) udp.handleRemoteClose()
    }
  }

  openTcpSocket(networkId: string, host: string, port: number): PhoneTunnelSocket {
    const { deviceId, transport } = parsePhoneNetworkId(networkId)
    const connId = `tcp-${randomUUID().slice(0, 12)}`
    const sock = new PhoneTunnelSocket(
      connId,
      deviceId,
      host,
      port,
      (msg) => this.server?.sendToDevice(deviceId, msg) ?? false,
      (bytes) => this.phoneBridge.recordUsage(networkId, bytes),
      () => this.phoneBridge.isLimitExceeded(networkId),
      (id) => this.tcpSockets.delete(id),
      transport
    )
    this.tcpSockets.set(connId, sock)
    return sock
  }

  openUdpSocket(networkId: string): PhoneUdpSocket {
    const { deviceId, transport } = parsePhoneNetworkId(networkId)
    const sockId = `udp-${randomUUID().slice(0, 12)}`
    const udp = new PhoneUdpSocket(
      sockId,
      deviceId,
      (msg) => this.server?.sendToDevice(deviceId, msg) ?? false,
      (bytes) => this.phoneBridge.recordUsage(networkId, bytes),
      () => this.phoneBridge.isLimitExceeded(networkId),
      (id) => this.udpSockets.delete(id),
      transport
    )
    this.udpSockets.set(sockId, udp)
    return udp
  }

  async lookupDns(networkId: string, host: string): Promise<string> {
    if (isIP(host)) return host
    const { deviceId, transport } = parsePhoneNetworkId(networkId)
    const cacheKey = `${deviceId}:${transport}:${host}`
    const cached = this.dnsCache.get(cacheKey)
    if (cached && cached.expiresAt > Date.now()) return cached.address

    const reqId = `dns-${randomUUID().slice(0, 12)}`
    const addr = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.dnsWaiters.delete(reqId)
        reject(new Error(`Phone ${transport} DNS lookup timed out for ${host}`))
      }, DNS_TIMEOUT_MS)
      this.dnsWaiters.set(reqId, { resolve, reject, timer })
      const sent = this.server?.sendToDevice(deviceId, {
        type: 'dns_lookup',
        reqId,
        host,
        ...(transport !== 'cellular' ? { transport } : {})
      })
      if (!sent) {
        clearTimeout(timer)
        this.dnsWaiters.delete(reqId)
        reject(new Error('Phone is not connected'))
      }
    })
    this.dnsCache.set(cacheKey, { address: addr, expiresAt: Date.now() + DNS_CACHE_TTL_MS })
    return addr
  }

  /**
   * Builds isolated tracker proxyOpts (HTTP/HTTPS agents + loopback SOCKS5 UDP relay)
   * and a PhoneUdpSocket for DHT so phone-only torrents never leak to laptop Wi-Fi.
   */
  async createTorrentNetworkProxy(deviceId: string): Promise<{
    trackerProxyOpts: {
      httpAgent: http.Agent
      httpsAgent: https.Agent
      socksProxy: { host: string; port: number; type: 5; userId: string; password: string }
    }
    dhtSocket: PhoneUdpSocket
    cleanup: () => void
  }> {
    const relay = new PhoneSocks5Relay(deviceId, this)
    const socksProxy = await relay.start()

    const httpAgent = new http.Agent({ keepAlive: false })
    ;(
      httpAgent as http.Agent & {
        createConnection: (
          opts: { host?: string; hostname?: string; port?: number | string },
          cb?: (err: Error | null, socket?: Duplex) => void
        ) => Duplex
      }
    ).createConnection = (opts, cb) => {
      const host = opts.host ?? opts.hostname ?? '127.0.0.1'
      const port = Number(opts.port ?? 80)
      const sock = this.openTcpSocket(deviceId, host, port)
      if (cb) {
        sock.once('connect', () => cb(null, sock))
        sock.once('error', (err) => cb(err))
      }
      return sock
    }

    const httpsAgent = new https.Agent({ keepAlive: false })
    ;(
      httpsAgent as https.Agent & {
        createConnection: (
          opts: { host?: string; hostname?: string; port?: number | string; servername?: string },
          cb?: (err: Error | null, socket?: Duplex) => void
        ) => Duplex
      }
    ).createConnection = (opts, cb) => {
      const host = opts.host ?? opts.hostname ?? '127.0.0.1'
      const port = Number(opts.port ?? 443)
      const raw = this.openTcpSocket(deviceId, host, port)
      const tlsSock = tls.connect({
        socket: raw,
        servername: opts.servername ?? (isIP(host) ? undefined : host)
      })
      if (cb) {
        tlsSock.once('secureConnect', () => cb(null, tlsSock))
        tlsSock.once('error', (err) => cb(err))
      }
      return tlsSock
    }

    const dhtSocket = this.openUdpSocket(deviceId)

    return {
      trackerProxyOpts: { httpAgent, httpsAgent, socksProxy },
      dhtSocket,
      cleanup: () => {
        relay.stop()
        httpAgent.destroy()
        httpsAgent.destroy()
        dhtSocket.close()
      }
    }
  }
}
