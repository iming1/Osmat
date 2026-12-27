package dev.tanner.osmat

import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.AndroidCrossDeviceBridge
import dev.tanner.osmat.agenthub.NativeAgentHubKeepAliveStream
import dev.tanner.osmat.agenthub.NativeAgentHubScreenBackoffPolicy
import dev.tanner.osmat.agenthub.NativeAgentHubStreamPolicy
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URI
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import javax.crypto.spec.SecretKeySpec

class AndroidWakeBackoffFencingAndCrossDeviceTest {

    private val json = Json { ignoreUnknownKeys = true }

    private fun newStore(prefix: String): Pair<File, SecureConfigStore> {
        val dir = Files.createTempDirectory(prefix).toFile()
        val key = SecretKeySpec(ByteArray(32) { 0x37 }, "AES")
        return dir to SecureConfigStore(secretKey = key, storageDir = dir)
    }

    private fun waitUntil(timeoutMs: Long = 5_000L, predicate: () -> Boolean): Boolean {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (predicate()) return true
            Thread.sleep(15)
        }
        return predicate()
    }

    private data class RawReq(
        val method: String,
        val path: String,
        val body: String,
    )

    private fun readHttpRequest(sock: Socket): RawReq {
        val ins = sock.getInputStream()
        val sb = StringBuilder()
        var b: Int
        while (true) {
            b = ins.read()
            if (b == -1) break
            sb.append(b.toChar())
            if (sb.length >= 4 && sb.endsWith("\r\n\r\n")) break
        }
        val lines = sb.toString().split("\r\n")
        val reqLine = lines.firstOrNull().orEmpty().split(' ')
        val method = reqLine.getOrNull(0).orEmpty()
        val path = reqLine.getOrNull(1).orEmpty()
        var contentLen = 0
        for (line in lines.drop(1)) {
            if (line.startsWith("Content-Length:", ignoreCase = true)) {
                contentLen = line.substringAfter(':').trim().toIntOrNull() ?: 0
            }
        }
        val bodyBytes = if (contentLen > 0) {
            val buf = ByteArray(contentLen)
            var off = 0
            while (off < contentLen) {
                val n = ins.read(buf, off, contentLen - off)
                if (n <= 0) break
                off += n
            }
            buf.copyOf(off)
        } else {
            ByteArray(0)
        }
        return RawReq(method, path, String(bodyBytes, StandardCharsets.UTF_8))
    }

    private fun writeHttpResponse(
        sock: Socket,
        status: Int,
        body: String,
        headers: Map<String, String> = emptyMap(),
    ) {
        val bytes = body.toByteArray(StandardCharsets.UTF_8)
        val raw = buildString {
            append("HTTP/1.1 ").append(status).append(" Status\r\n")
            if (headers.keys.none { it.equals("Content-Type", ignoreCase = true) }) {
                append("Content-Type: application/json; charset=utf-8\r\n")
            }
            for ((k, v) in headers) {
                append(k).append(": ").append(v).append("\r\n")
            }
            append("Content-Length: ").append(bytes.size).append("\r\n")
            append("Connection: close\r\n\r\n")
        }.toByteArray(StandardCharsets.UTF_8)
        sock.getOutputStream().write(raw)
        sock.getOutputStream().write(bytes)
        sock.getOutputStream().flush()
    }

    private class MockUpstream(
        private val server: ServerSocket,
        private val thread: Thread,
        private val stopLatch: CountDownLatch,
        val error: AtomicReference<Throwable?>,
    ) : AutoCloseable {
        val port: Int get() = server.localPort
        override fun close() {
            stopLatch.countDown()
            runCatching { server.close() }
            thread.join(1_000)
        }
    }

    private fun startMockServer(
        handler: (Socket, RawReq, Int) -> Unit,
    ): MockUpstream {
        val stopLatch = CountDownLatch(1)
        val readyLatch = CountDownLatch(1)
        val errorRef = AtomicReference<Throwable?>(null)
        val count = AtomicInteger(0)
        val server = ServerSocket(0, 32, InetAddress.getByName("127.0.0.1"))
        val thread = Thread {
            readyLatch.countDown()
            while (!server.isClosed && stopLatch.count > 0) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                val idx = count.incrementAndGet()
                Thread {
                    sock.use {
                        val req = runCatching { readHttpRequest(it) }.getOrNull() ?: return@use
                        try {
                            handler(it, req, idx)
                        } catch (t: Throwable) {
                            if (stopLatch.count > 0 && !server.isClosed) {
                                errorRef.compareAndSet(null, t)
                            }
                        }
                    }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }
        assertTrue("Synthetic upstream server should become ready", readyLatch.await(3, TimeUnit.SECONDS))
        return MockUpstream(server, thread, stopLatch, errorRef)
    }

    private data class LoopbackResp(
        val status: Int,
        val body: String,
        val retryAfter: String?,
    )

    private fun callLoopback(
        port: Int,
        token: String,
        method: String,
        path: String,
        body: String? = null,
    ): LoopbackResp {
        val conn = (URI("http://127.0.0.1:$port$path").toURL().openConnection() as HttpURLConnection).apply {
            requestMethod = method
            connectTimeout = 5_000
            readTimeout = 5_000
            setRequestProperty("X-Osmat-Token", token)
            if (body != null) {
                doOutput = true
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
            }
        }
        try {
            if (body != null) {
                conn.outputStream.use { it.write(body.toByteArray(StandardCharsets.UTF_8)) }
            }
            val status = conn.responseCode
            val stream = if (status in 200..299) conn.inputStream else conn.errorStream
            val text = stream?.bufferedReader(StandardCharsets.UTF_8)?.use { it.readText() }.orEmpty()
            return LoopbackResp(status, text, conn.getHeaderField("Retry-After"))
        } finally {
            conn.disconnect()
        }
    }

    @Test
    fun nativeKeepAliveStreamHonors429RetryAfterDespiteMidStreamSignalWake() {
        val firstReqArrived = CountDownLatch(1)
        val releaseFirstResp = CountDownLatch(1)
        val secondReqArrived = CountDownLatch(1)
        val firstRespSentAtMs = AtomicLong(0L)
        val secondReqAtMs = AtomicLong(0L)

        val upstream = startMockServer { sock, _, idx ->
            if (idx == 1) {
                firstReqArrived.countDown()
                releaseFirstResp.await(3, TimeUnit.SECONDS)
                firstRespSentAtMs.set(System.currentTimeMillis())
                writeHttpResponse(
                    sock,
                    429,
                    """{"ok":false,"error":"rate_limited"}""",
                    mapOf("Retry-After" to "1"),
                )
            } else {
                if (idx == 2) {
                    secondReqAtMs.set(System.currentTimeMillis())
                    secondReqArrived.countDown()
                }
                writeHttpResponse(
                    sock,
                    429,
                    """{"ok":false,"error":"rate_limited"}""",
                    mapOf("Retry-After" to "5"),
                )
            }
        }

        val (dir, store) = newStore("osmat-sse-wake-429")
        store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${upstream.port}", token = "tok-429")
        val stream = NativeAgentHubKeepAliveStream(
            configStore = store,
            agentHubClient = AgentHubGatewayClient(store),
            backoffPolicy = NativeAgentHubScreenBackoffPolicy(
                initialBackoffMs = 200L,
            ),
        )
        try {
            stream.start()
            assertTrue("First SSE request should reach upstream (err=${upstream.error.get()})", firstReqArrived.await(3, TimeUnit.SECONDS))
            // Fire mid-stream signalWake() while upstream 429 response is still in flight.
            stream.setScreenInteractive(false)
            stream.setScreenInteractive(true)
            releaseFirstResp.countDown()

            assertTrue("Second SSE attempt should eventually fire (err=${upstream.error.get()})", secondReqArrived.await(4, TimeUnit.SECONDS))
            val elapsedMs = secondReqAtMs.get() - firstRespSentAtMs.get()
            assertTrue(
                "Mid-stream signalWake() must not collapse 429 Retry-After=1s to 0ms (elapsed=${elapsedMs}ms)",
                elapsedMs >= 750L,
            )
            assertNull("Unexpected upstream handler error", upstream.error.get())
        } finally {
            stream.close()
            upstream.close()
            dir.deleteRecursively()
        }
    }

    @Test
    fun mobileNodeRelayHonors429RetryAfterDespiteMidStreamWake() {
        val firstHbArrived = CountDownLatch(1)
        val releaseFirstHb = CountDownLatch(1)
        val secondHbArrived = CountDownLatch(1)
        val firstHbSentAtMs = AtomicLong(0L)
        val secondHbAtMs = AtomicLong(0L)

        val upstream = startMockServer { sock, req, _ ->
            if (req.path == "/v3/remote/mobile-nodes/heartbeat") {
                if (firstHbArrived.count > 0) {
                    firstHbArrived.countDown()
                    releaseFirstHb.await(3, TimeUnit.SECONDS)
                    firstHbSentAtMs.set(System.currentTimeMillis())
                    writeHttpResponse(
                        sock,
                        429,
                        """{"ok":false,"error":"rate_limited"}""",
                        mapOf("Retry-After" to "1"),
                    )
                } else {
                    if (secondHbArrived.count > 0) {
                        secondHbAtMs.set(System.currentTimeMillis())
                        secondHbArrived.countDown()
                    }
                    writeHttpResponse(
                        sock,
                        429,
                        """{"ok":false,"error":"rate_limited"}""",
                        mapOf("Retry-After" to "5"),
                    )
                }
            } else {
                writeHttpResponse(sock, 200, """{"ok":true}""")
            }
        }

        val (dir, store) = newStore("osmat-relay-wake-429")
        store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${upstream.port}", token = "tok-relay")
        val bridge = AndroidCrossDeviceBridge(
            context = null,
            configStore = store,
            agentHubClient = AgentHubGatewayClient(store),
            posixShell = EmbeddedPosixShell(workspaceRoot = dir),
            shizukuExecutor = null,
            nowPlayingController = null,
        )
        bridge.updateConfig(buildJsonObject { put("allowRemoteDeviceControl", true) })
        try {
            bridge.startMobileNodeRelay()
            assertTrue("First heartbeat should reach upstream (err=${upstream.error.get()})", firstHbArrived.await(3, TimeUnit.SECONDS))
            // Fire mid-request wakeRelay() while heartbeat 429 response is still in flight.
            bridge.wakeRelay()
            releaseFirstHb.countDown()

            assertTrue("Second heartbeat should arrive after Retry-After (err=${upstream.error.get()})", secondHbArrived.await(4, TimeUnit.SECONDS))
            val elapsedMs = secondHbAtMs.get() - firstHbSentAtMs.get()
            assertTrue(
                "Mid-request wake() must not collapse relay 429 Retry-After=1s to 0ms (elapsed=${elapsedMs}ms)",
                elapsedMs >= 750L,
            )
            assertNull("Unexpected upstream handler error", upstream.error.get())
        } finally {
            bridge.close()
            upstream.close()
            dir.deleteRecursively()
        }
    }

    @Test
    fun loopbackStreamReturns429WithRetryAfterDuringActiveNativeCooldownWithoutProxyFallback() {
        assertNull(NativeAgentHubStreamPolicy.remainingCooldownSeconds(0L, nowNanos = 1_000L))
        assertNull(NativeAgentHubStreamPolicy.remainingCooldownSeconds(1_000L, nowNanos = 1_000L))
        assertEquals(1L, NativeAgentHubStreamPolicy.remainingCooldownSeconds(1_000_000_001L, nowNanos = 1_000_000_000L))
        assertEquals(5L, NativeAgentHubStreamPolicy.remainingCooldownSeconds(5_500_000_000L, nowNanos = 1_000_000_000L))

        val upstreamStreamHits = AtomicInteger(0)
        val upstreamStreamArrived = CountDownLatch(1)
        val upstream429Sent = CountDownLatch(1)
        val upstream = startMockServer { sock, req, _ ->
            if (req.path.startsWith("/v3/remote/stream")) {
                upstreamStreamHits.incrementAndGet()
                upstreamStreamArrived.countDown()
                writeHttpResponse(
                    sock,
                    429,
                    """{"ok":false,"error":"rate_limited"}""",
                    mapOf("Retry-After" to "5"),
                )
                upstream429Sent.countDown()
            } else {
                writeHttpResponse(sock, 200, """{"ok":true}""")
            }
        }

        val (dir, store) = newStore("osmat-loopback-cooldown")
        store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${upstream.port}", token = "tok-cool")
        val loopbackToken = "loop-cool-token"
        LoopbackControlServer(
            requestedPort = 0,
            configStore = store,
            posixShell = EmbeddedPosixShell(workspaceRoot = dir),
            authToken = loopbackToken,
        ).use { loopback ->
            try {
                val port = loopback.start()
                loopback.startNativeKeepAliveStream()
                assertTrue(
                    "Native keepalive stream should reach synthetic upstream (upstreamErr=${upstream.error.get()})",
                    upstreamStreamArrived.await(5, TimeUnit.SECONDS),
                )
                assertTrue(
                    "Synthetic upstream should finish writing 429 response (upstreamErr=${upstream.error.get()})",
                    upstream429Sent.await(5, TimeUnit.SECONDS),
                )
                assertTrue(
                    "Native keepalive stream should enter active cooldown after upstream 429 (hits=${upstreamStreamHits.get()}, upstreamErr=${upstream.error.get()})",
                    waitUntil(5_000L) { loopback.nativeAgentHubStream.activeCooldownRetryAfterSeconds() != null },
                )
                val hitsBeforeClient = upstreamStreamHits.get()
                val resp = callLoopback(port, loopbackToken, "GET", "/v3/remote/stream")
                assertEquals(429, resp.status)
                val retryAfterSec = resp.retryAfter?.toLongOrNull()
                assertNotNull("Expected Retry-After header on 429 cooldown response", retryAfterSec)
                assertTrue("Expected positive Retry-After seconds, got $retryAfterSec", retryAfterSec!! >= 1L)
                assertEquals(
                    "GET /v3/remote/stream must not fall back to direct proxySseStream during active cooldown",
                    hitsBeforeClient,
                    upstreamStreamHits.get(),
                )
                assertNull("Unexpected upstream handler error", upstream.error.get())
            } finally {
                upstream.close()
                dir.deleteRecursively()
            }
        }
    }

    @Test
    fun postConfigAccountSwitchBumpsLoginSequenceAndFencesInFlightLogin() {
        val loginAReachedUpstream = CountDownLatch(1)
        val releaseLoginA = CountDownLatch(1)

        val upstream = startMockServer { sock, req, _ ->
            if (req.method == "POST" && req.path == "/v1/auth/login") {
                loginAReachedUpstream.countDown()
                releaseLoginA.await(4, TimeUnit.SECONDS)
                writeHttpResponse(
                    sock,
                    200,
                    """{"ok":true}""",
                    mapOf("Set-Cookie" to "agent_pulse_session=cookie-account-a; Path=/; HttpOnly"),
                )
            } else {
                writeHttpResponse(sock, 401, """{"ok":false,"error":"unauthorized"}""")
            }
        }

        val (dir, store) = newStore("osmat-config-login-fence")
        val baseUrl = "http://127.0.0.1:${upstream.port}"
        store.saveAgentHubConfig(baseUrl = baseUrl, token = "tok-initial")
        val loopbackToken = "loop-fence-token"
        LoopbackControlServer(
            requestedPort = 0,
            configStore = store,
            posixShell = EmbeddedPosixShell(workspaceRoot = dir),
            authToken = loopbackToken,
        ).use { loopback ->
            try {
                val port = loopback.start()
                val loginARespRef = AtomicReference<LoopbackResp?>()
                val loginAThreadError = AtomicReference<Throwable?>()
                val loginAThreadStarted = CountDownLatch(1)
                val loginADone = CountDownLatch(1)
                Thread {
                    loginAThreadStarted.countDown()
                    try {
                        val res = callLoopback(
                            port,
                            loopbackToken,
                            "POST",
                            "/v1/agenthub/login",
                            """{"baseUrl":"$baseUrl","email":"alice@example.com","password":"pw-a"}""",
                        )
                        loginARespRef.set(res)
                    } catch (t: Throwable) {
                        loginAThreadError.set(t)
                    } finally {
                        loginADone.countDown()
                    }
                }.apply { isDaemon = true; start() }

                assertTrue("Account A login worker thread should start", loginAThreadStarted.await(3, TimeUnit.SECONDS))
                assertTrue(
                    "Account A login should reach upstream (loginResp=${loginARespRef.get()}, threadErr=${loginAThreadError.get()}, upstreamErr=${upstream.error.get()})",
                    loginAReachedUpstream.await(5, TimeUnit.SECONDS),
                )

                val cfgResp = callLoopback(
                    port,
                    loopbackToken,
                    "POST",
                    "/v1/config",
                    """{"agentHubBaseUrl":"$baseUrl","agentHubToken":"tok-account-b"}""",
                )
                assertEquals(200, cfgResp.status)
                assertEquals("tok-account-b", store.getAgentHubConfig().token)

                releaseLoginA.countDown()
                assertTrue(
                    "Account A login should finish (threadErr=${loginAThreadError.get()}, upstreamErr=${upstream.error.get()})",
                    loginADone.await(5, TimeUnit.SECONDS),
                )
                assertNull("Account A login background thread threw an exception", loginAThreadError.get())
                assertNull("Unexpected upstream handler error", upstream.error.get())

                val loginAResp = loginARespRef.get()
                assertNotNull(loginAResp)
                assertEquals(409, loginAResp!!.status)
                assertTrue("Expected LOGIN_SUPERSEDED error, got ${loginAResp.body}", loginAResp.body.contains("LOGIN_SUPERSEDED"))
                val finalCfg = store.getAgentHubConfig()
                assertEquals("tok-account-b", finalCfg.token)
                assertEquals("", finalCfg.cookie)
            } finally {
                releaseLoginA.countDown()
                upstream.close()
                dir.deleteRecursively()
            }
        }
    }

    @Test
    fun buildFlightKeyIsolatesTransportAndAccountGenerationsAndPreventsHandoverCoalescing() {
        val cfg = SecureConfigStore.AgentHubGatewayConfig(
            baseUrl = "https://hub.example.com",
            token = "tok-same",
            cookie = "",
            cfClientId = "",
            cfClientSecret = "",
        )
        val url = "https://hub.example.com/v3/remote/sessions"
        val keyT0A0 = AgentHubGatewayClient.buildFlightKey(url, cfg, transportGeneration = 0L, accountGeneration = 0L)
        val keyT1A0 = AgentHubGatewayClient.buildFlightKey(url, cfg, transportGeneration = 1L, accountGeneration = 0L)
        val keyT0A1 = AgentHubGatewayClient.buildFlightKey(url, cfg, transportGeneration = 0L, accountGeneration = 1L)
        assertNotEquals("Different transport generations must produce distinct flight keys", keyT0A0, keyT1A0)
        assertNotEquals("Different account generations must produce distinct flight keys", keyT0A0, keyT0A1)
        assertNotEquals("Different transport vs account generations must produce distinct keys", keyT1A0, keyT0A1)

        val firstGetReached = CountDownLatch(1)
        val releaseFirstGet = CountDownLatch(1)
        val upstream = startMockServer { sock, _, idx ->
            if (idx == 1) {
                firstGetReached.countDown()
                releaseFirstGet.await(3, TimeUnit.SECONDS)
                runCatching { writeHttpResponse(sock, 200, """{"ok":true,"gen":"old"}""") }
            } else {
                writeHttpResponse(sock, 200, """{"ok":true,"gen":"fresh"}""")
            }
        }

        val (dir, store) = newStore("osmat-flight-key-handover")
        store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${upstream.port}", token = "tok-handover")
        val client = AgentHubGatewayClient(store)
        try {
            val firstResRef = AtomicReference<AgentHubGatewayClient.GatewayCallResult?>()
            val firstErrRef = AtomicReference<Throwable?>()
            val firstDone = CountDownLatch(1)
            Thread {
                try {
                    firstResRef.set(client.proxyJson("GET", "/v3/remote/sessions", null))
                } catch (t: Throwable) {
                    firstErrRef.set(t)
                } finally {
                    firstDone.countDown()
                }
            }.apply { isDaemon = true; start() }

            assertTrue(
                "Pre-handover GET should reach upstream (err=${firstErrRef.get()}, upstreamErr=${upstream.error.get()})",
                firstGetReached.await(3, TimeUnit.SECONDS),
            )
            client.invalidateActiveTransport(accountSwitch = false)

            val freshRes = client.proxyJson("GET", "/v3/remote/sessions", null)
            assertTrue("Post-handover GET must succeed instead of coalescing onto aborted future", freshRes.ok)
            assertEquals(200, freshRes.status)
            assertTrue(freshRes.bodyJson.contains("\"fresh\""))

            releaseFirstGet.countDown()
            assertTrue("Pre-handover GET should complete", firstDone.await(3, TimeUnit.SECONDS))
            assertNull("Pre-handover GET background thread threw an exception", firstErrRef.get())
            assertNull("Unexpected upstream handler error", upstream.error.get())
            val firstRes = firstResRef.get()
            assertNotNull(firstRes)
            assertEquals(499, firstRes!!.status)
            assertTrue(firstRes.bodyJson.contains("CLIENT_ABORTED"))
        } finally {
            releaseFirstGet.countDown()
            upstream.close()
            dir.deleteRecursively()
        }
    }

    @Test
    fun crossDeviceRoutesPropagateUpstreamStatusesAndRetryAfterAndShortCircuitMobileNodes() {
        val sessionsStatus = AtomicInteger(401)
        val sessionsRetryAfter = AtomicReference<String?>(null)
        val mobileNodesCalls = AtomicInteger(0)
        val systemStatus = AtomicInteger(429)
        val systemRetryAfter = AtomicReference<String?>("12")
        val rcStatus = AtomicInteger(429)
        val rcRetryAfter = AtomicReference<String?>("7")

        val upstream = startMockServer { sock, req, _ ->
            when {
                req.path == "/v3/remote/sessions" -> {
                    val st = sessionsStatus.get()
                    val ra = sessionsRetryAfter.get()
                    val hdrs = if (ra != null) mapOf("Retry-After" to ra) else emptyMap()
                    writeHttpResponse(sock, st, """{"error":"sessions_err_$st","message":"sessions failed $st"}""", hdrs)
                }
                req.path == "/v3/remote/mobile-nodes" -> {
                    mobileNodesCalls.incrementAndGet()
                    writeHttpResponse(sock, 200, """{"nodes":[]}""")
                }
                req.path == "/v3/remote/runners/pc-1/system" -> {
                    val st = systemStatus.get()
                    val ra = systemRetryAfter.get()
                    val hdrs = if (ra != null) mapOf("Retry-After" to ra) else emptyMap()
                    writeHttpResponse(sock, st, """{"ok":false,"error":"sys_err_$st"}""", hdrs)
                }
                req.path == "/v3/remote/runners/pc-1/remote-control/session" -> {
                    val st = rcStatus.get()
                    val ra = rcRetryAfter.get()
                    val hdrs = if (ra != null) mapOf("Retry-After" to ra) else emptyMap()
                    writeHttpResponse(sock, st, """{"ok":false,"code":"RC_ERR_$st","message":"rc failed $st"}""", hdrs)
                }
                else -> writeHttpResponse(sock, 404, """{"ok":false,"error":"not_found"}""")
            }
        }

        val (dir, store) = newStore("osmat-xdev-status-propagation")
        store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${upstream.port}", token = "tok-xdev")
        val loopbackToken = "loop-xdev-token"
        LoopbackControlServer(
            requestedPort = 0,
            configStore = store,
            posixShell = EmbeddedPosixShell(workspaceRoot = dir),
            authToken = loopbackToken,
        ).use { loopback ->
            try {
                val port = loopback.start()

                // 1. GET /v1/cross-device/peers on 401 -> aligns with main warning contract (200, ok:true, warning)
                sessionsStatus.set(401)
                sessionsRetryAfter.set(null)
                mobileNodesCalls.set(0)
                val peers401 = callLoopback(port, loopbackToken, "GET", "/v1/cross-device/peers")
                assertEquals(200, peers401.status)
                assertEquals(1, mobileNodesCalls.get())
                val peers401Obj = json.parseToJsonElement(peers401.body).jsonObject
                assertEquals(true, peers401Obj["ok"]?.jsonPrimitive?.booleanOrNull)
                assertEquals("sessions failed 401", peers401Obj["warning"]?.jsonPrimitive?.contentOrNull)

                // 2. GET /v1/cross-device/peers on 429 + Retry-After -> 429, Retry-After: 9, zero /mobile-nodes calls
                sessionsStatus.set(429)
                sessionsRetryAfter.set("9")
                mobileNodesCalls.set(0)
                val peers429 = callLoopback(port, loopbackToken, "GET", "/v1/cross-device/peers")
                assertEquals(429, peers429.status)
                assertEquals("9", peers429.retryAfter)
                assertEquals(0, mobileNodesCalls.get())
                val peers429Obj = json.parseToJsonElement(peers429.body).jsonObject
                assertEquals(false, peers429Obj["ok"]?.jsonPrimitive?.booleanOrNull)

                // 3. POST /v1/cross-device/invoke (pc_list_devices) preserves 429 + Retry-After: 9
                val invList429 = callLoopback(
                    port,
                    loopbackToken,
                    "POST",
                    "/v1/cross-device/invoke",
                    """{"tool":"pc_list_devices","input":{}}""",
                )
                assertEquals(429, invList429.status)
                assertEquals("9", invList429.retryAfter)

                // 4. POST /v1/cross-device/invoke (pc_control system_status) preserves 429 + Retry-After: 12 and 401
                systemStatus.set(429)
                systemRetryAfter.set("12")
                val invSys429 = callLoopback(
                    port,
                    loopbackToken,
                    "POST",
                    "/v1/cross-device/invoke",
                    """{"tool":"pc_control","input":{"runnerId":"pc-1","action":"system_status"}}""",
                )
                assertEquals(429, invSys429.status)
                assertEquals("12", invSys429.retryAfter)

                systemStatus.set(401)
                systemRetryAfter.set(null)
                val invSys401 = callLoopback(
                    port,
                    loopbackToken,
                    "POST",
                    "/v1/cross-device/invoke",
                    """{"tool":"pc_control","input":{"runnerId":"pc-1","action":"system_status"}}""",
                )
                assertEquals(401, invSys401.status)
                assertNull(invSys401.retryAfter)

                // 5. POST /v1/remote-control/session preserves 429 + Retry-After: 7 and 401
                rcStatus.set(429)
                rcRetryAfter.set("7")
                val rc429 = callLoopback(
                    port,
                    loopbackToken,
                    "POST",
                    "/v1/remote-control/session",
                    """{"runnerId":"pc-1","deviceName":"PC-1"}""",
                )
                assertEquals(429, rc429.status)
                assertEquals("7", rc429.retryAfter)
                val rc429Obj = json.parseToJsonElement(rc429.body).jsonObject
                assertFalse(rc429Obj["ok"]?.jsonPrimitive?.booleanOrNull == true)
                assertEquals("RC_ERR_429", rc429Obj["code"]?.jsonPrimitive?.contentOrNull)

                rcStatus.set(401)
                rcRetryAfter.set(null)
                val rc401 = callLoopback(
                    port,
                    loopbackToken,
                    "POST",
                    "/v1/remote-control/session",
                    """{"runnerId":"pc-1","deviceName":"PC-1"}""",
                )
                assertEquals(401, rc401.status)
                assertNull(rc401.retryAfter)
                assertNull("Unexpected upstream handler error", upstream.error.get())
            } finally {
                upstream.close()
                dir.deleteRecursively()
            }
        }
    }
}
