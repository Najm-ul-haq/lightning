package com.lightning.phone

import android.content.SharedPreferences
import android.os.Handler
import android.os.Looper
import java.util.Calendar

/**
 * Tracks daily mobile data usage on the phone side.
 * Persists bytes used in SharedPreferences (encrypted by KeystoreManager).
 * Resets at local midnight.
 *
 * Usage: call [recordBytes] after each fetched chunk. Call [canFetch] before
 * assigning a new job. When [canFetch] returns false, the engine must refuse
 * the job and send an error message to the desktop.
 *
 * All reads/writes are on the calling thread; call from a single-threaded
 * executor or synchronize externally if multi-threaded.
 */
class DataCapManager(private val prefs: SharedPreferences) {

    companion object {
        private const val KEY_DATE = "daily_cap_date"      // "YYYY-MM-DD"
        private const val KEY_USED = "daily_cap_used"      // Long bytes
        private const val KEY_CAP  = "daily_cap_limit"     // Long bytes (0 = no cap)
    }

    private val handler: Handler? by lazy {
        try {
            Handler(Looper.getMainLooper())
        } catch (e: Exception) {
            null
        }
    }
    private var midnightRunnable: Runnable? = null

    /** Today in "YYYY-MM-DD" format using local time. */
    private fun todayKey(): String {
        val c = Calendar.getInstance()
        return "%04d-%02d-%02d".format(c.get(Calendar.YEAR), c.get(Calendar.MONTH) + 1, c.get(Calendar.DAY_OF_MONTH))
    }

    /** Milliseconds until next local midnight. */
    private fun msUntilMidnight(): Long {
        val c = Calendar.getInstance()
        val next = Calendar.getInstance().apply {
            add(Calendar.DAY_OF_YEAR, 1)
            set(Calendar.HOUR_OF_DAY, 0)
            set(Calendar.MINUTE, 0)
            set(Calendar.SECOND, 0)
            set(Calendar.MILLISECOND, 0)
        }
        return maxOf(next.timeInMillis - c.timeInMillis, 0L)
    }

    private fun maybeMigrateDay() {
        val today = todayKey()
        val stored = prefs.getString(KEY_DATE, null)
        if (stored != today) {
            prefs.edit().putString(KEY_DATE, today).putLong(KEY_USED, 0L).apply()
        }
    }

    /** Call once at startup to schedule midnight reset. */
    fun scheduleMidnightReset() {
        val h = handler ?: return
        midnightRunnable?.let { h.removeCallbacks(it) }
        val r = object : Runnable {
            override fun run() {
                maybeMigrateDay()
                scheduleMidnightReset() // Reschedule for next midnight
            }
        }
        midnightRunnable = r
        h.postDelayed(r, msUntilMidnight() + 1000L) // +1s safety margin
    }

    fun stopMidnightReset() {
        val h = handler ?: return
        midnightRunnable?.let { h.removeCallbacks(it) }
    }

    /** Set or update the daily cap in bytes. 0 = no cap. */
    fun setDailyCap(capBytes: Long) {
        prefs.edit().putLong(KEY_CAP, capBytes).apply()
    }

    fun getDailyCap(): Long = prefs.getLong(KEY_CAP, 0L)

    /** Bytes used today. Checks for day rollover first. */
    fun getBytesUsed(): Long {
        maybeMigrateDay()
        return prefs.getLong(KEY_USED, 0L)
    }

    /** Returns true if a new job can be accepted (cap not reached). */
    fun canFetch(): Boolean {
        val cap = getDailyCap()
        if (cap <= 0L) return true
        return getBytesUsed() < cap
    }

    /**
     * Records bytes fetched. Called for every chunk, including those later cancelled,
     * timed out, or discarded — to match the desktop accounting semantics.
     */
    fun recordBytes(bytes: Long) {
        maybeMigrateDay()
        val current = prefs.getLong(KEY_USED, 0L)
        prefs.edit().putLong(KEY_USED, current + bytes).apply()
    }
}
