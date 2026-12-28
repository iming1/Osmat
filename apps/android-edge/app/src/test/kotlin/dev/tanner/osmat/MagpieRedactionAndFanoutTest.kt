package dev.tanner.osmat

import com.sun.net.httpserver.HttpServer
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.OnDeviceAgentHelpers
import dev.tanner.osmat.magpie.MagpieCloudGatewayClient
import dev.tanner.osmat.magpie.MagpieErrorRedactionSupport
import dev.tanner.osmat.magpie.MagpieFanoutCoordinator
import dev.tanner.osmat.magpie.MagpieModelProbeSupport
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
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
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.URI
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * Focused JVM regression tests for Android Magpie secret redaction, bounded non-starving fanout,
 * coalesced wait timeouts, `forceRefresh` supersession cancellation, `/probe` diagnostics, and
 * `magpie_mcp` on-device cancellation.
 *
 * Author: Tanner
 */
class MagpieRedactionAndFanoutTest {

    private val json = Json { ignoreUnknownKeys = true }

    private fun configuredClient(
        port: Int,
        apiKey: String = "mp-secret-key-998877",
        cfClientId: String = "",
        cfClientSecret: String = "",
        coalescedWaitTimeoutMs: Long = MagpieCloudGatewayClient.DEFAULT_COALESCED_WAIT_TIMEOUT_MS,
    ): Pair<SecureConfigStore, MagpieCloudGatewayClient> {
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
        store.saveMagpiePluginConfig(
            enabled = true,
            reusePrimaryEndpoint = false,
            baseUrl = "http://127.0.0.1:$port",
            apiKey = apiKey,
            cfClientId = cfClientId,
            cfClientSecret = cfClientSecret,
            enabledMcpServers = listOf("web-search"),
        )
        return store to MagpieCloudGatewayClient(store, json, coalescedWaitTimeoutMs = coalescedWaitTimeoutMs)
    }

    @Test
    fun `scrubs apiKey, cfClientSecret, Bearer tokens, CF header, and URL secrets across HTTP, MCP, and exception errors`() {
        val apiKey = "mp-live-secret-abcdef1234"
        val cfSecret = "cf-access-secret-987654321"
        val bearerTok = "eyJhbGciOiJIUzI1NiJ9.secretpayload"
        val leakedUrl = "https://alice:topsecret@gw.example.com/v1?api_key=query-secret-555&token=tok-777"

        // Direct helper check for network exception messages & nested JSON
        val scrubbedErr = MagpieErrorRedactionSupport.redactText(
            "Connect failed to $leakedUrl with Bearer $bearerTok CF-Access-Client-Secret: $cfSecret key=$apiKey",
            apiKey,
            cfSecret,
        )
        assertFalse(scrubbedErr.contains(apiKey))
        assertFalse(scrubbedErr.contains(cfSecret))
        assertFalse(scrubbedErr.contains(bearerTok))
        assertFalse(scrubbedErr.contains("topsecret"))
        assertFalse(scrubbedErr.contains("query-secret-555"))
        assertFalse(scrubbedErr.contains("tok-777"))
        assertTrue(scrubbedErr.contains("Bearer ***"))
        assertTrue(scrubbedErr.contains("https://***@gw.example.com"))

        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            server.createContext("/v1/magpie/json-err") { ex ->
                val body = """{"error":{"code":"auth_err_$apiKey","message":"Rejected Bearer $bearerTok and CF-Access-Client-Secret: $cfSecret from $leakedUrl"}}"""
                    .toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(401, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            server.createContext("/v1/magpie/plain-err") { ex ->
                val body = "Upstream failure for $apiKey Bearer $bearerTok CF-Access-Client-Secret=$cfSecret $leakedUrl"
                    .toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "text/plain")
                ex.sendResponseHeaders(500, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            server.createContext("/v1/magpie/mcp/web-search") { ex ->
                val reqBody = ex.requestBody.bufferedReader(StandardCharsets.UTF_8).use { it.readText() }
                val reqObj = json.parseToJsonElement(reqBody).jsonObject
                val reqId = reqObj["id"]?.jsonPrimitive?.content ?: "1"
                val method = reqObj["method"]?.jsonPrimitive?.content.orEmpty()
                val toolName = reqObj["params"]?.jsonObject?.get("name")?.jsonPrimitive?.content.orEmpty()
                val resp = when {
                    method == "tools/list" ->
                        """{"jsonrpc":"2.0","id":"$reqId","error":{"code":-32000,"message":"List failed with $apiKey Bearer $bearerTok $leakedUrl"}}"""
                    toolName == "rpc-fail" ->
                        """{"jsonrpc":"2.0","id":"$reqId","error":{"code":-32001,"message":"RPC failed CF-Access-Client-Secret: $cfSecret $apiKey"}}"""
                    else ->
                        """{"jsonrpc":"2.0","id":"$reqId","result":{"isError":true,"content":[{"type":"text","text":"Tool exploded: $apiKey Bearer $bearerTok $leakedUrl"}]}}"""
                }
                val b = resp.toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, b.size.toLong())
                ex.responseBody.use { it.write(b) }
            }
            server.start()

            val (_, client) = configuredClient(server.address.port, apiKey = apiKey)
            val directScrubbedBody = MagpieErrorRedactionSupport.redactErrorBody(
                json,
                """{"error":{"message":"leaked raw $cfSecret and $apiKey"}}""",
                listOf(apiKey, cfSecret),
            )
            assertFalse("Direct redactErrorBody leaked cfSecret", directScrubbedBody.contains(cfSecret))
            assertFalse("Direct redactErrorBody leaked apiKey", directScrubbedBody.contains(apiKey))

            val jsonErr = client.proxyJson("GET", "/v1/magpie/json-err")
            assertFalse(jsonErr.ok)
            assertEquals(401, jsonErr.status)
            assertEquals(401, jsonErr.upstreamStatus)
            for (secret in listOf(apiKey, cfSecret, bearerTok, "topsecret", "query-secret-555", "tok-777")) {
                assertFalse("JSON body leaked $secret", jsonErr.bodyJson.contains(secret))
                assertFalse("rawText leaked $secret", jsonErr.rawText.contains(secret))
                assertFalse("errorCode leaked $secret", jsonErr.errorCode.orEmpty().contains(secret))
            }

            val plainErr = client.proxyJson("GET", "/v1/magpie/plain-err")
            assertFalse(plainErr.ok)
            assertEquals(500, plainErr.status)
            for (secret in listOf(apiKey, cfSecret, bearerTok, "topsecret", "query-secret-555")) {
                assertFalse("Plain-text body leaked $secret", plainErr.bodyJson.contains(secret))
                assertFalse("Plain-text rawText leaked $secret", plainErr.rawText.contains(secret))
            }

            val mcpListErr = client.listMcpTools("web-search")
            assertFalse(mcpListErr.ok)
            assertEquals("MCP_RPC_ERROR", mcpListErr.errorCode)
            for (secret in listOf(apiKey, bearerTok, "topsecret", "query-secret-555")) {
                assertFalse("MCP list error leaked $secret", mcpListErr.bodyJson.contains(secret))
            }

            val mcpRpcErr = client.callMcpTool("web-search", "rpc-fail")
            assertFalse(mcpRpcErr.ok)
            assertEquals("MCP_RPC_ERROR", mcpRpcErr.errorCode)
            assertFalse(mcpRpcErr.bodyJson.contains(apiKey))
            assertFalse(mcpRpcErr.bodyJson.contains(cfSecret))

            val mcpToolErr = client.callMcpTool("web-search", "tool-fail")
            assertFalse(mcpToolErr.ok)
            assertEquals("MCP_TOOL_ERROR", mcpToolErr.errorCode)
            for (secret in listOf(apiKey, bearerTok, "topsecret", "query-secret-555")) {
                assertFalse("MCP isError payload leaked $secret", mcpToolErr.bodyJson.contains(secret))
            }
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `overlapping dashboard and probe fanouts complete without pool-starvation timeouts`() {
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val serverExec = Executors.newFixedThreadPool(32)
        val callerExec = Executors.newFixedThreadPool(4)
        try {
            server.executor = serverExec
            val endpoints = listOf(
                "/api/hello" to """{"service":"magpie","version":"1.0"}""",
                "/v1/magpie/limit" to """{"full":true,"held":false}""",
                "/v1/magpie/statusline" to """{"text":"ok","compact":"ok"}""",
                "/v1/magpie/quotas/cards" to """{"cards":[]}""",
                "/v1/magpie/accounts" to """{"accounts":[]}""",
                "/v1/magpie/usage" to """{"requests":5,"input_tokens":100,"output_tokens":50}""",
                "/v1/magpie/usage/requests" to """{"items":[]}""",
                "/v1/magpie/concurrency" to """{"active":1}""",
                "/v1/magpie/trace" to """{"entries":[]}""",
                "/v1/magpie/mcp" to """{"servers":[]}""",
                "/v1/models" to """{"data":[{"id":"gpt-5"}]}""",
            )
            for ((path, payload) in endpoints) {
                server.createContext(path) { ex ->
                    Thread.sleep(150L)
                    val b = payload.toByteArray(StandardCharsets.UTF_8)
                    ex.responseHeaders.add("Content-Type", "application/json")
                    ex.sendResponseHeaders(200, b.size.toLong())
                    ex.responseBody.use { it.write(b) }
                }
            }
            server.start()

            val (_, client) = configuredClient(server.address.port)
            val f1 = callerExec.submit<MagpieCloudGatewayClient.GatewayCallResult> { client.dashboard("24h", forceRefresh = false) }
            val f2 = callerExec.submit<MagpieCloudGatewayClient.GatewayCallResult> { client.dashboard("7d", forceRefresh = false) }
            val f3 = callerExec.submit<MagpieCloudGatewayClient.GatewayCallResult> { client.probe() }
            val f4 = callerExec.submit<MagpieCloudGatewayClient.GatewayCallResult> { client.probe() }

            val d1 = f1.get(10, TimeUnit.SECONDS)
            val d2 = f2.get(10, TimeUnit.SECONDS)
            val p1 = f3.get(10, TimeUnit.SECONDS)
            val p2 = f4.get(10, TimeUnit.SECONDS)

            assertTrue(d1.ok)
            assertTrue(d2.ok)
            assertTrue(p1.ok)
            assertTrue(p2.ok)
            val degraded1 = json.parseToJsonElement(d1.bodyJson).jsonObject["degradedEndpoints"]!!.jsonArray
            val degraded2 = json.parseToJsonElement(d2.bodyJson).jsonObject["degradedEndpoints"]!!.jsonArray
            assertEquals("Expected zero degraded endpoints on 24h dashboard", 0, degraded1.size)
            assertEquals("Expected zero degraded endpoints on 7d dashboard", 0, degraded2.size)
        } finally {
            callerExec.shutdownNow()
            server.stop(0)
            serverExec.shutdownNow()
        }
    }

    @Test
    fun `coalesced dashboard waiter times out cleanly within bounded wait timeout`() {
        val releaseFirst = CountDownLatch(1)
        val firstEntered = CountDownLatch(1)
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val serverExec = Executors.newFixedThreadPool(16)
        val callerExec = Executors.newFixedThreadPool(2)
        try {
            server.executor = serverExec
            server.createContext("/") { ex ->
                if (ex.requestURI.path == "/api/hello") {
                    firstEntered.countDown()
                    releaseFirst.await(5, TimeUnit.SECONDS)
                }
                val b = """{"ok":true}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, b.size.toLong())
                ex.responseBody.use { it.write(b) }
            }
            server.start()

            val (_, client) = configuredClient(server.address.port, coalescedWaitTimeoutMs = 150L)
            val ownerFuture = callerExec.submit<MagpieCloudGatewayClient.GatewayCallResult> {
                client.dashboard("24h", forceRefresh = false)
            }
            assertTrue("First dashboard should hit server", firstEntered.await(3, TimeUnit.SECONDS))

            val started = System.nanoTime()
            val waiterRes = client.dashboard("24h", forceRefresh = false)
            val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started)

            assertFalse(waiterRes.ok)
            assertEquals(504, waiterRes.status)
            assertEquals("TIMEOUT", waiterRes.errorCode)
            assertTrue("Coalesced waiter should time out promptly, took ${elapsedMs}ms", elapsedMs < 1_500L)

            releaseFirst.countDown()
            assertTrue(ownerFuture.get(5, TimeUnit.SECONDS).ok)
        } finally {
            releaseFirst.countDown()
            callerExec.shutdownNow()
            server.stop(0)
            serverExec.shutdownNow()
        }
    }

    @Test
    fun `forceRefresh cancels same-window superseded fanout and preserves fresh cache entry`() {
        val firstArrived = CountDownLatch(1)
        val blockFirst = CountDownLatch(1)
        val helloCalls = AtomicInteger(0)
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val serverExec = Executors.newFixedThreadPool(32)
        val callerExec = Executors.newSingleThreadExecutor()
        try {
            server.executor = serverExec
            server.createContext("/") { ex ->
                val payload = if (ex.requestURI.path == "/api/hello") {
                    val callNum = helloCalls.incrementAndGet()
                    if (callNum == 1) {
                        firstArrived.countDown()
                        blockFirst.await(5, TimeUnit.SECONDS)
                        """{"service":"magpie","version":"stale-v1"}"""
                    } else {
                        """{"service":"magpie","version":"fresh-v2"}"""
                    }
                } else {
                    """{"ok":true}"""
                }
                val b = payload.toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, b.size.toLong())
                ex.responseBody.use { it.write(b) }
            }
            server.start()

            val (_, client) = configuredClient(server.address.port)
            val firstFuture = callerExec.submit<MagpieCloudGatewayClient.GatewayCallResult> {
                client.dashboard("24h", forceRefresh = false)
            }
            assertTrue("First 24h dashboard should reach /api/hello", firstArrived.await(3, TimeUnit.SECONDS))

            val refreshStarted = System.nanoTime()
            val freshRes = client.dashboard("24h", forceRefresh = true)
            assertTrue(freshRes.ok)
            val freshObj = json.parseToJsonElement(freshRes.bodyJson).jsonObject
            assertEquals(true, freshObj["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("fresh-v2", freshObj["hello"]?.jsonObject?.get("version")?.jsonPrimitive?.content)

            // Superseded same-window dashboard should unwind promptly due to fanout handle cancellation
            val firstRes = firstFuture.get(2, TimeUnit.SECONDS)
            val totalMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - refreshStarted)
            assertNotNull(firstRes)
            val firstDegraded = json.parseToJsonElement(firstRes.bodyJson).jsonObject["degradedEndpoints"]!!.jsonArray
            assertTrue("Superseded 24h fanout should record degraded endpoints on cancel", firstDegraded.isNotEmpty())
            assertTrue("Superseded fanout should unwind promptly, took ${totalMs}ms", totalMs < 2_000L)

            // Subsequent non-forceRefresh read must hit the fresh cache entry rather than stale data or network
            val cachedRes = client.dashboard("24h", forceRefresh = false)
            assertTrue(cachedRes.ok)
            val cachedObj = json.parseToJsonElement(cachedRes.bodyJson).jsonObject
            assertEquals("fresh-v2", cachedObj["hello"]?.jsonObject?.get("version")?.jsonPrimitive?.content)
            assertEquals("Expected cached 24h response without extra /api/hello call", 2, helloCalls.get())
        } finally {
            blockFirst.countDown()
            callerExec.shutdownNow()
            server.stop(0)
            serverExec.shutdownNow()
        }
    }

    @Test
    fun `forceRefresh on 7d does not cancel or invalidate an in-flight 24h request while clearDashboardCache cancels all`() {
        val window24hArrived = CountDownLatch(1)
        val release24h = CountDownLatch(1)
        val clearArrived = CountDownLatch(1)
        val releaseClear = CountDownLatch(1)
        val usage24hCalls = AtomicInteger(0)
        val usage7dCalls = AtomicInteger(0)
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val serverExec = Executors.newFixedThreadPool(32)
        val callerExec = Executors.newFixedThreadPool(2)
        try {
            server.executor = serverExec
            server.createContext("/") { ex ->
                val path = ex.requestURI.path
                val query = ex.requestURI.rawQuery.orEmpty()
                val payload = when {
                    path == "/v1/magpie/usage" && query.contains("window=24h") -> {
                        val n = usage24hCalls.incrementAndGet()
                        if (n == 1) {
                            window24hArrived.countDown()
                            release24h.await(5, TimeUnit.SECONDS)
                        } else if (n == 2) {
                            clearArrived.countDown()
                            releaseClear.await(5, TimeUnit.SECONDS)
                        }
                        """{"requests":24,"input_tokens":240,"output_tokens":24}"""
                    }
                    path == "/v1/magpie/usage" && query.contains("window=7d") -> {
                        usage7dCalls.incrementAndGet()
                        """{"requests":77,"input_tokens":700,"output_tokens":70}"""
                    }
                    else -> """{"ok":true}"""
                }
                val b = payload.toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, b.size.toLong())
                ex.responseBody.use { it.write(b) }
            }
            server.start()

            val (_, client) = configuredClient(server.address.port)
            val future24h = callerExec.submit<MagpieCloudGatewayClient.GatewayCallResult> {
                client.dashboard("24h", forceRefresh = false)
            }
            assertTrue("24h dashboard should reach /v1/magpie/usage", window24hArrived.await(3, TimeUnit.SECONDS))

            // Force-refreshing 7d must complete cleanly without cancelling or invalidating the in-flight 24h query
            val res7d = client.dashboard("7d", forceRefresh = true)
            assertTrue(res7d.ok)
            val obj7d = json.parseToJsonElement(res7d.bodyJson).jsonObject
            assertEquals(0, obj7d["degradedEndpoints"]!!.jsonArray.size)
            assertEquals(77, obj7d["usage"]?.jsonObject?.get("requests")?.jsonPrimitive?.intOrNull)
            assertFalse("In-flight 24h dashboard must not be cancelled by 7d forceRefresh", future24h.isDone)

            release24h.countDown()
            val res24h = future24h.get(3, TimeUnit.SECONDS)
            assertTrue(res24h.ok)
            val obj24h = json.parseToJsonElement(res24h.bodyJson).jsonObject
            assertEquals(0, obj24h["degradedEndpoints"]!!.jsonArray.size)
            assertEquals(24, obj24h["usage"]?.jsonObject?.get("requests")?.jsonPrimitive?.intOrNull)

            // 24h completion should still populate its own cache entry
            val cached24h = client.dashboard("24h", forceRefresh = false)
            assertTrue(cached24h.ok)
            assertEquals(1, usage24hCalls.get())
            assertEquals(1, usage7dCalls.get())

            // Whole-config invalidation via clearDashboardCache() must cancel all in-flight windows
            val clearedFuture = callerExec.submit<MagpieCloudGatewayClient.GatewayCallResult> {
                client.dashboard("24h", forceRefresh = true)
            }
            assertTrue("Second 24h dashboard should reach /v1/magpie/usage", clearArrived.await(3, TimeUnit.SECONDS))
            val clearStarted = System.nanoTime()
            client.clearDashboardCache()
            val clearedRes = clearedFuture.get(2, TimeUnit.SECONDS)
            val clearElapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - clearStarted)
            val clearedDegraded = json.parseToJsonElement(clearedRes.bodyJson).jsonObject["degradedEndpoints"]!!.jsonArray
            assertTrue("clearDashboardCache should cancel in-flight fanout", clearedDegraded.isNotEmpty())
            assertTrue("clearDashboardCache should unwind promptly, took ${clearElapsedMs}ms", clearElapsedMs < 2_000L)
        } finally {
            release24h.countDown()
            releaseClear.countDown()
            callerExec.shutdownNow()
            server.stop(0)
            serverExec.shutdownNow()
        }
    }

    @Test
    fun `probe failure propagates causeCode and upstreamStatus for HTTP 401 and connection refused`() {
        val apiKey = "mp-probe-secret-778899"
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            server.createContext("/") { ex ->
                val b = """{"error":{"code":"invalid_api_key","message":"Rejected Bearer $apiKey"}}"""
                    .toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(401, b.size.toLong())
                ex.responseBody.use { it.write(b) }
            }
            server.start()

            val (_, client) = configuredClient(server.address.port, apiKey = apiKey)
            val res401 = client.probe()
            assertFalse(res401.ok)
            assertEquals(502, res401.status)
            assertEquals(401, res401.upstreamStatus)
            val obj401 = json.parseToJsonElement(res401.bodyJson).jsonObject
            assertEquals("MAGPIE_GATEWAY_UNREACHABLE", obj401["error"]?.jsonPrimitive?.content)
            assertEquals("invalid_api_key", obj401["causeCode"]?.jsonPrimitive?.content)
            assertEquals(401, obj401["upstreamStatus"]?.jsonPrimitive?.intOrNull)
            val msg401 = obj401["message"]?.jsonPrimitive?.content.orEmpty()
            assertTrue("Expected HTTP 401 in probe message: $msg401", msg401.contains("HTTP 401"))
            assertFalse("Probe message leaked apiKey", msg401.contains(apiKey))
        } finally {
            server.stop(0)
        }

        val closedPort = ServerSocket(0).use { it.localPort }
        val (_, refusedClient) = configuredClient(closedPort)
        val resRefused = refusedClient.probe()
        assertFalse(resRefused.ok)
        assertEquals(502, resRefused.status)
        val objRefused = json.parseToJsonElement(resRefused.bodyJson).jsonObject
        assertEquals("UPSTREAM_CONNECTION_REFUSED", objRefused["causeCode"]?.jsonPrimitive?.content)
        assertNull(objRefused["upstreamStatus"])
    }

    @Test
    fun `cancelling in-flight magpie_mcp via OnDeviceAgentHelpers disconnects socket and returns promptly`() {
        val requestArrived = CountDownLatch(1)
        val releaseServer = CountDownLatch(1)
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val serverExec = Executors.newFixedThreadPool(4)
        val wsDir = Files.createTempDirectory("osmat-magpie-abort-ws").toFile()
        try {
            server.executor = serverExec
            server.createContext("/v1/magpie/mcp/web-search") { ex ->
                requestArrived.countDown()
                releaseServer.await(10, TimeUnit.SECONDS)
                ex.close()
            }
            server.start()

            val (store, client) = configuredClient(server.address.port)
            val deps = OnDeviceAgentHelpers.ToolRuntimeDeps(
                configStore = store,
                posixShell = EmbeddedPosixShell(wsDir),
                shizukuExecutor = null,
                nowPlayingController = null,
                magpieClient = client,
                dovetClient = null,
                crossDeviceBridge = null,
            )
            val cancelled = AtomicBoolean(false)
            val abortHookRef = AtomicReference<(() -> Unit)?>(null)
            val exec = Executors.newSingleThreadExecutor()
            try {
                val started = System.nanoTime()
                val future = exec.submit<Pair<Boolean, String>> {
                    runBlocking {
                        OnDeviceAgentHelpers.executeOnDeviceTool(
                            deps = deps,
                            name = "magpie_mcp",
                            args = buildJsonObject {
                                put("server", "web-search")
                                put("action", "call_tool")
                                put("tool", "slow_search")
                            },
                            sessionId = "sess-abort",
                            onTodoUpdated = {},
                            onShellDelta = { _, _ -> },
                            onActiveProcess = null,
                            isCancelled = { cancelled.get() },
                            onAbortableConnection = { hook -> abortHookRef.set(hook) },
                        )
                    }
                }
                assertTrue("MCP request should arrive at server", requestArrived.await(3, TimeUnit.SECONDS))
                cancelled.set(true)
                abortHookRef.get()?.invoke()

                val (ok, body) = future.get(2, TimeUnit.SECONDS)
                val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started)
                assertFalse(ok)
                assertTrue("Expected MAGPIE_REQUEST_ABORTED in $body", body.contains("MAGPIE_REQUEST_ABORTED"))
                assertTrue("Aborted MCP call should return promptly, took ${elapsedMs}ms", elapsedMs < 1_500L)
            } finally {
                exec.shutdownNow()
            }
        } finally {
            releaseServer.countDown()
            server.stop(0)
            serverExec.shutdownNow()
            wsDir.deleteRecursively()
        }
    }

    private fun postLoopbackJson(port: Int, path: String, bodyJson: String): Pair<Int, String> {
        val conn = (URI("http://127.0.0.1:$port$path").toURL().openConnection() as HttpURLConnection).apply {
            requestMethod = "POST"
            connectTimeout = 5_000
            readTimeout = 10_000
            doOutput = true
            setRequestProperty("Content-Type", "application/json; charset=utf-8")
            outputStream.use { it.write(bodyJson.toByteArray(StandardCharsets.UTF_8)) }
        }
        return try {
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            code to stream?.bufferedReader(StandardCharsets.UTF_8)?.use { it.readText() }.orEmpty()
        } finally {
            conn.disconnect()
        }
    }

    private fun awaitTimedWaiting(thread: Thread) {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(2)
        while (thread.state != Thread.State.TIMED_WAITING && thread.isAlive && System.nanoTime() < deadline) {
            Thread.sleep(5L)
        }
    }

    @Test
    fun `disabled probe rejects empty baseUrl with 403 and zero upstream calls while allowing explicit draft baseUrl`() {
        val upstreamHits = AtomicInteger(0)
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            server.createContext("/") { ex ->
                upstreamHits.incrementAndGet()
                val body = when (ex.requestURI.path) {
                    "/api/hello" -> """{"service":"magpie","version":"1.0"}"""
                    "/v1/models" -> """{"data":[{"id":"gpt-5"}]}"""
                    else -> """{"ok":true}"""
                }.toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            server.start()

            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
            val savedUrl = "http://127.0.0.1:${server.address.port}"
            store.saveMagpiePluginConfig(
                enabled = false,
                reusePrimaryEndpoint = false,
                baseUrl = savedUrl,
                apiKey = "mp-disabled-stored-secret",
            )
            LoopbackControlServer(requestedPort = 0, configStore = store).use { loopback ->
                val port = loopback.start()
                val (emptyCode, emptyBody) = postLoopbackJson(port, "/v1/plugins/magpie/probe", "{}")
                assertEquals(403, emptyCode)
                assertTrue(emptyBody.contains("MAGPIE_PLUGIN_DISABLED"))
                assertEquals(0, upstreamHits.get())

                val (blankCode, blankBody) = postLoopbackJson(port, "/v1/plugins/magpie/probe", """{"baseUrl":"   "}""")
                assertEquals(403, blankCode)
                assertTrue(blankBody.contains("MAGPIE_PLUGIN_DISABLED"))
                assertEquals(0, upstreamHits.get())

                val (draftCode, draftBody) = postLoopbackJson(port, "/v1/plugins/magpie/probe", """{"baseUrl":"$savedUrl"}""")
                assertEquals(200, draftCode)
                assertTrue(draftBody.contains("\"ok\":true"))
                assertTrue(upstreamHits.get() > 0)
            }
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `resolveProbeConnection clears cfClientId and cfClientSecret on explicit empty cfClientId`() {
        val eff = MagpieCloudGatewayClient.ResolvedConnection(
            baseUrl = "https://gw.example.com",
            apiKey = "mp-saved-key",
            cfClientId = "cf-saved-id",
            cfClientSecret = "cf-saved-secret",
            pinnedAccount = "acc-1",
        )
        val emptyId = MagpieModelProbeSupport.resolveProbeConnection(eff, baseUrlOverride = "https://gw.example.com/v1", cfClientIdOverride = "")
        assertEquals("", emptyId.cfClientId)
        assertEquals("", emptyId.cfClientSecret)
        assertEquals("mp-saved-key", emptyId.apiKey)

        val blankId = MagpieModelProbeSupport.resolveProbeConnection(eff, baseUrlOverride = "https://gw.example.com", cfClientIdOverride = "   ", cfClientSecretOverride = "cf-new-secret")
        assertEquals("", blankId.cfClientId)
        assertEquals("", blankId.cfClientSecret)

        val emptySec = MagpieModelProbeSupport.resolveProbeConnection(eff, baseUrlOverride = "https://gw.example.com", cfClientSecretOverride = "  ")
        assertEquals("cf-saved-id", emptySec.cfClientId)
        assertEquals("", emptySec.cfClientSecret)

        val maskedSec = MagpieModelProbeSupport.resolveProbeConnection(eff, baseUrlOverride = "https://gw.example.com", cfClientSecretOverride = "••••••••")
        assertEquals("cf-saved-id", maskedSec.cfClientId)
        assertEquals("cf-saved-secret", maskedSec.cfClientSecret)

        val clearFlag = MagpieModelProbeSupport.resolveProbeConnection(eff, baseUrlOverride = "https://gw.example.com", cfClientIdOverride = "cf-ignored", cfClientSecretOverride = "cf-sec-ignored", clearCfSecret = true)
        assertEquals("", clearFlag.cfClientId)
        assertEquals("", clearFlag.cfClientSecret)
    }

    @Test
    fun `forceRefresh hands off fresh snapshot to coalesced waiters while cancelling superseded owner`() {
        val firstArrived = CountDownLatch(1)
        val blockFirst = CountDownLatch(1)
        val helloCalls = AtomicInteger(0)
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val serverExec = Executors.newFixedThreadPool(32)
        val ownerExec = Executors.newSingleThreadExecutor()
        try {
            server.executor = serverExec
            server.createContext("/") { ex ->
                val body = when {
                    ex.requestURI.path != "/api/hello" -> """{"ok":true}"""
                    helloCalls.incrementAndGet() == 1 -> {
                        firstArrived.countDown()
                        blockFirst.await(5, TimeUnit.SECONDS)
                        """{"service":"magpie","version":"stale-v1"}"""
                    }
                    else -> """{"service":"magpie","version":"fresh-v2"}"""
                }.toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            server.start()

            val (_, client) = configuredClient(server.address.port)
            val ownerFuture = ownerExec.submit<MagpieCloudGatewayClient.GatewayCallResult> { client.dashboard("24h", forceRefresh = false) }
            assertTrue(firstArrived.await(3, TimeUnit.SECONDS))

            val waiterResRef = AtomicReference<MagpieCloudGatewayClient.GatewayCallResult>()
            val waiterThread = Thread { waiterResRef.set(client.dashboard("24h", forceRefresh = false)) }.apply { start() }
            awaitTimedWaiting(waiterThread)

            assertTrue(client.dashboard("24h", forceRefresh = true).ok)
            waiterThread.join(3_000L)
            val waiterRes = waiterResRef.get()
            assertNotNull(waiterRes)
            assertTrue("Coalesced waiter should receive fresh forceRefresh snapshot", waiterRes.ok)
            val waiterObj = json.parseToJsonElement(waiterRes.bodyJson).jsonObject
            assertEquals("fresh-v2", waiterObj["hello"]?.jsonObject?.get("version")?.jsonPrimitive?.content)
            assertEquals(0, waiterObj["degradedEndpoints"]!!.jsonArray.size)

            val ownerRes = ownerFuture.get(2, TimeUnit.SECONDS)
            assertTrue(json.parseToJsonElement(ownerRes.bodyJson).jsonObject["degradedEndpoints"]!!.jsonArray.isNotEmpty())
        } finally {
            blockFirst.countDown()
            ownerExec.shutdownNow()
            server.stop(0)
            serverExec.shutdownNow()
        }
    }

    @Test
    fun `DashboardCache cancels coalesced waiters on clear and avoids untracked fallback handles on failure`() {
        val okPair = MagpieCloudGatewayClient.GatewayCallResult(true, 200, """{"ok":true}""") to true
        val clearCache = MagpieFanoutCoordinator.DashboardCache(8_000L, 4, 5_000L)
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        val clearFetches = AtomicInteger(0)
        val handleRef = AtomicReference<MagpieFanoutCoordinator.FanoutHandle?>()
        val owner1 = Thread {
            clearCache.getOrFetch("24h", forceRefresh = false) { handle ->
                clearFetches.incrementAndGet()
                handleRef.set(handle)
                entered.countDown()
                release.await(5, TimeUnit.SECONDS)
                MagpieCloudGatewayClient.GatewayCallResult(false, 499, """{"ok":false}""", errorCode = "MAGPIE_REQUEST_ABORTED") to false
            }
        }.apply { start() }
        assertTrue(entered.await(2, TimeUnit.SECONDS))
        val waiter1Ref = AtomicReference<MagpieCloudGatewayClient.GatewayCallResult>()
        val waiter1 = Thread { waiter1Ref.set(clearCache.getOrFetch("24h", forceRefresh = false) { clearFetches.incrementAndGet(); okPair }) }.apply { start() }
        awaitTimedWaiting(waiter1)

        clearCache.clear()
        waiter1.join(2_000L)
        val waiter1Res = waiter1Ref.get()
        assertNotNull(waiter1Res)
        assertFalse(waiter1Res.ok)
        assertEquals(499, waiter1Res.status)
        assertEquals("MAGPIE_REQUEST_ABORTED", waiter1Res.errorCode)
        assertTrue(handleRef.get()!!.isCancelled())
        assertEquals(1, clearFetches.get())
        release.countDown()
        owner1.join(2_000L)

        val failCache = MagpieFanoutCoordinator.DashboardCache(8_000L, 4, 5_000L)
        val failEntered = CountDownLatch(1)
        val failRelease = CountDownLatch(1)
        val failFetches = AtomicInteger(0)
        val owner2 = Thread {
            runCatching {
                failCache.getOrFetch("24h", forceRefresh = false) {
                    failFetches.incrementAndGet()
                    failEntered.countDown()
                    failRelease.await(5, TimeUnit.SECONDS)
                    throw IllegalStateException("upstream boom")
                }
            }
        }.apply { start() }
        assertTrue(failEntered.await(2, TimeUnit.SECONDS))
        val waiter2Ref = AtomicReference<MagpieCloudGatewayClient.GatewayCallResult>()
        val waiter2 = Thread { waiter2Ref.set(failCache.getOrFetch("24h", forceRefresh = false) { failFetches.incrementAndGet(); okPair }) }.apply { start() }
        awaitTimedWaiting(waiter2)
        failRelease.countDown()

        waiter2.join(2_000L)
        val waiter2Res = waiter2Ref.get()
        assertNotNull(waiter2Res)
        assertFalse(waiter2Res.ok)
        assertEquals(502, waiter2Res.status)
        assertEquals("MAGPIE_DASHBOARD_FAILED", waiter2Res.errorCode)
        assertEquals(1, failFetches.get())
        owner2.join(2_000L)
    }
}
