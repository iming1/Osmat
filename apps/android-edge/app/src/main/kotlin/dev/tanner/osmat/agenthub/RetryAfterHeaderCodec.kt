package dev.tanner.osmat.agenthub

import dev.tanner.osmat.keepalive.LoopbackHttpCodec
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.nio.charset.StandardCharsets
import java.util.concurrent.ThreadLocalRandom
import kotlin.math.roundToLong

/**
 * Pure `Retry-After` extraction, retry delay calculation, and raw JSON error response writer
 * shared by [AgentHubGatewayClient] JSON and SSE proxy routes.
 *
 * Author: Tanner
 */
internal object RetryAfterHeaderCodec {
    private const val MIN_RETRY_AFTER_MS = 50L
    internal const val MAX_RETRY_AFTER_MS = 2_000L
    internal const val MAX_ERROR_BODY_BYTES = 65_536
    private val RETRY_BACKOFF_MS = longArrayOf(200L, 450L)

    fun readBoundedUtf8(stream: InputStream?, maxBytes: Int = MAX_ERROR_BODY_BYTES): String {
        if (stream == null || maxBytes <= 0) return ""
        val out = ByteArrayOutputStream(minOf(maxBytes, 4096))
        val buf = ByteArray(minOf(maxBytes, 4096))
        var remaining = maxBytes
        stream.use { input ->
            while (remaining > 0) {
                val n = input.read(buf, 0, minOf(buf.size, remaining))
                if (n <= 0) break
                out.write(buf, 0, n)
                remaining -= n
            }
        }
        return String(out.toByteArray(), StandardCharsets.UTF_8)
    }

    fun readRawHeader(conn: HttpURLConnection, statusCode: Int): String? {
        if (statusCode != 429 && statusCode != 503) return null
        return runCatching { conn.getHeaderField("Retry-After") }.getOrNull()
    }

    fun sanitize(raw: String?): String? =
        NativeAgentHubStreamPolicy.sanitizeRetryAfterHeader(raw)

    fun extractSanitized(conn: HttpURLConnection, statusCode: Int): String? =
        sanitize(readRawHeader(conn, statusCode))

    fun computeRetryDelayMs(
        attempt: Int,
        retryAfterHeader: String? = null,
        randomUnit: Double = ThreadLocalRandom.current().nextDouble(),
        nowEpochMs: Long = System.currentTimeMillis(),
    ): Long {
        NativeAgentHubStreamPolicy.parseRetryAfterMs(
            retryAfterHeader = retryAfterHeader,
            minMs = MIN_RETRY_AFTER_MS,
            maxMs = MAX_RETRY_AFTER_MS,
            nowEpochMs = nowEpochMs,
        )?.let { return it }
        val base = RETRY_BACKOFF_MS[attempt.coerceIn(0, RETRY_BACKOFF_MS.lastIndex)]
        val unit = randomUnit.coerceIn(0.0, 1.0)
        return (base * (0.5 + unit * 0.5)).roundToLong()
    }

    fun writeRawJson(
        output: OutputStream,
        status: Int,
        body: String,
        host: String,
        port: Int,
        retryAfter: String? = null,
    ) {
        val reason = LoopbackHttpCodec.reasonPhrase(status)
        val bytes = body.toByteArray(StandardCharsets.UTF_8)
        val safeRetryAfter = if (status == 429 || status == 503) sanitize(retryAfter) else null
        val hdr = buildString {
            append("HTTP/1.1 ").append(status).append(' ').append(reason).append("\r\n")
            append("Content-Type: application/json; charset=utf-8\r\n")
            append("Content-Length: ").append(bytes.size).append("\r\n")
            if (safeRetryAfter != null) {
                append("Retry-After: ").append(safeRetryAfter).append("\r\n")
            }
            append("Access-Control-Allow-Origin: http://").append(host).append(':').append(port).append("\r\n")
            append("Connection: close\r\n\r\n")
        }
        output.write(hdr.toByteArray(StandardCharsets.UTF_8))
        output.write(bytes)
        output.flush()
    }
}
