package dev.tanner.osmat

import dev.tanner.osmat.keepalive.OnDeviceAgentHelpers
import dev.tanner.osmat.keepalive.OnDeviceAgentRunner
import dev.tanner.osmat.keepalive.OnDeviceCompactionSupport
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import dev.tanner.osmat.security.SecureConfigStore.StoredSessionMessage
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicInteger

/**
 * Regression tests for:
 * 1. Unconditional overflow folding of kept tool results when dropping earlier turns saves tokens.
 * 2. Cold-start persistence of overflow-folded state across SecureConfigStore JSON reload.
 * 3. Backward-compatible deserialization of legacy StoredSessionMessage JSON without foldAllKeptToolResults.
 * 4. Isolated manual /compact preserving real recent turns across consecutive invocations.
 *
 * Author: Tanner
 */
class AndroidOverflowFoldAndCompactIsolationTest {

    private fun newStore(dir: File? = null): Pair<SecureConfigStore, File> {
        val targetDir = dir ?: Files.createTempDirectory("osmat-ov-fold-compact-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), LinkedHashMap(), targetDir)
        store.saveGatewayConfig(apiBaseUrl = "https://api.example.test/v1", apiKey = "sk-test", defaultModel = "gpt-5.4")
        return store to targetDir
    }

    @Test
    fun overflowRecoveryUnconditionallyFoldsOversizedKeptToolResultEvenWhenEarlierTurnDropSavesTokens() = runBlocking {
        val oversizedPayload = "LOG_LINE_DATA_0123456789 ".repeat(12_000) // 300,000 chars (~75,000 tokens)
        val earlierBody = "earlier-turn-details ".repeat(140) // ~2,940 chars (~735 tokens)
        val messages = listOf(
            PhoneDirectWireClient.AgentMessage.User("Turn 1: $earlierBody"),
            PhoneDirectWireClient.AgentMessage.Assistant("Turn 1 reply: $earlierBody"),
            PhoneDirectWireClient.AgentMessage.User("Turn 2: inspect huge log"),
            PhoneDirectWireClient.AgentMessage.Assistant(
                content = "",
                toolCalls = listOf(PhoneDirectWireClient.AgentToolCall("tc_big", "read_file", "{}", JsonObject(emptyMap()))),
            ),
            PhoneDirectWireClient.AgentMessage.ToolResult("tc_big", oversizedPayload, isError = false, toolName = "read_file"),
        )

        val staged = OnDeviceCompactionSupport.stageCompaction(
            systemPrompt = "sys",
            messages = messages,
            preserveRecentTurns = 1,
            aggressive = true,
            focus = "Context limit",
            overflowRecovery = true,
        )

        assertTrue("Overflow staging must shrink context (${staged.tokensBefore} -> ${staged.tokensAfter})", staged.canCommit)
        assertTrue("Overflow staging must set foldAllKeptToolResults=true", staged.foldAllKeptToolResults)
        assertTrue(
            "Overflow recovery must fold 300KB kept tool result below 200 tokens (before=${staged.tokensBefore}, after=${staged.tokensAfter}, folded=${staged.foldedCount})",
            staged.tokensAfter < 200,
        )
        assertEquals("Expected 1 folded tool result", 1, staged.foldedCount)
        val keptTool = staged.projected.filterIsInstance<PhoneDirectWireClient.AgentMessage.ToolResult>().single()
        assertTrue("Kept tool result must be folded placeholder, got length=${keptTool.content.length}", keptTool.content.startsWith("[Folded read_file, "))

        // End-to-end single-retry runner verification with the same oversized-tool + earlier-turn shape.
        val (store, dir) = newStore()
        try {
            store.appendStructuredMessages(
                "sess_ov_uncond",
                "gpt-5.4",
                listOf(
                    StoredSessionMessage("user", "Turn 1: $earlierBody", entryId = "u1"),
                    StoredSessionMessage("assistant", "Turn 1 reply: $earlierBody", entryId = "a1"),
                    StoredSessionMessage("user", "Turn 2: inspect huge log", entryId = "u2"),
                    StoredSessionMessage(
                        role = "assistant",
                        content = "",
                        entryId = "a2",
                        toolCalls = listOf(SecureConfigStore.StoredToolCall("tc_big", "read_file", "{}")),
                    ),
                    StoredSessionMessage("tool", oversizedPayload, entryId = "t2", toolCallId = "tc_big", toolName = "read_file"),
                ),
            )
            val attempts = AtomicInteger(0)
            var retryTokens = -1
            val wire = object : PhoneDirectWireClient() {
                override fun streamAgentTurn(
                    request: AgentWireRequest,
                    onThinkingDelta: (String) -> Unit,
                    onTextDelta: (String) -> Unit,
                ): AgentWireOutcome {
                    val tokens = OnDeviceAgentHelpers.estimateConversationTokens("", request.messages, request.protocol)
                    return if (attempts.incrementAndGet() == 1 || tokens > 10_000) {
                        AgentWireOutcome(false, 413, request.protocol, errorMessage = "context_length_exceeded")
                    } else {
                        retryTokens = tokens
                        AgentWireOutcome(true, 200, request.protocol, text = "Recovered on first retry.")
                    }
                }
            }
            val runner = OnDeviceAgentRunner(null, wire, store, EmbeddedPosixShell(File(dir, "ws")), null, null)
            val summary = runner.runStreaming(
                OnDeviceAgentRunner.AgentRunParams("run_ov_uncond", "sess_ov_uncond", "Summarize findings"),
            ) { _, _ -> }
            assertTrue("Single-retry overflow recovery must succeed", summary.ok)
            assertEquals(2, attempts.get())
            assertTrue("Retry tokens must drop below 200, got $retryTokens", retryTokens in 1..199)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun coldStartReloadPreservesOverflowFoldedToolResultsAcrossJsonPersistence() = runBlocking {
        val key = SecureConfigStore.generateJvmTestKey()
        val dir = Files.createTempDirectory("osmat-ov-coldstart-").toFile()
        try {
            val store1 = SecureConfigStore(key, LinkedHashMap(), dir)
            store1.saveGatewayConfig(apiBaseUrl = "https://api.example.test/v1", apiKey = "sk-test", defaultModel = "gpt-5.4")
            val oversizedPayload = "OVERSIZED_OUTPUT_SEGMENT_".repeat(12_000) // 300,000 chars (~75,000 tokens)
            store1.appendStructuredMessages(
                "sess_ov_cold",
                "gpt-5.4",
                listOf(
                    StoredSessionMessage("user", "Run huge dump", entryId = "u1"),
                    StoredSessionMessage(
                        role = "assistant",
                        content = "",
                        entryId = "a1",
                        toolCalls = listOf(SecureConfigStore.StoredToolCall("tc_dump", "exec_shell", "{}")),
                    ),
                    StoredSessionMessage("tool", oversizedPayload, entryId = "t1", toolCallId = "tc_dump", toolName = "exec_shell"),
                ),
            )

            val attempts = AtomicInteger(0)
            var retryTokens = -1
            val wire = object : PhoneDirectWireClient() {
                override fun streamAgentTurn(
                    request: AgentWireRequest,
                    onThinkingDelta: (String) -> Unit,
                    onTextDelta: (String) -> Unit,
                ): AgentWireOutcome {
                    return if (attempts.incrementAndGet() == 1) {
                        AgentWireOutcome(false, 413, request.protocol, errorMessage = "context_length_exceeded")
                    } else {
                        retryTokens = OnDeviceAgentHelpers.estimateConversationTokens("", request.messages, request.protocol)
                        AgentWireOutcome(true, 200, request.protocol, text = "Recovered cleanly.")
                    }
                }
            }
            val runner = OnDeviceAgentRunner(null, wire, store1, EmbeddedPosixShell(File(dir, "ws")), null, null)
            val summary = runner.runStreaming(
                OnDeviceAgentRunner.AgentRunParams("run_ov_cold", "sess_ov_cold", "Summarize dump"),
            ) { _, _ -> }
            assertTrue("Overflow retry must succeed", summary.ok)
            assertEquals(2, attempts.get())
            assertTrue("Live retry tokens must stay compact, got $retryTokens", retryTokens < 200)

            // Cold start: construct a brand-new SecureConfigStore reading JSON from the same storageDir.
            val store2 = SecureConfigStore(key, LinkedHashMap(), dir)
            val reloadedSession = store2.getSession("sess_ov_cold")!!
            val compactionEntry = reloadedSession.messages.firstOrNull { it.role == "compaction" }
            assertTrue("Persisted compaction entry must exist after reload", compactionEntry != null)
            assertTrue("Persisted compaction entry must retain foldAllKeptToolResults=true", compactionEntry!!.foldAllKeptToolResults)

            val rehydrated = OnDeviceAgentHelpers.rehydrateConversation(reloadedSession.messages).messages
            val coldTokens = OnDeviceAgentHelpers.estimateConversationTokens("", rehydrated)
            assertTrue(
                "Cold-start rehydration must keep overflow-folded session compact (retryTokens=$retryTokens, coldTokens=$coldTokens)",
                coldTokens < 200,
            )
            val reloadedTool = rehydrated.filterIsInstance<PhoneDirectWireClient.AgentMessage.ToolResult>().single()
            assertTrue("Cold-start tool result must remain folded", reloadedTool.content.startsWith("[Folded exec_shell, "))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun legacySessionJsonWithoutFoldAllKeptToolResultsDeserializesToFalseAndReplaysCleanly() {
        val legacyJson = """
            {
              "role": "compaction",
              "content": "Legacy summary",
              "timestampMs": 1700000000000,
              "entryId": "cp_legacy_1",
              "keepRecentTurns": 1,
              "foldOnly": false,
              "retainedTokens": 120
            }
        """.trimIndent()
        val decoded = Json { ignoreUnknownKeys = true }.decodeFromString(StoredSessionMessage.serializer(), legacyJson)
        assertFalse("Missing foldAllKeptToolResults must default to false", decoded.foldAllKeptToolResults)
        assertEquals("compaction", decoded.role)
        assertEquals(1, decoded.keepRecentTurns)

        val recentOutput = "RECENT_PROTECTED_OUTPUT_".repeat(30) // > 240 chars
        val rehydrated = OnDeviceAgentHelpers.rehydrateConversation(
            listOf(
                StoredSessionMessage("user", "Old turn 1 " + "alpha ".repeat(40), entryId = "u1"),
                StoredSessionMessage("assistant", "Old reply 1 " + "beta ".repeat(40), entryId = "a1"),
                StoredSessionMessage("user", "Recent turn 2", entryId = "u2"),
                StoredSessionMessage(
                    role = "assistant",
                    content = "",
                    entryId = "a2",
                    toolCalls = listOf(SecureConfigStore.StoredToolCall("tc_recent", "read_file", "{}")),
                ),
                StoredSessionMessage("tool", recentOutput, entryId = "t2", toolCallId = "tc_recent", toolName = "read_file"),
                decoded,
            ),
        ).messages
        val keptTool = rehydrated.filterIsInstance<PhoneDirectWireClient.AgentMessage.ToolResult>().single()
        assertEquals("Legacy compaction without foldAllKeptToolResults must keep protected recent tool result unfolded", recentOutput, keptTool.content)
    }

    @Test
    fun consecutiveManualCompactPreservesRealRecentTurnsWithoutPersistingCompactCommandTurns() = runBlocking {
        val (store, dir) = newStore()
        try {
            val turns = (1..4).flatMap { i ->
                listOf(
                    StoredSessionMessage("user", "Real Turn $i user request " + "payload-$i ".repeat(24), entryId = "u$i"),
                    StoredSessionMessage("assistant", "Real Turn $i assistant answer " + "answer-$i ".repeat(24), entryId = "a$i"),
                )
            }
            store.appendStructuredMessages("sess_double_compact", "gpt-5.4", turns)

            val runner = OnDeviceAgentRunner(null, PhoneDirectWireClient(), store, EmbeddedPosixShell(File(dir, "ws")), null, null)
            val events1 = mutableListOf<Pair<String, String>>()
            val res1 = runner.runStreaming(
                OnDeviceAgentRunner.AgentRunParams("run_cp1", "sess_double_compact", "/compact focus one", keepRecentTurns = 2),
            ) { ev, data -> events1.add(ev to data) }
            assertTrue(res1.ok)
            assertEquals(0, res1.turns)
            assertTrue("First /compact must report saved checkpoint, got: ${res1.finalText}", res1.finalText.contains("已保存上下文检查点"))
            val runDone1 = Json.parseToJsonElement(events1.last { it.first == "run_done" }.second).jsonObject
            assertEquals(res1.finalText, runDone1["text"]?.jsonPrimitive?.contentOrNull)

            val events2 = mutableListOf<Pair<String, String>>()
            val res2 = runner.runStreaming(
                OnDeviceAgentRunner.AgentRunParams("run_cp2", "sess_double_compact", "/compact focus two", keepRecentTurns = 2),
            ) { ev, data -> events2.add(ev to data) }
            assertTrue(res2.ok)
            assertEquals(0, res2.turns)
            val runDone2 = Json.parseToJsonElement(events2.last { it.first == "run_done" }.second).jsonObject
            assertEquals(res2.finalText, runDone2["text"]?.jsonPrimitive?.contentOrNull)

            val persisted = store.getSession("sess_double_compact")!!.messages
            assertTrue("Manual /compact must not persist /compact user messages", persisted.none { it.role == "user" && it.content.startsWith("/compact") })
            assertTrue(
                "Manual /compact must not persist status assistant messages",
                persisted.none { it.role == "assistant" && (it.content.contains("已保存上下文检查点") || it.content.contains("已跳过上下文压缩")) },
            )
            assertEquals("Only the committed compaction entry should be appended beyond the 8 real turn messages", 9, persisted.size)
            assertEquals("compaction", persisted.last().role)

            val rehydratedUsers = OnDeviceAgentHelpers.rehydrateConversation(persisted).messages
                .filterIsInstance<PhoneDirectWireClient.AgentMessage.User>()
                .filter { it.checkpointSummary == null }
                .map { it.content }
            assertEquals("Both real recent turns must remain intact", 2, rehydratedUsers.size)
            assertTrue("Turn 3 must remain intact after consecutive /compact, got users=$rehydratedUsers", rehydratedUsers[0].startsWith("Real Turn 3"))
            assertTrue("Turn 4 must remain intact after consecutive /compact, got users=$rehydratedUsers", rehydratedUsers[1].startsWith("Real Turn 4"))
        } finally {
            dir.deleteRecursively()
        }
    }
}
