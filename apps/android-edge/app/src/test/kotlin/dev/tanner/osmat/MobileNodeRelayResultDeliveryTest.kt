package dev.tanner.osmat

import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.MobileNodeRelayWorker
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * Unit tests for bounded `/result` POST retries, abortable connection tracking,
 * generation fencing on `stop()` / account changes, and `RejectedExecutionException`
 * shutdown vs genuine queue-saturation handling in [MobileNodeRelayWorker].
 *
 * Author: Tanner
 */
class MobileNodeRelayResultDeliveryTest {

    private val json = Json { ignoreUnknownKeys = true }

    private fun startRawMockHub(
        handler: (sock: Socket, method: String, target: String, body: String) -> Unit,
    ): Pair<ServerSocket, () -> Unit> {
        val server = ServerSocket(0, 32, InetAddress.getByName("127.0.0.1"))
        val alive = AtomicBoolean(true)
        val activeSockets = ConcurrentHashMap.newKeySet<Socket>()
        val workerThreads = ConcurrentHashMap.newKeySet<Thread>()
        val acceptThread = Thread {
            runCatching {
                while (alive.get() && !server.isClosed) {
                    val sock = runCatching { server.accept() }.getOrNull() ?: break
                    activeSockets.add(sock)
                    Thread {
                        runCatching {
                            try {
                                sock.use { s ->
                                    val ins = s.getInputStream()
                                    val headerBuf = StringBuilder()
                                    var prev = -1
                                    while (true) {
                                        val b = ins.read()
                                        if (b < 0) break
                                        headerBuf.append(b.toChar())
                                        if (headerBuf.length >= 4 && headerBuf.endsWith("\r\n\r\n")) break
                                        prev = b
                                    }
                                    if (prev == -1 && headerBuf.isEmpty()) return@use
                                    val lines = headerBuf.toString().split("\r\n")
                                    val parts = lines.firstOrNull().orEmpty().split(' ')
                                    val method = parts.getOrNull(0).orEmpty()
                                    val target = parts.getOrNull(1).orEmpty()
                                    val contentLen = lines.drop(1)
                                        .firstOrNull { it.startsWith("Content-Length:", ignoreCase = true) }
                                        ?.substringAfter(':')?.trim()?.toIntOrNull() ?: 0
                                    val bodyBytes = if (contentLen > 0) {
                                        val buf = ByteArray(contentLen)
                                        var off = 0
                                        while (off < contentLen) {
                                            val n = ins.read(buf, off, contentLen - off)
                                            if (n <= 0) break
                                            off += n
                                        }
                                        buf
                                    } else {
                                        ByteArray(0)
                                    }
                                    val body = String(bodyBytes, StandardCharsets.UTF_8)
                                    handler(s, method, target, body)
                                }
                            } finally {
                                activeSockets.remove(sock)
                                workerThreads.remove(Thread.currentThread())
                            }
                        }
                    }.apply {
                        isDaemon = true
                        workerThreads.add(this)
                        start()
                    }
                }
            }
        }.apply { isDaemon = true; start() }
        return server to {
            alive.set(false)
            runCatching { server.close() }
            activeSockets.forEach { runCatching { it.close() } }
            runCatching { acceptThread.join(1_000) }
            workerThreads.toList().forEach { runCatching { it.join(1_000) } }
        }
    }

    private fun writeHttpResponse(
        sock: Socket,
        status: Int,
        body: String,
        extraHeaders: String = "",
    ) {
        val bytes = body.toByteArray(StandardCharsets.UTF_8)
        val hdr = buildString {
            append("HTTP/1.1 $status Status\r\n")
            append("Content-Type: application/json; charset=utf-8\r\n")
            if (extraHeaders.isNotEmpty()) append(extraHeaders)
            append("Content-Length: ${bytes.size}\r\n")
            append("Connection: close\r\n\r\n")
        }
        val out = sock.getOutputStream()
        out.write(hdr.toByteArray(StandardCharsets.UTF_8))
        out.write(bytes)
        out.flush()
    }

    private fun newWorker(
        port: Int,
        tempDir: java.io.File,
        executeCommand: (String, JsonObject) -> JsonObject = { _, _ -> buildJsonObject { put("ok", true) } },
        createCommandExecutor: (() -> java.util.concurrent.ExecutorService)? = null,
    ): MobileNodeRelayWorker {
        val store = SecureConfigStore(secretKey = SecureConfigStore.generateJvmTestKey(), storageDir = tempDir)
        store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:$port", token = "tok-result-test")
        val client = AgentHubGatewayClient(store)
        return if (createCommandExecutor != null) {
            MobileNodeRelayWorker(
                nodeId = "phone-result",
                configStore = store,
                agentHubClient = client,
                json = json,
                isRemoteControlAllowed = { true },
                executeCommand = executeCommand,
                createCommandExecutor = createCommandExecutor,
            )
        } else {
            MobileNodeRelayWorker(
                nodeId = "phone-result",
                configStore = store,
                agentHubClient = client,
                json = json,
                isRemoteControlAllowed = { true },
                executeCommand = executeCommand,
            )
        }
    }

    @Test
    fun `postCommandResult retries transient 502 503 429 408 and network drops up to 3 attempts and succeeds on retry`() {
        val scenarios = listOf(
            "502-then-200" to listOf(502, 502, 200),
            "503-then-200" to listOf(503, 200),
            "429-then-200" to listOf(429, 200),
            "408-then-200" to listOf(408, 200),
            "drop-then-200" to listOf(-1, -1, 200),
            "exhaust-503" to listOf(503, 503, 503, 200),
        )
        for ((name, plan) in scenarios) {
            val attempts = AtomicInteger(0)
            val timestamps = CopyOnWriteArrayList<Long>()
            val (server, stopServer) = startRawMockHub { sock, method, target, _ ->
                if (method == "POST" && target.endsWith("/result")) {
                    timestamps.add(System.currentTimeMillis())
                    val idx = attempts.getAndIncrement()
                    val code = plan.getOrElse(idx) { 200 }
                    if (code < 0) {
                        // Write a truncated response without a valid HTTP status line before closing
                        // so JDK HttpURLConnection does not transparently retry POST (sun.net.http.retryPost)
                        // on zero-byte EOF, while AgentHubGatewayClient still classifies it as a network drop (502).
                        sock.getOutputStream().write("TRUNCATED\r\n\r\n".toByteArray(StandardCharsets.UTF_8))
                        sock.getOutputStream().flush()
                        sock.close()
                    } else {
                        val body = if (code in 200..299) """{"ok":true}""" else """{"ok":false,"error":"TRANSIENT_$code"}"""
                        writeHttpResponse(sock, code, body)
                    }
                } else {
                    writeHttpResponse(sock, 200, """{"ok":true}""")
                }
            }
            val tempDir = Files.createTempDirectory("osmat-result-retry-$name-").toFile()
            try {
                val worker = newWorker(server.localPort, tempDir)
                val expectedAttempts = minOf(plan.size, 3)
                assertTrue(
                    worker.handlePollBody(
                        """{"command":{"command_id":"cmd-$name","action":"observe","params":{}}}""",
                        inline = true,
                    ),
                )
                assertEquals("Scenario $name attempt count mismatch", expectedAttempts, attempts.get())
                if (expectedAttempts >= 2) {
                    val gap1 = timestamps[1] - timestamps[0]
                    assertTrue("Scenario $name first backoff should be >= 200ms (was ${gap1}ms)", gap1 >= 200L)
                }
                if (expectedAttempts == 3) {
                    val gap2 = timestamps[2] - timestamps[1]
                    assertTrue("Scenario $name second backoff should be >= 650ms (was ${gap2}ms)", gap2 >= 650L)
                }
            } finally {
                stopServer()
                tempDir.deleteRecursively()
            }
        }
    }

    @Test
    fun `postCommandResult stops after 1 attempt on 2xx terminal 4xx and AGENTHUB_REDIRECT_BLOCKED`() {
        val nonRetryableStatuses = listOf(200, 400, 401, 403, 404, 409, 410, 302)
        for (status in nonRetryableStatuses) {
            val attempts = AtomicInteger(0)
            val (server, stopServer) = startRawMockHub { sock, method, target, _ ->
                if (method == "POST" && target.endsWith("/result")) {
                    attempts.incrementAndGet()
                    if (status == 302) {
                        writeHttpResponse(sock, 302, """{"ok":false}""", "Location: https://evil.example/login\r\n")
                    } else {
                        val body = if (status in 200..299) """{"ok":true}""" else """{"ok":false,"error":"HTTP_$status"}"""
                        writeHttpResponse(sock, status, body)
                    }
                } else {
                    writeHttpResponse(sock, 200, """{"ok":true}""")
                }
            }
            val tempDir = Files.createTempDirectory("osmat-result-noretry-$status-").toFile()
            try {
                val worker = newWorker(server.localPort, tempDir)
                assertTrue(
                    worker.handlePollBody(
                        """{"command":{"command_id":"cmd-st-$status","action":"observe","params":{}}}""",
                        inline = true,
                    ),
                )
                assertEquals("HTTP $status must not be retried", 1, attempts.get())
            } finally {
                stopServer()
                tempDir.deleteRecursively()
            }
        }

        // Also directly verify status == 0 classification vs AGENTHUB_REDIRECT_BLOCKED
        val tempDir = Files.createTempDirectory("osmat-result-classify-").toFile()
        try {
            val worker = newWorker(1, tempDir)
            assertTrue(
                worker.isRetryableResultPostResponse(
                    AgentHubGatewayClient.GatewayCallResult(ok = false, status = 0, bodyJson = """{"ok":false}"""),
                ),
            )
            assertFalse(
                worker.isRetryableResultPostResponse(
                    AgentHubGatewayClient.GatewayCallResult(
                        ok = false,
                        status = 502,
                        bodyJson = """{"ok":false,"error":"AGENTHUB_REDIRECT_BLOCKED","code":"AGENTHUB_REDIRECT_BLOCKED"}""",
                    ),
                ),
            )
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun `stop increments resetGeneration and immediately aborts in-flight result POST`() {
        val resultReachedServer = CountDownLatch(1)
        val serverHold = CountDownLatch(1)
        val resultAttempts = AtomicInteger(0)
        val (server, stopServer) = startRawMockHub { sock, method, target, _ ->
            when {
                method == "POST" && target.endsWith("/result") -> {
                    resultAttempts.incrementAndGet()
                    resultReachedServer.countDown()
                    serverHold.await(15, TimeUnit.SECONDS)
                    writeHttpResponse(sock, 200, """{"ok":true}""")
                }
                method == "GET" && target.contains("/poll") -> {
                    serverHold.await(15, TimeUnit.SECONDS)
                    writeHttpResponse(sock, 200, """{"command":null}""")
                }
                else -> writeHttpResponse(sock, 200, """{"ok":true}""")
            }
        }
        val tempDir = Files.createTempDirectory("osmat-result-stop-abort-").toFile()
        val callerPool = Executors.newSingleThreadExecutor()
        try {
            val worker = newWorker(server.localPort, tempDir)
            worker.start()
            val genBefore = worker.currentResetGeneration()

            val postFuture = callerPool.submit {
                worker.handlePollBody(
                    """{"command":{"command_id":"cmd-stop-abort","action":"observe","params":{}}}""",
                    inline = true,
                )
            }
            assertTrue("Expected /result POST to reach server", resultReachedServer.await(3, TimeUnit.SECONDS))

            val stopStart = System.currentTimeMillis()
            worker.stop()
            postFuture.get(3, TimeUnit.SECONDS)
            val elapsed = System.currentTimeMillis() - stopStart

            assertEquals("stop() must increment resetGeneration", genBefore + 1L, worker.currentResetGeneration())
            assertTrue("In-flight /result POST must abort promptly on stop() (took ${elapsed}ms)", elapsed < 2_500L)
            assertEquals("Aborted /result POST must not retry after stop()", 1, resultAttempts.get())
        } finally {
            serverHold.countDown()
            callerPool.shutdownNow()
            stopServer()
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun `resetForAccountChange increments resetGeneration and aborts in-flight result POST`() {
        val resultReachedServer = CountDownLatch(1)
        val serverHold = CountDownLatch(1)
        val resultAttempts = AtomicInteger(0)
        val (server, stopServer) = startRawMockHub { sock, method, target, _ ->
            if (method == "POST" && target.endsWith("/result")) {
                resultAttempts.incrementAndGet()
                resultReachedServer.countDown()
                serverHold.await(15, TimeUnit.SECONDS)
                writeHttpResponse(sock, 200, """{"ok":true}""")
            } else {
                writeHttpResponse(sock, 200, """{"ok":true}""")
            }
        }
        val tempDir = Files.createTempDirectory("osmat-result-reset-abort-").toFile()
        val callerPool = Executors.newSingleThreadExecutor()
        try {
            val worker = newWorker(server.localPort, tempDir)
            val genBefore = worker.currentResetGeneration()

            val postFuture = callerPool.submit {
                worker.handlePollBody(
                    """{"command":{"command_id":"cmd-reset-abort","action":"observe","params":{}}}""",
                    inline = true,
                )
            }
            assertTrue("Expected /result POST to reach server", resultReachedServer.await(3, TimeUnit.SECONDS))

            val resetStart = System.currentTimeMillis()
            worker.resetForAccountChange()
            postFuture.get(3, TimeUnit.SECONDS)
            val elapsed = System.currentTimeMillis() - resetStart

            assertEquals("resetForAccountChange() must increment resetGeneration", genBefore + 1L, worker.currentResetGeneration())
            assertTrue("In-flight /result POST must abort promptly on resetForAccountChange() (took ${elapsed}ms)", elapsed < 2_500L)
            assertEquals("Aborted /result POST must not retry after resetForAccountChange()", 1, resultAttempts.get())
        } finally {
            serverHold.countDown()
            callerPool.shutdownNow()
            stopServer()
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun `shutdown RejectedExecutionException suppresses COMMAND_QUEUE_FULL`() {
        val postedResults = CopyOnWriteArrayList<String>()
        val pollHold = CountDownLatch(1)
        val (server, stopServer) = startRawMockHub { sock, method, target, body ->
            when {
                method == "POST" && target.endsWith("/result") -> {
                    postedResults.add(body)
                    writeHttpResponse(sock, 200, """{"ok":true}""")
                }
                method == "GET" && target.contains("/poll") -> {
                    pollHold.await(10, TimeUnit.SECONDS)
                    writeHttpResponse(sock, 200, """{"command":null}""")
                }
                else -> writeHttpResponse(sock, 200, """{"ok":true}""")
            }
        }
        val tempDir = Files.createTempDirectory("osmat-result-shutdown-rej-").toFile()
        val customPool = ThreadPoolExecutor(1, 1, 30L, TimeUnit.SECONDS, ArrayBlockingQueue(1))
        try {
            val worker = newWorker(server.localPort, tempDir, createCommandExecutor = { customPool })
            worker.start()
            // Simulate pool shut down during worker shutdown race while handlePollBody calls pool.execute(task)
            customPool.shutdownNow()

            val dispatched = worker.handlePollBody(
                """{"command":{"command_id":"cmd-shutdown-rej","action":"observe","params":{}}}""",
                inline = false,
            )
            assertFalse("RejectedExecutionException on shut-down pool must return false", dispatched)
            assertTrue("Shutdown RejectedExecutionException must not post COMMAND_QUEUE_FULL", postedResults.isEmpty())
            worker.stop()
        } finally {
            pollHold.countDown()
            customPool.shutdownNow()
            stopServer()
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun `genuine command queue saturation reports COMMAND_QUEUE_FULL with short bounded timeout and no retry`() {
        val blockCommand = CountDownLatch(1)
        val firstStarted = CountDownLatch(1)
        val pollHold = CountDownLatch(1)
        val resultHold = CountDownLatch(1)
        val postedResults = CopyOnWriteArrayList<String>()
        val (server, stopServer) = startRawMockHub { sock, method, target, body ->
            when {
                method == "POST" && target.endsWith("/result") -> {
                    postedResults.add(body)
                    // Stall longer than 3s bounded timeout (but shorter than 20s default) to verify bounded timeout + maxAttempts=1
                    resultHold.await(10, TimeUnit.SECONDS)
                    writeHttpResponse(sock, 200, """{"ok":true}""")
                }
                method == "GET" && target.contains("/poll") -> {
                    pollHold.await(10, TimeUnit.SECONDS)
                    writeHttpResponse(sock, 200, """{"command":null}""")
                }
                else -> writeHttpResponse(sock, 200, """{"ok":true}""")
            }
        }
        val tempDir = Files.createTempDirectory("osmat-result-queue-full-").toFile()
        val smallPool = ThreadPoolExecutor(1, 1, 30L, TimeUnit.SECONDS, ArrayBlockingQueue(1))
        try {
            val worker = newWorker(
                port = server.localPort,
                tempDir = tempDir,
                executeCommand = { _, _ ->
                    firstStarted.countDown()
                    blockCommand.await(10, TimeUnit.SECONDS)
                    buildJsonObject { put("ok", true) }
                },
                createCommandExecutor = { smallPool },
            )
            worker.start()

            // Fill 1 active worker thread + 1 queue slot
            assertTrue(worker.handlePollBody("""{"command":{"command_id":"cmd-q-1","action":"observe","params":{}}}""", inline = false))
            assertTrue("First command should start executing", firstStarted.await(3, TimeUnit.SECONDS))
            assertTrue(worker.handlePollBody("""{"command":{"command_id":"cmd-q-2","action":"observe","params":{}}}""", inline = false))

            // 3rd command overflows the bounded queue -> must post COMMAND_QUEUE_FULL with ~3s read timeout and maxAttempts=1
            val overflowStart = System.currentTimeMillis()
            assertTrue(worker.handlePollBody("""{"command":{"command_id":"cmd-q-3","action":"observe","params":{}}}""", inline = false))
            val overflowElapsed = System.currentTimeMillis() - overflowStart

            assertEquals("Expected exactly 1 COMMAND_QUEUE_FULL attempt (no retry)", 1, postedResults.size)
            val payload = json.parseToJsonElement(postedResults[0]).jsonObject
            assertEquals("cmd-q-3", payload["command_id"]?.jsonPrimitive?.contentOrNull)
            assertEquals("COMMAND_QUEUE_FULL", payload["result"]!!.jsonObject["code"]?.jsonPrimitive?.contentOrNull)
            assertTrue(
                "COMMAND_QUEUE_FULL POST must time out around 3s instead of 20s (took ${overflowElapsed}ms)",
                overflowElapsed in 2_500L..6_000L,
            )
            worker.stop()
        } finally {
            blockCommand.countDown()
            resultHold.countDown()
            pollHold.countDown()
            smallPool.shutdownNow()
            stopServer()
            tempDir.deleteRecursively()
        }
    }
}
