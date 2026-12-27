package dev.tanner.osmat

import com.sun.net.httpserver.HttpServer
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.ModelProfilePatch
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.URI
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.Collections
import java.util.concurrent.atomic.AtomicInteger

/**
 * Android JVM regression suite for the O4 standalone no-PC migration contract:
 * local on-device Agent runs against a direct model API with empty AgentHub config and
 * Magpie disabled, toggles read-only Magpie on/off while preserving non-Magpie continuity,
 * rejects `:3430` control-plane URLs, and preserves [SecureConfigStore] state across a
 * [LoopbackControlServer] restart.
 *
 * Author: Tanner
 */
class AndroidO4MigrationRegressionTest {

    private val json = Json { ignoreUnknownKeys = true }

    private fun httpRequest(
        port: Int,
        method: String,
        path: String,
        bodyJson: String? = null,
    ): Pair<Int, String> {
        val conn = (URI("http://127.0.0.1:$port$path").toURL().openConnection() as HttpURLConnection).apply {
            requestMethod = method
            connectTimeout = 5_000
            readTimeout = 10_000
            if (bodyJson != null) {
                doOutput = true
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
                outputStream.use { it.write(bodyJson.toByteArray(StandardCharsets.UTF_8)) }
            }
        }
        return try {
            val code = conn.responseCode
            val text = (if (code in 200..299) conn.inputStream else conn.errorStream)
                ?.bufferedReader(StandardCharsets.UTF_8)?.use { it.readText() }.orEmpty()
            code to text
        } finally {
            conn.disconnect()
        }
    }

    private fun startDirectModelFixture(
        hitCounter: AtomicInteger,
        replyCounter: AtomicInteger,
    ): HttpServer = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
        createContext("/") { ex ->
            hitCounter.incrementAndGet()
            // Drain request body before responding so HTTP/1.1 keep-alive stays clean.
            ex.requestBody.use { it.readBytes() }
            val turnNo = replyCounter.incrementAndGet()
            val sse = "data: {\"choices\":[{\"delta\":{\"content\":\"DIRECT_LOCAL_TURN_$turnNo\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"
            val bytes = sse.toByteArray(StandardCharsets.UTF_8)
            ex.responseHeaders.set("Content-Type", "text/event-stream; charset=utf-8")
            ex.sendResponseHeaders(200, bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        start()
    }

    private fun startMagpieReadOnlyFixture(hitCounter: AtomicInteger): HttpServer =
        HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
            createContext("/") { ex ->
                hitCounter.incrementAndGet()
                val path = ex.requestURI.path
                val payload = when (path) {
                    "/api/hello" -> """{"service":"magpie","version":"0.1.5568"}"""
                    "/v1/magpie/limit" -> """{"full":true,"held":false,"daily_budget_usd":20,"daily_spent_usd":2}"""
                    "/v1/magpie/statusline" -> """{"text":"OK 5 req/m","compact":"5 req/m"}"""
                    "/v1/magpie/quotas/cards" -> """{"cards":[]}"""
                    "/v1/magpie/accounts" -> """[{"id":"acc-ro-1","provider":"openai"}]"""
                    "/v1/magpie/usage" -> """{"requests":5,"input_tokens":500,"output_tokens":200,"cost_usd":0.02}"""
                    "/v1/magpie/usage/requests" -> """{"items":[]}"""
                    "/v1/magpie/concurrency" -> """{"active":0,"limit":4}"""
                    "/v1/magpie/trace" -> """{"items":[]}"""
                    "/v1/magpie/mcp" -> """["web-search"]"""
                    else -> """{"ok":true,"data":[]}"""
                }
                val bytes = payload.toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.set("Content-Type", "application/json; charset=utf-8")
                ex.sendResponseHeaders(200, bytes.size.toLong())
                ex.responseBody.use { it.write(bytes) }
            }
            start()
        }

    @Test
    fun standaloneDirectModelAgentTogglesReadOnlyMagpieAndPreservesStateAcrossRestart() {
        val tempRoot = Files.createTempDirectory("osmat-android-o4-migration-").toFile()
        val storageDir = File(tempRoot, "store")
        val workspaceDir = File(tempRoot, "ws").apply { mkdirs() }
        val secretKey = SecureConfigStore.generateJvmTestKey()
        val persistedPrefs = LinkedHashMap<String, String>()

        val directModelHits = AtomicInteger(0)
        val directReplySeq = AtomicInteger(0)
        val magpieHits = AtomicInteger(0)
        val wireTargetUrls = Collections.synchronizedList(mutableListOf<String>())

        val directModelServer = startDirectModelFixture(directModelHits, directReplySeq)
        val magpieServer = startMagpieReadOnlyFixture(magpieHits)

        val stubWireClient = object : PhoneDirectWireClient(connectTimeoutMs = 3_000, readTimeoutMs = 5_000) {
            override fun streamAgentTurn(
                request: AgentWireRequest,
                onThinkingDelta: (String) -> Unit,
                onTextDelta: (String) -> Unit,
            ): AgentWireOutcome {
                wireTargetUrls.add(request.baseUrl)
                return super.streamAgentTurn(request, onThinkingDelta, onTextDelta)
            }
        }

        try {
            val directBaseUrl = "http://127.0.0.1:${directModelServer.address.port}"
            val magpieBaseUrl = "http://127.0.0.1:${magpieServer.address.port}"

            // 1. Seed standalone phone config: direct model profile, empty AgentHub, Magpie disabled.
            val initialStore = SecureConfigStore(
                secretKey = secretKey,
                backingMap = persistedPrefs,
                storageDir = storageDir,
            )
            initialStore.saveGatewayConfig(
                modelProfiles = listOf(
                    ModelProfilePatch(
                        id = "direct-phone",
                        name = "Direct Phone API",
                        presetId = "custom",
                        baseUrl = directBaseUrl,
                        apiKey = "sk-direct-phone-7788",
                        defaultModelId = "openai/gpt-4o-mini",
                    ),
                ),
                activeModelProfileId = "direct-phone",
                wireProtocol = "chat_completions",
            )
            initialStore.saveAgentHubConfig(baseUrl = "", token = "", clearAuth = true)
            initialStore.saveMagpiePluginConfig(enabled = false, reusePrimaryEndpoint = false, baseUrl = "")

            // 2. Boot LoopbackControlServer: verify local direct Agent turn + Magpie 403 gate + toggle + disable continuity.
            LoopbackControlServer(
                requestedPort = 0,
                wireClient = stubWireClient,
                configStore = initialStore,
                posixShell = EmbeddedPosixShell(workspaceRoot = workspaceDir),
            ).use { server ->
                val port = server.start()

                // Verify AgentHub is unconfigured (empty URL/token) and no Magpie traffic has occurred.
                val (hubCode, hubBody) = httpRequest(port, "GET", "/v1/agenthub/status")
                assertEquals(200, hubCode)
                val hubObj = json.parseToJsonElement(hubBody).jsonObject
                assertEquals(false, hubObj["configured"]?.jsonPrimitive?.booleanOrNull)
                assertEquals("", initialStore.getAgentHubConfig().baseUrl)
                assertEquals("", initialStore.getAgentHubConfig().token)

                // Run first local on-device Agent turn via POST /v1/runs/stream.
                val (run1Code, run1Body) = httpRequest(
                    port,
                    "POST",
                    "/v1/runs/stream",
                    """{"prompt":"Verify standalone direct turn 1","sessionId":"o4_standalone_sess"}""",
                )
                assertEquals(200, run1Code)
                assertTrue("Expected text_delta in SSE stream: $run1Body", run1Body.contains("event: text_delta"))
                assertTrue("Expected run_done in SSE stream: $run1Body", run1Body.contains("event: run_done"))
                assertTrue("Expected direct turn 1 reply: $run1Body", run1Body.contains("DIRECT_LOCAL_TURN_1"))
                assertEquals(1, directModelHits.get())
                assertEquals(listOf(directBaseUrl), wireTargetUrls.toList())
                assertEquals(0, magpieHits.get())

                // Magpie dashboard must be gated 403 MAGPIE_PLUGIN_DISABLED with zero upstream traffic.
                val (disabledDashCode, disabledDashBody) = httpRequest(port, "GET", "/v1/plugins/magpie/dashboard?window=24h")
                assertEquals(403, disabledDashCode)
                assertTrue(disabledDashBody.contains("MAGPIE_PLUGIN_DISABLED"))
                assertEquals(0, magpieHits.get())

                // 3. Enable read-only Magpie via PUT /v1/plugins/magpie/config against local :3425-style fixture.
                val (enableCode, enableBody) = httpRequest(
                    port,
                    "PUT",
                    "/v1/plugins/magpie/config",
                    """{"enabled":true,"reusePrimaryEndpoint":false,"baseUrl":"$magpieBaseUrl","apiKey":"mp-ro-secret-4321"}""",
                )
                assertEquals(200, enableCode)
                val enableCfg = json.parseToJsonElement(enableBody).jsonObject["config"]!!.jsonObject
                assertEquals(true, enableCfg["enabled"]?.jsonPrimitive?.booleanOrNull)
                assertEquals(false, enableCfg["reusePrimaryEndpoint"]?.jsonPrimitive?.booleanOrNull)
                assertEquals(magpieBaseUrl, enableCfg["effectiveBaseUrl"]?.jsonPrimitive?.content)

                // Dashboard returns 200 normalized telemetry.
                val (dashCode, dashBody) = httpRequest(port, "GET", "/v1/plugins/magpie/dashboard?window=24h")
                assertEquals(200, dashCode)
                val dashObj = json.parseToJsonElement(dashBody).jsonObject
                assertEquals(true, dashObj["ok"]?.jsonPrimitive?.booleanOrNull)
                assertEquals(true, dashObj["configured"]?.jsonPrimitive?.booleanOrNull)
                assertEquals(true, dashObj["enabled"]?.jsonPrimitive?.booleanOrNull)
                assertEquals(magpieBaseUrl, dashObj["effectiveBaseUrl"]?.jsonPrimitive?.content)
                assertEquals("magpie", dashObj["hello"]?.jsonObject?.get("service")?.jsonPrimitive?.content)
                assertEquals(20, dashObj["limit"]?.jsonObject?.get("dailyBudgetUsd")?.jsonPrimitive?.intOrNull)
                assertEquals("OK 5 req/m", dashObj["statusline"]?.jsonObject?.get("text")?.jsonPrimitive?.content)
                assertTrue("Expected read-only Magpie fixture to be hit", magpieHits.get() > 0)

                // Control-plane :3430 port must be rejected with HTTP 400 and must not overwrite saved URL.
                val (rejectCode, rejectBody) = httpRequest(
                    port,
                    "PUT",
                    "/v1/plugins/magpie/config",
                    """{"enabled":true,"reusePrimaryEndpoint":false,"baseUrl":"http://127.0.0.1:3430"}""",
                )
                assertEquals(400, rejectCode)
                assertTrue(rejectBody.contains("MAGPIE_INVALID_OR_INSECURE_URL"))
                assertEquals(magpieBaseUrl, initialStore.getMagpiePluginConfig().baseUrl)

                // 4. Disable Magpie, verify 403 with zero upstream hits, and run a second direct non-Magpie turn.
                val (disableCode, disableBody) = httpRequest(
                    port,
                    "PUT",
                    "/v1/plugins/magpie/config",
                    """{"enabled":false}""",
                )
                assertEquals(200, disableCode)
                assertEquals(
                    false,
                    json.parseToJsonElement(disableBody).jsonObject["config"]!!.jsonObject["enabled"]?.jsonPrimitive?.booleanOrNull,
                )

                magpieHits.set(0)
                val (postDisableDashCode, postDisableDashBody) = httpRequest(port, "GET", "/v1/plugins/magpie/dashboard?window=24h")
                assertEquals(403, postDisableDashCode)
                assertTrue(postDisableDashBody.contains("MAGPIE_PLUGIN_DISABLED"))
                assertEquals(0, magpieHits.get())

                val (run2Code, run2Body) = httpRequest(
                    port,
                    "POST",
                    "/v1/runs/stream",
                    """{"prompt":"Verify direct continuity after disabling Magpie","sessionId":"o4_standalone_sess"}""",
                )
                assertEquals(200, run2Code)
                assertTrue("Expected direct turn 2 reply: $run2Body", run2Body.contains("DIRECT_LOCAL_TURN_2"))
                assertTrue("Expected run_done in turn 2 SSE stream: $run2Body", run2Body.contains("event: run_done"))
                assertEquals(2, directModelHits.get())
                assertEquals(0, magpieHits.get())
            }

            // 5. Reopen SecureConfigStore + LoopbackControlServer on the same storageDir and verify persistence.
            val reopenedStore = SecureConfigStore(
                secretKey = secretKey,
                backingMap = persistedPrefs,
                storageDir = storageDir,
            )
            val reopenedGateway = reopenedStore.getGatewayConfig()
            assertEquals(directBaseUrl, reopenedGateway.apiBaseUrl)
            assertEquals("sk-direct-phone-7788", reopenedGateway.apiKey)
            assertEquals("openai/gpt-4o-mini", reopenedGateway.defaultModel)
            assertEquals("direct-phone", reopenedGateway.activeModelProfileId)
            assertEquals("chat_completions", reopenedGateway.wireProtocol)
            assertEquals("", reopenedGateway.agentHubBaseUrl)
            assertFalse(reopenedGateway.hasAgentHubAuth)

            val reopenedMagpie = reopenedStore.getMagpiePluginConfig()
            assertFalse(reopenedMagpie.enabled)
            assertFalse(reopenedMagpie.reusePrimaryEndpoint)
            assertEquals(magpieBaseUrl, reopenedMagpie.baseUrl)
            assertEquals("mp-ro-secret-4321", reopenedMagpie.apiKey)

            LoopbackControlServer(
                requestedPort = 0,
                wireClient = stubWireClient,
                configStore = reopenedStore,
                posixShell = EmbeddedPosixShell(workspaceRoot = workspaceDir),
            ).use { restartedServer ->
                val restartedPort = restartedServer.start()

                val (cfgCode, cfgBody) = httpRequest(restartedPort, "GET", "/v1/config")
                assertEquals(200, cfgCode)
                val cfgObj = json.parseToJsonElement(cfgBody).jsonObject["config"]!!.jsonObject
                assertEquals(directBaseUrl, cfgObj["apiBaseUrl"]?.jsonPrimitive?.content)
                assertEquals("openai/gpt-4o-mini", cfgObj["defaultModel"]?.jsonPrimitive?.content)
                assertEquals("direct-phone", cfgObj["activeModelProfileId"]?.jsonPrimitive?.content)
                assertEquals(true, cfgObj["hasApiKey"]?.jsonPrimitive?.booleanOrNull)
                assertEquals("", cfgObj["agentHubBaseUrl"]?.jsonPrimitive?.content)
                assertEquals(false, cfgObj["hasAgentHubAuth"]?.jsonPrimitive?.booleanOrNull)

                val (mpCfgCode, mpCfgBody) = httpRequest(restartedPort, "GET", "/v1/plugins/magpie/config")
                assertEquals(200, mpCfgCode)
                val mpCfgObj = json.parseToJsonElement(mpCfgBody).jsonObject["config"]!!.jsonObject
                assertEquals(false, mpCfgObj["enabled"]?.jsonPrimitive?.booleanOrNull)
                assertEquals(false, mpCfgObj["reusePrimaryEndpoint"]?.jsonPrimitive?.booleanOrNull)
                assertEquals(magpieBaseUrl, mpCfgObj["baseUrl"]?.jsonPrimitive?.content)
                assertEquals(magpieBaseUrl, mpCfgObj["effectiveBaseUrl"]?.jsonPrimitive?.content)
                assertEquals(true, mpCfgObj["hasApiKey"]?.jsonPrimitive?.booleanOrNull)

                val (afterRestartDashCode, afterRestartDashBody) = httpRequest(restartedPort, "GET", "/v1/plugins/magpie/dashboard?window=24h")
                assertEquals(403, afterRestartDashCode)
                assertTrue(afterRestartDashBody.contains("MAGPIE_PLUGIN_DISABLED"))
                assertEquals(0, magpieHits.get())

                val (sessCode, sessBody) = httpRequest(restartedPort, "GET", "/v1/sessions")
                assertEquals(200, sessCode)
                val sessions = json.parseToJsonElement(sessBody).jsonObject["sessions"]!!.jsonArray
                assertTrue(
                    "Expected persisted standalone session across restart",
                    sessions.any { it.jsonObject["id"]?.jsonPrimitive?.content == "o4_standalone_sess" },
                )
            }
        } finally {
            directModelServer.stop(0)
            magpieServer.stop(0)
            tempRoot.deleteRecursively()
        }
    }
}
