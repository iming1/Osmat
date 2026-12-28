package dev.tanner.osmat

import dev.tanner.osmat.agenthub.NativeAgentHubKeepAliveStream
import dev.tanner.osmat.agenthub.NativeAgentHubStreamPolicy
import dev.tanner.osmat.agenthub.UpstreamHttpDirective
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.nio.charset.StandardCharsets
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter

class NativeAgentHubStreamPolicyTest {

    @Test
    fun parsesNumericAndRfc1123RetryAfterWithinBackgroundBounds() {
        val now = 1_700_000_000_000L
        assertEquals(50L, NativeAgentHubStreamPolicy.parseRetryAfterMs("0", nowEpochMs = now))
        assertEquals(1_500L, NativeAgentHubStreamPolicy.parseRetryAfterMs("1.5", nowEpochMs = now))
        assertEquals(60_000L, NativeAgentHubStreamPolicy.parseRetryAfterMs("180", nowEpochMs = now))
        assertNull(NativeAgentHubStreamPolicy.parseRetryAfterMs("-2", nowEpochMs = now))
        assertNull(NativeAgentHubStreamPolicy.parseRetryAfterMs("garbage", nowEpochMs = now))

        val futureDate = DateTimeFormatter.RFC_1123_DATE_TIME.format(
            Instant.ofEpochMilli(now + 12_000L).atZone(ZoneOffset.UTC),
        )
        assertEquals(12_000L, NativeAgentHubStreamPolicy.parseRetryAfterMs(futureDate, nowEpochMs = now))

        val cappedDate = DateTimeFormatter.RFC_1123_DATE_TIME.format(
            Instant.ofEpochMilli(now + 120_000L).atZone(ZoneOffset.UTC),
        )
        assertEquals(60_000L, NativeAgentHubStreamPolicy.parseRetryAfterMs(cappedDate, nowEpochMs = now))

        val pastDate = DateTimeFormatter.RFC_1123_DATE_TIME.format(
            Instant.ofEpochMilli(now - 5_000L).atZone(ZoneOffset.UTC),
        )
        assertEquals(50L, NativeAgentHubStreamPolicy.parseRetryAfterMs(pastDate, nowEpochMs = now))
    }

    @Test
    fun sanitizesNumericAndRfc1123RetryAfterAndRejectsHeaderInjection() {
        assertEquals("0", NativeAgentHubStreamPolicy.sanitizeRetryAfterHeader("0"))
        assertEquals("15", NativeAgentHubStreamPolicy.sanitizeRetryAfterHeader(" 15\r\n "))
        assertEquals("1.5", NativeAgentHubStreamPolicy.sanitizeRetryAfterHeader("1.5"))
        assertEquals(
            "Tue, 14 Nov 2023 22:14:00 GMT",
            NativeAgentHubStreamPolicy.sanitizeRetryAfterHeader(" Tue, 14 Nov 2023 22:14:00 GMT \r\n"),
        )
        assertNull(NativeAgentHubStreamPolicy.sanitizeRetryAfterHeader("10\r\nX-Injected: evil"))
        assertNull(NativeAgentHubStreamPolicy.sanitizeRetryAfterHeader("-5"))
        assertNull(NativeAgentHubStreamPolicy.sanitizeRetryAfterHeader("NaN"))
        assertNull(NativeAgentHubStreamPolicy.sanitizeRetryAfterHeader("invalid"))
        assertNull(NativeAgentHubStreamPolicy.sanitizeRetryAfterHeader("   "))
        assertNull(NativeAgentHubStreamPolicy.sanitizeRetryAfterHeader(null))
    }

    @Test
    fun classifiesNon2xxStatusesAndTransientGraceWindow() {
        assertEquals(UpstreamHttpDirective.PauseRedirect, NativeAgentHubStreamPolicy.classifyNon2xx(302, null))
        assertEquals(UpstreamHttpDirective.PauseRedirect, NativeAgentHubStreamPolicy.classifyNon2xx(307, null))
        assertEquals(UpstreamHttpDirective.PauseAuth, NativeAgentHubStreamPolicy.classifyNon2xx(401, null))
        assertEquals(UpstreamHttpDirective.PauseAuth, NativeAgentHubStreamPolicy.classifyNon2xx(403, null))
        assertEquals(UpstreamHttpDirective.ResetCursorAndRetry, NativeAgentHubStreamPolicy.classifyNon2xx(400, null))
        assertEquals(
            UpstreamHttpDirective.DisconnectAndBackoff(5_000L),
            NativeAgentHubStreamPolicy.classifyNon2xx(429, "5"),
        )
        assertEquals(
            UpstreamHttpDirective.DisconnectAndBackoff(60_000L),
            NativeAgentHubStreamPolicy.classifyNon2xx(503, "999"),
        )
        assertEquals(
            UpstreamHttpDirective.DisconnectAndBackoff(null),
            NativeAgentHubStreamPolicy.classifyNon2xx(500, "10"),
        )
        assertEquals(
            UpstreamHttpDirective.DisconnectAndBackoff(null),
            NativeAgentHubStreamPolicy.classifyNon2xx(502, "30"),
        )
        assertEquals(UpstreamHttpDirective.BackoffOnly, NativeAgentHubStreamPolicy.classifyNon2xx(404, null))

        assertFalse(NativeAgentHubStreamPolicy.shouldDisconnectAfterTransientFailure(1_000L, 0))
        assertTrue(NativeAgentHubStreamPolicy.shouldDisconnectAfterTransientFailure(1_000L, 1))
        assertTrue(NativeAgentHubStreamPolicy.shouldDisconnectAfterTransientFailure(4_000L, 0))
        assertEquals(2_500L, NativeAgentHubStreamPolicy.remainingTransientGraceMs(1_500L))
        assertEquals(0L, NativeAgentHubStreamPolicy.remainingTransientGraceMs(5_000L))
    }

    @Test
    fun resolvesSnapshotWatermarkFromRingTailOrAllocatedSeq() {
        assertEquals(0L, NativeAgentHubStreamPolicy.resolveSnapshotWatermarkSeq(null, 0L))
        assertEquals(0L, NativeAgentHubStreamPolicy.resolveSnapshotWatermarkSeq(null, -3L))
        assertEquals(0L, NativeAgentHubStreamPolicy.resolveSnapshotWatermarkSeq(-2L, -1L))
        assertEquals(5L, NativeAgentHubStreamPolicy.resolveSnapshotWatermarkSeq(5L, 5L))
        assertEquals(7L, NativeAgentHubStreamPolicy.resolveSnapshotWatermarkSeq(null, 7L))
        assertEquals(7L, NativeAgentHubStreamPolicy.resolveSnapshotWatermarkSeq(4L, 7L))
        assertEquals(7L, NativeAgentHubStreamPolicy.resolveSnapshotWatermarkSeq(7L, 4L))
    }

    @Test
    fun seedsWriteLoopbackSseSnapshotLastSentSeqFromInitialWatermark() {
        val emptyOut = ByteArrayOutputStream()
        val emptySeq = NativeAgentHubStreamPolicy.writeLoopbackSseSnapshot(
            clientOutput = emptyOut,
            replayEpoch = "ep-1",
            loopbackHost = "127.0.0.1",
            boundPort = 4391,
            events = emptyList(),
            afterCursor = "5",
            currentCursor = "5",
            initialLastSentSeq = 5L,
        )
        assertEquals(5L, emptySeq)
        val emptyText = emptyOut.toString(StandardCharsets.UTF_8.name())
        assertTrue(emptyText.contains("X-AgentHub-Replay-Epoch: ep-1\r\n"))
        assertFalse(emptyText.contains(": cursor "))

        val negOut = ByteArrayOutputStream()
        val negSeq = NativeAgentHubStreamPolicy.writeLoopbackSseSnapshot(
            clientOutput = negOut,
            replayEpoch = "ep-1",
            loopbackHost = "127.0.0.1",
            boundPort = 4391,
            events = emptyList(),
            afterCursor = null,
            currentCursor = "5",
            initialLastSentSeq = -4L,
        )
        assertEquals(0L, negSeq)
        assertTrue(negOut.toString(StandardCharsets.UTF_8.name()).contains(": cursor 5\n\n"))

        val replayOut = ByteArrayOutputStream()
        val evts = listOf(
            NativeAgentHubKeepAliveStream.BufferedSseEvent(
                localSeq = 3L,
                upstreamId = "3",
                eventName = "delta",
                wireBytes = "id: 3\ndata: {}\n\n".toByteArray(StandardCharsets.UTF_8),
            ),
            NativeAgentHubKeepAliveStream.BufferedSseEvent(
                localSeq = 4L,
                upstreamId = "4",
                eventName = "delta",
                wireBytes = "id: 4\ndata: {}\n\n".toByteArray(StandardCharsets.UTF_8),
            ),
        )
        val replaySeq = NativeAgentHubStreamPolicy.writeLoopbackSseSnapshot(
            clientOutput = replayOut,
            replayEpoch = "ep-1",
            loopbackHost = "127.0.0.1",
            boundPort = 4391,
            events = evts,
            afterCursor = "2",
            currentCursor = "4",
            initialLastSentSeq = 2L,
        )
        assertEquals(4L, replaySeq)
        val replayText = replayOut.toString(StandardCharsets.UTF_8.name())
        assertTrue(replayText.contains("id: 3\n"))
        assertTrue(replayText.contains("id: 4\n"))
    }
}
