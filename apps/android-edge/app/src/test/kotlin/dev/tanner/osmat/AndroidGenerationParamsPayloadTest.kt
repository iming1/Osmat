package dev.tanner.osmat

import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.double
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Unit tests for Android wire payload generation parameters (temperature, topP, maxOutputTokens)
 * across all 4 protocols plus Anthropic thinking and OpenAI reasoning omission guards.
 *
 * Author: Tanner
 */
class AndroidGenerationParamsPayloadTest {

    private val wire = PhoneDirectWireClient()
    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun emitsTemperatureTopPAndMaxOutputTokensAcrossAllFourProtocols() {
        val anthropic = json.parseToJsonElement(
            wire.buildRequestPayload(
                PhoneDirectWireClient.WireTurnRequest(
                    baseUrl = "https://api.anthropic.com",
                    apiKey = "sk-test",
                    modelId = "claude-sonnet-4-5",
                    prompt = "hi",
                    protocol = PhoneDirectWireClient.WireProtocol.MESSAGES,
                    temperature = 0.6,
                    topP = 0.85,
                    maxOutputTokens = 2048,
                ),
            ),
        ).jsonObject
        assertEquals(0.6, anthropic["temperature"]!!.jsonPrimitive.double, 1e-6)
        assertEquals(0.85, anthropic["top_p"]!!.jsonPrimitive.double, 1e-6)
        assertEquals(2048, anthropic["max_tokens"]!!.jsonPrimitive.int)

        val responses = json.parseToJsonElement(
            wire.buildRequestPayload(
                PhoneDirectWireClient.WireTurnRequest(
                    baseUrl = "https://api.openai.com",
                    apiKey = "sk-test",
                    modelId = "gpt-4o",
                    prompt = "hi",
                    protocol = PhoneDirectWireClient.WireProtocol.RESPONSES,
                    temperature = 0.7,
                    topP = 0.9,
                    maxOutputTokens = 1024,
                ),
            ),
        ).jsonObject
        assertEquals(0.7, responses["temperature"]!!.jsonPrimitive.double, 1e-6)
        assertEquals(0.9, responses["top_p"]!!.jsonPrimitive.double, 1e-6)
        assertEquals(1024, responses["max_output_tokens"]!!.jsonPrimitive.int)

        val chat = json.parseToJsonElement(
            wire.buildRequestPayload(
                PhoneDirectWireClient.WireTurnRequest(
                    baseUrl = "https://api.openai.com",
                    apiKey = "sk-test",
                    modelId = "gpt-4o",
                    prompt = "hi",
                    protocol = PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
                    temperature = 0.5,
                    topP = 0.8,
                    maxOutputTokens = 1536,
                ),
            ),
        ).jsonObject
        assertEquals(0.5, chat["temperature"]!!.jsonPrimitive.double, 1e-6)
        assertEquals(0.8, chat["top_p"]!!.jsonPrimitive.double, 1e-6)
        assertEquals(1536, chat["max_tokens"]!!.jsonPrimitive.int)

        val gemini = json.parseToJsonElement(
            wire.buildRequestPayload(
                PhoneDirectWireClient.WireTurnRequest(
                    baseUrl = "https://generativelanguage.googleapis.com",
                    apiKey = "gm-test",
                    modelId = "gemini-2.5-pro",
                    prompt = "hi",
                    protocol = PhoneDirectWireClient.WireProtocol.GEMINI,
                    temperature = 0.4,
                    topP = 0.75,
                    maxOutputTokens = 3072,
                ),
            ),
        ).jsonObject
        val genCfg = gemini["generationConfig"]!!.jsonObject
        assertEquals(0.4, genCfg["temperature"]!!.jsonPrimitive.double, 1e-6)
        assertEquals(0.75, genCfg["topP"]!!.jsonPrimitive.double, 1e-6)
        assertEquals(3072, genCfg["maxOutputTokens"]!!.jsonPrimitive.int)
    }

    @Test
    fun omitsSamplingParamsWhenUnsetOrWhenReasoningModeIsActive() {
        val anthropicThinking = json.parseToJsonElement(
            wire.buildAgentPayload(
                PhoneDirectWireClient.AgentWireRequest(
                    baseUrl = "https://api.anthropic.com",
                    apiKey = "sk-test",
                    modelId = "claude-sonnet-4-5",
                    messages = listOf(PhoneDirectWireClient.AgentMessage.User("reason")),
                    protocol = PhoneDirectWireClient.WireProtocol.MESSAGES,
                    reasoningEffort = "high",
                    temperature = 0.7,
                    topP = 0.9,
                    maxOutputTokens = 2048,
                ),
            ),
        ).jsonObject
        assertTrue(anthropicThinking.containsKey("thinking"))
        assertFalse(anthropicThinking.containsKey("temperature"))
        assertFalse(anthropicThinking.containsKey("top_p"))

        val openAiReasoning = json.parseToJsonElement(
            wire.buildRequestPayload(
                PhoneDirectWireClient.WireTurnRequest(
                    baseUrl = "https://api.openai.com",
                    apiKey = "sk-test",
                    modelId = "o3-mini",
                    prompt = "reason",
                    protocol = PhoneDirectWireClient.WireProtocol.RESPONSES,
                    temperature = 0.7,
                    topP = 0.9,
                    maxOutputTokens = 2048,
                ),
            ),
        ).jsonObject
        assertFalse(openAiReasoning.containsKey("temperature"))
        assertFalse(openAiReasoning.containsKey("top_p"))
        assertEquals(2048, openAiReasoning["max_output_tokens"]!!.jsonPrimitive.int)

        val unset = json.parseToJsonElement(
            wire.buildRequestPayload(
                PhoneDirectWireClient.WireTurnRequest(
                    baseUrl = "https://api.openai.com",
                    apiKey = "sk-test",
                    modelId = "gpt-4o",
                    prompt = "hi",
                    protocol = PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
                ),
            ),
        ).jsonObject
        assertFalse(unset.containsKey("temperature"))
        assertFalse(unset.containsKey("top_p"))
    }
}
