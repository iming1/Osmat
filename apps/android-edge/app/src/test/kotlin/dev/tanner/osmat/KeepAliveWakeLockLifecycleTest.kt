package dev.tanner.osmat

import dev.tanner.osmat.keepalive.AndroidRunRegistry
import dev.tanner.osmat.keepalive.OsmatKeepAliveService
import dev.tanner.osmat.keepalive.TaskWakeLockCoordinator
import kotlinx.serialization.json.buildJsonObject
import org.junit.Test
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * Pure JVM unit tests for [TaskWakeLockCoordinator] and [AndroidRunRegistry] wake-lock lifecycle:
 * pause release on `awaitApproval`, fresh 10-minute re-acquire on `resolveApproval`,
 * no double-release on abort/supersede while parked, concurrent sessions, and generation guard.
 *
 * Author: Tanner
 */
class KeepAliveWakeLockLifecycleTest {

    private class FakeWakeLockBackend {
        val held = AtomicBoolean(false)
        val acquireTimeouts = Collections.synchronizedList(mutableListOf<Long>())
        val releaseCount = AtomicInteger(0)
        val events = Collections.synchronizedList(mutableListOf<String>())

        fun createCoordinator(): TaskWakeLockCoordinator = TaskWakeLockCoordinator(
            maxTimeoutMs = OsmatKeepAliveService.MAX_WAKE_LOCK_TIMEOUT_MS,
            onAcquireUnderlying = { timeoutMs ->
                held.set(true)
                acquireTimeouts.add(timeoutMs)
                events.add("wake_acquire:$timeoutMs")
            },
            onReleaseUnderlying = {
                held.set(false)
                releaseCount.incrementAndGet()
                events.add("wake_release")
            },
        )
    }

    @Test
    fun `detached run releases wake lock during awaitApproval and re-acquires fresh 10m lock before approve resumes`() {
        val backend = FakeWakeLockBackend()
        val coordinator = backend.createCoordinator()
        val parked = CountDownLatch(1)
        val finished = CountDownLatch(1)
        val approvalIdRef = AtomicReference<String?>(null)
        val heldOnResume = AtomicBoolean(false)
        val activeLeasesOnResume = AtomicInteger(-1)
        val decisionApproved = AtomicBoolean(false)

        val registry = AndroidRunRegistry(
            onRunEvent = { _, event, _ ->
                if (event == "approval_needed") {
                    backend.events.add("event:approval_needed")
                }
            },
            onRunFinished = { finished.countDown() },
        )
        try {
            registry.startDetachedRun(
                runId = "run-approve",
                sessionId = "sess-approve",
                onWakeAcquire = { coordinator.acquire() },
                onWakeRelease = { lease ->
                    coordinator.release(lease)
                    if (approvalIdRef.get() != null && !heldOnResume.get()) {
                        parked.countDown()
                    }
                },
            ) { handle ->
                val decision = handle.awaitApproval(
                    turn = 1,
                    toolCallId = "tc-1",
                    toolName = "run_shell",
                    input = buildJsonObject {},
                    code = "SHELL_EXEC",
                    reason = "Run command",
                    risk = "high",
                    onInlineNotify = { approvalId, _ ->
                        approvalIdRef.set(approvalId)
                        backend.events.add("inline_notify")
                    },
                )
                heldOnResume.set(backend.held.get())
                activeLeasesOnResume.set(coordinator.activeLeaseCount)
                decisionApproved.set(decision.approved)
            }

            assertTrue(parked.await(5, TimeUnit.SECONDS), "Run should release wake lock when parked in awaitApproval")
            assertFalse(backend.held.get(), "Underlying wake lock must be released while parked")
            assertEquals(0, coordinator.activeLeaseCount)

            val approvalId = requireNotNull(approvalIdRef.get())
            val resolved = registry.resolveApproval(approvalId, approved = true)
            assertTrue(resolved.found)

            assertTrue(finished.await(5, TimeUnit.SECONDS), "Run should complete after approval")
            assertTrue(decisionApproved.get())
            assertTrue(heldOnResume.get(), "Fresh wake lock must already be held when coroutine resumes")
            assertEquals(1, activeLeasesOnResume.get())
            assertFalse(backend.held.get(), "Wake lock must be released after run finishes")
            assertEquals(0, coordinator.activeLeaseCount)
            assertEquals(
                listOf(
                    "wake_acquire:${OsmatKeepAliveService.MAX_WAKE_LOCK_TIMEOUT_MS}",
                    "event:approval_needed",
                    "inline_notify",
                    "wake_release",
                    "wake_acquire:${OsmatKeepAliveService.MAX_WAKE_LOCK_TIMEOUT_MS}",
                    "wake_release",
                ),
                backend.events.toList(),
            )
        } finally {
            registry.close()
        }
    }

    @Test
    fun `resolveApproval deny also re-acquires fresh bounded wake lock before resuming coroutine`() {
        val backend = FakeWakeLockBackend()
        val coordinator = backend.createCoordinator()
        val parked = CountDownLatch(1)
        val finished = CountDownLatch(1)
        val approvalIdRef = AtomicReference<String?>(null)
        val heldOnResume = AtomicBoolean(false)
        val decisionApproved = AtomicBoolean(true)

        val registry = AndroidRunRegistry(onRunFinished = { finished.countDown() })
        try {
            registry.startDetachedRun(
                runId = "run-deny",
                sessionId = "sess-deny",
                onWakeAcquire = { coordinator.acquire() },
                onWakeRelease = { lease ->
                    coordinator.release(lease)
                    if (approvalIdRef.get() != null) parked.countDown()
                },
            ) { handle ->
                val decision = handle.awaitApproval(
                    turn = 1,
                    toolCallId = "tc-deny",
                    toolName = "run_shell",
                    input = buildJsonObject {},
                    code = "SHELL_EXEC",
                    reason = "Denied command",
                    risk = "high",
                    onInlineNotify = { approvalId, _ -> approvalIdRef.set(approvalId) },
                )
                heldOnResume.set(backend.held.get())
                decisionApproved.set(decision.approved)
            }

            assertTrue(parked.await(5, TimeUnit.SECONDS))
            assertFalse(backend.held.get())

            val resolved = registry.resolveApproval(requireNotNull(approvalIdRef.get()), approved = false, reason = "Nope")
            assertTrue(resolved.found)

            assertTrue(finished.await(5, TimeUnit.SECONDS))
            assertFalse(decisionApproved.get())
            assertTrue(heldOnResume.get(), "Deny path must also re-acquire wake lock before coroutine resumes")
            assertEquals(2, backend.acquireTimeouts.size)
            assertEquals(2, backend.releaseCount.get())
            assertEquals(0, coordinator.activeLeaseCount)
        } finally {
            registry.close()
        }
    }

    @Test
    fun `aborting run while parked in awaitApproval does not double-release or disturb concurrent run`() {
        val backend = FakeWakeLockBackend()
        val coordinator = backend.createCoordinator()
        val runAParked = CountDownLatch(1)
        val runAFinished = CountDownLatch(1)
        val runBStarted = CountDownLatch(1)
        val runBReleaseGate = CountDownLatch(1)
        val runBFinished = CountDownLatch(1)
        val runAReleaseCalls = AtomicInteger(0)

        val registry = AndroidRunRegistry(
            onRunFinished = { runId ->
                if (runId == "run-A") runAFinished.countDown()
                if (runId == "run-B") runBFinished.countDown()
            },
        )
        try {
            registry.startDetachedRun(
                runId = "run-A",
                sessionId = "sess-A",
                onWakeAcquire = { coordinator.acquire() },
                onWakeRelease = { lease ->
                    runAReleaseCalls.incrementAndGet()
                    coordinator.release(lease)
                    runAParked.countDown()
                },
            ) { handle ->
                handle.awaitApproval(
                    turn = 1,
                    toolCallId = "tc-a",
                    toolName = "run_shell",
                    input = buildJsonObject {},
                    code = "SHELL_EXEC",
                    reason = "Wait forever",
                    risk = "high",
                )
            }

            assertTrue(runAParked.await(5, TimeUnit.SECONDS))
            assertEquals(0, coordinator.activeLeaseCount)
            assertFalse(backend.held.get())

            registry.startDetachedRun(
                runId = "run-B",
                sessionId = "sess-B",
                onWakeAcquire = { coordinator.acquire() },
                onWakeRelease = { lease -> coordinator.release(lease) },
            ) {
                runBStarted.countDown()
                assertTrue(runBReleaseGate.await(5, TimeUnit.SECONDS))
            }

            assertTrue(runBStarted.await(5, TimeUnit.SECONDS))
            assertEquals(1, coordinator.activeLeaseCount)
            assertTrue(backend.held.get())

            val (aborted, _) = registry.abortRun("run-A")
            assertTrue(aborted)
            assertTrue(runAFinished.await(5, TimeUnit.SECONDS))

            assertEquals(1, runAReleaseCalls.get(), "Aborted parked run must not double-release wake lock")
            assertEquals(1, coordinator.activeLeaseCount, "Concurrent run B lease must remain untouched")
            assertTrue(backend.held.get(), "Concurrent run B wake lock must remain held")

            runBReleaseGate.countDown()
            assertTrue(runBFinished.await(5, TimeUnit.SECONDS))
            assertEquals(0, coordinator.activeLeaseCount)
            assertFalse(backend.held.get())
        } finally {
            registry.close()
        }
    }

    @Test
    fun `concurrent runs keep underlying wake lock held until all executing runs pause or finish`() {
        val backend = FakeWakeLockBackend()
        val coordinator = backend.createCoordinator()
        val bothAcquired = CountDownLatch(2)
        val runAParked = CountDownLatch(1)
        val runBFinishGate = CountDownLatch(1)
        val runBFinished = CountDownLatch(1)
        val runAFinished = CountDownLatch(1)
        val runAApprovalId = AtomicReference<String?>(null)

        val registry = AndroidRunRegistry(
            onRunFinished = { runId ->
                if (runId == "run-A") runAFinished.countDown()
                if (runId == "run-B") runBFinished.countDown()
            },
        )
        try {
            registry.startDetachedRun(
                runId = "run-A",
                sessionId = "sess-A",
                onWakeAcquire = {
                    coordinator.acquire().also { bothAcquired.countDown() }
                },
                onWakeRelease = { lease ->
                    coordinator.release(lease)
                    if (runAApprovalId.get() != null) runAParked.countDown()
                },
            ) { handle ->
                assertTrue(bothAcquired.await(5, TimeUnit.SECONDS))
                handle.awaitApproval(
                    turn = 1,
                    toolCallId = "tc-concurrent",
                    toolName = "run_shell",
                    input = buildJsonObject {},
                    code = "SHELL_EXEC",
                    reason = "Pause A while B runs",
                    risk = "high",
                    onInlineNotify = { approvalId, _ -> runAApprovalId.set(approvalId) },
                )
            }

            registry.startDetachedRun(
                runId = "run-B",
                sessionId = "sess-B",
                onWakeAcquire = {
                    coordinator.acquire().also { bothAcquired.countDown() }
                },
                onWakeRelease = { lease -> coordinator.release(lease) },
            ) {
                assertTrue(runBFinishGate.await(5, TimeUnit.SECONDS))
            }

            assertTrue(runAParked.await(5, TimeUnit.SECONDS))
            assertEquals(1, coordinator.activeLeaseCount)
            assertTrue(backend.held.get(), "Underlying wake lock must remain held while run B is still executing")
            assertEquals(0, backend.releaseCount.get())

            runBFinishGate.countDown()
            assertTrue(runBFinished.await(5, TimeUnit.SECONDS))
            assertEquals(0, coordinator.activeLeaseCount)
            assertFalse(backend.held.get(), "Underlying wake lock must release once run B finishes and only parked run A remains")
            assertEquals(1, backend.releaseCount.get())

            assertTrue(registry.resolveApproval(requireNotNull(runAApprovalId.get()), approved = true).found)
            assertTrue(runAFinished.await(5, TimeUnit.SECONDS))
            assertEquals(0, coordinator.activeLeaseCount)
            assertFalse(backend.held.get())
            assertEquals(2, backend.releaseCount.get())
        } finally {
            registry.close()
        }
    }

    @Test
    fun `forceReleaseAll invalidates prior lease tokens so stale releases cannot underflow or drop newer lock`() {
        val backend = FakeWakeLockBackend()
        val coordinator = backend.createCoordinator()

        val staleLease1 = coordinator.acquire()
        val staleLease2 = coordinator.acquire()
        assertEquals(1L, coordinator.currentGeneration)
        assertEquals(2, coordinator.activeLeaseCount)
        assertTrue(backend.held.get())

        val nextGen = coordinator.forceReleaseAll()
        assertEquals(2L, nextGen)
        assertEquals(2L, coordinator.currentGeneration)
        assertEquals(0, coordinator.activeLeaseCount)
        assertFalse(backend.held.get())
        assertEquals(1, backend.releaseCount.get())

        val freshLease = coordinator.acquire()
        assertEquals(1, coordinator.activeLeaseCount)
        assertTrue(backend.held.get())

        // Stale finally releases from pre-timeout runs must be no-ops.
        assertFalse(coordinator.release(staleLease1))
        assertFalse(coordinator.release(staleLease2))
        assertFalse(coordinator.release(0L))
        assertFalse(coordinator.release(-5L))
        assertEquals(1, coordinator.activeLeaseCount)
        assertTrue(backend.held.get(), "Newer run's wake lock must not be released by stale tokens")
        assertEquals(1, backend.releaseCount.get())

        // Releasing the fresh lease releases the underlying wake lock cleanly.
        assertTrue(coordinator.release(freshLease))
        assertFalse(coordinator.release(freshLease), "Second release of the same lease must be a no-op")
        assertEquals(0, coordinator.activeLeaseCount)
        assertFalse(backend.held.get())
        assertEquals(2, backend.releaseCount.get())
    }

    @Test
    fun `fast resolveApproval during onInlineNotify refreshes wake lock without leaking or dropping lease`() {
        val backend = FakeWakeLockBackend()
        val coordinator = backend.createCoordinator()
        val finished = CountDownLatch(1)
        val heldOnResume = AtomicBoolean(false)
        val activeLeasesOnResume = AtomicInteger(-1)

        val registry = AndroidRunRegistry(onRunFinished = { finished.countDown() })
        try {
            registry.startDetachedRun(
                runId = "run-fast-resolve",
                sessionId = "sess-fast-resolve",
                onWakeAcquire = { coordinator.acquire() },
                onWakeRelease = { lease -> coordinator.release(lease) },
            ) { handle ->
                val decision = handle.awaitApproval(
                    turn = 1,
                    toolCallId = "tc-fast",
                    toolName = "run_shell",
                    input = buildJsonObject {},
                    code = "SHELL_EXEC",
                    reason = "Immediate approval",
                    risk = "medium",
                    onInlineNotify = { approvalId, _ ->
                        // Resolve before awaitApproval reaches its pre-suspend release step.
                        assertTrue(registry.resolveApproval(approvalId, approved = true).found)
                    },
                )
                assertTrue(decision.approved)
                heldOnResume.set(backend.held.get())
                activeLeasesOnResume.set(coordinator.activeLeaseCount)
            }

            assertTrue(finished.await(5, TimeUnit.SECONDS))
            assertTrue(heldOnResume.get(), "Wake lock must stay held when approval resolved before suspend")
            assertEquals(1, activeLeasesOnResume.get(), "Previous lease must be swapped out cleanly without leak")
            assertEquals(0, coordinator.activeLeaseCount)
            assertFalse(backend.held.get())
        } finally {
            registry.close()
        }
    }

    @Test
    fun `TaskWakeLockCoordinator clamps timeout bounds between 1s and 10m`() {
        val backend = FakeWakeLockBackend()
        val coordinator = backend.createCoordinator()

        val l1 = coordinator.acquire(100L)
        val l2 = coordinator.acquire(OsmatKeepAliveService.MAX_WAKE_LOCK_TIMEOUT_MS * 3)
        assertEquals(
            listOf(1_000L, OsmatKeepAliveService.MAX_WAKE_LOCK_TIMEOUT_MS),
            backend.acquireTimeouts.toList(),
        )
        assertTrue(coordinator.release(l1))
        assertTrue(coordinator.release(l2))
        assertEquals(0, coordinator.activeLeaseCount)
    }
}
