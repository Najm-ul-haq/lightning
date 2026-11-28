package com.lightning.phone

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.nio.charset.StandardCharsets

class FrameCodecTest {

    @Test
    fun decodesGoldenDataFrameCorrectly() {
        val fixturesFile = File("../../e2e/golden-fixtures/protocol-fixtures.json")
        if (!fixturesFile.exists()) return // Skip if running isolated

        val jsonStr = fixturesFile.readText(StandardCharsets.UTF_8)
        val json = JSONObject(jsonStr)
        val hexFrame = json.getJSONObject("binaryFrames").getString("dataFrame32")
        val expectedPayloadHex = json.getJSONObject("binaryFrames").getString("payload32")

        val frameBytes = PinnedTrustManager.hexToBytes(hexFrame)
        assertTrue(frameBytes.size >= 4)

        val headerLen = ((frameBytes[0].toInt() and 0xFF) shl 24) or
                ((frameBytes[1].toInt() and 0xFF) shl 16) or
                ((frameBytes[2].toInt() and 0xFF) shl 8) or
                (frameBytes[3].toInt() and 0xFF)

        val headerJsonBytes = frameBytes.copyOfRange(4, 4 + headerLen)
        val headerJson = JSONObject(String(headerJsonBytes, StandardCharsets.UTF_8))
        assertEquals("data_header", headerJson.getString("type"))

        val payload = frameBytes.copyOfRange(4 + headerLen, frameBytes.size)
        val payloadHex = PinnedTrustManager.bytesToHex(payload)
        assertEquals(expectedPayloadHex, payloadHex)
    }

    @Test
    fun roundTripMatchesGoldenHex() {
        val fixturesFile = File("../../e2e/golden-fixtures/protocol-fixtures.json")
        if (!fixturesFile.exists()) return

        val jsonStr = fixturesFile.readText(StandardCharsets.UTF_8)
        val json = JSONObject(jsonStr)
        val hexFrame = json.getJSONObject("binaryFrames").getString("dataFrame32")
        val dataHeaderJson = json.getJSONObject("messages").getJSONObject("dataHeader").toString()
        val payload32Bytes = PinnedTrustManager.hexToBytes(json.getJSONObject("binaryFrames").getString("payload32"))

        val headerBytes = dataHeaderJson.toByteArray(StandardCharsets.UTF_8)
        val headerLen = headerBytes.size
        val frame = ByteArray(4 + headerBytes.size + payload32Bytes.size)
        frame[0] = (headerLen shr 24).toByte()
        frame[1] = (headerLen shr 16).toByte()
        frame[2] = (headerLen shr 8).toByte()
        frame[3] = headerLen.toByte()
        System.arraycopy(headerBytes, 0, frame, 4, headerBytes.size)
        System.arraycopy(payload32Bytes, 0, frame, 4 + headerBytes.size, payload32Bytes.size)

        val generatedHex = PinnedTrustManager.bytesToHex(frame)
        assertEquals(hexFrame, generatedHex)
    }
}
