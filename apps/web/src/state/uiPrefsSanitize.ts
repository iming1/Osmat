/**
 * Osmat Notification & Chat Preference Leaf Sanitization (`uiPrefsSanitize.ts`).
 * Validates individual stored leaves on hydration so single-field corruption falls back per field.
 * Author: Tanner
 */
import { parseContextPolicy } from '@osmat/protocol';
import { isPlainObject } from '../utils/useDocumentMetadata';
import type { OsmatChatUiPrefs, OsmatNotificationPrefs } from './uiPreferences';

function pickBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function pickString(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

function pickSchemaVersion(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

export function sanitizeNotificationPrefs(
  raw: unknown,
  defaults: OsmatNotificationPrefs,
  currentSchemaVer = 2,
): OsmatNotificationPrefs {
  const src: Record<string, unknown> = isPlainObject(raw) ? raw : {};
  const prevNotifVer = pickSchemaVersion(src.notifSchemaVer);
  const enabled = pickBoolean(src.enabled, defaults.enabled ?? true);
  const rawNotifyReplies = pickBoolean(src.notifyReplies, defaults.notifyReplies);
  // v2.7.0 (notifSchemaVer v2): migrate legacy installs where `notifyReplies` defaulted to false
  // to WeChat-style heads-up reply alerts while honoring explicit master opt-out (`enabled === false`).
  const notifyReplies = prevNotifVer < currentSchemaVer && enabled !== false ? true : rawNotifyReplies;

  return {
    enabled,
    notifSchemaVer: currentSchemaVer,
    notifyApprovals: pickBoolean(src.notifyApprovals, defaults.notifyApprovals),
    notifyReplies,
    notifyErrors: pickBoolean(src.notifyErrors, defaults.notifyErrors ?? true),
    soundEnabled: pickBoolean(src.soundEnabled, defaults.soundEnabled ?? true),
    quietHoursEnabled: pickBoolean(src.quietHoursEnabled, defaults.quietHoursEnabled ?? false),
    quietHoursStart: pickString(src.quietHoursStart, defaults.quietHoursStart ?? '22:00'),
    quietHoursEnd: pickString(src.quietHoursEnd, defaults.quietHoursEnd ?? '08:00'),
    inAppBanner: pickBoolean(src.inAppBanner, defaults.inAppBanner),
    haptics: pickBoolean(src.haptics, defaults.haptics),
    fcmEnabled: pickBoolean(src.fcmEnabled, defaults.fcmEnabled),
    agentHubFcmEnabled: pickBoolean(src.agentHubFcmEnabled, defaults.agentHubFcmEnabled ?? false),
    smartPcActiveMute: pickBoolean(src.smartPcActiveMute, defaults.smartPcActiveMute ?? true),
    ntfyEnabled: pickBoolean(src.ntfyEnabled, defaults.ntfyEnabled),
    ntfyServer: pickString(src.ntfyServer, defaults.ntfyServer),
    ntfyTopic: pickString(src.ntfyTopic, defaults.ntfyTopic),
    ntfyToken: pickString(src.ntfyToken, defaults.ntfyToken),
  };
}

const MAX_PINNED_MODEL_IDS = 200;

export function sanitizePinnedModelIds(
  raw: unknown,
  fallback: readonly string[] = [],
): string[] {
  const source = Array.isArray(raw) ? raw : fallback;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of source) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_PINNED_MODEL_IDS) break;
  }
  return out;
}

export function sanitizeChatUiPrefs(
  raw: unknown,
  defaults: OsmatChatUiPrefs,
  currentSchemaVer = 2,
): OsmatChatUiPrefs {
  const src: Record<string, unknown> = isPlainObject(raw) ? raw : {};
  const prevChatVer = pickSchemaVersion(src.chatSchemaVer);
  const wrapCode: unknown = src.wrapCode;
  const parsedPolicy = isPlainObject(src.contextPolicy) ? parseContextPolicy(src.contextPolicy) : undefined;
  const hasContextPolicy =
    parsedPolicy !== undefined &&
    (parsedPolicy.thresholdPct !== undefined || parsedPolicy.keepRecentTurns !== undefined);

  return {
    ...(hasContextPolicy ? { contextPolicy: parsedPolicy } : {}),
    syncDrafts: pickBoolean(src.syncDrafts, defaults.syncDrafts ?? false),
    runningSend: src.runningSend === 'steer' ? 'steer' : 'queue',
    showReasoning: prevChatVer < currentSchemaVer ? false : pickBoolean(src.showReasoning, defaults.showReasoning),
    chatSchemaVer: currentSchemaVer,
    showToolActivity: pickBoolean(src.showToolActivity, defaults.showToolActivity),
    mergeAdjacentTools: pickBoolean(src.mergeAdjacentTools, defaults.mergeAdjacentTools ?? true),
    showTimestamps: pickBoolean(src.showTimestamps, defaults.showTimestamps),
    wrapCode: wrapCode === true || wrapCode === 'always' ? 'always' : wrapCode === 'never' ? 'never' : 'auto',
    suggestedReplies: pickBoolean(src.suggestedReplies, defaults.suggestedReplies),
    closeToTray: pickBoolean(src.closeToTray, defaults.closeToTray),
    zoomPct: src.zoomPct === 90 || src.zoomPct === 100 || src.zoomPct === 110 ? src.zoomPct : defaults.zoomPct,
    pinnedModelIds: sanitizePinnedModelIds(src.pinnedModelIds, defaults.pinnedModelIds ?? []),
  };
}
