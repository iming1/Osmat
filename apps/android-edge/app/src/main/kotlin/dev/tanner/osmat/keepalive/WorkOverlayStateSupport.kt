package dev.tanner.osmat.keepalive

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive

/** Pure state-reduction and tool-label helpers for [OsmatWorkOverlayManager]. Author: Tanner */
internal object WorkOverlayStateSupport {

    private const val MAX_STEPS = 8

    internal fun reduceLocalEvent(
        cur: OsmatWorkOverlayManager.OverlaySnapshot,
        event: String,
        payload: JsonObject?,
    ): OsmatWorkOverlayManager.OverlaySnapshot {
        val steps = cur.steps.toMutableList()
        val next = when (event) {
            "run_start" -> cur.copy(phase = OsmatWorkOverlayManager.RunPhase.RUNNING, statusLabel = "正在思考")
            "tool_start" -> {
                val toolName = payload?.get("toolName")?.jsonPrimitive?.contentOrNull
                    ?: payload?.get("name")?.jsonPrimitive?.contentOrNull
                    ?: "tool"
                val callId = payload?.get("toolCallId")?.jsonPrimitive?.contentOrNull ?: "t_${steps.size}"
                val friendly = humanizeOverlayTool(toolName)
                if (steps.none { it.id == callId }) {
                    steps.add(OsmatWorkOverlayManager.OverlayStep(callId, friendly, "running"))
                    while (steps.size > MAX_STEPS) steps.removeAt(0)
                }
                cur.copy(phase = OsmatWorkOverlayManager.RunPhase.RUNNING, statusLabel = friendly, steps = steps)
            }
            "tool_end" -> {
                val callId = payload?.get("toolCallId")?.jsonPrimitive?.contentOrNull.orEmpty()
                val status = payload?.get("status")?.jsonPrimitive?.contentOrNull ?: "completed"
                val idx = steps.indexOfLast { it.id == callId }
                if (idx >= 0) steps[idx] = steps[idx].copy(status = status)
                val active = steps.lastOrNull { it.status == "running" }
                cur.copy(steps = steps, statusLabel = active?.label.orEmpty())
            }
            "text_delta" -> cur.copy(
                phase = OsmatWorkOverlayManager.RunPhase.RUNNING,
                statusLabel = steps.lastOrNull { it.status == "running" }?.label.orEmpty(),
            )
            "approval_needed" -> {
                val toolName = payload?.get("toolName")?.jsonPrimitive?.contentOrNull ?: "操作"
                cur.copy(
                    phase = OsmatWorkOverlayManager.RunPhase.APPROVAL,
                    statusLabel = "需确认 · ${humanizeOverlayTool(toolName)}",
                    approval = WorkApproval.local(payload),
                    sessionId = cur.sessionId ?: payload?.get("sessionId")?.jsonPrimitive?.contentOrNull,
                )
            }
            "approval_resolved" -> {
                val resolved = payload?.get("approvalId")?.jsonPrimitive?.contentOrNull
                if (resolved != null && cur.approval?.id != resolved) cur else cur.copy(
                    phase = OsmatWorkOverlayManager.RunPhase.RUNNING,
                    statusLabel = "继续执行中",
                    approval = null,
                )
            }
            "run_done" -> cur.copy(phase = OsmatWorkOverlayManager.RunPhase.COMPLETED, statusLabel = "已完成")
            "run_error" -> {
                val code = payload?.get("code")?.jsonPrimitive?.contentOrNull.orEmpty()
                cur.copy(
                    phase = OsmatWorkOverlayManager.RunPhase.FAILED,
                    statusLabel = if (code == "RUN_ABORTED") "已停止" else "执行异常",
                )
            }
            else -> cur
        }
        return if (cur.approval != null && next.phase == OsmatWorkOverlayManager.RunPhase.RUNNING && next.approval != null) {
            next.copy(phase = OsmatWorkOverlayManager.RunPhase.APPROVAL, statusLabel = cur.statusLabel)
        } else next
    }

    internal fun humanizeOverlayTool(raw: String): String = when (raw.trim().lowercase()) {
        "phone_screen_observe" -> "观察手机屏幕"
        "phone_act" -> "操作手机界面"
        "phone_launch_app" -> "打开手机应用"
        "phone_assist_read" -> "读取屏幕文字"
        "android_notifications_read" -> "查看手机通知"
        "media_control" -> "控制媒体播放"
        "termux_exec", "bash", "run_command" -> "执行终端命令"
        "web_search" -> "检索网页信息"
        "web_fetch" -> "读取网页内容"
        "read_file" -> "读取文件"
        "write_file", "edit_file" -> "修改文件"
        "dovet_deliver" -> "Dovet 传输"
        else -> raw.trim().ifEmpty { "执行工具" }
    }
}
