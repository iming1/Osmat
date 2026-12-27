package dev.tanner.osmat

import dev.tanner.osmat.keepalive.OnDeviceAgentHelpers
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.keepalive.PhoneWireContractHelpers
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * JVM parity tests covering Android wire contract helpers, Anthropic thinking & cache
 * breakpoints, DeepSeek tool-turn reasoning replay, 4-protocol multimodal firewall,
 * text-only screenshot omission, and Chat Completions cache-write token parsing.
 *
 * Author: Tanner
 */
class AndroidWireMultimodalAndCacheParityTest {

    private val wire = PhoneDirectWireClient()
    private val sampleImage = PhoneDirectWireClient.WireImageAttachment(
        mediaType = "image/png",
        dataBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
        name = "sample.png",
    )

    @Test
    fun anthropicPayload_mergesConsecutiveAssistantTurnsHoistingThinkingFirstInOrder() {
        val call = PhoneDirectWireClient.AgentToolCall(
            id = "toolu_01",
            name = "read_file",
            argumentsJson = """{"path":"README.md"}""",
            arguments = buildJsonObject { put("path", "README.md") },
        )
        val payload = wire.buildAgentPayload(
            PhoneDirectWireClient.AgentWireRequest(
                baseUrl = "https://api.anthropic.com",
                apiKey = "sk-test",
                modelId = "claude-sonnet-4-5",
                protocol = PhoneDirectWireClient.WireProtocol.MESSAGES,
                messages = listOf(
                    PhoneDirectWireClient.AgentMessage.User("Inspect"),
                    PhoneDirectWireClient.AgentMessage.Assistant(
                        content = "first text",
                        toolCalls = listOf(call),
                        thinkingBlocks = listOf(
                            PhoneDirectWireClient.AgentThinkingBlock(thinking = "t1", signature = "sig1"),
                        ),
                    ),
                    PhoneDirectWireClient.AgentMessage.Assistant(
                        content = "second text",
                        thinkingBlocks = listOf(
                            PhoneDirectWireClient.AgentThinkingBlock(redactedData = "redacted_1"),
                            PhoneDirectWireClient.AgentThinkingBlock(thinking = "t2", signature = "sig2"),
                        ),
                    ),
                ),
            ),
        )
        val root = Json.parseToJsonElement(payload).jsonObject
        val assistantMsg = root["messages"]!!.jsonArray[1].jsonObject
        assertEquals("assistant", assistantMsg["role"]!!.jsonPrimitive.content)
        val blocks = assistantMsg["content"]!!.jsonArray.map { it.jsonObject }
        assertEquals(
            listOf("thinking", "redacted_thinking", "thinking", "text", "tool_use", "text"),
            blocks.map { it["type"]!!.jsonPrimitive.content },
        )
        assertEquals("t1", blocks[0]["thinking"]!!.jsonPrimitive.content)
        assertEquals("redacted_1", blocks[1]["data"]!!.jsonPrimitive.content)
        assertEquals("t2", blocks[2]["thinking"]!!.jsonPrimitive.content)
        assertEquals("first text", blocks[3]["text"]!!.jsonPrimitive.content)
        assertEquals("second text", blocks[5]["text"]!!.jsonPrimitive.content)
    }

    @Test
    fun anthropicPayload_preservesSignedEmptyThinkingAndDropsUnsignedThinking() {
        val payload = wire.buildAgentPayload(
            PhoneDirectWireClient.AgentWireRequest(
                baseUrl = "https://api.anthropic.com",
                apiKey = "sk-test",
                modelId = "claude-sonnet-4-5",
                protocol = PhoneDirectWireClient.WireProtocol.MESSAGES,
                messages = listOf(
                    PhoneDirectWireClient.AgentMessage.User("Go"),
                    PhoneDirectWireClient.AgentMessage.Assistant(
                        content = "done",
                        thinkingBlocks = listOf(
                            PhoneDirectWireClient.AgentThinkingBlock(thinking = "", signature = "sig_empty_1"),
                            PhoneDirectWireClient.AgentThinkingBlock(thinking = "unsigned", signature = ""),
                        ),
                    ),
                ),
            ),
        )
        val root = Json.parseToJsonElement(payload).jsonObject
        val blocks = root["messages"]!!.jsonArray[1].jsonObject["content"]!!.jsonArray.map { it.jsonObject }
        assertEquals(listOf("thinking", "text"), blocks.map { it["type"]!!.jsonPrimitive.content })
        assertEquals("", blocks[0]["thinking"]!!.jsonPrimitive.content)
        assertEquals("sig_empty_1", blocks[0]["signature"]!!.jsonPrimitive.content)
    }

    @Test
    fun anthropicPayload_skipsWhitespaceOnlyUserTextBlocksWhenAttachingCacheControl() {
        val whitespaceOnlyPayload = wire.buildAgentPayload(
            PhoneDirectWireClient.AgentWireRequest(
                baseUrl = "https://api.anthropic.com",
                apiKey = "sk-test",
                modelId = "claude-sonnet-4-5",
                protocol = PhoneDirectWireClient.WireProtocol.MESSAGES,
                messages = listOf(PhoneDirectWireClient.AgentMessage.User("   \n\t ")),
            ),
        )
        val wsRoot = Json.parseToJsonElement(whitespaceOnlyPayload).jsonObject
        val wsMsg = wsRoot["messages"]!!.jsonArray[0].jsonObject
        assertEquals("   \n\t ", wsMsg["content"]!!.jsonPrimitive.content)
        assertFalse(whitespaceOnlyPayload.contains("\"cache_control\""))

        val trailingWsPayload = wire.buildAgentPayload(
            PhoneDirectWireClient.AgentWireRequest(
                baseUrl = "https://api.anthropic.com",
                apiKey = "sk-test",
                modelId = "claude-sonnet-4-5",
                protocol = PhoneDirectWireClient.WireProtocol.MESSAGES,
                messages = listOf(
                    PhoneDirectWireClient.AgentMessage.User("Run tool"),
                    PhoneDirectWireClient.AgentMessage.Assistant(
                        content = "",
                        toolCalls = listOf(
                            PhoneDirectWireClient.AgentToolCall(
                                id = "toolu_ws",
                                name = "exec_shell",
                                argumentsJson = "{}",
                                arguments = buildJsonObject {},
                            ),
                        ),
                    ),
                    PhoneDirectWireClient.AgentMessage.ToolResult("toolu_ws", "ok", toolName = "exec_shell"),
                    PhoneDirectWireClient.AgentMessage.User("   "),
                ),
            ),
        )
        val trRoot = Json.parseToJsonElement(trailingWsPayload).jsonObject
        val lastUserBlocks = trRoot["messages"]!!.jsonArray.last().jsonObject["content"]!!.jsonArray.map { it.jsonObject }
        assertEquals(1, lastUserBlocks.size)
        assertEquals("tool_result", lastUserBlocks[0]["type"]!!.jsonPrimitive.content)
        assertEquals("ephemeral", lastUserBlocks[0]["cache_control"]!!.jsonObject["type"]!!.jsonPrimitive.content)

        val directBlocks = mutableListOf(
            buildJsonObject { put("type", "tool_result"); put("tool_use_id", "t1"); put("content", "ok") },
            buildJsonObject { put("type", "text"); put("text", "  \t ") },
        )
        assertTrue(PhoneWireContractHelpers.attachAnthropicUserCacheBreakpoint(directBlocks))
        assertEquals("ephemeral", directBlocks[0]["cache_control"]!!.jsonObject["type"]!!.jsonPrimitive.content)
        assertNull(directBlocks[1]["cache_control"])
    }

    @Test
    fun chatCompletionsPayload_emitsEmptyReasoningContentOnDeepSeekToolTurnsOnly() {
        val toolCall = PhoneDirectWireClient.AgentToolCall(
            id = "call_ds_1",
            name = "read_file",
            argumentsJson = """{"path":"a.txt"}""",
            arguments = buildJsonObject { put("path", "a.txt") },
        )
        val messages = listOf(
            PhoneDirectWireClient.AgentMessage.User("Check a.txt"),
            PhoneDirectWireClient.AgentMessage.Assistant(content = "", toolCalls = listOf(toolCall)),
            PhoneDirectWireClient.AgentMessage.ToolResult("call_ds_1", "hello", toolName = "read_file"),
        )

        val byModelPayload = wire.buildAgentPayload(
            PhoneDirectWireClient.AgentWireRequest(
                baseUrl = "http://127.0.0.1:3425",
                apiKey = "sk-test",
                modelId = "cloud/deepseek-reasoner",
                protocol = PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
                messages = messages,
            ),
        )
        val byModelAssistant = Json.parseToJsonElement(byModelPayload).jsonObject["messages"]!!.jsonArray[1].jsonObject
        assertEquals("", byModelAssistant["reasoning_content"]!!.jsonPrimitive.content)

        val byHostPayload = wire.buildAgentPayload(
            PhoneDirectWireClient.AgentWireRequest(
                baseUrl = "https://api.deepseek.com/v1",
                apiKey = "sk-test",
                modelId = "deepseek-chat",
                protocol = PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
                messages = messages,
            ),
        )
        val byHostAssistant = Json.parseToJsonElement(byHostPayload).jsonObject["messages"]!!.jsonArray[1].jsonObject
        assertEquals("", byHostAssistant["reasoning_content"]!!.jsonPrimitive.content)

        val openAiHostPayload = wire.buildAgentPayload(
            PhoneDirectWireClient.AgentWireRequest(
                baseUrl = "https://api.openai.com/v1",
                apiKey = "sk-test",
                modelId = "deepseek-reasoner",
                protocol = PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
                messages = messages,
            ),
        )
        val openAiHostAssistant = Json.parseToJsonElement(openAiHostPayload).jsonObject["messages"]!!.jsonArray[1].jsonObject
        assertNull(openAiHostAssistant["reasoning_content"])

        val nonDeepSeekPayload = wire.buildAgentPayload(
            PhoneDirectWireClient.AgentWireRequest(
                baseUrl = "http://127.0.0.1:3425",
                apiKey = "sk-test",
                modelId = "gpt-4o",
                protocol = PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
                messages = messages,
            ),
        )
        val nonDeepSeekAssistant = Json.parseToJsonElement(nonDeepSeekPayload).jsonObject["messages"]!!.jsonArray[1].jsonObject
        assertNull(nonDeepSeekAssistant["reasoning_content"])
    }

    @Test
    fun multimodalFirewall_omitsImagesAcrossAllFourProtocolsWhenTextOnly() {
        val toolCall = PhoneDirectWireClient.AgentToolCall(
            id = "call_img_1",
            name = "phone_screen_observe",
            argumentsJson = "{}",
            arguments = buildJsonObject {},
        )
        val multiTurnMessages = listOf(
            PhoneDirectWireClient.AgentMessage.User(content = "", images = listOf(sampleImage)),
            PhoneDirectWireClient.AgentMessage.Assistant(content = "", toolCalls = listOf(toolCall)),
            PhoneDirectWireClient.AgentMessage.ToolResult(
                toolCallId = "call_img_1",
                content = """{"ok":true}""",
                toolName = "phone_screen_observe",
                images = listOf(sampleImage),
            ),
            PhoneDirectWireClient.AgentMessage.User(content = "Keep caption", images = listOf(sampleImage)),
        )

        val protocols = listOf(
            PhoneDirectWireClient.WireProtocol.MESSAGES to "claude-sonnet-4-5",
            PhoneDirectWireClient.WireProtocol.RESPONSES to "gpt-5",
            PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS to "deepseek-reasoner",
            PhoneDirectWireClient.WireProtocol.GEMINI to "gemini-2.5-pro",
        )
        for ((protocol, modelId) in protocols) {
            val textOnlyPayload = wire.buildAgentPayload(
                PhoneDirectWireClient.AgentWireRequest(
                    baseUrl = "http://127.0.0.1:3425",
                    apiKey = "sk-test",
                    modelId = modelId,
                    protocol = protocol,
                    messages = multiTurnMessages,
                    supportsImageInput = false,
                ),
            )
            assertFalse("Expected no raw image data for $protocol", textOnlyPayload.contains(sampleImage.dataBase64))
            assertTrue(
                "Expected omitted placeholder for image-only user turn in $protocol",
                textOnlyPayload.contains(PhoneWireContractHelpers.WIRE_IMAGE_OMITTED_PLACEHOLDER),
            )
            assertTrue("Expected caption preserved in $protocol", textOnlyPayload.contains("Keep caption"))
            assertFalse("Expected no deferred tool visual prompt in $protocol", textOnlyPayload.contains("[Visual output from tool"))

            val multimodalPayload = wire.buildAgentPayload(
                PhoneDirectWireClient.AgentWireRequest(
                    baseUrl = "http://127.0.0.1:3425",
                    apiKey = "sk-test",
                    modelId = modelId,
                    protocol = protocol,
                    messages = multiTurnMessages,
                    supportsImageInput = true,
                ),
            )
            assertTrue("Expected image data when supportsImageInput=true for $protocol", multimodalPayload.contains(sampleImage.dataBase64))
        }

        // Single-user shortcut in Responses protocol also degrades cleanly when text-only.
        val singleUserResponses = wire.buildAgentPayload(
            PhoneDirectWireClient.AgentWireRequest(
                baseUrl = "http://127.0.0.1:3425",
                apiKey = "sk-test",
                modelId = "gpt-5",
                protocol = PhoneDirectWireClient.WireProtocol.RESPONSES,
                messages = listOf(PhoneDirectWireClient.AgentMessage.User(content = "", images = listOf(sampleImage))),
                supportsImageInput = false,
            ),
        )
        val singleRoot = Json.parseToJsonElement(singleUserResponses).jsonObject
        assertEquals(PhoneWireContractHelpers.WIRE_IMAGE_OMITTED_PLACEHOLDER, singleRoot["input"]!!.jsonPrimitive.content)
    }

    @Test
    fun extractScreenshotAttachment_omitsScreenshotForTextOnlyModels() {
        val rawToolJson = buildJsonObject {
            put("ok", true)
            put("summary", "Home screen")
            put("screenshotMime", "image/png")
            put("screenshotBase64", sampleImage.dataBase64)
        }.toString()

        val (textOnlyJson, textOnlyAttachment) = OnDeviceAgentHelpers.extractScreenshotAttachment(
            rawJson = rawToolJson,
            toolName = "phone_screen_observe",
            allowImages = false,
        )
        assertNull(textOnlyAttachment)
        val omittedObj = Json.parseToJsonElement(textOnlyJson).jsonObject
        assertEquals(true, omittedObj["screenshotOmitted"]!!.jsonPrimitive.booleanOrNull)
        assertNull(omittedObj["screenshotBase64"])
        assertNull(omittedObj["screenshotAttached"])

        val (multimodalJson, multimodalAttachment) = OnDeviceAgentHelpers.extractScreenshotAttachment(
            rawJson = rawToolJson,
            toolName = "phone_screen_observe",
            allowImages = true,
        )
        assertNotNull(multimodalAttachment)
        assertEquals("image/png", multimodalAttachment!!.mediaType)
        val attachedObj = Json.parseToJsonElement(multimodalJson).jsonObject
        assertEquals(true, attachedObj["screenshotAttached"]!!.jsonPrimitive.booleanOrNull)
        assertNull(attachedObj["screenshotBase64"])
    }

    @Test
    fun chatCompletionsSse_parsesCacheWriteTokensAndMarksCacheReported() {
        val detailsWriteOnlySse = listOf(
            """data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}""",
            "",
            """data: {"choices":[],"usage":{"prompt_tokens":120,"completion_tokens":15,"prompt_tokens_details":{"cache_write_tokens":42}}}""",
            "",
            "data: [DONE]",
        ).joinToString("\n")
        val detailsOut = wire.parseSsePayloadForTest(detailsWriteOnlySse, PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS)
        assertTrue(detailsOut.ok)
        assertEquals(120, detailsOut.usage.inputTokens)
        assertEquals(15, detailsOut.usage.outputTokens)
        assertNull(detailsOut.usage.cacheReadTokens)
        assertEquals(42, detailsOut.usage.cacheWriteTokens)
        assertEquals(120, detailsOut.usage.cacheInputTokens)

        val topLevelWriteSse = listOf(
            """data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}""",
            "",
            """data: {"choices":[],"usage":{"prompt_tokens":200,"completion_tokens":20,"prompt_cache_hit_tokens":80,"cache_write_tokens":35}}""",
            "",
            "data: [DONE]",
        ).joinToString("\n")
        val topLevelOut = wire.parseSsePayloadForTest(topLevelWriteSse, PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS)
        assertTrue(topLevelOut.ok)
        assertEquals(80, topLevelOut.usage.cacheReadTokens)
        assertEquals(35, topLevelOut.usage.cacheWriteTokens)
        assertEquals(200, topLevelOut.usage.cacheInputTokens)

        val promptCacheWriteSse = listOf(
            """data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}""",
            "",
            """data: {"choices":[],"usage":{"prompt_tokens":90,"completion_tokens":8,"prompt_cache_write_tokens":19}}""",
            "",
            "data: [DONE]",
        ).joinToString("\n")
        val promptCacheWriteOut = wire.parseSsePayloadForTest(promptCacheWriteSse, PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS)
        assertTrue(promptCacheWriteOut.ok)
        assertEquals(19, promptCacheWriteOut.usage.cacheWriteTokens)
        assertEquals(90, promptCacheWriteOut.usage.cacheInputTokens)
    }
}
