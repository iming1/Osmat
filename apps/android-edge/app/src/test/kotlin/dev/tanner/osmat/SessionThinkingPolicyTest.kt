package dev.tanner.osmat

import dev.tanner.osmat.security.SecureConfigStore
import dev.tanner.osmat.security.SessionSearchSupport
import dev.tanner.osmat.security.SessionStoreSupport
import dev.tanner.osmat.security.SessionThinkingPolicy
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Regression tests for Android session thinking policy across dangling-tool sanitization,
 * session tree projection, search entry ID resolution, and persisted payload compatibility.
 *
 * Author: Tanner
 */
class SessionThinkingPolicyTest {

    @Test
    fun sanitizeTrailingDanglingToolsDropsThinkingOnlyTurnsAndRetainsVisibleContent() {
        val baseTs = 1_760_000_000_000L
        val userMsg = SecureConfigStore.StoredSessionMessage(
            role = "user",
            content = "Inspect the failing test",
            timestampMs = baseTs,
            entryId = "u-1",
        )
        val danglingCall = SecureConfigStore.StoredToolCall(
            id = "call-dangling",
            name = "shell",
            argumentsJson = """{"cmd":"pwd"}""",
        )

        val cases = listOf(
            "plain thinking" to SecureConfigStore.StoredSessionMessage(
                role = "assistant",
                content = "",
                thinking = "Let me check the workspace first.",
                toolCalls = listOf(danglingCall),
                timestampMs = baseTs + 1_000L,
                entryId = "a-think",
            ),
            "reasoningContent" to SecureConfigStore.StoredSessionMessage(
                role = "assistant",
                content = "   \n\t ",
                reasoningContent = "Need to inspect directory layout.",
                toolCalls = listOf(danglingCall),
                timestampMs = baseTs + 1_000L,
                entryId = "a-reasoning",
            ),
            "thinkingBlocks plain" to SecureConfigStore.StoredSessionMessage(
                role = "assistant",
                content = "",
                thinkingBlocks = listOf(
                    SecureConfigStore.StoredThinkingBlock(
                        thinking = "Planning tool execution",
                        signature = "sig-abc",
                    ),
                ),
                toolCalls = listOf(danglingCall),
                timestampMs = baseTs + 1_000L,
                entryId = "a-tb-plain",
            ),
            "thinkingBlocks redactedData" to SecureConfigStore.StoredSessionMessage(
                role = "assistant",
                content = "",
                thinkingBlocks = listOf(
                    SecureConfigStore.StoredThinkingBlock(redactedData = "redacted-blob-1"),
                ),
                toolCalls = listOf(danglingCall),
                timestampMs = baseTs + 1_000L,
                entryId = "a-tb-redacted",
            ),
        )

        for ((label, danglingAssistant) in cases) {
            val sanitized = SessionStoreSupport.sanitizeTrailingDanglingTools(listOf(userMsg, danglingAssistant))
            assertEquals("Expected thinking-only dangling turn ($label) to be dropped", listOf(userMsg), sanitized)
        }

        val visibleAssistant = SecureConfigStore.StoredSessionMessage(
            role = "assistant",
            content = "Checking the workspace now.",
            thinking = "Internal reasoning before tool call",
            toolCalls = listOf(danglingCall),
            timestampMs = baseTs + 2_000L,
            entryId = "a-visible",
        )
        val retained = SessionStoreSupport.sanitizeTrailingDanglingTools(listOf(userMsg, visibleAssistant))
        assertEquals(2, retained.size)
        assertEquals("Checking the workspace now.", retained.last().content)
        assertTrue(retained.last().toolCalls.isEmpty())
    }

    @Test
    fun projectEntriesAndResolveSearchEntryIdKeepParityForRedactedAndSignatureOnlyToolTurns() {
        val baseTs = 1_760_000_000_000L
        val messages = listOf(
            SecureConfigStore.StoredSessionMessage(
                role = "user",
                content = "Run diagnostics",
                timestampMs = baseTs,
                entryId = "u-1",
            ),
            SecureConfigStore.StoredSessionMessage(
                role = "assistant",
                content = "",
                thinkingBlocks = listOf(
                    SecureConfigStore.StoredThinkingBlock(redactedData = "opaque-redacted-payload"),
                ),
                toolCalls = listOf(
                    SecureConfigStore.StoredToolCall(id = "call-redacted", name = "shell", argumentsJson = "{}"),
                ),
                timestampMs = baseTs + 1_000L,
                entryId = "a-redacted",
            ),
            SecureConfigStore.StoredSessionMessage(
                role = "tool_result",
                content = "ok-1",
                toolCallId = "call-redacted",
                toolName = "shell",
                timestampMs = baseTs + 2_000L,
                entryId = "tr-1",
            ),
            SecureConfigStore.StoredSessionMessage(
                role = "assistant",
                content = "",
                thinkingBlocks = listOf(
                    SecureConfigStore.StoredThinkingBlock(signature = "sig-only-token"),
                ),
                toolCalls = listOf(
                    SecureConfigStore.StoredToolCall(id = "call-sig", name = "read", argumentsJson = "{}"),
                ),
                timestampMs = baseTs + 3_000L,
                entryId = "a-sig",
            ),
            SecureConfigStore.StoredSessionMessage(
                role = "tool_result",
                content = "ok-2",
                toolCallId = "call-sig",
                toolName = "read",
                timestampMs = baseTs + 4_000L,
                entryId = "tr-2",
            ),
        )
        val record = SecureConfigStore.StoredSessionRecord(
            id = "sess-anthropic-thinking",
            title = "Anthropic Extended Thinking",
            updatedAt = baseTs + 4_000L,
            messages = messages,
        )

        val jsonEntries = SessionStoreSupport.buildSessionTreeEntriesJson(record)
        val refs = SessionStoreSupport.projectEntries(record)

        val redactedRef = refs.firstOrNull { it.messageIndex == 1 && it.kind == "assistant" }
        assertNotNull("Expected assistant tree entry for redactedData-only tool turn", redactedRef)
        assertEquals("a-redacted", redactedRef?.entryId)
        assertEquals("a-redacted", SessionStoreSupport.resolveSearchEntryId(record, 1))

        val redactedJson = jsonEntries.map { it.jsonObject }.firstOrNull { it["id"]?.jsonPrimitive?.content == "a-redacted" }
        assertNotNull(redactedJson)
        assertEquals("opaque-redacted-payload", redactedJson?.get("redactedThinking")?.jsonPrimitive?.content)
        assertNull(redactedJson?.get("thinking"))

        val sigRef = refs.firstOrNull { it.messageIndex == 3 && it.kind == "assistant" }
        assertNotNull("Expected assistant tree entry for signature-only tool turn", sigRef)
        assertEquals("a-sig", sigRef?.entryId)
        assertEquals("a-sig", SessionStoreSupport.resolveSearchEntryId(record, 3))

        val sigJson = jsonEntries.map { it.jsonObject }.firstOrNull { it["id"]?.jsonPrimitive?.content == "a-sig" }
        assertNotNull(sigJson)
        assertEquals("sig-only-token", sigJson?.get("thinkingSignature")?.jsonPrimitive?.content)
        assertNull(sigJson?.get("thinking"))

        // Full parity check across all message indices
        for (idx in messages.indices) {
            val nonToolRef = refs.firstOrNull { it.messageIndex == idx && it.kind != "tool_call" }
            val fallbackRef = refs.firstOrNull { it.messageIndex == idx }
            val expected = (nonToolRef ?: fallbackRef)?.entryId
                ?: messages[idx].entryId.ifBlank { "${record.id}_msg_$idx" }
            assertEquals("Parity mismatch at index $idx", expected, SessionStoreSupport.resolveSearchEntryId(record, idx))
        }
    }

    @Test
    fun backwardCompatiblePersistedPayloadAndPlainThinkingSearchRemainUnchanged() {
        val persistedJson = """
            {
              "id": "sess-legacy",
              "title": "Legacy Persisted Session",
              "modelId": "claude-sonnet-4-5",
              "createdAt": 1760000000000,
              "updatedAt": 1760000005000,
              "messages": [
                {
                  "role": "assistant",
                  "content": "Final answer",
                  "entryId": "legacy-a1",
                  "thinkingBlocks": [
                    { "thinking": "Plain reasoning note", "signature": "sig-legacy" },
                    { "redactedData": "opaque-secret-blob" }
                  ]
                }
              ]
            }
        """.trimIndent()

        val json = Json { ignoreUnknownKeys = true }
        val record = json.decodeFromString(SecureConfigStore.StoredSessionRecord.serializer(), persistedJson)
        assertEquals("Plain reasoning note", SessionStoreSupport.extractEffectiveThinking(record.messages.first()))

        val plainHit = SessionSearchSupport.searchSessions(listOf(record), "Plain reasoning note")
        assertEquals(1, plainHit.size)
        assertEquals("legacy-a1", plainHit.first().entryId)
        assertTrue(plainHit.first().snippet.contains("Plain reasoning note"))

        // Redacted blob and signature must not leak into plain-text search snippets
        assertTrue(SessionSearchSupport.searchSessions(listOf(record), "opaque-secret-blob").isEmpty())
        assertTrue(SessionSearchSupport.searchSessions(listOf(record), "sig-legacy").isEmpty())
        assertFalse(SessionStoreSupport.extractEffectiveThinking(record.messages.first()).contains("opaque-secret-blob"))
    }

    @Test
    fun policyPredicatesSeparateVisibleContentPlainThinkingAndStructuredThinking() {
        val toolCall = SecureConfigStore.StoredToolCall(id = "c1", name = "shell", argumentsJson = "{}")

        val blankContentWithThinking = SecureConfigStore.StoredSessionMessage(
            role = "assistant",
            content = "   ",
            thinking = "reasoning text",
            toolCalls = listOf(toolCall),
        )
        assertFalse(SessionThinkingPolicy.hasVisibleAssistantContent(blankContentWithThinking))
        assertEquals("reasoning text", SessionThinkingPolicy.extractPlainThinking(blankContentWithThinking))
        assertTrue(SessionThinkingPolicy.hasStructuredThinking(blankContentWithThinking))
        assertTrue(SessionThinkingPolicy.hasAssistantTreeEntry(blankContentWithThinking))

        val redactedOnlyToolTurn = SecureConfigStore.StoredSessionMessage(
            role = "assistant",
            content = "",
            thinkingBlocks = listOf(SecureConfigStore.StoredThinkingBlock(redactedData = "redacted-1")),
            toolCalls = listOf(toolCall),
        )
        assertFalse(SessionThinkingPolicy.hasVisibleAssistantContent(redactedOnlyToolTurn))
        assertEquals("", SessionThinkingPolicy.extractPlainThinking(redactedOnlyToolTurn))
        assertTrue(SessionThinkingPolicy.hasStructuredThinking(redactedOnlyToolTurn))
        assertTrue(SessionThinkingPolicy.hasAssistantTreeEntry(redactedOnlyToolTurn))

        val blankThinkingBlocksToolTurn = SecureConfigStore.StoredSessionMessage(
            role = "assistant",
            content = "",
            thinking = "  ",
            reasoningContent = "\t",
            thinkingBlocks = listOf(
                SecureConfigStore.StoredThinkingBlock(thinking = " ", signature = "\n", redactedData = "  "),
            ),
            toolCalls = listOf(toolCall),
        )
        assertFalse(SessionThinkingPolicy.hasVisibleAssistantContent(blankThinkingBlocksToolTurn))
        assertEquals("", SessionThinkingPolicy.extractPlainThinking(blankThinkingBlocksToolTurn))
        assertFalse(SessionThinkingPolicy.hasStructuredThinking(blankThinkingBlocksToolTurn))
        assertFalse(SessionThinkingPolicy.hasAssistantTreeEntry(blankThinkingBlocksToolTurn))

        val plainReplyWithoutTools = SecureConfigStore.StoredSessionMessage(
            role = "assistant",
            content = "Visible reply",
        )
        assertTrue(SessionThinkingPolicy.hasVisibleAssistantContent(plainReplyWithoutTools))
        assertFalse(SessionThinkingPolicy.hasStructuredThinking(plainReplyWithoutTools))
        assertTrue(SessionThinkingPolicy.hasAssistantTreeEntry(plainReplyWithoutTools))
    }
}
