package dev.tanner.osmat

import dev.tanner.osmat.keepalive.PhoneDirectWireClient.AgentMessage
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.AgentThinkingBlock
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.AgentToolCall
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.AgentWireRequest
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.WireImageAttachment
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.WireProtocol
import dev.tanner.osmat.keepalive.PhoneWireGeminiAndPayloads
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Regression tests for Android Anthropic unsigned tool continuation guards and
 * monotonic thinking budget alignment across Anthropic Messages and Gemini v1beta.
 *
 * Author: Tanner
 */
class AndroidAnthropicThinkingGuardAndBudgetTest {

    private fun anthropicRequest(
        messages: List<AgentMessage>,
        effort: String? = "high",
        thinkingBudgetTokens: Int = 0,
        maxOutputTokens: Int = 4096,
    ): AgentWireRequest = AgentWireRequest(
        baseUrl = "https://api.anthropic.com",
        apiKey = "test-key",
        modelId = "anthropic/claude-sonnet-4-5",
        systemPrompt = "You are Osmat.",
        messages = messages,
        protocol = WireProtocol.MESSAGES,
        maxOutputTokens = maxOutputTokens,
        reasoningEffort = effort,
        thinkingBudgetTokens = thinkingBudgetTokens,
    )

    private fun geminiRequest(
        effort: String?,
        thinkingBudgetTokens: Int = 0,
        maxOutputTokens: Int = 4096,
    ): AgentWireRequest = AgentWireRequest(
        baseUrl = "https://generativelanguage.googleapis.com/v1beta",
        apiKey = "test-key",
        modelId = "google/gemini-2.5-pro",
        systemPrompt = "You are Osmat.",
        messages = listOf(AgentMessage.User("Analyze the architecture.")),
        protocol = WireProtocol.GEMINI,
        maxOutputTokens = maxOutputTokens,
        reasoningEffort = effort,
        thinkingBudgetTokens = thinkingBudgetTokens,
    )

    private fun sampleToolCall(id: String): AgentToolCall = AgentToolCall(
        id = id,
        name = "read_file",
        argumentsJson = """{"path":"package.json"}""",
        arguments = buildJsonObject { put("path", "package.json") },
    )

    @Test
    fun buildAnthropicPayload_omitsThinkingAndPreservesMaxTokensOnUnsignedToolContinuation() {
        val unsignedReq = anthropicRequest(
            messages = listOf(
                AgentMessage.User("Check package.json"),
                AgentMessage.Assistant(
                    content = "Reading file.",
                    toolCalls = listOf(sampleToolCall("toolu_01")),
                    thinkingBlocks = listOf(AgentThinkingBlock(thinking = "Unsigned thought", signature = "")),
                ),
                AgentMessage.ToolResult(toolCallId = "toolu_01", content = """{"name":"osmat"}""", toolName = "read_file"),
            ),
            effort = "high",
            maxOutputTokens = 4096,
        )
        val payload = Json.parseToJsonElement(PhoneWireGeminiAndPayloads.buildPayload(unsignedReq)).jsonObject
        assertFalse("Unsigned tool continuation must omit thinking", payload.containsKey("thinking"))
        assertEquals(4096, payload["max_tokens"]?.jsonPrimitive?.intOrNull)

        // Explicit positive thinkingBudgetTokens must also be suppressed on unsigned tool continuations.
        val explicitBudgetReq = unsignedReq.copy(thinkingBudgetTokens = 8192)
        val explicitPayload = Json.parseToJsonElement(PhoneWireGeminiAndPayloads.buildPayload(explicitBudgetReq)).jsonObject
        assertFalse("Explicit budget must still omit thinking on unsigned tool continuation", explicitPayload.containsKey("thinking"))
        assertEquals(4096, explicitPayload["max_tokens"]?.jsonPrimitive?.intOrNull)
    }

    @Test
    fun buildAnthropicPayload_omitsThinkingWhenUnsignedToolResultMergesWithFollowUpUserTextOrImages() {
        val mergedReq = anthropicRequest(
            messages = listOf(
                AgentMessage.User("Inspect screen"),
                AgentMessage.Assistant(
                    content = "Calling tool.",
                    toolCalls = listOf(sampleToolCall("toolu_merged")),
                ),
                AgentMessage.ToolResult(toolCallId = "toolu_merged", content = "ok", toolName = "read_file"),
                AgentMessage.User(
                    content = "Also check this image",
                    images = listOf(WireImageAttachment(mediaType = "image/png", dataBase64 = "iVBORw0KGgo=")),
                ),
            ),
            effort = "max",
            maxOutputTokens = 4096,
        )
        val payload = Json.parseToJsonElement(PhoneWireGeminiAndPayloads.buildPayload(mergedReq)).jsonObject
        assertFalse("Merged user turn with tool_result must still omit thinking", payload.containsKey("thinking"))
        assertEquals(4096, payload["max_tokens"]?.jsonPrimitive?.intOrNull)
    }

    @Test
    fun buildAnthropicPayload_keepsThinkingEnabledForSignedAndRedactedToolContinuations() {
        val signedReq = anthropicRequest(
            messages = listOf(
                AgentMessage.User("Check package.json"),
                AgentMessage.Assistant(
                    content = "Reading file.",
                    toolCalls = listOf(sampleToolCall("toolu_signed")),
                    thinkingBlocks = listOf(AgentThinkingBlock(thinking = "Signed thought", signature = "sig_valid_abc")),
                ),
                AgentMessage.ToolResult(toolCallId = "toolu_signed", content = """{"name":"osmat"}""", toolName = "read_file"),
            ),
            effort = "high",
            maxOutputTokens = 4096,
        )
        val signedPayload = Json.parseToJsonElement(PhoneWireGeminiAndPayloads.buildPayload(signedReq)).jsonObject
        val signedThinking = signedPayload["thinking"]?.jsonObject
        assertEquals("enabled", signedThinking?.get("type")?.jsonPrimitive?.content)
        assertEquals(8192, signedThinking?.get("budget_tokens")?.jsonPrimitive?.intOrNull)
        assertEquals(12288, signedPayload["max_tokens"]?.jsonPrimitive?.intOrNull)

        val redactedReq = anthropicRequest(
            messages = listOf(
                AgentMessage.User("Check package.json"),
                AgentMessage.Assistant(
                    content = "Reading file.",
                    toolCalls = listOf(sampleToolCall("toolu_redacted")),
                    thinkingBlocks = listOf(AgentThinkingBlock(redactedData = "redacted_blob_xyz")),
                ),
                AgentMessage.ToolResult(toolCallId = "toolu_redacted", content = """{"name":"osmat"}""", toolName = "read_file"),
            ),
            effort = "high",
            maxOutputTokens = 4096,
        )
        val redactedPayload = Json.parseToJsonElement(PhoneWireGeminiAndPayloads.buildPayload(redactedReq)).jsonObject
        val redactedThinking = redactedPayload["thinking"]?.jsonObject
        assertEquals("enabled", redactedThinking?.get("type")?.jsonPrimitive?.content)
        assertEquals(8192, redactedThinking?.get("budget_tokens")?.jsonPrimitive?.intOrNull)
        assertEquals(12288, redactedPayload["max_tokens"]?.jsonPrimitive?.intOrNull)
    }

    @Test
    fun buildAnthropicPayload_keepsThinkingEnabledOnFreshUserTurnAfterOlderUnsignedTools() {
        val freshTurnReq = anthropicRequest(
            messages = listOf(
                AgentMessage.User("Read README.md"),
                AgentMessage.Assistant(
                    content = "Reading README.",
                    toolCalls = listOf(sampleToolCall("toolu_old")),
                    thinkingBlocks = listOf(AgentThinkingBlock(thinking = "Unsigned older thought", signature = "")),
                ),
                AgentMessage.ToolResult(toolCallId = "toolu_old", content = "# Osmat", toolName = "read_file"),
                AgentMessage.Assistant(content = "Done reading README."),
                AgentMessage.User("Now summarize the architecture."),
            ),
            effort = "high",
            maxOutputTokens = 4096,
        )
        val payload = Json.parseToJsonElement(PhoneWireGeminiAndPayloads.buildPayload(freshTurnReq)).jsonObject
        val thinking = payload["thinking"]?.jsonObject
        assertEquals("enabled", thinking?.get("type")?.jsonPrimitive?.content)
        assertEquals(8192, thinking?.get("budget_tokens")?.jsonPrimitive?.intOrNull)
        assertEquals(12288, payload["max_tokens"]?.jsonPrimitive?.intOrNull)
    }

    @Test
    fun buildPayloads_mapTopTiersTo32768AndDisableThinkingForUnknownOrNoneEfforts() {
        for (effort in listOf("max", "ultra", "persistent")) {
            val anthropic = Json.parseToJsonElement(
                PhoneWireGeminiAndPayloads.buildPayload(
                    anthropicRequest(messages = listOf(AgentMessage.User("Deep analysis")), effort = effort),
                ),
            ).jsonObject
            assertEquals(32768, anthropic["thinking"]?.jsonObject?.get("budget_tokens")?.jsonPrimitive?.intOrNull)
            assertEquals(36864, anthropic["max_tokens"]?.jsonPrimitive?.intOrNull)

            val gemini = Json.parseToJsonElement(
                PhoneWireGeminiAndPayloads.buildPayload(geminiRequest(effort = effort)),
            ).jsonObject
            val genCfg = gemini["generationConfig"]?.jsonObject
            assertEquals(36864, genCfg?.get("maxOutputTokens")?.jsonPrimitive?.intOrNull)
            assertEquals(32768, genCfg?.get("thinkingConfig")?.jsonObject?.get("thinkingBudget")?.jsonPrimitive?.intOrNull)
        }

        for (effort in listOf("none", "", "   ", "unknown-tier", null)) {
            val anthropic = Json.parseToJsonElement(
                PhoneWireGeminiAndPayloads.buildPayload(
                    anthropicRequest(messages = listOf(AgentMessage.User("Hello")), effort = effort),
                ),
            ).jsonObject
            assertFalse("Anthropic effort=$effort must not enable thinking", anthropic.containsKey("thinking"))
            assertEquals(4096, anthropic["max_tokens"]?.jsonPrimitive?.intOrNull)

            val gemini = Json.parseToJsonElement(
                PhoneWireGeminiAndPayloads.buildPayload(geminiRequest(effort = effort)),
            ).jsonObject
            val genCfg = gemini["generationConfig"]?.jsonObject
            assertNull("Gemini effort=$effort must not include thinkingConfig", genCfg?.get("thinkingConfig"))
            assertEquals(4096, genCfg?.get("maxOutputTokens")?.jsonPrimitive?.intOrNull)
        }

        // Explicit positive thinkingBudgetTokens on Anthropic remains clamped to at least 1024.
        val clamped = Json.parseToJsonElement(
            PhoneWireGeminiAndPayloads.buildPayload(
                anthropicRequest(messages = listOf(AgentMessage.User("Hi")), effort = "none", thinkingBudgetTokens = 512),
            ),
        ).jsonObject
        assertEquals(1024, clamped["thinking"]?.jsonObject?.get("budget_tokens")?.jsonPrimitive?.intOrNull)
        assertTrue(PhoneWireGeminiAndPayloads.resolveThinkingBudgetTokens("minimal", WireProtocol.MESSAGES) == 1024)
        assertTrue(PhoneWireGeminiAndPayloads.resolveThinkingBudgetTokens("minimal", WireProtocol.GEMINI) == 512)
        assertEquals(0, PhoneWireGeminiAndPayloads.resolveThinkingBudgetTokens("high", WireProtocol.RESPONSES))
    }
}
