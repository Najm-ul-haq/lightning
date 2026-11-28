import crypto from 'node:crypto'
import { BRAND } from '../../shared/brand'
import { PROTOCOL_VERSION, type QrPairingPayload } from '../../shared/protocol'
import { constantTimeEquals, DeviceStore, type PairedDeviceInfo } from './deviceStore'

export const DEFAULT_PAIRING_TTL_MS = 2 * 60 * 1000 // 2 minutes
export const DEFAULT_CHALLENGE_TTL_MS = 30 * 1000 // 30 seconds
const MAX_FAILURES = 5
const FAILURE_WINDOW_MS = 60 * 1000 // 1 minute
const LOCKOUT_MS = 5 * 60 * 1000 // 5 minutes

export interface PairingSession {
  token: string
  qrPayload: QrPairingPayload
  expiresAt: number
}

interface FailureTracker {
  count: number
  firstFailureAt: number
  lockedUntil?: number
}

interface ActiveChallenge {
  nonce: string
  deviceId: string
  expiresAt: number
}

export class PairingManager {
  private activeSession: PairingSession | null = null
  private failures = new Map<string, FailureTracker>()
  private challenges = new Map<string, ActiveChallenge>()

  constructor(private readonly deviceStore: DeviceStore) {}

  /**
   * Checks if an IP or identifier is currently rate-limited.
   */
  isRateLimited(key: string, now = Date.now()): boolean {
    const entry = this.failures.get(key)
    if (!entry) return false
    if (entry.lockedUntil && now < entry.lockedUntil) {
      return true
    }
    if (entry.lockedUntil && now >= entry.lockedUntil) {
      this.failures.delete(key)
      return false
    }
    if (now - entry.firstFailureAt > FAILURE_WINDOW_MS) {
      this.failures.delete(key)
      return false
    }
    return entry.count >= MAX_FAILURES
  }

  /**
   * Records a failed attempt for rate limiting.
   */
  recordFailure(key: string, now = Date.now()): void {
    let entry = this.failures.get(key)
    if (!entry || now - entry.firstFailureAt > FAILURE_WINDOW_MS) {
      entry = { count: 1, firstFailureAt: now }
      this.failures.set(key, entry)
      return
    }

    entry.count += 1
    if (entry.count >= MAX_FAILURES) {
      entry.lockedUntil = now + LOCKOUT_MS
    }
  }

  /**
   * Resets failures after a successful operation.
   */
  resetFailures(key: string): void {
    this.failures.delete(key)
  }

  /**
   * Initiates a pairing session with a short-lived, single-use token.
   */
  startPairingSession(
    lanAddresses: string[],
    port: number,
    certFingerprint?: string,
    ttlMs = DEFAULT_PAIRING_TTL_MS
  ): PairingSession {
    // A user-initiated QR session resets prior rate-limit lockouts (e.g. from a revoked device's reconnect loop).
    this.failures.clear()
    const token = crypto.randomBytes(32).toString('base64url')
    const now = Date.now()
    const expiresAt = now + ttlMs

    const qrPayload: QrPairingPayload = {
      version: PROTOCOL_VERSION,
      addresses: lanAddresses,
      port,
      token,
      certFingerprint,
      serverName: BRAND.name
    }

    this.activeSession = {
      token,
      qrPayload,
      expiresAt
    }

    return this.activeSession
  }

  /**
   * Returns the active pairing session if still valid, or null.
   */
  getActiveSession(now = Date.now()): PairingSession | null {
    if (!this.activeSession) return null
    if (now >= this.activeSession.expiresAt) {
      this.activeSession = null
      return null
    }
    return this.activeSession
  }

  /**
   * Cancels any active pairing session.
   */
  cancelPairingSession(): void {
    this.activeSession = null
  }

  /**
   * Consumes a pairing token and registers the device.
   * Enforces single-use, expiration, and rate-limiting.
   */
  consumePairingToken(
    token: string,
    deviceId: string,
    deviceName: string,
    clientIp: string,
    now = Date.now()
  ):
    | { success: true; deviceSecret: string; info: PairedDeviceInfo }
    | { success: false; error: string } {
    if (this.isRateLimited(clientIp, now)) {
      return { success: false, error: 'Too many failed pairing attempts. Please wait.' }
    }

    const session = this.activeSession
    if (!session || now >= session.expiresAt) {
      this.recordFailure(clientIp, now)
      this.activeSession = null
      return { success: false, error: 'Pairing session has expired or does not exist.' }
    }

    if (!constantTimeEquals(session.token, token)) {
      this.recordFailure(clientIp, now)
      return { success: false, error: 'Invalid pairing token.' }
    }

    // Token is valid: immediately consume single-use session
    this.activeSession = null
    this.resetFailures(clientIp)

    const { deviceSecret, info } = this.deviceStore.registerDevice(deviceId, deviceName)
    return { success: true, deviceSecret, info }
  }

  /**
   * Creates an authentication challenge nonce for a reconnecting device.
   */
  createChallenge(
    connectionId: string,
    deviceId: string,
    ttlMs = DEFAULT_CHALLENGE_TTL_MS,
    now = Date.now()
  ): string | null {
    if (!this.deviceStore.hasDevice(deviceId)) {
      return null
    }
    const nonce = crypto.randomBytes(32).toString('hex')
    this.challenges.set(connectionId, {
      nonce,
      deviceId,
      expiresAt: now + ttlMs
    })
    return nonce
  }

  /**
   * Verifies the client's HMAC response to the active challenge.
   */
  verifyChallenge(
    connectionId: string,
    clientHmac: string,
    clientIp: string,
    now = Date.now()
  ): { success: true; info: PairedDeviceInfo } | { success: false; error: string } {
    const rateLimitKey = `${clientIp}:${connectionId}`
    if (this.isRateLimited(rateLimitKey, now) || this.isRateLimited(clientIp, now)) {
      return { success: false, error: 'Too many failed authentication attempts. Please wait.' }
    }

    const challenge = this.challenges.get(connectionId)
    this.challenges.delete(connectionId) // Single use challenge

    if (!challenge || now >= challenge.expiresAt) {
      this.recordFailure(clientIp, now)
      return { success: false, error: 'Authentication challenge expired or missing.' }
    }

    const valid = this.deviceStore.verifyAuth(challenge.deviceId, challenge.nonce, clientHmac)
    if (!valid) {
      this.recordFailure(clientIp, now)
      this.recordFailure(rateLimitKey, now)
      return { success: false, error: 'Authentication challenge response invalid.' }
    }

    this.resetFailures(clientIp)
    this.resetFailures(rateLimitKey)

    const info = this.deviceStore.getDevice(challenge.deviceId)!
    return { success: true, info }
  }

  /**
   * Cleans up expired challenges and rate-limiting entries.
   */
  cleanup(now = Date.now()): void {
    if (this.activeSession && now >= this.activeSession.expiresAt) {
      this.activeSession = null
    }
    for (const [key, ch] of this.challenges.entries()) {
      if (now >= ch.expiresAt) {
        this.challenges.delete(key)
      }
    }
    for (const [key, ft] of this.failures.entries()) {
      if (ft.lockedUntil && now >= ft.lockedUntil) {
        this.failures.delete(key)
      } else if (!ft.lockedUntil && now - ft.firstFailureAt > FAILURE_WINDOW_MS) {
        this.failures.delete(key)
      }
    }
  }
}
