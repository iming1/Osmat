package dev.tanner.osmat

import dev.tanner.osmat.dovet.DovetGatewayClient
import dev.tanner.osmat.security.SecureConfigStore
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.nio.file.Files
import java.security.ProviderException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * Isolated JVM regression tests for Dovet config persistence guards:
 * - transient Keystore outage fail-fast without mutating stored keys
 * - non-destructive cold reads on transient Keystore outage
 * - credential-first wipe ordering on origin change and explicit clear
 * - serialization on [SecureConfigStore.withConfigLock]
 *
 * Author: Tanner
 */
class DovetGatewayClientKeystoreGuardsTest {

    @Test
    fun saveConfig_succeedsOnFirstLaunchWithAbsentKeys() {
        val key = SecureConfigStore.generateJvmTestKey()
        val backingMap = LinkedHashMap<String, String>()
        val storageDir = Files.createTempDirectory("osmat-dovet-first-launch").toFile()
        try {
            val store = SecureConfigStore(keyProvider = { key }, keyResetter = null, backingMap = backingMap, storageDir = storageDir)
            val client = DovetGatewayClient(store)

            val saved = client.saveConfig(
                enabled = true,
                serverUrl = "https://clip-a.example.com",
                authCode = "auth-first",
                defaultRoom = "osmat",
            )
            assertTrue(saved.enabled)
            assertEquals("https://clip-a.example.com", saved.serverUrl)
            assertEquals("auth-first", saved.authCode)
            assertEquals("osmat", saved.defaultRoom)
        } finally {
            storageDir.deleteRecursively()
        }
    }

    @Test
    fun saveConfig_abortsAndPreservesCredentialsOnFullOrPartialTransientKeystoreOutage() {
        val key = SecureConfigStore.generateJvmTestKey()
        val backingMap = LinkedHashMap<String, String>()
        val storageDir = Files.createTempDirectory("osmat-dovet-transient-save").toFile()
        try {
            val seedStore = SecureConfigStore(keyProvider = { key }, keyResetter = null, backingMap = backingMap, storageDir = storageDir)
            DovetGatewayClient(seedStore).saveConfig(
                enabled = true,
                serverUrl = "https://clip-a.example.com",
                authCode = "auth-origin-a",
                defaultRoom = "osmat",
                senderId = "osmat-phone",
                senderName = "Osma",
                enableAgentTools = true,
                notifyOnDeliver = true,
            )
            val before = backingMap.toMap()

            // Case 1: Full transient Keystore outage aborts origin change without mutating backingMap.
            var outage = true
            val store = SecureConfigStore(
                keyProvider = { if (outage) throw ProviderException("keystore daemon down") else key },
                keyResetter = null,
                backingMap = backingMap,
                storageDir = storageDir,
            )
            val client = DovetGatewayClient(store)

            try {
                client.saveConfig(serverUrl = "https://clip-b.example.com")
                fail("Expected saveConfig to abort when Dovet keys are transiently unreadable")
            } catch (_: IllegalStateException) {
            }
            assertEquals("Failed Dovet save must not mutate stored keys", before, backingMap)

            // Case 2: Partial outage where only the 3rd key (dovet_plugin_auth_code) fails transiently.
            val partialCalls = AtomicInteger(0)
            val partialStore = SecureConfigStore(
                keyProvider = {
                    if (partialCalls.incrementAndGet() == 3) throw ProviderException("keystore daemon down") else key
                },
                keyResetter = null,
                backingMap = backingMap,
                storageDir = storageDir,
            )
            try {
                DovetGatewayClient(partialStore).saveConfig(defaultRoom = "ops")
                fail("Expected saveConfig to abort when any Dovet key is transiently unreadable")
            } catch (_: IllegalStateException) {
            }
            assertEquals("Partial readability failure must not mutate stored keys", before, backingMap)

            // Recovery: stored credentials remain intact and retry performs clean origin-change wipe.
            outage = false
            val preserved = client.getConfig()
            assertEquals("https://clip-a.example.com", preserved.serverUrl)
            assertEquals("auth-origin-a", preserved.authCode)

            val switched = client.saveConfig(serverUrl = "https://clip-b.example.com")
            assertEquals("https://clip-b.example.com", switched.serverUrl)
            assertEquals("", switched.authCode)
            assertEquals("osmat", switched.defaultRoom)
        } finally {
            storageDir.deleteRecursively()
        }
    }

    @Test
    fun getConfig_returnsDefaultsWithoutDeletingCiphertextDuringTransientKeystoreOutage() {
        val key = SecureConfigStore.generateJvmTestKey()
        val backingMap = LinkedHashMap<String, String>()
        val storageDir = Files.createTempDirectory("osmat-dovet-transient-read").toFile()
        try {
            val seedStore = SecureConfigStore(keyProvider = { key }, keyResetter = null, backingMap = backingMap, storageDir = storageDir)
            DovetGatewayClient(seedStore).saveConfig(
                enabled = true,
                serverUrl = "https://clip-a.example.com",
                authCode = "auth-secret-a",
                defaultRoom = "alerts",
            )
            val beforeOutage = backingMap.toMap()

            var outage = true
            val resets = AtomicInteger(0)
            val coldStore = SecureConfigStore(
                keyProvider = { if (outage) throw ProviderException("keystore daemon down") else key },
                keyResetter = { resets.incrementAndGet(); SecureConfigStore.generateJvmTestKey() },
                backingMap = backingMap,
                storageDir = storageDir,
            )
            val client = DovetGatewayClient(coldStore)

            val fallback = client.getConfig()
            assertEquals(0, resets.get())
            assertFalse(fallback.enabled)
            assertEquals("", fallback.serverUrl)
            assertEquals("", fallback.authCode)
            assertEquals("Transient cold read must not mutate backing entries", beforeOutage, backingMap)

            outage = false
            val recovered = client.getConfig()
            assertTrue(recovered.enabled)
            assertEquals("https://clip-a.example.com", recovered.serverUrl)
            assertEquals("auth-secret-a", recovered.authCode)
            assertEquals("alerts", recovered.defaultRoom)
        } finally {
            storageDir.deleteRecursively()
        }
    }

    @Test
    fun saveConfig_wipesAuthCodeBeforeWritingServerUrlOnOriginChangeAndClear() {
        val key = SecureConfigStore.generateJvmTestKey()
        val ops = mutableListOf<String>()
        var failNextServerUrlPut = false
        val recordingMap = object : LinkedHashMap<String, String>() {
            override fun put(key: String, value: String): String? {
                ops.add("put:$key")
                if (failNextServerUrlPut && key == "dovet_plugin_server_url") {
                    failNextServerUrlPut = false
                    throw IllegalStateException("simulated mid-save write failure")
                }
                return super.put(key, value)
            }

            override fun remove(key: String): String? {
                ops.add("remove:$key")
                return super.remove(key)
            }
        }
        val storageDir = Files.createTempDirectory("osmat-dovet-wipe-order").toFile()
        try {
            val store = SecureConfigStore(keyProvider = { key }, keyResetter = null, backingMap = recordingMap, storageDir = storageDir)
            val client = DovetGatewayClient(store)
            client.saveConfig(
                enabled = true,
                serverUrl = "https://clip-a.example.com",
                authCode = "auth-origin-a",
            )

            // 1. Origin change WITH replacement authCode must still remove old auth code BEFORE writing new URL, then write new auth code.
            ops.clear()
            val replaced = client.saveConfig(
                serverUrl = "https://clip-b.example.com",
                authCode = "auth-origin-b",
            )
            assertEquals("https://clip-b.example.com", replaced.serverUrl)
            assertEquals("auth-origin-b", replaced.authCode)
            val removeIdx = ops.indexOf("remove:dovet_plugin_auth_code")
            val putUrlIdx = ops.indexOf("put:dovet_plugin_server_url")
            val putAuthIdx = ops.indexOf("put:dovet_plugin_auth_code")
            assertTrue("Expected remove(KEY_AUTH_CODE) to occur: $ops", removeIdx >= 0)
            assertTrue("Expected put(KEY_SERVER_URL) to occur: $ops", putUrlIdx >= 0)
            assertTrue("Expected put(KEY_AUTH_CODE) to occur: $ops", putAuthIdx >= 0)
            assertTrue("remove(KEY_AUTH_CODE) must precede put(KEY_SERVER_URL): $ops", removeIdx < putUrlIdx)
            assertTrue("put(KEY_SERVER_URL) must precede replacement put(KEY_AUTH_CODE): $ops", putUrlIdx < putAuthIdx)

            // 2. Mid-save failure while writing new serverUrl must leave old authCode already removed.
            failNextServerUrlPut = true
            try {
                client.saveConfig(serverUrl = "https://clip-c.example.com", authCode = "auth-origin-c")
                fail("Expected simulated mid-save failure")
            } catch (_: IllegalStateException) {
            }
            val afterMidFail = client.getConfig()
            assertEquals("https://clip-b.example.com", afterMidFail.serverUrl)
            assertEquals("Old authCode must be wiped before serverUrl write attempt", "", afterMidFail.authCode)

            // 3. Explicit clearAuthCode wipes authCode before writing serverUrl and ignores supplied authCode.
            client.saveConfig(authCode = "auth-before-clear")
            ops.clear()
            val cleared = client.saveConfig(
                serverUrl = "https://clip-b.example.com",
                authCode = "should-be-ignored",
                clearAuthCode = true,
            )
            assertEquals("", cleared.authCode)
            val clearRemoveIdx = ops.indexOf("remove:dovet_plugin_auth_code")
            val clearPutUrlIdx = ops.indexOf("put:dovet_plugin_server_url")
            assertTrue("clearAuthCode must remove KEY_AUTH_CODE before writing KEY_SERVER_URL: $ops", clearRemoveIdx in 0 until clearPutUrlIdx)
            assertFalse("clearAuthCode must not write KEY_AUTH_CODE: $ops", ops.contains("put:dovet_plugin_auth_code"))
        } finally {
            storageDir.deleteRecursively()
        }
    }

    @Test
    fun getConfigAndSaveConfig_serializeOnSecureConfigStoreConfigLock() {
        val key = SecureConfigStore.generateJvmTestKey()
        val store = SecureConfigStore(key)
        val client = DovetGatewayClient(store)
        client.saveConfig(enabled = true, serverUrl = "https://clip-a.example.com", authCode = "auth-a")

        val lockAcquired = CountDownLatch(1)
        val releaseLock = CountDownLatch(1)
        val readEntered = AtomicBoolean(false)
        val readFinished = CountDownLatch(1)

        val holder = Thread {
            store.withConfigLock {
                lockAcquired.countDown()
                releaseLock.await(5, TimeUnit.SECONDS)
            }
        }
        val reader = Thread {
            assertTrue(lockAcquired.await(5, TimeUnit.SECONDS))
            client.getConfig()
            readEntered.set(true)
            readFinished.countDown()
        }

        holder.start()
        reader.start()
        assertTrue(lockAcquired.await(5, TimeUnit.SECONDS))
        assertFalse("getConfig must block while configLock is held", readFinished.await(100, TimeUnit.MILLISECONDS))
        assertFalse(readEntered.get())

        releaseLock.countDown()
        assertTrue("getConfig should complete once configLock is released", readFinished.await(5, TimeUnit.SECONDS))
        holder.join(5000)
        reader.join(5000)
        assertTrue(readEntered.get())
    }
}
