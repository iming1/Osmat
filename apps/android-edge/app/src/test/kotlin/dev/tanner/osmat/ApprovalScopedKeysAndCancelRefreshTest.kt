package dev.tanner.osmat

import android.app.Activity
import android.content.SharedPreferences
import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.keepalive.OsmatNotificationHelper
import dev.tanner.osmat.keepalive.OsmatWorkOverlayManager
import dev.tanner.osmat.keepalive.RemoteWork
import dev.tanner.osmat.keepalive.RemoteWorkMonitor
import dev.tanner.osmat.keepalive.WorkApproval
import dev.tanner.osmat.keepalive.isRunnerlessAgentHubSessionKey
import dev.tanner.osmat.push.AgentHubFcmPayloadHandler
import dev.tanner.osmat.push.ApprovalNotificationReconciler
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Before
import org.junit.Test
import java.nio.file.Files
import javax.crypto.KeyGenerator
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue

/**
 * Regression tests for session+turn scoped approval notification IDs, dedup keys,
 * cancel tombstones, turn-fenced cancel refresh, poll turnId preservation, and
 * legacy sessionless cancel_approval reconciliation.
 *
 * Author: Tanner
 */
@OptIn(ExperimentalCoroutinesApi::class)
class ApprovalScopedKeysAndCancelRefreshTest {

    @Before
    fun resetState() {
        AgentHubFcmPayloadHandler.clearDedupCacheForTest()
        OsmatNotificationHelper.isForegroundVisible = false
        OsmatNotificationHelper.activeSessionKey = ""
    }

    @Test
    fun `20 concurrent multi-session approvals with identical approvalId deliver zero drops or notification ID collisions`() {
        val ctx = TestApprovalActivity(InMemoryApprovalPrefs())
        OsmatNotificationHelper.setTaskAlerts(ctx, enabled = true, replies = true, approvals = true)

        val deliveredNotifIds = mutableListOf<Int>()
        val deliveredSessions = mutableListOf<String?>()
        for (i in 1..20) {
            val handled = AgentHubFcmPayloadHandler.handleIncoming(
                context = ctx,
                data = mapOf(
                    "type" to "approval",
                    "event_id" to "evt-multi-$i",
                    "runner_id" to "pc-1",
                    "hub_session_id" to "hub-$i",
                    "turn_id" to "turn-1",
                    "approval_id" to "ap-shared",
                    "body" to "Run command #$i",
                ),
                deliverNotification = { _, notifId, _, _, sessionKey, _, isIntervention ->
                    assertTrue(isIntervention)
                    deliveredNotifIds.add(notifId)
                    deliveredSessions.add(sessionKey)
                    true
                },
            )
            assertTrue(handled, "Session hub-$i approval must not be dropped by sibling dedup")
        }
        assertEquals(20, deliveredNotifIds.size)
        assertEquals(20, deliveredNotifIds.toSet().size, "All 20 sessions must receive distinct notification IDs")
        assertEquals((1..20).map { "ah:pc-1::hub-$it" }, deliveredSessions.filterNotNull())

        // Cancel only hub-1; sibling sessions hub-2..hub-20 remain unaffected
        val canceledIds = mutableListOf<Int>()
        AgentHubFcmPayloadHandler.handleIncoming(
            context = ctx,
            data = mapOf(
                "type" to "cancel_approval",
                "runner_id" to "pc-1",
                "hub_session_id" to "hub-1",
                "turn_id" to "turn-1",
                "approval_id" to "ap-shared",
            ),
            onRemoteApprovalCancelled = { _, _, _ -> },
            cancelNotification = { _, id ->
                canceledIds.add(id)
                true
            },
        )
        assertTrue(AgentHubFcmPayloadHandler.approvalNotificationId("ap-shared", "ah:pc-1::hub-1", "turn-1") in canceledIds)
        for (i in 2..20) {
            val siblingId = AgentHubFcmPayloadHandler.approvalNotificationId("ap-shared", "ah:pc-1::hub-$i", "turn-1")
            assertFalse(siblingId in canceledIds, "Cancel for hub-1 must not retract hub-$i")
            assertFalse(
                AgentHubFcmPayloadHandler.isCanceledTombstone("approval", "ap-shared", sessionKey = "ah:pc-1::hub-$i", turnId = "turn-1"),
                "Tombstone for hub-1 must not suppress hub-$i",
            )
        }
        assertTrue(
            AgentHubFcmPayloadHandler.isCanceledTombstone("approval", "ap-shared", sessionKey = "ah:pc-1::hub-1", turnId = "turn-1"),
        )
    }

    @Test
    fun `multi-turn reuse of approvalId in same session keeps distinct notifIds, dedup, tombstones, and monitor notifications`() {
        val idTurn1 = AgentHubFcmPayloadHandler.approvalNotificationId("ap-1", "ah:pc-1::hub-1", "turn-1")
        val idTurn2 = AgentHubFcmPayloadHandler.approvalNotificationId("ap-1", "ah:pc-1::hub-1", "turn-2")
        assertNotEquals(idTurn1, idTurn2)

        // Dedup is isolated across turns in the same session
        assertFalse(AgentHubFcmPayloadHandler.duplicateApproval("ap-1", sessionKey = "ah:pc-1::hub-1", turnId = "turn-1"))
        assertTrue(AgentHubFcmPayloadHandler.duplicateApproval("ap-1", sessionKey = "ah:pc-1::hub-1", turnId = "turn-1"))
        assertFalse(AgentHubFcmPayloadHandler.duplicateApproval("ap-1", sessionKey = "ah:pc-1::hub-1", turnId = "turn-2"))

        // Tombstone for turn-1 does not block turn-2
        AgentHubFcmPayloadHandler.recordCancelTombstone("approval", "ap-1", sessionKey = "ah:pc-1::hub-1", turnId = "turn-1")
        assertTrue(AgentHubFcmPayloadHandler.isCanceledTombstone("approval", "ap-1", sessionKey = "ah:pc-1::hub-1", turnId = "turn-1"))
        assertFalse(AgentHubFcmPayloadHandler.isCanceledTombstone("approval", "ap-1", sessionKey = "ah:pc-1::hub-1", turnId = "turn-2"))

        // RemoteWorkMonitor.notifiedApprovalIds is scoped by (sessionKey, turnId, approvalId)
        val emitted = mutableListOf<Pair<String, String>>()
        val retracted = mutableListOf<Int>()
        val monitor = RemoteWorkMonitor(
            onChange = {},
            onFinish = {},
            onApproval = { work, approval ->
                emitted.add(work.turnId to approval.id)
                true
            },
            onRetractNotification = { retracted.add(it) },
        )
        val turn1 = RemoteWork("pc-1", "hub-1", "turn-1", 1_000L, state = "waiting", start = true, approval = WorkApproval("ap-1", "turn-1"))
        val turn2 = RemoteWork("pc-1", "hub-1", "turn-2", 2_000L, state = "waiting", start = true, approval = WorkApproval("ap-1", "turn-2"))
        monitor.update(turn1)
        monitor.update(turn2)

        assertEquals(listOf("turn-1" to "ap-1", "turn-2" to "ap-1"), emitted)
        assertEquals(listOf(idTurn1), retracted)
    }

    @Test
    fun `cancelApprovalFromPush enforces turn fence and triggers refreshAuthoritativeState to surface queued approval`() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        var pollCount = 0
        val emitted = mutableListOf<String>()
        val retracted = mutableListOf<Int>()
        val monitor = RemoteWorkMonitor(
            onChange = {},
            onFinish = {},
            onApproval = { _, approval ->
                emitted.add(approval.id)
                true
            },
            onRetractNotification = { retracted.add(it) },
            scope = this,
            ioDispatcher = dispatcher,
            pollGateway = { _, requested ->
                pollCount++
                val current = requested["ah:pc-1::hub-1"] ?: return@RemoteWorkMonitor RemoteWorkMonitor.GatewayPollResult(200, emptyList())
                RemoteWorkMonitor.GatewayPollResult(
                    200,
                    listOf(
                        current.copy(
                            state = "waiting",
                            approval = WorkApproval(id = "ap-queued-2", turnId = "turn-2", tool = "bash", target = "deploy"),
                        ),
                    ),
                )
            },
        )
        monitor.bind(testGatewayClient())
        val work = RemoteWork(
            runnerId = "pc-1",
            hubSessionId = "hub-1",
            turnId = "turn-2",
            startedAtMs = 1_000L,
            state = "waiting",
            start = true,
            approval = WorkApproval(id = "ap-1", turnId = "turn-2"),
        )
        monitor.update(work)
        assertEquals(listOf("ap-1"), emitted)
        assertEquals(0, pollCount)

        // Stale turn-1 cancel must NOT clear turn-2 approval or trigger poll
        monitor.cancelApprovalFromPush("ap-1", "ah:pc-1::hub-1", "turn-1")
        runCurrent()
        assertEquals("ap-1", monitor.visibleWork().single().approval?.id)
        assertEquals("waiting", monitor.visibleWork().single().state)
        assertEquals(0, pollCount)

        // Matching turn-2 cancel clears ap-1, retracts its scoped notif, and refreshes to surface ap-queued-2
        monitor.cancelApprovalFromPush("ap-1", "ah:pc-1::hub-1", "turn-2")
        assertEquals(listOf(AgentHubFcmPayloadHandler.approvalNotificationId("ap-1", work.key, "turn-2")), retracted)
        runCurrent()
        assertEquals(1, pollCount)
        assertEquals("ap-queued-2", monitor.visibleWork().single().approval?.id)
        assertEquals("waiting", monitor.visibleWork().single().state)
        assertEquals(listOf("ap-1", "ap-queued-2"), emitted)
    }

    @Test
    fun `applyPollUpdates preserves turnId when copying latest during in-flight updates`() {
        val monitor = RemoteWorkMonitor(onChange = {}, onFinish = {})
        val initial = RemoteWork("pc-1", "hub-1", "", 1_000L, title = "Initial", state = "running", start = true)
        monitor.update(initial)
        val requested = mapOf(initial.key to initial)

        // Simulate an in-flight local update that changes latest object identity while turnId is still blank
        monitor.update(initial.copy(start = false, title = "Updated Title", step = "Running tests"))
        val polled = initial.copy(
            start = false,
            turnId = "turn-discovered",
            state = "waiting",
            approval = WorkApproval(id = "ap-1", turnId = "turn-discovered"),
        )
        monitor.applyPollUpdates(requested, listOf(polled))

        val current = monitor.visibleWork().single()
        assertEquals("turn-discovered", current.turnId)
        assertEquals("Updated Title", current.title)
        assertEquals("ap-1", current.approval?.id)
    }

    @Test
    fun `retractClearedInterventions keeps legacy unscoped notification while sibling session holds same approvalId`() {
        val retracted = mutableListOf<Int>()
        val monitor = RemoteWorkMonitor(
            onChange = {},
            onFinish = {},
            onRetractNotification = { retracted.add(it) },
        )
        val workA = RemoteWork("pc-1", "hub-1", "turn-1", 1_000L, state = "waiting", start = true, approval = WorkApproval("ap-shared", "turn-1"))
        val workB = RemoteWork("pc-1", "hub-2", "turn-1", 1_000L, state = "waiting", start = true, approval = WorkApproval("ap-shared", "turn-1"))
        val legacyId = AgentHubFcmPayloadHandler.approvalNotificationId("ap-shared")
        val scopedA = AgentHubFcmPayloadHandler.approvalNotificationId("ap-shared", workA.key, "turn-1")
        val scopedB = AgentHubFcmPayloadHandler.approvalNotificationId("ap-shared", workB.key, "turn-1")
        AgentHubFcmPayloadHandler.trackActiveInterventionNotification(legacyId)

        monitor.update(workA)
        monitor.update(workB)

        // Clearing workA while workB still holds ap-shared must NOT retract legacyId
        monitor.update(workA.copy(start = false, state = "running", approval = null), fromSnapshot = true)
        assertEquals(listOf(scopedA), retracted)

        // Clearing workB when no sibling holds ap-shared retracts scopedB and legacyId
        retracted.clear()
        monitor.update(workB.copy(start = false, state = "running", approval = null), fromSnapshot = true)
        assertEquals(listOf(scopedB, legacyId), retracted)
    }

    @Test
    fun `sessionless cancel_approval resolves single active session cleanly and reconciles ambiguous multi-session matches via snapshot`() = runTest {
        val ctx = TestApprovalActivity(InMemoryApprovalPrefs())
        val notifA = AgentHubFcmPayloadHandler.approvalNotificationId("ap-dup", "ah:pc-1::hub-1", "turn-1")
        val notifB = AgentHubFcmPayloadHandler.approvalNotificationId("ap-dup", "ah:pc-1::hub-2", "turn-1")
        val entryA = AgentHubFcmPayloadHandler.ActiveNotificationEntry(
            id = notifA,
            tag = null,
            sessionId = "ah:pc-1::hub-1",
            isIntervention = true,
            turnId = "turn-1",
            approvalId = "ap-dup",
        )
        val entryB = AgentHubFcmPayloadHandler.ActiveNotificationEntry(
            id = notifB,
            tag = null,
            sessionId = "ah:pc-1::hub-2",
            isIntervention = true,
            turnId = "turn-1",
            approvalId = "ap-dup",
        )

        // 1. Single active session match resolves session+turn and records scoped tombstone
        val canceledSingle = mutableListOf<Int>()
        var ambiguousCalled = false
        AgentHubFcmPayloadHandler.handleIncoming(
            context = ctx,
            data = mapOf("type" to "cancel_approval", "approval_id" to "ap-dup"),
            onRemoteApprovalCancelled = { _, _, _ -> },
            cancelNotification = { _, id -> canceledSingle.add(id); true },
            activeNotifications = { listOf(entryA) },
            onAmbiguousApprovalCancel = { _, _, _ -> ambiguousCalled = true },
        )
        assertFalse(ambiguousCalled)
        assertTrue(notifA in canceledSingle)
        assertTrue(AgentHubFcmPayloadHandler.isCanceledTombstone("approval", "ap-dup", sessionKey = "ah:pc-1::hub-1", turnId = "turn-1"))
        assertFalse(AgentHubFcmPayloadHandler.isCanceledTombstone("approval", "ap-dup", sessionKey = "ah:pc-1::hub-2", turnId = "turn-1"))

        // 2. Ambiguous multi-session cancel does NOT clear either session or record blanket tombstone
        AgentHubFcmPayloadHandler.clearDedupCacheForTest()
        val canceledAmbiguous = mutableListOf<Int>()
        var ambiguousEntries: List<AgentHubFcmPayloadHandler.ActiveNotificationEntry> = emptyList()
        AgentHubFcmPayloadHandler.handleIncoming(
            context = ctx,
            data = mapOf("type" to "cancel_approval", "approval_id" to "ap-dup"),
            onRemoteApprovalCancelled = { _, _, _ -> },
            cancelNotification = { _, id -> canceledAmbiguous.add(id); true },
            activeNotifications = { listOf(entryA, entryB) },
            onAmbiguousApprovalCancel = { _, _, entries -> ambiguousEntries = entries },
        )
        assertEquals(listOf(entryA, entryB), ambiguousEntries)
        assertFalse(notifA in canceledAmbiguous)
        assertFalse(notifB in canceledAmbiguous)
        assertFalse(AgentHubFcmPayloadHandler.isCanceledTombstone("approval", "ap-dup", sessionKey = "ah:pc-1::hub-1", turnId = "turn-1"))
        assertFalse(AgentHubFcmPayloadHandler.isCanceledTombstone("approval", "ap-dup", sessionKey = "ah:pc-1::hub-2", turnId = "turn-1"))

        // Snapshot reconciliation identifies only hub-1 as canceled while hub-2 remains pending
        val sessionsPayload = """{
          "ok": true,
          "has_more": false,
          "runners": [{
            "runner_id": "pc-1",
            "online": true,
            "hello": {
              "host_generation": "gen-1",
              "pending_approvals": [
                {"hub_session_id": "hub-2", "turn_id": "turn-1", "host_generation": "gen-1", "approval_id": "ap-dup"}
              ]
            }
          }],
          "sessions": [
            {"runner_id": "pc-1", "online": true, "binding": {"hub_session_id": "hub-1", "current_turn_id": "turn-1", "host_generation": "gen-1", "execution_state": "running"}},
            {"runner_id": "pc-1", "online": true, "binding": {"hub_session_id": "hub-2", "current_turn_id": "turn-1", "host_generation": "gen-1", "execution_state": "awaiting_permission"}}
          ]
        }"""
        val resolved = ApprovalNotificationReconciler.resolveCanceledEntriesFromSnapshot(
            approvalId = "ap-dup",
            entries = listOf(entryA, entryB),
            sessionsPayload = sessionsPayload,
        )
        assertEquals(listOf(entryA), resolved)

        // 3. In RemoteWorkMonitor, sessionless cancel with 2 matching sessions refreshes instead of clearing both
        val dispatcher = StandardTestDispatcher(testScheduler)
        var refreshPolls = 0
        val monitor = RemoteWorkMonitor(
            onChange = {},
            onFinish = {},
            scope = this,
            ioDispatcher = dispatcher,
            pollGateway = { _, _ ->
                refreshPolls++
                RemoteWorkMonitor.GatewayPollResult(200, emptyList())
            },
        )
        monitor.bind(testGatewayClient())
        monitor.update(RemoteWork("pc-1", "hub-1", "turn-1", 1_000L, state = "waiting", start = true, approval = WorkApproval("ap-dup", "turn-1")))
        monitor.update(RemoteWork("pc-1", "hub-2", "turn-1", 1_000L, state = "waiting", start = true, approval = WorkApproval("ap-dup", "turn-1")))

        monitor.cancelApprovalFromPush("ap-dup", sessionKey = null, turnId = "")
        runCurrent()
        assertEquals(1, refreshPolls)
        assertEquals(2, monitor.visibleWork().count { it.approval?.id == "ap-dup" })
    }

    @Test
    fun `handlePolledApproval scopes notifId, dedup, and tombstone across sibling sessions`() {
        val ctx = TestApprovalActivity(InMemoryApprovalPrefs())
        val workA = RemoteWork("pc-1", "hub-1", "turn-1", 1_000L, title = "Session A", state = "waiting", start = true)
        val workB = RemoteWork("pc-1", "hub-2", "turn-1", 1_000L, title = "Session B", state = "waiting", start = true)
        val approval = WorkApproval(id = "ap-same", turnId = "turn-1", tool = "bash", target = "echo hi")

        val postedIds = mutableListOf<Int>()
        assertEquals(
            OsmatWorkOverlayManager.PolledApprovalResult.NOTIFIED,
            OsmatWorkOverlayManager.handlePolledApproval(
                ctx = ctx,
                work = workA,
                approval = approval,
                shouldNotify = { true },
                isForeground = { false },
                postNotification = { _, id, _, _, _ -> postedIds.add(id); true },
            ),
        )
        assertEquals(
            OsmatWorkOverlayManager.PolledApprovalResult.NOTIFIED,
            OsmatWorkOverlayManager.handlePolledApproval(
                ctx = ctx,
                work = workB,
                approval = approval,
                shouldNotify = { true },
                isForeground = { false },
                postNotification = { _, id, _, _, _ -> postedIds.add(id); true },
            ),
        )
        assertEquals(
            listOf(
                AgentHubFcmPayloadHandler.approvalNotificationId("ap-same", workA.key, "turn-1"),
                AgentHubFcmPayloadHandler.approvalNotificationId("ap-same", workB.key, "turn-1"),
            ),
            postedIds,
        )
        assertNotEquals(postedIds[0], postedIds[1])
    }

    @Test
    fun `isRunnerlessAgentHubSessionKey identifies runnerless ah keys and rejects qualified or malformed keys`() {
        assertTrue(isRunnerlessAgentHubSessionKey("ah::hub-1"))
        assertTrue(isRunnerlessAgentHubSessionKey("  ah::hub-1  "))
        assertTrue(isRunnerlessAgentHubSessionKey("ah:  ::hub-1"))
        assertFalse(isRunnerlessAgentHubSessionKey("ah:pc-1::hub-1"))
        assertFalse(isRunnerlessAgentHubSessionKey("ah::"))
        assertFalse(isRunnerlessAgentHubSessionKey("ah:"))
        assertFalse(isRunnerlessAgentHubSessionKey("hub-1"))
        assertFalse(isRunnerlessAgentHubSessionKey(""))
        assertFalse(isRunnerlessAgentHubSessionKey(null))
    }

    @Test
    fun `runnerless cancel_approval reconciles ambiguous multi-runner matches and scopes single-runner tombstones`() = runTest {
        val ctx = TestApprovalActivity(InMemoryApprovalPrefs())
        val notifPc1 = AgentHubFcmPayloadHandler.approvalNotificationId("ap-shared", "ah:pc-1::hub-1", "turn-1")
        val notifPc2 = AgentHubFcmPayloadHandler.approvalNotificationId("ap-shared", "ah:pc-2::hub-1", "turn-1")
        val entryPc1 = AgentHubFcmPayloadHandler.ActiveNotificationEntry(
            id = notifPc1,
            tag = null,
            sessionId = "ah:pc-1::hub-1",
            isIntervention = true,
            turnId = "turn-1",
            approvalId = "ap-shared",
        )
        val entryPc2 = AgentHubFcmPayloadHandler.ActiveNotificationEntry(
            id = notifPc2,
            tag = null,
            sessionId = "ah:pc-2::hub-1",
            isIntervention = true,
            turnId = "turn-1",
            approvalId = "ap-shared",
        )
        val runnerlessCancel = mapOf(
            "type" to "cancel_approval",
            "hub_session_id" to "hub-1",
            "turn_id" to "turn-1",
            "approval_id" to "ap-shared",
        )

        // 1. Ambiguous across two runners: clears neither, writes no tombstone, triggers snapshot reconcile
        val canceledAmbiguous = mutableListOf<Int>()
        var ambiguousEntries: List<AgentHubFcmPayloadHandler.ActiveNotificationEntry> = emptyList()
        AgentHubFcmPayloadHandler.handleIncoming(
            context = ctx,
            data = runnerlessCancel,
            onRemoteApprovalCancelled = { _, _, _ -> },
            cancelNotification = { _, id -> canceledAmbiguous.add(id); true },
            activeNotifications = { listOf(entryPc1, entryPc2) },
            onAmbiguousApprovalCancel = { _, _, entries -> ambiguousEntries = entries },
        )
        assertEquals(listOf(entryPc1, entryPc2), ambiguousEntries)
        assertFalse(notifPc1 in canceledAmbiguous)
        assertFalse(notifPc2 in canceledAmbiguous)
        assertFalse(AgentHubFcmPayloadHandler.isCanceledTombstone("approval", "ap-shared", sessionKey = "ah:pc-1::hub-1", turnId = "turn-1"))
        assertFalse(AgentHubFcmPayloadHandler.isCanceledTombstone("approval", "ap-shared", sessionKey = "ah:pc-2::hub-1", turnId = "turn-1"))

        // 2. Single-runner match: clears pc-1 and narrows tombstone to ah:pc-1::hub-1, leaving pc-2 unsuppressed
        AgentHubFcmPayloadHandler.clearDedupCacheForTest()
        val canceledSingle = mutableListOf<Int>()
        var singleAmbiguousCalled = false
        AgentHubFcmPayloadHandler.handleIncoming(
            context = ctx,
            data = runnerlessCancel,
            onRemoteApprovalCancelled = { _, _, _ -> },
            cancelNotification = { _, id -> canceledSingle.add(id); true },
            activeNotifications = { listOf(entryPc1) },
            onAmbiguousApprovalCancel = { _, _, _ -> singleAmbiguousCalled = true },
        )
        assertFalse(singleAmbiguousCalled)
        assertTrue(notifPc1 in canceledSingle)
        assertTrue(AgentHubFcmPayloadHandler.isCanceledTombstone("approval", "ap-shared", sessionKey = "ah:pc-1::hub-1", turnId = "turn-1"))
        assertFalse(AgentHubFcmPayloadHandler.isCanceledTombstone("approval", "ap-shared", sessionKey = "ah:pc-2::hub-1", turnId = "turn-1"))

        // 3. Out-of-order cancel with zero active notifications keeps runnerless tombstone behavior
        AgentHubFcmPayloadHandler.clearDedupCacheForTest()
        AgentHubFcmPayloadHandler.handleIncoming(
            context = ctx,
            data = runnerlessCancel,
            onRemoteApprovalCancelled = { _, _, _ -> },
            cancelNotification = { _, _ -> true },
            activeNotifications = { emptyList() },
        )
        assertTrue(AgentHubFcmPayloadHandler.isCanceledTombstone("approval", "ap-shared", sessionKey = "ah:pc-1::hub-1", turnId = "turn-1"))

        // 4. RemoteWorkMonitor: runnerless cancel matching two runners refreshes instead of clearing either
        val dispatcher = StandardTestDispatcher(testScheduler)
        var refreshPolls = 0
        val monitor = RemoteWorkMonitor(
            onChange = {},
            onFinish = {},
            scope = this,
            ioDispatcher = dispatcher,
            pollGateway = { _, _ ->
                refreshPolls++
                200 to emptyList()
            },
        )
        monitor.bind(testGatewayClient())
        monitor.update(RemoteWork("pc-1", "hub-1", "turn-1", 1_000L, state = "waiting", start = true, approval = WorkApproval("ap-shared", "turn-1")))
        monitor.update(RemoteWork("pc-2", "hub-1", "turn-1", 1_000L, state = "waiting", start = true, approval = WorkApproval("ap-shared", "turn-1")))

        monitor.cancelApprovalFromPush("ap-shared", sessionKey = "ah::hub-1", turnId = "turn-1")
        runCurrent()
        assertEquals(1, refreshPolls)
        assertEquals(2, monitor.visibleWork().count { it.approval?.id == "ap-shared" })
    }

    @Test
    fun `runnerless cancel_question reconciles ambiguous multi-runner matches and scopes single-runner tombstones`() = runTest {
        val ctx = TestApprovalActivity(InMemoryApprovalPrefs())
        val notifPc1 = AgentHubFcmPayloadHandler.questionNotificationId("q-shared", "ah:pc-1::hub-1", "turn-1")
        val notifPc2 = AgentHubFcmPayloadHandler.questionNotificationId("q-shared", "ah:pc-2::hub-1", "turn-1")
        val entryPc1 = AgentHubFcmPayloadHandler.ActiveNotificationEntry(
            id = notifPc1,
            tag = null,
            sessionId = "ah:pc-1::hub-1",
            isIntervention = true,
            turnId = "turn-1",
            questionId = "q-shared",
        )
        val entryPc2 = AgentHubFcmPayloadHandler.ActiveNotificationEntry(
            id = notifPc2,
            tag = null,
            sessionId = "ah:pc-2::hub-1",
            isIntervention = true,
            turnId = "turn-1",
            questionId = "q-shared",
        )
        val runnerlessCancel = mapOf(
            "type" to "cancel_question",
            "hub_session_id" to "hub-1",
            "turn_id" to "turn-1",
            "question_id" to "q-shared",
        )

        // 1. Ambiguous across two runners: clears neither, writes no tombstone, triggers snapshot reconcile
        val canceledAmbiguous = mutableListOf<Int>()
        var ambiguousEntries: List<AgentHubFcmPayloadHandler.ActiveNotificationEntry> = emptyList()
        AgentHubFcmPayloadHandler.handleIncoming(
            context = ctx,
            data = runnerlessCancel,
            onRemoteQuestionCancelled = { _, _, _ -> },
            cancelNotification = { _, id -> canceledAmbiguous.add(id); true },
            activeNotifications = { listOf(entryPc1, entryPc2) },
            onAmbiguousQuestionCancel = { _, _, entries -> ambiguousEntries = entries },
        )
        assertEquals(listOf(entryPc1, entryPc2), ambiguousEntries)
        assertFalse(notifPc1 in canceledAmbiguous)
        assertFalse(notifPc2 in canceledAmbiguous)
        assertFalse(AgentHubFcmPayloadHandler.isCanceledTombstone("question", "q-shared", sessionKey = "ah:pc-1::hub-1", turnId = "turn-1"))
        assertFalse(AgentHubFcmPayloadHandler.isCanceledTombstone("question", "q-shared", sessionKey = "ah:pc-2::hub-1", turnId = "turn-1"))

        // 2. Single-runner match: clears pc-1 and narrows tombstone to ah:pc-1::hub-1, leaving pc-2 unsuppressed
        AgentHubFcmPayloadHandler.clearDedupCacheForTest()
        val canceledSingle = mutableListOf<Int>()
        var singleAmbiguousCalled = false
        AgentHubFcmPayloadHandler.handleIncoming(
            context = ctx,
            data = runnerlessCancel,
            onRemoteQuestionCancelled = { _, _, _ -> },
            cancelNotification = { _, id -> canceledSingle.add(id); true },
            activeNotifications = { listOf(entryPc1) },
            onAmbiguousQuestionCancel = { _, _, _ -> singleAmbiguousCalled = true },
        )
        assertFalse(singleAmbiguousCalled)
        assertTrue(notifPc1 in canceledSingle)
        assertTrue(AgentHubFcmPayloadHandler.isCanceledTombstone("question", "q-shared", sessionKey = "ah:pc-1::hub-1", turnId = "turn-1"))
        assertFalse(AgentHubFcmPayloadHandler.isCanceledTombstone("question", "q-shared", sessionKey = "ah:pc-2::hub-1", turnId = "turn-1"))

        // 3. Out-of-order cancel with zero active notifications keeps runnerless tombstone behavior
        AgentHubFcmPayloadHandler.clearDedupCacheForTest()
        AgentHubFcmPayloadHandler.handleIncoming(
            context = ctx,
            data = runnerlessCancel,
            onRemoteQuestionCancelled = { _, _, _ -> },
            cancelNotification = { _, _ -> true },
            activeNotifications = { emptyList() },
        )
        assertTrue(AgentHubFcmPayloadHandler.isCanceledTombstone("question", "q-shared", sessionKey = "ah:pc-1::hub-1", turnId = "turn-1"))

        // 4. RemoteWorkMonitor: runnerless cancel_question disambiguates multi-runner and blank-id cases
        val dispatcher = StandardTestDispatcher(testScheduler)
        var refreshPolls = 0
        val monitor = RemoteWorkMonitor(
            onChange = {},
            onFinish = {},
            scope = this,
            ioDispatcher = dispatcher,
            pollGateway = { _, _ ->
                refreshPolls++
                200 to emptyList()
            },
        )
        monitor.bind(testGatewayClient())
        val workPc1 = RemoteWork("pc-1", "hub-1", "turn-1", 1_000L, state = "waiting_input", start = true, questionId = "q-shared")
        val workPc2 = RemoteWork("pc-2", "hub-1", "turn-1", 1_000L, state = "waiting_input", start = true, questionId = "q-shared")
        monitor.update(workPc1)
        monitor.update(workPc2)

        // Two runners with identical questionId -> refresh, clear neither
        monitor.cancelQuestionFromPush("q-shared", sessionKey = "ah::hub-1", turnId = "turn-1")
        runCurrent()
        assertEquals(1, refreshPolls)
        assertEquals(2, monitor.visibleWork().count { it.state == "waiting_input" })

        // Sibling with blank questionId -> refresh, clear neither
        monitor.update(workPc2.copy(start = false, questionId = ""))
        monitor.cancelQuestionFromPush("q-shared", sessionKey = "ah::hub-1", turnId = "turn-1")
        runCurrent()
        assertEquals(2, refreshPolls)
        assertEquals(2, monitor.visibleWork().count { it.state == "waiting_input" })

        // Blank cancel questionId with runnerless key -> refresh, clear neither
        monitor.update(workPc2.copy(start = false, questionId = "q-other"))
        monitor.cancelQuestionFromPush("", sessionKey = "ah::hub-1", turnId = "turn-1")
        runCurrent()
        assertEquals(3, refreshPolls)
        assertEquals(2, monitor.visibleWork().count { it.state == "waiting_input" })

        // Single exact questionId match across runners -> clears only pc-1, leaves pc-2 intact
        monitor.cancelQuestionFromPush("q-shared", sessionKey = "ah::hub-1", turnId = "turn-1")
        runCurrent()
        assertEquals(3, refreshPolls)
        assertEquals("running", monitor.visibleWork().first { it.key == workPc1.key }.state)
        assertEquals("", monitor.visibleWork().first { it.key == workPc1.key }.questionId)
        assertEquals("waiting_input", monitor.visibleWork().first { it.key == workPc2.key }.state)
        assertEquals("q-other", monitor.visibleWork().first { it.key == workPc2.key }.questionId)
    }

    private fun testGatewayClient(): AgentHubGatewayClient {
        val dir = Files.createTempDirectory("osmat-approval-scope-test").toFile().apply { deleteOnExit() }
        val key = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
        return AgentHubGatewayClient(SecureConfigStore(key, storageDir = dir))
    }

    private class TestApprovalActivity(private val prefs: SharedPreferences) : Activity() {
        override fun getApplicationContext() = this
        override fun getSharedPreferences(name: String?, mode: Int): SharedPreferences = prefs
    }

    private class InMemoryApprovalPrefs : SharedPreferences {
        private val map = linkedMapOf<String, Any?>()
        override fun getAll(): MutableMap<String, *> = map.toMutableMap()
        override fun getString(key: String?, defValue: String?): String? = map[key] as? String ?: defValue
        @Suppress("UNCHECKED_CAST")
        override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? =
            (map[key] as? Set<String>)?.toMutableSet() ?: defValues
        override fun getInt(key: String?, defValue: Int): Int = map[key] as? Int ?: defValue
        override fun getLong(key: String?, defValue: Long): Long = map[key] as? Long ?: defValue
        override fun getFloat(key: String?, defValue: Float): Float = map[key] as? Float ?: defValue
        override fun getBoolean(key: String?, defValue: Boolean): Boolean = map[key] as? Boolean ?: defValue
        override fun contains(key: String?): Boolean = map.containsKey(key)
        override fun edit(): SharedPreferences.Editor = object : SharedPreferences.Editor {
            private val pending = linkedMapOf<String, Any?>()
            private var clear = false
            override fun putString(key: String?, value: String?) = apply { if (key != null) pending[key] = value }
            override fun putStringSet(key: String?, values: MutableSet<String>?) = apply { if (key != null) pending[key] = values?.toSet() }
            override fun putInt(key: String?, value: Int) = apply { if (key != null) pending[key] = value }
            override fun putLong(key: String?, value: Long) = apply { if (key != null) pending[key] = value }
            override fun putFloat(key: String?, value: Float) = apply { if (key != null) pending[key] = value }
            override fun putBoolean(key: String?, value: Boolean) = apply { if (key != null) pending[key] = value }
            override fun remove(key: String?) = apply { if (key != null) pending[key] = null }
            override fun clear() = apply { clear = true }
            override fun commit(): Boolean {
                apply()
                return true
            }
            override fun apply() {
                if (clear) map.clear()
                for ((k, v) in pending) {
                    if (v == null) map.remove(k) else map[k] = v
                }
            }
        }
        override fun registerOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {}
        override fun unregisterOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {}
    }
}
