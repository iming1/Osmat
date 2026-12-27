package dev.tanner.osmat

import dev.tanner.osmat.keepalive.OnDeviceAgentHelpers
import dev.tanner.osmat.keepalive.OnDeviceAgentRunner
import dev.tanner.osmat.keepalive.OnDeviceCompactionSupport
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.PcSessionContextSupport
import dev.tanner.osmat.security.SecureConfigStore
import dev.tanner.osmat.security.SecureConfigStore.StoredSessionMessage
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class AndroidCompactionStagingAndCarryoverTest {

    private fun newStore(): Pair<SecureConfigStore, File> {
        val dir = Files.createTempDirectory("osmat-compaction-staging-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), LinkedHashMap(), dir)
        store.saveGatewayConfig(apiBaseUrl = "https://api.example.test/v1", apiKey = "sk-test", defaultModel = "gpt-5.4")
        return store to dir
    }

    private fun seedLongHistory(store: SecureConfigStore, sessionId: String) {
        val turns = (1..6).flatMap { i ->
            listOf(
                StoredSessionMessage("user", "Earlier user turn $i " + "history-body-$i ".repeat(24), entryId = "u$i"),
                StoredSessionMessage("assistant", "Earlier assistant turn $i " + "reply-body-$i ".repeat(24), entryId = "a$i"),
            )
        }
        store.appendStructuredMessages(sessionId, "gpt-5.4", turns)
    }

    @Test
    fun overflowRecoveryRollsBackWithoutPersistingCompactionWhenRetryFails() = runBlocking {
        val (store, dir) = newStore()
        try {
            seedLongHistory(store, "sess_ov_fail")
            val attempts = AtomicInteger(0)
            val seenSizes = mutableListOf<Int>()
            val wire = object : PhoneDirectWireClient() {
                override fun streamAgentTurn(
                    request: AgentWireRequest,
                    onThinkingDelta: (String) -> Unit,
                    onTextDelta: (String) -> Unit,
                ): AgentWireOutcome {
                    seenSizes.add(request.messages.size)
                    return if (attempts.incrementAndGet() == 1) {
                        AgentWireOutcome(
                            ok = false,
                            statusCode = 400,
                            protocol = request.protocol,
                            errorMessage = "context_length_exceeded: prompt is too long",
                        )
                    } else {
                        AgentWireOutcome(
                            ok = false,
                            statusCode = 502,
                            protocol = request.protocol,
                            errorMessage = "upstream temporary failure",
                        )
                    }
                }
            }
            val events = mutableListOf<Pair<String, String>>()
            val runner = OnDeviceAgentRunner(null, wire, store, EmbeddedPosixShell(File(dir, "ws")), null, null)
            val summary = runner.runStreaming(
                OnDeviceAgentRunner.AgentRunParams("run_ov_fail", "sess_ov_fail", "Continue analysis"),
            ) { ev, data -> events.add(ev to data) }

            assertFalse(summary.ok)
            assertEquals(2, attempts.get())
            assertTrue("Retry must use staged smaller projection", seenSizes[1] < seenSizes[0])
            assertFalse("Failed overflow retry must not emit compaction_done", events.any { it.first == "compaction_done" })

            val persisted = store.getSession("sess_ov_fail")!!.messages
            assertTrue("Failed overflow retry must persist zero compaction entries", persisted.none { it.role == "compaction" })
            assertEquals("u1", persisted.first().entryId)
            assertEquals("run_ov_fail_user", persisted.last().entryId)

            val rehydrated = OnDeviceAgentHelpers.rehydrateConversation(persisted).messages
            assertTrue(
                "Pre-overflow turns must remain intact after reload",
                rehydrated.filterIsInstance<PhoneDirectWireClient.AgentMessage.User>().any { it.content.contains("Earlier user turn 1") },
            )
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun overflowRecoveryRollsBackWithoutPersistingCompactionWhenRetryCancels() = runBlocking {
        val (store, dir) = newStore()
        try {
            seedLongHistory(store, "sess_ov_cancel")
            val cancelled = AtomicBoolean(false)
            val attempts = AtomicInteger(0)
            val wire = object : PhoneDirectWireClient() {
                override fun streamAgentTurn(
                    request: AgentWireRequest,
                    onThinkingDelta: (String) -> Unit,
                    onTextDelta: (String) -> Unit,
                ): AgentWireOutcome {
                    return if (attempts.incrementAndGet() == 1) {
                        AgentWireOutcome(
                            ok = false,
                            statusCode = 413,
                            protocol = request.protocol,
                            errorMessage = "request_too_large",
                        )
                    } else {
                        cancelled.set(true)
                        AgentWireOutcome(ok = true, statusCode = 200, protocol = request.protocol, text = "late response")
                    }
                }
            }
            val events = mutableListOf<Pair<String, String>>()
            val runner = OnDeviceAgentRunner(null, wire, store, EmbeddedPosixShell(File(dir, "ws")), null, null)
            try {
                runner.runStreaming(
                    params = OnDeviceAgentRunner.AgentRunParams("run_ov_cancel", "sess_ov_cancel", "Continue"),
                    runControl = OnDeviceAgentRunner.AgentRunControl(isCancelled = { cancelled.get() }),
                ) { ev, data -> events.add(ev to data) }
                fail("Expected CancellationException when overflow retry is cancelled")
            } catch (_: CancellationException) {
                // Expected cancellation path
            }

            assertEquals(2, attempts.get())
            assertFalse("Cancelled overflow retry must not emit compaction_done", events.any { it.first == "compaction_done" })
            val persisted = store.getSession("sess_ov_cancel")!!.messages
            assertTrue("Cancelled overflow retry must persist zero compaction entries", persisted.none { it.role == "compaction" })
            assertEquals("u1", persisted.first().entryId)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun manualCompactRejectsNonShrinkingCompactionWithHonestStatusReply() = runBlocking {
        val (store, dir) = newStore()
        try {
            store.appendStructuredMessages(
                "sess_manual_skip",
                "gpt-5.4",
                listOf(
                    StoredSessionMessage("user", "short hello", entryId = "u1"),
                    StoredSessionMessage("assistant", "short reply", entryId = "a1"),
                ),
            )
            val events = mutableListOf<Pair<String, String>>()
            val runner = OnDeviceAgentRunner(null, PhoneDirectWireClient(), store, EmbeddedPosixShell(File(dir, "ws")), null, null)
            val summary = runner.runStreaming(
                OnDeviceAgentRunner.AgentRunParams("run_manual_skip", "sess_manual_skip", "/compact focus"),
            ) { ev, data -> events.add(ev to data) }

            assertTrue(summary.ok)
            assertEquals(0, summary.turns)
            assertFalse("Non-shrinking manual /compact must not emit compaction_done", events.any { it.first == "compaction_done" })
            assertTrue("Reply must honestly report skipped compaction, got: ${summary.finalText}", summary.finalText.contains("已跳过上下文压缩"))
            assertTrue("Reply must include focus note", summary.finalText.contains("focus"))

            val persisted = store.getSession("sess_manual_skip")!!.messages
            assertTrue("Non-shrinking manual /compact must not persist a compaction entry", persisted.none { it.role == "compaction" })
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun modelSelfCheckpointRejectsNonShrinkingHandoffAndNoOpFoldOutputs() = runBlocking {
        val (store, dir) = newStore()
        try {
            // Case 1: handoff_phase on short session would grow context -> rejected
            store.appendStructuredMessages(
                "sess_self_handoff",
                "gpt-5.4",
                listOf(
                    StoredSessionMessage("user", "hi", entryId = "u1"),
                    StoredSessionMessage("assistant", "ok", entryId = "a1"),
                ),
            )
            var handoffStep = 0
            val handoffWire = object : PhoneDirectWireClient() {
                override fun streamAgentTurn(
                    request: AgentWireRequest,
                    onThinkingDelta: (String) -> Unit,
                    onTextDelta: (String) -> Unit,
                ): AgentWireOutcome {
                    val calls = if (++handoffStep == 1) {
                        val args = buildJsonObject {
                            put("action", "handoff_phase")
                            put("summary", "A verbose self-checkpoint summary that is much longer than the existing short history")
                            put("keepRecentTurns", 2)
                        }
                        listOf(AgentToolCall("cp_handoff_1", "context_checkpoint", args.toString(), args))
                    } else {
                        assertFalse(
                            "Live conversation must not contain rejected checkpoint header",
                            request.messages.any { it is AgentMessage.User && it.checkpointSummary != null },
                        )
                        emptyList()
                    }
                    return AgentWireOutcome(ok = true, statusCode = 200, protocol = request.protocol, text = if (calls.isEmpty()) "done" else "", toolCalls = calls)
                }
            }
            val handoffEvents = mutableListOf<String>()
            val handoffRunner = OnDeviceAgentRunner(null, handoffWire, store, EmbeddedPosixShell(File(dir, "ws")), null, null)
            val handoffRes = handoffRunner.runStreaming(
                OnDeviceAgentRunner.AgentRunParams("run_self_handoff", "sess_self_handoff", "go"),
            ) { ev, _ -> handoffEvents.add(ev) }
            assertTrue(handoffRes.ok)
            assertFalse("Non-shrinking handoff_phase must not emit compaction_done", handoffEvents.contains("compaction_done"))
            assertTrue(store.getSession("sess_self_handoff")!!.messages.none { it.role == "compaction" })

            // Case 2: fold_outputs when no tool outputs are foldable -> rejected even via stageCompaction directly
            val shortMsgs = listOf(
                PhoneDirectWireClient.AgentMessage.User("run check"),
                PhoneDirectWireClient.AgentMessage.Assistant(
                    "",
                    toolCalls = listOf(PhoneDirectWireClient.AgentToolCall("c1", "exec_shell", "{}", JsonObject(emptyMap()))),
                ),
                PhoneDirectWireClient.AgentMessage.ToolResult("c1", "short ok", toolName = "exec_shell"),
            )
            val stagedNoFold = OnDeviceCompactionSupport.stageCompaction(
                systemPrompt = "sys",
                messages = shortMsgs,
                preserveRecentTurns = 1,
                aggressive = false,
                focus = "fold logs",
            )
            assertEquals(0, stagedNoFold.foldedCount)
            assertFalse("foldOnly with zero folded outputs must not be committable", stagedNoFold.canCommit)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun pcSessionMergeRetainsUnresolvedCommandIdOnLocalPagesIncludingIndeterminate() {
        fun pcMsg(json: String) = StoredSessionMessage("tool", json, toolName = "pc_control")

        for (status in listOf("queued", "indeterminate", "pending")) {
            val merged = PcSessionContextSupport.mergePcSessions(
                seed = emptyList(),
                messages = listOf(
                    pcMsg("""{"runnerId":"pc-1","hubSessionId":"hub-1","cursor":10,"commandId":"cmd-$status","status":"$status","local":true}"""),
                    pcMsg("""{"runnerId":"pc-1","hubSessionId":"hub-1","cursor":14,"local":true}"""),
                ),
            )
            val session = merged.sessions.single()
            assertEquals("Status '$status' must retain commandId across local:true pages", "cmd-$status", session["commandId"]?.jsonPrimitive?.contentOrNull)
            assertEquals(status, session["status"]?.jsonPrimitive?.contentOrNull)
            assertEquals("14", session["after"]?.jsonPrimitive?.contentOrNull)
        }

        val resolved = PcSessionContextSupport.mergePcSessions(
            seed = emptyList(),
            messages = listOf(
                pcMsg("""{"runnerId":"pc-1","hubSessionId":"hub-1","cursor":10,"commandId":"cmd-done","status":"indeterminate","local":true}"""),
                pcMsg("""{"runnerId":"pc-1","hubSessionId":"hub-1","cursor":20,"commandId":"cmd-done","status":"completed","local":true}"""),
            ),
        )
        val resolvedSession = resolved.sessions.single()
        assertNull("Resolved local:true status must clear commandId", resolvedSession["commandId"])
        assertEquals("completed", resolvedSession["status"]?.jsonPrimitive?.contentOrNull)
    }

    @Test
    fun pcSessionMergeRestoresPrioritizesAndSerializesHasMoreAcrossEightSessionCap() {
        fun pcMsg(json: String) = StoredSessionMessage("tool", json, toolName = "pc_control")

        val seedHasMore = buildJsonObject {
            put("runnerId", "pc-seed")
            put("hubSessionId", "hub-seed")
            put("after", 5)
            put("has_more", true)
        }
        val idlePages = (1..8).map { i ->
            pcMsg("""{"runnerId":"pc-idle-$i","hubSessionId":"hub-idle-$i","cursor":$i,"state":"idle"}""")
        }
        val mergedFromSeed = PcSessionContextSupport.mergePcSessions(
            seed = listOf(seedHasMore),
            messages = idlePages,
            cap = PcSessionContextSupport.MAX_RETAINED_PC_SESSIONS,
        )
        assertEquals(8, mergedFromSeed.sessions.size)
        val keptSeed = mergedFromSeed.sessions.firstOrNull { it["hubSessionId"]?.jsonPrimitive?.contentOrNull == "hub-seed" }
        assertTrue("Session with restored has_more:true must be prioritized inside the 8-session cap", keptSeed != null)
        assertEquals(true, keptSeed!!["has_more"]?.jsonPrimitive?.booleanOrNull)

        // Newer page with has_more:false clears has_more from serialized output
        val cleared = PcSessionContextSupport.mergePcSessions(
            seed = listOf(seedHasMore),
            messages = listOf(pcMsg("""{"runnerId":"pc-seed","hubSessionId":"hub-seed","cursor":9,"has_more":false}""")),
        )
        assertNull("has_more must be omitted when false", cleared.sessions.single()["has_more"])
    }

    @Test
    fun pcSessionMergeResolvesLegacyEmptyToolNameViaToolCallIndex() {
        val messages = listOf(
            StoredSessionMessage(
                role = "assistant",
                content = "",
                toolCalls = listOf(
                    SecureConfigStore.StoredToolCall("tc_legacy_pc", "pc_control"),
                    SecureConfigStore.StoredToolCall("tc_legacy_shell", "exec_shell"),
                ),
            ),
            StoredSessionMessage(
                role = "tool",
                content = """{"runnerId":"pc-legacy","hubSessionId":"hub-legacy","cursor":27,"commandId":"cmd-legacy","status":"indeterminate","state":"running","code":"COMMAND_OUTCOME_UNKNOWN","has_more":true,"local":true}""",
                toolCallId = "tc_legacy_pc",
                toolName = "",
            ),
            StoredSessionMessage(
                role = "tool",
                content = """{"runnerId":"pc-ignored","hubSessionId":"hub-ignored","cursor":99}""",
                toolCallId = "tc_legacy_shell",
                toolName = "",
            ),
        )

        assertTrue(
            "hasFoldablePcControl must recognize legacy empty toolName resolved via toolCallId",
            PcSessionContextSupport.hasFoldablePcControl(messages, 0, messages.size),
        )

        val merged = PcSessionContextSupport.mergePcSessions(seed = emptyList(), messages = messages)
        assertTrue("sawPcControl must be true for resolved legacy row", merged.sawPcControl)
        assertEquals(1, merged.sessions.size)
        val session = merged.sessions.single()
        assertEquals("pc-legacy", session["runnerId"]?.jsonPrimitive?.contentOrNull)
        assertEquals("hub-legacy", session["hubSessionId"]?.jsonPrimitive?.contentOrNull)
        assertEquals("27", session["after"]?.jsonPrimitive?.contentOrNull)
        assertEquals("cmd-legacy", session["commandId"]?.jsonPrimitive?.contentOrNull)
        assertEquals("indeterminate", session["status"]?.jsonPrimitive?.contentOrNull)
        assertEquals("running", session["state"]?.jsonPrimitive?.contentOrNull)
        assertEquals("COMMAND_OUTCOME_UNKNOWN", session["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals(true, session["has_more"]?.jsonPrimitive?.booleanOrNull)
    }

    @Test
    fun foldOnlyPreservesOriginalPrefixAvoidsConsecutiveUsersAndEmbedsCappedFocusNote() {
        val originalPrompt = PhoneDirectWireClient.AgentMessage.User("Analyze verbose build log and summarize findings")
        val longFocus = "  " + "Folded build log details ".repeat(8) + "TAIL_BEYOND_140  "
        val messages = listOf(
            originalPrompt,
            PhoneDirectWireClient.AgentMessage.Assistant(
                "Reading build log",
                toolCalls = listOf(PhoneDirectWireClient.AgentToolCall("tc_1", "read_file", "{}", JsonObject(emptyMap()))),
            ),
            PhoneDirectWireClient.AgentMessage.ToolResult("tc_1", "WARN build line payload ".repeat(60), toolName = "read_file"),
            PhoneDirectWireClient.AgentMessage.Assistant(
                "Folding old log",
                toolCalls = listOf(PhoneDirectWireClient.AgentToolCall("tc_2", "context_checkpoint", "{}", JsonObject(emptyMap()))),
            ),
            PhoneDirectWireClient.AgentMessage.ToolResult("tc_2", """{"queued":true}""", toolName = "context_checkpoint"),
        )

        val staged = OnDeviceCompactionSupport.stageCompaction(
            systemPrompt = "sys",
            messages = messages,
            preserveRecentTurns = 1,
            aggressive = false,
            focus = longFocus,
        )

        assertTrue(staged.foldOnly)
        assertTrue(staged.canCommit)
        assertEquals(1, staged.foldedCount)
        assertEquals(longFocus.trim(), staged.summary)
        assertEquals(messages.size, staged.projected.size)
        assertEquals("messages[0] must remain the original user prompt verbatim", originalPrompt, staged.projected[0])
        assertNull("messages[0] must not become a synthetic checkpoint", (staged.projected[0] as PhoneDirectWireClient.AgentMessage.User).checkpointSummary)
        assertTrue("messages[1] must remain Assistant with no consecutive leading user turns", staged.projected[1] is PhoneDirectWireClient.AgentMessage.Assistant)

        val folded = staged.projected[2] as PhoneDirectWireClient.AgentMessage.ToolResult
        val expectedNote = longFocus.trim().take(140)
        assertTrue("Folded placeholder must start with [Folded read_file, ", folded.content.startsWith("[Folded read_file, "))
        assertTrue("Folded placeholder must embed capped focus note", folded.content.contains(expectedNote))
        assertFalse("Folded placeholder must cap focus note at 140 chars", folded.content.contains("TAIL_BEYOND_140"))
        assertEquals(messages.last(), staged.projected.last())
    }

    @Test
    fun foldOnlyAfterLongCheckpointPreservesHeaderVerbatimAndSkipsAlreadyFoldedToolResults() {
        val longSummary = "HEAD_MARKER_001 " + "checkpoint-detail-segment ".repeat(70) + "TAIL_MARKER_999"
        assertTrue("Fixture checkpoint summary must exceed 1200 chars", longSummary.length > 1200)
        val priorCheckpoint = PhoneDirectWireClient.AgentMessage.User(
            content = "[Context Checkpoint Summary]\nInitial request: Deploy release\n$longSummary",
            checkpointSummary = longSummary,
        )
        val alreadyFoldedShort = PhoneDirectWireClient.AgentMessage.ToolResult(
            toolCallId = "tc_old_1",
            content = "[Folded exec_shell, 1800 chars: earlier fold]",
            toolName = "exec_shell",
        )
        val alreadyFoldedLong = PhoneDirectWireClient.AgentMessage.ToolResult(
            toolCallId = "tc_old_2",
            content = "[Folded exec_shell, 3200 chars: " + "already-folded-note ".repeat(14) + "]",
            toolName = "exec_shell",
        )
        val freshLargeOutput = PhoneDirectWireClient.AgentMessage.ToolResult(
            toolCallId = "tc_new",
            content = "FRESH_VERBOSE_OUTPUT ".repeat(80),
            toolName = "exec_shell",
        )
        val messages = listOf(
            priorCheckpoint,
            PhoneDirectWireClient.AgentMessage.Assistant(
                "Step 1",
                toolCalls = listOf(
                    PhoneDirectWireClient.AgentToolCall("tc_old_1", "exec_shell", "{}", JsonObject(emptyMap())),
                    PhoneDirectWireClient.AgentToolCall("tc_old_2", "exec_shell", "{}", JsonObject(emptyMap())),
                ),
            ),
            alreadyFoldedShort,
            alreadyFoldedLong,
            PhoneDirectWireClient.AgentMessage.Assistant(
                "Step 2",
                toolCalls = listOf(PhoneDirectWireClient.AgentToolCall("tc_new", "exec_shell", "{}", JsonObject(emptyMap()))),
            ),
            freshLargeOutput,
            PhoneDirectWireClient.AgentMessage.Assistant(
                "Step 3",
                toolCalls = listOf(PhoneDirectWireClient.AgentToolCall("tc_recent", "context_checkpoint", "{}", JsonObject(emptyMap()))),
            ),
            PhoneDirectWireClient.AgentMessage.ToolResult("tc_recent", """{"queued":true}""", toolName = "context_checkpoint"),
        )

        val firstPass = OnDeviceCompactionSupport.stageCompaction(
            systemPrompt = "sys",
            messages = messages,
            preserveRecentTurns = 1,
            aggressive = false,
            focus = "Fold second pass logs",
        )

        assertTrue(firstPass.canCommit)
        assertEquals(1, firstPass.foldedCount)
        assertEquals("Prior >1200-char checkpoint must be preserved byte-for-byte", priorCheckpoint, firstPass.projected[0])
        assertTrue(
            "Prior checkpoint head must not be truncated",
            (firstPass.projected[0] as PhoneDirectWireClient.AgentMessage.User).content.contains("HEAD_MARKER_001"),
        )
        assertEquals("Already-folded short tool result must remain untouched", alreadyFoldedShort, firstPass.projected[2])
        assertEquals("Already-folded >240-char tool result must remain untouched", alreadyFoldedLong, firstPass.projected[3])
        val foldedNew = firstPass.projected[5] as PhoneDirectWireClient.AgentMessage.ToolResult
        assertTrue(foldedNew.content.startsWith("[Folded exec_shell, ${freshLargeOutput.content.length} chars: Fold second pass logs]"))

        val secondPass = OnDeviceCompactionSupport.stageCompaction(
            systemPrompt = "sys",
            messages = firstPass.projected,
            preserveRecentTurns = 1,
            aggressive = false,
            focus = "No-op repeat fold",
        )
        assertEquals(0, secondPass.foldedCount)
        assertFalse("Repeat fold with no new foldable outputs must not commit", secondPass.canCommit)
        assertEquals(priorCheckpoint, secondPass.projected[0])
    }

    @Test
    fun runnerFreezesSystemPromptAcrossFoldOutputsAndRefreshesOnHandoffPhase() = runBlocking {
        val (store, dir) = newStore()
        try {
            store.manageMemory("memory", "add", "INITIAL_STABLE_MEMORY_CANARY", "")
            val wsDir = File(dir, "ws").apply { mkdirs() }
            File(wsDir, "build.log").writeText("WARN verbose build line ".repeat(120))
            seedLongHistory(store, "sess_fold_prompt_freeze")

            val seenPrompts = mutableListOf<String>()
            val seenFirstMessages = mutableListOf<PhoneDirectWireClient.AgentMessage>()
            var step = 0
            val wire = object : PhoneDirectWireClient() {
                override fun streamAgentTurn(
                    request: AgentWireRequest,
                    onThinkingDelta: (String) -> Unit,
                    onTextDelta: (String) -> Unit,
                ): AgentWireOutcome {
                    seenPrompts.add(request.systemPrompt)
                    seenFirstMessages.add(request.messages.first())
                    val calls = when (++step) {
                        1 -> {
                            val memArgs = buildJsonObject {
                                put("operation", "add")
                                put("target", "memory")
                                put("content", "MID_EPOCH_MEMORY_CANARY")
                            }
                            val readArgs = buildJsonObject { put("path", "build.log") }
                            listOf(
                                AgentToolCall("mem_update_01", "memory_manage", memArgs.toString(), memArgs),
                                AgentToolCall("read_build_log_01", "read_file", readArgs.toString(), readArgs),
                            )
                        }
                        2 -> {
                            val foldArgs = buildJsonObject {
                                put("action", "fold_outputs")
                                put("summary", "Folded build.log read output")
                                put("keepRecentTurns", 1)
                            }
                            listOf(AgentToolCall("cp_fold_01", "context_checkpoint", foldArgs.toString(), foldArgs))
                        }
                        3 -> {
                            val folded = request.messages.filterIsInstance<AgentMessage.ToolResult>().first { it.toolCallId == "read_build_log_01" }
                            assertTrue("read_file output must be folded in place", folded.content.startsWith("[Folded read_file, "))
                            assertTrue("fold note must be embedded in placeholder", folded.content.contains("Folded build.log read output"))
                            val handoffArgs = buildJsonObject {
                                put("action", "handoff_phase")
                                put("summary", "Phase 1 done")
                                put("keepRecentTurns", 1)
                            }
                            listOf(AgentToolCall("cp_handoff_01", "context_checkpoint", handoffArgs.toString(), handoffArgs))
                        }
                        else -> emptyList()
                    }
                    return AgentWireOutcome(
                        ok = true,
                        statusCode = 200,
                        protocol = request.protocol,
                        text = if (calls.isEmpty()) "all done" else "",
                        toolCalls = calls,
                    )
                }
            }

            val runner = OnDeviceAgentRunner(null, wire, store, EmbeddedPosixShell(wsDir), null, null)
            val summary = runner.runStreaming(
                OnDeviceAgentRunner.AgentRunParams("run_fold_freeze", "sess_fold_prompt_freeze", "Analyze build.log"),
            ) { _, _ -> }

            assertTrue(summary.ok)
            assertEquals(4, seenPrompts.size)
            assertTrue("Turn 1 prompt must include initial memory", seenPrompts[0].contains("INITIAL_STABLE_MEMORY_CANARY"))
            assertFalse("Turn 1 prompt must not include mid-epoch memory", seenPrompts[0].contains("MID_EPOCH_MEMORY_CANARY"))
            assertEquals("Turn 2 prompt must remain frozen before fold", seenPrompts[0], seenPrompts[1])
            assertEquals("Turn 3 prompt must remain frozen across fold_outputs", seenPrompts[0], seenPrompts[2])
            assertEquals("messages[0] must stay identical across fold_outputs", seenFirstMessages[0], seenFirstMessages[2])
            assertFalse("Turn 3 prompt must still omit mid-epoch memory", seenPrompts[2].contains("MID_EPOCH_MEMORY_CANARY"))
            assertTrue("Turn 4 prompt must refresh after handoff_phase", seenPrompts[3].contains("MID_EPOCH_MEMORY_CANARY"))
            val postHandoffFirst = seenFirstMessages[3] as PhoneDirectWireClient.AgentMessage.User
            assertTrue(
                "handoff_phase must write [Context Checkpoint Summary] at messages[0]",
                postHandoffFirst.checkpointSummary != null && postHandoffFirst.content.startsWith("[Context Checkpoint Summary]\n"),
            )
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun rehydrateConversationAfterFoldOutputsMatchesLivePostFoldMessages() = runBlocking {
        val (store, dir) = newStore()
        try {
            val wsDir = File(dir, "ws").apply { mkdirs() }
            File(wsDir, "verbose.log").writeText("INFO log payload ".repeat(140))

            var livePostFoldMessages: List<PhoneDirectWireClient.AgentMessage> = emptyList()
            var step = 0
            val wire = object : PhoneDirectWireClient() {
                override fun streamAgentTurn(
                    request: AgentWireRequest,
                    onThinkingDelta: (String) -> Unit,
                    onTextDelta: (String) -> Unit,
                ): AgentWireOutcome {
                    val calls = when (++step) {
                        1 -> {
                            val readArgs = buildJsonObject { put("path", "verbose.log") }
                            listOf(AgentToolCall("r_rehyd", "read_file", readArgs.toString(), readArgs))
                        }
                        2 -> {
                            val foldArgs = buildJsonObject {
                                put("action", "fold_outputs")
                                put("summary", "Folded verbose.log after inspection")
                                put("keepRecentTurns", 1)
                            }
                            listOf(AgentToolCall("cp_rehyd", "context_checkpoint", foldArgs.toString(), foldArgs))
                        }
                        else -> {
                            livePostFoldMessages = request.messages.toList()
                            emptyList()
                        }
                    }
                    return AgentWireOutcome(
                        ok = true,
                        statusCode = 200,
                        protocol = request.protocol,
                        text = if (calls.isEmpty()) "Folded cleanly." else "",
                        toolCalls = calls,
                    )
                }
            }

            val prompt = "Inspect verbose.log and fold output"
            val runner = OnDeviceAgentRunner(null, wire, store, EmbeddedPosixShell(wsDir), null, null)
            val summary = runner.runStreaming(
                OnDeviceAgentRunner.AgentRunParams("run_fold_rehyd", "sess_fold_rehyd", prompt),
            ) { _, _ -> }

            assertTrue(summary.ok)
            assertTrue("Expected live post-fold messages snapshot", livePostFoldMessages.isNotEmpty())

            val persisted = store.getSession("sess_fold_rehyd")!!.messages
            val foldEntry = persisted.firstOrNull { it.role == "compaction" && it.foldOnly }
            assertTrue("Persisted compaction record with foldOnly=true must exist", foldEntry != null)
            assertEquals("Folded verbose.log after inspection", foldEntry!!.content)

            val reloaded = OnDeviceAgentHelpers.rehydrateConversation(persisted).messages
            assertEquals(
                "Cold reload via rehydrateConversation must match live post-fold messages exactly",
                livePostFoldMessages,
                reloaded.subList(0, livePostFoldMessages.size),
            )
            assertEquals(PhoneDirectWireClient.AgentMessage.User(prompt), reloaded[0])
            assertTrue("reloaded[1] must be Assistant with no consecutive user turns", reloaded[1] is PhoneDirectWireClient.AgentMessage.Assistant)
            assertEquals("Folded cleanly.", (reloaded.last() as PhoneDirectWireClient.AgentMessage.Assistant).content)
        } finally {
            dir.deleteRecursively()
        }
    }
}
