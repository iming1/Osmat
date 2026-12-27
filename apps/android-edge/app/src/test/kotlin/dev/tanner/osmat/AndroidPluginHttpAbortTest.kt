package dev.tanner.osmat

import dev.tanner.osmat.dovet.DovetGatewayClient
import dev.tanner.osmat.keepalive.OnDeviceAgentHelpers
import dev.tanner.osmat.magpie.MagpieCloudGatewayClient
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * JVM socket-abort regression tests for Android Magpie MCP and Dovet HTTP clients.
 * Verifies immediate socket disconnect via `onAbortableConnection`, `499` abort codes,
 * hook cleanup in `finally`, no GET retries / follow-up requests after cancel,
 * temp-file deletion on mid-stream `dovet_pull` abort, and chunked `dovet_deliver`
 * cancellation before chunk 2 and `POST /upload/finish/$uuid`.
 *
 * Author: Tanner
 */
class AndroidPluginHttpAbortTest {

    private val json = Json { ignoreUnknownKeys = true }

    private fun readHttpRequestHeaders(ins: InputStream): Pair<String, Int> {
        val headerBuf = StringBuilder()
        while (true) {
            val b = ins.read()
            if (b < 0) break
            headerBuf.append(b.toChar())
            if (headerBuf.length >= 4 && headerBuf.endsWith("\r\n\r\n")) break
        }
        val raw = headerBuf.toString()
        val target = raw.lineSequence().firstOrNull().orEmpty().split(' ').getOrNull(1).orEmpty()
        val contentLength = raw.lineSequence()
            .firstOrNull { it.startsWith("Content-Length:", ignoreCase = true) }
            ?.substringAfter(':')
            ?.trim()
            ?.toIntOrNull()
            ?: 0
        return target to contentLength
    }

    private fun drainRequestBody(ins: InputStream, contentLength: Int) {
        if (contentLength <= 0) return
        val buf = ByteArray(16 * 1024)
        var remaining = contentLength
        while (remaining > 0) {
            val n = ins.read(buf, 0, minOf(buf.size, remaining))
            if (n <= 0) break
            remaining -= n
        }
    }

    private fun writeJsonResponse(out: OutputStream, statusLine: String, body: String) {
        val bytes = body.toByteArray(StandardCharsets.UTF_8)
        val hdr = "HTTP/1.1 $statusLine\r\nContent-Type: application/json\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
        out.write(hdr.toByteArray(StandardCharsets.UTF_8))
        out.write(bytes)
        out.flush()
    }

    private fun createDeps(
        workspaceDir: File,
        store: SecureConfigStore,
        magpieClient: MagpieCloudGatewayClient? = null,
        dovetClient: DovetGatewayClient? = null,
    ): OnDeviceAgentHelpers.ToolRuntimeDeps = OnDeviceAgentHelpers.ToolRuntimeDeps(
        configStore = store,
        posixShell = EmbeddedPosixShell(workspaceDir),
        shizukuExecutor = null,
        nowPlayingController = null,
        magpieClient = magpieClient,
        dovetClient = dovetClient,
        crossDeviceBridge = null,
    )

    @Test
    fun magpieMcpListAndCallDisconnectPromptlyAndClearAbortHook() {
        val serverHits = AtomicInteger(0)
        val hitLatch1 = CountDownLatch(1)
        val hitLatch2 = CountDownLatch(1)
        val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val alive = AtomicBoolean(true)
        val serverThread = Thread {
            while (alive.get() && !server.isClosed) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                Thread {
                    sock.use { s ->
                        val (target, len) = readHttpRequestHeaders(s.getInputStream())
                        drainRequestBody(s.getInputStream(), len)
                        if (target == "/v1/magpie/mcp/demo") {
                            val idx = serverHits.incrementAndGet()
                            if (idx == 1) hitLatch1.countDown() else hitLatch2.countDown()
                            runCatching { Thread.sleep(10_000) }
                        }
                    }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }

        val wsDir = Files.createTempDirectory("osmat-magpie-abort-").toFile()
        val pool = Executors.newFixedThreadPool(2)
        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
            store.saveMagpiePluginConfig(
                enabled = true,
                reusePrimaryEndpoint = false,
                baseUrl = "http://127.0.0.1:${server.localPort}",
                apiKey = "sk-magpie-abort-test",
                enabledMcpServers = listOf("demo"),
            )
            val magpieClient = MagpieCloudGatewayClient(store, json)
            val deps = createDeps(wsDir, store, magpieClient = magpieClient)

            // 1. Dispatch magpie_mcp list_tools through OnDeviceAgentHelpers and abort mid-flight
            val cancelled1 = AtomicBoolean(false)
            val hookReg1 = CountDownLatch(1)
            val hookClr1 = CountDownLatch(1)
            val activeHook1 = AtomicReference<(() -> Unit)?>(null)
            val start1 = System.currentTimeMillis()
            val fut1 = pool.submit<Pair<Boolean, String>> {
                runBlocking {
                    OnDeviceAgentHelpers.executeOnDeviceTool(
                        deps = deps,
                        name = "magpie_mcp",
                        args = buildJsonObject {
                            put("server", "demo")
                            put("action", "list_tools")
                        },
                        sessionId = "sess-magpie-abort-1",
                        onTodoUpdated = {},
                        onShellDelta = { _, _ -> },
                        onActiveProcess = null,
                        isCancelled = { cancelled1.get() },
                        onAbortableConnection = { hook ->
                            activeHook1.set(hook)
                            if (hook != null) hookReg1.countDown() else hookClr1.countDown()
                        },
                    )
                }
            }
            assertTrue("Expected abort hook registered for list_tools", hookReg1.await(3, TimeUnit.SECONDS))
            assertTrue("Expected list_tools request to reach server", hitLatch1.await(3, TimeUnit.SECONDS))
            cancelled1.set(true)
            activeHook1.get()?.invoke()

            val (ok1, body1) = fut1.get(3, TimeUnit.SECONDS)
            val elapsed1 = System.currentTimeMillis() - start1
            assertFalse(ok1)
            assertTrue("Expected MAGPIE_REQUEST_ABORTED in list_tools body, got: $body1", body1.contains("MAGPIE_REQUEST_ABORTED"))
            assertTrue("Expected prompt list_tools abort (< 2500ms), took ${elapsed1}ms", elapsed1 < 2_500L)
            assertTrue("Expected abort hook cleared in finally", hookClr1.await(2, TimeUnit.SECONDS))
            assertNull(activeHook1.get())

            // 2. Direct callMcpTool returns HTTP 499 + MAGPIE_REQUEST_ABORTED and clears hook
            val cancelled2 = AtomicBoolean(false)
            val hookReg2 = CountDownLatch(1)
            val hookClr2 = CountDownLatch(1)
            val activeHook2 = AtomicReference<(() -> Unit)?>(null)
            val start2 = System.currentTimeMillis()
            val fut2 = pool.submit<MagpieCloudGatewayClient.GatewayCallResult> {
                magpieClient.callMcpTool(
                    server = "demo",
                    tool = "slow_tool",
                    arguments = buildJsonObject { put("q", "test") },
                    isCancelled = { cancelled2.get() },
                    onAbortableConnection = { hook ->
                        activeHook2.set(hook)
                        if (hook != null) hookReg2.countDown() else hookClr2.countDown()
                    },
                )
            }
            assertTrue("Expected abort hook registered for call_tool", hookReg2.await(3, TimeUnit.SECONDS))
            assertTrue("Expected call_tool request to reach server", hitLatch2.await(3, TimeUnit.SECONDS))
            cancelled2.set(true)
            activeHook2.get()?.invoke()

            val res2 = fut2.get(3, TimeUnit.SECONDS)
            val elapsed2 = System.currentTimeMillis() - start2
            assertFalse(res2.ok)
            assertEquals(499, res2.status)
            assertEquals("MAGPIE_REQUEST_ABORTED", res2.errorCode)
            assertTrue("Expected MAGPIE_REQUEST_ABORTED in call_tool body, got: ${res2.bodyJson}", res2.bodyJson.contains("MAGPIE_REQUEST_ABORTED"))
            assertTrue("Expected prompt call_tool abort (< 2500ms), took ${elapsed2}ms", elapsed2 < 2_500L)
            assertTrue("Expected abort hook cleared in finally", hookClr2.await(2, TimeUnit.SECONDS))
            assertNull(activeHook2.get())
        } finally {
            alive.set(false)
            runCatching { server.close() }
            serverThread.join(1_000)
            pool.shutdownNow()
            wsDir.deleteRecursively()
        }
    }

    @Test
    fun dovetInboxAndRoomsAbortWithoutRetryOrFollowUpRooms() {
        val roomsHits = AtomicInteger(0)
        val messagesHits = AtomicInteger(0)
        val roomsFirstHit = CountDownLatch(1)
        val messagesFirstHit = CountDownLatch(1)
        val returnMessagesSuccess = AtomicBoolean(false)

        val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val alive = AtomicBoolean(true)
        val serverThread = Thread {
            while (alive.get() && !server.isClosed) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                Thread {
                    sock.use { s ->
                        val (target, len) = readHttpRequestHeaders(s.getInputStream())
                        drainRequestBody(s.getInputStream(), len)
                        when {
                            target.startsWith("/rooms") -> {
                                roomsHits.incrementAndGet()
                                roomsFirstHit.countDown()
                                runCatching { Thread.sleep(10_000) }
                            }
                            target.startsWith("/messages") -> {
                                messagesHits.incrementAndGet()
                                if (returnMessagesSuccess.get()) {
                                    writeJsonResponse(
                                        s.getOutputStream(),
                                        "200 OK",
                                        """{"code":200,"result":{"items":[],"hasMore":false,"total":0}}""",
                                    )
                                } else {
                                    messagesFirstHit.countDown()
                                    runCatching { Thread.sleep(10_000) }
                                }
                            }
                        }
                    }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }

        val wsDir = Files.createTempDirectory("osmat-dovet-inbox-abort-").toFile()
        val pool = Executors.newFixedThreadPool(2)
        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
            val dovetClient = DovetGatewayClient(store, json)
            dovetClient.saveConfig(
                enabled = true,
                serverUrl = "http://127.0.0.1:${server.localPort}",
                authCode = "test-pass",
                defaultRoom = "osmat",
                enableAgentTools = true,
            )
            val deps = createDeps(wsDir, store, dovetClient = dovetClient)

            // 1. dovet_rooms aborts immediately with 499 DOVET_ABORTED and zero GET retries
            val cancelRooms = AtomicBoolean(false)
            val roomsHookReg = CountDownLatch(1)
            val roomsHookClr = CountDownLatch(1)
            val roomsHook = AtomicReference<(() -> Unit)?>(null)
            val roomsStart = System.currentTimeMillis()
            val roomsFut = pool.submit<DovetGatewayClient.CallResult> {
                dovetClient.listRooms(
                    isCancelled = { cancelRooms.get() },
                    onAbortableConnection = { hook ->
                        roomsHook.set(hook)
                        if (hook != null) roomsHookReg.countDown() else roomsHookClr.countDown()
                    },
                )
            }
            assertTrue(roomsHookReg.await(3, TimeUnit.SECONDS))
            assertTrue(roomsFirstHit.await(3, TimeUnit.SECONDS))
            cancelRooms.set(true)
            roomsHook.get()?.invoke()

            val roomsRes = roomsFut.get(3, TimeUnit.SECONDS)
            assertFalse(roomsRes.ok)
            assertEquals(499, roomsRes.status)
            assertTrue("Expected DOVET_ABORTED, got: ${roomsRes.bodyJson}", roomsRes.bodyJson.contains("DOVET_ABORTED"))
            assertTrue(System.currentTimeMillis() - roomsStart < 2_500L)
            assertTrue(roomsHookClr.await(2, TimeUnit.SECONDS))
            assertNull(roomsHook.get())
            assertEquals("Aborted GET /rooms must not retry", 1, roomsHits.get())

            // 2. dovet_inbox dispatched through OnDeviceAgentHelpers aborts GET /messages with no retry and no GET /rooms
            roomsHits.set(0)
            val cancelInbox = AtomicBoolean(false)
            val inboxHookReg = CountDownLatch(1)
            val inboxHookClr = CountDownLatch(1)
            val inboxHook = AtomicReference<(() -> Unit)?>(null)
            val inboxFut = pool.submit<Pair<Boolean, String>> {
                runBlocking {
                    OnDeviceAgentHelpers.executeOnDeviceTool(
                        deps = deps,
                        name = "dovet_inbox",
                        args = buildJsonObject { put("room", "osmat"); put("limit", 10) },
                        sessionId = "sess-dovet-inbox-abort",
                        onTodoUpdated = {},
                        onShellDelta = { _, _ -> },
                        onActiveProcess = null,
                        isCancelled = { cancelInbox.get() },
                        onAbortableConnection = { hook ->
                            inboxHook.set(hook)
                            if (hook != null) inboxHookReg.countDown() else inboxHookClr.countDown()
                        },
                    )
                }
            }
            assertTrue(inboxHookReg.await(3, TimeUnit.SECONDS))
            assertTrue(messagesFirstHit.await(3, TimeUnit.SECONDS))
            cancelInbox.set(true)
            inboxHook.get()?.invoke()

            val (inboxOk, inboxBody) = inboxFut.get(3, TimeUnit.SECONDS)
            assertFalse(inboxOk)
            assertTrue("Expected DOVET_ABORTED, got: $inboxBody", inboxBody.contains("DOVET_ABORTED"))
            assertTrue(inboxHookClr.await(2, TimeUnit.SECONDS))
            assertNull(inboxHook.get())
            assertEquals("Aborted GET /messages must not retry", 1, messagesHits.get())
            assertEquals("Aborted dovet_inbox must not issue follow-up GET /rooms", 0, roomsHits.get())

            // 3. Inter-step cancel after GET /messages succeeds prevents follow-up GET /rooms
            returnMessagesSuccess.set(true)
            val cancelBetweenSteps = AtomicBoolean(false)
            val stepRes = dovetClient.listMessages(
                room = "osmat",
                limit = 10,
                includeRooms = true,
                isCancelled = { cancelBetweenSteps.get() },
                onAbortableConnection = { hook ->
                    if (hook == null) cancelBetweenSteps.set(true)
                },
            )
            assertFalse(stepRes.ok)
            assertEquals(499, stepRes.status)
            assertTrue("Expected DOVET_ABORTED, got: ${stepRes.bodyJson}", stepRes.bodyJson.contains("DOVET_ABORTED"))
            assertEquals("Inter-step cancel must skip follow-up GET /rooms", 0, roomsHits.get())
        } finally {
            alive.set(false)
            runCatching { server.close() }
            serverThread.join(1_000)
            pool.shutdownNow()
            wsDir.deleteRecursively()
        }
    }

    @Test
    fun dovetPullAbortsMidStreamAndDeletesTempFile() {
        val streamChunkSent = CountDownLatch(1)
        val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val alive = AtomicBoolean(true)
        val serverThread = Thread {
            while (alive.get() && !server.isClosed) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                Thread {
                    sock.use { s ->
                        val (target, len) = readHttpRequestHeaders(s.getInputStream())
                        drainRequestBody(s.getInputStream(), len)
                        val out = s.getOutputStream()
                        if (target.startsWith("/messages")) {
                            writeJsonResponse(
                                out,
                                "200 OK",
                                """{"code":200,"result":{"items":[{"id":42,"type":"file","name":"report.bin","cache":"abcdef0123456789"}],"hasMore":false,"total":1}}""",
                            )
                            return@use
                        }
                        if (target.startsWith("/file/abcdef0123456789/report.bin")) {
                            val hdr = "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: 1048576\r\nConnection: close\r\n\r\n"
                            out.write(hdr.toByteArray(StandardCharsets.UTF_8))
                            out.write(ByteArray(16 * 1024) { 0x5A })
                            out.flush()
                            streamChunkSent.countDown()
                            val trickle = ByteArray(1024) { 0x5B }
                            repeat(200) {
                                if (!alive.get()) return@use
                                runCatching { Thread.sleep(50) }
                                runCatching {
                                    out.write(trickle)
                                    out.flush()
                                }.onFailure { return@use }
                            }
                        }
                    }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }

        val wsDir = Files.createTempDirectory("osmat-dovet-pull-abort-").toFile()
        val pool = Executors.newSingleThreadExecutor()
        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
            val dovetClient = DovetGatewayClient(store, json)
            dovetClient.saveConfig(
                enabled = true,
                serverUrl = "http://127.0.0.1:${server.localPort}",
                authCode = "test-pass",
                defaultRoom = "osmat",
                enableAgentTools = true,
            )

            val cancelled = AtomicBoolean(false)
            val activeHook = AtomicReference<(() -> Unit)?>(null)
            val startMs = System.currentTimeMillis()
            val pullFut = pool.submit<DovetGatewayClient.CallResult> {
                dovetClient.pullFile(
                    workspaceRoot = wsDir,
                    messageId = 42,
                    room = "osmat",
                    destPath = "downloads/report.bin",
                    isCancelled = { cancelled.get() },
                    onAbortableConnection = { hook -> activeHook.set(hook) },
                )
            }
            assertTrue("Expected partial file stream to be sent", streamChunkSent.await(3, TimeUnit.SECONDS))
            cancelled.set(true)
            activeHook.get()?.invoke()

            val res = pullFut.get(3, TimeUnit.SECONDS)
            val elapsedMs = System.currentTimeMillis() - startMs
            assertFalse(res.ok)
            assertEquals(499, res.status)
            assertTrue("Expected DOVET_ABORTED, got: ${res.bodyJson}", res.bodyJson.contains("DOVET_ABORTED"))
            assertTrue("Expected prompt pull abort (< 2500ms), took ${elapsedMs}ms", elapsedMs < 2_500L)
            assertNull("Expected abort hook cleared in finally", activeHook.get())

            val downloadsDir = File(wsDir, "downloads")
            assertFalse("Destination file must not exist after abort", File(downloadsDir, "report.bin").exists())
            val leftoverTmp = downloadsDir.listFiles().orEmpty().filter { it.name.contains(".dovet.tmp-") }
            assertTrue("Expected all .dovet.tmp-* files deleted, found: $leftoverTmp", leftoverTmp.isEmpty())
        } finally {
            alive.set(false)
            runCatching { server.close() }
            serverThread.join(1_000)
            pool.shutdownNow()
            wsDir.deleteRecursively()
        }
    }

    @Test
    fun dovetDeliverMultiChunkAbortsBeforeChunk2AndFinishAndPreservesPartialTextReceipt() {
        val chunkCount = AtomicInteger(0)
        val finishCount = AtomicInteger(0)
        val chunk1Hit = CountDownLatch(1)

        val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val alive = AtomicBoolean(true)
        val serverThread = Thread {
            while (alive.get() && !server.isClosed) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                Thread {
                    sock.use { s ->
                        val (target, len) = readHttpRequestHeaders(s.getInputStream())
                        drainRequestBody(s.getInputStream(), len)
                        val out = s.getOutputStream()
                        when {
                            target.startsWith("/text") -> {
                                writeJsonResponse(out, "200 OK", """{"code":200,"result":{"id":77,"url":"/text/77"}}""")
                            }
                            target == "/upload/chunk" -> {
                                writeJsonResponse(out, "200 OK", """{"code":200,"result":{"uuid":"up-uuid-1"}}""")
                            }
                            target == "/upload/chunk/up-uuid-1" -> {
                                val idx = chunkCount.incrementAndGet()
                                if (idx == 1) {
                                    chunk1Hit.countDown()
                                    runCatching { Thread.sleep(10_000) }
                                } else {
                                    writeJsonResponse(out, "200 OK", """{"code":200,"result":{"ok":true}}""")
                                }
                            }
                            target.startsWith("/upload/finish/up-uuid-1") -> {
                                finishCount.incrementAndGet()
                                writeJsonResponse(out, "200 OK", """{"code":200,"result":{"id":88,"name":"big.bin","cache":"up-uuid-1"}}""")
                            }
                        }
                    }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }

        val wsDir = Files.createTempDirectory("osmat-dovet-deliver-abort-").toFile()
        val pool = Executors.newSingleThreadExecutor()
        try {
            // 2.5 MiB file -> 2 chunks at 2 MiB chunk size
            val bigFile = File(wsDir, "big.bin")
            bigFile.writeBytes(ByteArray((2 * 1024 * 1024) + (512 * 1024)) { 0x33 })

            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
            val dovetClient = DovetGatewayClient(store, json)
            dovetClient.saveConfig(
                enabled = true,
                serverUrl = "http://127.0.0.1:${server.localPort}",
                authCode = "test-pass",
                defaultRoom = "osmat",
                enableAgentTools = true,
            )

            val cancelled = AtomicBoolean(false)
            val activeHook = AtomicReference<(() -> Unit)?>(null)
            val startMs = System.currentTimeMillis()
            val deliverFut = pool.submit<DovetGatewayClient.CallResult> {
                dovetClient.deliver(
                    workspaceRoot = wsDir,
                    relPath = "big.bin",
                    text = "delivering big file",
                    room = "osmat",
                    isCancelled = { cancelled.get() },
                    onAbortableConnection = { hook -> activeHook.set(hook) },
                )
            }
            assertTrue("Expected chunk 1 upload to reach server", chunk1Hit.await(3, TimeUnit.SECONDS))
            cancelled.set(true)
            activeHook.get()?.invoke()

            val res = deliverFut.get(3, TimeUnit.SECONDS)
            val elapsedMs = System.currentTimeMillis() - startMs
            assertFalse(res.ok)
            assertEquals(499, res.status)
            assertTrue("Expected DOVET_ABORTED, got: ${res.bodyJson}", res.bodyJson.contains("DOVET_ABORTED"))
            assertTrue("Expected partial textMessageId preserved, got: ${res.bodyJson}", res.bodyJson.contains("\"textMessageId\":77"))
            assertTrue("Expected prompt chunked upload abort (< 2500ms), took ${elapsedMs}ms", elapsedMs < 2_500L)
            assertNull("Expected abort hook cleared in finally", activeHook.get())
            assertEquals("Must abort before uploading chunk 2", 1, chunkCount.get())
            assertEquals("Must never call POST /upload/finish after abort", 0, finishCount.get())
        } finally {
            alive.set(false)
            runCatching { server.close() }
            serverThread.join(1_000)
            pool.shutdownNow()
            wsDir.deleteRecursively()
        }
    }

    @Test
    fun dovetDeduplicatedDeliverIsolatesCallerCancelFromSharedInFlightRequest() {
        val textHits = AtomicInteger(0)
        val firstHitLatch = CountDownLatch(1)
        val releaseResponse = CountDownLatch(1)
        val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val alive = AtomicBoolean(true)
        val serverThread = Thread {
            while (alive.get() && !server.isClosed) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                Thread {
                    sock.use { s ->
                        val (target, len) = readHttpRequestHeaders(s.getInputStream())
                        drainRequestBody(s.getInputStream(), len)
                        if (target.startsWith("/text")) {
                            textHits.incrementAndGet()
                            firstHitLatch.countDown()
                            releaseResponse.await(5, TimeUnit.SECONDS)
                            writeJsonResponse(s.getOutputStream(), "200 OK", """{"code":200,"result":{"id":91,"url":"/text/91"}}""")
                        }
                    }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }

        val wsDir = Files.createTempDirectory("osmat-dovet-dedup-cancel-").toFile()
        val pool = Executors.newFixedThreadPool(2)
        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
            val dovetClient = DovetGatewayClient(store, json)
            dovetClient.saveConfig(
                enabled = true,
                serverUrl = "http://127.0.0.1:${server.localPort}",
                authCode = "test-pass",
                defaultRoom = "osmat",
                enableAgentTools = true,
            )

            val caller1Cancelled = AtomicBoolean(false)
            val caller1HookSet = AtomicBoolean(false)
            val fut1 = pool.submit<DovetGatewayClient.CallResult> {
                dovetClient.deliver(
                    workspaceRoot = wsDir,
                    relPath = null,
                    text = "deduplicated payload",
                    room = "osmat",
                    clientMessageId = "dedup-cancel-isolation-1",
                    isCancelled = { caller1Cancelled.get() },
                    onAbortableConnection = { hook -> if (hook != null) caller1HookSet.set(true) },
                )
            }
            assertTrue("Expected shared /text request to reach server", firstHitLatch.await(3, TimeUnit.SECONDS))

            // Second caller joins the same in-flight deduplicated key while caller 1 attempts to cancel
            val fut2 = pool.submit<DovetGatewayClient.CallResult> {
                dovetClient.deliver(
                    workspaceRoot = wsDir,
                    relPath = null,
                    text = "deduplicated payload",
                    room = "osmat",
                    clientMessageId = "dedup-cancel-isolation-1",
                )
            }
            caller1Cancelled.set(true)
            releaseResponse.countDown()

            val res1 = fut1.get(3, TimeUnit.SECONDS)
            val res2 = fut2.get(3, TimeUnit.SECONDS)
            assertFalse("Shared deduplicated send must not bind caller 1 abort hook", caller1HookSet.get())
            assertTrue("Caller 2 must succeed without being aborted by caller 1: ${res2.bodyJson}", res2.ok)
            assertEquals(200, res2.status)
            assertTrue("Caller 1 receives shared committed result: ${res1.bodyJson}", res1.ok)
            assertEquals("Only one upstream /text POST should be sent for deduplicated key", 1, textHits.get())
        } finally {
            alive.set(false)
            runCatching { server.close() }
            serverThread.join(1_000)
            pool.shutdownNow()
            wsDir.deleteRecursively()
        }
    }
}
