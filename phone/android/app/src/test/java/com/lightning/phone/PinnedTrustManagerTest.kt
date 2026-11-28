package com.lightning.phone

import org.junit.Assert.*
import org.junit.Test
import java.io.ByteArrayInputStream
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.util.Base64

class PinnedTrustManagerTest {

    companion object {
        private const val CERT1_B64 = "MIIClzCCAX+gAwIBAgIBATANBgkqhkiG9w0BAQsFADAPMQ0wCwYDVQQDDARUZXN0MB4XDTI2MTEyMjEyMTg1NVoXDTI3MTEyMjEyMTg1NVowDzENMAsGA1UEAwwEVGVzdDCCASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBAMzf9mk2PxKMI7xznzswqVSLOsFhc7MQP5dmkwri8PBNOCjdCsMV0lEBQboB+stU7l+va7u+uSt6aIC8PPlB5OroSbKhFyjcBI6mJxvkBPgKIruxI23sBEfcN0ysiopeKf0GrHns0FWPN7qKm78rrD7sNHnZF4GezcEQjAM6IBcRzxvso9ICci4l8gx5Hj8aSAwzycXAK7egJqBzAMet5vgkilMwOxc4ycWPTvkCvz3pB/ng19Ot8PV+fQrIh3wgZw+v7J9EdAVsNZ6/fkqDtFm3MHIeWjVw0CrybeqB1inL3J7CZjrQIZm7Rsag/nJgS/6oKSLBSwhcnh6sb1rqAVkCAwEAATANBgkqhkiG9w0BAQsFAAOCAQEAEXdldnssjQZh9IVc2lqKquFh45Lz0Xgc1xdK4BSgyAcXsFJPH3Y+Im4d9FdL7TKQngDuxa+4kklAJR95yeCLhDYovJWorurUvjMK2KSbP4dupo3fvnyze3JCF8DUdOpEaLikx01zpOr5S2jwWBygUiYY4U8eRg3TGjSw1hagunxpyWAAo1d5r3iUVkZFA1opKmwsE0VAnihk772nHOxBvlInd6LRHsFz2W1VCbNOj0GMViKX9WSbHpJDzQvTVGDdr5v4mnT4+OB1vR0Oxa2QUjZ3rJ2Bv32AH/LrWsR55t1IXHXeNfd/f9HXoDV4zWamug9Pvb2nOhv8gBILb5ILKA=="
        private const val CERT2_B64 = "MIIClzCCAX+gAwIBAgIBAjANBgkqhkiG9w0BAQsFADAPMQ0wCwYDVQQDDARUZXN0MB4XDTI2MTEyMjEyMTg1NVoXDTI3MTEyMjEyMTg1NVowDzENMAsGA1UEAwwEVGVzdDCCASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBAMzf9mk2PxKMI7xznzswqVSLOsFhc7MQP5dmkwri8PBNOCjdCsMV0lEBQboB+stU7l+va7u+uSt6aIC8PPlB5OroSbKhFyjcBI6mJxvkBPgKIruxI23sBEfcN0ysiopeKf0GrHns0FWPN7qKm78rrD7sNHnZF4GezcEQjAM6IBcRzxvso9ICci4l8gx5Hj8aSAwzycXAK7egJqBzAMet5vgkilMwOxc4ycWPTvkCvz3pB/ng19Ot8PV+fQrIh3wgZw+v7J9EdAVsNZ6/fkqDtFm3MHIeWjVw0CrybeqB1inL3J7CZjrQIZm7Rsag/nJgS/6oKSLBSwhcnh6sb1rqAVkCAwEAATANBgkqhkiG9w0BAQsFAAOCAQEAL49Mv7kcVSXlMIbqUj7TVWIhOafffOFSzxNqZpx92+mlxd4/qnhGimoEX9G64KGMM6Jk2BMxDqwhzVNvBZjl/kIDYsXbQK+eANzBEsIoUUsQrHmSzD7XFRSJTsuxxRDiGsBLikJdrZ+K12i+kUtd0+ZW7YUiFp02jbzH9pnSipZK/AaXKcZirddTrx63YtW8PRvhB1Oe/tEfPDIPDUDlgMJMRj5/QJz00FCVaxS4yGTY7wRuXbiU48dMuRNt2HMNaL99Hv4Fs25ZDlsxRLWSuIK+tXPFHHzfgtK35TyiASUiSxoy4e6algD5QoK5oLP2HrPt/cUlELnQrbJDvJ0tLQ=="

        private fun parseCert(b64: String): X509Certificate {
            val bytes = Base64.getDecoder().decode(b64)
            val cf = CertificateFactory.getInstance("X.509")
            return cf.generateCertificate(ByteArrayInputStream(bytes)) as X509Certificate
        }
    }

    @Test
    fun acceptsMatchingFingerprint() {
        val cert = parseCert(CERT1_B64)
        val digest = MessageDigest.getInstance("SHA-256").digest(cert.encoded)
        val hexFingerprint = PinnedTrustManager.bytesToHex(digest)

        val tm = PinnedTrustManager(hexFingerprint)
        // Should succeed without throwing
        tm.checkServerTrusted(arrayOf(cert), "RSA")
    }

    @Test
    fun rejectsMismatchedFingerprint() {
        val cert1 = parseCert(CERT1_B64)
        val cert2 = parseCert(CERT2_B64)
        val digest1 = MessageDigest.getInstance("SHA-256").digest(cert1.encoded)
        val hexFingerprint1 = PinnedTrustManager.bytesToHex(digest1)

        val tm = PinnedTrustManager(hexFingerprint1)
        try {
            tm.checkServerTrusted(arrayOf(cert2), "RSA")
            fail("Expected CertificateException for mismatched fingerprint")
        } catch (e: CertificateException) {
            assertTrue(e.message?.contains("fingerprint mismatch") == true)
        }
    }

    @Test
    fun hostnameVerifierAcceptsMatchingCert() {
        val cert = parseCert(CERT1_B64)
        val digest = MessageDigest.getInstance("SHA-256").digest(cert.encoded)
        val hexFingerprint = PinnedTrustManager.bytesToHex(digest)

        val verifier = PinnedHostnameVerifier(hexFingerprint)
        val mockSession = MockSslSession(arrayOf(cert))
        assertTrue(verifier.verify("192.168.1.50", mockSession))
    }

    @Test
    fun hostnameVerifierRejectsMismatchedCert() {
        val cert1 = parseCert(CERT1_B64)
        val cert2 = parseCert(CERT2_B64)
        val digest1 = MessageDigest.getInstance("SHA-256").digest(cert1.encoded)
        val hexFingerprint1 = PinnedTrustManager.bytesToHex(digest1)

        val verifier = PinnedHostnameVerifier(hexFingerprint1)
        val mockSession = MockSslSession(arrayOf(cert2))
        assertFalse(verifier.verify("192.168.1.50", mockSession))
    }

    @Test
    fun rejectsEmptyCertChain() {
        val tm = PinnedTrustManager("abcdef0123456789")
        try {
            tm.checkServerTrusted(emptyArray(), "RSA")
            fail("Expected CertificateException for empty chain")
        } catch (e: CertificateException) {
            assertTrue(e.message?.contains("No certificate chain presented") == true)
        }
    }

    private class MockSslSession(private val peerCerts: Array<java.security.cert.Certificate>) : javax.net.ssl.SSLSession {
        override fun getPeerCertificates(): Array<java.security.cert.Certificate> = peerCerts
        override fun getId(): ByteArray = ByteArray(0)
        override fun getSessionContext(): javax.net.ssl.SSLSessionContext? = null
        override fun getCreationTime(): Long = 0
        override fun getLastAccessedTime(): Long = 0
        override fun invalidate() {}
        override fun isValid(): Boolean = true
        override fun putValue(name: String?, value: Any?) {}
        override fun getValue(name: String?): Any? = null
        override fun removeValue(name: String?) {}
        override fun getValueNames(): Array<String> = emptyArray()
        override fun getPeerCertificateChain(): Array<javax.security.cert.X509Certificate> = emptyArray()
        override fun getPeerPrincipal(): java.security.Principal? = null
        override fun getLocalPrincipal(): java.security.Principal? = null
        override fun getCipherSuite(): String = "TLS_AES_128_GCM_SHA256"
        override fun getProtocol(): String = "TLSv1.3"
        override fun getPeerHost(): String = "127.0.0.1"
        override fun getPeerPort(): Int = 8443
        override fun getPacketBufferSize(): Int = 16384
        override fun getApplicationBufferSize(): Int = 16384
        override fun getLocalCertificates(): Array<java.security.cert.Certificate> = emptyArray()
    }
}
