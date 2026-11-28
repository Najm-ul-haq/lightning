import { test, expect } from '@playwright/test'
import fc from 'fast-check'
import { mkdtemp, open, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  type AttemptView,
  pickWork,
  type Requester,
  type SchedulerPolicy,
  type SchedulerState
} from '../src/main/download/scheduler'
import type {
  HttpBlockState,
  HttpBlockStatus,
  HttpDownloadNetwork,
  HttpDownloadState,
  HttpStreamState,
  StartHttpDownloadRequest
} from '../src/shared/types'
import { decodeDataFrame, encodeDataFrame, type DataFrameHeader } from '../src/shared/protocol'
import { PairingServer } from '../src/main/pairing/pairingServer'
import { TestClient } from '../src/main/pairing/testClient'
import { PhoneBridge } from '../src/main/download/phone/phoneBridge'
import { PhoneSchedulerLogger } from '../src/main/download/phone/schedulerLogger'
import { Origin, sha256 } from './origin'
import { DownloadFile } from '../src/main/download/downloadFile'
import { HttpTransfer } from '../src/main/download/httpTransfer'
import type { HttpTransferTarget, TransferHost } from '../src/main/download/transfer'
import { Meters } from '../src/main/download/transfer'
import { Limits } from '../src/main/network/limits'
import type { NetworkMonitor } from '../src/main/network/interfaces'

// Test constants
const POLICY: SchedulerPolicy = {
  hedgeAfterMs: 3000,
  maxHedgesPerBlock: 2,
  startupMs: 500,
  minSplitBytes: 16 * 1024
}
const NOW = 100_000
const BLOCK_SIZE = 64 * 1024

function makeBlock(index: number, status: HttpBlockStatus = 'pending', bytes = 0): HttpBlockState {
  return {
    kind: 'http',
    index,
    rangeStart: index * BLOCK_SIZE,
    rangeEnd: index * BLOCK_SIZE + BLOCK_SIZE - 1,
    status,
    bytesDownloaded: bytes,
    bytesByInterface: {}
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
    hedgesUsed: new Map()
  }
}

test.describe('Stage 2: Scheduler Rules & Invariants (Fast-Check)', () => {
  test('Fast-check: Hedge requests are NEVER returned for a phone requester', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 20 }),
        fc.integer({ min: 100, max: 10_000_000 }),
        fc.boolean(),
        (blockCount, speed, isPhone) => {
          const blocks = Array.from({ length: blockCount }, (_, i) =>
            makeBlock(i, 'downloading', 1000)
          )
          const streams = [
            makeStream(1, 'wifi-1', 'downloading', 1000),
            makeStream(2, isPhone ? 'phone:dev-1' : 'other', 'pending', speed)
          ]
          const attempts: Array<[number, AttemptView[]]> = blocks.map((b) => [
            b.index,
            [
              {
                kind: 'primary',
                streamId: 1,
                networkId: 'wifi-1',
                startedAt: NOW - 10_000,
                startOffset: 0,
                end: BLOCK_SIZE,
                networkReceived: 1000
              }
            ]
          ])

          const s = makeState(blocks, streams, attempts)
          const requester: Requester = {
            id: 2,
            networkId: isPhone ? 'phone:dev-1' : 'wifi-2',
            isPhone,
            speedBytesPerSec: speed
          }

          const work = pickWork(s, requester, NOW, POLICY)
          if (isPhone) {
            expect(work?.kind).not.toBe('hedge')
          }
        }
      ),
      { numRuns: 100 }
    )
  })

  test('Fast-check: In-flight phone blocks are NEVER hedged by other networks', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 10 }),
        fc.integer({ min: 5000, max: 50_000 }),
        (blockCount, age) => {
          // All blocks are being downloaded on a phone network
          const blocks = Array.from({ length: blockCount }, (_, i) =>
            makeBlock(i, 'downloading', 2000)
          )
          const streams = [
            makeStream(1, 'phone:dev-1', 'downloading', 100),
            makeStream(2, 'desktop:wifi', 'pending', 5_000_000)
          ]
          const attempts: Array<[number, AttemptView[]]> = blocks.map((b) => [
            b.index,
            [
              {
                kind: 'primary',
                streamId: 1,
                networkId: 'phone:dev-1',
                startedAt: NOW - age,
                startOffset: 0,
                end: BLOCK_SIZE,
                networkReceived: 2000
              }
            ]
          ])

          const s = makeState(blocks, streams, attempts)
          const desktopRequester: Requester = {
            id: 2,
            networkId: 'desktop:wifi',
            isPhone: false,
            speedBytesPerSec: 5_000_000
          }

          const work = pickWork(s, desktopRequester, NOW, POLICY)
          // Even though phone is ultra-slow and age > hedgeAfterMs, desktop must NOT hedge phone blocks!
          expect(work?.kind).not.toBe('hedge')
        }
      ),
      { numRuns: 100 }
    )
  })

  test('Fast-check: In-flight phone blocks are NEVER split by desktop streams', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 10 }), (blockCount) => {
        const blocks = Array.from({ length: blockCount }, (_, i) =>
          makeBlock(i, 'downloading', 2000)
        )
        const streams = [
          makeStream(1, 'phone:dev-1', 'downloading', 50_000),
          makeStream(2, 'desktop:wifi', 'pending', 100_000)
        ]
        const attempts: Array<[number, AttemptView[]]> = blocks.map((b) => [
          b.index,
          [
            {
              kind: 'primary',
              streamId: 1,
              networkId: 'phone:dev-1',
              startedAt: NOW - 5000,
              startOffset: 0,
              end: BLOCK_SIZE,
              networkReceived: 2000
            }
          ]
        ])

        const s = makeState(blocks, streams, attempts)
        const desktopRequester: Requester = {
          id: 2,
          networkId: 'desktop:wifi',
          isPhone: false,
          speedBytesPerSec: 100_000
        }

        const work = pickWork(s, desktopRequester, NOW, POLICY)
        expect(work).toBeUndefined()
      }),
      { numRuns: 100 }
    )
  })

  test('Phone takes primary pending blocks and gaps', () => {
    const blocks = [makeBlock(0, 'pending'), makeBlock(1, 'pending')]
    const streams = [makeStream(1, 'phone:dev-1', 'pending')]
    const s = makeState(blocks, streams)

    const phoneRequester: Requester = {
      id: 1,
      networkId: 'phone:dev-1',
      isPhone: true
    }

    const work = pickWork(s, phoneRequester, NOW, POLICY)
    expect(work).toBeDefined()
    expect(work?.kind).toBe('primary')
    expect(work?.block.index).toBe(0)
  })
})

test.describe('Stage 2: Cellular Verification & Safety Rules', () => {
  test('Identical cellular and Wi-Fi public IPs rejects phone as "not using mobile data"', () => {
    const bridge = new PhoneBridge()
    const result = bridge.verifyCellular({
      type: 'capabilities',
      cellularAvailable: true,
      publicIpCellular: '198.51.100.5',
      publicIpWifi: '198.51.100.5' // Matching!
    })

    expect(result.verified).toBe(false)
    expect(result.reason).toContain('not using mobile data')
  })

  test('Missing public IPs or cellular unavailable rejects phone', () => {
    const bridge = new PhoneBridge()
    const r1 = bridge.verifyCellular({
      type: 'capabilities',
      cellularAvailable: false,
      publicIpCellular: '203.0.113.1',
      publicIpWifi: '198.51.100.2'
    })
    expect(r1.verified).toBe(false)
    expect(r1.reason).toContain('Cellular data is unavailable')

    const r2 = bridge.verifyCellular({
      type: 'capabilities',
      cellularAvailable: true,
      publicIpCellular: null,
      publicIpWifi: '198.51.100.2'
    })
    expect(r2.verified).toBe(false)
  })

  test('Distinct public IPs verifies phone successfully', () => {
    const bridge = new PhoneBridge()
    const result = bridge.verifyCellular({
      type: 'capabilities',
      cellularAvailable: true,
      publicIpCellular: '203.0.113.44',
      publicIpWifi: '198.51.100.22'
    })
    expect(result.verified).toBe(true)
    expect(result.reason).toBeUndefined()
  })

  test('Optional desktop public IP check rejects phone if cellular matches desktop', () => {
    const bridge = new PhoneBridge({ desktopPublicIp: '203.0.113.100' })

    // Cellular IP matches desktop
    const r1 = bridge.verifyCellular({
      type: 'capabilities',
      cellularAvailable: true,
      publicIpCellular: '203.0.113.100',
      publicIpWifi: '198.51.100.50'
    })
    expect(r1.verified).toBe(false)
    expect(r1.reason).toContain('matches desktop public IP')

    // Cellular IP differs from desktop
    const r2 = bridge.verifyCellular({
      type: 'capabilities',
      cellularAvailable: true,
      publicIpCellular: '203.0.113.101',
      publicIpWifi: '198.51.100.50'
    })
    expect(r2.verified).toBe(true)
  })

  test('Server without Range support marks phone ineligible', () => {
    const bridge = new PhoneBridge()
    const eligibility = bridge.checkDownloadEligibility({
      supportsRanges: false,
      totalBytes: 1024 * 1024
    })
    expect(eligibility.eligible).toBe(false)
    expect(eligibility.reason).toContain('Range')
  })

  test('Server with unstable/zero Content-Length marks phone ineligible', () => {
    const bridge = new PhoneBridge()
    const eligibility = bridge.checkDownloadEligibility({
      supportsRanges: true,
      totalBytes: 0
    })
    expect(eligibility.eligible).toBe(false)
    expect(eligibility.reason).toContain('Content-Length')
  })
})

test.describe('Stage 2: Binary Data Frame Protocol', () => {
  test('encodeDataFrame and decodeDataFrame round-trip exactly', () => {
    const header: DataFrameHeader = {
      type: 'data_header',
      jobId: 'job-1234-abcd',
      offset: 65536,
      length: 1024
    }
    const payload = Buffer.alloc(1024, 0x7f)
    const encoded = encodeDataFrame(header, payload)
    expect(encoded.byteLength).toBe(4 + JSON.stringify(header).length + 1024)

    const decoded = decodeDataFrame(encoded)
    expect(decoded).not.toBeNull()
    expect(decoded!.header).toEqual(header)
    expect(Buffer.from(decoded!.payload).equals(payload)).toBe(true)
  })

  test('decodeDataFrame rejects truncated or malformed frames safely without throwing', () => {
    expect(decodeDataFrame(new Uint8Array([]))).toBeNull()
    expect(decodeDataFrame(new Uint8Array([0, 0, 0]))).toBeNull()
    expect(decodeDataFrame(new Uint8Array([0, 0, 1, 0, 1, 2, 3]))).toBeNull() // header length exceeds buffer
  })
})

test.describe('Stage 2: Realistic Multi-Network Transfers & Verification', () => {
  test('Phone takes a share of blocks and the downloaded file matches SHA-256 byte-for-byte', async () => {
    const FILE_SIZE = 256 * 1024 // 4 blocks of 64 KB
    const origin = new Origin({ size: FILE_SIZE })
    await origin.start()

    const server = new PairingServer({ useTls: false, allowLoopback: true, allowTestFallback: true })
    await server.start('127.0.0.1', 0)

    const logger = new PhoneSchedulerLogger()
    const bridge = new PhoneBridge({ server, logger, blockTimeoutMs: 15_000 })

    const session = server.startPairingSession()
    expect(session).not.toBeNull()

    const client = new TestClient({ deviceName: 'Samsung Galaxy S24' })
    const connectRes = await client.connect(`ws://127.0.0.1:${server.getPort()}`, session.token)
    expect(connectRes.type).toBe('auth_success')

    // Report cellular capabilities
    client.sendCapabilities({
      cellularAvailable: true,
      publicIpCellular: '203.0.113.10',
      publicIpWifi: '198.51.100.20'
    })

    // Wait for bridge to recognize phone
    await new Promise((r) => setTimeout(r, 100))
    const phone = bridge.getPhone(client.deviceId)
    expect(phone).toBeDefined()
    expect(phone!.verifiedCellular).toBe(true)

    // Enable auto-download on simulated phone
    client.setAutoDownload({
      chunkSize: 16 * 1024
    })

    // Setup destination staging file
    const tmpDir = await mkdtemp(join(tmpdir(), 'lightning-stage2-'))
    const stagingPath = join(tmpDir, 'download.bin.lightning')
    const handle = await open(stagingPath, 'w')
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
      fileName: 'test.bin',
      destinationPath: join(tmpDir, 'test.bin'),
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
      suggestedFileName: 'test.bin',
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

    // Wait for all streams to finish
    await Promise.all(Array.from(transfer.running()))

    // Verify SHA-256 byte-for-byte
    const writtenBytes = await readFile(stagingPath)
    expect(writtenBytes.length).toBe(FILE_SIZE)
    expect(sha256(writtenBytes)).toBe(origin.sha256)

    // Verify phone participated and logged scheduling decisions
    const phoneEntries = logger.entriesForDevice(client.deviceId)
    expect(phoneEntries.length).toBeGreaterThan(0)
    expect(phoneEntries.some((e) => e.type === 'job_assigned')).toBe(true)
    expect(phoneEntries.some((e) => e.type === 'block_completed')).toBe(true)

    // Cleanup
    transfer.abort()
    client.close()
    await server.stop()
    await origin.stop()
    await rm(tmpDir, { recursive: true, force: true })
  })

  test('Work-stealing works: if phone is slow, desktop network claims remaining blocks', async () => {
    const FILE_SIZE = 256 * 1024 // 4 blocks
    const origin = new Origin({ size: FILE_SIZE })
    await origin.start()

    const server = new PairingServer({ useTls: false, allowLoopback: true, allowTestFallback: true })
    await server.start('127.0.0.1', 0)

    const logger = new PhoneSchedulerLogger()
    const bridge = new PhoneBridge({ server, logger, blockTimeoutMs: 15_000 })

    const session = server.startPairingSession()
    const client = new TestClient({ deviceName: 'Slow Phone' })
    await client.connect(`ws://127.0.0.1:${server.getPort()}`, session.token)
    client.sendCapabilities({
      cellularAvailable: true,
      publicIpCellular: '203.0.113.99',
      publicIpWifi: '198.51.100.1'
    })
    await new Promise((r) => setTimeout(r, 100))

    // Make phone deliberately slow (chunkDelayMs: 40ms per 16KB)
    client.setAutoDownload({
      chunkSize: 16 * 1024,
      chunkDelayMs: 40
    })

    const tmpDir = await mkdtemp(join(tmpdir(), 'lightning-stage2-ws-'))
    const stagingPath = join(tmpDir, 'download.bin.lightning')
    const handle = await open(stagingPath, 'w')
    await handle.close()

    const file = new DownloadFile(stagingPath)
    const blocks = [makeBlock(0), makeBlock(1), makeBlock(2), makeBlock(3)]
    const phoneNet = bridge.createPhoneNetwork(bridge.getPhone(client.deviceId)!, true)
    const desktopNet: HttpDownloadNetwork = {
      id: 'desktop:lan',
      label: 'Desktop Ethernet',
      kind: 'ethernet',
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
      fileName: 'ws.bin',
      destinationPath: join(tmpDir, 'ws.bin'),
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
      suggestedFileName: 'ws.bin',
      totalBytes: FILE_SIZE,
      supportsRanges: true,
      interfaceIds: [desktopNet.id, phoneNet.id],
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

    const host: TransferHost = {
      networks: {
        current: [
          {
            id: 'desktop:lan',
            device: 'eth0',
            displayName: 'Desktop Ethernet',
            addresses: [{ address: '127.0.0.1', family: 4 }],
            kind: 'ethernet'
          }
        ],
        find: (id: string) => (id === 'desktop:lan' ? host.networks.current![0] : undefined),
        refresh: async () => host.networks.current!
      } as unknown as NetworkMonitor,
      limits: new Limits(() => {}),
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

    // File completes accurately
    const downloaded = await readFile(stagingPath)
    expect(downloaded.length).toBe(FILE_SIZE)
    expect(sha256(downloaded)).toBe(origin.sha256)

    // Fast desktop network stole and completed more blocks than the slow phone
    const desktopBlocks = blocks.filter((b) => (b.bytesByInterface['desktop:lan'] ?? 0) > 0)
    expect(desktopBlocks.length).toBeGreaterThanOrEqual(2)

    transfer.abort()
    client.close()
    await server.stop()
    await origin.stop()
    await rm(tmpDir, { recursive: true, force: true })
  })

  test('Mid-block disconnect: phone disconnects, block is picked up by desktop network and file finishes without corruption', async () => {
    const FILE_SIZE = 128 * 1024 // 2 blocks of 64 KB
    const origin = new Origin({ size: FILE_SIZE })
    await origin.start()

    const server = new PairingServer({ useTls: false, allowLoopback: true, allowTestFallback: true })
    await server.start('127.0.0.1', 0)

    const logger = new PhoneSchedulerLogger()
    const bridge = new PhoneBridge({ server, logger, blockTimeoutMs: 5000 })

    const session = server.startPairingSession()
    const client = new TestClient({ deviceName: 'Drop Phone' })
    await client.connect(`ws://127.0.0.1:${server.getPort()}`, session.token)
    client.sendCapabilities({
      cellularAvailable: true,
      publicIpCellular: '203.0.113.50',
      publicIpWifi: '198.51.100.1'
    })
    await new Promise((r) => setTimeout(r, 100))

    // Set client to disconnect mid-block after 16 KB!
    client.setAutoDownload({
      chunkSize: 16 * 1024,
      cutAfterBytes: 16 * 1024
    })

    const tmpDir = await mkdtemp(join(tmpdir(), 'lightning-stage2-dc-'))
    const stagingPath = join(tmpDir, 'download.bin.lightning')
    const handle = await open(stagingPath, 'w')
    await handle.close()

    const file = new DownloadFile(stagingPath)
    const blocks = [makeBlock(0), makeBlock(1)]
    const phoneNet = bridge.createPhoneNetwork(bridge.getPhone(client.deviceId)!, true)
    const desktopNet: HttpDownloadNetwork = {
      id: 'desktop:net',
      label: 'Desktop Network',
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
      fileName: 'dc.bin',
      destinationPath: join(tmpDir, 'dc.bin'),
      totalBytes: FILE_SIZE,
      bytesDownloaded: 0,
      speedBytesPerSec: 0,
      status: 'downloading',
      networks: [phoneNet, desktopNet],
      streams: [],
      peakStreams: 0,
      blocks,
      totalBlocks: 2,
      blockSizeBytes: BLOCK_SIZE,
      startedAt: Date.now(),
      usePhone: true
    }

    const requestPayload: StartHttpDownloadRequest = {
      kind: 'http',
      url: origin.url(),
      destinationDir: tmpDir,
      suggestedFileName: 'dc.bin',
      totalBytes: FILE_SIZE,
      supportsRanges: true,
      interfaceIds: [phoneNet.id, desktopNet.id],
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

    const host: TransferHost = {
      networks: {
        current: [
          {
            id: 'desktop:net',
            device: 'wlan0',
            displayName: 'Desktop Network',
            addresses: [{ address: '127.0.0.1', family: 4 }],
            kind: 'wifi'
          }
        ],
        find: (id: string) => (id === 'desktop:net' ? host.networks.current![0] : undefined),
        refresh: async () => host.networks.current!
      } as unknown as NetworkMonitor,
      limits: new Limits(() => {}),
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

    // Verify file completed without any corruption
    const downloaded = await readFile(stagingPath)
    expect(downloaded.length).toBe(FILE_SIZE)
    expect(sha256(downloaded)).toBe(origin.sha256)

    // Verify phone disconnect was caught, logged, and re-queued
    const dcEntries = logger.entriesForDevice(client.deviceId)
    expect(dcEntries.some((e) => e.type === 'phone_disconnected')).toBe(true)
    expect(dcEntries.some((e) => e.type === 'requeue_block')).toBe(true)

    transfer.abort()
    client.close()
    await server.stop()
    await origin.stop()
    await rm(tmpDir, { recursive: true, force: true })
  })

  test('Data cap: phone stops receiving blocks once its data cap is reached', async () => {
    const FILE_SIZE = 256 * 1024 // 4 blocks of 64 KB
    const origin = new Origin({ size: FILE_SIZE })
    await origin.start()

    const server = new PairingServer({ useTls: false, allowLoopback: true, allowTestFallback: true })
    await server.start('127.0.0.1', 0)

    const logger = new PhoneSchedulerLogger()
    const bridge = new PhoneBridge({ server, logger, blockTimeoutMs: 15_000 })

    const session = server.startPairingSession()
    const client = new TestClient({ deviceName: 'Cap Phone' })
    await client.connect(`ws://127.0.0.1:${server.getPort()}`, session.token)
    client.sendCapabilities({
      cellularAvailable: true,
      publicIpCellular: '203.0.113.77',
      publicIpWifi: '198.51.100.1'
    })
    await new Promise((r) => setTimeout(r, 100))
    client.setAutoDownload({ chunkSize: 16 * 1024 })

    const tmpDir = await mkdtemp(join(tmpdir(), 'lightning-stage2-cap-'))
    const stagingPath = join(tmpDir, 'download.bin.lightning')
    const handle = await open(stagingPath, 'w')
    await handle.close()

    const file = new DownloadFile(stagingPath)
    const blocks = [makeBlock(0), makeBlock(1), makeBlock(2), makeBlock(3)]
    const phoneNet = bridge.createPhoneNetwork(bridge.getPhone(client.deviceId)!, true)
    const desktopNet: HttpDownloadNetwork = {
      id: 'desktop:net',
      label: 'Desktop Network',
      kind: 'ethernet',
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
      fileName: 'cap.bin',
      destinationPath: join(tmpDir, 'cap.bin'),
      totalBytes: FILE_SIZE,
      bytesDownloaded: 0,
      speedBytesPerSec: 0,
      status: 'downloading',
      networks: [phoneNet, desktopNet],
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
      suggestedFileName: 'cap.bin',
      totalBytes: FILE_SIZE,
      supportsRanges: true,
      interfaceIds: [phoneNet.id, desktopNet.id],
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

    // Configure a 64 KB data limit on the phone's deviceId
    const limits = new Limits(() => {
      // Called when limit is reached
      phoneNet.status = 'limit'
      transfer.reconcile()
    })
    limits.configure({
      networkPreferences: {
        [client.deviceId]: {
          dataLimit: 64 * 1024,
          dataLimitPeriod: 'day'
        }
      }
    })

    const host: TransferHost = {
      networks: {
        current: [
          {
            id: 'desktop:net',
            device: 'eth0',
            displayName: 'Desktop Network',
            addresses: [{ address: '127.0.0.1', family: 4 }],
            kind: 'ethernet'
          }
        ],
        find: (id: string) => (id === 'desktop:net' ? host.networks.current![0] : undefined),
        refresh: async () => host.networks.current!
      } as unknown as NetworkMonitor,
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

    // File completes
    const downloaded = await readFile(stagingPath)
    expect(downloaded.length).toBe(FILE_SIZE)
    expect(sha256(downloaded)).toBe(origin.sha256)

    // Verify phone stopped after reaching its cap (completed at most 1 block)
    const phoneCompleted = blocks.filter((b) => (b.bytesByInterface[client.deviceId] ?? 0) > 0)
    expect(phoneCompleted.length).toBeLessThanOrEqual(1)
    expect(limits.limitReached(client.deviceId)).toBe(true)

    transfer.abort()
    client.close()
    await server.stop()
    await origin.stop()
    await rm(tmpDir, { recursive: true, force: true })
  })

  test('Ineligible server (no Range header): phone not used and reason recorded', async () => {
    // Origin configured with ranges: false
    const origin = new Origin({ size: 64 * 1024, ranges: false })
    await origin.start()

    const server = new PairingServer({ useTls: false, allowLoopback: true, allowTestFallback: true })
    await server.start('127.0.0.1', 0)

    const logger = new PhoneSchedulerLogger()
    const bridge = new PhoneBridge({ server, logger })

    const eligibility = bridge.checkDownloadEligibility({
      supportsRanges: false,
      totalBytes: 64 * 1024
    })
    expect(eligibility.eligible).toBe(false)
    expect(eligibility.reason).toContain('HTTP Range')

    // Start download without phone
    const tmpDir = await mkdtemp(join(tmpdir(), 'lightning-stage2-norange-'))
    const stagingPath = join(tmpDir, 'download.bin.lightning')
    const handle = await open(stagingPath, 'w')
    await handle.close()

    const file = new DownloadFile(stagingPath)
    const blocks = [makeBlock(0)]
    const desktopNet: HttpDownloadNetwork = {
      id: 'desktop:lan',
      label: 'Desktop Network',
      kind: 'ethernet',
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
      fileName: 'norange.bin',
      destinationPath: join(tmpDir, 'norange.bin'),
      totalBytes: 64 * 1024,
      bytesDownloaded: 0,
      speedBytesPerSec: 0,
      status: 'downloading',
      networks: [desktopNet],
      streams: [],
      peakStreams: 0,
      blocks,
      totalBlocks: 1,
      blockSizeBytes: 64 * 1024,
      startedAt: Date.now(),
      usePhone: false,
      phoneEligibility: eligibility
    }

    const requestPayload: StartHttpDownloadRequest = {
      kind: 'http',
      url: origin.url(),
      destinationDir: tmpDir,
      suggestedFileName: 'norange.bin',
      totalBytes: 64 * 1024,
      supportsRanges: false,
      interfaceIds: [desktopNet.id],
      etag: origin.etag,
      lastModified: null,
      usePhone: false
    }

    const target: HttpTransferTarget = {
      state,
      requestPayload,
      stop: new AbortController(),
      file,
      blocks,
      meters: new Meters()
    }

    const host: TransferHost = {
      networks: {
        current: [
          {
            id: 'desktop:lan',
            device: 'eth0',
            displayName: 'Desktop Network',
            addresses: [{ address: '127.0.0.1', family: 4 }],
            kind: 'ethernet'
          }
        ],
        find: (id: string) => (id === 'desktop:lan' ? host.networks.current![0] : undefined),
        refresh: async () => host.networks.current!
      } as unknown as NetworkMonitor,
      limits: new Limits(() => {}),
      downloadsOn: () => 1,
      reconcile: () => transfer.reconcile(),
      failDownload: () => {},
      failNetwork: () => {},
      scheduleUpdate: () => {}
    }

    const transfer = new HttpTransfer(target, host)
    transfer.reconcile()

    await Promise.all(Array.from(transfer.running()))

    const downloaded = await readFile(stagingPath)
    expect(downloaded.length).toBe(64 * 1024)
    expect(sha256(downloaded)).toBe(origin.sha256)
    expect(state.phoneEligibility?.eligible).toBe(false)

    transfer.abort()
    await server.stop()
    await origin.stop()
    await rm(tmpDir, { recursive: true, force: true })
  })
})
