package dev.tanner.osmat

import dev.tanner.osmat.keepalive.AndroidRunRegistry
import dev.tanner.osmat.keepalive.ApprovalActionReceiver
import dev.tanner.osmat.keepalive.OsmatKeepAliveService
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class ApprovalActionReceiverTest {

    @Test
    fun `blank or whitespace approvalId is rejected early without resolving publishing canceling or posting feedback`() {
        var resolveCalls = 0
        val events = mutableListOf<Pair<String, String>>()
        val cancelled = mutableListOf<Int>()
        val feedbacks = mutableListOf<ApprovalActionReceiver.InlineFeedback>()

        for (blankId in listOf("", "   ", "\t\n")) {
            val ok = ApprovalActionReceiver.handleInlineDecision(
                action = ApprovalActionReceiver.ACTION_APPROVE,
                approvalId = blankId,
                notifId = 300_100,
                keyguardLocked = false,
                resolve = { _, _, _, _, _, _ ->
                    resolveCalls++
                    AndroidRunRegistry.ResolveApprovalResult(found = true)
                },
                publish = { evt, payload -> events.add(evt to payload) },
                cancelNotification = { cancelled.add(it) },
                postFeedback = { feedbacks.add(it) },
                sessionId = "sess-a",
                runId = "run-a",
            )
            assertFalse(ok)
        }

        assertEquals(0, resolveCalls)
        assertTrue(events.isEmpty())
        assertTrue(cancelled.isEmpty())
        assertTrue(feedbacks.isEmpty())
    }

    @Test
    fun `lockscreen approve block keeps approval unresolved posts unlock feedback with retry actions and never cancels`() {
        var resolveCalls = 0
        val events = mutableListOf<Pair<String, String>>()
        val cancelled = mutableListOf<Int>()
        val feedbacks = mutableListOf<ApprovalActionReceiver.InlineFeedback>()

        val ok = ApprovalActionReceiver.handleInlineDecision(
            action = ApprovalActionReceiver.ACTION_APPROVE,
            approvalId = "appr-lock-1",
            notifId = 300_201,
            keyguardLocked = true,
            resolve = { _, _, _, _, _, _ ->
                resolveCalls++
                AndroidRunRegistry.ResolveApprovalResult(found = true)
            },
            publish = { evt, payload -> events.add(evt to payload) },
            cancelNotification = { cancelled.add(it) },
            postFeedback = { feedbacks.add(it) },
            sessionId = "sess-lock",
            runId = "run-lock",
            nowMs = 1_000L,
        )

        assertFalse(ok)
        assertEquals(0, resolveCalls)
        assertTrue(cancelled.isEmpty())
        assertEquals(1, feedbacks.size)
        val fb = feedbacks.single()
        assertEquals(ApprovalActionReceiver.FeedbackKind.LOCKSCREEN_UNLOCK_REQUIRED, fb.kind)
        assertTrue(fb.kind.includeRetryActions)
        assertEquals(300_201, fb.notifId)
        assertEquals("appr-lock-1", fb.approvalId)
        assertEquals("sess-lock", fb.sessionId)
        assertEquals("run-lock", fb.runId)

        val (evtName, evtBody) = events.single()
        assertEquals("approval.blocked", evtName)
        val json = Json.parseToJsonElement(evtBody) as JsonObject
        assertEquals("USER_UNLOCK_REQUIRED", json["code"]?.jsonPrimitive?.content)
        assertEquals("sess-lock", json["sessionId"]?.jsonPrimitive?.content)
        assertEquals("run-lock", json["runId"]?.jsonPrimitive?.content)

        val (titleRes, bodyRes) = ApprovalActionReceiver.feedbackStringRes(fb.kind)
        assertEquals(R.string.approval_feedback_unlock_title, titleRes)
        assertEquals(R.string.approval_feedback_unlock_body, bodyRes)
    }

    @Test
    fun `typed resolution failures post distinct feedback without canceling and preserve retry only when recoverable`() {
        data class Case(
            val result: AndroidRunRegistry.ResolveApprovalResult,
            val expectedKind: ApprovalActionReceiver.FeedbackKind,
            val expectedRetry: Boolean,
            val expectedTitleRes: Int,
            val expectedBodyRes: Int,
        )

        val cases = listOf(
            Case(
                result = AndroidRunRegistry.ResolveApprovalResult(found = false, conflict = "scope_mismatch"),
                expectedKind = ApprovalActionReceiver.FeedbackKind.SCOPE_MISMATCH,
                expectedRetry = false,
                expectedTitleRes = R.string.approval_feedback_scope_mismatch_title,
                expectedBodyRes = R.string.approval_feedback_scope_mismatch_body,
            ),
            Case(
                result = AndroidRunRegistry.ResolveApprovalResult(found = false, conflict = "ambiguous_tool_call_id"),
                expectedKind = ApprovalActionReceiver.FeedbackKind.AMBIGUOUS_TARGET,
                expectedRetry = false,
                expectedTitleRes = R.string.approval_feedback_ambiguous_title,
                expectedBodyRes = R.string.approval_feedback_ambiguous_body,
            ),
            Case(
                result = AndroidRunRegistry.ResolveApprovalResult(
                    found = false,
                    conflict = OsmatKeepAliveService.CONFLICT_SERVICE_UNAVAILABLE,
                ),
                expectedKind = ApprovalActionReceiver.FeedbackKind.SERVICE_UNAVAILABLE,
                expectedRetry = true,
                expectedTitleRes = R.string.approval_feedback_service_unavailable_title,
                expectedBodyRes = R.string.approval_feedback_service_unavailable_body,
            ),
            Case(
                result = AndroidRunRegistry.ResolveApprovalResult(found = false),
                expectedKind = ApprovalActionReceiver.FeedbackKind.NOT_FOUND,
                expectedRetry = false,
                expectedTitleRes = R.string.approval_feedback_not_found_title,
                expectedBodyRes = R.string.approval_feedback_not_found_body,
            ),
        )

        for ((idx, tc) in cases.withIndex()) {
            val events = mutableListOf<Pair<String, String>>()
            val cancelled = mutableListOf<Int>()
            val feedbacks = mutableListOf<ApprovalActionReceiver.InlineFeedback>()
            val ok = ApprovalActionReceiver.handleInlineDecision(
                action = ApprovalActionReceiver.ACTION_DENY,
                approvalId = "appr-fail-$idx",
                notifId = 300_300 + idx,
                keyguardLocked = true,
                resolve = { _, _, _, _, _, _ -> tc.result },
                publish = { evt, payload -> events.add(evt to payload) },
                cancelNotification = { cancelled.add(it) },
                postFeedback = { feedbacks.add(it) },
                sessionId = "sess-$idx",
                runId = "run-$idx",
                nowMs = 2_000L + idx,
            )

            assertFalse(ok)
            assertTrue(cancelled.isEmpty(), "Failure ${tc.expectedKind} must not silently cancel notification")
            val fb = feedbacks.single()
            assertEquals(tc.expectedKind, fb.kind)
            assertEquals(tc.expectedRetry, fb.kind.includeRetryActions)
            val (titleRes, bodyRes) = ApprovalActionReceiver.feedbackStringRes(fb.kind)
            assertEquals(tc.expectedTitleRes, titleRes)
            assertEquals(tc.expectedBodyRes, bodyRes)

            val (evtName, evtBody) = events.single()
            assertEquals("approval.failed", evtName)
            val json = Json.parseToJsonElement(evtBody) as JsonObject
            assertEquals(tc.expectedKind.code, json["code"]?.jsonPrimitive?.content)
            assertEquals(tc.result.conflict, json["conflict"]?.jsonPrimitive?.content)
        }
    }

    @Test
    fun `decision extras map attaches trimmed scope fields and omits blank values`() {
        val scoped = OsmatKeepAliveService.buildDecisionExtrasMap(
            approvalId = "  appr-1  ",
            sessionId = "  sess-a  ",
            runId = "  run-1  ",
        )
        assertEquals(
            mapOf(
                ApprovalActionReceiver.EXTRA_APPROVAL_ID to "appr-1",
                ApprovalActionReceiver.EXTRA_SESSION_ID to "sess-a",
                ApprovalActionReceiver.EXTRA_RUN_ID to "run-1",
            ),
            scoped,
        )

        val unscoped = OsmatKeepAliveService.buildDecisionExtrasMap(
            approvalId = "appr-2",
            sessionId = "   ",
            runId = null,
        )
        assertEquals(mapOf(ApprovalActionReceiver.EXTRA_APPROVAL_ID to "appr-2"), unscoped)
        assertNull(unscoped[ApprovalActionReceiver.EXTRA_SESSION_ID])
        assertNull(unscoped[ApprovalActionReceiver.EXTRA_RUN_ID])
    }

    @Test
    fun `resolveInlineApproval reports service_unavailable when keep-alive service is inactive`() {
        val result = OsmatKeepAliveService.resolveInlineApproval(
            approvalId = "appr-offline",
            approved = true,
            sessionId = "sess-a",
            runId = "run-a",
        )
        assertFalse(result.found)
        assertEquals(OsmatKeepAliveService.CONFLICT_SERVICE_UNAVAILABLE, result.conflict)
        assertEquals(
            ApprovalActionReceiver.FeedbackKind.SERVICE_UNAVAILABLE,
            ApprovalActionReceiver.classifyFailure(result),
        )
    }

    @Test
    fun `end-to-end scoped resolution disambiguates concurrent runs sharing toolCallId and supports legacy unscoped intents`() = runBlocking {
        val registry = AndroidRunRegistry()
        try {
            val readyA = CompletableDeferred<Unit>()
            val readyB = CompletableDeferred<Unit>()
            val decisionA = CompletableDeferred<AndroidRunRegistry.ApprovalDecision>()
            val decisionB = CompletableDeferred<AndroidRunRegistry.ApprovalDecision>()

            val runA = registry.startDetachedRun(runId = "run-A", sessionId = "sess-A") { handle ->
                val d = handle.awaitApproval(
                    turn = 1,
                    toolCallId = "tc-shared",
                    toolName = "bash",
                    input = buildJsonObject {},
                    code = "HIGH_RISK",
                    reason = "run A command",
                    risk = "high",
                    onInlineNotify = { _, _ -> readyA.complete(Unit) },
                )
                decisionA.complete(d)
            }
            val runB = registry.startDetachedRun(runId = "run-B", sessionId = "sess-B") { handle ->
                val d = handle.awaitApproval(
                    turn = 1,
                    toolCallId = "tc-shared",
                    toolName = "bash",
                    input = buildJsonObject {},
                    code = "HIGH_RISK",
                    reason = "run B command",
                    risk = "high",
                    onInlineNotify = { _, _ -> readyB.complete(Unit) },
                )
                decisionB.complete(d)
            }

            withTimeout(5_000L) {
                readyA.await()
                readyB.await()
            }
            assertNotEquals(runA, runB)

            // 1) Legacy unscoped intent on shared toolCallId returns AMBIGUOUS_TARGET without canceling or resolving either run
            val ambiguousCancelled = mutableListOf<Int>()
            val ambiguousFeedbacks = mutableListOf<ApprovalActionReceiver.InlineFeedback>()
            val ambiguousOk = ApprovalActionReceiver.handleInlineDecision(
                action = ApprovalActionReceiver.ACTION_APPROVE,
                approvalId = "tc-shared",
                notifId = 300_500,
                keyguardLocked = false,
                resolve = { id, approved, allow, reason, sid, rid ->
                    registry.resolveApproval(id, approved, allow, reason, sid, rid)
                },
                publish = { _, _ -> },
                cancelNotification = { ambiguousCancelled.add(it) },
                postFeedback = { ambiguousFeedbacks.add(it) },
            )
            assertFalse(ambiguousOk)
            assertTrue(ambiguousCancelled.isEmpty())
            assertEquals(ApprovalActionReceiver.FeedbackKind.AMBIGUOUS_TARGET, ambiguousFeedbacks.single().kind)
            assertFalse(decisionA.isCompleted)
            assertFalse(decisionB.isCompleted)

            // 2) Wrong scope returns SCOPE_MISMATCH without resolving either run
            val mismatchFeedbacks = mutableListOf<ApprovalActionReceiver.InlineFeedback>()
            val mismatchOk = ApprovalActionReceiver.handleInlineDecision(
                action = ApprovalActionReceiver.ACTION_APPROVE,
                approvalId = "tc-shared",
                notifId = 300_501,
                keyguardLocked = false,
                resolve = { id, approved, allow, reason, sid, rid ->
                    registry.resolveApproval(id, approved, allow, reason, sid, rid)
                },
                publish = { _, _ -> },
                cancelNotification = {},
                postFeedback = { mismatchFeedbacks.add(it) },
                sessionId = "sess-A",
                runId = runB,
            )
            assertFalse(mismatchOk)
            assertEquals(ApprovalActionReceiver.FeedbackKind.SCOPE_MISMATCH, mismatchFeedbacks.single().kind)
            assertFalse(decisionA.isCompleted)
            assertFalse(decisionB.isCompleted)

            // 3) Properly scoped intent resolves ONLY run A and dismisses its notification
            val resolvedACancelled = mutableListOf<Int>()
            val resolvedAFeedbacks = mutableListOf<ApprovalActionReceiver.InlineFeedback>()
            val okA = ApprovalActionReceiver.handleInlineDecision(
                action = ApprovalActionReceiver.ACTION_APPROVE,
                approvalId = "tc-shared",
                notifId = 300_502,
                keyguardLocked = false,
                resolve = { id, approved, allow, reason, sid, rid ->
                    registry.resolveApproval(id, approved, allow, reason, sid, rid)
                },
                publish = { _, _ -> },
                cancelNotification = { resolvedACancelled.add(it) },
                postFeedback = { resolvedAFeedbacks.add(it) },
                sessionId = "sess-A",
                runId = runA,
            )
            assertTrue(okA)
            assertEquals(listOf(300_502), resolvedACancelled)
            assertTrue(resolvedAFeedbacks.isEmpty())
            assertTrue(withTimeout(5_000L) { decisionA.await() }.approved)
            assertFalse(decisionB.isCompleted, "Approving run A must not affect concurrent run B")

            // 4) Now only run B remains pending: legacy unscoped intent without sessionId/runId still works when unambiguous
            val resolvedBCancelled = mutableListOf<Int>()
            val okB = ApprovalActionReceiver.handleInlineDecision(
                action = ApprovalActionReceiver.ACTION_DENY,
                approvalId = "tc-shared",
                notifId = 300_503,
                keyguardLocked = true,
                resolve = { id, approved, allow, reason, sid, rid ->
                    registry.resolveApproval(id, approved, allow, reason, sid, rid)
                },
                publish = { _, _ -> },
                cancelNotification = { resolvedBCancelled.add(it) },
            )
            assertTrue(okB)
            assertEquals(listOf(300_503), resolvedBCancelled)
            assertFalse(withTimeout(5_000L) { decisionB.await() }.approved)
        } finally {
            registry.close()
        }
    }

    @Test
    fun `rapid duplicate inline approve deny and mixed taps within TTL stay silent and re-cancel notification`() {
        val pairs = listOf(
            ApprovalActionReceiver.ACTION_APPROVE to ApprovalActionReceiver.ACTION_APPROVE,
            ApprovalActionReceiver.ACTION_DENY to ApprovalActionReceiver.ACTION_DENY,
            ApprovalActionReceiver.ACTION_APPROVE to ApprovalActionReceiver.ACTION_DENY,
        )

        for ((idx, pair) in pairs.withIndex()) {
            val (firstAction, secondAction) = pair
            val tracker = ApprovalActionReceiver.RecentInlineResolutionTracker()
            val events = mutableListOf<Pair<String, String>>()
            val cancelled = mutableListOf<Int>()
            val feedbacks = mutableListOf<ApprovalActionReceiver.InlineFeedback>()
            var pending = true
            val notifId = 300_600 + idx
            val approvalId = "appr-dup-$idx"

            val firstOk = ApprovalActionReceiver.handleInlineDecision(
                action = firstAction,
                approvalId = approvalId,
                notifId = notifId,
                keyguardLocked = false,
                resolve = { id, _, _, _, sid, rid ->
                    if (pending) {
                        pending = false
                        AndroidRunRegistry.ResolveApprovalResult(
                            found = true,
                            approvalId = id,
                            sessionId = sid,
                            runId = rid,
                        )
                    } else {
                        AndroidRunRegistry.ResolveApprovalResult(found = false)
                    }
                },
                publish = { evt, payload -> events.add(evt to payload) },
                cancelNotification = { cancelled.add(it) },
                postFeedback = { feedbacks.add(it) },
                sessionId = "sess-$idx",
                runId = "run-$idx",
                nowMs = 10_000L,
                recentResolutions = tracker,
            )
            assertTrue(firstOk)
            assertEquals(listOf("approval.resolved"), events.map { it.first })
            assertEquals(listOf(notifId), cancelled)
            assertTrue(feedbacks.isEmpty())

            val secondOk = ApprovalActionReceiver.handleInlineDecision(
                action = secondAction,
                approvalId = approvalId,
                notifId = notifId,
                keyguardLocked = false,
                resolve = { _, _, _, _, _, _ -> AndroidRunRegistry.ResolveApprovalResult(found = false) },
                publish = { evt, payload -> events.add(evt to payload) },
                cancelNotification = { cancelled.add(it) },
                postFeedback = { feedbacks.add(it) },
                sessionId = "sess-$idx",
                runId = "run-$idx",
                nowMs = 10_000L + ApprovalActionReceiver.RECENT_RESOLUTION_TTL_MS,
                recentResolutions = tracker,
            )
            assertTrue(secondOk)
            assertEquals(listOf("approval.resolved"), events.map { it.first })
            assertEquals(listOf(notifId, notifId), cancelled)
            assertTrue(feedbacks.isEmpty())
        }
    }

    @Test
    fun `taps after TTL expiry genuinely expired approvals and different scopes still emit NOT_FOUND feedback`() {
        val tracker = ApprovalActionReceiver.RecentInlineResolutionTracker()
        val resolvedOk = ApprovalActionReceiver.handleInlineDecision(
            action = ApprovalActionReceiver.ACTION_APPROVE,
            approvalId = "tc-shared",
            notifId = 300_700,
            keyguardLocked = false,
            resolve = { _, _, _, _, sid, rid ->
                AndroidRunRegistry.ResolveApprovalResult(
                    found = true,
                    approvalId = "appr-A",
                    sessionId = sid,
                    runId = rid,
                )
            },
            publish = { _, _ -> },
            cancelNotification = {},
            sessionId = "sess-A",
            runId = "run-A",
            nowMs = 20_000L,
            recentResolutions = tracker,
        )
        assertTrue(resolvedOk)

        data class NotFoundCase(
            val label: String,
            val approvalId: String,
            val sessionId: String?,
            val runId: String?,
            val nowMs: Long,
        )

        val cases = listOf(
            NotFoundCase("genuinely expired approval", "appr-never-resolved", "sess-A", "run-A", 20_500L),
            NotFoundCase("different sessionId", "tc-shared", "sess-B", "run-A", 20_500L),
            NotFoundCase("different runId", "tc-shared", "sess-A", "run-B", 20_500L),
            NotFoundCase("after TTL expiry", "tc-shared", "sess-A", "run-A", 20_000L + ApprovalActionReceiver.RECENT_RESOLUTION_TTL_MS + 1L),
        )

        for ((idx, tc) in cases.withIndex()) {
            val events = mutableListOf<Pair<String, String>>()
            val cancelled = mutableListOf<Int>()
            val feedbacks = mutableListOf<ApprovalActionReceiver.InlineFeedback>()
            val ok = ApprovalActionReceiver.handleInlineDecision(
                action = ApprovalActionReceiver.ACTION_APPROVE,
                approvalId = tc.approvalId,
                notifId = 300_710 + idx,
                keyguardLocked = false,
                resolve = { _, _, _, _, _, _ -> AndroidRunRegistry.ResolveApprovalResult(found = false) },
                publish = { evt, payload -> events.add(evt to payload) },
                cancelNotification = { cancelled.add(it) },
                postFeedback = { feedbacks.add(it) },
                sessionId = tc.sessionId,
                runId = tc.runId,
                nowMs = tc.nowMs,
                recentResolutions = tracker,
            )
            assertFalse(ok, tc.label)
            assertTrue(cancelled.isEmpty(), tc.label)
            assertEquals(ApprovalActionReceiver.FeedbackKind.NOT_FOUND, feedbacks.single().kind, tc.label)
            val (evtName, evtBody) = events.single()
            assertEquals("approval.failed", evtName, tc.label)
            val json = Json.parseToJsonElement(evtBody) as JsonObject
            assertEquals("APPROVAL_NOT_FOUND", json["code"]?.jsonPrimitive?.content, tc.label)
        }
    }

    @Test
    fun `in-app resolved approval still emits NOT_FOUND on stale inline notification tap`() = runBlocking {
        val registry = AndroidRunRegistry()
        val tracker = ApprovalActionReceiver.RecentInlineResolutionTracker()
        try {
            val ready = CompletableDeferred<Unit>()
            val decision = CompletableDeferred<AndroidRunRegistry.ApprovalDecision>()
            val runId = registry.startDetachedRun(runId = "run-inapp", sessionId = "sess-inapp") { handle ->
                val d = handle.awaitApproval(
                    turn = 1,
                    toolCallId = "tc-inapp",
                    toolName = "bash",
                    input = buildJsonObject {},
                    code = "HIGH_RISK",
                    reason = "in-app approval test",
                    risk = "high",
                    onInlineNotify = { _, _ -> ready.complete(Unit) },
                )
                decision.complete(d)
            }
            withTimeout(5_000L) { ready.await() }

            // Resolve directly via registry (simulating LoopbackSessionAndRunRoutes in-app HTTP POST)
            val inAppResult = registry.resolveApproval(
                approvalIdOrToolCallId = "tc-inapp",
                approved = true,
                sessionId = "sess-inapp",
                runId = runId,
            )
            assertTrue(inAppResult.found)
            assertTrue(withTimeout(5_000L) { decision.await() }.approved)

            // Tapping the stale inline notification must still report NOT_FOUND
            val events = mutableListOf<Pair<String, String>>()
            val cancelled = mutableListOf<Int>()
            val feedbacks = mutableListOf<ApprovalActionReceiver.InlineFeedback>()
            val ok = ApprovalActionReceiver.handleInlineDecision(
                action = ApprovalActionReceiver.ACTION_APPROVE,
                approvalId = "tc-inapp",
                notifId = 300_800,
                keyguardLocked = false,
                resolve = { id, approved, allow, reason, sid, rid ->
                    registry.resolveApproval(id, approved, allow, reason, sid, rid)
                },
                publish = { evt, payload -> events.add(evt to payload) },
                cancelNotification = { cancelled.add(it) },
                postFeedback = { feedbacks.add(it) },
                sessionId = "sess-inapp",
                runId = runId,
                nowMs = 30_000L,
                recentResolutions = tracker,
            )
            assertFalse(ok)
            assertTrue(cancelled.isEmpty())
            assertEquals("approval.failed", events.single().first)
            assertEquals(ApprovalActionReceiver.FeedbackKind.NOT_FOUND, feedbacks.single().kind)
        } finally {
            registry.close()
        }
    }

    @Test
    fun `typed conflicts and lockscreen guard bypass recent resolution tracker`() {
        val tracker = ApprovalActionReceiver.RecentInlineResolutionTracker()
        tracker.record(
            resolvedApprovalId = "appr-guard",
            requestedApprovalId = "appr-guard",
            sessionId = "sess-g",
            runId = "run-g",
            nowMs = 40_000L,
        )

        // Lockscreen approve still blocks
        val lockedFeedbacks = mutableListOf<ApprovalActionReceiver.InlineFeedback>()
        val lockedOk = ApprovalActionReceiver.handleInlineDecision(
            action = ApprovalActionReceiver.ACTION_APPROVE,
            approvalId = "appr-guard",
            notifId = 300_850,
            keyguardLocked = true,
            resolve = { _, _, _, _, _, _ -> error("must not resolve while locked") },
            publish = { _, _ -> },
            cancelNotification = {},
            postFeedback = { lockedFeedbacks.add(it) },
            sessionId = "sess-g",
            runId = "run-g",
            nowMs = 40_100L,
            recentResolutions = tracker,
        )
        assertFalse(lockedOk)
        assertEquals(ApprovalActionReceiver.FeedbackKind.LOCKSCREEN_UNLOCK_REQUIRED, lockedFeedbacks.single().kind)

        // Typed conflict bypasses tracker
        val conflictFeedbacks = mutableListOf<ApprovalActionReceiver.InlineFeedback>()
        val conflictOk = ApprovalActionReceiver.handleInlineDecision(
            action = ApprovalActionReceiver.ACTION_DENY,
            approvalId = "appr-guard",
            notifId = 300_851,
            keyguardLocked = false,
            resolve = { _, _, _, _, _, _ ->
                AndroidRunRegistry.ResolveApprovalResult(
                    found = false,
                    conflict = OsmatKeepAliveService.CONFLICT_SERVICE_UNAVAILABLE,
                )
            },
            publish = { _, _ -> },
            cancelNotification = {},
            postFeedback = { conflictFeedbacks.add(it) },
            sessionId = "sess-g",
            runId = "run-g",
            nowMs = 40_200L,
            recentResolutions = tracker,
        )
        assertFalse(conflictOk)
        assertEquals(ApprovalActionReceiver.FeedbackKind.SERVICE_UNAVAILABLE, conflictFeedbacks.single().kind)
    }

    @Test
    fun `tracker evicts oldest entry past 64 cap and expires entries safely on backward clock jump`() {
        val tracker = ApprovalActionReceiver.RecentInlineResolutionTracker()
        for (i in 0 until ApprovalActionReceiver.MAX_RECENT_RESOLUTIONS) {
            tracker.record(
                resolvedApprovalId = "appr-$i",
                requestedApprovalId = "appr-$i",
                sessionId = "sess-$i",
                runId = "run-$i",
                nowMs = 50_000L + i,
            )
        }
        assertTrue(tracker.wasRecentlyResolved("appr-0", "sess-0", "run-0", nowMs = 50_100L))

        // 65th entry evicts appr-0 while keeping appr-1 and appr-64
        tracker.record(
            resolvedApprovalId = "appr-64",
            requestedApprovalId = "appr-64",
            sessionId = "sess-64",
            runId = "run-64",
            nowMs = 50_200L,
        )
        assertFalse(tracker.wasRecentlyResolved("appr-0", "sess-0", "run-0", nowMs = 50_200L))
        assertTrue(tracker.wasRecentlyResolved("appr-1", "sess-1", "run-1", nowMs = 50_200L))
        assertTrue(tracker.wasRecentlyResolved("appr-64", "sess-64", "run-64", nowMs = 50_200L))

        // Backward wall-clock jump expires all entries resolved in the future safely
        assertFalse(tracker.wasRecentlyResolved("appr-64", "sess-64", "run-64", nowMs = 50_199L))
        assertFalse(tracker.wasRecentlyResolved("appr-64", "sess-64", "run-64", nowMs = 50_201L))
    }
}
