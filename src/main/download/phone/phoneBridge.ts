import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import type { Writable } from 'node:stream'
import type {
  CapabilitiesMessage,
  DataFrameHeader,
  JobMessage,
  PhoneTransportKind,
  ProtocolMessage
} from '../../../shared/protocol'
import type {
  PhoneDownloadNetwork,
  PhoneEligibility,
  TorrentDownloadNetwork
} from '../../../shared/types'
import { ConnectionError } from '../../network/routes'
import type { PairingServer } from '../../pairing/pairingServer'
import { PhoneSchedulerLogger } from './schedulerLogger'
import { PhoneTunnelBridge } from './phoneTunnelBridge'
import type { Limits } from '../../network/limits'

export interface PhoneFetchOptions {
  url: string
  rangeStart: number
  rangeEnd: number | null
  networkId: string
  blockIndex: number
  signal: AbortSignal
  createDestination: () => Writable
  throttle: (bytes: number) => number | Promise<number | void>
  onNetworkProgress: (bytesThisRun: number) => void
  onProgress: (bytesThisRun: number) => void
  onWriteWait?: (waiting: boolean) => void
}

export interface PhoneBlockFetcher {
  fetchBlock(options: PhoneFetchOptions): Promise<void>
}

export interface TransportVerification {
  verified: boolean
  reason?: string
  publicIp?: string | null
}

export interface PhoneConnectionInfo {
  deviceId: string
  name: string
  address: string
  connected: boolean
  capabilities?: CapabilitiesMessage
  verifiedCellular: boolean
  verificationReason?: string
  transportStates?: Partial<Record<PhoneTransportKind, TransportVerification>>
}

const PHONE_TRANSPORT_SUFFIXES: readonly PhoneTransportKind[] = ['wifi', 'ethernet', 'cellular']

/**
 * Resolves a logical phone network ID (either legacy `<deviceId>` for cellular or
 * `<deviceId>:<transport>`) into its physical device ID and Android transport kind.
 */
export function parsePhoneNetworkId(networkId: string): {
  deviceId: string
  transport: PhoneTransportKind
} {
  for (const transport of PHONE_TRANSPORT_SUFFIXES) {
    const suffix = `:${transport}`
    if (networkId.endsWith(suffix)) {
      return { deviceId: networkId.slice(0, -suffix.length), transport }
    }
  }
  return { deviceId: networkId, transport: 'cellular' }
}

export function phoneTransportNetworkId(deviceId: string, transport: PhoneTransportKind): string {
  return transport === 'cellular' ? deviceId : `${deviceId}:${transport}`
}

export interface PhoneBridgeOptions {
  server?: PairingServer
  logger?: PhoneSchedulerLogger
  blockTimeoutMs?: number
  desktopPublicIp?: string
  limits?: Limits
}

const DEFAULT_BLOCK_TIMEOUT_MS = 30_000

/**
 * Bridges the phone pairing server and the download manager / scheduler.
 * Implements mobile-data eligibility verification, safe job dispatching (no cookies/auth),
 * data frame backpressure, length validation, timeouts, and failure re-queuing.
 */
export class PhoneBridge extends EventEmitter implements PhoneBlockFetcher {
  readonly logger: PhoneSchedulerLogger
  readonly tunnel: PhoneTunnelBridge
  private server: PairingServer | null = null
  private phones = new Map<string, PhoneConnectionInfo>()
  private blockTimeoutMs: number
  private desktopPublicIp?: string
  private limits?: Limits

  constructor(options: PhoneBridgeOptions = {}) {
    super()
    this.logger = options.logger ?? new PhoneSchedulerLogger()
    this.tunnel = new PhoneTunnelBridge(this)
    this.blockTimeoutMs = options.blockTimeoutMs ?? DEFAULT_BLOCK_TIMEOUT_MS
    this.desktopPublicIp = options.desktopPublicIp
    this.limits = options.limits
    if (options.server) {
      this.attachServer(options.server)
    }
  }

  getDesktopPublicIp(): string | null {
    return this.desktopPublicIp ?? null
  }

  attachServer(server: PairingServer): void {
    this.server = server
    this.tunnel.attachServer(server)

    // Seed paired devices from deviceStore (initially offline until WebSocket connects)
    for (const dev of server.deviceStore.listDevices()) {
      if (!this.phones.has(dev.deviceId)) {
        this.phones.set(dev.deviceId, {
          deviceId: dev.deviceId,
          name: dev.name,
          address: '',
          connected: false,
          verifiedCellular: false,
          verificationReason: 'Phone offline'
        })
      }
    }

    server.on('device-paired', (event) => {
      let phone = this.phones.get(event.deviceId)
      if (!phone) {
        phone = {
          deviceId: event.deviceId,
          name: event.name,
          address: '',
          connected: false,
          verifiedCellular: false,
          verificationReason: 'Awaiting connection'
        }
        this.phones.set(event.deviceId, phone)
      } else {
        phone.name = event.name
      }
      this.emit('phone-updated', phone)
    })

    server.on('device-authenticated', (event) => {
      let phone = this.phones.get(event.deviceId)
      if (!phone) {
        phone = {
          deviceId: event.deviceId,
          name: event.name,
          address: '',
          connected: true,
          verifiedCellular: false,
          verificationReason: 'Awaiting capabilities report'
        }
        this.phones.set(event.deviceId, phone)
      } else {
        phone.connected = true
        phone.name = event.name
        if (!phone.verifiedCellular && !phone.verificationReason) {
          phone.verificationReason = 'Awaiting capabilities report'
        }
      }
      this.emit('phone-connected', phone)
    })

    server.on('capabilities', (event) => {
      this.handleCapabilities(event.deviceId, event.capabilities)
    })

    server.on('device-disconnected', (event) => {
      if (this.server?.getConnectedDevice(event.deviceId)) return
      const phone = this.phones.get(event.deviceId)
      if (phone) {
        phone.connected = false
        phone.verificationReason = 'Phone offline'
        this.emit('phone-disconnected', { deviceId: event.deviceId, reason: event.reason })
      }
    })
  }

  revokeDevice(deviceId: string): void {
    this.phones.delete(deviceId)
    this.server?.revokeDevice(deviceId)
    this.emit('phone-disconnected', { deviceId, reason: 'Device revoked' })
  }

  /**
   * Sets or updates desktop's own public IP for comparison.
   */
  setDesktopPublicIp(ip?: string): void {
    this.desktopPublicIp = ip
    // Re-verify connected phones
    for (const phone of this.phones.values()) {
      if (phone.capabilities) {
        this.handleCapabilities(phone.deviceId, phone.capabilities)
      }
    }
  }

  setBlockTimeoutMs(ms: number): void {
    this.blockTimeoutMs = ms
  }

  /**
   * Verifies if the phone is truly routing over cellular mobile data.
   */
  verifyCellular(capabilities: CapabilitiesMessage): { verified: boolean; reason?: string } {
    if (!capabilities.cellularAvailable) {
      return {
        verified: false,
        reason: capabilities.cellularReason || 'Cellular data is unavailable on the phone'
      }
    }
    if (!capabilities.publicIpCellular) {
      return {
        verified: false,
        reason:
          capabilities.cellularReason ||
          'Missing public IP (both Wi-Fi and cellular public IPs required)'
      }
    }
    if (capabilities.publicIpWifi && capabilities.publicIpCellular === capabilities.publicIpWifi) {
      return {
        verified: false,
        reason: 'Phone cellular and Wi-Fi public IPs match (not using mobile data)'
      }
    }
    if (this.desktopPublicIp && capabilities.publicIpCellular === this.desktopPublicIp) {
      return {
        verified: false,
        reason: 'Phone cellular public IP matches desktop public IP (not using mobile data)'
      }
    }
    return { verified: true }
  }

  /**
   * Verifies whether a specific phone transport ('cellular' | 'wifi' | 'ethernet')
   * is validated and represents an independent WAN connection from the desktop.
   */
  verifyTransport(
    capabilities: CapabilitiesMessage,
    transport: PhoneTransportKind
  ): { verified: boolean; reason?: string } {
    if (transport === 'cellular') {
      return this.verifyCellular(capabilities)
    }
    const entry = capabilities.transports?.find((t) => t.transport === transport)
    if (!entry || !entry.available) {
      return { verified: false, reason: entry?.reason || `Phone ${transport} is unavailable` }
    }
    if (!entry.validated) {
      return { verified: false, reason: entry.reason || `Phone ${transport} has no internet access` }
    }
    if (!entry.publicIp) {
      return { verified: false, reason: `Missing public IP for phone ${transport}` }
    }
    if (this.desktopPublicIp && entry.publicIp === this.desktopPublicIp) {
      return {
        verified: false,
        reason: `Phone ${transport} shares the same public IP as desktop (same WAN)`
      }
    }
    return { verified: true }
  }

  private handleCapabilities(deviceId: string, capabilities: CapabilitiesMessage): void {
    let phone = this.phones.get(deviceId)
    if (!phone) {
      phone = {
        deviceId,
        name: 'Remote Phone',
        address: '',
        connected: true,
        verifiedCellular: false
      }
      this.phones.set(deviceId, phone)
    }

    phone.capabilities = capabilities
    if (this.server?.getConnectedDevice(deviceId)) {
      phone.connected = true
    }
    const verification = this.verifyCellular(capabilities)
    phone.verifiedCellular = verification.verified
    phone.verificationReason = verification.reason

    const prevStates = phone.transportStates ?? {}
    const nextStates: Partial<Record<PhoneTransportKind, TransportVerification>> = {}
    for (const transport of ['cellular', 'wifi', 'ethernet'] as const) {
      const res = this.verifyTransport(capabilities, transport)
      const capEntry = capabilities.transports?.find((t) => t.transport === transport)
      const publicIp =
        transport === 'cellular'
          ? (capabilities.publicIpCellular ?? capEntry?.publicIp)
          : transport === 'wifi'
            ? (capEntry?.publicIp ?? capabilities.publicIpWifi)
            : capEntry?.publicIp
      nextStates[transport] = {
        verified: res.verified,
        reason: res.reason,
        publicIp
      }
      if (prevStates[transport]?.verified && !res.verified) {
        this.tunnel.closeTransportTunnels(
          deviceId,
          transport,
          res.reason ?? `Phone ${transport} unavailable`
        )
      }
    }
    phone.transportStates = nextStates

    if (!verification.verified) {
      this.logger.log('ineligible', {
        deviceId,
        reason: verification.reason ?? 'Failed cellular verification'
      })
    }

    try {
      this.server?.sendToDevice(deviceId, {
        type: 'verification_result',
        verified: verification.verified,
        reason: verification.reason ?? null
      })
    } catch (e) {
      console.warn(`Failed to send verification_result: ${e}`)
    }

    this.emit('phone-updated', phone)
  }

  getPhone(deviceId: string): PhoneConnectionInfo | undefined {
    return this.phones.get(deviceId)
  }

  /**
   * Resolves a logical phone network ID (`<deviceId>` or `<deviceId>:<transport>`)
   * into the device info, target transport, and verification status.
   */
  getTransportState(networkId: string): {
    phone: PhoneConnectionInfo | undefined
    deviceId: string
    transport: PhoneTransportKind
    verified: boolean
    reason?: string
    publicIp?: string | null
  } {
    const { deviceId, transport } = parsePhoneNetworkId(networkId)
    const phone = this.phones.get(deviceId)
    if (!phone) {
      return { phone: undefined, deviceId, transport, verified: false, reason: 'Phone offline' }
    }
    if (transport === 'cellular') {
      return {
        phone,
        deviceId,
        transport,
        verified: phone.verifiedCellular,
        reason: phone.verificationReason,
        publicIp: phone.capabilities?.publicIpCellular
      }
    }
    const state = phone.transportStates?.[transport]
    return {
      phone,
      deviceId,
      transport,
      verified: Boolean(state?.verified),
      reason: state?.reason ?? `Phone ${transport} unavailable`,
      publicIp: state?.publicIp
    }
  }

  /** Returns additional verified non-cellular transports (`'wifi'`, `'ethernet'`) for a phone. */
  getVerifiedExtraTransports(deviceId: string): PhoneTransportKind[] {
    const phone = this.phones.get(deviceId)
    if (!phone?.connected || !phone.transportStates) return []
    const out: PhoneTransportKind[] = []
    for (const transport of ['wifi', 'ethernet'] as const) {
      if (phone.transportStates[transport]?.verified) out.push(transport)
    }
    return out
  }

  listPhones(): PhoneConnectionInfo[] {
    return Array.from(this.phones.values())
  }

  /**
   * Returns active eligible phones ready to participate in downloads.
   */
  getEligiblePhones(): PhoneConnectionInfo[] {
    return this.listPhones().filter((p) => p.connected && p.verifiedCellular)
  }

  // ---------------------------------------------------------------------------
  // Stage 3 helpers: enable/disable, usage tracking, data limits
  // ---------------------------------------------------------------------------

  private enabled = true
  private usageBytes = new Map<string, number>()
  private dataLimitBytes = new Map<string, number | undefined>()

  /** Enable or disable phone network globally. */
  setEnabled(enabled: boolean): void {
    this.enabled = enabled
  }

  isEnabled(): boolean {
    return this.enabled
  }

  /** Record bytes downloaded by a device (called internally by fetchBlock). */
  recordUsage(deviceId: string, bytes: number): void {
    this.usageBytes.set(deviceId, (this.usageBytes.get(deviceId) ?? 0) + bytes)
    this.limits?.take(deviceId, bytes)
  }

  /** Returns bytes downloaded per device this session / current period. */
  getUsage(): Record<string, number> {
    if (this.limits) {
      return this.limits.usedByPeriod()
    }
    return Object.fromEntries(this.usageBytes)
  }

  /** Resets the usage counter for one device. */
  resetUsage(deviceId: string): void {
    this.usageBytes.delete(deviceId)
    void this.limits?.resetUsage(deviceId)
  }

  /** Sets or clears a per-device data cap (bytes). */
  setDataLimit(deviceId: string, limitBytes: number | undefined): void {
    this.dataLimitBytes.set(deviceId, limitBytes)
  }

  /** Returns the data limit for a device (undefined = no limit). */
  getDataLimit(deviceId: string): number | undefined {
    return this.dataLimitBytes.get(deviceId)
  }

  /** True if the device has exceeded its configured data limit. */
  isLimitExceeded(deviceId: string): boolean {
    if (this.limits) {
      return this.limits.limitReached(deviceId)
    }
    const limit = this.dataLimitBytes.get(deviceId)
    if (limit === undefined) return false
    return (this.usageBytes.get(deviceId) ?? 0) >= limit
  }

  /**
   * Evaluates if a download is eligible for phone offloading:
   * Requires HTTP Range support and a stable Content-Length (totalBytes > 0).
   */
  checkDownloadEligibility(download: {
    supportsRanges: boolean
    totalBytes: number
  }): PhoneEligibility {
    if (!download.supportsRanges) {
      return {
        eligible: false,
        reason: 'Server does not support HTTP Range requests'
      }
    }
    if (download.totalBytes <= 0) {
      return {
        eligible: false,
        reason: 'Server did not provide a stable Content-Length'
      }
    }
    return { eligible: true }
  }

  /**
   * Builds a PhoneDownloadNetwork object representing the phone as a network.
   */
  createPhoneNetwork(phone: PhoneConnectionInfo, enabled = true): PhoneDownloadNetwork {
    return {
      id: phone.deviceId,
      label: phone.name,
      kind: 'phone',
      transfer: 'http',
      enabled,
      status: !enabled ? 'off' : !phone.connected ? 'offline' : 'on',
      deviceId: phone.deviceId,
      cellularIp: phone.capabilities?.publicIpCellular ?? undefined,
      wifiIp: phone.capabilities?.publicIpWifi ?? undefined,
      verifiedCellular: phone.verifiedCellular,
      bytesDownloaded: 0,
      speedBytesPerSec: 0,
      retries: 0
    }
  }

  /**
   * Builds a PhoneDownloadNetwork object representing a specific phone transport (`cellular` | `wifi` | `ethernet`).
   */
  createPhoneNetworkForTransport(
    phone: PhoneConnectionInfo,
    transport: PhoneTransportKind,
    enabled = true
  ): PhoneDownloadNetwork {
    if (transport === 'cellular') {
      const net = this.createPhoneNetwork(phone, enabled)
      net.phoneTransport = 'cellular'
      return net
    }
    const state = phone.transportStates?.[transport]
    const labelSuffix = transport === 'wifi' ? 'Wi-Fi' : 'Ethernet'
    return {
      id: phoneTransportNetworkId(phone.deviceId, transport),
      label: `${phone.name} (${labelSuffix})`,
      kind: 'phone',
      transfer: 'http',
      enabled,
      status: !enabled ? 'off' : !phone.connected ? 'offline' : state?.verified ? 'on' : 'failed',
      deviceId: phone.deviceId,
      phoneTransport: transport,
      cellularIp: state?.publicIp ?? undefined,
      wifiIp: phone.capabilities?.publicIpWifi ?? undefined,
      verifiedCellular: Boolean(state?.verified),
      bytesDownloaded: 0,
      speedBytesPerSec: 0,
      retries: 0
    }
  }

  /**
   * Builds a TorrentDownloadNetwork object representing the phone as a torrent network.
   */
  createPhoneTorrentNetwork(phone: PhoneConnectionInfo, enabled = true): TorrentDownloadNetwork {
    return {
      id: phone.deviceId,
      label: phone.name,
      kind: 'phone',
      transfer: 'torrent',
      enabled,
      status: !enabled ? 'off' : !phone.connected ? 'offline' : 'on',
      deviceId: phone.deviceId,
      phoneTransport: 'cellular',
      cellularIp: phone.capabilities?.publicIpCellular ?? undefined,
      wifiIp: phone.capabilities?.publicIpWifi ?? undefined,
      verifiedCellular: phone.verifiedCellular,
      phoneState: !phone.connected
        ? 'disconnected'
        : phone.verifiedCellular
          ? 'connected'
          : 'connecting',
      bytesDownloaded: 0,
      speedBytesPerSec: 0,
      bytesUploaded: 0,
      uploadSpeedBytesPerSec: 0,
      retries: 0
    }
  }

  createPhoneTorrentNetworkForTransport(
    phone: PhoneConnectionInfo,
    transport: PhoneTransportKind,
    enabled = true
  ): TorrentDownloadNetwork {
    if (transport === 'cellular') {
      return this.createPhoneTorrentNetwork(phone, enabled)
    }
    const state = phone.transportStates?.[transport]
    const labelSuffix = transport === 'wifi' ? 'Wi-Fi' : 'Ethernet'
    return {
      id: phoneTransportNetworkId(phone.deviceId, transport),
      label: `${phone.name} (${labelSuffix})`,
      kind: 'phone',
      transfer: 'torrent',
      enabled,
      status: !enabled ? 'off' : !phone.connected ? 'offline' : state?.verified ? 'on' : 'failed',
      deviceId: phone.deviceId,
      phoneTransport: transport,
      cellularIp: state?.publicIp ?? undefined,
      wifiIp: phone.capabilities?.publicIpWifi ?? undefined,
      verifiedCellular: Boolean(state?.verified),
      phoneState: !phone.connected
        ? 'disconnected'
        : state?.verified
          ? 'connected'
          : 'error',
      bytesDownloaded: 0,
      speedBytesPerSec: 0,
      bytesUploaded: 0,
      uploadSpeedBytesPerSec: 0,
      retries: 0
    }
  }

  /**
   * Fetches a single block by sending a job to the phone over WebSocket.
   * Enforces no cookies/auth headers, verifies received length, enforces timeout,
   * handles backpressure, and releases the block on failure.
   */
  async fetchBlock(options: PhoneFetchOptions): Promise<void> {
    const {
      url,
      rangeStart,
      rangeEnd,
      networkId,
      blockIndex,
      signal,
      createDestination,
      throttle,
      onNetworkProgress,
      onProgress,
      onWriteWait
    } = options

    const { deviceId, transport, phone, verified, reason } = this.getTransportState(networkId)

    if (this.isLimitExceeded(networkId)) {
      this.logger.log('limit_reached', {
        deviceId: networkId,
        blockIndex,
        reason: 'Data limit reached'
      })
      throw new Error(`Data limit reached for phone ${networkId}`)
    }

    if (!phone || !phone.connected || !this.server) {
      this.logger.log('requeue_block', {
        deviceId: networkId,
        blockIndex,
        reason: 'Phone not connected'
      })
      throw new ConnectionError(new Error(`Phone ${networkId} is not connected`))
    }

    if (!verified) {
      this.logger.log('requeue_block', {
        deviceId: networkId,
        blockIndex,
        reason: reason ?? `Phone ${transport} not verified`
      })
      throw new Error(
        `Phone ${networkId} ineligible: ${reason ?? `not using verified ${transport}`}`
      )
    }

    const expectedBytes = rangeEnd !== null ? rangeEnd - rangeStart + 1 : null
    const jobId = `job-${blockIndex}-${randomUUID().slice(0, 8)}`
    const startedAt = Date.now()
    let lastCellularFetched = 0

    this.logger.log('job_assigned', {
      deviceId: networkId,
      blockIndex,
      rangeStart,
      rangeEnd,
      details: { jobId }
    })

    const writer = createDestination()
    let receivedBytes = 0
    let writtenBytes = 0
    let settled = false

    const WRITE_COALESCE_BYTES = 512 * 1024
    const WRITE_COALESCE_MS = 2
    let gathered = 0
    let corked = false
    let coalesceTimer: NodeJS.Timeout | null = null

    const flushWrites = (): void => {
      if (!corked) return
      corked = false
      gathered = 0
      if (coalesceTimer) {
        clearTimeout(coalesceTimer)
        coalesceTimer = null
      }
      if (!writer.closed && !writer.destroyed) {
        writer.uncork()
      }
    }

    const gather = (): void => {
      if (corked || writer.closed || writer.destroyed) return
      corked = true
      writer.cork()
      if (coalesceTimer) coalesceTimer.refresh()
      else coalesceTimer = setTimeout(() => flushWrites(), WRITE_COALESCE_MS)
    }

    const closeAndFinish = (cb: () => void): void => {
      flushWrites()
      if (coalesceTimer) {
        clearTimeout(coalesceTimer)
        coalesceTimer = null
      }
      if (writer.closed) {
        cb()
      } else {
        let finished = false
        const invoke = (): void => {
          if (finished) return
          finished = true
          clearTimeout(fallbackTimer)
          cb()
        }
        const fallbackTimer = setTimeout(() => {
          if (!writer.closed) {
            try {
              writer.destroy()
            } catch (err) {
              void err
            }
            invoke()
          }
        }, 1000)
        writer.once('close', invoke)
        if (writer.errored) {
          writer.destroy()
        } else {
          writer.end()
        }
      }
    }

    // Send job message without cookies or auth headers
    const jobMsg: JobMessage = {
      type: 'job',
      jobId,
      url,
      rangeStart,
      rangeEnd,
      ...(transport !== 'cellular' ? { transport } : {})
    }

    const sent = this.server.sendToDevice(deviceId, jobMsg)
    if (!sent) {
      this.logger.log('requeue_block', {
        deviceId: networkId,
        blockIndex,
        reason: 'Failed to send job to phone socket'
      })
      writer.destroy()
      throw new ConnectionError(new Error(`Could not send job to device ${networkId}`))
    }

    return new Promise<void>((resolve, reject) => {
      let timeoutTimer: NodeJS.Timeout | null = null

      const onWriterError = (err: Error): void => {
        fail(err, 'write_error')
      }
      writer.on('error', onWriterError)

      const cleanup = (): void => {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer)
          timeoutTimer = null
        }
        if (coalesceTimer) {
          clearTimeout(coalesceTimer)
          coalesceTimer = null
        }
        writer.off('error', onWriterError)
        this.server?.off('data-frame', onDataFrame)
        this.server?.off('message', onMessage)
        this.server?.off('device-disconnected', onDisconnect)
        signal.removeEventListener('abort', onAbort)
      }

      const endBody = (): void => {
        if (settled) return
        settled = true
        cleanup()
        onWriteWait?.(true)
        writer.once('finish', () => onWriteWait?.(false))
        closeAndFinish(() => {
          const durationMs = Math.max(1, Date.now() - startedAt)
          const speedBytesPerSec = Math.round((receivedBytes / durationMs) * 1000)
          this.logger.log('block_completed', {
            deviceId: networkId,
            blockIndex,
            bytesReceived: receivedBytes,
            durationMs,
            speedBytesPerSec
          })
          resolve()
        })
      }

      const fail = (error: Error, reason: string): void => {
        if (settled) return
        settled = true
        cleanup()
        this.logger.log('requeue_block', {
          deviceId: networkId,
          blockIndex,
          reason
        })
        closeAndFinish(() => {
          reject(error)
        })
      }

      const resetTimeout = (): void => {
        if (timeoutTimer) clearTimeout(timeoutTimer)
        timeoutTimer = setTimeout(() => {
          this.logger.log('block_timeout', {
            deviceId: networkId,
            blockIndex,
            durationMs: Date.now() - startedAt,
            reason: 'Per-block timeout exceeded'
          })
          // Try sending cancel message
          this.server?.sendToDevice(deviceId, {
            type: 'cancel',
            jobId,
            reason: 'timeout'
          })
          fail(
            new ConnectionError(
              new Error(`Phone block ${blockIndex} timed out after ${this.blockTimeoutMs}ms`)
            ),
            'block_timeout'
          )
        }, this.blockTimeoutMs)
      }

      const onDisconnect = (event: { deviceId: string; reason?: string }): void => {
        if (event.deviceId === deviceId) {
          this.logger.log('phone_disconnected', {
            deviceId: networkId,
            blockIndex,
            bytesReceived: receivedBytes,
            reason: event.reason ?? 'Socket closed'
          })
          fail(
            new ConnectionError(new Error(`Phone disconnected during block ${blockIndex}`)),
            'phone_disconnected'
          )
        }
      }

      const onAbort = (): void => {
        if (settled) return
        this.server?.sendToDevice(deviceId, {
          type: 'cancel',
          jobId,
          reason: 'aborted'
        })
        fail(new Error('Operation aborted'), 'aborted')
      }

      const onDataFrame = (event: {
        deviceId: string
        header: DataFrameHeader
        payload: Uint8Array
      }): void => {
        if (event.deviceId !== deviceId || event.header.jobId !== jobId) return
        if (settled) return

        resetTimeout()
        const chunk = event.payload
        receivedBytes += chunk.byteLength
        onNetworkProgress(receivedBytes)

        // Fall back to received chunk bytes if progress message with cellularBytesFetched was not sent
        if (lastCellularFetched === 0) {
          this.recordUsage(networkId, chunk.byteLength)
        }

        if (this.isLimitExceeded(networkId)) {
          this.server?.sendToDevice(deviceId, {
            type: 'cancel',
            jobId,
            reason: 'limit_reached'
          })
          fail(new Error(`Data limit reached for phone ${networkId}`), 'limit_reached')
          return
        }

        gather()
        const waitResult = throttle?.(chunk.byteLength)
        const wait = typeof waitResult === 'number' ? waitResult : 0
        const buf = Buffer.from(chunk)
        const chunkLen = chunk.byteLength
        const accepted = writer.write(buf, (err) => {
          if (err) {
            fail(err, 'write_error')
          } else {
            writtenBytes += chunkLen
            onProgress(writtenBytes)
          }
        })

        gathered += chunk.byteLength
        if (!accepted || gathered >= WRITE_COALESCE_BYTES || wait > 0) {
          flushWrites()
        }

        if (!accepted) {
          onWriteWait?.(true)
          writer.once('drain', () => {
            onWriteWait?.(settled)
          })
        }

        // Check completion if expected length is known
        if (expectedBytes !== null && receivedBytes >= expectedBytes) {
          if (receivedBytes !== expectedBytes) {
            fail(
              new Error(
                `Received length mismatch: expected ${expectedBytes} bytes, got ${receivedBytes} bytes`
              ),
              'length_mismatch'
            )
            return
          }
          endBody()
        }
      }

      const onMessage = (event: { deviceId: string; message: ProtocolMessage }): void => {
        if (event.deviceId !== deviceId) return
        const msg = event.message

        if (msg.type === 'error' && msg.jobId === jobId) {
          fail(
            new Error(`Phone job error: [${msg.code}] ${msg.message}`),
            `phone_error: ${msg.code}`
          )
          return
        }

        if (msg.type === 'complete' && msg.jobId === jobId) {
          if (!settled) {
            endBody()
          }
          return
        }

        if (msg.type === 'progress' && msg.jobId === jobId) {
          resetTimeout()
          if (
            typeof msg.cellularBytesFetched === 'number' &&
            msg.cellularBytesFetched > lastCellularFetched
          ) {
            const delta = msg.cellularBytesFetched - lastCellularFetched
            lastCellularFetched = msg.cellularBytesFetched
            this.recordUsage(networkId, delta)
            if (this.isLimitExceeded(networkId)) {
              this.server?.sendToDevice(deviceId, {
                type: 'cancel',
                jobId,
                reason: 'limit_reached'
              })
              fail(new Error(`Data limit reached for phone ${networkId}`), 'limit_reached')
              return
            }
          }
        }
      }

      // Start initial block timer
      resetTimeout()

      this.server?.on('data-frame', onDataFrame)
      this.server?.on('message', onMessage)
      this.server?.on('device-disconnected', onDisconnect)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }
}
