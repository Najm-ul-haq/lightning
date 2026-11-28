package com.lightning.phone

import android.net.Network
import android.util.Log
import okhttp3.WebSocket
import okio.ByteString.Companion.toByteString
import org.json.JSONObject
import java.io.IOException
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.SynchronousQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Multiplexes outbound TCP streams, UDP datagrams, and DNS lookups strictly over
 * the Android cellular Network while the control WebSocket remains on Wi-Fi.
 */
class CellularTunnelManager(
    private val eventEmitter: (event: String, params: Map<String, Any?>) -> Unit
) {
    companion object {
        private const val TAG = "LightningTunnel"
        private const val MAX_TCP_CONNS = 48
        private const val MAX_UDP_SOCKS = 16
        private const val TCP_CONNECT_TIMEOUT_MS = 10_000
        private const val DNS_CACHE_TTL_MS = 60_000L
        private const val WS_BACKPRESSURE_BYTES = 2 * 1024 * 1024L
    }

    private val tcpConnections = ConcurrentHashMap<String, TcpSession>()
    private val udpSockets = ConcurrentHashMap<String, UdpSession>()
    private val dnsCache = ConcurrentHashMap<String, Pair<InetAddress, Long>>()

    // Bounded pool: enough concurrency for ~30+ BitTorrent peers + readers/writers,
    // without ever exploding to thousands of threads.
    private fun createExecutor(): ThreadPoolExecutor = ThreadPoolExecutor(
        4,
        96,
        30L,
        TimeUnit.SECONDS,
        SynchronousQueue()
    )

    @Volatile
    private var executor: ThreadPoolExecutor = createExecutor()

    private class TcpSession(
        val connId: String,
        val transport: String,
        val ws: WebSocket,
        val socket: Socket
    ) {
        val closed = AtomicBoolean(false)
        val writeQueue = LinkedBlockingQueue<ByteArray>(128)
        @Volatile var writerThread: Thread? = null

        fun close(sendNotice: Boolean, reason: String? = null) {
            if (!closed.compareAndSet(false, true)) return
            writeQueue.clear()
            writerThread?.interrupt()
            try {
                socket.close()
            } catch (_: Exception) {}
            if (sendNotice) {
                try {
                    val msg = JSONObject().apply {
                        put("type", "tcp_close")
                        put("connId", connId)
                        if (reason != null) put("reason", reason.take(500))
                    }
                    ws.send(msg.toString())
                } catch (_: Exception) {}
            }
        }
    }

    private class UdpSession(
        val sockId: String,
        val transport: String,
        val ws: WebSocket,
        val socket: DatagramSocket
    ) {
        val closed = AtomicBoolean(false)
        val sendQueue = LinkedBlockingQueue<Triple<String, Int, ByteArray>>(128)
        @Volatile var senderThread: Thread? = null

        fun close(sendNotice: Boolean) {
            if (!closed.compareAndSet(false, true)) return
            sendQueue.clear()
            senderThread?.interrupt()
            try {
                socket.close()
            } catch (_: Exception) {}
            if (sendNotice) {
                try {
                    val msg = JSONObject().apply {
                        put("type", "udp_close")
                        put("sockId", sockId)
                    }
                    ws.send(msg.toString())
                } catch (_: Exception) {}
            }
        }
    }

    private fun submit(task: () -> Unit): Boolean {
        return try {
            if (executor.isShutdown || executor.isTerminated) {
                synchronized(this) {
                    if (executor.isShutdown || executor.isTerminated) {
                        executor = createExecutor()
                    }
                }
            }
            executor.execute(task)
            true
        } catch (e: RejectedExecutionException) {
            Log.w(TAG, "Tunnel executor saturated: ${e.message}")
            false
        }
    }

    private fun resolveForNetwork(network: Network, host: String): InetAddress {
        val cacheKey = "${network.networkHandle}:$host"
        val now = System.currentTimeMillis()
        val cached = dnsCache[cacheKey]
        if (cached != null && now - cached.second < DNS_CACHE_TTL_MS) {
            return cached.first
        }
        val addrs = network.getAllByName(host)
        val chosen = addrs.firstOrNull { it is Inet4Address } ?: addrs.firstOrNull()
            ?: throw IOException("No address resolved for $host on network $network")
        dnsCache[cacheKey] = Pair(chosen, now)
        return chosen
    }

    private fun sendTcpClose(ws: WebSocket, connId: String, reason: String) {
        try {
            ws.send(JSONObject().apply {
                put("type", "tcp_close")
                put("connId", connId)
                put("reason", reason.take(500))
            }.toString())
        } catch (_: Exception) {}
    }

    private fun sendBinaryFrame(ws: WebSocket, headerJson: String, payload: ByteArray, length: Int) {
        val headerBytes = headerJson.toByteArray(Charsets.UTF_8)
        val frame = ByteArray(4 + headerBytes.size + length)
        val headerLen = headerBytes.size
        frame[0] = (headerLen shr 24).toByte()
        frame[1] = (headerLen shr 16).toByte()
        frame[2] = (headerLen shr 8).toByte()
        frame[3] = headerLen.toByte()
        System.arraycopy(headerBytes, 0, frame, 4, headerBytes.size)
        System.arraycopy(payload, 0, frame, 4 + headerBytes.size, length)
        ws.send(frame.toByteString())
    }

    fun openTcp(
        ws: WebSocket,
        network: Network?,
        connId: String,
        host: String,
        port: Int,
        transport: String = "cellular"
    ) {
        if (network == null) {
            sendTcpClose(ws, connId, "Transport '$transport' unavailable")
            return
        }
        if (tcpConnections.size >= MAX_TCP_CONNS) {
            sendTcpClose(ws, connId, "Too many concurrent tunnel connections")
            return
        }
        val started = submit {
            var socket: Socket? = null
            var session: TcpSession? = null
            try {
                val addr = resolveForNetwork(network, host)
                socket = network.socketFactory.createSocket()
                socket.tcpNoDelay = true
                socket.keepAlive = true
                socket.connect(InetSocketAddress(addr, port), TCP_CONNECT_TIMEOUT_MS)

                session = TcpSession(connId, transport, ws, socket)
                tcpConnections[connId] = session

                // Start writer loop
                submit {
                    session.writerThread = Thread.currentThread()
                    try {
                        val out = socket.getOutputStream()
                        while (!session.closed.get()) {
                            val data = session.writeQueue.take()
                            out.write(data)
                            out.flush()
                        }
                    } catch (_: InterruptedException) {
                        // Normal shutdown
                    } catch (e: Throwable) {
                        session.close(true, e.message ?: "TCP write error")
                        tcpConnections.remove(connId)
                    }
                }

                val opened = JSONObject().apply {
                    put("type", "tcp_opened")
                    put("connId", connId)
                    put("remoteAddress", addr.hostAddress ?: host)
                    put("remotePort", port)
                }
                ws.send(opened.toString())

                val input = socket.getInputStream()
                val buffer = ByteArray(32 * 1024)
                var lastEmitTime = System.currentTimeMillis()
                var bytesSinceEmit = 0L

                while (!session.closed.get()) {
                    while (ws.queueSize() > WS_BACKPRESSURE_BYTES && !session.closed.get()) {
                        Thread.sleep(15)
                    }
                    val read = input.read(buffer)
                    if (read == -1) break
                    if (read > 0) {
                        val headerJson = """{"type":"tcp_data","connId":"$connId","length":$read}"""
                        sendBinaryFrame(ws, headerJson, buffer, read)
                        bytesSinceEmit += read
                        val now = System.currentTimeMillis()
                        val elapsed = now - lastEmitTime
                        if (elapsed >= 500) {
                            val speed = (bytesSinceEmit * 1000) / elapsed
                            eventEmitter("lightning_progress", mapOf(
                                "speed" to speed,
                                "bytes" to bytesSinceEmit
                            ))
                            lastEmitTime = now
                            bytesSinceEmit = 0L
                        }
                    }
                }
                session.close(true, "EOF")
            } catch (e: Throwable) {
                Log.d(TAG, "TCP tunnel $connId ($host:$port) ended: ${e.message}")
                if (session != null) {
                    session.close(true, e.message ?: "TCP error")
                } else {
                    try { socket?.close() } catch (_: Exception) {}
                    sendTcpClose(ws, connId, e.message ?: "TCP connect failed")
                }
            } finally {
                tcpConnections.remove(connId)
            }
        }
        if (!started) {
            sendTcpClose(ws, connId, "Phone tunnel busy")
        }
    }

    fun writeTcp(connId: String, payload: ByteArray) {
        val session = tcpConnections[connId] ?: return
        if (session.closed.get()) return
        if (!session.writeQueue.offer(payload)) {
            Log.w(TAG, "TCP write queue full for $connId, closing")
            session.close(true, "Write buffer overflow")
            tcpConnections.remove(connId)
        }
    }

    fun closeTcp(connId: String) {
        tcpConnections.remove(connId)?.close(false)
    }

    fun openUdp(
        ws: WebSocket,
        network: Network?,
        sockId: String,
        transport: String = "cellular"
    ) {
        if (network == null) {
            try {
                ws.send(JSONObject().apply {
                    put("type", "udp_close")
                    put("sockId", sockId)
                }.toString())
            } catch (_: Exception) {}
            return
        }
        if (udpSockets.size >= MAX_UDP_SOCKS) {
            try {
                ws.send(JSONObject().apply {
                    put("type", "udp_close")
                    put("sockId", sockId)
                }.toString())
            } catch (_: Exception) {}
            return
        }
        submit {
            var ds: DatagramSocket? = null
            var session: UdpSession? = null
            try {
                ds = DatagramSocket()
                network.bindSocket(ds)
                session = UdpSession(sockId, transport, ws, ds)
                udpSockets[sockId] = session

                // Sender loop
                submit {
                    session.senderThread = Thread.currentThread()
                    try {
                        while (!session.closed.get()) {
                            val (host, port, payload) = session.sendQueue.take()
                            try {
                                val addr = resolveForNetwork(network, host)
                                val packet = DatagramPacket(payload, payload.size, addr, port)
                                ds.send(packet)
                            } catch (e: Throwable) {
                                Log.d(TAG, "UDP send to $host:$port failed: ${e.message}")
                            }
                        }
                    } catch (_: InterruptedException) {
                        // Normal shutdown
                    }
                }

                ws.send(JSONObject().apply {
                    put("type", "udp_opened")
                    put("sockId", sockId)
                    put("port", ds.localPort)
                    put("address", ds.localAddress?.hostAddress ?: "0.0.0.0")
                }.toString())

                val buf = ByteArray(65535)
                val packet = DatagramPacket(buf, buf.size)
                while (!session.closed.get()) {
                    ds.receive(packet)
                    val len = packet.length
                    if (len > 0) {
                        val senderHost = packet.address?.hostAddress ?: continue
                        val senderPort = packet.port
                        val headerJson =
                            """{"type":"udp_data","sockId":"$sockId","host":"$senderHost","port":$senderPort,"length":$len}"""
                        sendBinaryFrame(ws, headerJson, packet.data, len)
                    }
                }
                session.close(true)
            } catch (e: Throwable) {
                Log.d(TAG, "UDP tunnel $sockId closed: ${e.message}")
                if (session != null) {
                    session.close(true)
                } else {
                    try { ds?.close() } catch (_: Exception) {}
                    try {
                        ws.send(JSONObject().apply {
                            put("type", "udp_close")
                            put("sockId", sockId)
                        }.toString())
                    } catch (_: Exception) {}
                }
            } finally {
                udpSockets.remove(sockId)
            }
        }
    }

    fun sendUdp(sockId: String, host: String, port: Int, payload: ByteArray) {
        val session = udpSockets[sockId] ?: return
        if (session.closed.get()) return
        session.sendQueue.offer(Triple(host, port, payload))
    }

    fun closeUdp(sockId: String) {
        udpSockets.remove(sockId)?.close(false)
    }

    fun lookupDns(
        ws: WebSocket,
        network: Network?,
        reqId: String,
        host: String,
        transport: String = "cellular"
    ) {
        if (network == null) {
            try {
                ws.send(JSONObject().apply {
                    put("type", "dns_result")
                    put("reqId", reqId)
                    put("error", "Transport '$transport' unavailable")
                }.toString())
            } catch (_: Exception) {}
            return
        }
        submit {
            try {
                val addr = resolveForNetwork(network, host)
                ws.send(JSONObject().apply {
                    put("type", "dns_result")
                    put("reqId", reqId)
                    put("address", addr.hostAddress)
                }.toString())
            } catch (e: Throwable) {
                try {
                    ws.send(JSONObject().apply {
                        put("type", "dns_result")
                        put("reqId", reqId)
                        put("error", e.message ?: "DNS lookup failed")
                    }.toString())
                } catch (_: Exception) {}
            }
        }
    }

    fun closeTransport(transport: String, reason: String) {
        for (k in tcpConnections.keys.toList()) {
            val s = tcpConnections[k]
            if (s != null && s.transport == transport) {
                tcpConnections.remove(k)?.close(true, reason)
            }
        }
        for (k in udpSockets.keys.toList()) {
            val s = udpSockets[k]
            if (s != null && s.transport == transport) {
                udpSockets.remove(k)?.close(true)
            }
        }
    }

    fun closeAll(reason: String) {
        val tcpKeys = tcpConnections.keys.toList()
        for (k in tcpKeys) {
            tcpConnections.remove(k)?.close(false, reason)
        }
        val udpKeys = udpSockets.keys.toList()
        for (k in udpKeys) {
            udpSockets.remove(k)?.close(false)
        }
    }

    fun shutdown() {
        closeAll("Engine stopped")
        executor.shutdownNow()
    }
}
