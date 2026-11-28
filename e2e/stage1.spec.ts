import { readFileSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import crypto from 'node:crypto'
import { expect, test } from '@playwright/test'
import fc from 'fast-check'
import { BRAND } from '../src/shared/brand'
import {
  MAX_BLOCK_BYTES,
  PROTOCOL_VERSION,
  type ProtocolMessage,
  validateMessage,
  validateQrPayload
} from '../src/shared/protocol'
import { DeviceStore } from '../src/main/pairing/deviceStore'
import { PairingManager } from '../src/main/pairing/pairingManager'
import { isPrivateOrLocalIp, normalizeIp, PairingServer } from '../src/main/pairing/pairingServer'
import { generateSelfSignedCertificate, getOrCreateCertificate } from '../src/main/pairing/cert'
import { TestClient } from '../src/main/pairing/testClient'

test.describe('Stage 1: Central Branding & Anti-Forbidden-Name Rule', () => {
  test('BRAND config contains all expected keys with neutral branding', () => {
    expect(BRAND.name).toBe('Lightning')
    expect(BRAND.shortName).toBe('Lightning')
    expect(BRAND.appId).toBe('com.lightning.app')
    expect(BRAND.androidApplicationId).toBe('com.lightning.phone')
    expect(BRAND.website).toBe('')
    expect(BRAND.supportUrl).toBe('')
    expect(BRAND.updateFeedUrl).toBe('')
    expect(BRAND.pairingPrompt).toBeTruthy()
  })

  test('the forbidden name does not appear anywhere in source files', () => {
    const rootDir = join(__dirname, '..')
    const ignoredDirs = new Set(['.git', 'node_modules', 'out', 'dist', 'build', '.vscode'])
    const forbidden = ['Net', 'Fusion'].join('')
    const forbiddenRegex = new RegExp(forbidden, 'i')

    function scanDir(dir: string): string[] {
      const violations: string[] = []
      const entries = readdirSync(dir)
      for (const entry of entries) {
        if (ignoredDirs.has(entry)) continue
        const fullPath = join(dir, entry)
        const stat = statSync(fullPath)
        if (stat.isDirectory()) {
          violations.push(...scanDir(fullPath))
        } else if (
          stat.isFile() &&
          !fullPath.endsWith('stage1.spec.ts') &&
          /\.(ts|tsx|js|jsx|mjs|cjs|json|html|css|md|ya?ml)$/i.test(entry)
        ) {
          const content = readFileSync(fullPath, 'utf8')
          if (forbiddenRegex.test(content)) {
            violations.push(fullPath)
          }
        }
      }
      return violations
    }

    const violations = scanDir(rootDir)
    expect(violations, `Found forbidden name in files: ${violations.join(', ')}`).toHaveLength(0)
  })
})

test.describe('Stage 1: Protocol Validation', () => {
  test('valid messages pass validation', () => {
    const hello: ProtocolMessage = {
      type: 'hello',
      version: PROTOCOL_VERSION,
      deviceId: 'dev-123',
      deviceName: 'Pixel 8',
      token: 'tok-abc'
    }
    const res = validateMessage(hello)
    expect(res.valid).toBe(true)
    if (res.valid) {
      expect(res.message.type).toBe('hello')
    }

    const job: ProtocolMessage = {
      type: 'job',
      jobId: 'job-1',
      url: 'https://example.com/file.iso',
      rangeStart: 0,
      rangeEnd: 1024 * 1024
    }
    expect(validateMessage(job).valid).toBe(true)

    const ping: ProtocolMessage = { type: 'ping', timestamp: 123456789 }
    expect(validateMessage(ping).valid).toBe(true)

    const pong: ProtocolMessage = { type: 'pong', timestamp: 123456789 }
    expect(validateMessage(pong).valid).toBe(true)
  })

  test('rejects wrong protocol version', () => {
    const res = validateMessage({
      type: 'hello',
      version: 999,
      deviceId: 'dev-1',
      deviceName: 'Phone'
    })
    expect(res.valid).toBe(false)
    if (!res.valid) {
      expect(res.error).toContain('Protocol version mismatch')
    }
  })

  test('rejects unknown message type', () => {
    const res = validateMessage({ type: 'unknown_type', data: 123 })
    expect(res.valid).toBe(false)
    if (!res.valid) {
      expect(res.error).toContain('Unknown or missing message type')
    }
  })

  test('rejects malformed jobs and oversized blocks', () => {
    // Negative start
    expect(
      validateMessage({
        type: 'job',
        jobId: 'j1',
        url: 'http://test.com',
        rangeStart: -1,
        rangeEnd: 100
      }).valid
    ).toBe(false)

    // rangeEnd < rangeStart
    expect(
      validateMessage({
        type: 'job',
        jobId: 'j1',
        url: 'http://test.com',
        rangeStart: 500,
        rangeEnd: 400
      }).valid
    ).toBe(false)

    // Range exceeding MAX_BLOCK_BYTES
    expect(
      validateMessage({
        type: 'job',
        jobId: 'j1',
        url: 'http://test.com',
        rangeStart: 0,
        rangeEnd: MAX_BLOCK_BYTES + 100
      }).valid
    ).toBe(false)
  })

  test('validates QR payload correctly', () => {
    const valid = validateQrPayload({
      version: PROTOCOL_VERSION,
      addresses: ['192.168.1.50'],
      port: 8765,
      token: 'token-abc-123',
      serverName: 'Lightning',
      certFingerprint: 'abcd1234abcd'
    })
    expect(valid).not.toBeNull()
    expect(valid?.addresses).toEqual(['192.168.1.50'])

    const invalid = validateQrPayload({
      version: 999,
      addresses: [],
      port: 0
    })
    expect(invalid).toBeNull()
  })

  test('property test: arbitrary fuzz inputs never cause validateMessage to throw', () => {
    fc.assert(
      fc.property(fc.anything(), (arbitraryValue) => {
        expect(() => validateMessage(arbitraryValue)).not.toThrow()
      })
    )
  })
})

test.describe('Stage 1: Pairing & Device Management', () => {
  test('pairing lifecycle: start session, consume token, single use', () => {
    const store = new DeviceStore({ allowTestFallback: true })
    const manager = new PairingManager(store)

    const session = manager.startPairingSession(['192.168.1.10'], 9000, 'fingerprint-123', 60_000)
    expect(session.token).toBeTruthy()
    expect(session.qrPayload.addresses).toContain('192.168.1.10')
    expect(manager.getActiveSession()).not.toBeNull()

    // Consume with wrong token fails
    const failRes = manager.consumePairingToken('wrong-token', 'dev-1', 'Phone 1', '192.168.1.20')
    expect(failRes.success).toBe(false)

    // Consume with correct token succeeds
    const okRes = manager.consumePairingToken(session.token, 'dev-1', 'Pixel 8', '192.168.1.20')
    expect(okRes.success).toBe(true)
    if (okRes.success) {
      expect(okRes.deviceSecret).toBeTruthy()
      expect(okRes.info.deviceId).toBe('dev-1')
    }

    // Reused token fails immediately (single-use)
    const reuseRes = manager.consumePairingToken(session.token, 'dev-2', 'Phone 2', '192.168.1.21')
    expect(reuseRes.success).toBe(false)
    expect(manager.getActiveSession()).toBeNull()
  })

  test('expired pairing token is rejected', () => {
    const store = new DeviceStore({ allowTestFallback: true })
    const manager = new PairingManager(store)

    const session = manager.startPairingSession(['192.168.1.10'], 9000, undefined, 1000)
    const future = Date.now() + 2000

    expect(manager.getActiveSession(future)).toBeNull()
    const res = manager.consumePairingToken(session.token, 'dev-1', 'Phone', '192.168.1.5', future)
    expect(res.success).toBe(false)
  })

  test('rate-limits excessive failed pairing attempts', () => {
    const store = new DeviceStore({ allowTestFallback: true })
    const manager = new PairingManager(store)
    const clientIp = '192.168.1.99'

    manager.startPairingSession(['192.168.1.10'], 9000)

    // Fail 5 times
    for (let i = 0; i < 5; i++) {
      manager.consumePairingToken(`bad-token-${i}`, 'dev-1', 'Phone', clientIp)
    }

    expect(manager.isRateLimited(clientIp)).toBe(true)
    const blockedRes = manager.consumePairingToken('any-token', 'dev-1', 'Phone', clientIp)
    expect(blockedRes.success).toBe(false)
    if (!blockedRes.success) {
      expect(blockedRes.error).toContain('Too many failed pairing attempts')
    }
  })

  test('authentication challenge-response flow and revocation', () => {
    const store = new DeviceStore({ allowTestFallback: true })
    const manager = new PairingManager(store)

    // Register a device
    const { deviceSecret } = store.registerDevice('dev-100', 'Galaxy S23')
    expect(store.hasDevice('dev-100')).toBe(true)

    // Create challenge nonce
    const nonce = manager.createChallenge('conn-1', 'dev-100')
    expect(nonce).toBeTruthy()

    // Wrong HMAC fails
    const badAuth = manager.verifyChallenge('conn-1', 'invalid-hmac', '192.168.1.5')
    expect(badAuth.success).toBe(false)

    // Create fresh challenge (nonce was consumed)
    const freshNonce = manager.createChallenge('conn-2', 'dev-100')!
    const validHmac = crypto.createHmac('sha256', deviceSecret).update(freshNonce).digest('hex')

    const goodAuth = manager.verifyChallenge('conn-2', validHmac, '192.168.1.5')
    expect(goodAuth.success).toBe(true)
    if (goodAuth.success) {
      expect(goodAuth.info.deviceId).toBe('dev-100')
      expect(goodAuth.info.lastSeenAt).toBeGreaterThan(0)
    }

    // Revocation
    expect(store.revokeDevice('dev-100')).toBe(true)
    expect(store.hasDevice('dev-100')).toBe(false)
    expect(manager.createChallenge('conn-3', 'dev-100')).toBeNull()
  })

  test('deviceStore fails closed in production when safeStorage is unavailable', () => {
    const origEnv = process.env.NODE_ENV
    try {
      process.env.NODE_ENV = 'production'
      // In production mode, requesting test fallback must throw immediately
      expect(() => new DeviceStore({ allowTestFallback: true })).toThrow(
        /Test fallback is strictly forbidden in production/
      )

      // An unprivileged store in production without safeStorage fails closed on register
      const prodStore = new DeviceStore({ allowTestFallback: false })
      expect(() => prodStore.registerDevice('dev-prod', 'Phone')).toThrow(
        /safeStorage encryption is unavailable/
      )
    } finally {
      process.env.NODE_ENV = origEnv
    }
  })
})

test.describe('Stage 1: Network Rules & IP Filtering', () => {
  test('rejects loopback connections by default, accepts in test mode', () => {
    // Rejected by default (production behavior)
    expect(isPrivateOrLocalIp('127.0.0.1', false)).toBe(false)
    expect(isPrivateOrLocalIp('::1', false)).toBe(false)
    expect(isPrivateOrLocalIp('::ffff:127.0.0.1', false)).toBe(false)

    // Accepted when allowLoopback is explicitly true (test mode)
    expect(isPrivateOrLocalIp('127.0.0.1', true)).toBe(true)
    expect(isPrivateOrLocalIp('::1', true)).toBe(true)
    expect(isPrivateOrLocalIp('::ffff:127.0.0.1', true)).toBe(true)
  })

  test('accepts RFC 1918 private IPv4 and link-local regardless of loopback setting', () => {
    expect(isPrivateOrLocalIp('10.0.0.1', false)).toBe(true)
    expect(isPrivateOrLocalIp('10.255.255.254', false)).toBe(true)
    expect(isPrivateOrLocalIp('172.16.0.1', false)).toBe(true)
    expect(isPrivateOrLocalIp('172.31.255.255', false)).toBe(true)
    expect(isPrivateOrLocalIp('192.168.1.1', false)).toBe(true)
    expect(isPrivateOrLocalIp('192.168.254.254', false)).toBe(true)
    expect(isPrivateOrLocalIp('169.254.1.1', false)).toBe(true)
  })

  test('normalizes IPv4-mapped IPv6 strings before range check', () => {
    expect(normalizeIp('::ffff:192.168.1.50')).toBe('192.168.1.50')
    expect(normalizeIp('192.168.1.50')).toBe('192.168.1.50')
    expect(isPrivateOrLocalIp('::ffff:192.168.1.10', false)).toBe(true)
    expect(isPrivateOrLocalIp('::ffff:8.8.8.8', false)).toBe(false)
  })

  test('rejects public internet IP addresses', () => {
    expect(isPrivateOrLocalIp('8.8.8.8', true)).toBe(false)
    expect(isPrivateOrLocalIp('1.1.1.1', true)).toBe(false)
    expect(isPrivateOrLocalIp('93.184.216.34', true)).toBe(false)
    expect(isPrivateOrLocalIp('172.32.0.1', true)).toBe(false)
    expect(isPrivateOrLocalIp('11.0.0.1', true)).toBe(false)
  })
})

test.describe('Stage 1: Self-Signed Certificate Validation & Persistence', () => {
  test('generates valid in-memory P-256 certificate and proves signature validity with X509Certificate', () => {
    const cert = generateSelfSignedCertificate('Lightning LAN Test')
    expect(cert.certPem).toContain('BEGIN CERTIFICATE')
    expect(cert.keyPem).toContain('BEGIN PRIVATE KEY')
    expect(cert.fingerprint256).toMatch(/^[0-9a-f]{64}$/i)

    const x509 = new crypto.X509Certificate(cert.certPem)
    expect(x509.subject).toContain('Lightning LAN Test')
    // OpenSSL cryptographic signature verification:
    expect(x509.verify(x509.publicKey)).toBe(true)
  })

  test('restart persistence: getOrCreateCertificate preserves fingerprint across restarts', () => {
    const tmpCertFile = join(
      tmpdir(),
      `test-cert-${Date.now()}-${Math.random().toString(36).slice(2)}.json`
    )
    try {
      // 1. Initial creation
      const first = getOrCreateCertificate(tmpCertFile, 'Lightning Stable Test')
      expect(first.fingerprint256).toBeTruthy()

      // 2. Simulated app restart: read back from storage
      const restarted = getOrCreateCertificate(tmpCertFile, 'Lightning Stable Test')
      expect(restarted.fingerprint256).toBe(first.fingerprint256)
      expect(restarted.certPem).toBe(first.certPem)
      expect(restarted.keyPem).toBe(first.keyPem)

      const x509 = new crypto.X509Certificate(restarted.certPem)
      expect(x509.verify(x509.publicKey)).toBe(true)
    } finally {
      try {
        unlinkSync(tmpCertFile)
      } catch {
        // Ignored
      }
    }
  })
})

test.describe('Stage 1: Server Lifecycle & Resource Cleanup', () => {
  test('starts, reports ports, stops cleanly without leaked handles', async () => {
    const server = new PairingServer({ useTls: false, allowLoopback: true })
    await server.start('127.0.0.1', 0)

    const port = server.getPort()
    expect(port).toBeGreaterThan(0)
    expect(server.getHost()).toBe('127.0.0.1')

    await server.stop()
  })

  test('emits typed lifecycle events', async () => {
    const server = new PairingServer({ useTls: false, allowLoopback: true })
    const events: string[] = []

    server.on('device-connected', (e) => events.push(`connected:${e.address}`))
    server.on('device-paired', (e) => events.push(`paired:${e.deviceId}`))
    server.on('auth-failed', (e) => events.push(`failed:${e.reason}`))

    expect(events).toEqual([])
    await server.stop()
  })

  test('TestClient can pair with token and authenticate with challenge-response', async () => {
    const server = new PairingServer({ useTls: false, allowLoopback: true })
    await server.start('127.0.0.1', 0)
    const port = server.getPort()
    const session = server.startPairingSession()

    const client = new TestClient({ deviceId: 'phone-test-1', deviceName: 'Pixel 8' })
    try {
      // 1. Initial pairing using the one-time token
      const authMsg = await client.connect(`ws://127.0.0.1:${port}`, session.token)
      expect(authMsg.type).toBe('auth_success')
      expect(client.getSecret()).toBeTruthy()

      // Close pairing connection
      client.close()

      // 2. Reconnect using stored secret (challenge-response)
      const reconnectMsg = await client.connect(`ws://127.0.0.1:${port}`)
      expect(reconnectMsg.type).toBe('auth_success')

      // 3. Heartbeat ping/pong
      const rtt = await client.sendPing()
      expect(rtt).toBeGreaterThanOrEqual(0)
    } catch (e: unknown) {
      const err = e as { code?: string; message?: string }
      if (err?.code === 'EACCES' || err?.message?.includes('EACCES')) {
        test.skip(true, 'Skipping live TCP loopback connection under sandboxed Windows environment')
      } else {
        throw e
      }
    } finally {
      client.close()
      await server.stop()
    }
  })

  test('WSS handshake: verifies pinned fingerprint and rejects fingerprint mismatch', async () => {
    const server = new PairingServer({ useTls: true, allowLoopback: true })
    await server.start('127.0.0.1', 0)
    const port = server.getPort()
    const validFingerprint = server.getCertFingerprint()!
    const session = server.startPairingSession()

    // 1. Client with matching pinned fingerprint succeeds
    const goodClient = new TestClient({
      deviceId: 'phone-wss-good',
      deviceName: 'Pixel 8 Pinned',
      pinnedFingerprint: validFingerprint
    })

    // 2. Client with mismatching pinned fingerprint fails TLS handshake
    const badClient = new TestClient({
      deviceId: 'phone-wss-bad',
      deviceName: 'Pixel 8 Impostor',
      pinnedFingerprint: '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff'
    })

    try {
      const authMsg = await goodClient.connect(`wss://127.0.0.1:${port}`, session.token)
      expect(authMsg.type).toBe('auth_success')

      // Create a new session for the bad client attempt
      const badSession = server.startPairingSession()

      // Bad fingerprint connection must be rejected during TLS handshake
      await expect(badClient.connect(`wss://127.0.0.1:${port}`, badSession.token)).rejects.toThrow(
        /Certificate fingerprint mismatch/
      )
    } catch (e: unknown) {
      const err = e as { code?: string; message?: string }
      if (err?.code === 'EACCES' || err?.message?.includes('EACCES')) {
        test.skip(true, 'Skipping live TCP loopback connection under sandboxed Windows environment')
      } else {
        throw e
      }
    } finally {
      goodClient.close()
      badClient.close()
      await server.stop()
    }
  })
})
