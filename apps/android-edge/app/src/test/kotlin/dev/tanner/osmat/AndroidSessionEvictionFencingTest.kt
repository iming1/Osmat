package dev.tanner.osmat

import dev.tanner.osmat.keepalive.AndroidRunRegistry
import dev.tanner.osmat.keepalive.OnDeviceAgentRunner
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import dev.tanner.osmat.security.SecureConfigStore.StoredSessionMessage
import dev.tanner.osmat.security.SecureConfigStore.StoredSessionRecord
import dev.tanner.osmat.security.SessionAppendResult
import dev.tanner.osmat.security.SessionDiskStore
import dev.tanner.osmat.security.SessionStoreSupport
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Regression suite for session mutation epoch fencing during MAX_SESSIONS capacity eviction:
 * 1. Capacity eviction at MAX_SESSIONS bumps the evicted session's epoch and fences late
 *    `appendStructuredMessages` calls while preserving epochs of retained sessions.
 * 2. An active `OnDeviceAgentRunner` flush after its session is evicted at MAX_SESSIONS is
 *    fenced and cannot resurrect the evicted session in memory or on disk.
 * 3. Failed evictions in `unpersistedFailures` keep their sessions in `sessionsSnapshot`
 *    without bumping their epochs, while successful evictions in the same commit still bump.
 *
 * Author: Tanner
 */
class AndroidSessionEvictionFencingTest {

    private fun sampleSession(id: String, updatedAt: Long, text: String = "seed-$id"): StoredSessionRecord =
        StoredSessionRecord(
            id = id,
            title = "Session $id",
            modelId = "test/m1",
            createdAt = updatedAt - 10L,
            updatedAt = updatedAt,
            messages = listOf(
                StoredSessionMessage(role = "user", content = text, timestampMs = updatedAt, entryId = "e_$id"),
            ),
        )

    private fun waitUntil(timeoutMs: Long, predicate: () -> Boolean) {
        val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs)
        while (System.nanoTime() < deadline) {
            if (predicate()) return
            Thread.sleep(15L)
        }
        assertTrue("Condition not met within ${timeoutMs}ms", predicate())
    }

    @Test
    fun capacityEvictionBumpsEpochAndFencesLateAppendWhileRetainedKeepEpoch() {
        val tempRoot = Files.createTempDirectory("osmat-evict-fence-").toFile()
        val storageDir = File(tempRoot, "store")
        val key = SecureConfigStore.generateJvmTestKey()
        try {
            val store = SecureConfigStore(key, storageDir = storageDir)
            for (i in 1..SessionStoreSupport.MAX_SESSIONS) {
                store.upsertSession(sampleSession("sess_$i", i * 1_000L))
            }
            assertEquals(SessionStoreSupport.MAX_SESSIONS, store.listSessions().size)

            val oldestEpoch = store.getSessionEpoch("sess_1")
            val retainedEpoch = store.getSessionEpoch("sess_2")

            // Inserting a 51st newer session evicts sess_1 at MAX_SESSIONS.
            store.upsertSession(sampleSession("sess_new", (SessionStoreSupport.MAX_SESSIONS + 1) * 1_000L))

            assertNull("Evicted session must be removed from memory", store.getSession("sess_1"))
            assertEquals("Evicted session epoch must be bumped", oldestEpoch + 1L, store.getSessionEpoch("sess_1"))
            assertEquals("Retained session epoch must remain unchanged", retainedEpoch, store.getSessionEpoch("sess_2"))

            val fenced = store.appendStructuredMessages(
                sessionId = "sess_1",
                modelId = "test/m1",
                newMessages = listOf(
                    StoredSessionMessage("assistant", "late-flush", 999_000L, entryId = "late_1"),
                ),
                expectedEpoch = oldestEpoch,
            )
            assertEquals(SessionAppendResult.Fenced(oldestEpoch, oldestEpoch + 1L), fenced)
            assertNull("Fenced append must not resurrect evicted session in memory", store.getSession("sess_1"))
            assertNull(
                "Fenced append must not resurrect evicted session on disk",
                SecureConfigStore(key, storageDir = storageDir).getSession("sess_1"),
            )

            // Retained session still accepts appends with its original epoch.
            val appended = store.appendStructuredMessages(
                sessionId = "sess_2",
                modelId = "test/m1",
                newMessages = listOf(
                    StoredSessionMessage("assistant", "still-valid", 999_001L, entryId = "keep_2"),
                ),
                expectedEpoch = retainedEpoch,
            )
            assertTrue("Retained session append should succeed", appended is SessionAppendResult.Appended)

            // Subsequent deleteSession on the already-evicted ID monotonically bumps epoch without error.
            assertFalse(store.deleteSession("sess_1"))
            assertEquals(oldestEpoch + 2L, store.getSessionEpoch("sess_1"))
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun activeRunnerFlushAfterCapacityEvictionIsFencedAndDoesNotResurrectSession() = runBlocking {
        val tempRoot = Files.createTempDirectory("osmat-evict-runner-").toFile()
        val storageDir = File(tempRoot, "store")
        val key = SecureConfigStore.generateJvmTestKey()
        val store = SecureConfigStore(key, storageDir = storageDir)
        store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:9", defaultModel = "test/m1")
        val posix = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws"))

        // Seed 50 sessions where s-evict-active is the oldest unpinned session.
        store.upsertSession(sampleSession("s-evict-active", 1_000L, "initial-seed"))
        for (i in 2..SessionStoreSupport.MAX_SESSIONS) {
            store.upsertSession(sampleSession("s-fill-$i", i * 1_000L))
        }
        assertEquals(SessionStoreSupport.MAX_SESSIONS, store.listSessions().size)
        val initialEpoch = store.getSessionEpoch("s-evict-active")

        val turnStarted = CountDownLatch(1)
        val allowFinish = CountDownLatch(1)
        val wire = object : PhoneDirectWireClient() {
            override fun streamAgentTurn(
                request: AgentWireRequest,
                onThinkingDelta: (String) -> Unit,
                onTextDelta: (String) -> Unit,
            ): AgentWireOutcome {
                turnStarted.countDown()
                allowFinish.await(5, TimeUnit.SECONDS)
                onTextDelta("late-assistant-reply")
                return AgentWireOutcome(
                    ok = true,
                    statusCode = 200,
                    protocol = request.protocol,
                    text = "late-assistant-reply",
                )
            }
        }
        val runner = OnDeviceAgentRunner(null, wire, store, posix, null, null)
        val registry = AndroidRunRegistry()
        try {
            registry.startDetachedRun("run-evict-1", "s-evict-active") { handle ->
                val control = OnDeviceAgentRunner.AgentRunControl(isCancelled = { handle.isCancelled() })
                runner.runStreaming(
                    OnDeviceAgentRunner.AgentRunParams(
                        runId = "run-evict-1",
                        sessionId = "s-evict-active",
                        prompt = "in-flight-prompt",
                        enableApprovals = false,
                        initialSessionEpoch = initialEpoch,
                    ),
                    control,
                ) { event, data -> handle.publishEvent(event, data) }
            }
            assertTrue("Expected runner to enter wire turn", turnStarted.await(5, TimeUnit.SECONDS))

            // Evict s-evict-active via capacity cap while the runner is active.
            store.upsertSession(sampleSession("s-trigger-evict", (SessionStoreSupport.MAX_SESSIONS + 10) * 1_000L))
            assertNull("Evicted session should be absent from memory", store.getSession("s-evict-active"))
            assertEquals(initialEpoch + 1L, store.getSessionEpoch("s-evict-active"))

            // Allow wire turn to finish and attempt flushPersistedMessages.
            allowFinish.countDown()
            waitUntil(5_000L) { registry.listActiveRuns("s-evict-active").isEmpty() }

            assertNull(
                "Late runner flush must not resurrect evicted session in memory",
                store.getSession("s-evict-active"),
            )
            assertNull(
                "Late runner flush must not resurrect evicted session on disk",
                SecureConfigStore(key, storageDir = storageDir).getSession("s-evict-active"),
            )
            assertNotNull(store.getSession("s-trigger-evict"))
        } finally {
            allowFinish.countDown()
            registry.close()
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun unpersistedEvictionFailureDoesNotBumpEpochForRestoredSessionWhileSuccessfulEvictionStillBumps() {
        val tempRoot = Files.createTempDirectory("osmat-evict-fail-").toFile()
        val storageDir = File(tempRoot, "store")
        val key = SecureConfigStore.generateJvmTestKey()
        val blockedFileName = SessionDiskStore.sessionFileName("sess_1")
        var blockDeletes = false
        try {
            val store = SecureConfigStore(
                secretKey = key,
                backingMap = LinkedHashMap(),
                storageDir = storageDir,
                sessionDiskStoreFactory = { dir, j ->
                    SessionDiskStore(
                        storageDir = dir,
                        json = j,
                        deleteFile = { file ->
                            if (blockDeletes && file.name == blockedFileName) {
                                false
                            } else {
                                Files.deleteIfExists(file.toPath())
                            }
                        },
                    )
                },
            )

            for (i in 1..SessionStoreSupport.MAX_SESSIONS) {
                store.upsertSession(sampleSession("sess_$i", i * 1_000L))
            }
            val epoch1 = store.getSessionEpoch("sess_1")
            val epoch2 = store.getSessionEpoch("sess_2")
            val epoch3 = store.getSessionEpoch("sess_3")

            // Block deletion of sess_1 AND obstruct sessions-pending-evictions.json.tmp so
            // evictSessions returns sess_1 in unpersistedFailures.
            blockDeletes = true
            val blockingPendingTmp = File(storageDir, "${SessionDiskStore.PENDING_EVICTIONS_FILE}.tmp")
            assertTrue(blockingPendingTmp.mkdirs())

            var firstError: IOException? = null
            try {
                store.upsertSession(sampleSession("sess_51", 51_000L))
            } catch (err: IOException) {
                firstError = err
            }
            assertNotNull("Expected IOException when eviction failure cannot be persisted", firstError)
            assertNotNull("Restored unpersisted-failure session must remain in memory", store.getSession("sess_1"))
            assertEquals("Restored session epoch must not be bumped", epoch1, store.getSessionEpoch("sess_1"))
            assertEquals("Retained session epoch must remain unchanged", epoch2, store.getSessionEpoch("sess_2"))

            // Snapshot now holds 51 sessions (sess_1 restored + 50 others). Adding sess_52 evicts
            // both sess_1 (still fails) and sess_2 (deletes cleanly). Only sess_2 should be bumped.
            var secondError: IOException? = null
            try {
                store.upsertSession(sampleSession("sess_52", 52_000L))
            } catch (err: IOException) {
                secondError = err
            }
            assertNotNull("Expected IOException for partial unpersisted eviction failure", secondError)
            assertNotNull("sess_1 remains restored in memory", store.getSession("sess_1"))
            assertNull("sess_2 was evicted from memory", store.getSession("sess_2"))
            assertEquals("sess_1 epoch must still be unbumped", epoch1, store.getSessionEpoch("sess_1"))
            assertEquals("sess_2 epoch must be bumped on successful eviction", epoch2 + 1L, store.getSessionEpoch("sess_2"))
            assertEquals("sess_3 epoch must remain unchanged", epoch3, store.getSessionEpoch("sess_3"))

            // Fenced append for sess_2 is rejected; append for restored sess_1 with original epoch succeeds
            // once the disk obstruction is cleared.
            val fenced2 = store.appendStructuredMessages(
                sessionId = "sess_2",
                modelId = "test/m1",
                newMessages = listOf(StoredSessionMessage("assistant", "late-2", 90_000L, entryId = "late_2")),
                expectedEpoch = epoch2,
            )
            assertEquals(SessionAppendResult.Fenced(epoch2, epoch2 + 1L), fenced2)

            blockDeletes = false
            assertTrue(blockingPendingTmp.delete())
            val appended1 = store.appendStructuredMessages(
                sessionId = "sess_1",
                modelId = "test/m1",
                newMessages = listOf(StoredSessionMessage("assistant", "still-alive-1", 90_001L, entryId = "alive_1")),
                expectedEpoch = epoch1,
            )
            assertTrue("Restored session should not be falsely fenced", appended1 is SessionAppendResult.Appended)
        } finally {
            tempRoot.deleteRecursively()
        }
    }
}
