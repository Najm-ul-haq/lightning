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

export type PhoneTransportKind = 'cellular' | 'wifi' | 'ethernet'

export interface PhoneTransportStatus {
  transport: PhoneTransportKind
  available: boolean
  validated: boolean
  metered: boolean
  roaming?: boolean
  publicIp?: string | null
  reason?: string | null
}

/**
 * Capabilities reported by the phone.
 * Cellular status and public IP comparison are critical to proving true mobile data routing.
 * `transports` carries per-transport status (cellular, wifi, ethernet) when supported.
 */
export interface CapabilitiesMessage {
  type: 'capabilities'
  cellularAvailable: boolean
  publicIpCellular?: string | null
  publicIpWifi?: string | null
  cellularReason?: string | null
  transports?: PhoneTransportStatus[]
}

/**
 * Authoritative cellular verification result sent from desktop to phone.
 */
export interface VerificationResultMessage {
  type: 'verification_result'
  verified: boolean
  reason?: string | null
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
  /** Target Android transport (`'cellular'` default if omitted for backward compatibility). */
  transport?: PhoneTransportKind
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
 * Completion notification sent by the phone when a job stream finishes.
 */
export interface CompleteMessage {
  type: 'complete'
  jobId: string
  bytesDownloaded?: number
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
 * Request phone to open an outbound TCP connection over cellular.
 */
export interface TcpOpenMessage {
  type: 'tcp_open'
  connId: string
  host: string
  port: number
  transport?: PhoneTransportKind
}

/**
 * Confirmation from phone that outbound cellular TCP connection is established.
 */
export interface TcpOpenedMessage {
  type: 'tcp_opened'
  connId: string
  remoteAddress?: string
  remotePort?: number
}

/**
 * Notification from either side to close/reset a tunneled TCP connection.
 */
export interface TcpCloseMessage {
  type: 'tcp_close'
  connId: string
  reason?: string
}

/**
 * Binary frame header for tunneled TCP stream bytes.
 */
export interface TcpDataFrameHeader {
  type: 'tcp_data'
  connId: string
  length: number
}

/**
 * Request phone to bind an outbound UDP socket on cellular.
 */
export interface UdpOpenMessage {
  type: 'udp_open'
  sockId: string
  transport?: PhoneTransportKind
}

/**
 * Confirmation from phone that cellular UDP socket is bound.
 */
export interface UdpOpenedMessage {
  type: 'udp_opened'
  sockId: string
  port: number
  address?: string
}

/**
 * Notification from either side to close a tunneled UDP socket.
 */
export interface UdpCloseMessage {
  type: 'udp_close'
  sockId: string
}

/**
 * Binary frame header for a tunneled UDP datagram.
 */
export interface UdpDataFrameHeader {
  type: 'udp_data'
  sockId: string
  host: string
  port: number
  length: number
}

/**
 * Request phone to resolve a hostname over cellular DNS.
 */
export interface DnsLookupMessage {
  type: 'dns_lookup'
  reqId: string
  host: string
  transport?: PhoneTransportKind
}

/**
 * DNS resolution result from phone cellular network.
 */
export interface DnsResultMessage {
  type: 'dns_result'
  reqId: string
  address?: string
  error?: string
}

export type BinaryFrameHeader = DataFrameHeader | TcpDataFrameHeader | UdpDataFrameHeader

/**
 * Discriminated union of all supported protocol messages.
 */
export type ProtocolMessage =
  | HelloMessage
  | AuthChallengeMessage
  | AuthResponseMessage
  | AuthSuccessMessage
  | CapabilitiesMessage
  | VerificationResultMessage
  | JobMessage
  | DataFrameHeader
  | ProgressMessage
  | CompleteMessage
  | ErrorMessage
  | CancelMessage
  | PingMessage
  | PongMessage
  | TcpOpenMessage
  | TcpOpenedMessage
  | TcpCloseMessage
  | TcpDataFrameHeader
  | UdpOpenMessage
  | UdpOpenedMessage
  | UdpCloseMessage
  | UdpDataFrameHeader
  | DnsLookupMessage
  | DnsResultMessage

export type MessageType = ProtocolMessage['type']

export type ValidationResult =
  { valid: true; message: ProtocolMessage } | { valid: false; error: string }

const VALID_MESSAGE_TYPES = new Set<string>([
  'hello',
  'auth_challenge',
  'auth_response',
  'auth_success',
  'capabilities',
  'verification_result',
  'job',
  'data_header',
  'progress',
  'complete',
  'error',
  'cancel',
  'ping',
  'pong',
  'tcp_open',
  'tcp_opened',
  'tcp_close',
  'tcp_data',
  'udp_open',
  'udp_opened',
  'udp_close',
  'udp_data',
  'dns_lookup',
  'dns_result'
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

const VALID_TRANSPORTS = new Set<string>(['cellular', 'wifi', 'ethernet'])

function isValidTransport(val: unknown): val is PhoneTransportKind {
  return typeof val === 'string' && VALID_TRANSPORTS.has(val)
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
      const cellularReason = raw['cellularReason']
      if (
        cellularReason !== undefined &&
        cellularReason !== null &&
        typeof cellularReason !== 'string'
      ) {
        return { valid: false, error: 'Invalid cellularReason in capabilities' }
      }
      const rawTransports = raw['transports']
      let transports: PhoneTransportStatus[] | undefined
      if (rawTransports !== undefined) {
        if (!Array.isArray(rawTransports)) {
          return { valid: false, error: 'Invalid transports array in capabilities' }
        }
        transports = []
        for (const entry of rawTransports) {
          if (!isRecord(entry) || !isValidTransport(entry['transport'])) {
            return { valid: false, error: 'Invalid transport entry in capabilities' }
          }
          if (
            typeof entry['available'] !== 'boolean' ||
            typeof entry['validated'] !== 'boolean' ||
            typeof entry['metered'] !== 'boolean'
          ) {
            return { valid: false, error: 'Transport entry requires available, validated, metered booleans' }
          }
          if (entry['roaming'] !== undefined && typeof entry['roaming'] !== 'boolean') {
            return { valid: false, error: 'Invalid roaming flag in transport entry' }
          }
          if (
            entry['publicIp'] !== undefined &&
            entry['publicIp'] !== null &&
            typeof entry['publicIp'] !== 'string'
          ) {
            return { valid: false, error: 'Invalid publicIp in transport entry' }
          }
          if (
            entry['reason'] !== undefined &&
            entry['reason'] !== null &&
            typeof entry['reason'] !== 'string'
          ) {
            return { valid: false, error: 'Invalid reason in transport entry' }
          }
          transports.push({
            transport: entry['transport'],
            available: entry['available'],
            validated: entry['validated'],
            metered: entry['metered'],
            roaming: entry['roaming'] as boolean | undefined,
            publicIp: entry['publicIp'] as string | null | undefined,
            reason: entry['reason'] as string | null | undefined
          })
        }
      }
      return {
        valid: true,
        message: {
          type: 'capabilities',
          cellularAvailable: raw['cellularAvailable'],
          publicIpCellular: publicIpCellular as string | null | undefined,
          publicIpWifi: publicIpWifi as string | null | undefined,
          cellularReason: cellularReason as string | null | undefined,
          ...(transports !== undefined ? { transports } : {})
        }
      }
    }

    case 'verification_result': {
      if (typeof raw['verified'] !== 'boolean') {
        return { valid: false, error: 'verification_result requires boolean verified' }
      }
      const reason = raw['reason']
      if (reason !== undefined && reason !== null && typeof reason !== 'string') {
        return { valid: false, error: 'Invalid reason in verification_result' }
      }
      return {
        valid: true,
        message: {
          type: 'verification_result',
          verified: raw['verified'],
          reason: (reason as string | null | undefined) ?? null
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
      if (raw['transport'] !== undefined && !isValidTransport(raw['transport'])) {
        return { valid: false, error: 'Invalid transport in job' }
      }
      return {
        valid: true,
        message: {
          type: 'job',
          jobId: raw['jobId'],
          url: raw['url'],
          rangeStart: raw['rangeStart'],
          rangeEnd: rangeEnd as number | null,
          ...(raw['transport'] !== undefined ? { transport: raw['transport'] } : {})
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

    case 'complete': {
      if (!isNonEmptyString(raw['jobId'], 128)) {
        return { valid: false, error: 'Complete requires jobId' }
      }
      const bytesDownloaded = raw['bytesDownloaded']
      if (bytesDownloaded !== undefined && !isSafeInteger(bytesDownloaded, 0)) {
        return { valid: false, error: 'Complete requires non-negative integer bytesDownloaded' }
      }
      return {
        valid: true,
        message: {
          type: 'complete',
          jobId: raw['jobId'],
          bytesDownloaded: bytesDownloaded as number | undefined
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

    case 'tcp_open': {
      if (!isNonEmptyString(raw['connId'], 128)) {
        return { valid: false, error: 'tcp_open requires connId' }
      }
      if (!isNonEmptyString(raw['host'], 256)) {
        return { valid: false, error: 'tcp_open requires host' }
      }
      if (!isSafeInteger(raw['port'], 1, 65535)) {
        return { valid: false, error: 'tcp_open requires valid port' }
      }
      if (raw['transport'] !== undefined && !isValidTransport(raw['transport'])) {
        return { valid: false, error: 'Invalid transport in tcp_open' }
      }
      return {
        valid: true,
        message: {
          type: 'tcp_open',
          connId: raw['connId'],
          host: raw['host'],
          port: raw['port'],
          ...(raw['transport'] !== undefined ? { transport: raw['transport'] } : {})
        }
      }
    }

    case 'tcp_opened': {
      if (!isNonEmptyString(raw['connId'], 128)) {
        return { valid: false, error: 'tcp_opened requires connId' }
      }
      const remoteAddress = raw['remoteAddress']
      if (remoteAddress !== undefined && !isNonEmptyString(remoteAddress, 128)) {
        return { valid: false, error: 'Invalid remoteAddress in tcp_opened' }
      }
      const remotePort = raw['remotePort']
      if (remotePort !== undefined && !isSafeInteger(remotePort, 1, 65535)) {
        return { valid: false, error: 'Invalid remotePort in tcp_opened' }
      }
      return {
        valid: true,
        message: {
          type: 'tcp_opened',
          connId: raw['connId'],
          remoteAddress: remoteAddress as string | undefined,
          remotePort: remotePort as number | undefined
        }
      }
    }

    case 'tcp_close': {
      if (!isNonEmptyString(raw['connId'], 128)) {
        return { valid: false, error: 'tcp_close requires connId' }
      }
      const reason = raw['reason']
      if (reason !== undefined && !isNonEmptyString(reason, 512)) {
        return { valid: false, error: 'Invalid reason in tcp_close' }
      }
      return {
        valid: true,
        message: {
          type: 'tcp_close',
          connId: raw['connId'],
          reason: reason as string | undefined
        }
      }
    }

    case 'tcp_data': {
      if (!isNonEmptyString(raw['connId'], 128)) {
        return { valid: false, error: 'tcp_data requires connId' }
      }
      if (!isSafeInteger(raw['length'], 1, MAX_BLOCK_BYTES)) {
        return { valid: false, error: 'tcp_data requires valid length' }
      }
      return {
        valid: true,
        message: { type: 'tcp_data', connId: raw['connId'], length: raw['length'] }
      }
    }

    case 'udp_open': {
      if (!isNonEmptyString(raw['sockId'], 128)) {
        return { valid: false, error: 'udp_open requires sockId' }
      }
      if (raw['transport'] !== undefined && !isValidTransport(raw['transport'])) {
        return { valid: false, error: 'Invalid transport in udp_open' }
      }
      return {
        valid: true,
        message: {
          type: 'udp_open',
          sockId: raw['sockId'],
          ...(raw['transport'] !== undefined ? { transport: raw['transport'] } : {})
        }
      }
    }

    case 'udp_opened': {
      if (!isNonEmptyString(raw['sockId'], 128)) {
        return { valid: false, error: 'udp_opened requires sockId' }
      }
      if (!isSafeInteger(raw['port'], 0, 65535)) {
        return { valid: false, error: 'udp_opened requires valid port' }
      }
      const address = raw['address']
      if (address !== undefined && !isNonEmptyString(address, 128)) {
        return { valid: false, error: 'Invalid address in udp_opened' }
      }
      return {
        valid: true,
        message: {
          type: 'udp_opened',
          sockId: raw['sockId'],
          port: raw['port'],
          address: address as string | undefined
        }
      }
    }

    case 'udp_close': {
      if (!isNonEmptyString(raw['sockId'], 128)) {
        return { valid: false, error: 'udp_close requires sockId' }
      }
      return { valid: true, message: { type: 'udp_close', sockId: raw['sockId'] } }
    }

    case 'udp_data': {
      if (!isNonEmptyString(raw['sockId'], 128)) {
        return { valid: false, error: 'udp_data requires sockId' }
      }
      if (!isNonEmptyString(raw['host'], 256)) {
        return { valid: false, error: 'udp_data requires host' }
      }
      if (!isSafeInteger(raw['port'], 1, 65535)) {
        return { valid: false, error: 'udp_data requires valid port' }
      }
      if (!isSafeInteger(raw['length'], 1, 65535)) {
        return { valid: false, error: 'udp_data requires valid length' }
      }
      return {
        valid: true,
        message: {
          type: 'udp_data',
          sockId: raw['sockId'],
          host: raw['host'],
          port: raw['port'],
          length: raw['length']
        }
      }
    }

    case 'dns_lookup': {
      if (!isNonEmptyString(raw['reqId'], 128)) {
        return { valid: false, error: 'dns_lookup requires reqId' }
      }
      if (!isNonEmptyString(raw['host'], 256)) {
        return { valid: false, error: 'dns_lookup requires host' }
      }
      if (raw['transport'] !== undefined && !isValidTransport(raw['transport'])) {
        return { valid: false, error: 'Invalid transport in dns_lookup' }
      }
      return {
        valid: true,
        message: {
          type: 'dns_lookup',
          reqId: raw['reqId'],
          host: raw['host'],
          ...(raw['transport'] !== undefined ? { transport: raw['transport'] } : {})
        }
      }
    }

    case 'dns_result': {
      if (!isNonEmptyString(raw['reqId'], 128)) {
        return { valid: false, error: 'dns_result requires reqId' }
      }
      const address = raw['address']
      if (address !== undefined && !isNonEmptyString(address, 128)) {
        return { valid: false, error: 'Invalid address in dns_result' }
      }
      const error = raw['error']
      if (error !== undefined && !isNonEmptyString(error, 512)) {
        return { valid: false, error: 'Invalid error in dns_result' }
      }
      return {
        valid: true,
        message: {
          type: 'dns_result',
          reqId: raw['reqId'],
          address: address as string | undefined,
          error: error as string | undefined
        }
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
/**
 * Encodes a binary frame header and payload into an atomic binary frame:
 * [4 bytes big-endian header length]
 * [headerLength bytes: UTF-8 encoded JSON header]
 * [payloadLength bytes: raw payload]
 */
export function encodeBinaryFrame(header: BinaryFrameHeader, payload: Uint8Array): Uint8Array {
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

export function encodeDataFrame(header: DataFrameHeader, payload: Uint8Array): Uint8Array {
  return encodeBinaryFrame(header, payload)
}

/**
 * Decodes an atomic binary frame (data_header, tcp_data, or udp_data) into its typed header and payload.
 * Returns null if the frame is malformed, truncated, or invalid.
 */
export function decodeBinaryFrame(
  data: Uint8Array
): { header: BinaryFrameHeader; payload: Uint8Array } | null {
  if (data.byteLength < 4) return null
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const headerLen = view.getUint32(0, false)
  if (data.byteLength < 4 + headerLen) return null
  try {
    const decoder = new TextDecoder('utf-8')
    const headerStr = decoder.decode(data.subarray(4, 4 + headerLen))
    const parsed = JSON.parse(headerStr)
    const res = validateMessage(parsed)
    if (!res.valid) return null
    const msg = res.message
    if (msg.type !== 'data_header' && msg.type !== 'tcp_data' && msg.type !== 'udp_data') {
      return null
    }
    const payload = data.subarray(4 + headerLen)
    if (payload.byteLength !== msg.length) return null
    return { header: msg, payload }
  } catch {
    return null
  }
}

/**
 * Decodes an atomic binary data frame into its typed DataFrameHeader and payload.
 * Returns null if the frame is malformed, truncated, or invalid.
 */
export function decodeDataFrame(
  data: Uint8Array
): { header: DataFrameHeader; payload: Uint8Array } | null {
  const decoded = decodeBinaryFrame(data)
  if (!decoded || decoded.header.type !== 'data_header') return null
  return { header: decoded.header, payload: decoded.payload }
}
