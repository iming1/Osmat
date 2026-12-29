package dev.tanner.osmat.agenthub

import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Structural JSON payload bounding helpers for cross-device PC tool responses.
 * Ensures oversized telemetry payloads remain valid, parseable JSON within the character cap.
 *
 * Author: Tanner
 */
internal object AndroidCrossDevicePayloadBounds {

    internal const val MAX_PAYLOAD_CHARS = 12_000

    internal fun boundTelemetryJson(
        raw: String,
        maxChars: Int = MAX_PAYLOAD_CHARS,
    ): String {
        if (raw.length <= maxChars) return raw

        fun buildEnvelope(preview: String): String = buildJsonObject {
            put("ok", true)
            put("truncated", true)
            put("original_chars", raw.length)
            put("preview", preview)
        }.toString()

        val emptyLen = buildEnvelope("").length
        if (emptyLen > maxChars) {
            return buildJsonObject {
                put("ok", true)
                put("truncated", true)
                put("original_chars", raw.length)
            }.toString()
        }

        var lo = 0
        var hi = minOf(raw.length, maxChars - emptyLen)
        while (lo < hi) {
            val mid = (lo + hi + 1) ushr 1
            if (buildEnvelope(raw.substring(0, mid)).length <= maxChars) {
                lo = mid
            } else {
                hi = mid - 1
            }
        }
        var cut = lo
        if (cut > 0 && raw[cut - 1].isHighSurrogate()) {
            cut -= 1
        }
        return buildEnvelope(raw.substring(0, cut))
    }
}
