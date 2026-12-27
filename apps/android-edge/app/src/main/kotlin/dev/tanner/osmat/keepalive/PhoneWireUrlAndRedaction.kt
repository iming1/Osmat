package dev.tanner.osmat.keepalive

import java.net.URLEncoder

/**
 * Endpoint URL normalization and credential/header redaction helpers for [PhoneDirectWireClient].
 * Extracted from [PhoneWireGeminiAndPayloads] to maintain cohesion and stay well below the 800-line gate.
 *
 * Author: Tanner
 */
internal object PhoneWireUrlAndRedaction {

    private val URL_QUERY_SECRET_REGEX =
        Regex("""([?&](?:auth|token|osmat_token|api_key|key|password|secret)=)[^&\s)'"]+""", RegexOption.IGNORE_CASE)
    private val URL_USERINFO_SECRET_REGEX =
        Regex("""(https?://|wss?://)[^@\s/]+@""", RegexOption.IGNORE_CASE)
    private val AUTH_SCHEME_TOKEN_REGEX =
        Regex("""\b((?:Bearer|Basic)[ \t]+)[^\s'",;)}\]]+""", RegexOption.IGNORE_CASE)
    private val SENSITIVE_HEADER_KV_REGEX = Regex(
        """(\b(?:Proxy-Authorization|Authorization|Set-Cookie|Cookie|x-api-key|x-goog-api-key|api-key|CF-Access-Client-Secret|[A-Za-z0-9_-]*(?:secret|token|key|auth|password)[A-Za-z0-9_-]*)["']?\s*[:=]\s*["']?(?:(?:Bearer|Basic)[ \t]+)?)[^\s,;'"}\]&]+""",
        RegexOption.IGNORE_CASE,
    )
    private val AUTH_SCHEME_VALUE_REGEX = Regex("""^(?:Bearer|Basic)\s+(.+)$""", RegexOption.IGNORE_CASE)

    private val SENSITIVE_HEADER_EXACT = setOf(
        "authorization",
        "proxy-authorization",
        "cookie",
        "set-cookie",
        "x-api-key",
        "x-goog-api-key",
        "api-key",
        "cf-access-client-secret",
    )
    private val SENSITIVE_HEADER_SUBSTRINGS = listOf("secret", "token", "key", "auth", "password")

    private val CLEAN_BASE_GEMINI_GENERATE_REGEX =
        Regex("(?:/v1beta)?/models/[^/]+:(?:streamGenerateContent|generateContent)$", RegexOption.IGNORE_CASE)
    private val CLEAN_BASE_V1BETA_REGEX = Regex("/v1beta(?:/models)?$", RegexOption.IGNORE_CASE)
    private val CLEAN_BASE_V1_REGEX = Regex("/v1(?:/(?:models|chat/completions|responses|messages))?$", RegexOption.IGNORE_CASE)
    private val CLEAN_BASE_ENDPOINT_SUFFIX_REGEX = Regex("/(?:chat/completions|responses|messages)$", RegexOption.IGNORE_CASE)
    private val GEMINI_NAME_PREFIX = Regex("^(?:(?:google|gemini)/)?(?:models/)?", RegexOption.IGNORE_CASE)

    private fun stripQueryFragmentAndTrailingSlashes(rawBaseUrl: String): String =
        rawBaseUrl.trim()
            .substringBefore('#')
            .substringBefore('?')
            .trimEnd('/')

    fun isBareOpenAiBase(rawBaseUrl: String): Boolean =
        stripQueryFragmentAndTrailingSlashes(rawBaseUrl)
            .replace(CLEAN_BASE_ENDPOINT_SUFFIX_REGEX, "")
            .trimEnd('/')
            .endsWith("/openai", ignoreCase = true)

    fun resolveCleanBase(rawBaseUrl: String): String =
        stripQueryFragmentAndTrailingSlashes(rawBaseUrl)
            .replace(CLEAN_BASE_GEMINI_GENERATE_REGEX, "")
            .replace(CLEAN_BASE_V1BETA_REGEX, "")
            .replace(CLEAN_BASE_V1_REGEX, "")
            .replace(CLEAN_BASE_ENDPOINT_SUFFIX_REGEX, "")
            .trimEnd('/')

    fun resolveTargetUrl(
        validatedBaseUrl: String,
        protocol: PhoneDirectWireClient.WireProtocol,
        modelId: String,
        bareOpenAiBase: Boolean = isBareOpenAiBase(validatedBaseUrl),
    ): String {
        val trimmedBase = validatedBaseUrl.trimEnd('/')
        if (protocol == PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS && bareOpenAiBase) {
            return "$trimmedBase/chat/completions"
        }
        if (protocol != PhoneDirectWireClient.WireProtocol.GEMINI) return trimmedBase + protocol.endpointPath
        // Keep gateway routes intact, including the first path segment.
        val name = modelId.trim().replaceFirst(GEMINI_NAME_PREFIX, "")
        val encodedModel = URLEncoder.encode(name, "UTF-8").replace("+", "%20")
        return "$trimmedBase/v1beta/models/$encodedModel:streamGenerateContent?alt=sse"
    }

    internal fun isSensitiveHeaderName(headerName: String): Boolean {
        val lower = headerName.trim().lowercase()
        if (lower.isEmpty()) return false
        if (lower in SENSITIVE_HEADER_EXACT) return true
        return SENSITIVE_HEADER_SUBSTRINGS.any { lower.contains(it) }
    }

    private fun redactSecretValue(text: String, rawValue: String?): String {
        val trimmed = rawValue?.trim().orEmpty()
        if (trimmed.isEmpty()) return text
        var result = text
        if (trimmed.length >= 6) {
            result = result.replace(trimmed, "***")
        }
        val schemeToken = AUTH_SCHEME_VALUE_REGEX.matchEntire(trimmed)?.groupValues?.getOrNull(1)?.trim().orEmpty()
        if (schemeToken.length >= 6) {
            result = result.replace(schemeToken, "***")
        }
        return result
    }

    internal fun redactErrorText(
        rawMessage: String,
        secretToRedact: String?,
        extraHeaders: Map<String, String> = emptyMap(),
    ): String {
        var redacted = rawMessage
            .replace(URL_QUERY_SECRET_REGEX, "$1***")
            .replace(URL_USERINFO_SECRET_REGEX, "$1***@")
            .replace(AUTH_SCHEME_TOKEN_REGEX, "$1***")
            .replace(SENSITIVE_HEADER_KV_REGEX, "$1***")
        redacted = redactSecretValue(redacted, secretToRedact)
        for ((k, v) in extraHeaders) {
            if (isSensitiveHeaderName(k)) {
                redacted = redactSecretValue(redacted, v)
            }
        }
        return redacted
    }
}
