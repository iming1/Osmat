package dev.tanner.osmat

import dev.tanner.osmat.keepalive.CODEX_PREVIEW_LIFETIME_MS
import dev.tanner.osmat.keepalive.DesktopPreviewExpiryTracker
import dev.tanner.osmat.keepalive.OsmatWorkOverlayManager
import dev.tanner.osmat.keepalive.RemoteWork
import dev.tanner.osmat.keepalive.RemoteWorkMonitor
import dev.tanner.osmat.keepalive.computeRunnerLatestActivityMs
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * Clock-isolation regression tests for [RemoteWorkMonitor] and [DesktopPreviewExpiryTracker].
 * Verifies runner-clock and monotonic client-clock isolation under +/-45 minute wall-clock skew.
 * Author: Tanner
 */
class RemoteWorkMonitorClockIsolationTest {

    private val previewTask = RemoteWork(
        runnerId = "pc-1",
        hubSessionId = "hub-1",
        startedAtMs = 1_700_000_000_000L,
        state = "running",
        desktopSessionId = "codex-native-1",
    )

    private val previewSnapshot =
        """{"sessions":[{"runner_id":"pc-1","hub_session_id":"hub-1","execution_state":"running"}]}"""

    @Test
    fun `active Codex preview stays running when Android wall clock is 45 minutes ahead of desktop`() {
        val desktopActivityMs = System.currentTimeMillis() - 45 * 60_000L
        var elapsedMs = 10_000L
        val tracker = DesktopPreviewExpiryTracker { elapsedMs }
        fun poll(activityMs: Long) = RemoteWorkMonitor.reconcile(
            requested = mapOf(previewTask.key to previewTask),
            payload = previewSnapshot,
            previewExpiryTracker = tracker,
        ) {
            """{"hello":{"discovery":{"candidates":[{"provider_session_id":"codex-native-1","provider":"codex",
                "execution_state":"running","desktop_active":true,"last_activity_at_ms":$activityMs}]}}}"""
        }

        // First poll: desktop timestamp is 45 min behind Android wall clock, must NOT falsely expire
        assertTrue(poll(desktopActivityMs).isEmpty())

        // Still active 29 minutes later on local monotonic clock
        elapsedMs += CODEX_PREVIEW_LIFETIME_MS - 60_000L
        assertTrue(poll(desktopActivityMs).isEmpty())

        // Remote activity advances by 5 seconds -> resets client observation window
        elapsedMs += 2 * 60_000L
        assertTrue(poll(desktopActivityMs + 5_000L).isEmpty())
    }

    @Test
    fun `idle Codex preview expires via runner-latest delta including nested subagents when Android clock is 45 minutes behind`() {
        val futureDesktopBaseMs = System.currentTimeMillis() + 45 * 60_000L
        val stalePreviewMs = futureDesktopBaseMs - CODEX_PREVIEW_LIFETIME_MS
        var elapsedMs = 5_000L
        val tracker = DesktopPreviewExpiryTracker { elapsedMs }

        val helloWithSubagent = """{"hello":{"discovery":{"candidates":[
            {"provider_session_id":"codex-native-1","provider":"codex","execution_state":"running",
                "desktop_active":true,"last_activity_at_ms":$stalePreviewMs},
            {"provider_session_id":"codex-other","provider":"codex","execution_state":"idle",
                "desktop_active":false,"last_activity_at_ms":${stalePreviewMs + 60_000L},
                "subagents":[{"provider_session_id":"sub-1","last_activity_at_ms":$futureDesktopBaseMs}]}
        ]}}}"""

        val helloObj = (Json.parseToJsonElement(helloWithSubagent) as JsonObject)["hello"] as JsonObject
        assertEquals(futureDesktopBaseMs, computeRunnerLatestActivityMs(helloObj))

        val expired = RemoteWorkMonitor.reconcile(
            requested = mapOf(previewTask.key to previewTask),
            payload = previewSnapshot,
            previewExpiryTracker = tracker,
        ) { helloWithSubagent }.single()
        assertEquals("unknown", expired.state)
        assertFalse(expired.completed)
    }

    @Test
    fun `single-candidate frozen preview expires after 30 minutes of local monotonic time even when Android clock is 45 minutes behind`() {
        val futureDesktopActivityMs = System.currentTimeMillis() + 45 * 60_000L
        var elapsedMs = 1_000L
        val tracker = DesktopPreviewExpiryTracker { elapsedMs }

        fun poll(activityMs: Long) = RemoteWorkMonitor.reconcile(
            requested = mapOf(previewTask.key to previewTask),
            payload = previewSnapshot,
            previewExpiryTracker = tracker,
        ) {
            """{"hello":{"discovery":{"candidates":[{"provider_session_id":"codex-native-1","provider":"codex",
                "execution_state":"running","desktop_active":true,"last_activity_at_ms":$activityMs}]}}}"""
        }

        // Initial observation with only one candidate: runnerLatest - activity == 0, stays running
        assertTrue(poll(futureDesktopActivityMs).isEmpty())

        // 29m59s elapsed locally with unchanged remote timestamp: still running
        elapsedMs += CODEX_PREVIEW_LIFETIME_MS - 1_000L
        assertTrue(poll(futureDesktopActivityMs).isEmpty())

        // 30m00s elapsed locally with unchanged remote timestamp: expires to unknown (not completed)
        elapsedMs += 1_000L
        val expired = poll(futureDesktopActivityMs).single()
        assertEquals("unknown", expired.state)
        assertFalse(expired.completed)

        // New remote activity arrives: clears expired flag and resumes running
        elapsedMs += 1_000L
        assertTrue(poll(futureDesktopActivityMs + 1_000L).isEmpty())
    }

    @Test
    fun `step labels are preserved under startedAtMs clock skew and on first poll when activityAtMs is zero`() {
        val runningStep = OsmatWorkOverlayManager.OverlayStep(id = "s1", label = "Compiling", status = "running")
        val skewedClientStartMs = 1_700_000_000_000L
        val remoteActivityMs = skewedClientStartMs + 45 * 60_000L

        // 1. First poll: work.activityAtMs == 0L while remoteActivityMs >> work.startedAtMs
        val firstPollWork = RemoteWork(
            runnerId = "pc-1",
            hubSessionId = "hub-1",
            turnId = "turn-1",
            startedAtMs = skewedClientStartMs,
            activityAtMs = 0L,
            state = "running",
            step = "Compiling",
            steps = listOf(runningStep),
        )
        val firstPayload = """{"sessions":[{"runner_id":"pc-1","hub_session_id":"hub-1","current_turn_id":"turn-1",
            "execution_state":"running","last_activity_at_ms":$remoteActivityMs}]}"""
        val afterFirstPoll = RemoteWorkMonitor.reconcile(mapOf(firstPollWork.key to firstPollWork), firstPayload).single()
        assertEquals(remoteActivityMs, afterFirstPoll.activityAtMs)
        assertEquals("Compiling", afterFirstPoll.step)
        assertEquals("running", afterFirstPoll.steps.single().status)

        // 2. Subsequent poll with unchanged remote activity: step still preserved
        assertTrue(RemoteWorkMonitor.reconcile(mapOf(afterFirstPoll.key to afterFirstPoll), firstPayload).isEmpty())

        // 3. Subsequent poll with advanced remote activity: same-clock remote advance marks step stale
        val advancedPayload = """{"sessions":[{"runner_id":"pc-1","hub_session_id":"hub-1","current_turn_id":"turn-1",
            "execution_state":"running","last_activity_at_ms":${remoteActivityMs + 2_000L}}]}"""
        val afterAdvance = RemoteWorkMonitor.reconcile(mapOf(afterFirstPoll.key to afterFirstPoll), advancedPayload).single()
        assertEquals("", afterAdvance.step)
        assertEquals("previous", afterAdvance.steps.single().status)

        // 4. Waiting state still marks stale even when work.activityAtMs == 0L
        val waitingWork = firstPollWork.copy(state = "waiting")
        val afterWaiting = RemoteWorkMonitor.reconcile(mapOf(waitingWork.key to waitingWork), firstPayload).single()
        assertEquals("", afterWaiting.step)
        assertEquals("previous", afterWaiting.steps.single().status)
    }

    @Test
    fun `account switch, unbind, and monitor reset clear preview expiry observations`() {
        var elapsedMs = 1_000L
        val monitor = RemoteWorkMonitor(
            onChange = {},
            onFinish = {},
            previewExpiryTracker = DesktopPreviewExpiryTracker { elapsedMs },
        )

        // Record observation for Account A and expire it after 30 minutes
        assertFalse(
            monitor.previewExpiryTracker.isExpired(
                runnerId = "pc-1",
                providerSessionId = "codex-native-1",
                activityAtMs = 500_000L,
                runnerLatestActivityMs = 500_000L,
            ),
        )
        elapsedMs += CODEX_PREVIEW_LIFETIME_MS
        assertTrue(
            monitor.previewExpiryTracker.isExpired(
                runnerId = "pc-1",
                providerSessionId = "codex-native-1",
                activityAtMs = 500_000L,
                runnerLatestActivityMs = 500_000L,
            ),
        )

        // Account switch clears tracker so Account B's first observation starts fresh
        monitor.resetForAccountSwitch()
        assertFalse(
            monitor.previewExpiryTracker.isExpired(
                runnerId = "pc-1",
                providerSessionId = "codex-native-1",
                activityAtMs = 500_000L,
                runnerLatestActivityMs = 500_000L,
            ),
        )

        // Advance to expired again, then verify bind(null) clears observations
        elapsedMs += CODEX_PREVIEW_LIFETIME_MS
        assertTrue(
            monitor.previewExpiryTracker.isExpired(
                runnerId = "pc-1",
                providerSessionId = "codex-native-1",
                activityAtMs = 500_000L,
                runnerLatestActivityMs = 500_000L,
            ),
        )
        monitor.bind(null)
        assertFalse(
            monitor.previewExpiryTracker.isExpired(
                runnerId = "pc-1",
                providerSessionId = "codex-native-1",
                activityAtMs = 500_000L,
                runnerLatestActivityMs = 500_000L,
            ),
        )

        // Advance to expired again, then verify update(reset = true) clears observations
        elapsedMs += CODEX_PREVIEW_LIFETIME_MS
        assertTrue(
            monitor.previewExpiryTracker.isExpired(
                runnerId = "pc-1",
                providerSessionId = "codex-native-1",
                activityAtMs = 500_000L,
                runnerLatestActivityMs = 500_000L,
            ),
        )
        monitor.update(RemoteWork(reset = true))
        assertFalse(
            monitor.previewExpiryTracker.isExpired(
                runnerId = "pc-1",
                providerSessionId = "codex-native-1",
                activityAtMs = 500_000L,
                runnerLatestActivityMs = 500_000L,
            ),
        )
    }
}
