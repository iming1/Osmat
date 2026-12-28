package dev.tanner.osmat

import dev.tanner.osmat.keepalive.AndroidRunRegistry
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList

class AndroidRunRegistryApprovalCancelTest {

    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun `abortRun while awaiting approval emits RUN_ABORTED without approval_resolved and dismisses inline notification`() = runBlocking {
        val dismissed = CopyOnWriteArrayList<String>()
        val notified = CompletableDeferred<String>()
        val finished = CompletableDeferred<Unit>()
        val registry = AndroidRunRegistry(
            onApprovalDismissed = { dismissed.add(it) },
            onRunFinished = { runId -> if (runId == "run-abort-approval") finished.complete(Unit) },
        )
        try {
            registry.startDetachedRun(runId = "run-abort-approval", sessionId = "sess-abort") { handle ->
                handle.awaitApproval(
                    turn = 1,
                    toolCallId = "tc-abort",
                    toolName = "exec_shell",
                    input = buildJsonObject { put("command", "rm -rf /tmp/demo") },
                    code = "HIGH_RISK_SHELL_APPROVAL",
                    reason = "Confirm shell command",
                    risk = "high",
                    onInlineNotify = { approvalId, _ -> notified.complete(approvalId) },
                )
            }

            val approvalId = withTimeout(5_000L) { notified.await() }
            val (aborted, sessionId) = registry.abortRun("run-abort-approval")
            assertTrue(aborted)
            assertEquals("sess-abort", sessionId)
            withTimeout(5_000L) { finished.await() }

            val replay = registry.subscribe("run-abort-approval", 0L) {}.replay
            assertEquals(1, replay.count { it.event == "approval_needed" })
            assertEquals(0, replay.count { it.event == "approval_resolved" })
            val runError = replay.single { it.event == "run_error" }
            assertEquals("RUN_ABORTED", json.parseToJsonElement(runError.dataJson).jsonObject["code"]?.jsonPrimitive?.content)
            assertTrue("Posted inline notification must be dismissed on abort", approvalId in dismissed)
        } finally {
            registry.close()
        }
    }

    @Test
    fun `superseding startDetachedRun on same session cancels prior approval without approval_resolved`() = runBlocking {
        val dismissed = CopyOnWriteArrayList<String>()
        val priorNotified = CompletableDeferred<String>()
        val priorFinished = CompletableDeferred<Unit>()
        val nextCompleted = CompletableDeferred<Unit>()
        val registry = AndroidRunRegistry(
            onApprovalDismissed = { dismissed.add(it) },
            onRunFinished = { runId ->
                if (runId == "run-prior") priorFinished.complete(Unit)
                if (runId == "run-next") nextCompleted.complete(Unit)
            },
        )
        try {
            registry.startDetachedRun(runId = "run-prior", sessionId = "sess-shared") { handle ->
                handle.awaitApproval(
                    turn = 1,
                    toolCallId = "tc-prior",
                    toolName = "exec_shell",
                    input = buildJsonObject { put("command", "echo prior") },
                    code = "STRICT_MODE_APPROVAL",
                    reason = "Confirm prior command",
                    risk = "medium",
                    onInlineNotify = { approvalId, _ -> priorNotified.complete(approvalId) },
                )
            }

            val approvalId = withTimeout(5_000L) { priorNotified.await() }

            registry.startDetachedRun(runId = "run-next", sessionId = "sess-shared") { handle ->
                handle.publishEvent(
                    "run_done",
                    buildJsonObject {
                        put("type", "run_done")
                        put("ok", true)
                        put("runId", handle.runId)
                        put("sessionId", handle.sessionId)
                    }.toString(),
                )
            }

            withTimeout(5_000L) { priorFinished.await() }
            withTimeout(5_000L) { nextCompleted.await() }

            val priorReplay = registry.subscribe("run-prior", 0L) {}.replay
            assertEquals(1, priorReplay.count { it.event == "approval_needed" })
            assertEquals(0, priorReplay.count { it.event == "approval_resolved" })
            val runError = priorReplay.single { it.event == "run_error" }
            assertEquals("RUN_ABORTED", json.parseToJsonElement(runError.dataJson).jsonObject["code"]?.jsonPrimitive?.content)
            assertTrue("Superseded run must dismiss its inline approval notification", approvalId in dismissed)
        } finally {
            registry.close()
        }
    }

    @Test
    fun `abortSessionRunAndAwait cancels waiting approval without approval_resolved and dismisses notification`() = runBlocking {
        val dismissed = CopyOnWriteArrayList<String>()
        val notified = CompletableDeferred<String>()
        val registry = AndroidRunRegistry(
            onApprovalDismissed = { dismissed.add(it) },
        )
        try {
            registry.startDetachedRun(runId = "run-delete-sess", sessionId = "sess-delete") { handle ->
                handle.awaitApproval(
                    turn = 1,
                    toolCallId = "tc-delete",
                    toolName = "exec_shell",
                    input = buildJsonObject { put("command", "echo delete") },
                    code = "STRICT_MODE_APPROVAL",
                    reason = "Confirm before delete",
                    risk = "medium",
                    onInlineNotify = { approvalId, _ -> notified.complete(approvalId) },
                )
            }

            val approvalId = withTimeout(5_000L) { notified.await() }
            assertTrue(registry.abortSessionRunAndAwait("sess-delete", reason = "Session deleted."))

            val replay = registry.subscribe("run-delete-sess", 0L) {}.replay
            assertEquals(1, replay.count { it.event == "approval_needed" })
            assertEquals(0, replay.count { it.event == "approval_resolved" })
            val runError = replay.single { it.event == "run_error" }
            val errorObj = json.parseToJsonElement(runError.dataJson).jsonObject
            assertEquals("RUN_ABORTED", errorObj["code"]?.jsonPrimitive?.content)
            assertEquals("Session deleted.", errorObj["message"]?.jsonPrimitive?.content)
            assertTrue("Deleted session run must dismiss inline approval notification", approvalId in dismissed)
        } finally {
            registry.close()
        }
    }

    @Test
    fun `explicit user denial via resolveApproval still emits approval_resolved with approved false`() = runBlocking {
        val dismissed = CopyOnWriteArrayList<String>()
        val notified = CompletableDeferred<String>()
        val decisionDeferred = CompletableDeferred<AndroidRunRegistry.ApprovalDecision>()
        val finished = CompletableDeferred<Unit>()
        val registry = AndroidRunRegistry(
            onApprovalDismissed = { dismissed.add(it) },
            onRunFinished = { runId -> if (runId == "run-user-deny") finished.complete(Unit) },
        )
        try {
            registry.startDetachedRun(runId = "run-user-deny", sessionId = "sess-deny") { handle ->
                val decision = handle.awaitApproval(
                    turn = 1,
                    toolCallId = "tc-deny",
                    toolName = "exec_shell",
                    input = buildJsonObject { put("command", "rm -rf /tmp/demo") },
                    code = "HIGH_RISK_SHELL_APPROVAL",
                    reason = "Confirm shell command",
                    risk = "high",
                    onInlineNotify = { approvalId, _ -> notified.complete(approvalId) },
                )
                decisionDeferred.complete(decision)
            }

            val approvalId = withTimeout(5_000L) { notified.await() }
            val res = registry.resolveApproval(
                approvalIdOrToolCallId = approvalId,
                approved = false,
                reason = "Denied by user",
                sessionId = "sess-deny",
                runId = "run-user-deny",
            )
            assertTrue(res.found)

            val decision = withTimeout(5_000L) { decisionDeferred.await() }
            withTimeout(5_000L) { finished.await() }

            assertFalse(decision.approved)
            assertEquals("Denied by user", decision.reason)
            assertTrue("Explicit denial must dismiss inline notification", approvalId in dismissed)

            val replay = registry.subscribe("run-user-deny", 0L) {}.replay
            assertEquals(1, replay.count { it.event == "approval_needed" })
            val resolved = replay.single { it.event == "approval_resolved" }
            val resolvedObj = json.parseToJsonElement(resolved.dataJson).jsonObject
            assertEquals(approvalId, resolvedObj["approvalId"]?.jsonPrimitive?.content)
            assertFalse(resolvedObj["approved"]!!.jsonPrimitive.boolean)
            assertEquals(0, replay.count { it.event == "run_error" })
        } finally {
            registry.close()
        }
    }
}
