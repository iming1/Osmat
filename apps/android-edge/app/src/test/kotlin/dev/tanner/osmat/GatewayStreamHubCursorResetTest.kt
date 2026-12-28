package dev.tanner.osmat

import dev.tanner.osmat.agenthub.FailFastSseQueue
import dev.tanner.osmat.keepalive.GatewayStreamHub
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.LoopbackEventsSseHandler
import dev.tanner.osmat.keepalive.LoopbackHttpCodec
import dev.tanner.osmat.keepalive.OsmatKeepAliveService
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedReader
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStreamReader
import java.io.OutputStream
import java.net.InetAddress
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * Verifies that stale SSE cursors (ahead of a restarted [GatewayStreamHub] sequence head)
 * reset to `0L` during replay and live streaming on `/v1/events`, while preserving normal
 * catch-up and negative-cursor handling.
 *
 * Author: Tanner
 */
class GatewayStreamHubCursorResetTest {

    @Test
    fun replayAfter_resetsStaleCursorOnEmptyRestartedHub() {
        val hub = GatewayStreamHub()

        val snapshot = hub.replayAfter(50L)

        assertTrue(snapshot.cursorReset)
        assertEquals(0L, snapshot.effectiveAfterSeq)
        assertTrue(snapshot.frames.isEmpty())
        assertTrue(hub.eventsAfter(50L).isEmpty())
    }

    @Test
    fun replayAfter_resetsStaleCursorAndReplaysBufferedFramesOnRestartedHub() {
        val hub = GatewayStreamHub()
        hub.publish("approval.blocked", """{"id":"a1"}""")
        hub.publish("approval.resolved", """{"id":"a2"}""")
        hub.publish("shizuku.emergency_stopped", """{"id":"a3"}""")

        val snapshot = hub.replayAfter(50L)

        assertTrue(snapshot.cursorReset)
        assertEquals(0L, snapshot.effectiveAfterSeq)
        assertEquals(listOf(1L, 2L, 3L), snapshot.frames.map { it.seq })
        assertEquals(
            listOf("approval.blocked", "approval.resolved", "shizuku.emergency_stopped"),
            snapshot.frames.map { it.type },
        )
        // Existing eventsAfter() callers keep their empty-on-ahead contract.
        assertTrue(hub.eventsAfter(50L).isEmpty())
    }

    @Test
    fun replayAfter_preservesNormalCatchUpWhenCursorWithinHead() {
        val hub = GatewayStreamHub()
        hub.publish("event.one", """{"n":1}""")
        hub.publish("event.two", """{"n":2}""")
        hub.publish("event.three", """{"n":3}""")

        val midCatchUp = hub.replayAfter(1L)
        assertFalse(midCatchUp.cursorReset)
        assertEquals(1L, midCatchUp.effectiveAfterSeq)
        assertEquals(listOf(2L, 3L), midCatchUp.frames.map { it.seq })

        val headCatchUp = hub.replayAfter(3L)
        assertFalse(headCatchUp.cursorReset)
        assertEquals(3L, headCatchUp.effectiveAfterSeq)
        assertTrue(headCatchUp.frames.isEmpty())
    }

    @Test
    fun replayAfter_clampsNegativeCursorWithoutFlaggingReset() {
        val hub = GatewayStreamHub()
        hub.publish("event.one", """{"n":1}""")
        hub.publish("event.two", """{"n":2}""")

        val snapshot = hub.replayAfter(-10L)

        assertFalse(snapshot.cursorReset)
        assertEquals(0L, snapshot.effectiveAfterSeq)
        assertEquals(listOf(1L, 2L), snapshot.frames.map { it.seq })
    }

    @Test
    fun sseStream_deliversLiveEventsAfterStaleCursorOnEmptyRestartedHub() {
        withLoopbackServer { server, port ->
            // Verify both ?after= and Last-Event-ID stale cursors recover on an empty restarted hub.
            for ((path, extraHeaders) in listOf(
                "/v1/events?after=50" to emptyMap(),
                "/v1/events" to mapOf("Last-Event-ID" to "75"),
            )) {
                val baseSeq = server.streamHub.latestSeq()
                val expectedSeq1 = baseSeq + 1L
                val expectedSeq2 = baseSeq + 2L
                val connectedLatch = CountDownLatch(1)
                val deliveredLatch = CountDownLatch(2)
                val receivedIds = CopyOnWriteArrayList<Long>()
                val receivedEvents = CopyOnWriteArrayList<String>()
                val executor = Executors.newSingleThreadExecutor()
                val socket = Socket(InetAddress.getByName("127.0.0.1"), port)
                try {
                    socket.soTimeout = 5_000
                    executor.execute {
                        runCatching {
                            writeGetRequest(socket, port, path, extraHeaders)
                            val reader = BufferedReader(InputStreamReader(socket.getInputStream(), StandardCharsets.UTF_8))
                            var frameId: Long? = null
                            while (true) {
                                val line = reader.readLine() ?: break
                                if (line.startsWith(": connected")) {
                                    connectedLatch.countDown()
                                } else if (line.startsWith("id: ")) {
                                    frameId = line.removePrefix("id: ").trim().toLongOrNull()
                                } else if (line.startsWith("event: ")) {
                                    receivedEvents.add(line.removePrefix("event: ").trim())
                                } else if (line.isEmpty()) {
                                    val id = frameId
                                    frameId = null
                                    if (id != null && id > baseSeq) {
                                        receivedIds.add(id)
                                        deliveredLatch.countDown()
                                    }
                                }
                            }
                        }
                    }

                    assertTrue("SSE client should connect for $path", connectedLatch.await(3, TimeUnit.SECONDS))
                    assertEquals(expectedSeq1, server.streamHub.publish("shizuku.emergency_stopped", """{"ok":true}"""))
                    assertEquals(expectedSeq2, server.streamHub.publish("approval.resolved", """{"decision":"approve"}"""))
                    assertTrue(
                        "Live frames must be delivered after stale cursor reset for $path; got ids=$receivedIds",
                        deliveredLatch.await(3, TimeUnit.SECONDS),
                    )
                    assertEquals(listOf(expectedSeq1, expectedSeq2), receivedIds.toList())
                    assertTrue(receivedEvents.contains("shizuku.emergency_stopped"))
                    assertTrue(receivedEvents.contains("approval.resolved"))
                } finally {
                    runCatching { socket.close() }
                    executor.shutdownNow()
                }
            }
        }
    }

    @Test
    fun sseStream_replaysBufferedFramesAndStreamsLiveWhenStaleCursorAheadOfBufferedHead() {
        withLoopbackServer { server, port ->
            server.streamHub.publish("approval.blocked", """{"seq":1}""")
            server.streamHub.publish("approval.resolved", """{"seq":2}""")
            server.streamHub.publish("approval.hardware_signed", """{"seq":3}""")

            val replayDoneLatch = CountDownLatch(3)
            val liveLatch = CountDownLatch(1)
            val receivedIds = CopyOnWriteArrayList<Long>()
            val executor = Executors.newSingleThreadExecutor()
            val socket = Socket(InetAddress.getByName("127.0.0.1"), port)
            try {
                socket.soTimeout = 5_000
                executor.execute {
                    runCatching {
                        writeGetRequest(socket, port, "/v1/events?after=50")
                        val reader = BufferedReader(InputStreamReader(socket.getInputStream(), StandardCharsets.UTF_8))
                        while (true) {
                            val line = reader.readLine() ?: break
                            if (line.startsWith("id: ")) {
                                val id = line.removePrefix("id: ").trim().toLongOrNull() ?: continue
                                receivedIds.add(id)
                                if (id <= 3L) replayDoneLatch.countDown()
                                if (id == 4L) liveLatch.countDown()
                            }
                        }
                    }
                }

                assertTrue("Buffered frames 1..3 should replay on stale cursor", replayDoneLatch.await(3, TimeUnit.SECONDS))
                assertEquals(4L, server.streamHub.publish("shizuku.emergency_stopped", """{"seq":4}"""))
                assertTrue("Live frame 4 should arrive after stale replay", liveLatch.await(3, TimeUnit.SECONDS))
                assertEquals(listOf(1L, 2L, 3L, 4L), receivedIds.toList())
            } finally {
                runCatching { socket.close() }
                executor.shutdownNow()
            }
        }
    }

    @Test
    fun sseStream_replayOnlyReplaysBufferedFramesOnStaleCursorNormalCatchUpAndNegativeCursor() {
        withLoopbackServer { server, port ->
            server.streamHub.publish("event.one", """{"n":1}""")
            server.streamHub.publish("event.two", """{"n":2}""")
            server.streamHub.publish("event.three", """{"n":3}""")

            // 1. Stale cursor with replayOnly=1 resets to 0L and replays 1..3
            val (staleCode, staleBody) = readFullHttpResponse(port, "/v1/events?after=50&replayOnly=1")
            assertEquals(200, staleCode)
            assertEquals(listOf(1L, 2L, 3L), parseSseIds(staleBody))

            // 2. Normal catch-up with after=1 replays only 2..3
            val (normalCode, normalBody) = readFullHttpResponse(port, "/v1/events?after=1&replayOnly=1")
            assertEquals(200, normalCode)
            assertEquals(listOf(2L, 3L), parseSseIds(normalBody))

            // 3. Negative cursor replays all buffered frames 1..3
            val (negCode, negBody) = readFullHttpResponse(port, "/v1/events?after=-5&replayOnly=1")
            assertEquals(200, negCode)
            assertEquals(listOf(1L, 2L, 3L), parseSseIds(negBody))
        }
    }

    @Test
    fun replayAfter_flagsEvictedReplayGapAndAllowsBoundaryAndFreshAfterRingWrap() {
        val hub = GatewayStreamHub(maxRingCapacity = 4)
        for (i in 1..6) {
            hub.publish("approval.event", """{"n":$i}""")
        }
        // Retained ring holds seq 3..6 (oldestRetainedSeq = 3, latestSeq = 6).

        // Evicted cursor after=1 -> replayGap=true with empty frames.
        val evicted = hub.replayAfter(1L)
        assertTrue(evicted.replayGap)
        assertFalse(evicted.cursorReset)
        assertEquals(1L, evicted.effectiveAfterSeq)
        assertEquals(3L, evicted.oldestRetainedSeq)
        assertEquals(6L, evicted.latestSeq)
        assertTrue(evicted.frames.isEmpty())

        // Contiguous boundary after=2 == oldestRetainedSeq - 1 -> replays 3..6 without gap.
        val boundary = hub.replayAfter(2L)
        assertFalse(boundary.replayGap)
        assertFalse(boundary.cursorReset)
        assertEquals(2L, boundary.effectiveAfterSeq)
        assertEquals(3L, boundary.oldestRetainedSeq)
        assertEquals(6L, boundary.latestSeq)
        assertEquals(listOf(3L, 4L, 5L, 6L), boundary.frames.map { it.seq })

        // Fresh client after=0 after ring wrap -> replays retained 3..6 without gap.
        val fresh = hub.replayAfter(0L)
        assertFalse(fresh.replayGap)
        assertFalse(fresh.cursorReset)
        assertEquals(0L, fresh.effectiveAfterSeq)
        assertEquals(3L, fresh.oldestRetainedSeq)
        assertEquals(6L, fresh.latestSeq)
        assertEquals(listOf(3L, 4L, 5L, 6L), fresh.frames.map { it.seq })

        // Negative cursor and stale cursor > latestSeq still reset to 0L without replayGap.
        val negative = hub.replayAfter(-3L)
        assertFalse(negative.replayGap)
        assertEquals(listOf(3L, 4L, 5L, 6L), negative.frames.map { it.seq })

        val stale = hub.replayAfter(50L)
        assertTrue(stale.cursorReset)
        assertFalse(stale.replayGap)
        assertEquals(listOf(3L, 4L, 5L, 6L), stale.frames.map { it.seq })
    }

    @Test
    fun sseStream_returns410ReplayGapOnEvictedCursorAndReplaysOnBoundaryAndFreshCursor() {
        val hub = GatewayStreamHub(maxRingCapacity = 4)
        for (i in 1..6) {
            hub.publish("approval.hardware_signed", """{"n":$i}""")
        }
        withLoopbackServer(streamHub = hub) { _, port ->
            // 1. Evicted cursor via ?after=1 returns HTTP 410 JSON with zero SSE id: lines.
            for ((path, headers) in listOf(
                "/v1/events?after=1" to emptyMap(),
                "/v1/events?after=1&replayOnly=1" to emptyMap(),
                "/v1/events" to mapOf("Last-Event-ID" to "1"),
            )) {
                val (code, body) = readFullHttpResponse(port, path, headers)
                assertEquals("Expected 410 for $path", 410, code)
                assertTrue("Must not write SSE id lines on replay gap for $path", parseSseIds(body).isEmpty())
                val jsonObj = Json.parseToJsonElement(body).jsonObject
                assertFalse(jsonObj["ok"]!!.jsonPrimitive.boolean)
                assertEquals("replay_gap", jsonObj["error"]!!.jsonPrimitive.content)
                assertTrue(jsonObj["resyncRequired"]!!.jsonPrimitive.boolean)
                assertEquals(1L, jsonObj["afterSeq"]!!.jsonPrimitive.long)
                assertEquals(3L, jsonObj["oldestRetainedSeq"]!!.jsonPrimitive.long)
                assertEquals(6L, jsonObj["latestSeq"]!!.jsonPrimitive.long)
            }

            // 2. Contiguous boundary after=2 replays 3..6 with HTTP 200.
            val (boundaryCode, boundaryBody) = readFullHttpResponse(port, "/v1/events?after=2&replayOnly=1")
            assertEquals(200, boundaryCode)
            assertEquals(listOf(3L, 4L, 5L, 6L), parseSseIds(boundaryBody))

            // 3. Fresh after=0 after ring wrap replays retained 3..6 with HTTP 200.
            val (freshCode, freshBody) = readFullHttpResponse(port, "/v1/events?after=0&replayOnly=1")
            assertEquals(200, freshCode)
            assertEquals(listOf(3L, 4L, 5L, 6L), parseSseIds(freshBody))
        }
    }

    @Test
    fun replayRetainsCursorBoundariesAfterListenerRebind() {
        val hub = GatewayStreamHub(maxRingCapacity = 4)
        withLoopbackServer(streamHub = hub) { server, initialPort ->
            assertTrue(initialPort > 0)
            for (seq in 1..5) hub.publish("tick", """{"seq":$seq}""")
            checkNotNull(server.socketLifecycle.activeServerSocket).close()
            assertEquals(0, server.boundPort)

            val port = OsmatKeepAliveService.ensureLoopbackServerStarted(server)
            assertTrue(port > 0)
            hub.publish("tick", """{"seq":6}""")

            val (gapCode, gapBody) = readFullHttpResponse(port, "/v1/events?after=1&replayOnly=1")
            assertEquals(410, gapCode)
            assertEquals("replay_gap", Json.parseToJsonElement(gapBody).jsonObject["error"]!!.jsonPrimitive.content)
            val (code, body) = readFullHttpResponse(port, "/v1/events?after=2&replayOnly=1")
            assertEquals(200, code)
            assertEquals(listOf(3L, 4L, 5L, 6L), parseSseIds(body))
        }
    }

    @Test
    fun sseStream_failsFastOnQueueOverflowWithoutEmittingPostGapFrames() {
        val hub = GatewayStreamHub(maxRingCapacity = 64)
        hub.publish("approval.hardware_signed", """{"n":1}""")

        val stalledAtFlush = CountDownLatch(1)
        val releaseFlush = CountDownLatch(1)
        val handlerDone = CountDownLatch(1)
        val blockedOut = FlushBlockingOutputStream(
            blockOnFlushNumber = 1,
            reachedBlock = stalledAtFlush,
            releaseBlock = releaseFlush,
        )
        val running = AtomicBoolean(true)
        val req = LoopbackHttpCodec.ParsedHttpRequest(
            method = "GET",
            path = "/v1/events",
            query = mapOf("after" to "0"),
            rawHeaders = emptyMap(),
            body = "",
            rawQuery = "after=0",
        )
        val worker = Thread {
            LoopbackEventsSseHandler.handle(
                req = req,
                headers = emptyMap(),
                output = blockedOut,
                streamHub = hub,
                running = running,
                loopbackHost = "127.0.0.1",
                boundPort = 4391,
                queueCapacity = 4,
            )
            handlerDone.countDown()
        }.apply { isDaemon = true; start() }

        try {
            assertTrue("Handler should stall after initial replay flush", stalledAtFlush.await(3, TimeUnit.SECONDS))
            // Publish more frames than queueCapacity (4) while writer is stalled to trigger fail-fast overflow.
            for (seq in 2..12) {
                hub.publish("run.delta", """{"n":$seq}""")
            }
            releaseFlush.countDown()
            assertTrue("Stalled SSE stream must disconnect on overflow", handlerDone.await(3, TimeUnit.SECONDS))
            val emittedIds = parseSseIds(blockedOut.asUtf8())
            assertEquals("Must only emit pre-overflow frame 1 without post-gap frames", listOf(1L), emittedIds)
            assertEquals("Upstream ref count must return to 0 after disconnect", 0, hub.activeUpstreamCount())
        } finally {
            running.set(false)
            releaseFlush.countDown()
            worker.join(2_000)
        }
    }

    @Test
    fun sseStream_stopsBeforeWritingOnLiveSequenceGap() {
        val pending = FailFastSseQueue<LoopbackEventsSseHandler.EventsStreamSignal>(
            ArrayBlockingQueue(8),
            LoopbackEventsSseHandler.EventsStreamSignal.Close,
        )
        pending.offerEvent(
            LoopbackEventsSseHandler.EventsStreamSignal.Frame(
                GatewayStreamHub.StreamFrame(seq = 2L, type = "run.delta", payloadJson = """{"n":2}"""),
            ),
        )
        // Gap: seq=3 missing, seq=4 arrives.
        pending.offerEvent(
            LoopbackEventsSseHandler.EventsStreamSignal.Frame(
                GatewayStreamHub.StreamFrame(seq = 4L, type = "approval.hardware_signed", payloadJson = """{"n":4}"""),
            ),
        )
        val replay = GatewayStreamHub.ReplaySnapshot(
            effectiveAfterSeq = 1L,
            frames = emptyList(),
            cursorReset = false,
            replayGap = false,
            oldestRetainedSeq = 1L,
            latestSeq = 1L,
        )
        val out = ByteArrayOutputStream()
        LoopbackEventsSseHandler.streamReplayAndLive(
            replay = replay,
            pendingFrames = pending,
            running = AtomicBoolean(true),
            output = out,
        )
        val written = out.toString(StandardCharsets.UTF_8.name())
        assertEquals(listOf(2L), parseSseIds(written))
        assertFalse("Post-gap frame must not be written", written.contains("approval.hardware_signed"))
    }

    @Test
    fun sseStream_disconnectsWithoutWritingWhenEmptyReplayReceivesOutOfOrderLiveFrames() {
        val pending = FailFastSseQueue<LoopbackEventsSseHandler.EventsStreamSignal>(
            ArrayBlockingQueue(8),
            LoopbackEventsSseHandler.EventsStreamSignal.Close,
        )
        // Simulate concurrent publish threads enqueuing seq=2 before seq=1 on a fresh empty hub.
        pending.offerEvent(
            LoopbackEventsSseHandler.EventsStreamSignal.Frame(
                GatewayStreamHub.StreamFrame(seq = 2L, type = "approval.hardware_signed", payloadJson = """{"n":2}"""),
            ),
        )
        pending.offerEvent(
            LoopbackEventsSseHandler.EventsStreamSignal.Frame(
                GatewayStreamHub.StreamFrame(seq = 1L, type = "run.delta", payloadJson = """{"n":1}"""),
            ),
        )
        pending.offerEvent(
            LoopbackEventsSseHandler.EventsStreamSignal.Frame(
                GatewayStreamHub.StreamFrame(seq = 3L, type = "run.delta", payloadJson = """{"n":3}"""),
            ),
        )
        val emptyReplay = GatewayStreamHub.ReplaySnapshot(
            effectiveAfterSeq = 0L,
            frames = emptyList(),
            cursorReset = false,
            replayGap = false,
            oldestRetainedSeq = null,
            latestSeq = 0L,
        )
        val out = ByteArrayOutputStream()
        LoopbackEventsSseHandler.streamReplayAndLive(
            replay = emptyReplay,
            pendingFrames = pending,
            running = AtomicBoolean(true),
            output = out,
        )
        val written = out.toString(StandardCharsets.UTF_8.name())
        assertTrue("Out-of-order live frame 2 after empty replay must disconnect without writing", parseSseIds(written).isEmpty())
        assertFalse("Frame 2 must not be written before frame 1", written.contains("approval.hardware_signed"))
    }

    private fun withLoopbackServer(
        streamHub: GatewayStreamHub = GatewayStreamHub(),
        block: (LoopbackControlServer, Int) -> Unit,
    ) {
        val tempRoot = Files.createTempDirectory("osmat-sse-cursor-reset-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        try {
            LoopbackControlServer(
                requestedPort = 0,
                streamHub = streamHub,
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
            ).use { server ->
                val port = server.start()
                block(server, port)
            }
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    private class FlushBlockingOutputStream(
        private val blockOnFlushNumber: Int,
        private val reachedBlock: CountDownLatch,
        private val releaseBlock: CountDownLatch,
    ) : OutputStream() {
        private val buffer = ByteArrayOutputStream()
        private val flushes = AtomicInteger(0)

        override fun write(b: Int) {
            synchronized(buffer) { buffer.write(b) }
        }

        override fun write(b: ByteArray, off: Int, len: Int) {
            synchronized(buffer) { buffer.write(b, off, len) }
        }

        override fun flush() {
            if (flushes.incrementAndGet() == blockOnFlushNumber) {
                reachedBlock.countDown()
                releaseBlock.await(5, TimeUnit.SECONDS)
            }
        }

        fun asUtf8(): String = synchronized(buffer) { buffer.toString(StandardCharsets.UTF_8.name()) }
    }

    private fun writeGetRequest(
        socket: Socket,
        port: Int,
        pathWithQuery: String,
        headers: Map<String, String> = emptyMap(),
    ) {
        val req = buildString {
            append("GET ").append(pathWithQuery).append(" HTTP/1.1\r\n")
            append("Host: 127.0.0.1:").append(port).append("\r\n")
            for ((k, v) in headers) {
                append(k).append(": ").append(v).append("\r\n")
            }
            append("Connection: close\r\n\r\n")
        }
        val out = socket.getOutputStream()
        out.write(req.toByteArray(StandardCharsets.UTF_8))
        out.flush()
    }

    private fun readFullHttpResponse(
        port: Int,
        pathWithQuery: String,
        headers: Map<String, String> = emptyMap(),
    ): Pair<Int, String> {
        Socket(InetAddress.getByName("127.0.0.1"), port).use { sock ->
            sock.soTimeout = 5_000
            writeGetRequest(sock, port, pathWithQuery, headers)
            val raw = sock.getInputStream().readBytes().toString(StandardCharsets.UTF_8)
            val code = raw.lineSequence().firstOrNull()?.split(' ')?.getOrNull(1)?.toIntOrNull() ?: 0
            return code to raw.substringAfter("\r\n\r\n", "")
        }
    }

    private fun parseSseIds(body: String): List<Long> =
        body.lineSequence()
            .filter { it.startsWith("id: ") }
            .mapNotNull { it.removePrefix("id: ").trim().toLongOrNull() }
            .toList()
}
