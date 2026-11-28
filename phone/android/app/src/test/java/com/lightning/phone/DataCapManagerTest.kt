package com.lightning.phone

import android.content.SharedPreferences
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import java.lang.reflect.Proxy

class DataCapManagerTest {

    private val store = mutableMapOf<String, Any>()
    private lateinit var mockPrefs: SharedPreferences
    private lateinit var dataCapManager: DataCapManager

    @Before
    fun setUp() {
        store.clear()
        mockPrefs = Proxy.newProxyInstance(
            SharedPreferences::class.java.classLoader,
            arrayOf(SharedPreferences::class.java)
        ) { _, method, args ->
            when (method.name) {
                "getString" -> store[args[0] as String] ?: args[1]
                "getLong" -> (store[args[0] as String] as? Long) ?: (args[1] as Long)
                "edit" -> mockEditor
                else -> null
            }
        } as SharedPreferences

        dataCapManager = DataCapManager(mockPrefs)
    }

    private val mockEditor: SharedPreferences.Editor by lazy {
        Proxy.newProxyInstance(
            SharedPreferences.Editor::class.java.classLoader,
            arrayOf(SharedPreferences.Editor::class.java)
        ) { _, method, args ->
            when (method.name) {
                "putString" -> {
                    store[args[0] as String] = args[1]
                    mockEditor
                }
                "putLong" -> {
                    store[args[0] as String] = args[1]
                    mockEditor
                }
                "apply", "commit" -> true
                else -> mockEditor
            }
        } as SharedPreferences.Editor
    }

    @Test
    fun defaultUnlimitedAllowsFetch() {
        assertEquals(0L, dataCapManager.getDailyCap())
        assertTrue(dataCapManager.canFetch())
    }

    @Test
    fun stopsFetchingWhenCapReached() {
        dataCapManager.setDailyCap(1000L)
        assertTrue(dataCapManager.canFetch())

        dataCapManager.recordBytes(500L)
        assertEquals(500L, dataCapManager.getBytesUsed())
        assertTrue(dataCapManager.canFetch())

        dataCapManager.recordBytes(500L)
        assertEquals(1000L, dataCapManager.getBytesUsed())
        assertFalse("Should block fetching when cap reached", dataCapManager.canFetch())
    }
}
