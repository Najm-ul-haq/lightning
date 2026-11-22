package com.plexo.phone

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Build
import android.telephony.TelephonyManager
import android.util.Log
import okhttp3.*
import okhttp3.internal.closeQuietly
import org.json.JSONObject
import java.io.IOException
import java.net.InetAddress
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/**
 * NetworkEngine — owns both the Wi-Fi WSS control plane and the cellular HTTP data plane.
 *
 * Design rules (from Stage 4 spec):
 *  - Control socket (WSS to desktop) is bound to Wi-Fi via network.socketFactory.
 *  - HTTP jobs are executed over cellular ONLY via a separate network.socketFactory +
 *    custom DNS that resolves only on the cellular network.
 *  - block bytes NEVER enter this class's listener callbacks — they go from OkHttp
 *    response body directly to the native output stream, never through JS.
 *  - bindProcessToNetwork() is NEVER called (spec prohibition).
 *  - CertificatePinner is NEVER used; PinnedTrustManager does the check.
 *  - Reconnect with exponential backoff: 1s, 2s, 4s, … max 30s.
 *
 * Threading: control socket messages and cellular callbacks run on OkHttp/executor threads.
 * State updates are posted to the React Native EventEmitter from wherever they occur.
 */
class NetworkEngine(
    private val context: Context,
    private val eventEmitter: (event: String, params: Map<String, Any?>) -> Unit
) {
    companion object {
        private const val TAG = "PlexoConn"
        private val IP_ECHO_URLS = listOf(
            "https://api.ipify.org",
            "https://icanhazip.com",
            "https://ifconfig.me/ip",
            "https://checkip.amazonaws.com"
        )
        private const val BACKOFF_MIN_MS = 1_000L
        private const val BACKOFF_MAX_MS = 30_000L
    }

    // ── State ────────────────────────────────────────────────────────────────

    private val running = AtomicBoolean(false)
    private val wifiNetwork = AtomicReference<Network?>(null)
    private val cellularNetwork = AtomicReference<Network?>(null)

    private var desktopHost: String? = null
    private var desktopPort: Int = 0
    private var pinnedFingerprint: String? = null
    private var deviceSecret: String? = null
    private var pairingToken: String? = null
    private var deviceId: String? = null
    private var deviceName: String? = null

    private var allowRoaming: Boolean = false
    private var isRoamingActive: Boolean = false

    private val executor = Executors.newCachedThreadPool()
    private var controlSocket: WebSocket? = null
    private var backoffMs = BACKOFF_MIN_MS

    // ── Connectivity manager ─────────────────────────────────────────────────

    private val cm: ConnectivityManager by lazy {
        context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
    }

    private val wifiCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            Log.i(TAG, "wifiCallback.onAvailable: network=$network")
            wifiNetwork.set(network)
            eventEmitter("plexo_wifi_status", mapOf("acquired" to true))
            if (running.get()) connectControlSocket()
        }
        override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
            Log.d(TAG, "wifiCallback.onCapabilitiesChanged: network=$network, caps=$caps")
            reportCapabilities()
        }
        override fun onLost(network: Network) {
            Log.w(TAG, "wifiCallback.onLost: network=$network")
            if (wifiNetwork.get() == network) {
                wifiNetwork.set(null)
                eventEmitter("plexo_wifi_status", mapOf("acquired" to false))
                eventEmitter("plexo_status", mapOf("status" to "disconnected", "error" to "Wi-Fi disconnected"))
            }
        }
    }

    private val cellularCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            Log.i(TAG, "cellularCallback.onAvailable: network=$network")
            cellularNetwork.set(network)
            eventEmitter("plexo_cellular_status", mapOf("acquired" to true, "reason" to ""))
            reportCapabilities()
        }
        override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
            val isMetered = !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
            val isValidated = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
            val isRoaming = !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_ROAMING)
            val hasInternet = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            val capsSummary = buildString {
                if (hasInternet) append("INTERNET, ")
                if (isValidated) append("VALIDATED, ")
                if (isMetered) append("METERED, ")
                if (isRoaming) append("ROAMING, ")
            }.trimEnd(',', ' ')

            Log.i(TAG, "cellularCallback.onCapabilitiesChanged: network=$network, caps=[$capsSummary], raw=$caps")
            cellularNetwork.set(network)
            isRoamingActive = isRoaming
            if (isRoaming && !allowRoaming) {
                Log.w(TAG, "Cellular is roaming and allowRoaming setting is disabled.")
            }
            eventEmitter("plexo_cellular_status", mapOf("acquired" to true, "reason" to ""))
            reportCapabilities()
        }
        override fun onLost(network: Network) {
            Log.w(TAG, "cellularCallback.onLost: network=$network")
            if (cellularNetwork.get() == network) {
                cellularNetwork.set(null)
                eventEmitter("plexo_cellular_status", mapOf("acquired" to false, "reason" to "Cellular network lost"))
                reportCapabilities()
            }
        }
        override fun onUnavailable() {
            Log.w(TAG, "cellularCallback.onUnavailable: cellular network could not be satisfied within 8s timeout")
            handleCellularUnavailable()
        }
    }

    private fun diagnoseCellularIssue(): String {
        val tm = context.getSystemService(Context.TELEPHONY_SERVICE) as? TelephonyManager
        val simState = tm?.simState ?: TelephonyManager.SIM_STATE_UNKNOWN
        val hasSim = simState != TelephonyManager.SIM_STATE_ABSENT &&
                     simState != TelephonyManager.SIM_STATE_UNKNOWN

        if (!hasSim) {
            return "No SIM card detected in device."
        }

        val isDataRestricted = cm.restrictBackgroundStatus == ConnectivityManager.RESTRICT_BACKGROUND_STATUS_ENABLED
        if (isDataRestricted) {
            return "Blocked by app data restriction (Data Saver is active)."
        }

        var isDataEnabled: Boolean? = null
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                isDataEnabled = tm?.isDataEnabled
            }
        } catch (e: Exception) {
            Log.w(TAG, "Could not query isDataEnabled: ${e.message}")
        }

        if (isDataEnabled == false) {
            return "Mobile data is toggled OFF in phone settings."
        }

        return "Cellular request timed out (8s) - network not responding."
    }

    private fun handleCellularUnavailable() {
        val reason = diagnoseCellularIssue()
        Log.w(TAG, "Cellular unavailable diagnosis: $reason")
        eventEmitter("plexo_cellular_status", mapOf(
            "acquired" to false,
            "reason" to reason
        ))
        reportCapabilities()
    }

    // ── Public API ────────────────────────────────────────────────────────────

    fun start(
        host: String,
        port: Int,
        fingerprint: String,
        secret: String?,
        token: String?,
        id: String,
        name: String
    ) {
        desktopHost = host
        desktopPort = port
        pinnedFingerprint = fingerprint
        deviceSecret = secret
        pairingToken = token
        deviceId = id
        deviceName = name
        running.set(true)
        backoffMs = BACKOFF_MIN_MS

        val foundWifi = findWifiNetwork()
        if (foundWifi != null) {
            Log.i(TAG, "Wi-Fi network already present at start: $foundWifi")
            wifiNetwork.set(foundWifi)
            eventEmitter("plexo_wifi_status", mapOf("acquired" to true))
        } else {
            eventEmitter("plexo_wifi_status", mapOf("acquired" to false))
        }

        val foundCell = findCellularNetwork()
        if (foundCell != null) {
            Log.i(TAG, "Cellular network already present at start: $foundCell")
            cellularNetwork.set(foundCell)
            eventEmitter("plexo_cellular_status", mapOf("acquired" to true, "reason" to ""))
        } else {
            eventEmitter("plexo_cellular_status", mapOf("acquired" to false, "reason" to "Acquiring cellular network..."))
        }

        // Request Wi-Fi network for control socket
        try {
            val wifiReq = NetworkRequest.Builder()
                .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
                .build()
            Log.i(TAG, "Wi-Fi NetworkRequest built: transport=[TRANSPORT_WIFI], spec=$wifiReq")
            cm.requestNetwork(wifiReq, wifiCallback)
        } catch (e: Exception) {
            Log.w(TAG, "Failed to request Wi-Fi: ${e.message}")
        }

        // Request cellular network with only TRANSPORT_CELLULAR and NET_CAPABILITY_INTERNET
        try {
            val cellReq = NetworkRequest.Builder()
                .addTransportType(NetworkCapabilities.TRANSPORT_CELLULAR)
                .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .build()
            Log.i(TAG, "Cellular NetworkRequest built: transport=[TRANSPORT_CELLULAR], capabilities=[NET_CAPABILITY_INTERNET], spec=$cellReq, timeout=8000ms")

            // 1. Standing callback to continuously receive cellular availability without auto-cancellation
            try {
                cm.registerNetworkCallback(cellReq, cellularCallback)
            } catch (e: Exception) {
                Log.w(TAG, "registerNetworkCallback for cellular failed: ${e.message}")
            }

            // 2. Request cellular with 8-second timeout for the onUnavailable diagnosis
            cm.requestNetwork(cellReq, object : ConnectivityManager.NetworkCallback() {
                override fun onUnavailable() {
                    Log.w(TAG, "requestNetwork: cellular timed out after 8s")
                    if (cellularNetwork.get() == null) {
                        handleCellularUnavailable()
                    }
                }
                override fun onAvailable(network: Network) {
                    Log.i(TAG, "requestNetwork onAvailable: $network")
                    cellularNetwork.set(network)
                    eventEmitter("plexo_cellular_status", mapOf("acquired" to true, "reason" to ""))
                    reportCapabilities()
                }
            }, 8000)
        } catch (e: Exception) {
            Log.w(TAG, "Failed to request cellular: ${e.message}")
            handleCellularUnavailable()
        }

        executor.execute {
            connectControlSocket()
        }
    }

    private fun findWifiNetwork(): Network? {
        try {
            val active = cm.activeNetwork
            if (active != null) {
                val caps = cm.getNetworkCapabilities(active)
                if (caps != null && caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) {
                    return active
                }
            }
            for (n in cm.allNetworks) {
                val caps = cm.getNetworkCapabilities(n)
                if (caps != null && caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) {
                    return n
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "Error finding Wi-Fi network: ${e.message}")
        }
        return null
    }

    private fun findCellularNetwork(): Network? {
        try {
            val active = cm.activeNetwork
            if (active != null) {
                val caps = cm.getNetworkCapabilities(active)
                if (caps != null && caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) {
                    return active
                }
            }
            for (n in cm.allNetworks) {
                val caps = cm.getNetworkCapabilities(n)
                if (caps != null && caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) {
                    return n
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "Error finding cellular network: ${e.message}")
        }
        return null
    }

    fun stop() {
        running.set(false)
        controlSocket?.close(1000, "App stopped")
        try { cm.unregisterNetworkCallback(wifiCallback) } catch (_: Exception) {}
        try { cm.unregisterNetworkCallback(cellularCallback) } catch (_: Exception) {}
        executor.shutdownNow()
    }

    fun setAllowRoaming(allow: Boolean) {
        allowRoaming = allow
        Log.i(TAG, "setAllowRoaming: $allow")
        eventEmitter("plexo_roaming", mapOf("allowRoaming" to allow))
    }

    // ── Control socket ────────────────────────────────────────────────────────

    private fun connectControlSocket() {
        if (!running.get()) return
        val fp = pinnedFingerprint ?: return
        val host = desktopHost ?: return

        eventEmitter("plexo_status", mapOf(
            "status" to (if (!pairingToken.isNullOrBlank()) "pairing" else "connecting"),
            "host" to host,
            "port" to desktopPort
        ))

        val wifi = wifiNetwork.get() ?: findWifiNetwork()
        if (wifi != null) {
            wifiNetwork.set(wifi)
            eventEmitter("plexo_wifi_status", mapOf("acquired" to true))
        }

        val sslCtx = PinnedTrustManager.createSslContext(fp)
        val clientBuilder = OkHttpClient.Builder()
            .sslSocketFactory(sslCtx.socketFactory, PinnedTrustManager(fp))
            .hostnameVerifier(PinnedHostnameVerifier(fp))
            .pingInterval(15, TimeUnit.SECONDS) // Ping every 15s to keep socket alive and prevent desktop disconnect
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(60, TimeUnit.SECONDS)

        if (wifi != null) {
            clientBuilder.socketFactory(wifi.socketFactory)
            clientBuilder.dns(object : okhttp3.Dns {
                override fun lookup(hostname: String): List<InetAddress> = wifi.getAllByName(hostname).toList()
            })
        }
        val client = clientBuilder.build()

        val request = Request.Builder()
            .url("wss://$host:$desktopPort/phone")
            .build()

        Log.i(TAG, "Opening control WebSocket to wss://$host:$desktopPort/phone...")

        controlSocket = client.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                Log.i(TAG, "Control WebSocket onOpen: wss://$host:$desktopPort/phone (HTTP ${response.code})")
                backoffMs = BACKOFF_MIN_MS
                // Send hello message - includes token if initial pairing, or omits token if reconnecting
                val hello = JSONObject().apply {
                    put("type", "hello")
                    put("version", 1)
                    put("deviceId", deviceId)
                    put("deviceName", deviceName)
                    val token = pairingToken
                    if (!token.isNullOrBlank()) {
                        put("token", token)
                    }
                }
                webSocket.send(hello.toString())
                eventEmitter("plexo_status", mapOf(
                    "status" to (if (!pairingToken.isNullOrBlank()) "pairing" else "connecting"),
                    "host" to host,
                    "port" to desktopPort
                ))
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                handleControlMessage(webSocket, text)
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                val err = t.message ?: "Connection failed"
                Log.e(TAG, "Control WebSocket onFailure: $err (response code=${response?.code})", t)
                eventEmitter("plexo_status", mapOf(
                    "status" to "error",
                    "error" to err,
                    "host" to host,
                    "port" to desktopPort
                ))
                scheduleReconnect()
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                Log.w(TAG, "Control WebSocket onClosed: code=$code, reason='$reason'")
                eventEmitter("plexo_status", mapOf(
                    "status" to "disconnected",
                    "error" to "Closed (code $code): $reason",
                    "host" to host,
                    "port" to desktopPort
                ))
                if (running.get()) scheduleReconnect()
            }
        })
    }

    private fun scheduleReconnect() {
        if (!running.get()) return
        val delay = backoffMs
        Log.i(TAG, "scheduleReconnect: will reconnect in ${delay}ms with backoff")
        backoffMs = minOf(backoffMs * 2, BACKOFF_MAX_MS)
        executor.execute {
            try {
                Thread.sleep(delay)
            } catch (_: InterruptedException) {
                return@execute
            }
            if (running.get()) {
                Log.i(TAG, "scheduleReconnect: reconnecting control socket now...")
                connectControlSocket()
            }
        }
    }

    private fun handleControlMessage(ws: WebSocket, text: String) {
        try {
            val msg = JSONObject(text)
            val type = msg.getString("type")
            Log.i(TAG, "Control message received: type=$type")

            when (type) {
                "auth_challenge" -> {
                    val nonce = msg.getString("nonce")
                    val hmac = hmacSha256(deviceSecret ?: "", nonce)
                    Log.i(TAG, "Responding to auth_challenge with HMAC")
                    val resp = JSONObject().apply {
                        put("type", "auth_response")
                        put("deviceId", deviceId)
                        put("hmac", hmac)
                    }
                    ws.send(resp.toString())
                }
                "auth_success" -> {
                    Log.i(TAG, "Authentication succeeded on control socket")
                    // First pairing: store the issued deviceSecret
                    if (msg.has("deviceSecret")) {
                        val newSecret = msg.getString("deviceSecret")
                        deviceSecret = newSecret
                        pairingToken = null
                        eventEmitter("plexo_auth_success", mapOf("deviceSecret" to newSecret))
                    }
                    eventEmitter("plexo_status", mapOf("status" to "connected"))
                    // Send capabilities
                    reportCapabilities()
                }
                "error" -> {
                    val code = msg.optString("code")
                    val message = msg.optString("message")
                    val fatal = msg.optBoolean("fatal", false)
                    Log.e(TAG, "Server error: $code - $message (fatal=$fatal)")
                    eventEmitter("plexo_status", mapOf(
                        "status" to "error",
                        "error" to "$code: $message"
                    ))
                    if (fatal && (code == "UNKNOWN_DEVICE" || code == "PAIRING_FAILED")) {
                        pairingToken = null
                    }
                }
                "job" -> {
                    val jobId = msg.getString("jobId")
                    val url = msg.getString("url")
                    val rangeStart = msg.getLong("rangeStart")
                    val rangeEnd = if (msg.isNull("rangeEnd")) null else msg.getLong("rangeEnd")
                    executor.execute {
                        executeCellularJob(ws, jobId, url, rangeStart, rangeEnd)
                    }
                }
                "cancel" -> {
                    val jobId = msg.getString("jobId")
                    activeJobs[jobId]?.set(true)
                }
                "ping" -> {
                    val ts = msg.getLong("timestamp")
                    ws.send(JSONObject().apply {
                        put("type", "pong")
                        put("timestamp", ts)
                    }.toString())
                }
            }
        } catch (e: Exception) {
            Log.e(TAG, "Error handling message: ${e.message}")
        }
    }

    // ── Cellular data jobs ────────────────────────────────────────────────────

    private val activeJobs = java.util.concurrent.ConcurrentHashMap<String, AtomicBoolean>()

    private fun executeCellularJob(
        ws: WebSocket,
        jobId: String,
        url: String,
        rangeStart: Long,
        rangeEnd: Long?
    ) {
        val cellular = cellularNetwork.get() ?: findCellularNetwork()
        if (cellular == null) {
            val reason = diagnoseCellularIssue()
            Log.w(TAG, "executeCellularJob: No cellular network available. Reason: $reason")
            sendError(ws, jobId, "NO_CELLULAR", reason)
            return
        }

        if (isRoamingActive && !allowRoaming) {
            Log.w(TAG, "executeCellularJob: Job $jobId rejected because cellular is roaming and allowRoaming is false.")
            sendError(ws, jobId, "ROAMING_DISALLOWED", "Cellular roaming is disabled in settings")
            return
        }

        val cancelled = AtomicBoolean(false)
        activeJobs[jobId] = cancelled

        try {
            val client = OkHttpClient.Builder()
                .socketFactory(cellular.socketFactory)
                .dns(object : okhttp3.Dns {
                    override fun lookup(hostname: String): List<InetAddress> = cellular.getAllByName(hostname).toList()
                })
                // No TLS pinning on the content server (not the desktop server)
                .connectTimeout(10, TimeUnit.SECONDS)
                .readTimeout(30, TimeUnit.SECONDS)
                .build()

            val rangeHeader = if (rangeEnd != null) "bytes=$rangeStart-$rangeEnd"
            else "bytes=$rangeStart-"

            val request = Request.Builder()
                .url(url)
                .header("Range", rangeHeader)
                // Do NOT forward cookies or Authorization headers (spec rule)
                .build()

            client.newCall(request).execute().use { response ->
                if (!response.isSuccessful && response.code != 206) {
                    sendError(ws, jobId, "HTTP_ERROR", "Server returned ${response.code}")
                    return
                }
                val body = response.body ?: run {
                    sendError(ws, jobId, "NO_BODY", "Empty response body")
                    return
                }

                val buffer = ByteArray(64 * 1024)
                var offset = rangeStart
                var cellularBytesFetched = 0L
                val source = body.byteStream()

                while (!cancelled.get()) {
                    val read = source.read(buffer)
                    if (read == -1) break

                    val chunk = buffer.copyOf(read)
                    cellularBytesFetched += read

                    // Send binary frame: [4-byte big-endian header length][header JSON][payload]
                    val headerJson = """{"type":"data_header","jobId":"$jobId","offset":$offset,"length":$read}"""
                    val headerBytes = headerJson.toByteArray(Charsets.UTF_8)
                    val frame = ByteArray(4 + headerBytes.size + chunk.size)
                    val headerLen = headerBytes.size
                    frame[0] = (headerLen shr 24).toByte()
                    frame[1] = (headerLen shr 16).toByte()
                    frame[2] = (headerLen shr 8).toByte()
                    frame[3] = headerLen.toByte()
                    System.arraycopy(headerBytes, 0, frame, 4, headerBytes.size)
                    System.arraycopy(chunk, 0, frame, 4 + headerBytes.size, chunk.size)

                    ws.send(okio.ByteString.of(*frame))
                    offset += read

                    // Send progress
                    val progress = JSONObject().apply {
                        put("type", "progress")
                        put("jobId", jobId)
                        put("bytesDownloaded", offset - rangeStart)
                        put("speedBytesPerSec", 0) // TODO: measure speed
                        put("cellularBytesFetched", cellularBytesFetched)
                    }
                    ws.send(progress.toString())
                }
            }
        } catch (e: IOException) {
            if (!cancelled.get()) {
                sendError(ws, jobId, "IO_ERROR", e.message ?: "IO error")
            }
        } finally {
            activeJobs.remove(jobId)
        }
    }

    // ── Utilities ─────────────────────────────────────────────────────────────

    private fun sendError(ws: WebSocket, jobId: String?, code: String, message: String) {
        val err = JSONObject().apply {
            put("type", "error")
            put("code", code)
            put("message", message)
            if (jobId != null) put("jobId", jobId)
        }
        ws.send(err.toString())
    }

    private fun reportCapabilities() {
        var cellular = cellularNetwork.get()
        if (cellular == null) {
            cellular = findCellularNetwork()
            if (cellular != null) {
                cellularNetwork.set(cellular)
                eventEmitter("plexo_cellular_status", mapOf("acquired" to true, "reason" to ""))
            }
        }
        val cellularAvailable = cellular != null

        executor.execute {
            val ipCellular = if (cellular != null) fetchPublicIp(cellular) else null
            val ipWifi = wifiNetwork.get()?.let { fetchPublicIp(it) }

            Log.i(TAG, "reportCapabilities: cellularAvailable=$cellularAvailable, ipCellular=$ipCellular, ipWifi=$ipWifi")
            val caps = JSONObject().apply {
                put("type", "capabilities")
                put("cellularAvailable", cellularAvailable)
                put("publicIpCellular", ipCellular)
                put("publicIpWifi", ipWifi)
            }
            controlSocket?.send(caps.toString())
            eventEmitter("plexo_capabilities", mapOf(
                "cellularAvailable" to cellularAvailable,
                "publicIpCellular" to ipCellular,
                "publicIpWifi" to ipWifi
            ))
        }
    }

    private fun fetchPublicIp(network: Network): String? {
        for (url in IP_ECHO_URLS) {
            try {
                val client = OkHttpClient.Builder()
                    .socketFactory(network.socketFactory)
                    .dns(object : Dns {
                        override fun lookup(hostname: String): List<InetAddress> = network.getAllByName(hostname).toList()
                    })
                    .connectTimeout(4, TimeUnit.SECONDS)
                    .readTimeout(4, TimeUnit.SECONDS)
                    .build()
                val req = Request.Builder().url(url).build()
                client.newCall(req).execute().use { resp ->
                    if (resp.isSuccessful) {
                        val body = resp.body?.string()?.trim()
                        if (!body.isNullOrBlank() && (body.contains(".") || body.contains(":"))) {
                            Log.i(TAG, "fetchPublicIp succeeded via $url: $body")
                            return body
                        }
                    }
                }
            } catch (e: Exception) {
                Log.w(TAG, "fetchPublicIp failed for $url: ${e.message}")
            }
        }
        return null
    }

    private fun hmacSha256(key: String, data: String): String {
        val mac = javax.crypto.Mac.getInstance("HmacSHA256")
        val secretKey = javax.crypto.spec.SecretKeySpec(key.toByteArray(Charsets.UTF_8), "HmacSHA256")
        mac.init(secretKey)
        val bytes = mac.doFinal(data.toByteArray(Charsets.UTF_8))
        return bytes.joinToString("") { "%02x".format(it) }
    }
}
