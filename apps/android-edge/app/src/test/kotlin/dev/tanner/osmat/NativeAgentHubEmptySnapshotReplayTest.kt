package dev.tanner.osmat

import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.NativeAgentHubKeepAliveStream
import dev.tanner.osmat.security.SecureConfigStore
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.FilterOutputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import javax.crypto.spec.SecretKeySpec

class NativeAgentHubEmptySnapshotReplayTest {

    private fun newTestStore(prefix: String): Pair<java.io.File, SecureConfigStore> {
        val tempDir = Files.createTempDirectory(prefix).toFile()
        val secretKey = SecretKeySpec(ByteArray(32) { 0x42 }, "AES")
        return tempDir to SecureConfigStore(secretKey = secretKey, storageDir = tempDir)
    }

    private fun waitUntil(timeoutMs: Long = 3_000L, condition: () -> Boolean): Boolean {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (condition()) return true
            Thread.sleep(20)
        }
        return condition()
    }

    private fun readHttpRequestHeaders(sock: Socket) {
        val reader = sock.getInputStream().bufferedReader(StandardCharsets.UTF_8)
        while (true) {
            val line = reader.readLine() ?: break
            if (line.isEmpty()) break
        }
    }

    private fun withKeepAliveHarness(
        prefix: String,
        maxSingleFrameBytes: Int = NativeAgentHubKeepAliveStream.DEFAULT_MAX_SINGLE_FRAME_BYTES,
        handler: (Socket, CountDownLatch) -> Unit,
        block: (NativeAgentHubKeepAliveStream) -> Unit,
    ) {
        val stopServer = CountDownLatch(1)
        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val serverThread = Thread {
            while (!server.isClosed && stopServer.count > 0) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                Thread { sock.use { handler(it, stopServer) } }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }

        val (tempDir, configStore) = newTestStore(prefix)
        configStore.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-test")
        val keepAlive = NativeAgentHubKeepAliveStream(
            configStore = configStore,
            agentHubClient = AgentHubGatewayClient(configStore),
            maxSingleFrameBytes = maxSingleFrameBytes,
        )
        try {
            keepAlive.start()
            block(keepAlive)
        } finally {
            keepAlive.close()
            stopServer.countDown()
            runCatching { server.close() }
            serverThread.join(1_000)
            tempDir.deleteRecursively()
        }
    }

    /**
     * Simulates an event arriving on every active subscriber's queue right after snapshotReplay
     * (matching the window where recordAndBroadcast fans out outside ringLock).
     */
    @Suppress("UNCHECKED_CAST")
    private fun deliverToSubscribers(
        keepAlive: NativeAgentHubKeepAliveStream,
        evt: NativeAgentHubKeepAliveStream.BufferedSseEvent,
    ) {
        val subsField = NativeAgentHubKeepAliveStream::class.java.getDeclaredField("subscribers")
        subsField.isAccessible = true
        val subscribers = subsField.get(keepAlive) as Iterable<Any>
        for (sub in subscribers) {
            val onEventMethod = sub.javaClass.getDeclaredMethod("getOnEvent")
            onEventMethod.isAccessible = true
            val onEvent = onEventMethod.invoke(sub) as (NativeAgentHubKeepAliveStream.BufferedSseEvent) -> Unit
            onEvent(evt)
        }
    }

    private fun attachClientWithFirstFlushHook(
        keepAlive: NativeAgentHubKeepAliveStream,
        afterCursor: String?,
        epoch: String,
        onFirstFlush: () -> Unit,
    ): Triple<ByteArrayOutputStream, CountDownLatch, Thread> {
        val rawOut = ByteArrayOutputStream()
        val hooked = AtomicBoolean(false)
        val wrapped = object : FilterOutputStream(rawOut) {
            override fun write(b: ByteArray, off: Int, len: Int) {
                rawOut.write(b, off, len)
            }

            override fun flush() {
                rawOut.flush()
                if (hooked.compareAndSet(false, true)) {
                    onFirstFlush()
                }
            }
        }
        val exited = CountDownLatch(1)
        val thread = Thread {
            keepAlive.serveClientStream(afterCursor, wrapped, "127.0.0.1", 4391, epoch)
            exited.countDown()
        }.apply { isDaemon = true; start() }
        return Triple(rawOut, exited, thread)
    }

    private fun writeSse200(out: OutputStream, epoch: String, frame: String = "") {
        val payload = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nX-AgentHub-Replay-Epoch: $epoch\r\n\r\n$frame"
        out.write(payload.toByteArray(StandardCharsets.UTF_8))
        out.flush()
    }

    @Test
    fun suppressesDuplicateTailEventOnCaughtUpEmptySnapshotReconnect() {
        val upstreamOutputs = CopyOnWriteArrayList<OutputStream>()
        val firstFlushDone = CountDownLatch(1)

        withKeepAliveHarness(
            prefix = "osmat-empty-snap-dup-",
            handler = { sock, stop ->
                readHttpRequestHeaders(sock)
                val out = sock.getOutputStream()
                writeSse200(
                    out,
                    "ep-1",
                    "id: 1\nevent: delta\ndata: {\"seq\":1}\n\nid: 2\nevent: delta\ndata: {\"seq\":2}\n\n",
                )
                upstreamOutputs.add(out)
                stop.await(10, TimeUnit.SECONDS)
            },
        ) { keepAlive ->
            assertTrue(waitUntil { keepAlive.telemetry().bufferedCount == 2 && keepAlive.telemetry().lastEventId == "2" })

            val duplicateTail = NativeAgentHubKeepAliveStream.BufferedSseEvent(
                localSeq = 2L,
                upstreamId = "2",
                eventName = "delta",
                wireBytes = "id: 2\nevent: delta\ndata: {\"seq\":2}\n\n".toByteArray(StandardCharsets.UTF_8),
            )
            val (out, exited, thread) = attachClientWithFirstFlushHook(keepAlive, "2", "ep-1") {
                deliverToSubscribers(keepAlive, duplicateTail)
                firstFlushDone.countDown()
            }
            assertTrue("snapshot header should flush", firstFlushDone.await(3, TimeUnit.SECONDS))

            upstreamOutputs.first().write("id: 3\nevent: delta\ndata: {\"seq\":3}\n\n".toByteArray(StandardCharsets.UTF_8))
            upstreamOutputs.first().flush()

            assertTrue(waitUntil { out.toString(StandardCharsets.UTF_8.name()).contains("\"seq\":3") })
            val body = out.toString(StandardCharsets.UTF_8.name())
            assertFalse("duplicate tail event seq=2 must be suppressed: $body", body.contains("\"seq\":2"))
            assertTrue("next live event seq=3 must be delivered: $body", body.contains("\"seq\":3"))

            keepAlive.close()
            assertTrue(exited.await(3, TimeUnit.SECONDS))
            thread.join(1_000)
        }
    }

    @Test
    fun detectsFirstFrameSequenceGapAfterEmptySnapshot() {
        val firstFlushDone = CountDownLatch(1)

        withKeepAliveHarness(
            prefix = "osmat-empty-snap-gap-",
            handler = { sock, stop ->
                readHttpRequestHeaders(sock)
                writeSse200(
                    sock.getOutputStream(),
                    "ep-1",
                    "id: 1\nevent: delta\ndata: {\"seq\":1}\n\nid: 2\nevent: delta\ndata: {\"seq\":2}\n\n",
                )
                stop.await(10, TimeUnit.SECONDS)
            },
        ) { keepAlive ->
            assertTrue(waitUntil { keepAlive.telemetry().bufferedCount == 2 && keepAlive.telemetry().lastEventId == "2" })

            val gappedEvent = NativeAgentHubKeepAliveStream.BufferedSseEvent(
                localSeq = 4L,
                upstreamId = "4",
                eventName = "delta",
                wireBytes = "id: 4\nevent: delta\ndata: {\"seq\":4}\n\n".toByteArray(StandardCharsets.UTF_8),
            )
            val (out, exited, thread) = attachClientWithFirstFlushHook(keepAlive, "2", "ep-1") {
                deliverToSubscribers(keepAlive, gappedEvent)
                firstFlushDone.countDown()
            }
            assertTrue("snapshot header should flush", firstFlushDone.await(3, TimeUnit.SECONDS))
            assertTrue("client stream should close on first-frame sequence gap", exited.await(3, TimeUnit.SECONDS))

            val body = out.toString(StandardCharsets.UTF_8.name())
            assertFalse("gapped frame seq=4 must not be written: $body", body.contains("\"seq\":4"))
            thread.join(1_000)
        }
    }

    @Test
    fun deliversFirstEventNormallyOnFreshStreamWithZeroWatermark() {
        val upstreamOutputs = CopyOnWriteArrayList<OutputStream>()
        val firstFlushDone = CountDownLatch(1)

        withKeepAliveHarness(
            prefix = "osmat-empty-snap-fresh-",
            handler = { sock, stop ->
                readHttpRequestHeaders(sock)
                val out = sock.getOutputStream()
                writeSse200(out, "ep-fresh")
                upstreamOutputs.add(out)
                stop.await(10, TimeUnit.SECONDS)
            },
        ) { keepAlive ->
            assertTrue(waitUntil { keepAlive.telemetry().upstreamConnected && keepAlive.telemetry().bufferedCount == 0 })

            val (out, exited, thread) = attachClientWithFirstFlushHook(keepAlive, null, "ep-fresh") {
                firstFlushDone.countDown()
            }
            assertTrue("snapshot header should flush", firstFlushDone.await(3, TimeUnit.SECONDS))

            upstreamOutputs.first().write(
                "id: 1\nevent: delta\ndata: {\"seq\":1}\n\nid: 2\nevent: delta\ndata: {\"seq\":2}\n\n"
                    .toByteArray(StandardCharsets.UTF_8),
            )
            upstreamOutputs.first().flush()

            assertTrue(waitUntil { out.toString(StandardCharsets.UTF_8.name()).contains("\"seq\":2") })
            val body = out.toString(StandardCharsets.UTF_8.name())
            assertTrue("first event seq=1 should be delivered: $body", body.contains("\"seq\":1"))
            assertTrue("second event seq=2 should be delivered: $body", body.contains("\"seq\":2"))

            keepAlive.close()
            assertTrue(exited.await(3, TimeUnit.SECONDS))
            thread.join(1_000)
        }
    }

    @Test
    fun preservesWatermarkAfterOversizedFrameClearsRing() {
        val upstreamOutputs = CopyOnWriteArrayList<OutputStream>()
        val firstFlushDone = CountDownLatch(1)
        val oversizedPayload = "x".repeat(256)

        withKeepAliveHarness(
            prefix = "osmat-empty-snap-oversized-",
            maxSingleFrameBytes = 128,
            handler = { sock, stop ->
                readHttpRequestHeaders(sock)
                val out = sock.getOutputStream()
                writeSse200(
                    out,
                    "ep-big",
                    "id: 1\nevent: delta\ndata: {\"seq\":1}\n\nid: 2\nevent: delta\ndata: {\"pad\":\"$oversizedPayload\"}\n\n",
                )
                upstreamOutputs.add(out)
                stop.await(10, TimeUnit.SECONDS)
            },
        ) { keepAlive ->
            assertTrue(waitUntil { keepAlive.telemetry().lastEventId == "2" && keepAlive.telemetry().bufferedCount == 0 })

            val duplicateOversized = NativeAgentHubKeepAliveStream.BufferedSseEvent(
                localSeq = 2L,
                upstreamId = "2",
                eventName = "delta",
                wireBytes = "id: 2\nevent: delta\ndata: {\"seq\":2}\n\n".toByteArray(StandardCharsets.UTF_8),
            )
            val (out, exited, thread) = attachClientWithFirstFlushHook(keepAlive, "2", "ep-big") {
                deliverToSubscribers(keepAlive, duplicateOversized)
                firstFlushDone.countDown()
            }
            assertTrue("snapshot header should flush", firstFlushDone.await(3, TimeUnit.SECONDS))

            upstreamOutputs.first().write("id: 3\nevent: delta\ndata: {\"seq\":3}\n\n".toByteArray(StandardCharsets.UTF_8))
            upstreamOutputs.first().flush()

            assertTrue(waitUntil { out.toString(StandardCharsets.UTF_8.name()).contains("\"seq\":3") })
            val body = out.toString(StandardCharsets.UTF_8.name())
            assertFalse("duplicate seq=2 after oversized ring clear must be suppressed: $body", body.contains("\"seq\":2"))
            assertTrue("live event seq=3 must be delivered: $body", body.contains("\"seq\":3"))

            keepAlive.close()
            assertTrue(exited.await(3, TimeUnit.SECONDS))
            thread.join(1_000)
        }
    }
}
