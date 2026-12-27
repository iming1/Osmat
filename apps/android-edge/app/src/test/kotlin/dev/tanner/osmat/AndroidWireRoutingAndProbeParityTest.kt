package dev.tanner.osmat

import com.sun.net.httpserver.HttpServer
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.AgentMessage
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.AgentToolCall
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.AgentWireRequest
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.WireProtocol
import dev.tanner.osmat.keepalive.PhoneWireGeminiAndPayloads
import dev.tanner.osmat.magpie.MagpieCloudGatewayClient
import dev.tanner.osmat.magpie.MagpieModelProbeSupport
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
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
import java.net.InetSocketAddress
import java.nio.charset.StandardCharsets
import java.util.concurrent.atomic.AtomicReference

/**
 * Regression tests for Android wire URL routing (`/openai/v1` vs bare `/openai`),
 * `reasoning_content` gating, Gemini `thinkingConfig` model gating, multi-segment
 * provider prefix stripping & token limit fields, native Gemini / `/openai` model
 * probes, and probe error secret redaction.
 *
 * Author: Tanner
 */
class AndroidWireRoutingAndProbeParityTest {

    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun openAiV1RoutingAndReasoningContentGatingParity() {
        val rawV1 = "https://proxy.example.test/openai/v1"
        val rawV1Full = "https://proxy.example.test/openai/v1/chat/completions"
        val rawBare = "https://proxy.example.test/openai"
        val rawGeminiOpenAi = "https://generativelanguage.googleapis.com/v1beta/openai"

        assertFalse(PhoneWireGeminiAndPayloads.isBareOpenAiBase(rawV1))
        assertFalse(PhoneWireGeminiAndPayloads.isBareOpenAiBase(rawV1Full))
        assertTrue(PhoneWireGeminiAndPayloads.isBareOpenAiBase(rawBare))
        assertTrue(PhoneWireGeminiAndPayloads.isBareOpenAiBase(rawGeminiOpenAi))

        assertEquals(
            "https://proxy.example.test/openai/v1/chat/completions",
            PhoneWireGeminiAndPayloads.resolveTargetUrl(
                PhoneWireGeminiAndPayloads.resolveCleanBase(rawV1),
                WireProtocol.CHAT_COMPLETIONS,
                "gpt-4.1",
                PhoneWireGeminiAndPayloads.isBareOpenAiBase(rawV1),
            ),
        )
        assertEquals(
            "https://proxy.example.test/openai/v1/chat/completions",
            PhoneWireGeminiAndPayloads.resolveTargetUrl(
                PhoneWireGeminiAndPayloads.resolveCleanBase(rawV1Full),
                WireProtocol.CHAT_COMPLETIONS,
                "gpt-4.1",
                PhoneWireGeminiAndPayloads.isBareOpenAiBase(rawV1Full),
            ),
        )
        assertEquals(
            "https://proxy.example.test/openai/chat/completions",
            PhoneWireGeminiAndPayloads.resolveTargetUrl(
                PhoneWireGeminiAndPayloads.resolveCleanBase(rawBare),
                WireProtocol.CHAT_COMPLETIONS,
                "gpt-4.1",
                PhoneWireGeminiAndPayloads.isBareOpenAiBase(rawBare),
            ),
        )
        assertEquals(
            "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
            PhoneWireGeminiAndPayloads.resolveTargetUrl(
                PhoneWireGeminiAndPayloads.resolveCleanBase(rawGeminiOpenAi),
                WireProtocol.CHAT_COMPLETIONS,
                "gemini-2.5-pro",
                PhoneWireGeminiAndPayloads.isBareOpenAiBase(rawGeminiOpenAi),
            ),
        )

        assertFalse(PhoneWireGeminiAndPayloads.supportsOpenAiReasoningContent("deepseek-r1", rawV1))
        assertFalse(PhoneWireGeminiAndPayloads.supportsOpenAiReasoningContent("deepseek-r1", rawV1Full))
        assertFalse(PhoneWireGeminiAndPayloads.supportsOpenAiReasoningContent("deepseek-r1", rawBare))
        assertFalse(PhoneWireGeminiAndPayloads.supportsOpenAiReasoningContent("deepseek-r1", rawGeminiOpenAi))
        assertTrue(PhoneWireGeminiAndPayloads.supportsOpenAiReasoningContent("deepseek/deepseek-reasoner", "https://api.deepseek.com/v1"))

        val capturedPath = AtomicReference<String>("")
        val capturedBody = AtomicReference<String>("")
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            server.createContext("/") { ex ->
                capturedPath.set(ex.requestURI.path)
                capturedBody.set(ex.requestBody.bufferedReader(StandardCharsets.UTF_8).use { it.readText() })
                val sse = "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"
                val bytes = sse.toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "text/event-stream; charset=utf-8")
                ex.sendResponseHeaders(200, bytes.size.toLong())
                ex.responseBody.use { it.write(bytes) }
            }
            server.start()
            val port = server.address.port
            val wire = PhoneDirectWireClient()
            val history = listOf(
                AgentMessage.User("Run check"),
                AgentMessage.Assistant(
                    content = "",
                    toolCalls = listOf(AgentToolCall("call_1", "exec_shell", """{"cmd":"pwd"}""", buildJsonObject { put("cmd", "pwd") })),
                    reasoningContent = "internal thought",
                ),
                AgentMessage.ToolResult("call_1", "/tmp", false, "exec_shell"),
            )

            val v1Out = wire.streamAgentTurn(
                AgentWireRequest(
                    baseUrl = "http://127.0.0.1:$port/openai/v1",
                    apiKey = "test-wire-key-1234",
                    modelId = "deepseek-r1",
                    messages = history,
                    protocol = WireProtocol.CHAT_COMPLETIONS,
                ),
            )
            assertTrue("Expected ok=true, err=${v1Out.errorMessage}", v1Out.ok)
            assertEquals("/openai/v1/chat/completions", capturedPath.get())
            val sentMsgs = json.parseToJsonElement(capturedBody.get()).jsonObject["messages"]!!.jsonArray
            assertNull(sentMsgs[1].jsonObject["reasoning_content"])

            val v1FullOut = wire.streamAgentTurn(
                AgentWireRequest(
                    baseUrl = "http://127.0.0.1:$port/openai/v1/chat/completions",
                    apiKey = "test-wire-key-1234",
                    modelId = "gpt-4.1",
                    messages = listOf(AgentMessage.User("hi")),
                    protocol = WireProtocol.CHAT_COMPLETIONS,
                ),
            )
            assertTrue(v1FullOut.ok)
            assertEquals("/openai/v1/chat/completions", capturedPath.get())

            val bareOut = wire.streamAgentTurn(
                AgentWireRequest(
                    baseUrl = "http://127.0.0.1:$port/openai",
                    apiKey = "test-wire-key-1234",
                    modelId = "gpt-4.1",
                    messages = listOf(AgentMessage.User("hi")),
                    protocol = WireProtocol.CHAT_COMPLETIONS,
                ),
            )
            assertTrue(bareOut.ok)
            assertEquals("/openai/chat/completions", capturedPath.get())
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun geminiThinkingConfigFallbackGatedToThinkingModels() {
        val nonThinkingPayload = json.parseToJsonElement(
            PhoneWireGeminiAndPayloads.buildGeminiPayload(
                AgentWireRequest(
                    baseUrl = "https://generativelanguage.googleapis.com",
                    apiKey = null,
                    modelId = "gemini-2.0-flash",
                    messages = listOf(AgentMessage.User("hello")),
                    protocol = WireProtocol.GEMINI,
                    maxOutputTokens = 2048,
                    reasoningEffort = "high",
                    thinkingBudgetTokens = 0,
                ),
            ),
        ).jsonObject
        val nonThinkingGenCfg = nonThinkingPayload["generationConfig"]!!.jsonObject
        assertEquals(2048, nonThinkingGenCfg["maxOutputTokens"]!!.jsonPrimitive.int)
        assertNull(nonThinkingGenCfg["thinkingConfig"])

        val thinkingModelPayload = json.parseToJsonElement(
            PhoneWireGeminiAndPayloads.buildGeminiPayload(
                AgentWireRequest(
                    baseUrl = "https://generativelanguage.googleapis.com",
                    apiKey = null,
                    modelId = "google/gemini-2.5-pro",
                    messages = listOf(AgentMessage.User("hello")),
                    protocol = WireProtocol.GEMINI,
                    maxOutputTokens = 2048,
                    reasoningEffort = "medium",
                    thinkingBudgetTokens = 0,
                ),
            ),
        ).jsonObject
        val thinkingCfg = thinkingModelPayload["generationConfig"]!!.jsonObject["thinkingConfig"]!!.jsonObject
        assertEquals(4096, thinkingCfg["thinkingBudget"]!!.jsonPrimitive.int)

        val explicitBudgetPayload = json.parseToJsonElement(
            PhoneWireGeminiAndPayloads.buildGeminiPayload(
                AgentWireRequest(
                    baseUrl = "https://generativelanguage.googleapis.com",
                    apiKey = null,
                    modelId = "gemini-2.0-flash",
                    messages = listOf(AgentMessage.User("hello")),
                    protocol = WireProtocol.GEMINI,
                    maxOutputTokens = 2048,
                    reasoningEffort = "none",
                    thinkingBudgetTokens = 2048,
                ),
            ),
        ).jsonObject
        val explicitThinkingCfg = explicitBudgetPayload["generationConfig"]!!.jsonObject["thinkingConfig"]!!.jsonObject
        assertEquals(2048, explicitThinkingCfg["thinkingBudget"]!!.jsonPrimitive.int)
    }

    @Test
    fun multiSegmentPrefixStrippingAndChatCompletionsTokenLimitParity() {
        assertEquals("o3-mini", PhoneWireGeminiAndPayloads.stripProviderPrefix("openrouter/openai/o3-mini"))
        assertEquals("gpt-5.4", PhoneWireGeminiAndPayloads.stripProviderPrefix("cloud/group/gpt-5.4"))

        val wire = PhoneDirectWireClient()

        val o3Payload = json.parseToJsonElement(
            wire.buildAgentPayload(
                AgentWireRequest(
                    baseUrl = "https://openrouter.ai/api/v1",
                    apiKey = null,
                    modelId = "openrouter/openai/o3-mini",
                    messages = listOf(AgentMessage.User("solve")),
                    protocol = WireProtocol.CHAT_COMPLETIONS,
                    maxOutputTokens = 4096,
                    reasoningEffort = "high",
                ),
            ),
        ).jsonObject
        assertEquals(4096, o3Payload["max_completion_tokens"]!!.jsonPrimitive.int)
        assertNull(o3Payload["max_tokens"])
        assertEquals("high", o3Payload["reasoning_effort"]!!.jsonPrimitive.content)

        for (nonOpenAiModel in listOf("deepseek-r1", "deepseek/deepseek-r1", "qwen/qwq-32b")) {
            val payload = json.parseToJsonElement(
                wire.buildAgentPayload(
                    AgentWireRequest(
                        baseUrl = "https://gateway.example.test/v1",
                        apiKey = null,
                        modelId = nonOpenAiModel,
                        messages = listOf(AgentMessage.User("solve")),
                        protocol = WireProtocol.CHAT_COMPLETIONS,
                        maxOutputTokens = 4096,
                        reasoningEffort = "medium",
                    ),
                ),
            ).jsonObject
            assertEquals(4096, payload["max_tokens"]!!.jsonPrimitive.int)
            assertNull(payload["max_completion_tokens"])
            assertEquals("medium", payload["reasoning_effort"]!!.jsonPrimitive.content)
        }
    }

    @Test
    fun geminiAndOpenAiModelProbesAndSecretRedactionParity() {
        assertEquals(
            "https://generativelanguage.googleapis.com",
            MagpieCloudGatewayClient.validateEndpoint("https://generativelanguage.googleapis.com/v1beta")?.baseUrl,
        )
        assertEquals(
            "https://generativelanguage.googleapis.com/v1beta/openai",
            MagpieCloudGatewayClient.validateEndpoint("https://generativelanguage.googleapis.com/v1beta/openai")?.baseUrl,
        )

        val geminiSpec = MagpieModelProbeSupport.resolveModelProbeSpec(
            "https://generativelanguage.googleapis.com/v1beta",
            "test-gem-key-1234",
        )
        assertEquals("/v1beta/models", geminiSpec.path)
        assertTrue(geminiSpec.omitBearerAuth)
        assertEquals("test-gem-key-1234", geminiSpec.extraHeaders["x-goog-api-key"])

        val geminiOpenAiSpec = MagpieModelProbeSupport.resolveModelProbeSpec(
            "https://generativelanguage.googleapis.com/v1beta/openai",
            "test-gem-key-1234",
        )
        assertEquals("/models", geminiOpenAiSpec.path)
        assertFalse(geminiOpenAiSpec.omitBearerAuth)
        assertNull(geminiOpenAiSpec.extraHeaders["x-goog-api-key"])

        val openAiV1Spec = MagpieModelProbeSupport.resolveModelProbeSpec(
            "https://proxy.example.test/openai/v1",
            "test-oai-key-1234",
        )
        assertEquals("/v1/models", openAiV1Spec.path)
        assertFalse(openAiV1Spec.omitBearerAuth)

        val lastPath = AtomicReference<String>("")
        val lastAuth = AtomicReference<String?>("")
        val lastGoogKey = AtomicReference<String?>("")
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            server.createContext("/") { ex ->
                lastPath.set(ex.requestURI.path)
                lastAuth.set(ex.requestHeaders.getFirst("Authorization"))
                lastGoogKey.set(ex.requestHeaders.getFirst("x-goog-api-key"))
                val body = if (ex.requestURI.path == "/v1beta/models") {
                    """{"models":[{"name":"models/gemini-2.5-pro"},{"name":"models/text-embedding-004"}]}"""
                } else {
                    """{"data":[{"id":"gpt-4.1"}]}"""
                }
                val bytes = body.toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, bytes.size.toLong())
                ex.responseBody.use { it.write(bytes) }
            }
            server.start()
            val port = server.address.port
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
            val client = MagpieCloudGatewayClient(store)

            val gemRes = client.probeModelsWithMetadata(
                baseUrlOverride = "http://127.0.0.1:$port/v1beta",
                apiKeyOverride = "test-gem-key-1234",
                explicitProbe = true,
            )
            assertTrue(gemRes.ok)
            assertEquals("/v1beta/models", lastPath.get())
            assertNull(lastAuth.get())
            assertEquals("test-gem-key-1234", lastGoogKey.get())
            val gemModels = json.parseToJsonElement(gemRes.bodyJson).jsonObject["models"]!!.jsonArray
            assertEquals(1, gemModels.size)
            assertEquals("gemini-2.5-pro", gemModels[0].jsonObject["id"]!!.jsonPrimitive.content)

            val bareOpenAiRes = client.probeModelsWithMetadata(
                baseUrlOverride = "http://127.0.0.1:$port/openai",
                apiKeyOverride = "test-oai-key-5678",
                explicitProbe = true,
            )
            assertTrue(bareOpenAiRes.ok)
            assertEquals("/openai/models", lastPath.get())
            assertEquals("Bearer test-oai-key-5678", lastAuth.get())
            assertNull(lastGoogKey.get())

            val v1betaOpenAiRes = client.probeModelsWithMetadata(
                baseUrlOverride = "http://127.0.0.1:$port/v1beta/openai",
                apiKeyOverride = "test-oai-key-5678",
                explicitProbe = true,
            )
            assertTrue(v1betaOpenAiRes.ok)
            assertEquals("/v1beta/openai/models", lastPath.get())
            assertEquals("Bearer test-oai-key-5678", lastAuth.get())
            assertNull(lastGoogKey.get())
        } finally {
            server.stop(0)
        }

        val rawErr = """{"error":{"message":"Failed https://alice:topsecret@gw.example.test/v1beta/models?key=AIzaSyTest123&token=tok999 api=test-api-key-9999 cf=test-cf-secret-8888"}}"""
        val safeDetail = MagpieModelProbeSupport.extractSafeErrorDetail(
            json = json,
            raw = rawErr,
            secretToRedact = "test-api-key-9999",
            cfClientSecretToRedact = "test-cf-secret-8888",
        )
        assertNotNull(safeDetail)
        assertFalse(safeDetail.contains("alice:topsecret"))
        assertFalse(safeDetail.contains("AIzaSyTest123"))
        assertFalse(safeDetail.contains("tok999"))
        assertFalse(safeDetail.contains("test-api-key-9999"))
        assertFalse(safeDetail.contains("test-cf-secret-8888"))
        assertTrue(safeDetail.contains("https://***@gw.example.test/v1beta/models?key=***&token=***"))

        val formatted = MagpieModelProbeSupport.formatModelProbeFailure(
            json = json,
            endpointUrl = "https://gw.example.test/v1beta/models?key=AIzaSyTest123",
            res = MagpieCloudGatewayClient.GatewayCallResult(
                ok = false,
                status = 403,
                bodyJson = rawErr,
                rawText = rawErr,
            ),
            secretToRedact = "test-api-key-9999",
            cfClientSecretToRedact = "test-cf-secret-8888",
        )
        assertFalse(formatted.contains("alice:topsecret"))
        assertFalse(formatted.contains("AIzaSyTest123"))
        assertFalse(formatted.contains("test-api-key-9999"))
        assertFalse(formatted.contains("test-cf-secret-8888"))
    }

    @Test
    fun magpieHeadersAreGatedInProbeSpecAndDirectWireClient() {
        val defaultSpec = MagpieModelProbeSupport.resolveModelProbeSpec(
            rawBaseUrl = "https://api.openai.com/v1",
            apiKey = "sk-plain",
        )
        assertNull(defaultSpec.extraHeaders["X-Magpie-Prices"])
        assertNull(defaultSpec.extraHeaders["X-Magpie-Drawers"])

        val enabledSpec = MagpieModelProbeSupport.resolveModelProbeSpec(
            rawBaseUrl = "https://magpie.example.test/v1",
            apiKey = "sk-magpie",
            includeMagpieHeaders = true,
        )
        assertEquals("1", enabledSpec.extraHeaders["X-Magpie-Prices"])
        assertEquals("1", enabledSpec.extraHeaders["X-Magpie-Drawers"])

        val geminiEnabledSpec = MagpieModelProbeSupport.resolveModelProbeSpec(
            rawBaseUrl = "https://generativelanguage.googleapis.com/v1beta",
            apiKey = "AIzaTestKey",
            includeMagpieHeaders = true,
        )
        assertNull(geminiEnabledSpec.extraHeaders["X-Magpie-Prices"])
        assertNull(geminiEnabledSpec.extraHeaders["X-Magpie-Drawers"])

        val capturedSessionHeader = AtomicReference<String?>("UNSET")
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            server.createContext("/") { ex ->
                capturedSessionHeader.set(ex.requestHeaders.getFirst("X-Magpie-Session"))
                val sse = "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"
                val bytes = sse.toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "text/event-stream; charset=utf-8")
                ex.sendResponseHeaders(200, bytes.size.toLong())
                ex.responseBody.use { it.write(bytes) }
            }
            server.start()
            val port = server.address.port
            val wire = PhoneDirectWireClient()

            val plainOut = wire.streamAgentTurn(
                AgentWireRequest(
                    baseUrl = "http://127.0.0.1:$port/v1",
                    apiKey = "sk-plain",
                    modelId = "gpt-4.1",
                    protocol = WireProtocol.CHAT_COMPLETIONS,
                    messages = listOf(AgentMessage.User("ping")),
                    sessionId = "sess_no_magpie",
                ),
            )
            assertTrue(plainOut.ok)
            assertNull(capturedSessionHeader.get())

            val magpieOut = wire.streamAgentTurn(
                AgentWireRequest(
                    baseUrl = "http://127.0.0.1:$port/v1",
                    apiKey = "sk-magpie",
                    modelId = "gpt-4.1",
                    protocol = WireProtocol.CHAT_COMPLETIONS,
                    messages = listOf(AgentMessage.User("ping")),
                    sessionId = "sess_with_magpie",
                    extraHeaders = mapOf("X-Magpie-Session" to "sess_with_magpie"),
                ),
            )
            assertTrue(magpieOut.ok)
            assertEquals("sess_with_magpie", capturedSessionHeader.get())
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun pastedEndpointUrls_stripQueryFragmentAndSuffixesWhilePreservingProxyPrefixes() {
        // 1. Gemini pasted :streamGenerateContent and :generateContent with query/fragment
        val gemStream = "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse#top"
        assertFalse(PhoneWireGeminiAndPayloads.isBareOpenAiBase(gemStream))
        assertEquals("https://generativelanguage.googleapis.com", PhoneWireGeminiAndPayloads.resolveCleanBase(gemStream))
        assertEquals(
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse",
            PhoneWireGeminiAndPayloads.resolveTargetUrl(
                PhoneWireGeminiAndPayloads.resolveCleanBase(gemStream),
                WireProtocol.GEMINI,
                "gemini-2.5-pro",
                PhoneWireGeminiAndPayloads.isBareOpenAiBase(gemStream),
            ),
        )

        val gemProxy = "https://proxy.example.test/gw/v1beta/models/gemini-2.5-flash:generateContent?key=abc"
        assertEquals("https://proxy.example.test/gw", PhoneWireGeminiAndPayloads.resolveCleanBase(gemProxy))
        assertEquals(
            "https://proxy.example.test/gw/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
            PhoneWireGeminiAndPayloads.resolveTargetUrl(
                PhoneWireGeminiAndPayloads.resolveCleanBase(gemProxy),
                WireProtocol.GEMINI,
                "gemini-2.5-flash",
                PhoneWireGeminiAndPayloads.isBareOpenAiBase(gemProxy),
            ),
        )

        // 2. Bare /openai and reverse-proxy /proxy/openai with pasted /chat/completions, query, and fragment
        val proxyBareOpenAi = "https://proxy.example.test/proxy/openai/chat/completions?stream=true#frag"
        assertTrue(PhoneWireGeminiAndPayloads.isBareOpenAiBase(proxyBareOpenAi))
        assertEquals("https://proxy.example.test/proxy/openai", PhoneWireGeminiAndPayloads.resolveCleanBase(proxyBareOpenAi))
        assertEquals(
            "https://proxy.example.test/proxy/openai/chat/completions",
            PhoneWireGeminiAndPayloads.resolveTargetUrl(
                PhoneWireGeminiAndPayloads.resolveCleanBase(proxyBareOpenAi),
                WireProtocol.CHAT_COMPLETIONS,
                "gpt-4.1",
                PhoneWireGeminiAndPayloads.isBareOpenAiBase(proxyBareOpenAi),
            ),
        )

        val geminiOpenAiFull = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions/?alt=sse"
        assertTrue(PhoneWireGeminiAndPayloads.isBareOpenAiBase(geminiOpenAiFull))
        assertEquals("https://generativelanguage.googleapis.com/v1beta/openai", PhoneWireGeminiAndPayloads.resolveCleanBase(geminiOpenAiFull))
        assertEquals(
            "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
            PhoneWireGeminiAndPayloads.resolveTargetUrl(
                PhoneWireGeminiAndPayloads.resolveCleanBase(geminiOpenAiFull),
                WireProtocol.CHAT_COMPLETIONS,
                "gemini-2.5-pro",
                PhoneWireGeminiAndPayloads.isBareOpenAiBase(geminiOpenAiFull),
            ),
        )

        // 3. /v1 endpoints and bare /responses, /messages suffixes with query strings
        val proxyV1Full = "https://proxy.example.test/proxy/openai/v1/chat/completions?foo=1"
        assertFalse(PhoneWireGeminiAndPayloads.isBareOpenAiBase(proxyV1Full))
        assertEquals("https://proxy.example.test/proxy/openai", PhoneWireGeminiAndPayloads.resolveCleanBase(proxyV1Full))
        assertEquals(
            "https://proxy.example.test/proxy/openai/v1/chat/completions",
            PhoneWireGeminiAndPayloads.resolveTargetUrl(
                PhoneWireGeminiAndPayloads.resolveCleanBase(proxyV1Full),
                WireProtocol.CHAT_COMPLETIONS,
                "gpt-4.1",
                PhoneWireGeminiAndPayloads.isBareOpenAiBase(proxyV1Full),
            ),
        )

        assertEquals(
            "https://api.openai.com",
            PhoneWireGeminiAndPayloads.resolveCleanBase("https://api.openai.com/responses?stream=true"),
        )
        assertEquals(
            "https://proxy.example.test/anthropic",
            PhoneWireGeminiAndPayloads.resolveCleanBase("https://proxy.example.test/anthropic/messages/#sec"),
        )
    }
}
