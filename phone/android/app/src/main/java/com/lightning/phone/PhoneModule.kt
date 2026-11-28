package com.lightning.phone

import android.content.Context
import android.os.Build
import com.facebook.react.bridge.*
import com.facebook.react.modules.core.DeviceEventManagerModule
import org.json.JSONObject
import java.util.UUID

/**
 * React Native Module exposing Phone companion control plane to TypeScript UI.
 *
 * Block data frames NEVER touch this bridge. Only metadata, status, metrics,
 * and commands pass through.
 */
class PhoneModule(private val reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    override fun getName(): String = "LightningPhone"

    override fun getConstants(): MutableMap<String, Any> = mutableMapOf("debugBuild" to BuildConfig.DEBUG)

    @ReactMethod
    fun getDebugPreviewState(promise: Promise) {
        promise.resolve(if (BuildConfig.DEBUG) currentActivity?.intent?.getStringExtra("lightning_preview_state") else null)
    }

    private val prefs = reactContext.getSharedPreferences("lightning_phone_prefs", Context.MODE_PRIVATE)
    private val keystore = KeystoreManager(prefs)
    private val dataCapManager = DataCapManager(prefs)

    private val networkEngine = NetworkEngine(reactContext) { eventName, params ->
        if (eventName == "lightning_auth_success") {
            val secret = params["deviceSecret"] as? String
            if (secret != null) {
                keystore.encrypt("device_secret", secret)
                keystore.delete("pairing_token")
            }
        }
        sendEvent(eventName, params)
    }

    @ReactMethod
    fun addListener(type: String) {
        // Required for RN NativeEventEmitter
    }

    @ReactMethod
    fun removeListeners(count: Int) {
        // Required for RN NativeEventEmitter
    }

    private fun sendEvent(eventName: String, params: Map<String, Any?>) {
        val map = Arguments.createMap()
        for ((k, v) in params) {
            when (v) {
                null -> map.putNull(k)
                is Boolean -> map.putBoolean(k, v)
                is Int -> map.putInt(k, v)
                is Long -> map.putDouble(k, v.toDouble())
                is Double -> map.putDouble(k, v)
                is String -> map.putString(k, v)
            }
        }
        if (reactContext.hasActiveReactInstance()) {
            reactContext
                .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                .emit(eventName, map)
        }
    }

    private fun getDeviceId(): String {
        var id = prefs.getString("device_id", null)
        if (id == null) {
            id = "phone-" + UUID.randomUUID().toString()
            prefs.edit().putString("device_id", id).apply()
        }
        return id
    }

    private fun getDeviceName(): String {
        return "${Build.MANUFACTURER} ${Build.MODEL}"
    }

    @ReactMethod
    fun startPairing(qrPayloadJson: String, promise: Promise) {
        try {
            val json = JSONObject(qrPayloadJson)
            val addresses = json.getJSONArray("addresses")
            if (addresses.length() == 0) {
                promise.reject("INVALID_PAYLOAD", "No server IP addresses found in QR code")
                return
            }
            var host = addresses.getString(0)
            if (addresses.length() > 1) {
                try {
                    val cm = reactContext.applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? android.net.ConnectivityManager
                    var wifiIp: String? = null
                    if (cm != null) {
                        @Suppress("DEPRECATION")
                        for (net in cm.allNetworks) {
                            val caps = cm.getNetworkCapabilities(net) ?: continue
                            if (caps.hasTransport(android.net.NetworkCapabilities.TRANSPORT_WIFI)) {
                                val lp = cm.getLinkProperties(net)
                                val v4 = lp?.linkAddresses?.map { it.address }?.firstOrNull { it is java.net.Inet4Address && !it.isLoopbackAddress }
                                if (v4 != null) {
                                    wifiIp = v4.hostAddress
                                    break
                                }
                            }
                        }
                    }
                    if (wifiIp != null && wifiIp.contains(".")) {
                        val prefix = wifiIp.substringBeforeLast(".") + "."
                        for (i in 0 until addresses.length()) {
                            val candidate = addresses.getString(i)
                            if (candidate.startsWith(prefix)) {
                                host = candidate
                                break
                            }
                        }
                    }
                } catch (_: Exception) {}
            }
            val port = json.getInt("port")
            val token = json.getString("token")
            val fingerprint = json.optString("certFingerprint", "")
            val serverName = json.optString("serverName", "Desktop")

            keystore.encrypt("server_host", host)
            keystore.encrypt("server_port", port.toString())
            keystore.encrypt("cert_fingerprint", fingerprint)
            keystore.encrypt("server_name", serverName)
            keystore.encrypt("pairing_token", token)

            PhoneForegroundService.start(reactContext)
            networkEngine.start(
                host = host,
                port = port,
                fingerprint = fingerprint,
                secret = null,
                token = token,
                id = getDeviceId(),
                name = getDeviceName()
            )

            dataCapManager.scheduleMidnightReset()
            promise.resolve(null)
        } catch (e: Exception) {
            promise.reject("PAIRING_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun pairWithToken(token: String, promise: Promise) {
        try {
            val host = keystore.decrypt("server_host")
            val portStr = keystore.decrypt("server_port")
            val fingerprint = keystore.decrypt("cert_fingerprint") ?: ""

            if (host == null || portStr == null) {
                promise.reject("NO_SERVER_INFO", "No prior server connection configured. Scan QR code first.")
                return
            }

            keystore.encrypt("pairing_token", token)

            PhoneForegroundService.start(reactContext)
            networkEngine.start(
                host = host,
                port = portStr.toInt(),
                fingerprint = fingerprint,
                secret = null,
                token = token,
                id = getDeviceId(),
                name = getDeviceName()
            )
            promise.resolve(null)
        } catch (e: Exception) {
            promise.reject("TOKEN_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun reconnect(promise: Promise) {
        try {
            val host = keystore.decrypt("server_host")
            val portStr = keystore.decrypt("server_port")
            val fingerprint = keystore.decrypt("cert_fingerprint") ?: ""
            val secret = keystore.decrypt("device_secret")

            if (host == null || portStr == null) {
                promise.reject("NO_SERVER_INFO", "No paired server configuration found.")
                return
            }

            PhoneForegroundService.start(reactContext)
            networkEngine.start(
                host = host,
                port = portStr.toInt(),
                fingerprint = fingerprint,
                secret = secret,
                token = null,
                id = getDeviceId(),
                name = getDeviceName()
            )
            promise.resolve(null)
        } catch (e: Exception) {
            promise.reject("RECONNECT_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun getSavedServerInfo(promise: Promise) {
        try {
            val host = keystore.decrypt("server_host")
            val port = keystore.decrypt("server_port")
            val name = keystore.decrypt("server_name")
            val hasSecret = keystore.decrypt("device_secret") != null
            val isSimulated = reactContext.getSharedPreferences("lightning_prefs", android.content.Context.MODE_PRIVATE)
                .getBoolean("simulate_cellular", false)

            val map = Arguments.createMap().apply {
                putString("serverHost", host)
                putString("serverPort", port)
                putString("serverName", name)
                putBoolean("isPaired", hasSecret)
                putDouble("dailyCapBytes", dataCapManager.getDailyCap().toDouble())
                putDouble("dailyBytesUsed", dataCapManager.getBytesUsed().toDouble())
                putBoolean("simulateCellular", isSimulated)
            }
            promise.resolve(map)
        } catch (e: Exception) {
            promise.reject("INFO_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun disconnect(promise: Promise) {
        try {
            networkEngine.stop()
            PhoneForegroundService.stop(reactContext)
            dataCapManager.stopMidnightReset()
            sendEvent("lightning_status", mapOf("status" to "disconnected"))
            promise.resolve(null)
        } catch (e: Exception) {
            promise.reject("DISCONNECT_ERROR", e.message, e)
        }
    }

    /** Stop the service and remove only this app's encrypted pairing material. */
    @ReactMethod
    fun unpair(promise: Promise) {
        try {
            networkEngine.stop()
            PhoneForegroundService.stop(reactContext)
            dataCapManager.stopMidnightReset()
            listOf("server_host", "server_port", "server_name", "cert_fingerprint", "device_secret", "pairing_token")
                .forEach { keystore.delete(it) }
            sendEvent("lightning_status", mapOf("status" to "disconnected"))
            promise.resolve(null)
        } catch (e: Exception) {
            promise.reject("UNPAIR_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun setAllowRoaming(allow: Boolean, promise: Promise) {
        try {
            networkEngine.setAllowRoaming(allow)
            promise.resolve(null)
        } catch (e: Exception) {
            promise.reject("ROAMING_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun setSimulateCellular(simulate: Boolean, promise: Promise) {
        try {
            networkEngine.setSimulateCellular(simulate)
            promise.resolve(null)
        } catch (e: Exception) {
            promise.reject("SIMULATE_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun setDailyCap(capBytes: Double, promise: Promise) {
        try {
            dataCapManager.setDailyCap(capBytes.toLong())
            promise.resolve(null)
        } catch (e: Exception) {
            promise.reject("CAP_ERROR", e.message, e)
        }
    }
}
