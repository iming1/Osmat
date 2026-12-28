package dev.tanner.osmat.push

import android.content.Context
import dev.tanner.osmat.keepalive.OsmatKeepAliveService
import dev.tanner.osmat.keepalive.matchesAgentHubSessionKey

/**
 * Selects and cancels active intervention notifications (approvals and questions)
 * for a completed remote turn, including cold-process FCM wakeups where
 * `RemoteWorkMonitor.watching` is empty.
 *
 * Author: Tanner
 */
internal object AgentHubFcmCompletionCleanup {

    internal fun resolveNotificationIdsForCompletedTurn(
        sessionKey: String?,
        turnId: String?,
        activeEntries: Iterable<AgentHubFcmPayloadHandler.ActiveNotificationEntry>,
    ): List<Int> {
        val cleanSession = sessionKey?.trim().orEmpty()
        if (cleanSession.isEmpty()) return emptyList()
        val cleanTurn = turnId?.trim().orEmpty()
        val matching = activeEntries.filter { entry ->
            entry.isIntervention &&
                entry.id != OsmatKeepAliveService.NOTIFICATION_ID &&
                matchesAgentHubSessionKey(entry.sessionId, cleanSession) &&
                matchesTurnId(entry.turnId, cleanTurn)
        }
        if (!QuestionNotificationReconciler.isSingleSessionScope(matching)) return emptyList()
        return matching.map { it.id }.distinct()
    }

    internal fun cancelActiveInterventions(
        context: Context,
        sessionKey: String?,
        turnId: String?,
        activeNotifications: () -> Iterable<AgentHubFcmPayloadHandler.ActiveNotificationEntry>,
        cancelNotification: (Context, Int) -> Boolean,
    ): List<Int> {
        val targetIds = resolveNotificationIdsForCompletedTurn(sessionKey, turnId, activeNotifications())
        for (id in targetIds) {
            AgentHubFcmPayloadHandler.untrackActiveInterventionNotification(id)
            AgentHubFcmPayloadHandler.untrackActiveAgentHubNotification(id)
            cancelNotification(context, id)
        }
        return targetIds
    }

    private fun matchesTurnId(entryTurnId: String?, completedTurnId: String): Boolean {
        val cleanEntryTurn = entryTurnId?.trim().orEmpty()
        return completedTurnId.isEmpty() || cleanEntryTurn.isEmpty() || cleanEntryTurn == completedTurnId
    }
}
