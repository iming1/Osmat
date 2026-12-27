package dev.tanner.osmat.magpie

import dev.tanner.osmat.keepalive.objOrNull
import dev.tanner.osmat.keepalive.parseObjectOrNull
import dev.tanner.osmat.keepalive.strOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * Shared secret-redaction and probe-failure diagnostic helpers for Android Magpie clients.
 * Modeled on `MagpieModelProbeSupport.kt` and `packages/plugins/src/http-resilience.ts`.
 *
 * Author: Tanner
 */
internal object MagpieErrorRedactionSupport {

    private val URL_QUERY_SECRET_REGEX =
        Regex(
            """([?&](?:auth|token|access_token|osmat_token|api_key|apikey|x-goog-api-key|key|password|secret)=)[^&\s)'"]+""",
            RegexOption.IGNORE_CASE,
        )
    private val URL_USERINFO_SECRET_REGEX =
        Regex("""(https?://|wss?://)[^@\s/]+@""", RegexOption.IGNORE_CASE)
    private val BEARER_TOKEN_REGEX =
        Regex("""\b(Bearer[ \t]+)[^\s'",;)}\]]+""", RegexOption.IGNORE_CASE)
    private val CF_ACCESS_SECRET_HEADER_REGEX =
        Regex("""(CF-Access-Client-Secret["']?\s*[:=]\s*["']?)[^\s,;'"}\]]+""", RegexOption.IGNORE_CASE)

    data class ProbeFailureSummary(
        val causeCode: String?,
        val upstreamStatus: Int?,
        val detail: String?,
    )

    fun redactText(raw: String, vararg secrets: String): String =
        redactText(raw, secrets.asList())

    fun redactText(raw: String, secrets: Iterable<String>): String {
        if (raw.isEmpty()) return raw
        var redacted = raw
            .replace(URL_QUERY_SECRET_REGEX, "$1***")
            .replace(URL_USERINFO_SECRET_REGEX, "$1***@")
            .replace(BEARER_TOKEN_REGEX, "$1***")
            .replace(CF_ACCESS_SECRET_HEADER_REGEX, "$1***")
        val uniqueSecrets = secrets
            .map { it.trim() }
            .filter { it.length >= 6 }
            .distinct()
            .sortedByDescending { it.length }
        for (secret in uniqueSecrets) {
            redacted = redacted.replace(secret, "***")
        }
        return redacted
    }

    fun redactJsonElement(
        element: JsonElement,
        secrets: List<String>,
        maxDepth: Int = 12,
    ): JsonElement = walkJson(element, secrets, 0, maxDepth.coerceAtLeast(0))

    private fun walkJson(
        element: JsonElement,
        secrets: List<String>,
        depth: Int,
        maxDepth: Int,
    ): JsonElement {
        if (element is JsonPrimitive) {
            return if (element.isString) JsonPrimitive(redactText(element.content, secrets)) else element
        }
        if (depth >= maxDepth) return JsonPrimitive("[Truncated]")
        return when (element) {
            is JsonArray -> JsonArray(element.map { walkJson(it, secrets, depth + 1, maxDepth) })
            is JsonObject -> JsonObject(
                element.entries.associate { (k, v) ->
                    redactText(k, secrets) to walkJson(v, secrets, depth + 1, maxDepth)
                },
            )
            is JsonPrimitive -> element
        }
    }

    fun redactErrorBody(json: Json, rawText: String, secrets: List<String>): String {
        val trimmed = rawText.trim()
        if (trimmed.isEmpty()) return ""
        if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
            val parsed = runCatching { json.parseToJsonElement(trimmed) }.getOrNull()
            if (parsed is JsonObject || parsed is JsonArray) {
                return redactJsonElement(parsed, secrets).toString()
            }
        }
        return redactText(rawText, secrets)
    }

    fun summarizeProbeFailure(
        json: Json,
        results: List<MagpieCloudGatewayClient.GatewayCallResult>,
        secrets: List<String> = emptyList(),
    ): ProbeFailureSummary {
        var fallback: ProbeFailureSummary? = null
        for (res in results) {
            if (res.ok) continue
            val detail = extractResultDetail(json, res, secrets)
            val status = res.upstreamStatus ?: res.status.takeIf { it in 400..499 }
            if (status != null && status in 400..499) {
                val code = res.errorCode?.takeIf { it.isNotBlank() }?.let { redactText(it, secrets) }
                    ?: "HTTP_$status"
                val formatted = if (detail.isNotEmpty()) "HTTP $status: $detail" else "HTTP $status"
                return ProbeFailureSummary(causeCode = code, upstreamStatus = status, detail = formatted)
            }
            if (fallback == null) {
                val code = res.errorCode?.takeIf { it.isNotBlank() }?.let { redactText(it, secrets) }
                    ?: res.upstreamStatus?.let { "HTTP_$it" }
                    ?: "MAGPIE_GATEWAY_UNREACHABLE"
                val formatted = when {
                    res.upstreamStatus != null && detail.isNotEmpty() -> "HTTP ${res.upstreamStatus}: $detail"
                    res.upstreamStatus != null -> "HTTP ${res.upstreamStatus}"
                    detail.isNotEmpty() -> detail
                    else -> null
                }
                fallback = ProbeFailureSummary(
                    causeCode = code,
                    upstreamStatus = res.upstreamStatus,
                    detail = formatted,
                )
            }
        }
        return fallback ?: ProbeFailureSummary(null, null, null)
    }

    private fun extractResultDetail(
        json: Json,
        res: MagpieCloudGatewayClient.GatewayCallResult,
        secrets: List<String>,
    ): String {
        val parsed = json.parseObjectOrNull(res.bodyJson)
        val errEl = parsed?.get("error")
        val raw = errEl.objOrNull()?.get("message").strOrNull()?.trim()
            ?: parsed?.get("message").strOrNull()?.trim()
            ?: parsed?.get("text").strOrNull()?.trim()
            ?: errEl.strOrNull()?.trim()
            ?: ""
        return redactText(raw, secrets).take(180)
    }
}
