package com.lightning.phone

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import android.util.Base64

/**
 * Stores secrets encrypted by an Android Keystore AES-256-GCM key.
 *
 * Uses the Android framework KeyStore API directly (not the deprecated
 * androidx.security.crypto library). The key never leaves secure hardware
 * on devices with a TEE or StrongBox.
 *
 * Layout stored in SharedPreferences (key → value):
 *   <alias>_iv   → Base64 of GCM IV (12 bytes)
 *   <alias>_ct   → Base64 of AES-256-GCM ciphertext
 */
class KeystoreManager(private val prefs: android.content.SharedPreferences) {

    companion object {
        private const val KEYSTORE_PROVIDER = "AndroidKeyStore"
        private const val KEY_ALIAS = "lightning_phone_master_key"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val IV_LENGTH = 12
        private const val TAG_LENGTH_BITS = 128
    }

    private fun getOrCreateKey(): SecretKey {
        val ks = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
        if (ks.containsAlias(KEY_ALIAS)) {
            return (ks.getEntry(KEY_ALIAS, null) as KeyStore.SecretKeyEntry).secretKey
        }
        val spec = KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .setUserAuthenticationRequired(false) // background service must work without unlock
            .build()
        val kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE_PROVIDER)
        kg.init(spec)
        return kg.generateKey()
    }

    fun encrypt(alias: String, plaintext: String) {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
        val iv = cipher.iv
        val ct = cipher.doFinal(plaintext.toByteArray(Charsets.UTF_8))
        prefs.edit()
            .putString("${alias}_iv", Base64.encodeToString(iv, Base64.NO_WRAP))
            .putString("${alias}_ct", Base64.encodeToString(ct, Base64.NO_WRAP))
            .apply()
    }

    fun decrypt(alias: String): String? {
        val ivStr = prefs.getString("${alias}_iv", null) ?: return null
        val ctStr = prefs.getString("${alias}_ct", null) ?: return null
        val iv = Base64.decode(ivStr, Base64.NO_WRAP)
        val ct = Base64.decode(ctStr, Base64.NO_WRAP)
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), GCMParameterSpec(TAG_LENGTH_BITS, iv))
        return String(cipher.doFinal(ct), Charsets.UTF_8)
    }

    fun delete(alias: String) {
        prefs.edit()
            .remove("${alias}_iv")
            .remove("${alias}_ct")
            .apply()
    }
}
