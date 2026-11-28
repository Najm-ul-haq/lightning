package com.lightning.phone

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.telephony.TelephonyManager
import android.util.Log
import okhttp3.*
import okhttp3.internal.closeQuietly
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.net.Inet4Address
import java.net.InetAddress
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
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
        private const val TAG = "LightningConn"
        private val IP_ECHO_URLS = listOf(
            "https://api4.ipify.org",
            "https://api64.ipify.org",
            "https://ipv4.icanhazip.com",
            "https://icanhazip.com",
            "https://checkip.amazonaws.com",
            "https://ifconfig.me/ip"
        )
        private const val BACKOFF_MIN_MS = 1_000L
        private const val BACKOFF_MAX_MS = 30_000L
    }

    // ── State ────────────────────────────────────────────────────────────────

    private val running = AtomicBoolean(false)
    private val wifiNetwork = AtomicReference<Network?>(null)
    private val cellularNetwork = AtomicReference<Network?>(null)
    private val ethernetNetwork = AtomicReference<Network?>(null)

    @Volatile private var wifiValidated: Boolean = false
    @Volatile private var wifiMetered: Boolean = false
    @Volatile private var cellularValidated: Boolean = false
    @Volatile private var cellularMetered: Boolean = true
    @Volatile private var ethernetValidated: Boolean = false
    @Volatile private var ethernetMetered: Boolean = false

    private var desktopHost: String? = null
    private var desktopPort: Int = 0
    private var pinnedFingerprint: String? = null
    private var deviceSecret: String? = null
    private var pairingToken: String? = null
    private var deviceId: String? = null
    private var deviceName: String? = null

    private var allowRoaming: Boolean = false
    private var isRoamingActive: Boolean = false
    private var simulateCellular: Boolean = BuildConfig.DEBUG && context.getSharedPreferences("lightning_prefs", Context.MODE_PRIVATE)
        .getBoolean("simulate_cellular", false)
    private var lastVerified: Boolean = false
    private var lastVerificationReason: String? = null
    private val isAuthenticated = AtomicBoolean(false)

    private val diagnosticHandler = Handler(Looper.getMainLooper())
    private val isFetchingIp = AtomicBoolean(false)
    private var lastIpFetchTime = 0L
    private var cachedCellularIp: String? = null
    private var cachedWifiIp: String? = null
    private var cachedEthernetIp: String? = null

    private var executor: java.util.concurrent.ExecutorService = Executors.newFixedThreadPool(4)
    private val tunnelManager = CellularTunnelManager(eventEmitter)
    private var controlSocket: WebSocket? = null
    private var backoffMs = BACKOFF_MIN_MS

    private val cachedClients = java.util.concurrent.ConcurrentHashMap<Long, OkHttpClient>()

    private fun getOrCreateClientForNetwork(network: Network): OkHttpClient {
        val handle = network.networkHandle
        return cachedClients[handle] ?: synchronized(this) {
            cachedClients[handle] ?: OkHttpClient.Builder()
                .socketFactory(network.socketFactory)
                .dns(object : okhttp3.Dns {
                    override fun lookup(hostname: String): List<InetAddress> {
                        val addrs = network.getAllByName(hostname).toList()
                        val v4 = addrs.filterIsInstance<Inet4Address>()
                        return if (v4.isNotEmpty()) v4 + addrs.filter { it !is Inet4Address } else addrs
                    }
                })
                .connectTimeout(15, TimeUnit.SECONDS)
                .readTimeout(30, TimeUnit.SECONDS)
                .build()
                .also { cachedClients[handle] = it }
        }
    }

    private fun evictClientForNetwork(network: Network?) {
        if (network == null) return
        val client = cachedClients.remove(network.networkHandle) ?: return
        try {
            client.dispatcher.executorService.shutdown()
            client.connectionPool.evictAll()
        } catch (_: Exception) {}
    }

    private fun evictAllClients() {
        for (handle in cachedClients.keys.toList()) {
            val client = cachedClients.remove(handle) ?: continue
            try {
                client.dispatcher.executorService.shutdown()
                client.connectionPool.evictAll()
            } catch (_: Exception) {}
        }
    }

    private fun runOnExecutor(action: () -> Unit) {
        try {
            if (executor.isShutdown || executor.isTerminated) {
                if (running.get()) {
                    executor = Executors.newFixedThreadPool(4)
                    executor.execute(action)
                }
            } else {
                executor.execute(action)
            }
        } catch (e: RejectedExecutionException) {
            Log.w(TAG, "Task rejected by executor: ${e.message}")
        }
    }

    // ── Connectivity manager ─────────────────────────────────────────────────

    private val cm: ConnectivityManager by lazy {
        context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
    }

    private val wifiCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            Log.i(TAG, "wifiCallback.onAvailable: network=$network")
            wifiNetwork.set(network)
            eventEmitter("lightning_wifi_status", mapOf("acquired" to true))
            if (running.get()) connectControlSocket()
        }
        override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
            Log.d(TAG, "wifiCallback.onCapabilitiesChanged: network=$network, caps=$caps")
            wifiValidated = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
            wifiMetered = !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
            reportCapabilities()
        }
        override fun onLost(network: Network) {
            Log.w(TAG, "wifiCallback.onLost: network=$network")
            if (wifiNetwork.get() == network) {
                wifiNetwork.set(null)
                wifiValidated = false
                cachedWifiIp = null
                evictClientForNetwork(network)
                tunnelManager.closeTransport("wifi", "Wi-Fi disconnected")
                eventEmitter("lightning_wifi_status", mapOf("acquired" to false))
                eventEmitter("lightning_status", mapOf("status" to "disconnected", "error" to "Wi-Fi disconnected"))
            }
        }
    }

    private val ethernetCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            Log.i(TAG, "ethernetCallback.onAvailable: network=$network")
            ethernetNetwork.set(network)
            reportCapabilities(forceRefresh = true)
        }
        override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
            ethernetValidated = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
            ethernetMetered = !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
            ethernetNetwork.set(network)
            reportCapabilities()
        }
        override fun onLost(network: Network) {
            Log.w(TAG, "ethernetCallback.onLost: network=$network")
            if (ethernetNetwork.get() == network) {
                ethernetNetwork.set(null)
                ethernetValidated = false
                cachedEthernetIp = null
                evictClientForNetwork(network)
                tunnelManager.closeTransport("ethernet", "Ethernet disconnected")
                reportCapabilities()
            }
        }
    }

    private val cellularCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            Log.i(TAG, "cellularCallback.onAvailable: network=$network")
            diagnosticHandler.removeCallbacksAndMessages(null)
            cellularNetwork.set(network)
            eventEmitter("lightning_cellular_status", mapOf("acquired" to true, "reason" to ""))
            reportCapabilities(forceRefresh = true)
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
            cellularValidated = isValidated
            cellularMetered = isMetered
            isRoamingActive = isRoaming
            if (isRoaming && !allowRoaming) {
                Log.w(TAG, "Cellular is roaming and allowRoaming setting is disabled.")
            }
            eventEmitter("lightning_cellular_status", mapOf("acquired" to true, "reason" to ""))
            reportCapabilities()
        }
        override fun onLost(network: Network) {
            Log.w(TAG, "cellularCallback.onLost: network=$network")
            if (cellularNetwork.get() == network) {
                cellularNetwork.set(null)
                cellularValidated = false
                evictClientForNetwork(network)
                tunnelManager.closeTransport("cellular", "Cellular network lost")
                eventEmitter("lightning_cellular_status", mapOf("acquired" to false, "reason" to "Cellular network lost"))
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
        eventEmitter("lightning_cellular_status", mapOf(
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
        // Clean up any prior socket, callbacks, and pending reconnects before starting a new session
        stop(shutdownExecutor = false)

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
            eventEmitter("lightning_wifi_status", mapOf("acquired" to true))
        } else {
            eventEmitter("lightning_wifi_status", mapOf("acquired" to false))
        }

        val foundCell = findCellularNetwork()
        if (foundCell != null) {
            Log.i(TAG, "Cellular network already present at start: $foundCell")
            cellularNetwork.set(foundCell)
            eventEmitter("lightning_cellular_status", mapOf("acquired" to true, "reason" to ""))
        } else {
            eventEmitter("lightning_cellular_status", mapOf("acquired" to false, "reason" to "Acquiring cellular network..."))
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
            Log.i(TAG, "Cellular NetworkRequest built: transport=[TRANSPORT_CELLULAR], capabilities=[NET_CAPABILITY_INTERNET], spec=$cellReq")

            // Standing request to keep the cellular radio active and receive network callbacks
            cm.requestNetwork(cellReq, cellularCallback)

            // Diagnostic 8-second check for onUnavailable diagnosis
            diagnosticHandler.postDelayed({
                if (cellularNetwork.get() == null && running.get()) {
                    Log.w(TAG, "Cellular request timed out after 8s - diagnosing cellular issue...")
                    handleCellularUnavailable()
                }
            }, 8000)
        } catch (e: Exception) {
            Log.w(TAG, "Failed to request cellular: ${e.message}")
            handleCellularUnavailable()
        }

        // Also listen for Ethernet transport (USB-C Ethernet adapters)
        try {
            val ethReq = NetworkRequest.Builder()
                .addTransportType(NetworkCapabilities.TRANSPORT_ETHERNET)
                .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .build()
            cm.registerNetworkCallback(ethReq, ethernetCallback)
        } catch (e: Exception) {
            Log.d(TAG, "Failed to register Ethernet callback: ${e.message}")
        }

        if (executor.isShutdown || executor.isTerminated) {
            executor = Executors.newFixedThreadPool(4)
        }

        runOnExecutor {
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
                if (caps != null &&
                    caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) &&
                    caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) {
                    return active
                }
            }
            for (n in cm.allNetworks) {
                val caps = cm.getNetworkCapabilities(n)
                if (caps != null &&
                    caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) &&
                    caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) {
                    return n
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "Error finding cellular network: ${e.message}")
        }
        return null
    }

    fun stop(shutdownExecutor: Boolean = true) {
        running.set(false)
        diagnosticHandler.removeCallbacksAndMessages(null)
        val prevSocket = controlSocket
        controlSocket = null
        prevSocket?.close(1000, "App stopped")
        try { cm.unregisterNetworkCallback(wifiCallback) } catch (_: Exception) {}
        try { cm.unregisterNetworkCallback(cellularCallback) } catch (_: Exception) {}
        try { cm.unregisterNetworkCallback(ethernetCallback) } catch (_: Exception) {}
        evictAllClients()
        if (shutdownExecutor) {
            tunnelManager.shutdown()
            executor.shutdownNow()
        } else {
            tunnelManager.closeAll("Engine restarted")
        }
    }

    fun setAllowRoaming(allow: Boolean) {
        allowRoaming = allow
        Log.i(TAG, "setAllowRoaming: $allow")
        eventEmitter("lightning_roaming", mapOf("allowRoaming" to allow))
        reportCapabilities(forceRefresh = true)
    }

    fun setSimulateCellular(simulate: Boolean) {
        if (!BuildConfig.DEBUG) {
            simulateCellular = false
            return
        }
        simulateCellular = simulate
        context.getSharedPreferences("lightning_prefs", Context.MODE_PRIVATE)
            .edit()
            .putBoolean("simulate_cellular", simulate)
            .apply()
        Log.i(TAG, "setSimulateCellular: $simulate")
        reportCapabilities(forceRefresh = true)
    }

    // ── Control socket ────────────────────────────────────────────────────────

    private fun connectControlSocket() {
        if (!running.get()) return
        val fp = pinnedFingerprint ?: return
        val host = desktopHost ?: return

        eventEmitter("lightning_status", mapOf(
            "status" to (if (!pairingToken.isNullOrBlank()) "pairing" else "connecting"),
            "host" to host,
            "port" to desktopPort
        ))

        val wifi = wifiNetwork.get() ?: findWifiNetwork()
        if (wifi != null) {
            wifiNetwork.set(wifi)
            eventEmitter("lightning_wifi_status", mapOf("acquired" to true))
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
        isAuthenticated.set(false)

        controlSocket = client.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                if (webSocket !== controlSocket) return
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
                eventEmitter("lightning_status", mapOf(
                    "status" to (if (!pairingToken.isNullOrBlank()) "pairing" else "connecting"),
                    "host" to host,
                    "port" to desktopPort
                ))
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (webSocket !== controlSocket) return
                handleControlMessage(webSocket, text)
            }

            override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                if (webSocket !== controlSocket) return
                handleBinaryTunnelFrame(bytes.toByteArray())
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                if (webSocket !== controlSocket) return
                isAuthenticated.set(false)
                tunnelManager.closeAll("Control socket failure")
                val err = t.message ?: "Connection failed"
                Log.e(TAG, "Control WebSocket onFailure: $err (response code=${response?.code})", t)
                eventEmitter("lightning_status", mapOf(
                    "status" to "error",
                    "error" to err,
                    "host" to host,
                    "port" to desktopPort
                ))
                scheduleReconnect()
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                if (webSocket !== controlSocket) return
                isAuthenticated.set(false)
                tunnelManager.closeAll("Control socket closed")
                Log.w(TAG, "Control WebSocket onClosed: code=$code, reason='$reason'")
                eventEmitter("lightning_status", mapOf(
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
        runOnExecutor {
            try {
                Thread.sleep(delay)
            } catch (_: InterruptedException) {
                return@runOnExecutor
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
                    isAuthenticated.set(true)
                    // First pairing: store the issued deviceSecret
                    if (msg.has("deviceSecret")) {
                        val newSecret = msg.getString("deviceSecret")
                        deviceSecret = newSecret
                        pairingToken = null
                        eventEmitter("lightning_auth_success", mapOf("deviceSecret" to newSecret))
                    }
                    eventEmitter("lightning_status", mapOf("status" to "connected"))
                    if (lastVerified) {
                        eventEmitter("lightning_verification", mapOf(
                            "verified" to true,
                            "reason" to (lastVerificationReason ?: "")
                        ))
                    }
                    // Send capabilities now that authentication has succeeded
                    reportCapabilities(forceRefresh = true)
                }
                "error" -> {
                    val code = msg.optString("code")
                    val message = msg.optString("message")
                    val fatal = msg.optBoolean("fatal", false)
                    Log.e(TAG, "Server error: $code - $message (fatal=$fatal)")
                    eventEmitter("lightning_status", mapOf(
                        "status" to "error",
                        "error" to "$code: $message"
                    ))
                    if (fatal && (code == "UNKNOWN_DEVICE" || code == "PAIRING_FAILED")) {
                        pairingToken = null
                        running.set(false)
                    }
                }
                "job" -> {
                    val jobId = msg.getString("jobId")
                    val url = msg.getString("url")
                    val rangeStart = msg.getLong("rangeStart")
                    val rangeEnd = if (msg.isNull("rangeEnd")) null else msg.getLong("rangeEnd")
                    val transport = msg.optString("transport", "cellular").ifBlank { "cellular" }
                    runOnExecutor {
                        executeCellularJob(ws, jobId, url, rangeStart, rangeEnd, transport)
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
                "tcp_open" -> {
                    val connId = msg.getString("connId")
                    val host = msg.getString("host")
                    val port = msg.getInt("port")
                    val transport = msg.optString("transport", "cellular").ifBlank { "cellular" }
                    val (net, err) = resolveTransportNetwork(transport)
                    if (net == null) {
                        Log.w(TAG, "tcp_open rejected for $transport: $err")
                    }
                    tunnelManager.openTcp(ws, net, connId, host, port, transport)
                }
                "tcp_close" -> {
                    val connId = msg.getString("connId")
                    tunnelManager.closeTcp(connId)
                }
                "udp_open" -> {
                    val sockId = msg.getString("sockId")
                    val transport = msg.optString("transport", "cellular").ifBlank { "cellular" }
                    val (net, _) = resolveTransportNetwork(transport)
                    tunnelManager.openUdp(ws, net, sockId, transport)
                }
                "udp_close" -> {
                    val sockId = msg.getString("sockId")
                    tunnelManager.closeUdp(sockId)
                }
                "dns_lookup" -> {
                    val reqId = msg.getString("reqId")
                    val host = msg.getString("host")
                    val transport = msg.optString("transport", "cellular").ifBlank { "cellular" }
                    val (net, _) = resolveTransportNetwork(transport)
                    tunnelManager.lookupDns(ws, net, reqId, host, transport)
                }
                "verification_result" -> {
                    val verified = msg.optBoolean("verified", false)
                    val reason = if (msg.isNull("reason")) null else msg.optString("reason")
                    lastVerified = verified
                    lastVerificationReason = reason
                    Log.i(TAG, "Control message verification_result: verified=$verified, reason=$reason")
                    eventEmitter("lightning_verification", mapOf(
                        "verified" to verified,
                        "reason" to (reason ?: "")
                    ))
                }
            }
        } catch (e: Exception) {
            Log.e(TAG, "Error handling message: ${e.message}")
        }
    }

    /**
     * Resolves the exact requested Android Network without silent fallback to any other transport.
     */
    private fun resolveTransportNetwork(transport: String): Pair<Network?, String?> {
        return when (transport) {
            "wifi" -> {
                val wifi = wifiNetwork.get() ?: findWifiNetwork()
                if (wifi == null) Pair(null, "Wi-Fi transport is unavailable")
                else Pair(wifi, null)
            }
            "ethernet" -> {
                val eth = ethernetNetwork.get()
                if (eth == null) Pair(null, "Ethernet transport is unavailable")
                else Pair(eth, null)
            }
            else -> {
                if (isRoamingActive && !allowRoaming) {
                    return Pair(null, "Cellular roaming is disabled in settings")
                }
                val net = if (simulateCellular) {
                    wifiNetwork.get() ?: findWifiNetwork()
                } else {
                    cellularNetwork.get() ?: findCellularNetwork()
                }
                if (net == null) Pair(null, diagnoseCellularIssue())
                else Pair(net, null)
            }
        }
    }

    private fun activeCellularForTunnel(): Network? = resolveTransportNetwork("cellular").first

    private fun handleBinaryTunnelFrame(frame: ByteArray) {
        if (frame.size < 4) return
        val headerLen = ((frame[0].toInt() and 0xFF) shl 24) or
            ((frame[1].toInt() and 0xFF) shl 16) or
            ((frame[2].toInt() and 0xFF) shl 8) or
            (frame[3].toInt() and 0xFF)
        if (headerLen <= 0 || frame.size < 4 + headerLen) return
        try {
            val headerJson = String(frame, 4, headerLen, Charsets.UTF_8)
            val header = JSONObject(headerJson)
            val length = header.optInt("length", -1)
            if (length <= 0 || frame.size < 4 + headerLen + length) return
            val payload = frame.copyOfRange(4 + headerLen, 4 + headerLen + length)
            when (header.optString("type")) {
                "tcp_data" -> {
                    val connId = header.getString("connId")
                    tunnelManager.writeTcp(connId, payload)
                }
                "udp_data" -> {
                    val sockId = header.getString("sockId")
                    val host = header.getString("host")
                    val port = header.getInt("port")
                    tunnelManager.sendUdp(sockId, host, port, payload)
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "Failed to decode binary tunnel frame: ${e.message}")
        }
    }

    // ── Cellular data jobs ────────────────────────────────────────────────────

    private val activeJobs = java.util.concurrent.ConcurrentHashMap<String, AtomicBoolean>()

    private fun executeCellularJob(
        ws: WebSocket,
        jobId: String,
        url: String,
        rangeStart: Long,
        rangeEnd: Long?,
        transport: String = "cellular"
    ) {
        val (targetNetwork, unavailableReason) = resolveTransportNetwork(transport)
        if (targetNetwork == null) {
            val code = if (transport == "cellular" && isRoamingActive && !allowRoaming) "ROAMING_DISALLOWED" else if (transport == "cellular") "NO_CELLULAR" else "NO_TRANSPORT"
            val reason = unavailableReason ?: "Transport '$transport' unavailable"
            Log.w(TAG, "executeCellularJob($transport): $reason")
            sendError(ws, jobId, code, reason)
            return
        }

        val cancelled = AtomicBoolean(false)
        activeJobs[jobId] = cancelled

        try {
            val client = getOrCreateClientForNetwork(targetNetwork)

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
                var lastSpeedTime = System.currentTimeMillis()
                var bytesSinceLastSpeed = 0L

                while (!cancelled.get()) {
                    val read = source.read(buffer)
                    if (read == -1) break

                    val chunk = buffer.copyOf(read)
                    cellularBytesFetched += read
                    bytesSinceLastSpeed += read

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

                    ws.send(frame.toByteString())
                    offset += read

                    val now = System.currentTimeMillis()
                    val elapsed = now - lastSpeedTime
                    var currentSpeed = 0L
                    if (elapsed >= 500) {
                        currentSpeed = (bytesSinceLastSpeed * 1000) / elapsed
                        lastSpeedTime = now
                        bytesSinceLastSpeed = 0L

                        // Send progress to desktop control WS
                        val progress = JSONObject().apply {
                            put("type", "progress")
                            put("jobId", jobId)
                            put("bytesDownloaded", offset - rangeStart)
                            put("speedBytesPerSec", currentSpeed)
                            put("cellularBytesFetched", cellularBytesFetched)
                        }
                        ws.send(progress.toString())

                        // Send progress to React Native UI
                        eventEmitter("lightning_progress", mapOf(
                            "speed" to currentSpeed,
                            "bytes" to read
                        ))
                    }
                }

                if (!cancelled.get()) {
                    val complete = JSONObject().apply {
                        put("type", "complete")
                        put("jobId", jobId)
                        put("bytesDownloaded", offset - rangeStart)
                    }
                    ws.send(complete.toString())
                }

                // Reset speed to 0 when chunks finish
                eventEmitter("lightning_progress", mapOf(
                    "speed" to 0L,
                    "bytes" to 0L
                ))
            }
        } catch (e: Throwable) {
            Log.e(TAG, "executeCellularJob error for job $jobId: ${e.message}", e)
            if (!cancelled.get()) {
                sendError(ws, jobId, "JOB_ERROR", e.message ?: "Job error")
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

    private fun buildTransportsJson(
        cellularAvailable: Boolean,
        cellularIp: String?,
        cellularReason: String?,
        wifiAvailable: Boolean,
        wifiIp: String?,
        ethernetAvailable: Boolean,
        ethernetIp: String?
    ): JSONArray {
        val arr = JSONArray()
        arr.put(JSONObject().apply {
            put("transport", "cellular")
            put("available", cellularAvailable)
            put("validated", cellularAvailable && (cellularValidated || cellularIp != null))
            put("metered", cellularMetered)
            put("roaming", isRoamingActive)
            put("publicIp", cellularIp ?: JSONObject.NULL)
            if (cellularReason != null) put("reason", cellularReason)
        })
        arr.put(JSONObject().apply {
            put("transport", "wifi")
            put("available", wifiAvailable)
            put("validated", wifiAvailable && (wifiValidated || wifiIp != null))
            put("metered", wifiMetered)
            put("publicIp", wifiIp ?: JSONObject.NULL)
            if (!wifiAvailable) put("reason", "Wi-Fi disconnected")
            else if (!wifiValidated && wifiIp == null) put("reason", "Wi-Fi has no internet access")
        })
        if (ethernetAvailable) {
            arr.put(JSONObject().apply {
                put("transport", "ethernet")
                put("available", true)
                put("validated", ethernetValidated || ethernetIp != null)
                put("metered", ethernetMetered)
                put("publicIp", ethernetIp ?: JSONObject.NULL)
            })
        }
        return arr
    }

    private fun reportCapabilities(forceRefresh: Boolean = false) {
        if (!running.get()) return

        if (simulateCellular) {
            val wifiIp = cachedWifiIp ?: "192.168.0.101"
            val fakeCellIp = "198.51.100.42"
            Log.i(TAG, "reportCapabilities: Dev Mode (Simulated Cellular) active. cell=$fakeCellIp, wifi=$wifiIp")
            val caps = JSONObject().apply {
                put("type", "capabilities")
                put("cellularAvailable", true)
                put("publicIpCellular", fakeCellIp)
                put("publicIpWifi", wifiIp)
                put("transports", buildTransportsJson(true, fakeCellIp, null, true, wifiIp, false, null))
            }
            if (isAuthenticated.get()) {
                controlSocket?.send(caps.toString())
            }
            eventEmitter("lightning_capabilities", mapOf(
                "cellularAvailable" to true,
                "publicIpCellular" to fakeCellIp,
                "publicIpWifi" to wifiIp
            ))
            eventEmitter("lightning_cellular_status", mapOf(
                "acquired" to true,
                "reason" to ""
            ))
            return
        }

        var cellular = cellularNetwork.get()
        if (cellular == null) {
            cellular = findCellularNetwork()
            if (cellular != null) {
                cellularNetwork.set(cellular)
                eventEmitter("lightning_cellular_status", mapOf("acquired" to true, "reason" to ""))
            }
        }
        val cellularAvailable = cellular != null
        val wifi = wifiNetwork.get() ?: findWifiNetwork()
        val wifiAvailable = wifi != null
        val ethernet = ethernetNetwork.get()
        val ethernetAvailable = ethernet != null

        val now = System.currentTimeMillis()
        if (!forceRefresh && (cachedCellularIp != null || cachedWifiIp != null) && (now - lastIpFetchTime < 60_000L || activeJobs.isNotEmpty())) {
            Log.i(TAG, "reportCapabilities: using cached IPs. cell=$cachedCellularIp, wifi=$cachedWifiIp, eth=$cachedEthernetIp")
            val caps = JSONObject().apply {
                put("type", "capabilities")
                put("cellularAvailable", cellularAvailable)
                put("publicIpCellular", cachedCellularIp)
                put("publicIpWifi", cachedWifiIp)
                put(
                    "transports",
                    buildTransportsJson(
                        cellularAvailable,
                        cachedCellularIp,
                        null,
                        wifiAvailable,
                        cachedWifiIp,
                        ethernetAvailable,
                        cachedEthernetIp
                    )
                )
            }
            if (isAuthenticated.get()) {
                controlSocket?.send(caps.toString())
            }
            eventEmitter("lightning_capabilities", mapOf(
                "cellularAvailable" to cellularAvailable,
                "publicIpCellular" to cachedCellularIp,
                "publicIpWifi" to cachedWifiIp
            ))
            return
        }

        if (activeJobs.isNotEmpty()) {
            Log.i(TAG, "reportCapabilities: active jobs in progress, retaining verified state")
            return
        }

        if (!isFetchingIp.compareAndSet(false, true)) {
            Log.d(TAG, "reportCapabilities: IP fetch already in progress, skipping duplicate")
            return
        }

        try {
            runOnExecutor {
                try {
                    val ipCellular = if (cellular != null) fetchPublicIp(cellular) else null
                    val ipWifi = if (wifi != null) fetchPublicIp(wifi) else null
                    val ipEthernet = if (ethernet != null) fetchPublicIp(ethernet) else null

                    if (ipCellular != null) cachedCellularIp = ipCellular
                    if (ipWifi != null) cachedWifiIp = ipWifi
                    if (ipEthernet != null) cachedEthernetIp = ipEthernet
                    lastIpFetchTime = System.currentTimeMillis()

                    val effectiveCellularIp = ipCellular ?: cachedCellularIp
                    val effectiveWifiIp = ipWifi ?: cachedWifiIp
                    val effectiveEthernetIp = ipEthernet ?: cachedEthernetIp

                    val cellReason = if (cellular == null) {
                        diagnoseCellularIssue()
                    } else if (effectiveCellularIp == null) {
                        "Mobile data is active, but carrier provides no internet access (check data plan/balance)"
                    } else {
                        null
                    }

                    Log.i(TAG, "reportCapabilities: cellularAvailable=$cellularAvailable, ipCellular=$effectiveCellularIp, ipWifi=$effectiveWifiIp, ipEth=$effectiveEthernetIp, cellReason=$cellReason")
                    val caps = JSONObject().apply {
                        put("type", "capabilities")
                        put("cellularAvailable", cellularAvailable)
                        put("publicIpCellular", effectiveCellularIp)
                        put("publicIpWifi", effectiveWifiIp)
                        put("cellularReason", cellReason)
                        put(
                            "transports",
                            buildTransportsJson(
                                cellularAvailable,
                                effectiveCellularIp,
                                cellReason,
                                wifiAvailable,
                                effectiveWifiIp,
                                ethernetAvailable,
                                effectiveEthernetIp
                            )
                        )
                    }
                    if (isAuthenticated.get()) {
                        controlSocket?.send(caps.toString())
                    }
                    eventEmitter("lightning_capabilities", mapOf(
                        "cellularAvailable" to cellularAvailable,
                        "publicIpCellular" to effectiveCellularIp,
                        "publicIpWifi" to effectiveWifiIp,
                        "cellularReason" to cellReason
                    ))
                    if (cellReason != null) {
                        eventEmitter("lightning_cellular_status", mapOf(
                            "acquired" to (cellular != null),
                            "reason" to cellReason
                        ))
                    }
                } catch (e: Exception) {
                    Log.e(TAG, "Error in reportCapabilities async worker: ${e.message}", e)
                } finally {
                    isFetchingIp.set(false)
                }
            }
        } catch (e: RejectedExecutionException) {
            isFetchingIp.set(false)
            Log.w(TAG, "reportCapabilities: executor was shut down, ignoring")
        }
    }

    private fun fetchPublicIp(network: Network): String? {
        Log.i(TAG, "fetchPublicIp: starting IP fetch for network=$network...")
        val startTime = System.currentTimeMillis()

        // 1. Try OkHttp with IPv4-prioritized DNS and custom User-Agent
        try {
            val client = OkHttpClient.Builder()
                .connectionPool(ConnectionPool(0, 1, TimeUnit.NANOSECONDS))
                .socketFactory(network.socketFactory)
                .dns(object : Dns {
                    override fun lookup(hostname: String): List<InetAddress> {
                        val dnsStart = System.currentTimeMillis()
                        val addrs = network.getAllByName(hostname).toList()
                        val v4 = addrs.filterIsInstance<Inet4Address>()
                        val result = if (v4.isNotEmpty()) v4 + addrs.filter { it !is Inet4Address } else addrs
                        Log.i(TAG, "fetchPublicIp: DNS lookup for $hostname on $network took ${System.currentTimeMillis() - dnsStart}ms, resolved: $result")
                        return result
                    }
                })
                .connectTimeout(10, TimeUnit.SECONDS)
                .readTimeout(10, TimeUnit.SECONDS)
                .build()

            for (urlStr in IP_ECHO_URLS) {
                try {
                    val attemptStart = System.currentTimeMillis()
                    val req = Request.Builder()
                        .url(urlStr)
                        .header("User-Agent", "curl/8.4.0")
                        .header("Connection", "close")
                        .build()
                    client.newCall(req).execute().use { resp ->
                        val duration = System.currentTimeMillis() - attemptStart
                        if (resp.isSuccessful) {
                            val body = resp.body?.string()?.trim()
                            if (!body.isNullOrBlank() && (body.contains(".") || body.contains(":"))) {
                                Log.i(TAG, "fetchPublicIp (OkHttp) SUCCEEDED via $urlStr in ${duration}ms: $body")
                                return body
                            }
                        } else {
                            Log.w(TAG, "fetchPublicIp (OkHttp) HTTP ${resp.code} for $urlStr in ${duration}ms")
                        }
                        Unit
                    }
                } catch (e: Exception) {
                    Log.w(TAG, "fetchPublicIp (OkHttp) failed for $urlStr on $network: ${e.javaClass.simpleName}: ${e.message}")
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "Failed to initialize OkHttp for fetchPublicIp: ${e.message}")
        }

        // 2. Secondary fallback to standard HttpURLConnection
        for (urlStr in IP_ECHO_URLS) {
            try {
                val attemptStart = System.currentTimeMillis()
                val url = java.net.URL(urlStr)
                val conn = network.openConnection(url) as java.net.HttpURLConnection
                conn.connectTimeout = 4000
                conn.readTimeout = 4000
                conn.instanceFollowRedirects = true
                conn.useCaches = false
                conn.setRequestProperty("User-Agent", "curl/8.4.0")
                conn.setRequestProperty("Connection", "close")
                conn.requestMethod = "GET"
                conn.connect()
                val duration = System.currentTimeMillis() - attemptStart
                if (conn.responseCode == 200) {
                    val text = conn.inputStream.bufferedReader().use { it.readText() }.trim()
                    if (text.isNotEmpty() && (text.contains(".") || text.contains(":"))) {
                        Log.i(TAG, "fetchPublicIp (URLConnection) SUCCEEDED via $urlStr in ${duration}ms: $text")
                        return text
                    }
                } else {
                    Log.w(TAG, "fetchPublicIp (URLConnection) HTTP ${conn.responseCode} for $urlStr in ${duration}ms")
                }
            } catch (e: Exception) {
                Log.w(TAG, "fetchPublicIp (URLConnection) failed for $urlStr on $network: ${e.javaClass.simpleName}: ${e.message}")
            }
        }

        Log.w(TAG, "fetchPublicIp: all strategies FAILED on network=$network after ${System.currentTimeMillis() - startTime}ms")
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
