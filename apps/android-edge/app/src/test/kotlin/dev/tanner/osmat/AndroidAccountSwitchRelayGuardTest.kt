package dev.tanner.osmat

import android.content.ContextWrapper
import android.content.SharedPreferences
import com.sun.net.httpserver.HttpServer
import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.MobileNodeRelayWorker
import dev.tanner.osmat.agenthub.MobileNodeRelayPowerPolicy
import dev.tanner.osmat.agenthub.NativeAgentHubStreamPolicy
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.OnDeviceToolPersistenceSupport
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.privilege.ShizukuBinderManager
import dev.tanner.osmat.privilege.ShizukuController
import dev.tanner.osmat.privilege.ShizukuStepExecutor
import dev.tanner.osmat.push.AgentHubFcmPayloadHandler
import dev.tanner.osmat.push.OsmatPushManager
import dev.tanner.osmat.security.PcSessionContextSupport
import dev.tanner.osmat.security.PcSessionContextSupport.AgentHubAccountScope
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.URI
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * Unit and loopback integration tests for two-phase relay quiesce during account switches,
 * non-blocking async FCM unregister, KEY_CF_ID cleanup on origin change, and
 * [OnDeviceToolPersistenceSupport] cross-account redaction.
 *
 * Author: Tanner
 */
class AndroidAccountSwitchRelayGuardTest {

    private val json = Json { ignoreUnknownKeys = true }

    @Before
    fun setUp() {
        AgentHubFcmPayloadHandler.clearDedupCacheForTest()
        OsmatPushManager.resetAgentHubSyncState()
    }

    @After
    fun tearDown() {
        AgentHubFcmPayloadHandler.clearDedupCacheForTest()
        OsmatPushManager.resetAgentHubSyncState()
    }

    @Test
    fun `OnDeviceToolPersistenceSupport redacts pcAccountChanged and honors checkpointSanitizedAfter`() {
        val acctA = AgentHubAccountScope.fromConfig(
            SecureConfigStore.AgentHubGatewayConfig(baseUrl = "https://hub.example.com", token = "tok-a"),
        )
        val pcChanged = OnDeviceToolPersistenceSupport.buildPersistedToolOutcome(
            toolName = "pc_control",
            isRemotePcCall = true,
            pcAccountChanged = true,
            pcAccountBefore = acctA,
            checkpointSanitizedAfter = null,
            sseOutput = """{"ok":true,"secret":"ACCT_B_DATA"}""",
            toolOk = true,
            hasScreenshot = true,
        )
        assertTrue(pcChanged.isError)
        assertEquals(0, pcChanged.imageCount)
        assertFalse(pcChanged.content.contains("ACCT_B_DATA"))
        val redactedObj = json.parseToJsonElement(pcChanged.content).jsonObject
        assertEquals(false, redactedObj["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("CROSS_ACCOUNT_REDACTED", redactedObj["code"]?.jsonPrimitive?.contentOrNull)

        val sanitized = PcSessionContextSupport.SanitizedToolResult(
            content = """[{"id":"u1","text":"kept"}]""",
            isError = false,
            redacted = true,
            fullyRedacted = false,
        )
        val cpPersisted = OnDeviceToolPersistenceSupport.buildPersistedToolOutcome(
            toolName = "context_checkpoint",
            isRemotePcCall = false,
            pcAccountChanged = false,
            pcAccountBefore = acctA,
            checkpointSanitizedAfter = sanitized,
            sseOutput = """[{"id":"pc_b","text":"LEAK"}]""",
            toolOk = true,
            hasScreenshot = false,
        )
        assertFalse(cpPersisted.isError)
        assertEquals("""[{"id":"u1","text":"kept"}]""", cpPersisted.content)
        assertFalse(cpPersisted.content.contains("LEAK"))
    }

    @Test
    fun `AgentHubConfigSupport removes stale KEY_CF_ID on origin change, clearCfSecret, and blank cfClientId`() {
        val tempDir = Files.createTempDirectory("osmat-cf-id-clear-").toFile()
        try {
            val store = SecureConfigStore(
                secretKey = SecureConfigStore.generateJvmTestKey(),
                storageDir = tempDir,
            )
            store.saveAgentHubConfig(
                baseUrl = "https://cf-origin-a.example.com",
                token = "tok-a",
                cfClientId = "cf-id-a",
                cfClientSecret = "cf-sec-a",
            )
            assertEquals("cf-id-a", store.getAgentHubConfig().cfClientId)
            assertEquals("cf-sec-a", store.getAgentHubConfig().cfClientSecret)

            // 1. Cross-origin switch without new CF headers clears both KEY_CF_ID and KEY_CF_SECRET
            val switched = store.saveAgentHubConfig(
                baseUrl = "https://plain-origin-b.example.com",
                token = "tok-b",
            )
            assertEquals("", switched.cfClientId)
            assertEquals("", switched.cfClientSecret)

            // 2. clearCfSecret without new cfClientId clears both KEY_CF_ID and KEY_CF_SECRET
            store.saveAgentHubConfig(
                baseUrl = "https://plain-origin-b.example.com",
                cfClientId = "cf-id-b",
                cfClientSecret = "cf-sec-b",
            )
            val afterClear = store.saveAgentHubConfig(clearCfSecret = true)
            assertEquals("", afterClear.cfClientId)
            assertEquals("", afterClear.cfClientSecret)

            // 3. Explicitly blank cfClientId removes KEY_CF_ID
            store.saveAgentHubConfig(
                baseUrl = "https://plain-origin-b.example.com",
                cfClientId = "cf-id-b2",
            )
            assertEquals("cf-id-b2", store.getAgentHubConfig().cfClientId)
            val afterBlank = store.saveAgentHubConfig(cfClientId = "   ")
            assertEquals("", afterBlank.cfClientId)
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun `login and config routes recover relay from authPaused and never block on slow FCM unregister`() {
        val tempRoot = Files.createTempDirectory("osmat-relay-quiesce-").toFile()
        val acctAHb401Sent = CountDownLatch(1)
        val acctBHbArrived = CountDownLatch(1)
        val acctCHbArrived = CountDownLatch(1)
        val slowUnregisterEntered = CountDownLatch(1)
        val releaseSlowUnregister = CountDownLatch(1)
        val hbAuthHeaders = CopyOnWriteArrayList<String>()
        val saw401 = AtomicBoolean(false)

        val mockGateway = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val gwPort = mockGateway.localPort
        val gwThread = Thread {
            while (!mockGateway.isClosed) {
                val client = runCatching { mockGateway.accept() }.getOrNull() ?: break
                Thread {
                    client.use { sock ->
                        val reader = sock.getInputStream().bufferedReader(StandardCharsets.UTF_8)
                        val reqLine = reader.readLine() ?: return@use
                        val headers = LinkedHashMap<String, String>()
                        var contentLen = 0
                        while (true) {
                            val h = reader.readLine() ?: break
                            if (h.isEmpty()) break
                            val idx = h.indexOf(':')
                            if (idx > 0) {
                                val k = h.substring(0, idx).trim().lowercase()
                                val v = h.substring(idx + 1).trim()
                                headers[k] = v
                                if (k == "content-length") contentLen = v.toIntOrNull() ?: 0
                            }
                        }
                        if (contentLen > 0) {
                            val buf = CharArray(contentLen)
                            var read = 0
                            while (read < contentLen) {
                                val n = reader.read(buf, read, contentLen - read)
                                if (n <= 0) break
                                read += n
                            }
                        }
                        if (reqLine.startsWith("POST /v3/remote/push/fcm/unregister ")) {
                            slowUnregisterEntered.countDown()
                            releaseSlowUnregister.await(5, TimeUnit.SECONDS)
                            val resp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"ok\":true}"
                            runCatching { sock.getOutputStream().write(resp.toByteArray(StandardCharsets.UTF_8)) }
                            return@use
                        }
                        val auth = headers["authorization"] ?: headers["cookie"].orEmpty()
                        val (status, extraHdr, body) = when {
                            reqLine.startsWith("POST /v1/auth/login ") -> {
                                Triple("200 OK", "Set-Cookie: agent_pulse_session=cookie_acct_b; Path=/; HttpOnly\r\n", """{"ok":true}""")
                            }
                            reqLine.startsWith("POST /v3/remote/mobile-nodes/heartbeat ") -> {
                                hbAuthHeaders.add(auth)
                                when {
                                    auth == "Bearer tok-acct-a" -> {
                                        saw401.set(true)
                                        acctAHb401Sent.countDown()
                                        Triple("401 Unauthorized", "", """{"ok":false,"error":"unauthorized"}""")
                                    }
                                    auth == "agent_pulse_session=cookie_acct_b" -> {
                                        acctBHbArrived.countDown()
                                        Triple("200 OK", "", """{"ok":true}""")
                                    }
                                    auth == "Bearer tok-acct-c" -> {
                                        acctCHbArrived.countDown()
                                        Triple("200 OK", "", """{"ok":true}""")
                                    }
                                    else -> Triple("200 OK", "", """{"ok":true}""")
                                }
                            }
                            reqLine.contains("/poll") -> {
                                Triple("200 OK", "", """{"command":null}""")
                            }
                            else -> Triple("404 Not Found", "", """{"ok":false}""")
                        }
                        val bytes = body.toByteArray(StandardCharsets.UTF_8)
                        val resp = "HTTP/1.1 $status\r\nContent-Type: application/json\r\n${extraHdr}Content-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
                        runCatching {
                            sock.getOutputStream().write(resp.toByteArray(StandardCharsets.UTF_8))
                            sock.getOutputStream().write(bytes)
                            sock.getOutputStream().flush()
                        }
                    }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }

        val prefs = SimpleInMemoryPrefs().apply {
            edit().putString("fcm_token", "fcm-slow-token").apply()
        }
        val testCtx = object : ContextWrapper(null) {
            override fun getApplicationContext() = this
            override fun getSharedPreferences(name: String?, mode: Int): SharedPreferences = prefs
        }
        val store = SecureConfigStore(
            secretKey = SecureConfigStore.generateJvmTestKey(),
            storageDir = File(tempRoot, "store"),
        )
        try {
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:$gwPort", token = "tok-acct-a")
            val shizukuManager = ShizukuBinderManager(context = null, controller = ShizukuController())
            val posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws"), shizukuManager = shizukuManager)
            val shizukuExecutor = ShizukuStepExecutor(testCtx, shizukuManager)
            LoopbackControlServer(
                context = testCtx,
                requestedPort = 0,
                configStore = store,
                shizukuManager = shizukuManager,
                posixShell = posixShell,
                shizukuExecutor = shizukuExecutor,
            ).use { server ->
                server.start()
                server.crossDeviceBridge.updateConfig(buildJsonObject { put("allowRemoteDeviceControl", true) })
                server.crossDeviceBridge.startMobileNodeRelay()
                try {
                    // 1. Relay hits 401 on Account A and parks in authPaused = true
                    assertTrue("Expected Account A 401 heartbeat", acctAHb401Sent.await(3, TimeUnit.SECONDS))
                    assertTrue(saw401.get())

                    fun sendJson(method: String, path: String, jsonBody: String): Int {
                        val conn = (URI("${server.baseUrl}$path").toURL().openConnection() as HttpURLConnection).apply {
                            requestMethod = method
                            doOutput = true
                            setRequestProperty("Content-Type", "application/json")
                            server.authToken?.let { setRequestProperty("X-Osmat-Token", it) }
                        }
                        conn.outputStream.use { it.write(jsonBody.toByteArray(StandardCharsets.UTF_8)) }
                        return conn.responseCode
                    }

                    // 2. POST /v1/agenthub/login to Account B must NOT block on stalled FCM unregister and must resume relay from authPaused
                    val loginStartMs = System.currentTimeMillis()
                    assertEquals(200, sendJson("POST", "/v1/agenthub/login", """{"baseUrl":"http://127.0.0.1:$gwPort","email":"b@example.com","password":"pw"}"""))
                    val loginElapsedMs = System.currentTimeMillis() - loginStartMs
                    assertTrue("Login must not block on slow FCM unregister (took ${loginElapsedMs}ms)", loginElapsedMs < 1_500L)
                    assertTrue("Expected async FCM unregister to start", slowUnregisterEntered.await(2, TimeUnit.SECONDS))
                    assertTrue("Relay must recover from authPaused and heartbeat Account B", acctBHbArrived.await(3, TimeUnit.SECONDS))

                    // 3. PUT /v1/config to Account C suspends before save and resumes with Account C
                    val genBeforePut = server.crossDeviceBridge.relayResetGeneration()
                    assertEquals(200, sendJson("PUT", "/v1/config", """{"agentHubBaseUrl":"http://127.0.0.1:$gwPort","agentHubToken":"tok-acct-c"}"""))
                    assertTrue("PUT /v1/config must advance relay generation across suspend+resume", server.crossDeviceBridge.relayResetGeneration() >= genBeforePut + 2)
                    assertTrue("Relay must heartbeat Account C after PUT /v1/config", acctCHbArrived.await(3, TimeUnit.SECONDS))
                } finally {
                    server.crossDeviceBridge.stopMobileNodeRelay()
                }
            }
        } finally {
            releaseSlowUnregister.countDown()
            OsmatPushManager.awaitPendingFcmOps(1_000L)
            runCatching { mockGateway.close() }
            gwThread.interrupt()
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun `MobileNodeRelayWorker reference-counts concurrent account switch suspensions`() {
        val tempRoot = Files.createTempDirectory("osmat-relay-refcount-").toFile()
        val hbArrived = CountDownLatch(1)
        val mockGateway = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val gwPort = mockGateway.localPort
        val gwThread = Thread {
            while (!mockGateway.isClosed) {
                val client = runCatching { mockGateway.accept() }.getOrNull() ?: break
                Thread {
                    client.use { sock ->
                        val reader = sock.getInputStream().bufferedReader(StandardCharsets.UTF_8)
                        val reqLine = reader.readLine() ?: return@use
                        while (true) {
                            val h = reader.readLine() ?: break
                            if (h.isEmpty()) break
                        }
                        if (reqLine.startsWith("POST /v3/remote/mobile-nodes/heartbeat ")) {
                            hbArrived.countDown()
                        }
                        val body = if (reqLine.contains("/poll")) """{"command":null}""" else """{"ok":true}"""
                        val bytes = body.toByteArray(StandardCharsets.UTF_8)
                        val resp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
                        runCatching {
                            sock.getOutputStream().write(resp.toByteArray(StandardCharsets.UTF_8))
                            sock.getOutputStream().write(bytes)
                            sock.getOutputStream().flush()
                        }
                    }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }

        val store = SecureConfigStore(
            secretKey = SecureConfigStore.generateJvmTestKey(),
            storageDir = File(tempRoot, "store"),
        )
        try {
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:$gwPort", token = "tok-refcount")
            val worker = MobileNodeRelayWorker(
                nodeId = "node-refcount",
                configStore = store,
                agentHubClient = AgentHubGatewayClient(store),
                json = json,
                isRemoteControlAllowed = { true },
                executeCommand = { _, _ -> buildJsonObject { put("ok", true) } },
            )
            worker.start()
            try {
                // Two concurrent account switches suspend the relay twice
                worker.suspendForAccountChange()
                worker.suspendForAccountChange()
                assertEquals(2, worker.accountSwitchSuspendCountForTest())

                // First switch resumes -> count drops to 1, relay must remain suspended
                worker.resumeAfterAccountChange()
                assertEquals(1, worker.accountSwitchSuspendCountForTest())
                assertFalse(
                    worker.handlePollBody(
                        """{"command":{"command_id":"cmd-while-suspended","action":"observe","params":{}}}""",
                        inline = true,
                    ),
                )

                // Second switch resumes -> count drops to 0, relay wakes and heartbeats
                worker.resumeAfterAccountChange()
                assertEquals(0, worker.accountSwitchSuspendCountForTest())
                assertTrue("Relay must resume and heartbeat after final resume", hbArrived.await(3, TimeUnit.SECONDS))

                // Extra resume must clamp at 0 and never go negative
                worker.resumeAfterAccountChange()
                assertEquals(0, worker.accountSwitchSuspendCountForTest())
            } finally {
                worker.stop()
            }
        } finally {
            runCatching { mockGateway.close() }
            gwThread.interrupt()
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun `stale Account A 401 racing with account reset and resume never parks Account B`() {
        val tempRoot = Files.createTempDirectory("osmat-stale-401-race-").toFile()
        val pool = Executors.newCachedThreadPool()
        val serverA = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val serverB = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            val acctAHbEntered = CountDownLatch(1)
            val releaseAcctA401 = CountDownLatch(1)
            val acctBHbArrived = CountDownLatch(1)
            serverA.executor = pool
            serverB.executor = pool
            serverA.createContext("/v3/remote/mobile-nodes/heartbeat") { ex ->
                acctAHbEntered.countDown()
                releaseAcctA401.await(5, TimeUnit.SECONDS)
                val body = """{"ok":false,"error":"unauthorized"}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(401, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            serverB.createContext("/v3/remote/mobile-nodes/heartbeat") { ex ->
                acctBHbArrived.countDown()
                val body = """{"ok":true}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            serverB.createContext("/v3/remote/mobile-nodes/node-race/poll") { ex ->
                val body = """{"command":null}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            serverA.start()
            serverB.start()
            val urlA = "http://127.0.0.1:${serverA.address.port}"
            val urlB = "http://127.0.0.1:${serverB.address.port}"

            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
            store.saveAgentHubConfig(baseUrl = urlA, token = "tok-a")
            val worker = MobileNodeRelayWorker(
                nodeId = "node-race",
                configStore = store,
                agentHubClient = AgentHubGatewayClient(store, json),
                json = json,
                isRemoteControlAllowed = { true },
                executeCommand = { _, _ -> buildJsonObject { put("ok", true) } },
            )

            // 1. Atomic generation fence directly rejects stale 401 after resetForAccountChange() / resumeAfterAccountChange()
            val gen0 = worker.currentResetGeneration()
            worker.resetForAccountChange()
            assertFalse("Stale generation must not set authPaused", worker.pauseAuthIfGenerationCurrent(gen0))
            assertFalse(worker.isAuthPausedForTest())

            val gen1 = worker.currentResetGeneration()
            worker.suspendForAccountChange()
            assertFalse("Suspended worker must reject pauseAuth", worker.pauseAuthIfGenerationCurrent(gen1))
            worker.resumeAfterAccountChange()
            assertFalse("Pre-resume generation must not park resumed account", worker.pauseAuthIfGenerationCurrent(gen1))
            assertFalse(worker.isAuthPausedForTest())

            // 2. Live worker race: Account A returns 401 concurrently with switching to Account B
            worker.start()
            try {
                assertTrue("Account A heartbeat must start", acctAHbEntered.await(3, TimeUnit.SECONDS))
                worker.suspendForAccountChange()
                store.saveAgentHubConfig(baseUrl = urlB, token = "tok-b")
                releaseAcctA401.countDown()
                worker.resumeAfterAccountChange()

                assertTrue("Account B must heartbeat without being parked by stale Account A 401", acctBHbArrived.await(3, TimeUnit.SECONDS))
                assertFalse("Account B must not be authPaused", worker.isAuthPausedForTest())
            } finally {
                worker.stop()
            }
        } finally {
            serverA.stop(0)
            serverB.stop(0)
            pool.shutdownNow()
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun `captive portal 3xx parks relay at zero idle requests until network change or wake`() {
        val tempRoot = Files.createTempDirectory("osmat-captive-3xx-").toFile()
        val pool = Executors.newCachedThreadPool()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            val redirectHeartbeat = AtomicBoolean(true)
            val redirectPoll = AtomicBoolean(false)
            val hbCount = AtomicInteger(0)
            val pollCount = AtomicInteger(0)
            val firstHbRedirect = CountDownLatch(1)
            val recoveredHb = CountDownLatch(1)
            val firstPollRedirect = CountDownLatch(1)
            val secondPollRedirect = CountDownLatch(1)
            val recoveredPoll = CountDownLatch(1)

            server.executor = pool
            server.createContext("/v3/remote/mobile-nodes/heartbeat") { ex ->
                hbCount.incrementAndGet()
                if (redirectHeartbeat.get()) {
                    ex.responseHeaders.add("Location", "http://captive.local/login")
                    ex.sendResponseHeaders(302, -1)
                    ex.close()
                    firstHbRedirect.countDown()
                } else {
                    val body = """{"ok":true}""".toByteArray(StandardCharsets.UTF_8)
                    ex.responseHeaders.add("Content-Type", "application/json")
                    ex.sendResponseHeaders(200, body.size.toLong())
                    ex.responseBody.use { it.write(body) }
                    recoveredHb.countDown()
                }
            }
            server.createContext("/v3/remote/mobile-nodes/node-3xx/poll") { ex ->
                pollCount.incrementAndGet()
                if (redirectPoll.get()) {
                    ex.responseHeaders.add("Location", "http://captive.local/login")
                    ex.sendResponseHeaders(302, -1)
                    ex.close()
                    if (firstPollRedirect.count > 0) {
                        firstPollRedirect.countDown()
                    } else {
                        secondPollRedirect.countDown()
                    }
                } else {
                    val body = """{"command":null}""".toByteArray(StandardCharsets.UTF_8)
                    ex.responseHeaders.add("Content-Type", "application/json")
                    ex.sendResponseHeaders(200, body.size.toLong())
                    ex.responseBody.use { it.write(body) }
                    recoveredPoll.countDown()
                }
            }
            server.start()

            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.address.port}", token = "tok-3xx")
            val worker = MobileNodeRelayWorker(
                nodeId = "node-3xx",
                configStore = store,
                agentHubClient = AgentHubGatewayClient(store, json),
                json = json,
                isRemoteControlAllowed = { true },
                executeCommand = { _, _ -> buildJsonObject { put("ok", true) } },
                powerPolicy = MobileNodeRelayPowerPolicy(initialErrorBackoffMs = 100L),
            )

            // Stale 3xx completing after network change must not park the new healthy network
            val resetGenBefore = worker.currentResetGeneration()
            worker.setNetworkAvailable(available = true, networkChanged = true)
            assertFalse(worker.pauseRedirectIfCurrent(resetGenBefore, expectedNetGen = 0L))
            assertFalse(worker.isRedirectPausedForTest())

            // Offline -> online transition must preserve authPaused
            val authGen = worker.currentResetGeneration()
            assertTrue(worker.pauseAuthIfGenerationCurrent(authGen))
            assertTrue(worker.isAuthPausedForTest())
            worker.setNetworkAvailable(available = false)
            worker.setNetworkAvailable(available = true, networkChanged = false)
            assertTrue("Offline-to-online recovery must preserve authPaused", worker.isAuthPausedForTest())
            worker.wake()
            assertFalse(worker.isAuthPausedForTest())

            worker.start()
            try {
                // 1. Heartbeat 302 -> parks in redirectPaused with 0 further requests
                assertTrue("Expected initial captive-portal 302 on heartbeat", firstHbRedirect.await(3, TimeUnit.SECONDS))
                val parkedDeadline = System.currentTimeMillis() + 2_000L
                while (!worker.isRedirectPausedForTest() && System.currentTimeMillis() < parkedDeadline) {
                    Thread.sleep(20L)
                }
                assertTrue("Worker must park in redirectPaused after heartbeat 302", worker.isRedirectPausedForTest())
                val hbCountWhenParked = hbCount.get()
                Thread.sleep(400L)
                assertEquals("Zero idle requests allowed while redirectPaused", hbCountWhenParked, hbCount.get())

                // 2. Offline -> online (onLost -> onAvailable with wasLost=true, and first onCapabilitiesChanged
                // already validated so previous=null does not trigger networkChanged=true) clears redirectPaused ->
                // heartbeat recovers, then poll 302 parks again
                redirectHeartbeat.set(false)
                redirectPoll.set(true)
                worker.setNetworkAvailable(available = false)
                worker.setNetworkAvailable(available = true, networkChanged = false)
                val firstValidated = NativeAgentHubStreamPolicy.evaluateNetworkCapabilityTransition(
                    previous = null,
                    validated = true,
                    captivePortal = false,
                )
                assertFalse("Initial validated capability after onLost does not trigger handover", firstValidated.shouldTriggerRecovery)
                assertTrue("Heartbeat must recover after offline-to-online transition", recoveredHb.await(3, TimeUnit.SECONDS))
                assertTrue("Expected captive-portal 302 on poll", firstPollRedirect.await(3, TimeUnit.SECONDS))
                val pollParkedDeadline = System.currentTimeMillis() + 2_000L
                while (!worker.isRedirectPausedForTest() && System.currentTimeMillis() < pollParkedDeadline) {
                    Thread.sleep(20L)
                }
                assertTrue("Worker must park in redirectPaused after poll 302", worker.isRedirectPausedForTest())
                val pollCountWhenParked = pollCount.get()
                Thread.sleep(400L)
                assertEquals("Zero idle poll requests allowed while redirectPaused", pollCountWhenParked, pollCount.get())

                // 3. Direct network handover (networkChanged=true) also clears redirectPaused and retries poll
                worker.setNetworkAvailable(available = true, networkChanged = true)
                assertTrue("Poll must resume after networkChanged=true", secondPollRedirect.await(3, TimeUnit.SECONDS))
                val secondPollParkedDeadline = System.currentTimeMillis() + 2_000L
                while (!worker.isRedirectPausedForTest() && System.currentTimeMillis() < secondPollParkedDeadline) {
                    Thread.sleep(20L)
                }
                assertTrue("Worker must park again after second poll 302", worker.isRedirectPausedForTest())

                // 4. wake() clears redirectPaused and resumes healthy polling
                redirectPoll.set(false)
                worker.wake()
                assertTrue("Poll must recover after wake()", recoveredPoll.await(3, TimeUnit.SECONDS))
                assertFalse(worker.isRedirectPausedForTest())
            } finally {
                worker.stop()
            }
        } finally {
            server.stop(0)
            pool.shutdownNow()
            tempRoot.deleteRecursively()
        }
    }

    private class SimpleInMemoryPrefs : SharedPreferences {
        private val data = LinkedHashMap<String, Any?>()
        override fun getAll(): MutableMap<String, *> = synchronized(data) { LinkedHashMap(data) }
        override fun getString(key: String?, defValue: String?): String? = synchronized(data) { (data[key] as? String) ?: defValue }
        override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? = defValues
        override fun getInt(key: String?, defValue: Int): Int = synchronized(data) { (data[key] as? Int) ?: defValue }
        override fun getLong(key: String?, defValue: Long): Long = synchronized(data) { (data[key] as? Long) ?: defValue }
        override fun getFloat(key: String?, defValue: Float): Float = synchronized(data) { (data[key] as? Float) ?: defValue }
        override fun getBoolean(key: String?, defValue: Boolean): Boolean = synchronized(data) { (data[key] as? Boolean) ?: defValue }
        override fun contains(key: String?): Boolean = synchronized(data) { data.containsKey(key) }
        override fun registerOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {}
        override fun unregisterOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {}
        override fun edit(): SharedPreferences.Editor = object : SharedPreferences.Editor {
            private val pending = LinkedHashMap<String, Any?>()
            private var clearAll = false
            override fun putString(key: String?, value: String?) = apply { if (key != null) pending[key] = value }
            override fun putStringSet(key: String?, values: MutableSet<String>?) = this
            override fun putInt(key: String?, value: Int) = apply { if (key != null) pending[key] = value }
            override fun putLong(key: String?, value: Long) = apply { if (key != null) pending[key] = value }
            override fun putFloat(key: String?, value: Float) = apply { if (key != null) pending[key] = value }
            override fun putBoolean(key: String?, value: Boolean) = apply { if (key != null) pending[key] = value }
            override fun remove(key: String?) = apply { if (key != null) pending[key] = null }
            override fun clear() = apply { clearAll = true }
            override fun commit(): Boolean { apply(); return true }
            override fun apply() {
                synchronized(data) {
                    if (clearAll) data.clear()
                    for ((k, v) in pending) {
                        if (v == null) data.remove(k) else data[k] = v
                    }
                }
            }
        }
    }
}
