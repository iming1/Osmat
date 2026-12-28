package dev.tanner.osmat.keepalive

import dev.tanner.osmat.security.PcSessionContextSupport
import dev.tanner.osmat.security.PcSessionContextSupport.AgentHubAccountScope
import dev.tanner.osmat.security.SecureConfigStore

/**
 * Pure staging and commit helpers for on-device context compaction.
 * Builds a [StagedCompaction] projection without mutating live conversation or persistence queues
 * until [commitStagedCompaction] succeeds, keeping [OnDeviceAgentHelpers] and [OnDeviceAgentRunner]
 * well below the 800-line file cap.
 *
 * Author: Tanner
 */
internal object OnDeviceCompactionSupport {

    private const val FOLD_TOOL_RESULT_CHAR_THRESHOLD = 240
    private const val FAILED_TOOL_FOLD_HEAD_CHARS = 120
    private const val FAILED_TOOL_FOLD_TAIL_CHARS = 120
    private const val FOLD_FOCUS_MAX_CHARS = 140
    private const val FOLDED_TOOL_RESULT_PREFIX = "[Folded "
    private const val CHECKPOINT_HEADER = "[Context Checkpoint Summary]\n"
    const val PC_SESSION_CHECKPOINT_LINE_PREFIX = "pc_control read_session: "

    private fun formatFoldedToolResult(
        msg: PhoneDirectWireClient.AgentMessage.ToolResult,
        allowFailed: Boolean,
        foldOnly: Boolean,
        foldFocusNote: String,
    ): String? {
        val hasImages = msg.images.isNotEmpty()
        val raw = msg.content
        if (!hasImages && raw.startsWith(FOLDED_TOOL_RESULT_PREFIX)) return null
        if (!msg.isError) {
            if (!hasImages && raw.length <= FOLD_TOOL_RESULT_CHAR_THRESHOLD) return null
            return if (foldOnly && foldFocusNote.isNotEmpty()) {
                "[Folded ${msg.toolName}, ${raw.length} chars: $foldFocusNote]"
            } else {
                "[Folded ${msg.toolName}, ${raw.length} chars]"
            }
        }
        if (!allowFailed) return null
        if (raw.length > FAILED_TOOL_FOLD_HEAD_CHARS + FAILED_TOOL_FOLD_TAIL_CHARS) {
            val omitted = raw.length - FAILED_TOOL_FOLD_HEAD_CHARS - FAILED_TOOL_FOLD_TAIL_CHARS
            val head = raw.take(FAILED_TOOL_FOLD_HEAD_CHARS).trimEnd()
            val tail = raw.takeLast(FAILED_TOOL_FOLD_TAIL_CHARS).trimStart()
            val folded = "[Folded failed tool_result]\n$head\n...[$omitted chars omitted; use context_checkpoint recall for full output]...\n$tail"
            if (folded.length < raw.length) return folded
        }
        if (!hasImages) return null
        return if (raw.isNotEmpty()) {
            "$raw\n[Images omitted by context_checkpoint; use context_checkpoint recall for full output]"
        } else {
            "[Folded failed tool_result: images omitted; use context_checkpoint recall for full output]"
        }
    }

    data class StagedCompaction(
        val projected: List<PhoneDirectWireClient.AgentMessage>,
        val tokensBefore: Int,
        val tokensAfter: Int,
        val summary: String,
        val keepRecentTurns: Int,
        val foldOnly: Boolean,
        val foldAllKeptToolResults: Boolean = false,
        val foldedCount: Int,
        val checkpointContext: SecureConfigStore.StoredContext?,
    ) {
        val canCommit: Boolean
            get() = (!foldOnly || foldedCount > 0) && tokensAfter < tokensBefore

        fun toOutcome(compacted: Boolean): OnDeviceAgentHelpers.CompactionOutcome =
            OnDeviceAgentHelpers.CompactionOutcome(
                compacted = compacted,
                tokensBefore = tokensBefore,
                tokensAfter = if (compacted) tokensAfter else tokensBefore,
                summary = summary,
            )
    }

    fun stageCompaction(
        systemPrompt: String,
        messages: List<PhoneDirectWireClient.AgentMessage>,
        preserveRecentTurns: Int = 2,
        aggressive: Boolean = false,
        focus: String = "",
        replay: Boolean = false,
        protocol: PhoneDirectWireClient.WireProtocol? = null,
        context: SecureConfigStore.StoredContext? = null,
        activeAgentHubAccount: AgentHubAccountScope? = null,
        overflowRecovery: Boolean = false,
    ): StagedCompaction {
        val tokensBefore = OnDeviceAgentHelpers.estimateConversationTokens(systemPrompt, messages, protocol)
        val foldOnly = !aggressive
        val trimmedFocus = focus.trim()
        val foldFocusNote = trimmedFocus.take(FOLD_FOCUS_MAX_CHARS)
        val priorCheckpoint = (messages.firstOrNull() as? PhoneDirectWireClient.AgentMessage.User)
            ?.takeIf { it.checkpointSummary != null }
        val previous = priorCheckpoint?.checkpointSummary
        val history = if (priorCheckpoint == null) messages else messages.drop(1)
        val users = history.indices.filter { history[it] is PhoneDirectWireClient.AgentMessage.User }
        val assistants = history.indices.filter { history[it] is PhoneDirectWireClient.AgentMessage.Assistant }
        val latest = assistants.lastOrNull()
        val lastBatch = latest?.let { history[it] as PhoneDirectWireClient.AgentMessage.Assistant }
        val protectedStart = assistants.getOrNull(assistants.size - preserveRecentTurns) ?: 0
        val userCut = users.getOrNull(users.size - preserveRecentTurns)
        // A steer can follow tool results that have not reached the model yet.
        fun resolveCut(requestedCut: Int): Int =
            if (latest != null && latest < requestedCut && !lastBatch?.toolCalls.isNullOrEmpty()) {
                minOf(protectedStart, latest)
            } else {
                requestedCut
            }

        fun stageForCut(requestedCut: Int, foldAllKeptToolResults: Boolean): StagedCompaction {
            val cut = resolveCut(requestedCut)
            val summary = when {
                foldOnly -> trimmedFocus
                replay -> focus.ifBlank { if (cut > 0) "Earlier turns compacted." else "" }
                else -> buildString {
                    previous?.takeLast(1200)?.let { appendLine(it) }
                    history.take(cut).mapNotNull {
                        when (it) {
                            is PhoneDirectWireClient.AgentMessage.User ->
                                if (it.content.take(220) == context?.initialRequest) null else "user: ${it.content.take(180)}"
                            is PhoneDirectWireClient.AgentMessage.Assistant ->
                                it.content.takeIf(String::isNotBlank)?.let { text -> "assistant: ${text.take(180)}" }
                            else -> null
                        }
                    }.takeLast(6).forEach { appendLine(it) }
                    append(focus)
                }.trim().ifBlank { if (cut > 0) "Earlier turns compacted." else "" }
            }
            val projected = ArrayList<PhoneDirectWireClient.AgentMessage>()
            if (foldOnly) {
                if (priorCheckpoint != null) projected.add(priorCheckpoint)
            } else if (summary.isNotBlank()) {
                val content = buildString {
                    append(CHECKPOINT_HEADER)
                    context?.initialRequest?.takeIf { it.isNotBlank() }?.let { appendLine("Initial request: $it") }
                    PcSessionContextSupport.filterPcSessionsForAccount(context?.pcSessions.orEmpty(), activeAgentHubAccount)
                        .forEach { appendLine("$PC_SESSION_CHECKPOINT_LINE_PREFIX$it") }
                    append(summary)
                }
                projected.add(PhoneDirectWireClient.AgentMessage.User(content, checkpointSummary = summary))
            }
            val foldLimit = if (foldAllKeptToolResults) history.size else protectedStart
            var foldedCount = 0
            for (i in cut until history.size) {
                val msg = history[i]
                val folded = if (i < foldLimit && msg is PhoneDirectWireClient.AgentMessage.ToolResult) {
                    formatFoldedToolResult(
                        msg = msg,
                        allowFailed = foldAllKeptToolResults,
                        foldOnly = foldOnly,
                        foldFocusNote = foldFocusNote,
                    )
                } else {
                    null
                }
                if (folded != null && msg is PhoneDirectWireClient.AgentMessage.ToolResult) {
                    foldedCount += 1
                    projected.add(msg.copy(content = folded, images = emptyList()))
                } else {
                    projected.add(msg)
                }
            }
            val tokensAfter = OnDeviceAgentHelpers.estimateConversationTokens(systemPrompt, projected, protocol)
            return StagedCompaction(
                projected = projected,
                tokensBefore = tokensBefore,
                tokensAfter = tokensAfter,
                summary = summary,
                keepRecentTurns = preserveRecentTurns,
                foldOnly = foldOnly,
                foldAllKeptToolResults = foldAllKeptToolResults,
                foldedCount = foldedCount,
                checkpointContext = context,
            )
        }

        val primaryRequestedCut = when {
            foldOnly -> 0
            userCut != null && userCut > 0 -> userCut
            assistants.size > preserveRecentTurns -> protectedStart
            else -> 0
        }
        var candidateCut = primaryRequestedCut
        var staged = stageForCut(primaryRequestedCut, foldAllKeptToolResults = false)
        if (aggressive && staged.tokensAfter >= staged.tokensBefore) {
            val primaryResolvedCut = resolveCut(primaryRequestedCut)
            if (assistants.size > preserveRecentTurns && protectedStart > primaryResolvedCut) {
                candidateCut = protectedStart
                staged = stageForCut(protectedStart, foldAllKeptToolResults = false)
            }
        }
        if (overflowRecovery && aggressive) {
            staged = stageForCut(candidateCut, foldAllKeptToolResults = true)
        }
        return staged
    }

    fun canCommitStagedCompaction(
        staged: StagedCompaction,
        isCancelled: () -> Boolean = { false },
    ): Boolean = !isCancelled() && staged.canCommit

    fun commitStagedCompaction(
        staged: StagedCompaction,
        conversation: MutableList<PhoneDirectWireClient.AgentMessage>,
        pendingPersist: MutableList<SecureConfigStore.StoredSessionMessage>,
        entryId: String,
        systemPrompt: String,
        isCancelled: () -> Boolean = { false },
    ): OnDeviceAgentHelpers.CompactionOutcome? {
        if (!canCommitStagedCompaction(staged, isCancelled)) return null
        conversation.clear()
        conversation.addAll(staged.projected)
        pendingPersist.add(
            SecureConfigStore.StoredSessionMessage(
                role = "compaction",
                content = staged.summary,
                entryId = entryId,
                keepRecentTurns = staged.keepRecentTurns,
                foldOnly = staged.foldOnly,
                foldAllKeptToolResults = staged.foldAllKeptToolResults,
                checkpointContext = staged.checkpointContext,
                retainedTokens = (staged.tokensAfter - systemPrompt.length / 4).coerceAtLeast(0),
            ),
        )
        return staged.toOutcome(compacted = true)
    }

    fun compactConversation(
        systemPrompt: String,
        messages: MutableList<PhoneDirectWireClient.AgentMessage>,
        preserveRecentTurns: Int = 2,
        aggressive: Boolean = false,
        focus: String = "",
        replay: Boolean = false,
        onlyIfSmaller: Boolean = false,
        protocol: PhoneDirectWireClient.WireProtocol? = null,
        context: SecureConfigStore.StoredContext? = null,
        activeAgentHubAccount: AgentHubAccountScope? = null,
        overflowRecovery: Boolean = false,
    ): OnDeviceAgentHelpers.CompactionOutcome {
        val staged = stageCompaction(
            systemPrompt = systemPrompt,
            messages = messages,
            preserveRecentTurns = preserveRecentTurns,
            aggressive = aggressive,
            focus = focus,
            replay = replay,
            protocol = protocol,
            context = context,
            activeAgentHubAccount = activeAgentHubAccount,
            overflowRecovery = overflowRecovery,
        )
        if (onlyIfSmaller && !staged.canCommit) return staged.toOutcome(compacted = false)
        messages.clear()
        messages.addAll(staged.projected)
        return staged.toOutcome(compacted = true)
    }
}
