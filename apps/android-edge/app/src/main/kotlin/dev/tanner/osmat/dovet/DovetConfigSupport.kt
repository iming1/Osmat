package dev.tanner.osmat.dovet

import dev.tanner.osmat.keepalive.HttpOriginGuard
import dev.tanner.osmat.keepalive.LoopbackHttpSupport
import dev.tanner.osmat.security.SecureConfigStore

/**
 * Cohesive Dovet plugin configuration persistence helper.
 *
 * Serializes reads and writes on [SecureConfigStore.withConfigLock], verifies Keystore
 * readability before mutating any key, and removes stale [KEY_AUTH_CODE] before persisting
 * a new [KEY_SERVER_URL] on origin change or explicit clear.
 *
 * Author: Tanner
 */
internal object DovetConfigSupport {
    private const val KEY_ENABLED = "dovet_plugin_enabled"
    private const val KEY_SERVER_URL = "dovet_plugin_server_url"
    private const val KEY_AUTH_CODE = "dovet_plugin_auth_code"
    private const val KEY_DEFAULT_ROOM = "dovet_plugin_default_room"
    private const val KEY_SENDER_ID = "dovet_plugin_sender_id"
    private const val KEY_SENDER_NAME = "dovet_plugin_sender_name"
    private const val KEY_ENABLE_AGENT_TOOLS = "dovet_plugin_enable_agent_tools"
    private const val KEY_NOTIFY_ON_DELIVER = "dovet_plugin_notify_on_deliver"

    val ALL_KEYS = arrayOf(
        KEY_ENABLED,
        KEY_SERVER_URL,
        KEY_AUTH_CODE,
        KEY_DEFAULT_ROOM,
        KEY_SENDER_ID,
        KEY_SENDER_NAME,
        KEY_ENABLE_AGENT_TOOLS,
        KEY_NOTIFY_ON_DELIVER,
    )

    fun read(configStore: SecureConfigStore): DovetGatewayClient.DovetConfig =
        configStore.withConfigLock { readUnlocked(configStore) }

    fun save(
        configStore: SecureConfigStore,
        enabled: Boolean? = null,
        serverUrl: String? = null,
        authCode: String? = null,
        clearAuthCode: Boolean = false,
        defaultRoom: String? = null,
        senderId: String? = null,
        senderName: String? = null,
        enableAgentTools: Boolean? = null,
        notifyOnDeliver: Boolean? = null,
    ): DovetGatewayClient.DovetConfig = configStore.withConfigLock {
        configStore.requireSecretsReadable(*ALL_KEYS)
        val prevEffectiveUrl = configStore.getSecret(KEY_SERVER_URL)?.trim()?.ifEmpty { DovetGatewayClient.DEFAULT_SERVER_URL }
            ?: DovetGatewayClient.DEFAULT_SERVER_URL
        val nextUrl = serverUrl?.let { DovetGuards.normalizeBaseUrl(it) }
        val nextEffectiveUrl = nextUrl?.ifEmpty { DovetGatewayClient.DEFAULT_SERVER_URL }
        val originChanged = nextEffectiveUrl != null &&
            prevEffectiveUrl != nextEffectiveUrl &&
            !HttpOriginGuard.isSameOrigin(prevEffectiveUrl, nextEffectiveUrl)

        val effectiveAuthCode = authCode?.takeUnless { LoopbackHttpSupport.isMaskedSecretPlaceholder(it) }

        // Wipe stale auth code BEFORE persisting the new server URL whenever clearing or changing origin.
        if (clearAuthCode || originChanged) {
            configStore.removeSecret(KEY_AUTH_CODE)
        }

        enabled?.let { configStore.putSecret(KEY_ENABLED, if (it) "true" else "false") }
        nextUrl?.let { configStore.putSecret(KEY_SERVER_URL, it.ifEmpty { DovetGatewayClient.DEFAULT_SERVER_URL }) }
        if (!clearAuthCode && !effectiveAuthCode.isNullOrBlank()) {
            configStore.putSecret(KEY_AUTH_CODE, effectiveAuthCode.replace("\r", "").replace("\n", "").trim())
        }
        defaultRoom?.let { raw ->
            val trimmed = raw.trim()
            if (trimmed.isEmpty() || DovetGuards.ROOM_RE.matches(trimmed)) {
                configStore.putSecret(KEY_DEFAULT_ROOM, trimmed.lowercase())
            }
        }
        senderId?.takeIf { it.isNotBlank() }?.let {
            configStore.putSecret(KEY_SENDER_ID, DovetGuards.normalizeSenderId(it, DovetGatewayClient.DEFAULT_SENDER_ID))
        }
        senderName?.trim()?.takeIf { it.isNotEmpty() }?.let { configStore.putSecret(KEY_SENDER_NAME, it.take(48)) }
        enableAgentTools?.let { configStore.putSecret(KEY_ENABLE_AGENT_TOOLS, if (it) "true" else "false") }
        notifyOnDeliver?.let { configStore.putSecret(KEY_NOTIFY_ON_DELIVER, if (it) "true" else "false") }
        readUnlocked(configStore)
    }

    private fun readUnlocked(configStore: SecureConfigStore): DovetGatewayClient.DovetConfig =
        DovetGatewayClient.DovetConfig(
            enabled = configStore.getSecret(KEY_ENABLED) == "true",
            serverUrl = configStore.getSecret(KEY_SERVER_URL)?.trim()?.ifEmpty { DovetGatewayClient.DEFAULT_SERVER_URL }
                ?: DovetGatewayClient.DEFAULT_SERVER_URL,
            authCode = configStore.getSecret(KEY_AUTH_CODE)?.trim().orEmpty(),
            defaultRoom = configStore.getSecret(KEY_DEFAULT_ROOM)?.trim() ?: DovetGatewayClient.DEFAULT_ROOM,
            senderId = DovetGuards.normalizeSenderId(
                configStore.getSecret(KEY_SENDER_ID),
                DovetGatewayClient.DEFAULT_SENDER_ID,
            ),
            senderName = configStore.getSecret(KEY_SENDER_NAME)?.trim()?.ifEmpty { DovetGatewayClient.DEFAULT_SENDER_NAME }
                ?: DovetGatewayClient.DEFAULT_SENDER_NAME,
            enableAgentTools = configStore.getSecret(KEY_ENABLE_AGENT_TOOLS) != "false",
            notifyOnDeliver = configStore.getSecret(KEY_NOTIFY_ON_DELIVER) == "true",
        )
}
