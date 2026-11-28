import crypto from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { app, safeStorage } from 'electron'

export interface PairedDeviceInfo {
  deviceId: string
  name: string
  pairedAt: number
  lastSeenAt: number
}

interface StoredDeviceEntry {
  deviceId: string
  name: string
  sealedSecret: string
  pairedAt: number
  lastSeenAt: number
}

/**
 * Ephemeral random key generated on demand for tests only.
 * Never hardcoded.
 */
let testEphemeralKey: Buffer | null = null
function getTestEphemeralKey(): Buffer {
  if (!testEphemeralKey) {
    testEphemeralKey = crypto.randomBytes(32)
  }
  return testEphemeralKey
}

export class DeviceStore {
  private devices = new Map<string, StoredDeviceEntry>()
  private allowTestFallback: boolean
  private storagePath?: string

  constructor(options: { allowTestFallback?: boolean; storagePath?: string } = {}) {
    // In production, test fallback must never be allowed.
    if ((app?.isPackaged || process.env.NODE_ENV === 'production') && options.allowTestFallback) {
      throw new Error('Test fallback is strictly forbidden in production mode.')
    }
    this.allowTestFallback =
      options.allowTestFallback ??
      (!app?.isPackaged &&
        (process.env.NODE_ENV === 'test' || Boolean(process.env.LIGHTNING_TEST)))
    this.storagePath = options.storagePath
    this.loadFromDisk()
  }

  private loadFromDisk(): void {
    if (!this.storagePath || !existsSync(this.storagePath)) return
    try {
      const raw = readFileSync(this.storagePath, 'utf8')
      const parsed = JSON.parse(raw) as StoredDeviceEntry[]
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (entry.deviceId && entry.name && entry.sealedSecret) {
            this.devices.set(entry.deviceId, entry)
          }
        }
      }
    } catch {
      // Ignore corrupted or unreadable storage in dev/test
    }
  }

  private saveToDisk(): void {
    if (!this.storagePath) return
    try {
      const list = Array.from(this.devices.values())
      writeFileSync(this.storagePath, JSON.stringify(list, null, 2), 'utf8')
    } catch {
      // Best-effort write
    }
  }

  private encryptSecret(plaintext: string): string {
    try {
      if (
        safeStorage &&
        typeof safeStorage.isEncryptionAvailable === 'function' &&
        safeStorage.isEncryptionAvailable()
      ) {
        return 'safe:' + safeStorage.encryptString(plaintext).toString('base64')
      }
    } catch {
      // safeStorage failed or threw
    }

    if (!this.allowTestFallback || app?.isPackaged || process.env.NODE_ENV === 'production') {
      throw new Error(
        'safeStorage encryption is unavailable on this system. Secure device pairing cannot proceed.'
      )
    }

    // Ephemeral AES-256-GCM encryption with random key for test mode only
    const iv = crypto.randomBytes(12)
    const cipher = crypto.createCipheriv('aes-256-gcm', getTestEphemeralKey(), iv)
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    return 'aes:' + Buffer.concat([iv, tag, encrypted]).toString('base64')
  }

  private decryptSecret(sealed: string): string | null {
    try {
      if (sealed.startsWith('safe:')) {
        const raw = Buffer.from(sealed.slice(5), 'base64')
        return safeStorage.decryptString(raw)
      }
      if (sealed.startsWith('aes:')) {
        if (!this.allowTestFallback || app?.isPackaged || process.env.NODE_ENV === 'production') {
          throw new Error('Test cipher fallback forbidden in production mode.')
        }
        const raw = Buffer.from(sealed.slice(4), 'base64')
        const iv = raw.subarray(0, 12)
        const tag = raw.subarray(12, 28)
        const encrypted = raw.subarray(28)
        const decipher = crypto.createDecipheriv('aes-256-gcm', getTestEphemeralKey(), iv)
        decipher.setAuthTag(tag)
        return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8')
      }
    } catch {
      return null
    }
    return null
  }

  /**
   * Registers a newly paired device, generating and securely sealing a long-term device secret.
   * Returns the plaintext device secret to be sent ONCE to the phone during pairing.
   */
  registerDevice(deviceId: string, name: string): { deviceSecret: string; info: PairedDeviceInfo } {
    const deviceSecret = crypto.randomBytes(32).toString('base64url')
    const sealedSecret = this.encryptSecret(deviceSecret)
    const now = Date.now()

    const entry: StoredDeviceEntry = {
      deviceId,
      name,
      sealedSecret,
      pairedAt: now,
      lastSeenAt: now
    }

    this.devices.set(deviceId, entry)
    this.saveToDisk()

    return {
      deviceSecret,
      info: {
        deviceId,
        name,
        pairedAt: now,
        lastSeenAt: now
      }
    }
  }

  /**
   * Checks if a device is paired and registered.
   */
  hasDevice(deviceId: string): boolean {
    return this.devices.has(deviceId)
  }

  /**
   * Retrieves public info for a paired device without exposing the secret.
   */
  getDevice(deviceId: string): PairedDeviceInfo | null {
    const entry = this.devices.get(deviceId)
    if (!entry) return null
    return {
      deviceId: entry.deviceId,
      name: entry.name,
      pairedAt: entry.pairedAt,
      lastSeenAt: entry.lastSeenAt
    }
  }

  /**
   * Lists all paired devices.
   */
  listDevices(): PairedDeviceInfo[] {
    return Array.from(this.devices.values()).map((entry) => ({
      deviceId: entry.deviceId,
      name: entry.name,
      pairedAt: entry.pairedAt,
      lastSeenAt: entry.lastSeenAt
    }))
  }

  /**
   * Revokes a paired device. Returns true if the device existed and was removed.
   */
  revokeDevice(deviceId: string): boolean {
    const deleted = this.devices.delete(deviceId)
    if (deleted) this.saveToDisk()
    return deleted
  }

  /**
   * Verifies an authentication challenge response using constant-time comparison.
   * On success, updates the device's lastSeenAt timestamp.
   */
  verifyAuth(deviceId: string, nonce: string, clientHmac: string): boolean {
    const entry = this.devices.get(deviceId)
    if (!entry) return false

    const secret = this.decryptSecret(entry.sealedSecret)
    if (!secret) return false

    const expectedHmac = crypto.createHmac('sha256', secret).update(nonce).digest('hex')
    const valid = constantTimeEquals(expectedHmac, clientHmac)

    if (valid) {
      entry.lastSeenAt = Date.now()
    }
    return valid
  }
}

/**
 * Constant-time comparison between two strings to prevent timing attacks.
 */
export function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a)
  const bufB = Buffer.from(b)
  if (bufA.length !== bufB.length) return false
  return crypto.timingSafeEqual(bufA, bufB)
}
