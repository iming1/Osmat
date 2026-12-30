package dev.tanner.osmat.agenthub

import dev.tanner.osmat.keepalive.parseObjectOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Pure command receipt normalization for [AndroidCrossDevicePcClient.submitRunnerCommand].
 * Unwraps nested Cloud Gateway `ack["receipt"]` payloads and classifies accepted, rejected,
 * failed, and indeterminate outcomes with parity to `apps/server/src/local-runner-protocol.ts`
 * (`normalizeCommandReceiptResponse`) and `apps/server/src/cross-device-pc-actions.ts`.
 *
 * Author: Tanner
 */
internal object AndroidCrossDeviceReceiptParser {

    private const val CODE_OUTCOME_UNKNOWN = "COMMAND_OUTCOME_UNKNOWN"
    private const val MSG_OUTCOME_UNKNOWN = "Use read_session with this commandId before retrying."

    fun parseCommandReceipt(
        res: AgentHubGatewayClient.GatewayCallResult,
        json: Json,
        runnerId: String,
        hubId: String,
        cmdId: String,
        cursor: Long,
        workspaceId: String? = null,
    ): AndroidCrossDevicePcClient.PcToolExecutionResult {
        val ack = if (res.ok) json.parseObjectOrNull(res.bodyJson) else null
        if (ack == null) {
            return indeterminateResult(res, runnerId, hubId, cmdId, cursor, workspaceId)
        }

        val receipt = ack["receipt"].asJsonObjectOrNull() ?: ack
        val reportedStatus = receipt["status"].asStringOrNull()?.trim().orEmpty()
        val envelopeOkFalse = ack["ok"].asBooleanOrNull() == false
        val envelopeError = ack["error"].asStringOrNull()?.trim().orEmpty()
        val envelopeIndeterminate =
            ack["indeterminate"].asBooleanOrNull() == true ||
                envelopeError.equals("indeterminate", ignoreCase = true)

        val envelopeId = ack["client_cmd_id"].asStringOrNull()?.trim().orEmpty()
        val receiptId = receipt["client_cmd_id"].asStringOrNull()?.trim().orEmpty()
        if (reportedStatus == "indeterminate" || envelopeIndeterminate ||
            (envelopeId.isNotEmpty() && envelopeId != cmdId) ||
            (receiptId.isNotEmpty() && receiptId != cmdId)
        ) {
            return indeterminateResult(res, runnerId, hubId, cmdId, cursor, workspaceId)
        }

        if (reportedStatus == "rejected" || reportedStatus == "failed" || envelopeOkFalse) {
            val resolvedStatus = when (reportedStatus) {
                "rejected", "failed" -> reportedStatus
                else -> "rejected"
            }
            val code = receipt["code"].asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() }
                ?: receipt["error"].asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() }
                ?: ack["code"].asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() }
                ?: envelopeError.takeIf { it.isNotEmpty() }
                ?: if (resolvedStatus == "failed") "command_failed" else "command_rejected"
            val message = receipt["message"].asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() }
                ?: ack["message"].asStringOrNull()?.trim()?.takeIf { it.isNotEmpty() }
                ?: code
            val httpStatus = if (isConflictCode(code)) 409 else 400
            val payload = buildJsonObject {
                put("ok", false)
                put("status", resolvedStatus)
                put("code", code)
                put("message", message)
                put("runnerId", runnerId)
                put("hubSessionId", hubId)
                if (!workspaceId.isNullOrBlank()) put("workspaceId", workspaceId)
                put("commandId", cmdId)
                put("cursor", cursor)
            }.toString()
            return AndroidCrossDevicePcClient.PcToolExecutionResult(
                ok = false,
                bodyJson = payload,
                httpStatus = httpStatus,
                retryAfter = null,
            )
        }

        val validQueued = reportedStatus == "queued" && (receiptId == cmdId || envelopeId == cmdId)
        val validAccepted = reportedStatus == "accepted" || reportedStatus == "running" || reportedStatus == "succeeded"

        if (!validQueued && !validAccepted) {
            return indeterminateResult(res, runnerId, hubId, cmdId, cursor, workspaceId)
        }

        val payload = buildJsonObject {
            put("ok", true)
            put("status", reportedStatus)
            put("runnerId", runnerId)
            put("hubSessionId", hubId)
            if (!workspaceId.isNullOrBlank()) put("workspaceId", workspaceId)
            put("commandId", cmdId)
            put("cursor", cursor)
        }.toString()
        return AndroidCrossDevicePcClient.PcToolExecutionResult(
            ok = true,
            bodyJson = payload,
            httpStatus = 200,
            retryAfter = null,
        )
    }

    internal fun isConflictCode(code: String): Boolean = when (code.trim().lowercase()) {
        "host_generation_mismatch",
        "stale_host_generation",
        "turn_changed",
        "turn_not_active",
        -> true
        else -> false
    }

    private fun indeterminateResult(
        res: AgentHubGatewayClient.GatewayCallResult,
        runnerId: String,
        hubId: String,
        cmdId: String,
        cursor: Long,
        workspaceId: String? = null,
    ): AndroidCrossDevicePcClient.PcToolExecutionResult {
        val payload = buildJsonObject {
            put("ok", false)
            put("status", "indeterminate")
            put("code", CODE_OUTCOME_UNKNOWN)
            put("message", MSG_OUTCOME_UNKNOWN)
            put("runnerId", runnerId)
            put("hubSessionId", hubId)
            if (!workspaceId.isNullOrBlank()) put("workspaceId", workspaceId)
            put("commandId", cmdId)
            put("cursor", cursor)
        }.toString()
        return AndroidCrossDevicePcClient.PcToolExecutionResult(
            ok = false,
            bodyJson = payload,
            httpStatus = res.status.takeIf { it in 400..599 },
            retryAfter = res.retryAfter,
        )
    }
}
