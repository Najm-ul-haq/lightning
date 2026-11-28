package com.lightning.phone

import java.security.MessageDigest
import java.security.cert.X509Certificate
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSession
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager

/**
 * Custom TrustManager that pins the server certificate by its SHA-256 fingerprint.
 *
 * Rules:
 *  - Only the leaf certificate (chain[0]) is checked.
 *  - Comparison uses MessageDigest.isEqual for constant-time equality.
 *  - If the fingerprint does not match, the connection is rejected.
 *  - No trust-all bypass exists in this class.
 *  - CertificatePinner (OkHttp) is NOT used; this TrustManager owns the check entirely.
 *
 * @param pinnedFingerprintHex  Hex-encoded SHA-256 of the server leaf certificate's DER bytes.
 *                               Obtained from the QR payload field certFingerprint.
 */
class PinnedTrustManager(private val pinnedFingerprintHex: String) : X509TrustManager {

    private val pinnedBytes: ByteArray = hexToBytes(pinnedFingerprintHex)

    override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) {
        // This manager is used for client-side TLS only.
        throw java.security.cert.CertificateException("Client authentication not supported")
    }

    override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
        if (chain.isNullOrEmpty()) {
            throw java.security.cert.CertificateException("No certificate chain presented")
        }
        val leaf: X509Certificate = chain[0]
        val digest = MessageDigest.getInstance("SHA-256").digest(leaf.encoded)

        // Constant-time comparison — prevents timing-based oracle attacks
        if (!MessageDigest.isEqual(digest, pinnedBytes)) {
            throw java.security.cert.CertificateException(
                "Certificate fingerprint mismatch: " +
                "expected ${pinnedFingerprintHex.lowercase()}, " +
                "got ${bytesToHex(digest)}"
            )
        }
    }

    override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()

    companion object {
        fun hexToBytes(hex: String): ByteArray {
            require(hex.length % 2 == 0) { "Hex string must have even length" }
            return ByteArray(hex.length / 2) { i ->
                hex.substring(i * 2, i * 2 + 2).toInt(16).toByte()
            }
        }

        fun bytesToHex(bytes: ByteArray): String =
            bytes.joinToString("") { "%02x".format(it) }

        /** Creates an SSLContext that trusts only the pinned certificate. */
        fun createSslContext(pinnedFingerprintHex: String): SSLContext {
            val tm = PinnedTrustManager(pinnedFingerprintHex)
            return SSLContext.getInstance("TLS").apply {
                init(null, arrayOf<TrustManager>(tm), null)
            }
        }
    }
}

/**
 * HostnameVerifier that checks if the peer leaf certificate matches the pinned
 * SHA-256 fingerprint.
 *
 * Self-signed desktop certificates on LAN IPs do not contain the dynamically assigned
 * LAN IP in their SAN extensions, so standard hostname verification fails. This verifier
 * verifies the peer certificate leaf digest in constant time.
 * It NEVER performs a blanket "return true".
 */
class PinnedHostnameVerifier(private val pinnedFingerprintHex: String) : HostnameVerifier {
    private val pinnedBytes: ByteArray = PinnedTrustManager.hexToBytes(pinnedFingerprintHex)

    override fun verify(hostname: String?, session: SSLSession?): Boolean {
        if (session == null) return false
        return try {
            val peerCerts = session.peerCertificates
            if (peerCerts.isNullOrEmpty()) return false
            val leaf = peerCerts[0] as? X509Certificate ?: return false
            val digest = MessageDigest.getInstance("SHA-256").digest(leaf.encoded)
            MessageDigest.isEqual(digest, pinnedBytes)
        } catch (_: Exception) {
            false
        }
    }
}

