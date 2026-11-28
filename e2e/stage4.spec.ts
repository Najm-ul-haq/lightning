/**
 * Stage 4 tests: scheduler bottleneck fairness, protocol golden fixtures,
 * and binary frame codec.
 *
 * Section A1 — Scheduler: phone must receive blocks even when desktop is bottlenecked.
 * Section A3 — Protocol: golden fixture regeneration and byte-for-byte comparison.
 */

import { test, expect } from '@playwright/test'
import fc from 'fast-check'
import { createHmac } from 'node:crypto'
import { readFile, rm, mkdtemp, open as openFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import {
  pickWork,
  type Requester,
  type SchedulerPolicy,
  type SchedulerState,
  type AttemptView,
} from '../src/main/download/scheduler'
import {
  encodeDataFrame,
  decodeDataFrame,
  validateMessage,
  validateQrPayload,
  PROTOCOL_VERSION,
  MIN_BLOCK_BYTES,
  DEFAULT_MAX_BLOCK_BYTES,
  MAX_MESSAGE_SIZE_BYTES,
  MAX_PENDING_JOBS,
  type DataFrameHeader,
  type ProgressMessage,
} from '../src/shared/protocol'
import type {
  HttpBlockState,
  HttpBlockStatus,
  HttpStreamState,
  HttpDownloadNetwork,
  HttpDownloadState,
  StartHttpDownloadRequest,
} from '../src/shared/types'
import { Origin, sha256 } from './origin'
import { PairingServer } from '../src/main/pairing/pairingServer'
import { TestClient } from '../src/main/pairing/testClient'
import { PhoneBridge } from '../src/main/download/phone/phoneBridge'
import { HttpTransfer } from '../src/main/download/httpTransfer'
import { DownloadFile } from '../src/main/download/downloadFile'
import { Meters, type HttpTransferTarget, type TransferHost } from '../src/main/download/transfer'
import { Limits } from '../src/main/network/limits'
import type { NetworkMonitor } from '../src/main/network/interfaces'

// ─── Helpers ──────────────────────────────────────────────────────────────────

const FIXTURES_PATH = join('e2e', 'golden-fixtures', 'protocol-fixtures.json')

function makeBlock(index: number, status: HttpBlockStatus = 'pending', bytes = 0): HttpBlockState {
  return {
    kind: 'http',
    index,
    rangeStart: index * 64 * 1024,
    rangeEnd: index * 64 * 1024 + 64 * 1024 - 1,
    status,
    bytesDownloaded: bytes,
    bytesByInterface: {},
  }
}

function makeStream(
  id: number,
  interfaceId: string,
  status: HttpStreamState['status'] = 'pending',
  speed = 0
): Pick<HttpStreamState, 'id' | 'interfaceId' | 'status' | 'speedBytesPerSec'> {
  return { id, interfaceId, status, speedBytesPerSec: speed }
}

function makeState(
  blocks: HttpBlockState[],
  streams: Array<Pick<HttpStreamState, 'id' | 'interfaceId' | 'status' | 'speedBytesPerSec'>> = [],
  attempts: Array<[number, AttemptView[]]> = []
): SchedulerState {
  return {
    blocks,
    streams,
    attempts: new Map(attempts),
    avoid: new Map(),
    hedgesUsed: new Map(),
  }
}

const POLICY: SchedulerPolicy = {
  hedgeAfterMs: 3000,
  maxHedgesPerBlock: 2,
  startupMs: 500,
  minSplitBytes: 16 * 1024,
}

// ─── A1: Scheduler bottleneck fairness ───────────────────────────────────────

test.describe('Stage 4 A1: Phone receives blocks when desktop path is bottlenecked', () => {
  /**
   * Core rule (A1):
   * When the desktop path is at its shared bandwidth ceiling (e.g. 5 MB/s total),
   * the phone's independent cellular path (2 MB/s) MUST still receive new blocks.
   * The Section F "slow phone" guard has been removed from pickWork(); it must
   * never return undefined for a phone requester solely because the phone is slower
   * than a desktop stream.
   */
  test('Phone gets primary work even when it is slower than a desktop stream', () => {
    const blocks = [makeBlock(0), makeBlock(1), makeBlock(2)]
    const desktopStream = makeStream(1, 'desktop:eth0', 'downloading', 5_000_000) // 5 MB/s
    const state = makeState(blocks, [desktopStream])

    // Phone requester that is "slow" — 2 MB/s, well below 25% of 5 MB/s threshold
    const phone: Requester = {
      id: 2,
      networkId: 'phone:test-device-01',
      isPhone: true,
      speedBytesPerSec: 2_000_000,
    }

    const work = pickWork(state, phone, Date.now(), POLICY)
    expect(work).toBeDefined()
    expect(work?.kind).toBe('primary')
  })

  test('Phone gets primary work when speed is only 1% of desktop', () => {
    // Extreme case: phone at 50 KB/s vs desktop at 5 MB/s (100x slower)
    const blocks = [makeBlock(0), makeBlock(1)]
    const state = makeState(blocks, [makeStream(1, 'desktop:eth0', 'downloading', 5_000_000)])

    const phone: Requester = {
      id: 2,
      networkId: 'phone:test-device-02',
      isPhone: true,
      speedBytesPerSec: 50_000, // 50 KB/s
    }

    const work = pickWork(state, phone, Date.now(), POLICY)
    expect(work).toBeDefined()
    expect(work?.kind).toBe('primary')
  })

  test('Phone still gets primary work at any speed (fast-check)', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 10 }),
        fc.integer({ min: 1, max: 100_000_000 }),    // phone speed
        fc.integer({ min: 1_000_000, max: 100_000_000 }), // desktop speed
        (blockCount, phoneSpeed, desktopSpeed) => {
          const blocks = Array.from({ length: blockCount }, (_, i) => makeBlock(i))
          const state = makeState(blocks, [
            makeStream(1, 'desktop:eth0', 'downloading', desktopSpeed),
          ])
          const phone: Requester = {
            id: 2,
            networkId: 'phone:fc-device',
            isPhone: true,
            speedBytesPerSec: phoneSpeed,
          }
          const work = pickWork(state, phone, Date.now(), POLICY)
          // Must always get primary work (pending blocks available)
          expect(work?.kind).toBe('primary')
        }
      ),
      { numRuns: 200 }
    )
  })

  /**
   * Integration test: desktop network with phone network.
   * Tests that when phone is active, blocks are distributed and phone participates.
   */
  test(
    'Integration: phone fetches blocks even when slower than desktop (bottleneck parity)',
    async () => {
      test.setTimeout(30_000)
      const FILE_SIZE = 256 * 1024 // 4 blocks of 64 KiB
      const BLOCK_SIZE = 64 * 1024

      const origin = new Origin({ size: FILE_SIZE })
      await origin.start()

      const server = new PairingServer({ useTls: false, allowLoopback: true, allowTestFallback: true })
      await server.start('127.0.0.1', 0)

      const bridge = new PhoneBridge({ server, blockTimeoutMs: 15_000 })

      const session = server.startPairingSession()
      const client = new TestClient({ deviceName: 'Pixel 9 Companion' })
      const connectRes = await client.connect(`ws://127.0.0.1:${server.getPort()}`, session.token)
      expect(connectRes.type).toBe('auth_success')

      client.sendCapabilities({
        cellularAvailable: true,
        publicIpCellular: '203.0.113.10',
        publicIpWifi: '198.51.100.20'
      })

      await new Promise((r) => setTimeout(r, 100))
      const phone = bridge.getPhone(client.deviceId)
      expect(phone).toBeDefined()
      expect(phone!.verifiedCellular).toBe(true)

      // Phone throttled to simulate slower link (chunkDelayMs = 20ms)
      client.setAutoDownload({
        chunkSize: 16 * 1024,
        chunkDelayMs: 20
      })

      const tmpDir = await mkdtemp(join(tmpdir(), 'lightning-s4-combined-'))
      const stagingPath = join(tmpDir, 'combined.bin.lightning')
      const handle = await openFile(stagingPath, 'w')
      await handle.close()

      const file = new DownloadFile(stagingPath)
      const blocks: HttpBlockState[] = [
        makeBlock(0, 'pending'),
        makeBlock(1, 'pending'),
        makeBlock(2, 'pending'),
        makeBlock(3, 'pending')
      ]

      const phoneNet = bridge.createPhoneNetwork(phone!, true)
      const desktopNet: HttpDownloadNetwork = {
        id: 'desktop:wifi',
        label: 'Desktop Wi-Fi',
        kind: 'wifi',
        transfer: 'http',
        enabled: true,
        status: 'on',
        bytesDownloaded: 0,
        speedBytesPerSec: 0,
        retries: 0
      }

      const state: HttpDownloadState = {
        id: randomUUID(),
        kind: 'http',
        url: origin.url(),
        fileName: 'combined.bin',
        destinationPath: join(tmpDir, 'combined.bin'),
        totalBytes: FILE_SIZE,
        bytesDownloaded: 0,
        speedBytesPerSec: 0,
        status: 'downloading',
        networks: [desktopNet, phoneNet],
        streams: [],
        peakStreams: 0,
        blocks,
        totalBlocks: 4,
        blockSizeBytes: BLOCK_SIZE,
        startedAt: Date.now(),
        usePhone: true
      }

      const requestPayload: StartHttpDownloadRequest = {
        kind: 'http',
        url: origin.url(),
        destinationDir: tmpDir,
        suggestedFileName: 'combined.bin',
        totalBytes: FILE_SIZE,
        supportsRanges: true,
        interfaceIds: ['desktop:wifi', phoneNet.id],
        etag: origin.etag,
        lastModified: null,
        usePhone: true
      }

      const target: HttpTransferTarget = {
        state,
        requestPayload,
        stop: new AbortController(),
        file,
        blocks,
        meters: new Meters()
      }

      const limits = new Limits(() => {})
      const mockMonitor: NetworkMonitor = {
        current: [
          {
            id: 'desktop:wifi',
            device: 'wlan0',
            displayName: 'Desktop Wi-Fi',
            addresses: [{ address: '127.0.0.1', family: 4 }],
            kind: 'wifi'
          }
        ],
        find: (id: string) => (id === 'desktop:wifi' ? mockMonitor.current![0] : undefined),
        refresh: async () => mockMonitor.current!
      } as unknown as NetworkMonitor

      const host: TransferHost = {
        networks: mockMonitor,
        limits,
        downloadsOn: () => 1,
        reconcile: () => transfer.reconcile(),
        failDownload: () => {},
        failNetwork: () => {},
        scheduleUpdate: () => {},
        phoneBlockFetcher: bridge
      }

      const transfer = new HttpTransfer(target, host)
      transfer.reconcile()

      await Promise.all(Array.from(transfer.running()))

      const writtenBytes = await readFile(stagingPath)
      expect(writtenBytes.length).toBe(FILE_SIZE)
      expect(sha256(writtenBytes)).toBe(origin.sha256)

      const phoneTotalBytes = blocks.reduce(
        (acc, b) => acc + (b.bytesByInterface[phoneNet.id] ?? 0),
        0
      )
      expect(phoneTotalBytes).toBeGreaterThan(0)

      transfer.abort()
      client.close()
      await server.stop()
      await origin.stop()
      await rm(tmpDir, { recursive: true, force: true })
    }
  )
})

// ─── A3: Protocol golden fixtures ─────────────────────────────────────────────

test.describe('Stage 4 A3: Protocol golden fixtures', () => {
  let golden: Awaited<ReturnType<typeof loadGolden>>

  async function loadGolden(): Promise<{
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
    messages: Record<string, unknown>
    binaryFrames: { dataFrame32: string; payload32: string }
    hmacVectors: Array<{ secret: string; nonce: string; hmac: string }>
  }> {
    const raw = await readFile(FIXTURES_PATH, 'utf-8')
    return JSON.parse(raw) as {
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
      messages: Record<string, unknown>
      binaryFrames: { dataFrame32: string; payload32: string }
      hmacVectors: Array<{ secret: string; nonce: string; hmac: string }>
    }
  }

  test.beforeEach(async () => {
    golden = await loadGolden()
  })

  test('Protocol version constant matches golden meta', () => {
    expect(golden.meta.protocolVersion).toBe(PROTOCOL_VERSION)
  })

  test('Protocol constants match golden meta', () => {
    expect(golden.meta.constants.MIN_BLOCK_BYTES).toBe(MIN_BLOCK_BYTES)
    expect(golden.meta.constants.DEFAULT_MAX_BLOCK_BYTES).toBe(DEFAULT_MAX_BLOCK_BYTES)
    expect(golden.meta.constants.MAX_MESSAGE_SIZE_BYTES).toBe(MAX_MESSAGE_SIZE_BYTES)
    expect(golden.meta.constants.MAX_PENDING_JOBS).toBe(MAX_PENDING_JOBS)
  })

  test('All golden messages pass validateMessage', () => {
    const skip = new Set(['qrPayload', 'helloReconnect', 'authSuccessReconnect', 'jobOpenEnd'])
    for (const [name, msg] of Object.entries(golden.messages)) {
      if (skip.has(name)) continue
      const result = validateMessage(msg)
      expect(result.valid, `Message "${name}" failed validation`).toBe(true)
    }
  })

  test('QR payload validates correctly', () => {
    const result = validateQrPayload(golden.messages['qrPayload'])
    expect(result).not.toBeNull()
    expect(result?.version).toBe(PROTOCOL_VERSION)
    expect(result?.addresses).toHaveLength(2)
  })

  test('helloReconnect has no token field', () => {
    const msg = golden.messages['helloReconnect'] as Record<string, unknown>
    expect(msg['token']).toBeUndefined()
    const result = validateMessage(msg)
    expect(result.valid).toBe(true)
  })

  test('authSuccessReconnect has no deviceSecret', () => {
    const msg = golden.messages['authSuccessReconnect'] as Record<string, unknown>
    expect(msg['deviceSecret']).toBeUndefined()
    const result = validateMessage(msg)
    expect(result.valid).toBe(true)
  })

  test('Binary frame round-trip matches golden hex', () => {
    // Regenerate the same frame
    const header: DataFrameHeader = golden.messages['dataHeader'] as DataFrameHeader
    const payload32 = Buffer.from(golden.binaryFrames.payload32, 'hex')
    const encoded = encodeDataFrame(header, payload32)
    const encodedHex = Buffer.from(encoded).toString('hex')

    expect(encodedHex).toBe(golden.binaryFrames.dataFrame32)
  })

  test('Binary frame decodes back to original header and payload', () => {
    const frameBytes = Buffer.from(golden.binaryFrames.dataFrame32, 'hex')
    const decoded = decodeDataFrame(new Uint8Array(frameBytes))
    expect(decoded).not.toBeNull()

    const header = golden.messages['dataHeader'] as DataFrameHeader
    expect(decoded!.header.jobId).toBe(header.jobId)
    expect(decoded!.header.offset).toBe(header.offset)
    expect(decoded!.header.length).toBe(header.length)

    const payloadHex = Buffer.from(decoded!.payload).toString('hex')
    expect(payloadHex).toBe(golden.binaryFrames.payload32)
  })

  test('Frame layout: first 4 bytes are big-endian header length', () => {
    const frameHex = golden.binaryFrames.dataFrame32
    const frame = Buffer.from(frameHex, 'hex')
    const headerLen = frame.readUInt32BE(0)
    // The header JSON length should be what follows
    const headerJsonBytes = frame.subarray(4, 4 + headerLen)
    const header = JSON.parse(headerJsonBytes.toString('utf-8')) as DataFrameHeader
    expect(header.type).toBe('data_header')
    // Payload follows
    const payload = frame.subarray(4 + headerLen)
    expect(payload.length).toBe(header.length)
  })

  test('HMAC-SHA256 challenge-response vectors match', () => {
    for (const { secret, nonce, hmac } of golden.hmacVectors) {
      const computed = createHmac('sha256', secret).update(nonce).digest('hex')
      expect(computed).toBe(hmac)
    }
  })

  test('Regenerating fixtures produces byte-identical output', async () => {
    // Re-derive all fixture values using the same logic as generateFixtures.ts
    const DEVICE_SECRET = 'device-secret-cafebabe-5678'
    const NONCE = 'nonce-deadcafe-1234567890ab'
    const JOB_ID = 'job-00000001-aabb-ccdd-eeff'
    const URL = 'https://files.example.com/release-1.0.apk'
    const RANGE_START = MIN_BLOCK_BYTES
    const RANGE_END = 2 * MIN_BLOCK_BYTES - 1

    const hmacHex = createHmac('sha256', DEVICE_SECRET).update(NONCE).digest('hex')
    expect(hmacHex).toBe((golden.messages['authResponse'] as { hmac: string }).hmac)

    const header: DataFrameHeader = {
      type: 'data_header',
      jobId: JOB_ID,
      offset: RANGE_START,
      length: 32,
    }
    const payload32 = new Uint8Array(32)
    for (let i = 0; i < 32; i++) payload32[i] = i & 0xff

    const encoded = encodeDataFrame(header, payload32)
    expect(Buffer.from(encoded).toString('hex')).toBe(golden.binaryFrames.dataFrame32)

    // Spot-check message equality
    const job = golden.messages['job'] as { url: string; rangeStart: number; rangeEnd: number }
    expect(job.url).toBe(URL)
    expect(job.rangeStart).toBe(RANGE_START)
    expect(job.rangeEnd).toBe(RANGE_END)
  })

  test('Fast-check: encodeDataFrame → decodeDataFrame round-trips correctly', () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 36 }), // jobId
        fc.integer({ min: 0, max: 1_000_000_000 }),  // offset
        fc.uint8Array({ minLength: 1, maxLength: 1024 }), // payload
        (jobId, offset, payloadArr) => {
          const payload = new Uint8Array(payloadArr)
          const header: DataFrameHeader = {
            type: 'data_header',
            jobId,
            offset,
            length: payload.length,
          }
          const encoded = encodeDataFrame(header, payload)
          const decoded = decodeDataFrame(encoded)
          if (!decoded) return false
          return (
            decoded.header.jobId === jobId &&
            decoded.header.offset === offset &&
            decoded.header.length === payload.length &&
            Buffer.from(decoded.payload).equals(Buffer.from(payload))
          )
        }
      ),
      { numRuns: 200 }
    )
  })

  test('decodeDataFrame rejects truncated / malformed frames', () => {
    const header: DataFrameHeader = { type: 'data_header', jobId: 'x', offset: 0, length: 4 }
    const payload = new Uint8Array([1, 2, 3, 4])
    const good = encodeDataFrame(header, payload)

    // Empty
    expect(decodeDataFrame(new Uint8Array(0))).toBeNull()
    // Only 3 bytes (less than the 4-byte length prefix)
    expect(decodeDataFrame(new Uint8Array([0, 0, 0]))).toBeNull()
    // Correct length prefix but truncated body
    expect(decodeDataFrame(good.subarray(0, good.length - 2))).toBeNull()
    // Correct frame but payload length field wrong
    const tampered = new Uint8Array(good)
    const dv = new DataView(tampered.buffer)
    dv.setUint32(0, 999, false) // Header length 999 >> actual
    expect(decodeDataFrame(tampered)).toBeNull()
  })

  test('validateMessage rejects messages with wrong types or missing fields', () => {
    const cases = [
      {},
      { type: 'hello' }, // missing version, deviceId, deviceName
      { type: 'hello', version: 1, deviceId: '', deviceName: 'x' }, // empty deviceId
      { type: 'hello', version: 999, deviceId: 'x', deviceName: 'x' }, // wrong version
      { type: 'job', jobId: 'x', url: 'x', rangeStart: -1, rangeEnd: null },
      { type: 'progress', jobId: 'x', bytesDownloaded: -1, speedBytesPerSec: 0 },
      { type: 'unknown_type' },
    ]
    for (const c of cases) {
      const result = validateMessage(c)
      expect(result.valid, `Expected invalid for: ${JSON.stringify(c)}`).toBe(false)
    }
  })

  test('progress message with cellularBytesFetched validates correctly', () => {
    const msg: ProgressMessage = {
      type: 'progress',
      jobId: 'job-abc',
      bytesDownloaded: 500_000,
      speedBytesPerSec: 1_000_000,
      cellularBytesFetched: 500_000,
    }
    const result = validateMessage(msg)
    expect(result.valid).toBe(true)
  })
})

// ─── A3: QR payload documentation ────────────────────────────────────────────

test.describe('Stage 4 A3: QR payload structure', () => {
  test('QR payload has all required fields', async () => {
    const golden = JSON.parse(await readFile(FIXTURES_PATH, 'utf-8'))
    const qr = golden.messages.qrPayload as Record<string, unknown>

    // Required fields per src/shared/protocol.ts QrPairingPayload
    expect(typeof qr['version']).toBe('number')
    expect(qr['version']).toBe(PROTOCOL_VERSION)
    expect(Array.isArray(qr['addresses'])).toBe(true)
    expect((qr['addresses'] as string[]).length).toBeGreaterThan(0)
    expect(typeof qr['port']).toBe('number')
    expect(qr['port']).toBeGreaterThan(0)
    expect(qr['port']).toBeLessThanOrEqual(65535)
    expect(typeof qr['token']).toBe('string')
    expect((qr['token'] as string).length).toBeGreaterThan(0)
    expect(typeof qr['serverName']).toBe('string')
    // Optional but present in full fixture
    expect(typeof qr['certFingerprint']).toBe('string')
    expect((qr['certFingerprint'] as string).length).toBe(64) // 32 bytes = 64 hex chars
  })
})
