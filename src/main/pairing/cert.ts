import crypto from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { safeStorage } from 'electron'

export interface GeneratedCertificate {
  certPem: string
  keyPem: string
  fingerprint256: string
}

function encodeLength(len: number): Buffer {
  if (len < 128) return Buffer.from([len])
  const bytes: number[] = []
  let temp = len
  while (temp > 0) {
    bytes.unshift(temp & 0xff)
    temp >>= 8
  }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

function asn1(tag: number, data: Buffer | Uint8Array | number[]): Buffer {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
  return Buffer.concat([Buffer.from([tag]), encodeLength(buf.length), buf])
}

function seq(...items: Buffer[]): Buffer {
  return asn1(0x30, Buffer.concat(items))
}

function integer(val: number | Buffer): Buffer {
  if (typeof val === 'number') {
    if (val === 0) return asn1(0x02, Buffer.from([0]))
    const bytes: number[] = []
    let temp = val
    while (temp > 0) {
      bytes.unshift(temp & 0xff)
      temp >>= 8
    }
    if (bytes[0] & 0x80) bytes.unshift(0)
    return asn1(0x02, Buffer.from(bytes))
  }
  const buf = Buffer.from(val)
  if (buf[0] & 0x80) return asn1(0x02, Buffer.concat([Buffer.from([0]), buf]))
  return asn1(0x02, buf)
}

function oid(str: string): Buffer {
  const parts = str.split('.').map(Number)
  const bytes = [parts[0] * 40 + parts[1]]
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i]
    const sub = [v & 0x7f]
    v >>= 7
    while (v > 0) {
      sub.unshift(0x80 | (v & 0x7f))
      v >>= 7
    }
    bytes.push(...sub)
  }
  return asn1(0x06, Buffer.from(bytes))
}

/**
 * Generates an in-memory, self-signed X.509 certificate and ECDSA P-256 private key
 * for TLS/WSS communication over the LAN without external dependencies.
 */
export function generateSelfSignedCertificate(commonName = 'Lightning LAN'): GeneratedCertificate {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1'
  })

  const spkiDer = publicKey.export({ type: 'spki', format: 'der' })
  const serial = Buffer.concat([Buffer.from([0x01]), crypto.randomBytes(7)])

  // Signature algorithm: ecdsa-with-SHA256 (1.2.840.10045.4.3.2)
  const sigAlg = seq(oid('1.2.840.10045.4.3.2'))

  // Subject / Issuer: CN=<commonName>
  const name = seq(asn1(0x31, seq(oid('2.5.4.3'), asn1(0x0c, Buffer.from(commonName)))))

  // Validity: 10 years
  const notBefore = asn1(0x17, Buffer.from('240101000000Z'))
  const notAfter = asn1(0x17, Buffer.from('340101000000Z'))
  const validity = seq(notBefore, notAfter)

  // TBSCertificate (v3)
  const tbs = seq(
    asn1(0xa0, integer(2)), // version 3 (value 2)
    integer(serial),
    sigAlg,
    name,
    validity,
    name,
    spkiDer
  )

  const sign = crypto.createSign('SHA256')
  sign.update(tbs)
  const signature = sign.sign(privateKey)
  const sigBits = asn1(0x03, Buffer.concat([Buffer.from([0x00]), signature]))

  const certDer = seq(tbs, sigAlg, sigBits)
  const certBase64 =
    certDer
      .toString('base64')
      .match(/.{1,64}/g)
      ?.join('\n') ?? ''
  const certPem = `-----BEGIN CERTIFICATE-----\n${certBase64}\n-----END CERTIFICATE-----\n`
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

  const x509 = new crypto.X509Certificate(certPem)
  const fingerprint256 = x509.fingerprint256.replace(/:/g, '').toLowerCase()

  return { certPem, keyPem, fingerprint256 }
}

/**
 * Ephemeral random key for test fallback when safeStorage is unavailable in headless tests.
 */
let certTestKey: Buffer | null = null
function getCertTestKey(): Buffer {
  if (!certTestKey) {
    certTestKey = crypto.randomBytes(32)
  }
  return certTestKey
}

function sealSecret(plaintext: string): string {
  try {
    if (
      safeStorage &&
      typeof safeStorage.isEncryptionAvailable === 'function' &&
      safeStorage.isEncryptionAvailable()
    ) {
      return 'safe:' + safeStorage.encryptString(plaintext).toString('base64')
    }
  } catch {
    // safeStorage unavailable
  }

  if (process.env.NODE_ENV === 'production') {
    throw new Error('safeStorage is unavailable. Cannot persist TLS certificate in production.')
  }

  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', getCertTestKey(), iv)
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return 'aes:' + Buffer.concat([iv, tag, encrypted]).toString('base64')
}

function unsealSecret(sealed: string): string | null {
  try {
    if (sealed.startsWith('safe:')) {
      const raw = Buffer.from(sealed.slice(5), 'base64')
      return safeStorage.decryptString(raw)
    }
    if (sealed.startsWith('aes:')) {
      if (process.env.NODE_ENV === 'production') {
        throw new Error('Test cipher fallback forbidden in production.')
      }
      const raw = Buffer.from(sealed.slice(4), 'base64')
      const iv = raw.subarray(0, 12)
      const tag = raw.subarray(12, 28)
      const encrypted = raw.subarray(28)
      const decipher = crypto.createDecipheriv('aes-256-gcm', getCertTestKey(), iv)
      decipher.setAuthTag(tag)
      return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8')
    }
  } catch {
    return null
  }
  return null
}

/**
 * Loads a persisted certificate and private key from disk, or generates and securely saves a new one.
 * Ensures the SHA-256 certificate fingerprint remains stable across restarts.
 */
export function getOrCreateCertificate(
  storagePath?: string,
  commonName = 'Lightning LAN'
): GeneratedCertificate {
  if (storagePath && existsSync(storagePath)) {
    try {
      const raw = readFileSync(storagePath, 'utf8')
      const parsed = JSON.parse(raw) as { sealedCert?: string; sealedKey?: string }
      if (parsed.sealedCert && parsed.sealedKey) {
        const certPem = unsealSecret(parsed.sealedCert)
        const keyPem = unsealSecret(parsed.sealedKey)
        if (certPem && keyPem) {
          const x509 = new crypto.X509Certificate(certPem)
          const now = Date.now()
          const validTo = Date.parse(x509.validTo)
          if (validTo > now && x509.verify(x509.publicKey)) {
            const fingerprint256 = x509.fingerprint256.replace(/:/g, '').toLowerCase()
            return { certPem, keyPem, fingerprint256 }
          }
        }
      }
    } catch {
      // If corrupted, regenerate below
    }
  }

  const generated = generateSelfSignedCertificate(commonName)

  if (storagePath) {
    try {
      const payload = {
        sealedCert: sealSecret(generated.certPem),
        sealedKey: sealSecret(generated.keyPem)
      }
      writeFileSync(storagePath, JSON.stringify(payload, null, 2), 'utf8')
    } catch (e) {
      if (process.env.NODE_ENV === 'production') {
        throw e
      }
    }
  }

  return generated
}
