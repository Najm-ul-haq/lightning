package com.lightning.phone

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.nio.charset.StandardCharsets
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

class MessageParserAndHmacTest {

    private fun hmacSha256(key: String, data: String): String {
        val mac = Mac.getInstance("HmacSHA256")
        val secretKey = SecretKeySpec(key.toByteArray(StandardCharsets.UTF_8), "HmacSHA256")
        mac.init(secretKey)
        return PinnedTrustManager.bytesToHex(mac.doFinal(data.toByteArray(StandardCharsets.UTF_8)))
    }

    @Test
    fun matchesHmacVectors() {
        val fixturesFile = File("../../e2e/golden-fixtures/protocol-fixtures.json")
        if (!fixturesFile.exists()) return

        val json = JSONObject(fixturesFile.readText(StandardCharsets.UTF_8))
        val hmacVectors = json.getJSONArray("hmacVectors")

        for (i in 0 until hmacVectors.length()) {
            val vec = hmacVectors.getJSONObject(i)
            val secret = vec.getString("secret")
            val nonce = vec.getString("nonce")
            val expectedHmac = vec.getString("hmac")

            val computed = hmacSha256(secret, nonce)
            assertEquals("HMAC mismatch for vector $i", expectedHmac, computed)
        }
    }

    @Test
    fun parsesJobMessage() {
        val json = JSONObject("""{
            "type": "job",
            "jobId": "test-job-123",
            "url": "https://example.com/file.bin",
            "rangeStart": 1048576,
            "rangeEnd": 2097151
        }""")

        assertEquals("job", json.getString("type"))
        assertEquals("test-job-123", json.getString("jobId"))
        assertEquals("https://example.com/file.bin", json.getString("url"))
        assertEquals(1048576L, json.getLong("rangeStart"))
        assertEquals(2097151L, json.getLong("rangeEnd"))
    }

    @Test
    fun parsesProgressWithCellularBytesFetched() {
        val json = JSONObject("""{
            "type": "progress",
            "jobId": "job-1",
            "bytesDownloaded": 65536,
            "speedBytesPerSec": 2000000,
            "cellularBytesFetched": 65536
        }""")

        assertEquals(65536L, json.getLong("cellularBytesFetched"))
        assertEquals(2000000.0, json.getDouble("speedBytesPerSec"), 0.001)
    }
}
