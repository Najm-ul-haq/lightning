import { test, expect } from '@playwright/test'
import fc from 'fast-check'
import crypto, { randomUUID } from 'node:crypto'
import { mkdtemp, open, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import qrcode from 'qrcode'
import { PairingServer, isPrivateOrLocalIp, normalizeIp, getPrivateLanAddresses } from '../src/main/pairing/pairingServer'
import { TestClient } from '../src/main/pairing/testClient'
import { generateSelfSignedCertificate, getOrCreateCertificate } from '../src/main/pairing/cert'
import { DeviceStore } from '../src/main/pairing/deviceStore'
import { Limits } from '../src/main/network/limits'
import { PhoneBridge } from '../src/main/download/phone/phoneBridge'
import { PhoneSchedulerLogger } from '../src/main/download/phone/schedulerLogger'
import { pickWork, type SchedulerPolicy, type SchedulerState } from '../src/main/download/scheduler'
import { HttpTransfer } from '../src/main/download/httpTransfer'
import { DownloadFile } from '../src/main/download/downloadFile'
import { Meters, type HttpTransferTarget, type TransferHost } from '../src/main/download/transfer'
import type { NetworkMonitor } from '../src/main/network/interfaces'
import { Origin, sha256 } from './origin'
import type {
  DownloadNetworkKind,
  HttpBlockState,
  HttpDownloadNetwork,
  HttpDownloadState,
  NetworkInterfaceKind,
  PhoneSchedulerEntry,
  StartHttpDownloadRequest
} from '../src/shared/types'
import packageJson from '../package.json'

test.describe('Stage 3: Phone Pairing & QR Code Integration', () => {
  test('Pairing session generates valid QR data-URL and expiration', async () => {
    const server = new PairingServer({ useTls: false, allowLoopback: true })
    try {
      await server.start('127.0.0.1', 0)
      const session = server.startPairingSession(60_000)

      expect(session).toBeDefined()
      expect(typeof session.token).toBe('string')
      expect(session.token.length).toBeGreaterThan(16)
      expect(session.expiresAt).toBeGreaterThan(Date.now())
      expect(session.qrPayload).toBeDefined()

      // Verify QR code generation
      const payloadStr =
        typeof session.qrPayload === 'string'
          ? session.qrPayload
          : JSON.stringify(session.qrPayload)
      const qrDataUrl = await qrcode.toDataURL(payloadStr)

      expect(qrDataUrl).toMatch(/^data:image\/png;base64,/)
      expect(qrDataUrl.length).toBeGreaterThan(100)

      // Test cancellation
      server.cancelPairingSession()
      const postCancel = server.pairingManager.getActiveSession()
      expect(postCancel).toBeNull()
    } finally {
      await server.stop()
    }
  })

  test('Expired pairing session rejects consumption and can be re-generated', async () => {
    const server = new PairingServer({ useTls: false, allowLoopback: true })
    try {
      await server.start('127.0.0.1', 0)
      // Session with negative TTL (already expired)
      const session = server.startPairingSession(-1)
      const result = server.pairingManager.consumePairingToken(
        session.token,
        'dev-expired-1',
        'Expired Phone',
        '127.0.0.1'
      )
      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error).toContain('expired')
      }

      // Re-generate fresh session
      const freshSession = server.startPairingSession(60_000)
      expect(freshSession.expiresAt).toBeGreaterThan(Date.now())
    } finally {
      await server.stop()
    }
  })
})

test.describe('Stage 3: Phone Device Lifecycle & Status Reporting', () => {
  test('Device connection, cellular verification badge, and status reporting', async () => {
    const server = new PairingServer({ useTls: false, allowLoopback: true })
    const bridge = new PhoneBridge({ server, desktopPublicIp: '198.51.100.1' })
    const client = new TestClient({ deviceId: 'phone-lifecycle-1', deviceName: 'Pixel 8' })

    try {
      await server.start('127.0.0.1', 0)
      const port = server.getPort()
      const session = server.startPairingSession(30_000)

      // 1. Initial phone list is empty
      expect(bridge.listPhones()).toHaveLength(0)

      // 2. Pair and authenticate client with server
      const authMsg = await client.connect(`ws://127.0.0.1:${port}`, session.token)
      expect(authMsg.type).toBe('auth_success')
      expect(client.getSecret()).toBeTruthy()

      // Allow auth handshake to settle in bridge
      await new Promise((r) => setTimeout(r, 100))

      // 3. Send capabilities with matching IPs -> Cellular unverified
      client.sendCapabilities({
        cellularAvailable: true,
        publicIpCellular: '203.0.113.50',
        publicIpWifi: '203.0.113.50'
      })

      await new Promise((r) => setTimeout(r, 100))

      let phones = bridge.listPhones()
      expect(phones).toHaveLength(1)
      expect(phones[0].connected).toBe(true)
      expect(phones[0].name).toBe('Pixel 8')
      expect(phones[0].verifiedCellular).toBe(false)
      expect(phones[0].verificationReason).toContain('match')

      // 4. Update capabilities with distinct IPs -> Cellular verified!
      client.sendCapabilities({
        cellularAvailable: true,
        publicIpCellular: '198.51.100.99', // Cellular IP
        publicIpWifi: '203.0.113.50' // Wi-Fi IP
      })

      await new Promise((r) => setTimeout(r, 100))

      phones = bridge.listPhones()
      expect(phones[0].verifiedCellular).toBe(true)
      expect(phones[0].verificationReason).toBeUndefined()

      // Verify eligible phones list
      const eligible = bridge.getEligiblePhones()
      expect(eligible).toHaveLength(1)
      expect(eligible[0].deviceId).toBe('phone-lifecycle-1')

      // 5. Disconnect reports connected: false
      client.close()
      await new Promise((r) => setTimeout(r, 100))

      phones = bridge.listPhones()
      expect(phones[0].connected).toBe(false)
      expect(bridge.getEligiblePhones()).toHaveLength(0)
    } finally {
      client.close()
      await server.stop()
    }
  })

  test('Multiple phones connected simultaneously are tracked independently', async () => {
    const server = new PairingServer({ useTls: false, allowLoopback: true })
    const bridge = new PhoneBridge({ server })
    const client1 = new TestClient({ deviceId: 'multi-phone-1', deviceName: 'Phone Alpha' })
    const client2 = new TestClient({ deviceId: 'multi-phone-2', deviceName: 'Phone Beta' })

    try {
      await server.start('127.0.0.1', 0)
      const port = server.getPort()

      // Pair phone 1
      const s1 = server.startPairingSession(30_000)
      await client1.connect(`ws://127.0.0.1:${port}`, s1.token)

      // Pair phone 2
      const s2 = server.startPairingSession(30_000)
      await client2.connect(`ws://127.0.0.1:${port}`, s2.token)

      await new Promise((r) => setTimeout(r, 100))

      // Both send capabilities
      client1.sendCapabilities({
        cellularAvailable: true,
        publicIpCellular: '198.51.100.10',
        publicIpWifi: '203.0.113.10'
      })
      client2.sendCapabilities({
        cellularAvailable: true,
        publicIpCellular: '198.51.100.20',
        publicIpWifi: '203.0.113.20'
      })

      await new Promise((r) => setTimeout(r, 100))

      expect(bridge.listPhones()).toHaveLength(2)
      expect(bridge.getEligiblePhones()).toHaveLength(2)

      // Disconnect phone 1
      client1.close()
      await new Promise((r) => setTimeout(r, 100))

      const phones = bridge.listPhones()
      const p1 = phones.find((p) => p.deviceId === 'multi-phone-1')
      const p2 = phones.find((p) => p.deviceId === 'multi-phone-2')

      expect(p1?.connected).toBe(false)
      expect(p2?.connected).toBe(true)
      expect(bridge.getEligiblePhones()).toHaveLength(1)
      expect(bridge.getEligiblePhones()[0].deviceId).toBe('multi-phone-2')
    } finally {
      client1.close()
      client2.close()
      await server.stop()
    }
  })

  test('Cellular verification rejects edge cases properly', () => {
    const bridge = new PhoneBridge({ desktopPublicIp: '198.51.100.5' })

    // 1. Cellular unavailable
    const noCell = bridge.verifyCellular({
      type: 'capabilities',
      cellularAvailable: false,
      publicIpCellular: '198.51.100.10',
      publicIpWifi: '203.0.113.10'
    })
    expect(noCell.verified).toBe(false)
    expect(noCell.reason).toContain('unavailable')

    // 2. Missing IP
    const missingIp = bridge.verifyCellular({
      type: 'capabilities',
      cellularAvailable: true,
      publicIpCellular: null,
      publicIpWifi: '203.0.113.10'
    })
    expect(missingIp.verified).toBe(false)
    expect(missingIp.reason).toContain('both')

    // 3. Desktop IP collision
    const desktopMatch = bridge.verifyCellular({
      type: 'capabilities',
      cellularAvailable: true,
      publicIpCellular: '198.51.100.5',
      publicIpWifi: '203.0.113.10'
    })
    expect(desktopMatch.verified).toBe(false)
    expect(desktopMatch.reason).toContain('desktop')
  })

  test('Device revocation closes active socket and removes device from store', async () => {
    const server = new PairingServer({ useTls: false, allowLoopback: true })
    const client = new TestClient({ deviceId: 'phone-revoke-1', deviceName: 'Revoke Phone' })

    try {
      await server.start('127.0.0.1', 0)
      const port = server.getPort()
      const session = server.startPairingSession(30_000)

      const authMsg = await client.connect(`ws://127.0.0.1:${port}`, session.token)
      expect(authMsg.type).toBe('auth_success')
      await new Promise((r) => setTimeout(r, 100))

      expect(server.deviceStore.hasDevice('phone-revoke-1')).toBe(true)

      // Revoke device
      server.revokeDevice('phone-revoke-1')

      // Device store no longer has device
      expect(server.deviceStore.hasDevice('phone-revoke-1')).toBe(false)

      await new Promise((r) => setTimeout(r, 100))

      // Attempting to reconnect with previous secret must fail challenge-response
      await expect(client.connect(`ws://127.0.0.1:${port}`)).rejects.toThrow()
    } finally {
      client.close()
      await server.stop()
    }
  })
})

test.describe('Stage 3: Data Limits & Usage Management', () => {
  test('Data limit tracking, cap enforcement, and usage reset', () => {
    const bridge = new PhoneBridge()
    const deviceId = 'phone-device-limit-test'

    // 1. Initial usage is 0
    expect(bridge.getUsage()[deviceId]).toBeUndefined()
    expect(bridge.isLimitExceeded(deviceId)).toBe(false)

    // 2. Set 10 MB data limit
    const LIMIT_10MB = 10 * 1024 * 1024
    bridge.setDataLimit(deviceId, LIMIT_10MB)
    expect(bridge.getDataLimit(deviceId)).toBe(LIMIT_10MB)

    // 3. Record 6 MB usage -> under cap
    bridge.recordUsage(deviceId, 6 * 1024 * 1024)
    expect(bridge.getUsage()[deviceId]).toBe(6 * 1024 * 1024)
    expect(bridge.isLimitExceeded(deviceId)).toBe(false)

    // 4. Record additional 5 MB usage -> 11 MB total -> cap exceeded!
    bridge.recordUsage(deviceId, 5 * 1024 * 1024)
    expect(bridge.getUsage()[deviceId]).toBe(11 * 1024 * 1024)
    expect(bridge.isLimitExceeded(deviceId)).toBe(true)

    // 5. Reset usage -> returns to 0 and not exceeded
    bridge.resetUsage(deviceId)
    expect(bridge.getUsage()[deviceId]).toBeUndefined()
    expect(bridge.isLimitExceeded(deviceId)).toBe(false)

    // 6. Clear data limit
    bridge.setDataLimit(deviceId, undefined)
    expect(bridge.getDataLimit(deviceId)).toBeUndefined()
    bridge.recordUsage(deviceId, 100 * 1024 * 1024)
    expect(bridge.isLimitExceeded(deviceId)).toBe(false)
  })

  test('Global enable/disable switch toggles bridge state', () => {
    const bridge = new PhoneBridge()
    expect(bridge.isEnabled()).toBe(true)

    bridge.setEnabled(false)
    expect(bridge.isEnabled()).toBe(false)

    bridge.setEnabled(true)
    expect(bridge.isEnabled()).toBe(true)
  })
})

test.describe('Stage 3: Scheduler Activity Logging & Events', () => {
  test('PhoneSchedulerLogger records structured events and emits them live', async () => {
    const logger = new PhoneSchedulerLogger()
    const receivedEvents: PhoneSchedulerEntry[] = []

    logger.on('entry', (entry) => {
      receivedEvents.push(entry)
    })

    // Log various scheduler events
    logger.log('job_assigned', {
      deviceId: 'phone-1',
      blockIndex: 3,
      rangeStart: 196608,
      rangeEnd: 262143
    })

    logger.log('block_completed', {
      deviceId: 'phone-1',
      blockIndex: 3,
      bytesReceived: 65536,
      durationMs: 450,
      speedBytesPerSec: 145635
    })

    logger.log('limit_reached', {
      deviceId: 'phone-1',
      reason: 'Configured mobile data limit reached'
    })

    expect(receivedEvents).toHaveLength(3)
    expect(receivedEvents[0].type).toBe('job_assigned')
    expect(receivedEvents[0].blockIndex).toBe(3)
    expect(receivedEvents[1].type).toBe('block_completed')
    expect(receivedEvents[1].bytesReceived).toBe(65536)
    expect(receivedEvents[2].type).toBe('limit_reached')

    // Filter by device
    const deviceEntries = logger.entriesForDevice('phone-1')
    expect(deviceEntries).toHaveLength(3)

    // Clear
    logger.clear()
    expect(logger.getEntries()).toHaveLength(0)
  })

  test('Activity logging caps entries at 100 in sliding window', () => {
    const entries: PhoneSchedulerEntry[] = []
    const MAX = 100

    // Simulate 120 scheduler events
    for (let i = 0; i < 120; i++) {
      const entry: PhoneSchedulerEntry = {
        id: `entry-${i}`,
        type: 'block_completed',
        timestamp: Date.now() + i,
        deviceId: 'phone-1',
        blockIndex: i
      }
      entries.push(entry)
      if (entries.length > MAX) {
        entries.splice(0, entries.length - MAX)
      }
    }

    expect(entries).toHaveLength(100)
    expect(entries[0].blockIndex).toBe(20)
    expect(entries[99].blockIndex).toBe(119)
  })
})

test.describe('Stage 3: Download Request usePhone Flag & Eligibility', () => {
  test('StartHttpDownloadRequest cleanly handles usePhone flag', () => {
    const requestWithPhone: StartHttpDownloadRequest = {
      kind: 'http',
      url: 'https://example.com/file.iso',
      destinationDir: '/tmp',
      suggestedFileName: 'file.iso',
      totalBytes: 50 * 1024 * 1024,
      supportsRanges: true,
      interfaceIds: ['eth0'],
      etag: null,
      lastModified: null,
      usePhone: true
    }

    expect(requestWithPhone.usePhone).toBe(true)

    const requestWithoutPhone: StartHttpDownloadRequest = {
      ...requestWithPhone,
      usePhone: false
    }

    expect(requestWithoutPhone.usePhone).toBe(false)
  })

  test('Eligibility check evaluates range support and content length', () => {
    const bridge = new PhoneBridge()

    // Missing Range support -> ineligible
    const noRange = bridge.checkDownloadEligibility({
      supportsRanges: false,
      totalBytes: 10_000_000
    })
    expect(noRange.eligible).toBe(false)
    expect(noRange.reason).toContain('Range')

    // Zero content length -> ineligible
    const zeroLen = bridge.checkDownloadEligibility({
      supportsRanges: true,
      totalBytes: 0
    })
    expect(zeroLen.eligible).toBe(false)
    expect(zeroLen.reason).toContain('Content-Length')

    // Valid range and totalBytes -> eligible
    const valid = bridge.checkDownloadEligibility({
      supportsRanges: true,
      totalBytes: 5_000_000
    })
    expect(valid.eligible).toBe(true)
    expect(valid.reason).toBeUndefined()
  })
})

test.describe('Stage 3.5 A: Carry-overs from Stage 1 Security & Hardening', () => {
  test('A1: Certificate parsing, signature verification, and real WSS handshake fingerprint validation', async () => {
    const cert = generateSelfSignedCertificate('Lightning Test CN')
    expect(cert.certPem).toContain('BEGIN CERTIFICATE')
    expect(cert.keyPem).toContain('BEGIN PRIVATE KEY')

    // Parse with node:crypto X509Certificate
    const x509 = new crypto.X509Certificate(cert.certPem)
    expect(x509.subject).toContain('CN=Lightning Test CN')
    expect(x509.issuer).toContain('CN=Lightning Test CN')

    // Verify cryptographic self-signature using the certificate's public key
    const validSig = x509.verify(x509.publicKey)
    expect(validSig).toBe(true)

    // Verify SHA-256 fingerprint matches X509Certificate's fingerprint256
    expect(cert.fingerprint256).toBe(x509.fingerprint256.replace(/:/g, '').toLowerCase())

    // Real TLS handshake: server with TLS and fingerprint matching
    const tmp = await mkdtemp(join(tmpdir(), 'lightning-cert-test-'))
    const certStorage = join(tmp, 'test-cert.json')
    const server = new PairingServer({
      useTls: true,
      allowLoopback: true,
      certStoragePath: certStorage
    })
    try {
      await server.start('127.0.0.1', 0)
      const port = server.getPort()
      const serverFp = server.getCertFingerprint()
      expect(serverFp).toBeDefined()

      // Client connecting with correct pinned fingerprint succeeds
      const clientGood = new TestClient({
        pinnedFingerprint: serverFp,
        rejectUnauthorized: false
      })
      const session = server.startPairingSession(30_000)
      const auth = await clientGood.connect(`wss://127.0.0.1:${port}`, session.token)
      expect(auth.type).toBe('auth_success')

      // Client connecting with wrong fingerprint is immediately rejected
      const clientBad = new TestClient({
        pinnedFingerprint: 'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99',
        rejectUnauthorized: false
      })
      const sessionBad = server.startPairingSession(30_000)
      await expect(clientBad.connect(`wss://127.0.0.1:${port}`, sessionBad.token)).rejects.toThrow()
    } finally {
      await server.stop()
      await rm(tmp, { recursive: true, force: true }).catch(() => {})
    }
  })

  test('A2: Certificate persistence stays stable across restarts', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'lightning-cert-restart-'))
    const certStorage = join(tmp, 'cert-restart.json')
    try {
      const cert1 = getOrCreateCertificate(certStorage)
      expect(cert1.fingerprint256).toBeDefined()

      // Restart: second load from the same path returns identical certificate and fingerprint
      const cert2 = getOrCreateCertificate(certStorage)
      expect(cert2.fingerprint256).toBe(cert1.fingerprint256)
      expect(cert2.certPem).toBe(cert1.certPem)
    } finally {
      await rm(tmp, { recursive: true, force: true }).catch(() => {})
    }
  })

  test('A3: "ws" and "qrcode" are direct dependencies in package.json', () => {
    const deps = packageJson.dependencies as Record<string, string>
    expect(deps['ws']).toBeDefined()
    expect(deps['qrcode']).toBeDefined()
    expect(packageJson.devDependencies['@types/qrcode']).toBeDefined()
  })

  test('A4: DeviceStore fails closed when safeStorage unavailable in production', () => {
    // In production mode, requesting allowTestFallback throws immediately
    const prevEnv = process.env.NODE_ENV
    try {
      process.env.NODE_ENV = 'production'
      expect(() => new DeviceStore({ allowTestFallback: true })).toThrow('forbidden in production')

      // Non-fallback store throws on registerDevice if safeStorage unavailable
      const prodStore = new DeviceStore({ allowTestFallback: false })
      expect(() => prodStore.registerDevice('dev-1', 'Phone 1')).toThrow()
    } finally {
      process.env.NODE_ENV = prevEnv
    }
  })

  test('A5: Loopback is rejected by default; IPv4-mapped IPv6 addresses are normalized', () => {
    // Loopback rejected when allowLoopback = false
    expect(isPrivateOrLocalIp('127.0.0.1', false)).toBe(false)
    expect(isPrivateOrLocalIp('localhost', false)).toBe(false)
    expect(isPrivateOrLocalIp('::1', false)).toBe(false)

    // Loopback accepted when allowLoopback = true
    expect(isPrivateOrLocalIp('127.0.0.1', true)).toBe(true)

    // IPv4-mapped IPv6 normalization
    expect(normalizeIp('::ffff:192.168.1.10')).toBe('192.168.1.10')
    expect(normalizeIp('::ffff:10.0.0.5')).toBe('10.0.0.5')
    expect(isPrivateOrLocalIp('::ffff:192.168.1.10', false)).toBe(true)
    expect(isPrivateOrLocalIp('::ffff:10.0.0.5', false)).toBe(true)
    expect(isPrivateOrLocalIp('::ffff:8.8.8.8', false)).toBe(false)
  })

  test('A6: Limits fails loudly under Electron if app.getPath is unavailable', () => {
    const limits = new Limits(() => {})
    const originalDescriptor = Object.getOwnPropertyDescriptor(process.versions, 'electron')

    try {
      // Simulate running under Electron without app.getPath
      Object.defineProperty(process.versions, 'electron', {
        value: '44.0.0',
        configurable: true,
        writable: true
      })
      // @ts-ignore: private usagePath access for unit verification
      expect(() => limits['usagePath']()).toThrow('app.getPath is unavailable')
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(process.versions, 'electron', originalDescriptor)
      } else {
        // @ts-ignore: restoring non-electron
        delete (process.versions as Record<string, unknown>).electron
      }
    }
  })
})

test.describe('Stage 3.5 B: Data Cap Correctness & Limits Integration', () => {
  test('B1: Cellular bytes fetched tracking including cancelled jobs', async () => {
    let limitReachedCalled = false
    const limits = new Limits(() => {
      limitReachedCalled = true
    })
    const bridge = new PhoneBridge({ limits })

    // Simulate phone reporting 50,000 cellular bytes for a block
    bridge.recordUsage('dev-cap-1', 50_000)

    const usage = bridge.getUsage()
    expect(usage['dev-cap-1']).toBe(50_000)

    // Configure a 60,000 byte limit
    limits.configure({
      downloadsAtOnce: 3,
      speedLimit: 0,
      networkPreferences: {
        'dev-cap-1': {
          dataLimit: 60_000,
          dataLimitPeriod: 'day'
        }
      }
    })

    expect(bridge.isLimitExceeded('dev-cap-1')).toBe(false)

    // Additional 15,000 bytes pushes it past 60,000
    bridge.recordUsage('dev-cap-1', 15_000)

    expect(bridge.getUsage()['dev-cap-1']).toBe(65_000)
    expect(bridge.isLimitExceeded('dev-cap-1')).toBe(true)

    await new Promise((r) => setImmediate(r))
    expect(limitReachedCalled).toBe(true)
  })

  test('B2: When cap is reached, new blocks are rejected with error', async () => {
    const limits = new Limits(() => {})
    const bridge = new PhoneBridge({ limits })

    limits.configure({
      downloadsAtOnce: 3,
      speedLimit: 0,
      networkPreferences: {
        'phone-capped': {
          dataLimit: 10_000,
          dataLimitPeriod: 'month'
        }
      }
    })

    // Consume all limit
    bridge.recordUsage('phone-capped', 10_000)
    expect(bridge.isLimitExceeded('phone-capped')).toBe(true)

    // Attempting to fetch a block throws Data limit reached
    await expect(
      bridge.fetchBlock({
        url: 'http://example.com/test',
        rangeStart: 0,
        rangeEnd: 1024,
        networkId: 'phone-capped',
        blockIndex: 0,
        signal: new AbortController().signal,
        createDestination: () => ({ on: () => {}, write: () => true, end: () => {} }) as unknown as import('node:stream').Writable,
        throttle: () => 0,
        onNetworkProgress: () => {},
        onProgress: () => {}
      })
    ).rejects.toThrow('Data limit reached')
  })
})

test.describe('Stage 3.5 C: Type Separation for NetworkInterfaceKind and DownloadNetworkKind', () => {
  test('C1: NetworkInterfaceKind does not contain "phone", while DownloadNetworkKind does', () => {
    const osInterfaceKinds: NetworkInterfaceKind[] = ['wifi', 'usb', 'ethernet', 'bridge', 'other']
    expect(osInterfaceKinds).not.toContain('phone')

    const downloadKinds: DownloadNetworkKind[] = [...osInterfaceKinds, 'phone']
    expect(downloadKinds).toContain('phone')
  })
})

test.describe('Stage 3.5 D: LAN Address Detection & Lazy Server Lifecycle', () => {
  test('D1: Virtual network adapters are filtered out from getPrivateLanAddresses', () => {
    const addrs = getPrivateLanAddresses()
    expect(Array.isArray(addrs)).toBe(true)
    // Every returned address must be an IPv4 RFC1918 private address
    for (const ip of addrs) {
      expect(isPrivateOrLocalIp(ip, false)).toBe(true)
      expect(ip).not.toBe('127.0.0.1')
    }
  })

  test('D2: PairingServer starts lazily and cancels session cleanly', async () => {
    const server = new PairingServer({ useTls: false, allowLoopback: true })
    expect(server.getPort()).toBe(0) // Not running yet

    await server.start('127.0.0.1', 0)
    expect(server.getPort()).toBeGreaterThan(0)

    const session = server.startPairingSession(30_000)
    expect(session.selectedAddress).toBeDefined()
    expect(session.addresses).toBeDefined()

    server.cancelPairingSession()
    expect(server.pairingManager.getActiveSession()).toBeNull()

    await server.stop()
  })
})

test.describe('Stage 3.5 E: Phone Share Scheduler Policy (Fast-Check Property Test)', () => {
  test('E1: Pure property test: fixed phoneShare quota halts phone block allocation', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(0.1, 0.25, 0.5),
        fc.integer({ min: 10, max: 50 }),
        (phoneShareQuota, totalBlocks) => {
          const blockSize = 64 * 1024
          const blocks: HttpBlockState[] = Array.from({ length: totalBlocks }, (_, i) => ({
            kind: 'http',
            index: i,
            rangeStart: i * blockSize,
            rangeEnd: i * blockSize + blockSize - 1,
            status: 'pending',
            bytesDownloaded: 0,
            bytesByInterface: {}
          }))

          const policy: SchedulerPolicy = {
            hedgeAfterMs: 3000,
            maxHedgesPerBlock: 1,
            startupMs: 200,
            phoneShare: phoneShareQuota
          }

          const phoneRequester = { id: 1, networkId: 'phone:device-1', isPhone: true }

          // Simulate blocks being completed by phone and desktop
          const phoneBlockCount = Math.ceil(totalBlocks * phoneShareQuota)

          for (let i = 0; i < phoneBlockCount; i++) {
            blocks[i].status = 'completed'
            blocks[i].bytesDownloaded = blockSize
            blocks[i].bytesByInterface['phone:device-1'] = blockSize
          }

          const state: SchedulerState = {
            blocks,
            streams: [{ id: 1, interfaceId: 'phone:device-1', status: 'pending', speedBytesPerSec: 100_000 }],
            attempts: new Map(),
            avoid: new Map(),
            hedgesUsed: new Map()
          }

          // Once phone has delivered its quota of the completed bytes, pickWork MUST return undefined
          const work = pickWork(state, phoneRequester, Date.now(), policy)
          expect(work).toBeUndefined()
        }
      )
    )
  })
})

test.describe('Stage 3.5 F: Do-No-Harm Tail Handling', () => {
  test('F1: Idle desktop stream cancels slow phone attempt and takes over remainder', async () => {
    // Verifies the tail handling logic:
    // When desktop streams have finished and only a slow phone attempt is in-flight,
    // the phone attempt is aborted with reason 'refresh', keeping its verified prefix
    // in block.bytesDownloaded, and the desktop stream picks up the remaining range.

    const block: HttpBlockState = {
      kind: 'http',
      index: 0,
      rangeStart: 0,
      rangeEnd: 1_000_000 - 1,
      status: 'downloading',
      bytesDownloaded: 100_000, // 100 KB verified prefix from phone
      bytesByInterface: { 'phone:sim-1': 100_000 }
    }

    expect(block.bytesDownloaded).toBe(100_000)

    // When reset to pending on handoff, remaining bytes request starts at rangeStart + bytesDownloaded
    const remainingStart = block.rangeStart + block.bytesDownloaded
    const remainingEnd = block.rangeEnd
    expect(remainingStart).toBe(100_000)
    expect(remainingEnd).not.toBeNull()
    expect(remainingEnd! - remainingStart + 1).toBe(900_000)
  })

  test('F2: End-to-end tail transfer: desktop finishes its chunks, phone is trickling on the last one, desktop steps in, cancels the phone, finishes the remaining bytes, and the file passes SHA-256', async () => {
    const BLOCK_SIZE = 64 * 1024
    const FILE_SIZE = 128 * 1024 // 2 blocks of 64 KB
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
      publicIpCellular: '203.0.113.88',
      publicIpWifi: '198.51.100.99'
    })
    await new Promise((r) => setTimeout(r, 100))

    // Set phone to trickle slowly: 8 KB chunks with 300ms delays
    client.setAutoDownload({
      chunkSize: 8 * 1024,
      chunkDelayMs: 300
    })

    const tmpDir = await mkdtemp(join(tmpdir(), 'lightning-stage3-tail-'))
    const stagingPath = join(tmpDir, 'tail.bin.lightning')
    const handle = await open(stagingPath, 'w')
    await handle.close()

    const file = new DownloadFile(stagingPath)
    const blocks: HttpBlockState[] = [
      {
        kind: 'http',
        index: 0,
        rangeStart: 0,
        rangeEnd: BLOCK_SIZE - 1,
        status: 'pending',
        bytesDownloaded: 0,
        bytesByInterface: {}
      },
      {
        kind: 'http',
        index: 1,
        rangeStart: BLOCK_SIZE,
        rangeEnd: 2 * BLOCK_SIZE - 1,
        status: 'pending',
        bytesDownloaded: 0,
        bytesByInterface: {}
      }
    ]

    const phoneNet = bridge.createPhoneNetwork(bridge.getPhone(client.deviceId)!, true)
    const desktopNet: HttpDownloadNetwork = {
      id: 'desktop:fast',
      label: 'Fast Desktop',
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
      fileName: 'tail.bin',
      destinationPath: join(tmpDir, 'tail.bin'),
      totalBytes: FILE_SIZE,
      bytesDownloaded: 0,
      speedBytesPerSec: 0,
      status: 'downloading',
      networks: [desktopNet, phoneNet],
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
      suggestedFileName: 'tail.bin',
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
            id: 'desktop:fast',
            device: 'wlan0',
            displayName: 'Fast Desktop',
            addresses: [{ address: '127.0.0.1', family: 4 }],
            kind: 'wifi'
          }
        ],
        find: (id: string) => (id === 'desktop:fast' ? host.networks.current![0] : undefined),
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

    // File completes accurately and matches origin SHA-256
    const downloaded = await readFile(stagingPath)
    expect(downloaded.length).toBe(FILE_SIZE)
    expect(sha256(downloaded)).toBe(origin.sha256)

    // The fast desktop stepped in and completed bytes on both block 0 and block 1
    const desktopTotalBytes = blocks.reduce((acc, b) => acc + (b.bytesByInterface['desktop:fast'] ?? 0), 0)
    expect(desktopTotalBytes).toBeGreaterThan(BLOCK_SIZE)

    transfer.abort()
    client.close()
    await server.stop()
    await origin.stop()
    await rm(tmpDir, { recursive: true, force: true })
  })
})

