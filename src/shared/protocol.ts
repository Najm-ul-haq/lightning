/**
 * Protocol version for desktop-phone communication.
 * Incremented whenever breaking changes are made to message structures.
 */
export const PROTOCOL_VERSION = 1

/**
 * Explicit limits for protocol safety and resource protection.
 */
export const MIN_BLOCK_BYTES = 1024 * 1024 // 1 MiB minimum block size
export const DEFAULT_MAX_BLOCK_BYTES = 8 * 1024 * 1024 // 8 MiB default maximum
export const MAX_BLOCK_BYTES = DEFAULT_MAX_BLOCK_BYTES
export const MAX_MESSAGE_SIZE_BYTES = 64 * 1024 // 64 KiB for JSON control messages
export const MAX_PENDING_JOBS = 16

/**
 * QR Code payload structure presented on the desktop for the phone to scan.
 */
export interface QrPairingPayload {
  version: number
  addresses: string[]
  port: number
  token: string
  certFingerprint?: string
  serverName: string
}

/**
 * Initial handshake from phone to desktop.
 * If token is present, indicates an initial pairing attempt.
 * If token is omitted, indicates reconnection of an already-paired device.
 */
export interface HelloMessage {
  type: 'hello'
  version: number
  deviceId: string
  deviceName: string
  token?: string
}

/**
 * Authentication challenge sent by the desktop to a reconnecting device.
 */
export interface AuthChallengeMessage {
  type: 'auth_challenge'
  nonce: string
}

/**
 * Authentication response sent by the phone with HMAC-SHA256(deviceSecret, nonce).
 */
export interface AuthResponseMessage {
  type: 'auth_response'
  deviceId: string
  hmac: string
}

/**
 * Authentication success confirmation sent by the desktop.
 * On first pairing, includes the issued long-term device secret.
 */
export interface AuthSuccessMessage {
  type: 'auth_success'
  deviceSecret?: string
}

/**
 * Capabilities reported by the phone.
 * Cellular status and public IP comparison are critical to proving true mobile data routing.
 */
export interface CapabilitiesMessage {
  type: 'capabilities'
  cellularAvailable: boolean
  publicIpCellular?: string | null
  publicIpWifi?: string | null
}

/**
 * Download job assigned to the phone.
 */
export interface JobMessage {
  type: 'job'
  jobId: string
  url: string
  rangeStart: number
  rangeEnd: number | null
}

/**
 * Data frame metadata describing a chunk of bytes returned from the phone.
 */
export interface DataFrameHeader {
  type: 'data_header'
  jobId: string
  offset: number
  length: number
}

/**
 * Intermediate progress report for a job in flight on the phone.
 */
export interface ProgressMessage {
  type: 'progress'
  jobId: string
  bytesDownloaded: number
  speedBytesPerSec: number
  /** Additive counter of cellular bytes actually fetched by the phone for this job. */
  cellularBytesFetched?: number
}

/**
 * Error notification from either side.
 */
export interface ErrorMessage {
  type: 'error'
  jobId?: string
  code: string
  message: string
  fatal?: boolean
}

/**
 * Job cancellation requested by the desktop.
 */
export interface CancelMessage {
  type: 'cancel'
  jobId: string
  reason?: string
}

/**
 * Heartbeat ping message.
 */
export interface PingMessage {
  type: 'ping'
  timestamp: number
}

/**
 * Heartbeat pong response.
 */
export interface PongMessage {
  type: 'pong'
  timestamp: number
}

/**
 * Discriminated union of all supported protocol messages.
 */
export type ProtocolMessage =
  | HelloMessage
  | AuthChallengeMessage
  | AuthResponseMessage
  | AuthSuccessMessage
  | CapabilitiesMessage
  | JobMessage
  | DataFrameHeader
  | ProgressMessage
  | ErrorMessage
  | CancelMessage
  | PingMessage
  | PongMessage

export type MessageType = ProtocolMessage['type']

export type ValidationResult =
  { valid: true; message: ProtocolMessage } | { valid: false; error: string }

const VALID_MESSAGE_TYPES = new Set<string>([
  'hello',
  'auth_challenge',
  'auth_response',
  'auth_success',
  'capabilities',
  'job',
  'data_header',
  'progress',
  'error',
  'cancel',
  'ping',
  'pong'
])

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val)
}

function isNonEmptyString(val: unknown, maxLen = 256): val is string {
  return typeof val === 'string' && val.length > 0 && val.length <= maxLen
}

function isSafeInteger(val: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): val is number {
  return typeof val === 'number' && Number.isSafeInteger(val) && val >= min && val <= max
}

/**
 * Validates any parsed or unknown object into a typed ProtocolMessage.
 * Returns an error description instead of throwing, ensuring no unhandled crashes.
 */
export function validateMessage(raw: unknown): ValidationResult {
  if (!isRecord(raw)) {
    return { valid: false, error: 'Message must be a non-null object' }
  }

  const type = raw['type']
  if (typeof type !== 'string' || !VALID_MESSAGE_TYPES.has(type)) {
    return { valid: false, error: `Unknown or missing message type: ${String(type)}` }
  }

  switch (type as MessageType) {
    case 'hello': {
      const version = raw['version']
      if (typeof version !== 'number' || !Number.isInteger(version)) {
        return { valid: false, error: 'Hello message requires integer version' }
      }
      if (version !== PROTOCOL_VERSION) {
        return {
          valid: false,
          error: `Protocol version mismatch: expected ${PROTOCOL_VERSION}, got ${version}`
        }
      }
      if (!isNonEmptyString(raw['deviceId'], 128)) {
        return { valid: false, error: 'Hello message requires deviceId (1-128 chars)' }
      }
      if (!isNonEmptyString(raw['deviceName'], 128)) {
        return { valid: false, error: 'Hello message requires deviceName (1-128 chars)' }
      }
      if (raw['token'] !== undefined && !isNonEmptyString(raw['token'], 256)) {
        return { valid: false, error: 'Invalid token in hello message' }
      }
      return {
        valid: true,
        message: {
          type: 'hello',
          version,
          deviceId: raw['deviceId'],
          deviceName: raw['deviceName'],
          token: raw['token'] as string | undefined
        }
      }
    }

    case 'auth_challenge': {
      if (!isNonEmptyString(raw['nonce'], 128)) {
        return { valid: false, error: 'Auth challenge requires nonce string' }
      }
      return {
        valid: true,
        message: { type: 'auth_challenge', nonce: raw['nonce'] }
      }
    }

    case 'auth_response': {
      if (!isNonEmptyString(raw['deviceId'], 128)) {
        return { valid: false, error: 'Auth response requires deviceId' }
      }
      if (!isNonEmptyString(raw['hmac'], 128)) {
        return { valid: false, error: 'Auth response requires hmac string' }
      }
      return {
        valid: true,
        message: {
          type: 'auth_response',
          deviceId: raw['deviceId'],
          hmac: raw['hmac']
        }
      }
    }

    case 'auth_success': {
      if (raw['deviceSecret'] !== undefined && !isNonEmptyString(raw['deviceSecret'], 256)) {
        return { valid: false, error: 'Invalid deviceSecret in auth success' }
      }
      return {
        valid: true,
        message: {
          type: 'auth_success',
          deviceSecret: raw['deviceSecret'] as string | undefined
        }
      }
    }

    case 'capabilities': {
      if (typeof raw['cellularAvailable'] !== 'boolean') {
        return { valid: false, error: 'Capabilities requires boolean cellularAvailable' }
      }
      const publicIpCellular = raw['publicIpCellular']
      if (
        publicIpCellular !== undefined &&
        publicIpCellular !== null &&
        typeof publicIpCellular !== 'string'
      ) {
        return { valid: false, error: 'Invalid publicIpCellular in capabilities' }
      }
      const publicIpWifi = raw['publicIpWifi']
      if (publicIpWifi !== undefined && publicIpWifi !== null && typeof publicIpWifi !== 'string') {
        return { valid: false, error: 'Invalid publicIpWifi in capabilities' }
      }
      return {
        valid: true,
        message: {
          type: 'capabilities',
          cellularAvailable: raw['cellularAvailable'],
          publicIpCellular: publicIpCellular as string | null | undefined,
          publicIpWifi: publicIpWifi as string | null | undefined
        }
      }
    }

    case 'job': {
      if (!isNonEmptyString(raw['jobId'], 128)) {
        return { valid: false, error: 'Job requires jobId' }
      }
      if (!isNonEmptyString(raw['url'], 4096)) {
        return { valid: false, error: 'Job requires url' }
      }
      if (!isSafeInteger(raw['rangeStart'], 0)) {
        return { valid: false, error: 'Job requires non-negative integer rangeStart' }
      }
      const rangeEnd = raw['rangeEnd']
      if (rangeEnd !== null && !isSafeInteger(rangeEnd, raw['rangeStart'])) {
        return { valid: false, error: 'Job rangeEnd must be null or integer >= rangeStart' }
      }
      if (rangeEnd !== null && rangeEnd - raw['rangeStart'] + 1 > MAX_BLOCK_BYTES) {
        return {
          valid: false,
          error: `Job range exceeds maximum block size (${MAX_BLOCK_BYTES} bytes)`
        }
      }
      return {
        valid: true,
        message: {
          type: 'job',
          jobId: raw['jobId'],
          url: raw['url'],
          rangeStart: raw['rangeStart'],
          rangeEnd: rangeEnd as number | null
        }
      }
    }

    case 'data_header': {
      if (!isNonEmptyString(raw['jobId'], 128)) {
        return { valid: false, error: 'Data header requires jobId' }
      }
      if (!isSafeInteger(raw['offset'], 0)) {
        return { valid: false, error: 'Data header requires non-negative integer offset' }
      }
      if (!isSafeInteger(raw['length'], 1, MAX_BLOCK_BYTES)) {
        return { valid: false, error: 'Data header requires length between 1 and MAX_BLOCK_BYTES' }
      }
      return {
        valid: true,
        message: {
          type: 'data_header',
          jobId: raw['jobId'],
          offset: raw['offset'],
          length: raw['length']
        }
      }
    }

    case 'progress': {
      if (!isNonEmptyString(raw['jobId'], 128)) {
        return { valid: false, error: 'Progress requires jobId' }
      }
      if (!isSafeInteger(raw['bytesDownloaded'], 0)) {
        return { valid: false, error: 'Progress requires non-negative integer bytesDownloaded' }
      }
      if (
        typeof raw['speedBytesPerSec'] !== 'number' ||
        !Number.isFinite(raw['speedBytesPerSec']) ||
        raw['speedBytesPerSec'] < 0
      ) {
        return { valid: false, error: 'Progress requires non-negative number speedBytesPerSec' }
      }
      const cellularBytesFetched = raw['cellularBytesFetched']
      if (cellularBytesFetched !== undefined && !isSafeInteger(cellularBytesFetched, 0)) {
        return { valid: false, error: 'Progress requires non-negative integer cellularBytesFetched' }
      }
      return {
        valid: true,
        message: {
          type: 'progress',
          jobId: raw['jobId'],
          bytesDownloaded: raw['bytesDownloaded'],
          speedBytesPerSec: raw['speedBytesPerSec'],
          cellularBytesFetched: cellularBytesFetched as number | undefined
        }
      }
    }

    case 'error': {
      if (!isNonEmptyString(raw['code'], 64)) {
        return { valid: false, error: 'Error requires code string' }
      }
      if (!isNonEmptyString(raw['message'], 1024)) {
        return { valid: false, error: 'Error requires message string' }
      }
      const jobId = raw['jobId']
      if (jobId !== undefined && !isNonEmptyString(jobId, 128)) {
        return { valid: false, error: 'Invalid jobId in error' }
      }
      const fatal = raw['fatal']
      if (fatal !== undefined && typeof fatal !== 'boolean') {
        return { valid: false, error: 'Invalid fatal flag in error' }
      }
      return {
        valid: true,
        message: {
          type: 'error',
          code: raw['code'],
          message: raw['message'],
          jobId: jobId as string | undefined,
          fatal: fatal as boolean | undefined
        }
      }
    }

    case 'cancel': {
      if (!isNonEmptyString(raw['jobId'], 128)) {
        return { valid: false, error: 'Cancel requires jobId' }
      }
      const reason = raw['reason']
      if (reason !== undefined && !isNonEmptyString(reason, 512)) {
        return { valid: false, error: 'Invalid reason in cancel' }
      }
      return {
        valid: true,
        message: {
          type: 'cancel',
          jobId: raw['jobId'],
          reason: reason as string | undefined
        }
      }
    }

    case 'ping': {
      if (typeof raw['timestamp'] !== 'number' || !Number.isFinite(raw['timestamp'])) {
        return { valid: false, error: 'Ping requires numeric timestamp' }
      }
      return {
        valid: true,
        message: { type: 'ping', timestamp: raw['timestamp'] }
      }
    }

    case 'pong': {
      if (typeof raw['timestamp'] !== 'number' || !Number.isFinite(raw['timestamp'])) {
        return { valid: false, error: 'Pong requires numeric timestamp' }
      }
      return {
        valid: true,
        message: { type: 'pong', timestamp: raw['timestamp'] }
      }
    }
  }
}

/**
 * Validates a parsed QR code payload.
 */
export function validateQrPayload(raw: unknown): QrPairingPayload | null {
  if (!isRecord(raw)) return null
  if (raw['version'] !== PROTOCOL_VERSION) return null
  if (!Array.isArray(raw['addresses']) || raw['addresses'].length === 0) return null
  if (!raw['addresses'].every((addr) => typeof addr === 'string' && addr.length > 0)) return null
  if (!isSafeInteger(raw['port'], 1, 65535)) return null
  if (!isNonEmptyString(raw['token'], 256)) return null
  if (!isNonEmptyString(raw['serverName'], 128)) return null
  const certFingerprint = raw['certFingerprint']
  if (certFingerprint !== undefined && !isNonEmptyString(certFingerprint, 128)) return null
  return {
    version: raw['version'],
    addresses: raw['addresses'] as string[],
    port: raw['port'],
    token: raw['token'],
    serverName: raw['serverName'],
    certFingerprint: certFingerprint as string | undefined
  }
}

/**
 * Encodes a data header and binary chunk payload into an atomic binary frame:
 * [4 bytes big-endian header length]
 * [headerLength bytes: UTF-8 encoded DataFrameHeader JSON]
 * [payloadLength bytes: raw chunk payload]
 *
 * Uses standard Uint8Array and DataView (no Node-specific imports) so it is
 * universally consumable by Android React Native, browser, and Node.
 */
export function encodeDataFrame(header: DataFrameHeader, payload: Uint8Array): Uint8Array {
  const encoder = new TextEncoder()
  const headerBytes = encoder.encode(JSON.stringify(header))
  const totalLength = 4 + headerBytes.byteLength + payload.byteLength
  const out = new Uint8Array(totalLength)
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength)
  view.setUint32(0, headerBytes.byteLength, false)
  out.set(headerBytes, 4)
  out.set(payload, 4 + headerBytes.byteLength)
  return out
}

/**
 * Decodes an atomic binary data frame into its typed DataFrameHeader and payload.
 * Returns null if the frame is malformed, truncated, or invalid.
 */
export function decodeDataFrame(
  data: Uint8Array
): { header: DataFrameHeader; payload: Uint8Array } | null {
  if (data.byteLength < 4) return null
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const headerLen = view.getUint32(0, false)
  if (data.byteLength < 4 + headerLen) return null
  try {
    const decoder = new TextDecoder('utf-8')
    const headerStr = decoder.decode(data.subarray(4, 4 + headerLen))
    const parsed = JSON.parse(headerStr)
    const res = validateMessage(parsed)
    if (!res.valid || res.message.type !== 'data_header') return null
    const payload = data.subarray(4 + headerLen)
    if (payload.byteLength !== res.message.length) return null
    return { header: res.message, payload }
  } catch {
    return null
  }
}
