package dev.tanner.osmat

import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Regression tests for Android Chat Completions reasoning_content fallback
 * and OpenRouter reasoning_details SSE parsing, same-origin replay, and isolation.
 *
 * Author: Tanner
 */
class AndroidChatCompletionsReasoningTest {

    private val wire = PhoneDirectWireClient()
    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun chatCompletions_fallsBackToReasoningOnEmptyReasoningContentAndPreservesWhitespace() {
        val sse = listOf(
            """data: {"choices":[{"index":0,"delta":{"reasoning_content":"","reasoning":"Step 1"}}]}""",
            """data: {"choices":[{"index":0,"delta":{"reasoning_content":" ","reasoning":"ignored-space"}}]}""",
            """data: {"choices":[{"index":0,"delta":{"reasoning_content":"\n","reasoning":"ignored-nl"}}]}""",
            """data: {"choices":[{"index":0,"delta":{"reasoning_content":"","reasoning":"Step 2"}}]}""",
            """data: {"choices":[{"index":0,"delta":{"content":"Answer"},"finish_reason":"stop"}]}""",
            """data: [DONE]""",
        ).joinToString("\n\n") + "\n\n"

        val thinkingChunks = ArrayList<String>()
        val out = wire.parseSsePayloadForTest(
            rawSseText = sse,
            protocol = PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
            onThinkingDelta = { thinkingChunks.add(it) },
        )
        assertTrue("Expected ok=true, got err=${out.errorMessage}", out.ok)
        assertEquals("Step 1 \nStep 2", out.reasoningContent)
        assertEquals(listOf("Step 1", " ", "\n", "Step 2"), thinkingChunks)
        assertEquals("Answer", out.text)
    }

    @Test
    fun openRouterReasoningDetails_parsesWithoutDoubleCountingAndReplaysSameOriginOnly() {
        val sse = listOf(
            """data: {"choices":[{"index":0,"delta":{"reasoning":"Step 1: ","reasoning_details":[{"type":"reasoning.text","index":0,"text":"Step 1: ","format":"anthropic-claude-v1"}]}}]}""",
            """data: {"choices":[{"index":0,"delta":{"reasoning_details":[{"type":"reasoning.text","index":0,"text":"inspect file","signature":"sig_or_1","format":"anthropic-claude-v1"}]}}]}""",
            """data: {"choices":[{"index":0,"delta":{"reasoning_details":[{"type":"reasoning.summary","index":1,"summary":" Summary note","format":"google-gemini-v1"},{"type":"reasoning.encrypted","index":2,"id":"enc_1","data":"opaque_thought_sig_xyz","format":"google-gemini-v1"}]}}]}""",
            """data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_or_1","function":{"name":"read_file","arguments":"{\"path\":\"a.kt\"}"}}]},"finish_reason":"tool_calls"}]}""",
            """data: [DONE]""",
        ).joinToString("\n\n") + "\n\n"

        val thinkingChunks = ArrayList<String>()
        val out = wire.parseSsePayloadForTest(
            rawSseText = sse,
            protocol = PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
            onThinkingDelta = { thinkingChunks.add(it) },
            baseUrl = "https://openrouter.ai/api/v1",
        )
        assertTrue("Expected ok=true, got err=${out.errorMessage}", out.ok)
        assertEquals("Step 1: inspect file Summary note", out.thinking)
        assertEquals(listOf("Step 1: ", "inspect file", " Summary note"), thinkingChunks)
        assertEquals(3, out.thinkingBlocks.size)

        val textBlock = out.thinkingBlocks[0]
        assertEquals("Step 1: inspect file", textBlock.thinking)
        assertEquals("sig_or_1", textBlock.signature)
        assertEquals("https://openrouter.ai", textBlock.reasoningDetailOrigin)
        assertEquals("reasoning.text", textBlock.reasoningDetail?.get("type")?.jsonPrimitive?.content)
        assertEquals("Step 1: inspect file", textBlock.reasoningDetail?.get("text")?.jsonPrimitive?.content)

        val summaryBlock = out.thinkingBlocks[1]
        assertEquals(" Summary note", summaryBlock.thinking)
        assertEquals("https://openrouter.ai", summaryBlock.reasoningDetailOrigin)
        assertEquals("reasoning.summary", summaryBlock.reasoningDetail?.get("type")?.jsonPrimitive?.content)

        val encBlock = out.thinkingBlocks[2]
        assertEquals("opaque_thought_sig_xyz", encBlock.redactedData)
        assertEquals("https://openrouter.ai", encBlock.reasoningDetailOrigin)
        assertEquals("reasoning.encrypted", encBlock.reasoningDetail?.get("type")?.jsonPrimitive?.content)

        val assistantMsg = PhoneDirectWireClient.AgentMessage.Assistant(
            content = "",
            toolCalls = out.toolCalls,
            thinkingBlocks = out.thinkingBlocks,
            reasoningContent = out.reasoningContent,
        )

        // 1. OpenRouter + google/gemini-2.5-pro replays reasoning_details even while omitting reasoning_content
        val geminiPayload = json.parseToJsonElement(
            wire.buildAgentPayload(
                PhoneDirectWireClient.AgentWireRequest(
                    baseUrl = "https://openrouter.ai/api/v1",
                    apiKey = "sk-or-test",
                    modelId = "google/gemini-2.5-pro",
                    messages = listOf(assistantMsg),
                    protocol = PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
                ),
            ),
        ).jsonObject
        val geminiAssistant = geminiPayload["messages"]!!.jsonArray[0].jsonObject
        assertNull(geminiAssistant["reasoning_content"])
        val geminiDetails = geminiAssistant["reasoning_details"]!!.jsonArray
        assertEquals(3, geminiDetails.size)
        assertEquals("opaque_thought_sig_xyz", geminiDetails[2].jsonObject["data"]?.jsonPrimitive?.content)

        // 2. OpenRouter + anthropic/claude-sonnet-4-6 replays reasoning_details alongside reasoning_content
        val claudePayload = json.parseToJsonElement(
            wire.buildAgentPayload(
                PhoneDirectWireClient.AgentWireRequest(
                    baseUrl = "https://openrouter.ai/api/v1",
                    apiKey = "sk-or-test",
                    modelId = "anthropic/claude-sonnet-4-6",
                    messages = listOf(assistantMsg),
                    protocol = PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
                ),
            ),
        ).jsonObject
        val claudeAssistant = claudePayload["messages"]!!.jsonArray[0].jsonObject
        assertEquals("Step 1: inspect file Summary note", claudeAssistant["reasoning_content"]?.jsonPrimitive?.content)
        assertEquals(3, claudeAssistant["reasoning_details"]!!.jsonArray.size)

        // 3. Cross-origin, different subdomain, lookalike, and non-OpenRouter targets suppress reasoning_details
        val excludedBases = listOf(
            "https://eu.openrouter.ai/api/v1",
            "https://evil-openrouter.ai/api/v1",
            "https://api.openai.com/v1",
            "https://my-resource.openai.azure.com/openai/deployments/gpt-5",
            "https://generativelanguage.googleapis.com/v1beta/openai",
            "https://other.invalid/v1",
            "",
        )
        for (excludedBase in excludedBases) {
            val body = json.parseToJsonElement(
                wire.buildAgentPayload(
                    PhoneDirectWireClient.AgentWireRequest(
                        baseUrl = excludedBase,
                        apiKey = "k",
                        modelId = "anthropic/claude-sonnet-4-6",
                        messages = listOf(assistantMsg),
                        protocol = PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
                    ),
                ),
            ).jsonObject
            assertNull("Expected no reasoning_details for $excludedBase", body["messages"]!!.jsonArray[0].jsonObject["reasoning_details"])
        }

        // 4. Blank reasoningDetailOrigin must not replay even on OpenRouter
        val blankOriginAssistant = assistantMsg.copy(
            thinkingBlocks = listOf(
                PhoneDirectWireClient.AgentThinkingBlock(
                    redactedData = "opaque",
                    reasoningDetail = buildJsonObject { put("type", "reasoning.encrypted"); put("data", "opaque") },
                    reasoningDetailOrigin = "",
                ),
            ),
        )
        val blankOriginBody = json.parseToJsonElement(
            wire.buildAgentPayload(
                PhoneDirectWireClient.AgentWireRequest(
                    baseUrl = "https://openrouter.ai/api/v1",
                    apiKey = "sk-or-test",
                    modelId = "google/gemini-2.5-pro",
                    messages = listOf(blankOriginAssistant),
                    protocol = PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
                ),
            ),
        ).jsonObject
        assertNull(blankOriginBody["messages"]!!.jsonArray[0].jsonObject["reasoning_details"])

        // 5. OpenRouter reasoningDetail blocks must never leak into Anthropic Messages or Native Gemini payloads
        val anthropicBody = json.parseToJsonElement(
            wire.buildAgentPayload(
                PhoneDirectWireClient.AgentWireRequest(
                    baseUrl = "https://api.anthropic.com",
                    apiKey = "sk-ant-test",
                    modelId = "claude-sonnet-4-6",
                    messages = listOf(assistantMsg),
                    protocol = PhoneDirectWireClient.WireProtocol.MESSAGES,
                ),
            ),
        ).jsonObject
        val anthropicBlocks = anthropicBody["messages"]!!.jsonArray[0].jsonObject["content"]!!.jsonArray
        assertFalse(anthropicBlocks.any { it.jsonObject["type"]?.jsonPrimitive?.content in setOf("thinking", "redacted_thinking") })

        val nativeGeminiBody = json.parseToJsonElement(
            wire.buildAgentPayload(
                PhoneDirectWireClient.AgentWireRequest(
                    baseUrl = "https://generativelanguage.googleapis.com",
                    apiKey = "AIza-test",
                    modelId = "gemini-2.5-pro",
                    messages = listOf(assistantMsg),
                    protocol = PhoneDirectWireClient.WireProtocol.GEMINI,
                ),
            ),
        ).jsonObject
        val nativeGeminiParts = nativeGeminiBody["contents"]!!.jsonArray[0].jsonObject["parts"]!!.jsonArray
        assertFalse(nativeGeminiParts.any { it.jsonObject["thought"] != null || it.jsonObject["thoughtSignature"] != null })
    }
}
