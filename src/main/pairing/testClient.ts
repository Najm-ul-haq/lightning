import crypto from 'node:crypto'
import http, { type IncomingMessage } from 'node:http'
import https from 'node:https'
import type { TLSSocket } from 'node:tls'
import WebSocket, { type RawData } from 'ws'
import {
  type CapabilitiesMessage,
  type DataFrameHeader,
  encodeDataFrame,
  type JobMessage,
  PROTOCOL_VERSION,
  type ProtocolMessage,
  validateMessage
} from '../../shared/protocol'

export interface AutoDownloadOptions {
  speedBytesPerSec?: number
  chunkSize?: number
  chunkDelayMs?: number
  cutAfterBytes?: number
  onJobReceived?: (job: JobMessage) => void
  onChunkSent?: (bytesSent: number, totalJobBytes: number) => void
}

export interface TestClientOptions {
  deviceId?: string
  deviceName?: string
  ca?: string
  rejectUnauthorized?: boolean
  pinnedFingerprint?: string
  autoDownload?: AutoDownloadOptions
}

export class TestClient {
  readonly deviceId: string
  readonly deviceName: string
  private deviceSecret: string | null = null
  private ws: WebSocket | null = null
  private options: TestClientOptions
  private autoDownload?: AutoDownloadOptions
  private activeJobs = new Map<string, { abort: AbortController }>()
  readonly jobsReceived: JobMessage[] = []
  readonly cancelReceived: string[] = []

  constructor(options: TestClientOptions = {}) {
    this.deviceId = options.deviceId ?? `test-device-${crypto.randomBytes(4).toString('hex')}`
    this.deviceName = options.deviceName ?? 'Android Phone (Simulated)'
    this.options = options
    this.autoDownload = options.autoDownload
  }

  setAutoDownload(options?: AutoDownloadOptions): void {
    this.autoDownload = options
  }

  getSecret(): string | null {
    return this.deviceSecret
  }

  setSecret(secret: string | null): void {
    this.deviceSecret = secret
  }

  isOpen(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN
  }

  /**
   * Connects to the desktop pairing server and performs either initial pairing (if token provided)
   * or challenge-response authentication (if secret is known).
   */
  async connect(url: string, pairingToken?: string): Promise<ProtocolMessage> {
    const ws = new WebSocket(url, {
      ca: this.options.ca,
      rejectUnauthorized: this.options.rejectUnauthorized ?? false
    })
    this.ws = ws

    return new Promise((resolve, reject) => {
      let settled = false
      let fingerprintVerified = !this.options.pinnedFingerprint

      const timeout = setTimeout(() => {
        if (!settled) {
          settled = true
          ws.terminate()
          reject(new Error('Connection timed out'))
        }
      }, 10_000)

      ws.on('upgrade', (response: IncomingMessage) => {
        if (this.options.pinnedFingerprint) {
          const socket = response.socket as TLSSocket
          if (socket && typeof socket.getPeerCertificate === 'function') {
            const cert = socket.getPeerCertificate()
            const raw = cert?.raw
            if (!raw) {
              if (!settled) {
                settled = true
                clearTimeout(timeout)
                ws.terminate()
                reject(new Error('No server certificate presented'))
              }
              return
            }
            const actualFingerprint = crypto
              .createHash('sha256')
              .update(raw)
              .digest('hex')
              .toLowerCase()
            const expectedFingerprint = this.options.pinnedFingerprint
              .replace(/:/g, '')
              .toLowerCase()
            if (actualFingerprint !== expectedFingerprint) {
              if (!settled) {
                settled = true
                clearTimeout(timeout)
                ws.terminate()
                reject(
                  new Error(
                    `Certificate fingerprint mismatch: expected ${expectedFingerprint}, got ${actualFingerprint}`
                  )
                )
              }
              return
            }
            fingerprintVerified = true
          }
        }
      })

      ws.on('open', () => {
        if (!fingerprintVerified) {
          if (!settled) {
            settled = true
            clearTimeout(timeout)
            ws.terminate()
            reject(new Error('Certificate fingerprint could not be verified'))
          }
          return
        }

        // Send initial hello
        const helloMsg: ProtocolMessage = {
          type: 'hello',
          version: PROTOCOL_VERSION,
          deviceId: this.deviceId,
          deviceName: this.deviceName,
          token: pairingToken
        }
        ws.send(JSON.stringify(helloMsg))
      })

      ws.on('message', (rawData) => {
        let parsed: unknown
        try {
          parsed = JSON.parse(rawData.toString('utf8'))
        } catch (e) {
          if (!settled) {
            settled = true
            clearTimeout(timeout)
            reject(e)
          }
          return
        }

        const res = validateMessage(parsed)
        if (!res.valid) {
          if (!settled) {
            settled = true
            clearTimeout(timeout)
            reject(new Error(`Invalid protocol message: ${res.error}`))
          }
          return
        }

        const msg = res.message

        if (msg.type === 'auth_success') {
          if (msg.deviceSecret) {
            this.deviceSecret = msg.deviceSecret
          }
          if (!settled) {
            settled = true
            clearTimeout(timeout)
            resolve(msg)
          }
          return
        }

        if (msg.type === 'auth_challenge') {
          if (!this.deviceSecret) {
            if (!settled) {
              settled = true
              clearTimeout(timeout)
              reject(new Error('Received auth_challenge but client has no stored device secret'))
            }
            return
          }

          const hmac = crypto
            .createHmac('sha256', this.deviceSecret)
            .update(msg.nonce)
            .digest('hex')

          const authResp: ProtocolMessage = {
            type: 'auth_response',
            deviceId: this.deviceId,
            hmac
          }
          ws.send(JSON.stringify(authResp))
          return
        }

        if (msg.type === 'error') {
          if (!settled) {
            settled = true
            clearTimeout(timeout)
            reject(new Error(`Server error [${msg.code}]: ${msg.message}`))
          }
          return
        }

        if (msg.type === 'job') {
          this.jobsReceived.push(msg)
          const opts = this.autoDownload ?? this.options.autoDownload
          opts?.onJobReceived?.(msg)
          if (opts) {
            void this.executeJob(msg, opts).catch(() => {})
          }
          return
        }

        if (msg.type === 'cancel') {
          this.cancelReceived.push(msg.jobId)
          const active = this.activeJobs.get(msg.jobId)
          if (active) {
            active.abort.abort()
            this.activeJobs.delete(msg.jobId)
          }
          return
        }
      })

      ws.on('error', (err) => {
        if (!settled) {
          settled = true
          clearTimeout(timeout)
          reject(err)
        }
      })

      ws.on('close', (code, reason) => {
        if (!settled) {
          settled = true
          clearTimeout(timeout)
          reject(new Error(`WebSocket closed unexpectedly: ${code} ${reason.toString()}`))
        }
      })
    })
  }

  send(msg: ProtocolMessage): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('TestClient WebSocket is not open')
    }
    this.ws.send(JSON.stringify(msg))
  }

  async sendPing(): Promise<number> {
    const timestamp = Date.now()
    return new Promise((resolve, reject) => {
      const handler = (rawData: RawData): void => {
        try {
          const parsed = JSON.parse(rawData.toString('utf8'))
          if (parsed.type === 'pong' && parsed.timestamp === timestamp) {
            this.ws?.off('message', handler)
            resolve(Date.now() - timestamp)
          }
        } catch {
          // Ignore non-matching message
        }
      }
      this.ws?.on('message', handler)
      this.send({ type: 'ping', timestamp })
      setTimeout(() => {
        this.ws?.off('message', handler)
        reject(new Error('Ping timeout'))
      }, 5000)
    })
  }

  sendCapabilities(capabilities: Omit<CapabilitiesMessage, 'type'>): void {
    this.send({
      type: 'capabilities',
      ...capabilities
    })
  }

  private async executeJob(job: JobMessage, options: AutoDownloadOptions): Promise<void> {
    const controller = new AbortController()
    this.activeJobs.set(job.jobId, { abort: controller })

    const rangeHeader =
      job.rangeEnd !== null
        ? `bytes=${job.rangeStart}-${job.rangeEnd}`
        : `bytes=${job.rangeStart}-`

    const url = new URL(job.url)
    const client = url.protocol === 'https:' ? https : http

    let currentOffset = 0
    let totalSent = 0
    const chunkSize = options.chunkSize ?? 32 * 1024

    try {
      await new Promise<void>((resolve, reject) => {
        if (controller.signal.aborted) {
          return resolve()
        }

        const req = client.request(
          url,
          {
            method: 'GET',
            headers: {
              Range: rangeHeader
            },
            signal: controller.signal
          },
          (res) => {
            if (res.statusCode && res.statusCode >= 400) {
              this.send({
                type: 'error',
                jobId: job.jobId,
                code: 'HTTP_ERROR',
                message: `HTTP status ${res.statusCode}`
              })
              return reject(new Error(`HTTP status ${res.statusCode}`))
            }

            let buffer = Buffer.alloc(0)

            res.on('data', async (chunk: Buffer) => {
              res.pause()
              buffer = Buffer.concat([buffer, chunk])

              while (buffer.length >= chunkSize) {
                const slice = buffer.subarray(0, chunkSize)
                buffer = buffer.subarray(chunkSize)

                if (options.cutAfterBytes && totalSent + slice.length >= options.cutAfterBytes) {
                  const allowed = options.cutAfterBytes - totalSent
                  if (allowed > 0) {
                    const partial = slice.subarray(0, allowed)
                    const header: DataFrameHeader = {
                      type: 'data_header',
                      jobId: job.jobId,
                      offset: currentOffset,
                      length: partial.length
                    }
                    this.ws?.send(encodeDataFrame(header, partial))
                    totalSent += partial.length
                  }
                  // Simulate sudden disconnect!
                  this.close()
                  return
                }

                const header: DataFrameHeader = {
                  type: 'data_header',
                  jobId: job.jobId,
                  offset: currentOffset,
                  length: slice.length
                }
                this.ws?.send(encodeDataFrame(header, slice))
                currentOffset += slice.length
                totalSent += slice.length
                options.onChunkSent?.(
                  totalSent,
                  job.rangeEnd !== null ? job.rangeEnd - job.rangeStart + 1 : totalSent
                )

                if (options.chunkDelayMs) {
                  await new Promise((r) => setTimeout(r, options.chunkDelayMs))
                } else if (options.speedBytesPerSec) {
                  const delayMs = (slice.length / options.speedBytesPerSec) * 1000
                  await new Promise((r) => setTimeout(r, delayMs))
                }
              }

              res.resume()
            })

            res.on('end', async () => {
              if (buffer.length > 0) {
                if (options.cutAfterBytes && totalSent + buffer.length >= options.cutAfterBytes) {
                  this.close()
                  return
                }
                const header: DataFrameHeader = {
                  type: 'data_header',
                  jobId: job.jobId,
                  offset: currentOffset,
                  length: buffer.length
                }
                this.ws?.send(encodeDataFrame(header, buffer))
                totalSent += buffer.length
              }
              resolve()
            })

            res.on('error', (err) => {
              this.send({
                type: 'error',
                jobId: job.jobId,
                code: 'STREAM_ERROR',
                message: err.message
              })
              reject(err)
            })
          }
        )

        req.on('error', (err) => {
          if (!controller.signal.aborted) {
            this.send({
              type: 'error',
              jobId: job.jobId,
              code: 'FETCH_ERROR',
              message: err.message
            })
            reject(err)
          }
        })

        controller.signal.addEventListener('abort', () => {
          req.destroy()
          resolve()
        })

        req.end()
      })
    } finally {
      this.activeJobs.delete(job.jobId)
    }
  }

  close(): void {
    if (this.ws) {
      try {
        this.ws.close()
      } catch {
        // Ignored
      }
      this.ws = null
    }
  }
}
