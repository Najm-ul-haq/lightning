import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import type { Writable } from 'node:stream'
import type {
  CapabilitiesMessage,
  DataFrameHeader,
  JobMessage,
  ProtocolMessage
} from '../../../shared/protocol'
import type { PhoneDownloadNetwork, PhoneEligibility } from '../../../shared/types'
import { ConnectionError } from '../../network/routes'
import type { PairingServer } from '../../pairing/pairingServer'
import { PhoneSchedulerLogger } from './schedulerLogger'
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

export interface PhoneConnectionInfo {
  deviceId: string
  name: string
  address: string
  connected: boolean
  capabilities?: CapabilitiesMessage
  verifiedCellular: boolean
  verificationReason?: string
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
  private server: PairingServer | null = null
  private phones = new Map<string, PhoneConnectionInfo>()
  private blockTimeoutMs: number
  private desktopPublicIp?: string
  private limits?: Limits

  constructor(options: PhoneBridgeOptions = {}) {
    super()
    this.logger = options.logger ?? new PhoneSchedulerLogger()
    this.blockTimeoutMs = options.blockTimeoutMs ?? DEFAULT_BLOCK_TIMEOUT_MS
    this.desktopPublicIp = options.desktopPublicIp
    this.limits = options.limits
    if (options.server) {
      this.attachServer(options.server)
    }
  }

  attachServer(server: PairingServer): void {
    this.server = server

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
  verifyCellular(
    capabilities: CapabilitiesMessage
  ): { verified: boolean; reason?: string } {
    if (!capabilities.cellularAvailable) {
      return { verified: false, reason: 'Cellular data is unavailable on the phone' }
    }
    if (
      capabilities.publicIpCellular &&
      capabilities.publicIpWifi &&
      capabilities.publicIpCellular === capabilities.publicIpWifi
    ) {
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
    const verification = this.verifyCellular(capabilities)
    phone.verifiedCellular = verification.verified
    phone.verificationReason = verification.reason

    if (!verification.verified) {
      this.logger.log('ineligible', {
        deviceId,
        reason: verification.reason ?? 'Failed cellular verification'
      })
    }

    this.emit('phone-updated', phone)
  }

  getPhone(deviceId: string): PhoneConnectionInfo | undefined {
    return this.phones.get(deviceId)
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

    if (this.isLimitExceeded(networkId)) {
      this.logger.log('limit_reached', {
        deviceId: networkId,
        blockIndex,
        reason: 'Data limit reached'
      })
      throw new Error(`Data limit reached for phone ${networkId}`)
    }

    const phone = this.phones.get(networkId)
    if (!phone || !phone.connected || !this.server) {
      this.logger.log('requeue_block', {
        deviceId: networkId,
        blockIndex,
        reason: 'Phone not connected'
      })
      throw new ConnectionError(new Error(`Phone ${networkId} is not connected`))
    }

    if (!phone.verifiedCellular) {
      this.logger.log('requeue_block', {
        deviceId: networkId,
        blockIndex,
        reason: phone.verificationReason ?? 'Phone not verified on cellular'
      })
      throw new Error(
        `Phone ${networkId} ineligible: ${phone.verificationReason ?? 'not using mobile data'}`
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

    // Send job message without cookies or auth headers
    const jobMsg: JobMessage = {
      type: 'job',
      jobId,
      url,
      rangeStart,
      rangeEnd
    }

    const sent = this.server.sendToDevice(networkId, jobMsg)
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
        writer.off('error', onWriterError)
        this.server?.off('data-frame', onDataFrame)
        this.server?.off('message', onMessage)
        this.server?.off('device-disconnected', onDisconnect)
        signal.removeEventListener('abort', onAbort)
      }

      const fail = (error: Error, reason: string): void => {
        if (settled) return
        settled = true
        cleanup()
        try {
          if (!writer.closed) {
            if (writer.errored) writer.destroy()
            else writer.end()
          }
        } catch {
          // Ignored
        }
        this.logger.log('requeue_block', {
          deviceId: networkId,
          blockIndex,
          reason
        })
        reject(error)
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
          this.server?.sendToDevice(networkId, {
            type: 'cancel',
            jobId,
            reason: 'timeout'
          })
          fail(
            new ConnectionError(new Error(`Phone block ${blockIndex} timed out after ${this.blockTimeoutMs}ms`)),
            'block_timeout'
          )
        }, this.blockTimeoutMs)
      }

      const onDisconnect = (event: { deviceId: string; reason?: string }): void => {
        if (event.deviceId === networkId) {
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
        settled = true
        cleanup()
        this.server?.sendToDevice(networkId, {
          type: 'cancel',
          jobId,
          reason: 'aborted'
        })
        try {
          if (!writer.closed) {
            if (writer.errored) writer.destroy()
            else writer.end()
          }
        } catch {
          // Ignored
        }
        reject(new Error('Operation aborted'))
      }

      const onDataFrame = async (event: {
        deviceId: string
        header: DataFrameHeader
        payload: Uint8Array
      }): Promise<void> => {
        if (event.deviceId !== networkId || event.header.jobId !== jobId) return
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
          this.server?.sendToDevice(networkId, {
            type: 'cancel',
            jobId,
            reason: 'limit_reached'
          })
          fail(new Error(`Data limit reached for phone ${networkId}`), 'limit_reached')
          return
        }

        // Throttle backpressure
        const delayResult = throttle(chunk.byteLength)
        const delayMs = typeof delayResult === 'number' ? delayResult : await delayResult
        if (typeof delayMs === 'number' && delayMs > 0) {
          await new Promise((r) => setTimeout(r, delayMs))
        }

        // Destination writer backpressure
        const accepted = writer.write(Buffer.from(chunk))
        writtenBytes += chunk.byteLength
        onProgress(writtenBytes)

        if (!accepted) {
          onWriteWait?.(true)
          await new Promise<void>((r) => writer.once('drain', r))
          onWriteWait?.(false)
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

          settled = true
          cleanup()
          writer.end(() => {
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
      }

      const onMessage = (event: { deviceId: string; message: ProtocolMessage }): void => {
        if (event.deviceId !== networkId) return
        const msg = event.message

        if (msg.type === 'error' && msg.jobId === jobId) {
          fail(
            new Error(`Phone job error: [${msg.code}] ${msg.message}`),
            `phone_error: ${msg.code}`
          )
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
              this.server?.sendToDevice(networkId, {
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
