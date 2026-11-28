/**
 * Golden fixture generator for the Lightning phone protocol.
 *
 * Run with:  node --experimental-strip-types scripts/generateFixtures.ts
 *
 * Writes deterministic JSON / hex fixtures to e2e/golden-fixtures/.
 * The companion test (e2e/stage4.spec.ts) regenerates the same vectors
 * and compares them byte-by-byte so protocol changes are caught early.
 */

import { createHmac } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  PROTOCOL_VERSION,
  MIN_BLOCK_BYTES,
  DEFAULT_MAX_BLOCK_BYTES,
  MAX_MESSAGE_SIZE_BYTES,
  MAX_PENDING_JOBS,
  encodeDataFrame,
  type HelloMessage,
  type AuthChallengeMessage,
  type AuthResponseMessage,
  type AuthSuccessMessage,
  type CapabilitiesMessage,
  type JobMessage,
  type DataFrameHeader,
  type ProgressMessage,
  type ErrorMessage,
  type CancelMessage,
  type PingMessage,
  type PongMessage,
  type QrPairingPayload,
} from '../src/shared/protocol.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const OUT_DIR = join(__dirname, '..', 'e2e', 'golden-fixtures')

// ─── Deterministic test values ───────────────────────────────────────────────

const DEVICE_ID = 'test-device-aabbccdd-1234'
const DEVICE_NAME = 'Pixel 9 Pro'
const PAIRING_TOKEN = 'pairing-token-deadbeef-1234'
const DEVICE_SECRET = 'device-secret-cafebabe-5678'
const NONCE = 'nonce-deadcafe-1234567890ab'
const JOB_ID = 'job-00000001-aabb-ccdd-eeff'
const URL = 'https://files.example.com/release-1.0.apk'
const RANGE_START = MIN_BLOCK_BYTES          // 1 MiB
const RANGE_END = 2 * MIN_BLOCK_BYTES - 1    // 2 MiB - 1

// ─── Message fixtures (one per message type) ─────────────────────────────────

const hello: HelloMessage = {
  type: 'hello',
  version: PROTOCOL_VERSION,
  deviceId: DEVICE_ID,
  deviceName: DEVICE_NAME,
  token: PAIRING_TOKEN,
}

const helloReconnect: HelloMessage = {
  type: 'hello',
  version: PROTOCOL_VERSION,
  deviceId: DEVICE_ID,
  deviceName: DEVICE_NAME,
  // No token → reconnect path
}

const authChallenge: AuthChallengeMessage = {
  type: 'auth_challenge',
  nonce: NONCE,
}

const hmacHex = createHmac('sha256', DEVICE_SECRET)
  .update(NONCE)
  .digest('hex')

const authResponse: AuthResponseMessage = {
  type: 'auth_response',
  deviceId: DEVICE_ID,
  hmac: hmacHex,
}

const authSuccess: AuthSuccessMessage = {
  type: 'auth_success',
  deviceSecret: DEVICE_SECRET,
}

const authSuccessReconnect: AuthSuccessMessage = {
  type: 'auth_success',
  // No deviceSecret on reconnect
}

const capabilities: CapabilitiesMessage = {
  type: 'capabilities',
  cellularAvailable: true,
  publicIpCellular: '203.0.113.42',
  publicIpWifi: '198.51.100.7',
}

const capabilitiesNoCellular: CapabilitiesMessage = {
  type: 'capabilities',
  cellularAvailable: false,
  publicIpCellular: null,
  publicIpWifi: '198.51.100.7',
}

const job: JobMessage = {
  type: 'job',
  jobId: JOB_ID,
  url: URL,
  rangeStart: RANGE_START,
  rangeEnd: RANGE_END,
}

const jobOpenEnd: JobMessage = {
  type: 'job',
  jobId: JOB_ID + '-open',
  url: URL,
  rangeStart: RANGE_START,
  rangeEnd: null,
}

const dataHeader: DataFrameHeader = {
  type: 'data_header',
  jobId: JOB_ID,
  offset: RANGE_START,
  length: 32,
}

const progress: ProgressMessage = {
  type: 'progress',
  jobId: JOB_ID,
  bytesDownloaded: MIN_BLOCK_BYTES,
  speedBytesPerSec: 2_000_000,
  cellularBytesFetched: MIN_BLOCK_BYTES,
}

const error: ErrorMessage = {
  type: 'error',
  jobId: JOB_ID,
  code: 'RANGE_NOT_SUPPORTED',
  message: 'Server does not support Range requests',
  fatal: false,
}

const cancel: CancelMessage = {
  type: 'cancel',
  jobId: JOB_ID,
  reason: 'desktop_cap_reached',
}

const ping: PingMessage = {
  type: 'ping',
  timestamp: 1_700_000_000_000,
}

const pong: PongMessage = {
  type: 'pong',
  timestamp: 1_700_000_000_000,
}

const qrPayload: QrPairingPayload = {
  version: PROTOCOL_VERSION,
  addresses: ['192.168.1.5', '10.0.0.2'],
  port: 51820,
  token: PAIRING_TOKEN,
  serverName: 'Desktop',
  certFingerprint: 'aa'.repeat(32), // 64 hex chars = 32 bytes = SHA-256
}

// ─── Binary frame fixtures ────────────────────────────────────────────────────

// A 32-byte deterministic payload (seed pattern)
const payload32 = new Uint8Array(32)
for (let i = 0; i < 32; i++) payload32[i] = i & 0xff

const dataFrame32 = encodeDataFrame(dataHeader, payload32)

// ─── HMAC-SHA256 challenge-response vectors ───────────────────────────────────

const hmacVectors = [
  { secret: DEVICE_SECRET, nonce: NONCE, hmac: hmacHex },
  {
    secret: 'another-secret-01234567890abcde',
    nonce: 'nonce-ffffeeeeddddcccc',
    hmac: createHmac('sha256', 'another-secret-01234567890abcde')
      .update('nonce-ffffeeeeddddcccc')
      .digest('hex'),
  },
]

// ─── Write all fixtures to disk ───────────────────────────────────────────────

interface Fixtures {
  meta: {
    generatedAt: string
    protocolVersion: number
    constants: {
      MIN_BLOCK_BYTES: number
      DEFAULT_MAX_BLOCK_BYTES: number
      MAX_MESSAGE_SIZE_BYTES: number
      MAX_PENDING_JOBS: number
    }
  }
  messages: {
    hello: HelloMessage
    helloReconnect: HelloMessage
    authChallenge: AuthChallengeMessage
    authResponse: AuthResponseMessage
    authSuccess: AuthSuccessMessage
    authSuccessReconnect: AuthSuccessMessage
    capabilities: CapabilitiesMessage
    capabilitiesNoCellular: CapabilitiesMessage
    job: JobMessage
    jobOpenEnd: JobMessage
    dataHeader: DataFrameHeader
    progress: ProgressMessage
    error: ErrorMessage
    cancel: CancelMessage
    ping: PingMessage
    pong: PongMessage
    qrPayload: QrPairingPayload
  }
  binaryFrames: {
    /** hex-encoded encodeDataFrame(dataHeader, payload32) */
    dataFrame32: string
    /** hex-encoded 32-byte seed payload (i & 0xff for i in 0..31) */
    payload32: string
  }
  hmacVectors: Array<{ secret: string; nonce: string; hmac: string }>
}

const fixtures: Fixtures = {
  meta: {
    generatedAt: '2026-01-01T00:00:00.000Z', // Fixed for reproducibility
    protocolVersion: PROTOCOL_VERSION,
    constants: {
      MIN_BLOCK_BYTES,
      DEFAULT_MAX_BLOCK_BYTES,
      MAX_MESSAGE_SIZE_BYTES,
      MAX_PENDING_JOBS,
    },
  },
  messages: {
    hello,
    helloReconnect,
    authChallenge,
    authResponse,
    authSuccess,
    authSuccessReconnect,
    capabilities,
    capabilitiesNoCellular,
    job,
    jobOpenEnd,
    dataHeader,
    progress,
    error,
    cancel,
    ping,
    pong,
    qrPayload,
  },
  binaryFrames: {
    dataFrame32: Buffer.from(dataFrame32).toString('hex'),
    payload32: Buffer.from(payload32).toString('hex'),
  },
  hmacVectors,
}

await mkdir(OUT_DIR, { recursive: true })
await writeFile(join(OUT_DIR, 'protocol-fixtures.json'), JSON.stringify(fixtures, null, 2) + '\n')

console.log(`Golden fixtures written to ${join(OUT_DIR, 'protocol-fixtures.json')}`)
console.log(`  ${Object.keys(fixtures.messages).length} message types`)
console.log(`  ${fixtures.binaryFrames.dataFrame32.length / 2} bytes in dataFrame32`)
console.log(`  ${fixtures.hmacVectors.length} HMAC vectors`)
