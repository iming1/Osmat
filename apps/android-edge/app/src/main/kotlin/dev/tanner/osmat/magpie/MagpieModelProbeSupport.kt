package dev.tanner.osmat.magpie

import dev.tanner.osmat.keepalive.HttpOriginGuard
import dev.tanner.osmat.keepalive.LoopbackHttpSupport
import dev.tanner.osmat.keepalive.arrOrNull
import dev.tanner.osmat.keepalive.objOrNull
import dev.tanner.osmat.keepalive.parseObjectOrNull
import dev.tanner.osmat.keepalive.strOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import java.net.URI

/**
 * Pure model-probe normalization & safe error formatting helpers for [MagpieCloudGatewayClient].
 * Author: Tanner
 */
internal object MagpieModelProbeSupport {
    private val MODELS_PREFIX_REGEX = Regex("^models/", RegexOption.IGNORE_CASE)

    data class ModelProbeSpec(
        val path: String,
        val extraHeaders: Map<String, String>,
        val omitBearerAuth: Boolean,
    )

    fun isNativeGeminiProbeEndpoint(rawBaseUrl: String): Boolean {
        val trimmed = rawBaseUrl.trim()
        if (trimmed.isEmpty()) return false
        val uri = runCatching { URI(trimmed) }.getOrNull()
        val host = uri?.host?.lowercase().orEmpty()
        val path = (uri?.path ?: trimmed.substringBefore('?').substringBefore('#')).trimEnd('/').lowercase()
        if (path.endsWith("/openai") || path.contains("/openai/")) return false
        return host == "generativelanguage.googleapis.com" ||
            path.endsWith("/v1beta") ||
            path.endsWith("/v1beta/models")
    }

    fun isBareOpenAiProbeEndpoint(rawBaseUrl: String): Boolean {
        val trimmed = rawBaseUrl.trim()
        if (trimmed.isEmpty()) return false
        val uri = runCatching { URI(trimmed) }.getOrNull()
        val path = (uri?.path ?: trimmed.substringBefore('?').substringBefore('#')).trimEnd('/').lowercase()
        return path.endsWith("/openai")
    }

    fun resolveModelProbeSpec(
        rawBaseUrl: String,
        apiKey: String,
        includeMagpieHeaders: Boolean = false,
    ): ModelProbeSpec {
        val trimmedKey = apiKey.trim()
        if (isNativeGeminiProbeEndpoint(rawBaseUrl)) {
            val headers = LinkedHashMap<String, String>().apply {
                if (trimmedKey.isNotEmpty()) put("x-goog-api-key", trimmedKey)
            }
            return ModelProbeSpec(
                path = "/v1beta/models",
                extraHeaders = headers,
                omitBearerAuth = true,
            )
        }
        val path = if (isBareOpenAiProbeEndpoint(rawBaseUrl)) "/models" else "/v1/models"
        val headers = LinkedHashMap<String, String>().apply {
            if (includeMagpieHeaders) {
                put("X-Magpie-Prices", "1")
                put("X-Magpie-Drawers", "1")
            }
            if (trimmedKey.isNotEmpty()) {
                put("x-api-key", trimmedKey)
                put("anthropic-version", "2023-06-01")
            }
        }
        return ModelProbeSpec(
            path = path,
            extraHeaders = headers,
            omitBearerAuth = false,
        )
    }

    fun isMaskedApiKeyPlaceholder(rawKey: String, savedMasked: String = ""): Boolean =
        LoopbackHttpSupport.isMaskedSecretPlaceholder(rawKey, savedMasked)

    fun resolveProbeConnection(
        eff: MagpieCloudGatewayClient.ResolvedConnection,
        baseUrlOverride: String? = null,
        apiKeyOverride: String? = null,
        cfClientIdOverride: String? = null,
        cfClientSecretOverride: String? = null,
        clearApiKey: Boolean = false,
        clearCfSecret: Boolean = false,
        reusePrimaryEndpointOverride: Boolean? = null,
    ): MagpieCloudGatewayClient.ResolvedConnection {
        val rawOverride = baseUrlOverride?.trim()
        val targetBase = when (reusePrimaryEndpointOverride) {
            true -> eff.baseUrl
            false -> rawOverride ?: eff.baseUrl
            null -> rawOverride?.takeIf { it.isNotEmpty() } ?: eff.baseUrl
        }
        val sameOrigin = targetBase.isNotEmpty() && eff.baseUrl.isNotEmpty() &&
            HttpOriginGuard.isSameOrigin(targetBase, eff.baseUrl)
        val explicitKey = apiKeyOverride?.trim()?.takeIf {
            it.isNotEmpty() && !LoopbackHttpSupport.isMaskedSecretPlaceholder(it)
        }
        val resolvedCfClientId = when {
            clearCfSecret -> ""
            cfClientIdOverride != null -> cfClientIdOverride.trim()
            sameOrigin -> eff.cfClientId
            else -> ""
        }
        val rawCfSecretOverride = cfClientSecretOverride?.trim()
        val resolvedCfSecret = when {
            clearCfSecret || resolvedCfClientId.isBlank() -> ""
            rawCfSecretOverride == null -> if (sameOrigin) eff.cfClientSecret else ""
            rawCfSecretOverride.isEmpty() -> ""
            LoopbackHttpSupport.isMaskedSecretPlaceholder(rawCfSecretOverride) ->
                if (sameOrigin) eff.cfClientSecret else ""
            else -> rawCfSecretOverride
        }
        return MagpieCloudGatewayClient.ResolvedConnection(
            baseUrl = targetBase,
            apiKey = when {
                clearApiKey -> ""
                explicitKey != null -> explicitKey
                sameOrigin -> eff.apiKey
                else -> ""
            },
            cfClientId = resolvedCfClientId,
            cfClientSecret = resolvedCfSecret,
            pinnedAccount = if (sameOrigin) eff.pinnedAccount else "",
        )
    }

    fun extractChatModelsArray(json: Json, rawJson: String): JsonArray? {
        val el = runCatching { json.parseToJsonElement(rawJson.trim()) }.getOrNull() ?: return null
        val rawArr = when (el) {
            is JsonArray -> el
            is JsonObject -> (el["data"] ?: el["models"]) as? JsonArray
            else -> null
        } ?: return null
        return buildJsonArray {
            for (item in rawArr) {
                when (item) {
                    is JsonPrimitive -> {
                        val id = item.contentOrNull?.trim().orEmpty()
                        if (id.isNotEmpty() && isChatCapableModelId(id)) {
                            add(buildJsonObject { put("id", id) })
                        }
                    }
                    is JsonObject -> {
                        val id = item["id"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() }
                            ?: item["model"].strOrNull()?.trim()?.takeIf { it.isNotEmpty() }
                            ?: item["name"].strOrNull()?.trim()?.replaceFirst(MODELS_PREFIX_REGEX, "")?.takeIf { it.isNotEmpty() }
                            ?: continue
                        if (!isChatCapableModelId(id)) continue
                        val outMods = item["modalities"].objOrNull()?.get("output").arrOrNull()
                            ?: item["architecture"].objOrNull()?.get("output_modalities").arrOrNull()
                        if (outMods != null && outMods.isNotEmpty() && outMods.none { it.strOrNull() == "text" }) continue
                        val displayName = if ("display_name" !in item) {
                            (item["displayName"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
                        } else {
                            null
                        }
                        val ownedBy = if ("owned_by" !in item) {
                            (item["provider"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
                        } else {
                            null
                        }
                        if (item["id"].strOrNull()?.trim() == id && displayName == null && ownedBy == null) {
                            add(item)
                        } else {
                            add(buildJsonObject {
                                for ((k, v) in item) put(k, v)
                                put("id", id)
                                if (displayName != null) put("display_name", displayName)
                                if (ownedBy != null) put("owned_by", ownedBy)
                            })
                        }
                    }
                    else -> Unit
                }
            }
        }
    }

    fun isChatCapableModelId(id: String): Boolean {
        val lower = id.lowercase()
        return !lower.contains("embedding") &&
            !lower.contains("rerank") &&
            !lower.contains("whisper") &&
            !lower.contains("moderation") &&
            !lower.startsWith("tts-")
    }

    private fun redactSecrets(raw: String, vararg secrets: String): String =
        MagpieErrorRedactionSupport.redactText(raw, *secrets)

    fun formatModelProbeFailure(
        json: Json,
        endpointUrl: String,
        res: MagpieCloudGatewayClient.GatewayCallResult,
        secretToRedact: String,
        cfClientSecretToRedact: String = "",
    ): String {
        val safeEndpointUrl = redactSecrets(endpointUrl, secretToRedact, cfClientSecretToRedact)
        val code = res.errorCode.orEmpty()
        if (code == "UPSTREAM_DNS_ERROR" || code == "UPSTREAM_TIMEOUT" || code == "UPSTREAM_CONNECTION_REFUSED") {
            val parsed = json.parseObjectOrNull(res.bodyJson)
            val msg = parsed?.get("message").strOrNull() ?: "无法连接模型网关。"
            return redactSecrets(msg, secretToRedact, cfClientSecretToRedact)
        }
        if (code == "MAGPIE_REDIRECT_BLOCKED") {
            return "模型网关返回了重定向响应，已出于安全原因拦截，请核对完整接口地址。"
        }
        val detail = extractSafeErrorDetail(json, res.rawText.ifBlank { res.bodyJson }, secretToRedact, cfClientSecretToRedact)
        return when (res.status) {
            401, 403 -> "模型网关鉴权失败 (HTTP ${res.status})${if (detail.isNotEmpty()) "：$detail" else ""}，请检查访问密钥 (API Key)。"
            404 -> "模型列表接口不存在 (HTTP 404)：$safeEndpointUrl，请检查模型接口地址。"
            429 -> "模型网关请求受限 (HTTP 429)${if (detail.isNotEmpty()) "：$detail" else ""}，请稍后重试。"
            in 400..599 -> "模型网关返回错误 (HTTP ${res.status})${if (detail.isNotEmpty()) "：$detail" else ""}。"
            else -> if (detail.isNotEmpty()) "无法连接模型网关：$detail" else "无法连接模型网关（$safeEndpointUrl）。"
        }
    }

    fun extractSafeErrorDetail(
        json: Json,
        raw: String,
        secretToRedact: String,
        cfClientSecretToRedact: String = "",
    ): String {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return ""
        val parsed = json.parseObjectOrNull(trimmed)
        val errEl = parsed?.get("error")
        val extracted = errEl.objOrNull()?.get("message").strOrNull()?.trim()
            ?: parsed?.get("message").strOrNull()?.trim()
            ?: errEl.strOrNull()?.trim()
            ?: trimmed.replace(Regex("<[^>]+>"), " ").replace(Regex("\\s+"), " ").trim()
        return redactSecrets(extracted, secretToRedact, cfClientSecretToRedact).take(180)
    }

    private val TRAILING_MODEL_PATH_REGEX =
        Regex("/(?:v1(?:/(?:models|chat/completions|responses|messages))?|v1beta(?:/models)?)$", RegexOption.IGNORE_CASE)

    fun validateEndpoint(rawUrl: String, hasCfAccess: Boolean = false): MagpieCloudGatewayClient.ValidatedEndpoint? {
        val trimmed = rawUrl.trim()
        if (trimmed.isEmpty()) return null
        val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
        val scheme = uri.scheme?.lowercase() ?: return null
        if (scheme != "https" && scheme != "http") return null
        if (!uri.userInfo.isNullOrEmpty()) return null
        if (uri.port == 3430) return null
        val host = uri.host?.lowercase() ?: return null
        val isHttps = scheme == "https"
        if (hasCfAccess && !isHttps) return null
        if (!isHttps && !isLocalLanOrTailnetHost(host)) return null
        val portPart = if (uri.port > 0) ":${uri.port}" else ""
        val cleanPath = (uri.rawPath ?: "").trimEnd('/').replace(TRAILING_MODEL_PATH_REGEX, "").trimEnd('/')
        return MagpieCloudGatewayClient.ValidatedEndpoint("$scheme://$host$portPart$cleanPath", isHttps)
    }

    private fun isLocalLanOrTailnetHost(host: String): Boolean {
        val h = host.trim('[', ']').lowercase()
        if (h == "localhost" || h == "127.0.0.1" || h == "::1" || h.endsWith(".ts.net") || h.endsWith(".local")) {
            return true
        }
        val parts = h.split('.')
        if (parts.size != 4) return false
        val nums = parts.map { it.toIntOrNull() ?: return false }
        if (nums.any { it < 0 || it > 255 }) return false
        val a = nums[0]
        val b = nums[1]
        return a == 10 || a == 127 || (a == 192 && b == 168) || (a == 172 && b in 16..31) || (a == 100 && b in 64..127)
    }

    fun describeInvalidEndpoint(rawUrl: String): String {
        val uri = runCatching { URI(rawUrl.trim()) }.getOrNull()
        if (uri?.port == 3430) return "禁止连接 Magpie :3430 控制面端口，请填写推理网关地址。"
        if (uri?.scheme?.equals("http", ignoreCase = true) == true) {
            return "公网模型接口必须使用 https://（仅本机、局域网或 Tailnet 允许 http://）。"
        }
        return "模型接口地址格式无效，请输入完整的 https:// 接口地址。"
    }
}
