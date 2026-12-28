package dev.tanner.osmat

import dev.tanner.osmat.keepalive.AndroidRunRegistry
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.util.concurrent.Callable
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * Concurrency regression tests for [AndroidRunRegistry.startDetachedRun]:
 * verifies that a lazy [kotlinx.coroutines.Job] is assigned before publishing the entry into
 * `activeRuns`/`activeRunsBySession`, so concurrent aborts or superseding runs always cancel
 * and join the job instead of racing with a delayed `job.start()`.
 *
 * Author: Tanner
 */
class AndroidRunRegistryRegistrationRaceTest {

    @Test
    fun abortSessionRunAndAwaitDuringOnRunStartedPreventsBlockExecutionAndStorageOverlap() {
        val tempRoot = Files.createTempDirectory("osmat-reg-race-abort-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        val sessionId = "s-reg-race-abort"
        store.appendStructuredMessages(
            sessionId = sessionId,
            modelId = "test/m1",
            newMessages = listOf(
                SecureConfigStore.StoredSessionMessage("user", "seed-msg", 1_000L, entryId = "u1"),
            ),
            titleHint = "Abort Race Test",
        )

        val enteredOnRunStarted = CountDownLatch(1)
        val allowOnRunStartedReturn = CountDownLatch(1)
        val wakeAcquired = AtomicBoolean(false)
        val wakeReleased = AtomicBoolean(false)
        val blockExecuted = AtomicBoolean(false)
        val executor = Executors.newSingleThreadExecutor()

        val registry = AndroidRunRegistry(
            onRunStarted = { _, _ ->
                enteredOnRunStarted.countDown()
                allowOnRunStartedReturn.await(5, TimeUnit.SECONDS)
            },
        )
        try {
            val startFuture = executor.submit(
                Callable {
                    registry.startDetachedRun(
                        runId = "run-abort-race-1",
                        sessionId = sessionId,
                        onWakeAcquire = {
                            wakeAcquired.set(true)
                            1L
                        },
                        onWakeRelease = { wakeReleased.set(true) },
                    ) {
                        blockExecuted.set(true)
                        store.appendStructuredMessages(
                            sessionId = sessionId,
                            modelId = "test/m1",
                            newMessages = listOf(
                                SecureConfigStore.StoredSessionMessage("assistant", "leaked-reply", 2_000L, entryId = "a1"),
                            ),
                        )
                    }
                },
            )

            assertTrue("Expected startDetachedRun to reach onRunStarted", enteredOnRunStarted.await(5, TimeUnit.SECONDS))

            // Simulate DELETE /v1/sessions/{id} arriving while startDetachedRun is paused in onRunStarted.
            val aborted = registry.abortSessionRunAndAwait(sessionId, "Session deleted.")
            assertTrue("Expected abortSessionRunAndAwait to find active entry", aborted)
            assertTrue("Expected session delete to succeed", store.deleteSession(sessionId))

            allowOnRunStartedReturn.countDown()
            assertEquals("run-abort-race-1", startFuture.get(5, TimeUnit.SECONDS))

            // Give Dispatchers.IO a moment to surface any mistakenly started coroutine.
            Thread.sleep(120L)

            assertFalse("Cancelled lazy run must never execute block", blockExecuted.get())
            assertFalse("Cancelled lazy run must never acquire wake lock", wakeAcquired.get())
            assertFalse("Cancelled lazy run must never release wake lock", wakeReleased.get())
            assertNull("Deleted session must not be resurrected by cancelled run", store.getSession(sessionId))
            assertTrue("Active runs must be empty after abort", registry.listActiveRuns(sessionId).isEmpty())
        } finally {
            allowOnRunStartedReturn.countDown()
            registry.close()
            executor.shutdownNow()
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun supersedingRunDuringOnRunStartedCancelsPriorLazyJobWithoutOverlap() = runBlocking {
        val tempRoot = Files.createTempDirectory("osmat-reg-race-supersede-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        val sessionId = "s-reg-race-supersede"

        val run1EnteredOnRunStarted = CountDownLatch(1)
        val allowRun1OnRunStartedReturn = CountDownLatch(1)
        val run1BlockExecuted = AtomicBoolean(false)
        val run1WakeAcquired = AtomicBoolean(false)
        val run2Completed = CountDownLatch(1)
        val activeConcurrency = AtomicInteger(0)
        val maxConcurrency = AtomicInteger(0)
        val executor = Executors.newSingleThreadExecutor()

        val registry = AndroidRunRegistry(
            onRunStarted = { runId, _ ->
                if (runId == "run-sup-race-1") {
                    run1EnteredOnRunStarted.countDown()
                    allowRun1OnRunStartedReturn.await(5, TimeUnit.SECONDS)
                }
            },
        )
        try {
            val run1Future = executor.submit(
                Callable {
                    registry.startDetachedRun(
                        runId = "run-sup-race-1",
                        sessionId = sessionId,
                        onWakeAcquire = {
                            run1WakeAcquired.set(true)
                            1L
                        },
                    ) {
                        val current = activeConcurrency.incrementAndGet()
                        maxConcurrency.accumulateAndGet(current, ::maxOf)
                        try {
                            run1BlockExecuted.set(true)
                            store.appendStructuredMessages(
                                sessionId = sessionId,
                                modelId = "test/m1",
                                newMessages = listOf(
                                    SecureConfigStore.StoredSessionMessage("assistant", "stale-run-1", 1_000L, entryId = "a1"),
                                ),
                            )
                        } finally {
                            activeConcurrency.decrementAndGet()
                        }
                    }
                },
            )

            assertTrue("Expected run 1 to pause in onRunStarted", run1EnteredOnRunStarted.await(5, TimeUnit.SECONDS))

            // Supersede run 1 while it is still paused in onRunStarted.
            registry.startDetachedRun(
                runId = "run-sup-race-2",
                sessionId = sessionId,
            ) { handle ->
                val current = activeConcurrency.incrementAndGet()
                maxConcurrency.accumulateAndGet(current, ::maxOf)
                try {
                    store.appendStructuredMessages(
                        sessionId = sessionId,
                        modelId = "test/m1",
                        newMessages = listOf(
                            SecureConfigStore.StoredSessionMessage("assistant", "fresh-run-2", 2_000L, entryId = "a2"),
                        ),
                    )
                    handle.publishEvent("run_done", """{"type":"run_done","ok":true}""")
                    run2Completed.countDown()
                } finally {
                    activeConcurrency.decrementAndGet()
                }
            }

            allowRun1OnRunStartedReturn.countDown()
            assertEquals("run-sup-race-1", run1Future.get(5, TimeUnit.SECONDS))
            assertTrue("Expected superseding run 2 to complete", run2Completed.await(5, TimeUnit.SECONDS))

            waitUntil(3_000L) { registry.listActiveRuns(sessionId).isEmpty() }

            assertFalse("Superseded run 1 must never execute block", run1BlockExecuted.get())
            assertFalse("Superseded run 1 must never acquire wake lock", run1WakeAcquired.get())
            assertEquals("Runs for the same session must never overlap", 1, maxConcurrency.get())
            val saved = store.getSession(sessionId)
            assertEquals(listOf("fresh-run-2"), saved?.messages?.map { it.content })
        } finally {
            allowRun1OnRunStartedReturn.countDown()
            registry.close()
            executor.shutdownNow()
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun startDetachedRunOnClosedRegistryCleansUpWithoutExecutingBlockOrOnRunStarted() {
        val startedCalls = CopyOnWriteArrayList<String>()
        val finishedCalls = CopyOnWriteArrayList<String>()
        val blockExecuted = AtomicBoolean(false)

        val registry = AndroidRunRegistry(
            onRunStarted = { runId, _ -> startedCalls.add(runId) },
            onRunFinished = { runId -> finishedCalls.add(runId) },
        )
        registry.close()

        val runId = registry.startDetachedRun(
            runId = "run-after-close",
            sessionId = "s-closed",
        ) {
            blockExecuted.set(true)
        }

        assertEquals("run-after-close", runId)
        assertFalse("Closed registry must never execute block", blockExecuted.get())
        assertTrue("Closed registry must not emit onRunStarted", startedCalls.isEmpty())
        assertEquals(listOf("run-after-close"), finishedCalls.toList())
        assertTrue("Closed registry must not leave active runs behind", registry.listActiveRuns().isEmpty())
    }

    @Test
    fun normalRunPreservesCallbackOrderStartedBeforeEventAndFinished() = runBlocking {
        val lifecycle = CopyOnWriteArrayList<String>()
        val finishedLatch = CountDownLatch(1)

        val registry = AndroidRunRegistry(
            onRunStarted = { runId, _ -> lifecycle.add("started:$runId") },
            onRunEvent = { runId, event, _ -> lifecycle.add("event:$runId:$event") },
            onRunFinished = { runId ->
                lifecycle.add("finished:$runId")
                finishedLatch.countDown()
            },
        )
        try {
            registry.startDetachedRun(runId = "run-order-1", sessionId = "s-order") { handle ->
                handle.publishEvent("run_start", """{"type":"run_start"}""")
                handle.publishEvent("run_done", """{"type":"run_done","ok":true}""")
            }
            assertTrue("Expected run to finish", finishedLatch.await(5, TimeUnit.SECONDS))
            assertEquals(
                listOf(
                    "started:run-order-1",
                    "event:run-order-1:run_start",
                    "event:run-order-1:run_done",
                    "finished:run-order-1",
                ),
                lifecycle.toList(),
            )
        } finally {
            registry.close()
        }
    }

    private suspend fun waitUntil(timeoutMs: Long, predicate: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (predicate()) return
            delay(20L)
        }
    }
}
