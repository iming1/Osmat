package dev.tanner.osmat.keepalive

import dev.tanner.osmat.agenthub.FailFastSseQueue
import dev.tanner.osmat.agenthub.NativeAgentHubStreamPolicy
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.OutputStream
import java.nio.charset.StandardCharsets
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Fail-fast SSE handler for `/v1/events` backed by [GatewayStreamHub].
 *
 * Returns HTTP `410 Gone` (`replay_gap`) when a non-zero cursor predates the retained ring buffer,
 * and disconnects slow consumers on per-client queue overflow or sequence gaps without advancing
 * cursors past dropped frames.
 *
 * Author: Tanner
 */
internal object LoopbackEventsSseHandler {

    internal const val DEFAULT_QUEUE_CAPACITY = 128
    private val SSE_HEARTBEAT_BYTES = ": heartbeat\n\n".toByteArray(StandardCharsets.UTF_8)

    internal sealed interface EventsStreamSignal {
        class Frame(val frame: StreamFrame) : EventsStreamSignal
        object Close : EventsStreamSignal
    }

    internal fun handle(
        req: LoopbackHttpCodec.ParsedHttpRequest,
        headers: Map<String, String>,
        output: OutputStream,
        streamHub: GatewayStreamHub,
        running: AtomicBoolean,
        loopbackHost: String,
        boundPort: Int,
        queueCapacity: Int = DEFAULT_QUEUE_CAPACITY,
    ) {
        val afterRaw = req.query["after"]
            ?: headers.entries.firstOrNull { it.key.equals("last-event-id", ignoreCase = true) }?.value
        val afterSeq = afterRaw?.toLongOrNull() ?: 0L
        val replayOnly = req.query["replayOnly"] == "1" || req.query["once"] == "1"

        streamHub.acquireUpstream()
        try {
            val pendingFrames = if (replayOnly) {
                null
            } else {
                FailFastSseQueue<EventsStreamSignal>(
                    ArrayBlockingQueue(queueCapacity.coerceAtLeast(1)),
                    EventsStreamSignal.Close,
                )
            }
            val unsubscribe = if (pendingFrames == null) {
                null
            } else {
                streamHub.subscribe { frame ->
                    pendingFrames.offerEvent(EventsStreamSignal.Frame(frame))
                }
            }
            try {
                val replay = streamHub.replayAfter(afterSeq)
                if (replay.replayGap) {
                    LoopbackHttpCodec.writeJsonResponse(
                        output = output,
                        status = 410,
                        body = buildReplayGapErrorJson(afterSeq, replay),
                        loopbackHost = loopbackHost,
                        boundPort = boundPort,
                        keepAlive = false,
                    )
                    return
                }

                val headerText = buildString {
                    append("HTTP/1.1 200 OK\r\n")
                    append("Content-Type: text/event-stream; charset=utf-8\r\n")
                    append("Cache-Control: no-cache, no-transform\r\n")
                    append("Connection: keep-alive\r\n")
                    append("X-Osmat-Auth-Mode: cookie-free-bearer\r\n")
                    append("Access-Control-Allow-Origin: http://$loopbackHost:$boundPort\r\n\r\n")
                    append(": connected after=").append(afterSeq).append("\n\n")
                }
                output.write(headerText.toByteArray(StandardCharsets.UTF_8))

                streamReplayAndLive(
                    replay = replay,
                    pendingFrames = pendingFrames,
                    running = running,
                    output = output,
                )
            } catch (_: Exception) {
                // Client closed stream
            } finally {
                unsubscribe?.invoke()
            }
        } finally {
            streamHub.releaseUpstream()
        }
    }

    internal fun streamReplayAndLive(
        replay: GatewayStreamHub.ReplaySnapshot,
        pendingFrames: FailFastSseQueue<EventsStreamSignal>?,
        running: AtomicBoolean,
        output: OutputStream,
    ) {
        if (replay.replayGap) return
        var lastSentSeq = replay.effectiveAfterSeq
        for (missed in replay.frames) {
            if (missed.seq > lastSentSeq) {
                if (NativeAgentHubStreamPolicy.hasSequenceGap(lastSentSeq, missed.seq, requireFromZero = false)) {
                    output.flush()
                    return
                }
                output.write(missed.sseWireBytes)
                lastSentSeq = missed.seq
            }
        }
        output.flush()
        if (pendingFrames == null || pendingFrames.isOverflowed) return

        while (running.get() && !pendingFrames.isOverflowed) {
            val first = pendingFrames.poll(15, TimeUnit.SECONDS)
                ?: if (pendingFrames.isClosed) pendingFrames.poll() else null
            if (first == null) {
                if (pendingFrames.isOverflowed || pendingFrames.isClosed) return
                output.write(SSE_HEARTBEAT_BYTES)
                output.flush()
                continue
            }
            if (first is EventsStreamSignal.Close || pendingFrames.isOverflowed) return
            var wroteBatch = false
            var closed = false
            val firstFrame = (first as EventsStreamSignal.Frame).frame
            if (firstFrame.seq > lastSentSeq) {
                if (NativeAgentHubStreamPolicy.hasSequenceGap(lastSentSeq, firstFrame.seq, requireFromZero = false)) {
                    return
                }
                output.write(firstFrame.sseWireBytes)
                lastSentSeq = firstFrame.seq
                wroteBatch = true
            }
            while (true) {
                if (pendingFrames.isOverflowed) {
                    closed = true
                    break
                }
                var next = pendingFrames.poll()
                if (next == null) {
                    if (pendingFrames.isClosed) {
                        next = pendingFrames.poll()
                        if (next == null) {
                            closed = true
                            break
                        }
                    } else {
                        break
                    }
                }
                if (next is EventsStreamSignal.Close || pendingFrames.isOverflowed) {
                    closed = true
                    break
                }
                val nextFrame = (next as EventsStreamSignal.Frame).frame
                if (nextFrame.seq > lastSentSeq) {
                    if (NativeAgentHubStreamPolicy.hasSequenceGap(lastSentSeq, nextFrame.seq, requireFromZero = false)) {
                        closed = true
                        break
                    }
                    output.write(nextFrame.sseWireBytes)
                    lastSentSeq = nextFrame.seq
                    wroteBatch = true
                }
            }
            if (wroteBatch) output.flush()
            if (closed) return
        }
    }

    private fun buildReplayGapErrorJson(
        afterSeq: Long,
        replay: GatewayStreamHub.ReplaySnapshot,
    ): String = buildJsonObject {
        put("ok", false)
        put("error", "replay_gap")
        put("resyncRequired", true)
        put("afterSeq", afterSeq)
        replay.oldestRetainedSeq?.let { put("oldestRetainedSeq", it) }
        put("latestSeq", replay.latestSeq)
        put(
            "message",
            "Requested cursor $afterSeq was evicted from events replay buffer; resync state.",
        )
    }.toString()
}
