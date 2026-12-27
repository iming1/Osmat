package dev.tanner.osmat

import com.sun.net.httpserver.HttpServer
import dev.tanner.osmat.dovet.DovetGatewayClient
import dev.tanner.osmat.dovet.DovetHttpTransport
import dev.tanner.osmat.keepalive.OnDeviceAgentHelpers
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.net.InetSocketAddress
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * Focused JVM regression tests for Android Dovet cancellation propagation, chunked 413 response-size
 * classification, and HTTP 429 RFC 9110 `Retry-After` backoff on idempotent GETs.
 *
 * Author: Tanner
 */
class DovetAbortAndStatusParityTest {

    private val json = Json { ignoreUnknownKeys = true }

    private fun configuredDovetClient(port: Int): Pair<SecureConfigStore, DovetGatewayClient> {
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
        val client = DovetGatewayClient(store, json)
        client.saveConfig(
            enabled = true,
            serverUrl = "http://127.0.0.1:$port",
            authCode = "dovet-test-secret",
            defaultRoom = "osmat",
            senderName = "Osma",
            enableAgentTools = true,
        )
        return store to client
    }

    @Test
    fun `chunked DOVET_RESPONSE_TOO_LARGE returns HTTP 413 instead of 502`() {
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            server.createContext("/chunked-oversized") { ex ->
                ex.responseHeaders.add("Content-Type", "application/json")
                // 0 triggers chunked transfer encoding without Content-Length
                ex.sendResponseHeaders(200, 0L)
                ex.responseBody.use { out ->
                    out.write(ByteArray(2048) { 'A'.code.toByte() })
                }
            }
            server.start()

            val resp = DovetHttpTransport.requestRaw(
                method = "GET",
                urlStr = "http://127.0.0.1:${server.address.port}/chunked-oversized",
                maxResponseBytes = 512,
            )
            assertFalse(resp.ok)
            assertEquals(413, resp.status)
            assertEquals("DOVET_RESPONSE_TOO_LARGE", resp.errorMessage)
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `parses bounded RFC 9110 Retry-After and retries HTTP 429 on GET with cancel-aware sleep but never on POST`() {
        val nowMs = 1_700_000_000_000L
        assertEquals(2_500L, DovetHttpTransport.parseRetryAfterMs("2.5", maxDelayMs = 10_000L, nowMs = nowMs))
        assertEquals(10_000L, DovetHttpTransport.parseRetryAfterMs("120", maxDelayMs = 10_000L, nowMs = nowMs))
        assertNull(DovetHttpTransport.parseRetryAfterMs("-5", maxDelayMs = 10_000L, nowMs = nowMs))
        assertNull(DovetHttpTransport.parseRetryAfterMs("not-a-date", maxDelayMs = 10_000L, nowMs = nowMs))

        val futureDate = DateTimeFormatter.RFC_1123_DATE_TIME
            .withZone(ZoneOffset.UTC)
            .format(Instant.ofEpochMilli(nowMs + 3_000L))
        assertEquals(3_000L, DovetHttpTransport.parseRetryAfterMs(futureDate, maxDelayMs = 10_000L, nowMs = nowMs))

        val getAttempts = AtomicInteger(0)
        val postAttempts = AtomicInteger(0)
        val cancelSleepAttempts = AtomicInteger(0)
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            server.createContext("/retry-429-get") { ex ->
                val attempt = getAttempts.incrementAndGet()
                if (attempt == 1) {
                    ex.responseHeaders.add("Retry-After", "0.1")
                    val b = """{"code":429,"message":"slow down"}""".toByteArray(StandardCharsets.UTF_8)
                    ex.sendResponseHeaders(429, b.size.toLong())
                    ex.responseBody.use { it.write(b) }
                } else {
                    val b = """{"code":200,"result":{"ok":true}}""".toByteArray(StandardCharsets.UTF_8)
                    ex.sendResponseHeaders(200, b.size.toLong())
                    ex.responseBody.use { it.write(b) }
                }
            }
            server.createContext("/retry-429-post") { ex ->
                postAttempts.incrementAndGet()
                ex.responseHeaders.add("Retry-After", "0.1")
                val b = """{"code":429,"message":"rate limited"}""".toByteArray(StandardCharsets.UTF_8)
                ex.sendResponseHeaders(429, b.size.toLong())
                ex.responseBody.use { it.write(b) }
            }
            server.createContext("/retry-429-cancel") { ex ->
                cancelSleepAttempts.incrementAndGet()
                ex.responseHeaders.add("Retry-After", "5")
                val b = """{"code":429,"message":"wait 5s"}""".toByteArray(StandardCharsets.UTF_8)
                ex.sendResponseHeaders(429, b.size.toLong())
                ex.responseBody.use { it.write(b) }
            }
            server.start()

            val base = "http://127.0.0.1:${server.address.port}"
            val startedGet = System.nanoTime()
            val getResp = DovetHttpTransport.requestText("GET", "$base/retry-429-get")
            val getElapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startedGet)
            assertTrue(getResp.ok)
            assertEquals(200, getResp.status)
            assertEquals(2, getAttempts.get())
            assertTrue("Expected Retry-After delay >= 50ms, got ${getElapsedMs}ms", getElapsedMs >= 50L)

            val postResp = DovetHttpTransport.requestText(
                "POST",
                "$base/retry-429-post",
                bodyBytes = "hello".toByteArray(StandardCharsets.UTF_8),
            )
            assertFalse(postResp.ok)
            assertEquals(429, postResp.status)
            assertEquals(1, postAttempts.get())

            val cancelled = AtomicBoolean(false)
            val canceller = Executors.newSingleThreadScheduledExecutor()
            try {
                canceller.schedule({ cancelled.set(true) }, 120L, TimeUnit.MILLISECONDS)
                val startedCancel = System.nanoTime()
                val abortedResp = DovetHttpTransport.requestText(
                    "GET",
                    "$base/retry-429-cancel",
                    isCancelled = { cancelled.get() },
                )
                val cancelElapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startedCancel)
                assertFalse(abortedResp.ok)
                assertEquals(499, abortedResp.status)
                assertEquals("DOVET_ABORTED", abortedResp.errorMessage)
                assertEquals(1, cancelSleepAttempts.get())
                assertTrue("Cancel during Retry-After sleep should return promptly, took ${cancelElapsedMs}ms", cancelElapsedMs < 1_500L)
            } finally {
                canceller.shutdownNow()
            }
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `cancelling in-flight dovet_rooms and dovet_pull via OnDeviceAgentHelpers disconnects socket and exits stream loop promptly`() {
        val roomsArrived = CountDownLatch(1)
        val releaseRooms = CountDownLatch(1)
        val firstChunkSent = CountDownLatch(1)
        val releaseStream = CountDownLatch(1)
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val serverExec = Executors.newFixedThreadPool(8)
        val wsDir = Files.createTempDirectory("osmat-dovet-abort-ws").toFile()
        try {
            server.executor = serverExec
            server.createContext("/rooms") { ex ->
                roomsArrived.countDown()
                releaseRooms.await(10, TimeUnit.SECONDS)
                ex.close()
            }
            server.createContext("/messages") { ex ->
                val body = """{"code":200,"result":{"items":[{"id":7,"type":"file","name":"big.bin","cache":"0123456789abcdef0123456789abcdef"}],"hasMore":false,"total":1}}"""
                    .toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            server.createContext("/file/") { ex ->
                ex.responseHeaders.add("Content-Type", "application/octet-stream")
                ex.sendResponseHeaders(200, 0L)
                runCatching {
                    ex.responseBody.use { out ->
                        out.write(ByteArray(4096) { 0x42 })
                        out.flush()
                        firstChunkSent.countDown()
                        releaseStream.await(10, TimeUnit.SECONDS)
                    }
                }
            }
            server.start()

            val (store, client) = configuredDovetClient(server.address.port)
            val deps = OnDeviceAgentHelpers.ToolRuntimeDeps(
                configStore = store,
                posixShell = EmbeddedPosixShell(wsDir),
                shizukuExecutor = null,
                nowPlayingController = null,
                magpieClient = null,
                dovetClient = client,
                crossDeviceBridge = null,
            )
            val exec = Executors.newSingleThreadExecutor()
            try {
                // 1. Cancel in-flight dovet_rooms
                val roomsCancelled = AtomicBoolean(false)
                val roomsAbortHook = AtomicReference<(() -> Unit)?>(null)
                val roomsStarted = System.nanoTime()
                val roomsFuture = exec.submit<Pair<Boolean, String>> {
                    runBlocking {
                        OnDeviceAgentHelpers.executeOnDeviceTool(
                            deps = deps,
                            name = "dovet_rooms",
                            args = buildJsonObject {},
                            sessionId = "s-rooms",
                            onTodoUpdated = {},
                            onShellDelta = { _, _ -> },
                            onActiveProcess = null,
                            isCancelled = { roomsCancelled.get() },
                            onAbortableConnection = { hook -> roomsAbortHook.set(hook) },
                        )
                    }
                }
                assertTrue("dovet_rooms should reach server", roomsArrived.await(3, TimeUnit.SECONDS))
                roomsCancelled.set(true)
                roomsAbortHook.get()?.invoke()

                val (roomsOk, roomsBody) = roomsFuture.get(2, TimeUnit.SECONDS)
                val roomsMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - roomsStarted)
                assertFalse(roomsOk)
                assertEquals("DOVET_ABORTED", json.parseToJsonElement(roomsBody).jsonObject["code"]?.jsonPrimitive?.content)
                assertTrue("dovet_rooms abort should return promptly, took ${roomsMs}ms", roomsMs < 1_500L)

                // 2. Cancel in-flight dovet_pull mid-stream
                val pullCancelled = AtomicBoolean(false)
                val pullAbortHook = AtomicReference<(() -> Unit)?>(null)
                val pullStarted = System.nanoTime()
                val pullFuture = exec.submit<Pair<Boolean, String>> {
                    runBlocking {
                        OnDeviceAgentHelpers.executeOnDeviceTool(
                            deps = deps,
                            name = "dovet_pull",
                            args = buildJsonObject { put("messageId", 7) },
                            sessionId = "s-pull",
                            onTodoUpdated = {},
                            onShellDelta = { _, _ -> },
                            onActiveProcess = null,
                            isCancelled = { pullCancelled.get() },
                            onAbortableConnection = { hook -> pullAbortHook.set(hook) },
                        )
                    }
                }
                assertTrue("dovet_pull stream should start", firstChunkSent.await(3, TimeUnit.SECONDS))
                pullCancelled.set(true)
                pullAbortHook.get()?.invoke()

                val (pullOk, pullBody) = pullFuture.get(2, TimeUnit.SECONDS)
                val pullMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - pullStarted)
                assertFalse(pullOk)
                assertEquals("DOVET_ABORTED", json.parseToJsonElement(pullBody).jsonObject["code"]?.jsonPrimitive?.content)
                assertTrue("dovet_pull stream abort should return promptly, took ${pullMs}ms", pullMs < 1_500L)
            } finally {
                exec.shutdownNow()
            }
        } finally {
            releaseRooms.countDown()
            releaseStream.countDown()
            server.stop(0)
            serverExec.shutdownNow()
            wsDir.deleteRecursively()
        }
    }

    @Test
    fun `cancelling dovet_deliver exits chunked upload loop before subsequent chunks and finish`() {
        val wsDir = Files.createTempDirectory("osmat-dovet-upload-abort-ws").toFile()
        val bigFile = File(wsDir, "artifact.bin")
        bigFile.writeBytes(ByteArray(3 * 1024 * 1024) { 0x33 }) // 2 chunks (2 MiB + 1 MiB)

        val cancelled = AtomicBoolean(false)
        val chunkCount = AtomicInteger(0)
        val finishCalled = AtomicBoolean(false)
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            server.createContext("/upload/chunk") { ex ->
                val path = ex.requestURI.path
                ex.requestBody.readBytes()
                if (path == "/upload/chunk") {
                    val b = """{"code":200,"result":{"uuid":"u-abort-1"}}""".toByteArray(StandardCharsets.UTF_8)
                    ex.sendResponseHeaders(200, b.size.toLong())
                    ex.responseBody.use { it.write(b) }
                } else {
                    chunkCount.incrementAndGet()
                    // Cancel right after first chunk completes
                    cancelled.set(true)
                    val b = """{"code":200,"result":{"ok":true}}""".toByteArray(StandardCharsets.UTF_8)
                    ex.sendResponseHeaders(200, b.size.toLong())
                    ex.responseBody.use { it.write(b) }
                }
            }
            server.createContext("/upload/finish") { ex ->
                finishCalled.set(true)
                val b = """{"code":200,"result":{"id":9,"name":"artifact.bin","cache":"u-abort-1"}}""".toByteArray(StandardCharsets.UTF_8)
                ex.sendResponseHeaders(200, b.size.toLong())
                ex.responseBody.use { it.write(b) }
            }
            server.start()

            val (store, client) = configuredDovetClient(server.address.port)
            val deps = OnDeviceAgentHelpers.ToolRuntimeDeps(
                configStore = store,
                posixShell = EmbeddedPosixShell(wsDir),
                shizukuExecutor = null,
                nowPlayingController = null,
                magpieClient = null,
                dovetClient = client,
                crossDeviceBridge = null,
            )
            val (ok, body) = runBlocking {
                OnDeviceAgentHelpers.executeOnDeviceTool(
                    deps = deps,
                    name = "dovet_deliver",
                    args = buildJsonObject { put("path", "artifact.bin") },
                    sessionId = "s-upload",
                    onTodoUpdated = {},
                    onShellDelta = { _, _ -> },
                    onActiveProcess = null,
                    isCancelled = { cancelled.get() },
                    onAbortableConnection = null,
                )
            }
            assertFalse(ok)
            assertEquals("DOVET_ABORTED", json.parseToJsonElement(body).jsonObject["code"]?.jsonPrimitive?.content)
            assertEquals("Should stop after first chunk without uploading second chunk", 1, chunkCount.get())
            assertFalse("Should not call /upload/finish after cancellation", finishCalled.get())
        } finally {
            server.stop(0)
            wsDir.deleteRecursively()
        }
    }
}
