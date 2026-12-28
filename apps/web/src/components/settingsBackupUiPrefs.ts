/**
 * Pure UI preference backup sanitization, URL credential redaction, and typed merge/replace restore helpers.
 * Extracted from `SettingsBackupCard.tsx` to keep every module focused and well under the 800-line ceiling.
 * Author: Tanner
 */
import {
  hasRedactedPlaceholder,
  isPlainRecord,
  parseContextPolicy,
  REDACTED_SECRET_PLACEHOLDER,
  redactUrlSecrets,
  resolveRedactedUrl,
  type ConfigRestoreMode as RestoreMode,
} from '@osmat/protocol';
import { validateNtfyServerUrl } from '../state/notificationValidation';
import {
  DEFAULT_UI_PREFS,
  type AccentPresetId,
  type BackdropStrengthKind,
  type BackgroundMode,
  type DynamicPresetId,
  type MotionSpeedKind,
  type OsmatBackgroundPrefs,
  type OsmatChatUiPrefs,
  type OsmatCrossDevicePrefs,
  type OsmatNotificationPrefs,
  type OsmatUiPreferences,
  type SurfaceMaterialStyle,
  type TextScaleStop,
} from '../state/uiPreferences';
import { ACCENT_PALETTES, isValidExternalMediaUrl } from '../state/uiPrefsAppearance';
import { sanitizePinnedModelIds } from '../state/uiPrefsSanitize';

export { redactUrlSecrets, resolveRedactedUrl };

const VALID_SURFACE_STYLES = new Set<SurfaceMaterialStyle>(['solid', 'acrylic', 'liquid']);
const VALID_TEXT_SIZES = new Set<TextScaleStop>(['small', 'default', 'large', 'largest']);
const VALID_BG_MODES = new Set<BackgroundMode>(['default', 'none', 'preset', 'diy', 'media']);
const VALID_DYNAMIC_PRESETS = new Set<DynamicPresetId>(['aurora', 'bokeh', 'ocean', 'sunset', 'prism', 'emerald']);
const VALID_MOTION_SPEEDS = new Set<MotionSpeedKind>(['paused', 'calm', 'vivid']);
const VALID_STRENGTHS = new Set<BackdropStrengthKind>(['faint', 'medium', 'strong']);
const VALID_WRAP_CODE = new Set<OsmatChatUiPrefs['wrapCode']>(['auto', 'always', 'never']);
const VALID_ZOOM_PCT = new Set<OsmatChatUiPrefs['zoomPct']>([90, 100, 110]);

function clampFinite(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function pickBool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function pickOptionalBool(value: unknown, fallback: boolean | undefined): boolean | undefined {
  return typeof value === 'boolean' ? value : fallback;
}

function pickOptionalFinite(value: unknown, fallback: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function pickNonEmptyString(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback;
}

function resolveNormalizedNtfyTarget(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const candidate = raw.trim() ? raw : DEFAULT_UI_PREFS.notifications.ntfyServer;
  const checked = validateNtfyServerUrl(candidate);
  if (!checked.ok) return null;
  try {
    const parsed = new URL(checked.normalizedUrl);
    const normalizedPath = parsed.pathname.replace(/\/+$/, '') || '/';
    return `${parsed.origin}${normalizedPath}`;
  } catch {
    return null;
  }
}

/**
 * Produces a portable declarative snapshot of client UI preferences:
 * - Excludes IndexedDB wallpaper blobs (`hasStoredBlob: false`, `mediaRevision: ''`)
 * - Redacts `notifications.ntfyToken` and embedded URL credentials unless `includeSecrets` is explicitly true
 */
export function sanitizeUiPrefsForBackup(
  prefs: OsmatUiPreferences,
  includeSecrets: boolean,
): Record<string, unknown> {
  const sanitizedMediaUrl = redactUrlSecrets(prefs.background.mediaExternalUrl ?? '', includeSecrets);
  const hasExternalUrl = Boolean(sanitizedMediaUrl.trim());
  const background = {
    ...prefs.background,
    mediaExternalUrl: sanitizedMediaUrl,
    hasStoredBlob: false,
    mediaRevision: '',
    ...(prefs.background.mode === 'media' && !hasExternalUrl
      ? { mode: 'none' as const, mediaKind: null }
      : {}),
  };
  const rawToken = (prefs.notifications.ntfyToken ?? '').trim();
  const notifications = {
    ...prefs.notifications,
    ntfyServer: redactUrlSecrets(prefs.notifications.ntfyServer ?? '', includeSecrets),
    ntfyToken: !rawToken ? '' : includeSecrets ? rawToken : REDACTED_SECRET_PLACEHOLDER,
  };
  return {
    locale: prefs.locale,
    surfaceStyle: prefs.surfaceStyle,
    accent: prefs.accent,
    paletteVer: prefs.paletteVer,
    pureBlack: prefs.pureBlack,
    textSize: prefs.textSize,
    background,
    notifications,
    chat: { ...prefs.chat },
    ...(prefs.crossDevice ? { crossDevice: { ...prefs.crossDevice } } : {}),
  };
}

/**
 * Applies validated `uiPreferences` from a backup bundle onto current client preferences.
 * Enforces typed per-field sanitization, redacted URL resolution, and origin-bound `ntfyToken` inheritance.
 */
export function mergeRestoredUiPrefs(
  prev: OsmatUiPreferences,
  incoming: Record<string, unknown>,
  mode: RestoreMode,
): OsmatUiPreferences {
  const base = mode === 'replace' ? DEFAULT_UI_PREFS : prev;
  const rawBg = isPlainRecord(incoming.background) ? incoming.background : {};
  const rawNotif = isPlainRecord(incoming.notifications) ? incoming.notifications : {};
  const rawChat = isPlainRecord(incoming.chat) ? incoming.chat : {};
  const rawCross = isPlainRecord(incoming.crossDevice) ? incoming.crossDevice : {};

  // Background external URL & mode sanitization
  let resolvedMediaUrl = isValidExternalMediaUrl(base.background.mediaExternalUrl)
    ? base.background.mediaExternalUrl.trim()
    : '';
  if (typeof rawBg.mediaExternalUrl === 'string') {
    if (hasRedactedPlaceholder(rawBg.mediaExternalUrl)) {
      const resolved = resolveRedactedUrl(rawBg.mediaExternalUrl, prev.background.mediaExternalUrl, mode);
      resolvedMediaUrl = resolved.ok && isValidExternalMediaUrl(resolved.value) ? resolved.value.trim() : '';
    } else if (!rawBg.mediaExternalUrl.trim()) {
      resolvedMediaUrl = '';
    } else if (isValidExternalMediaUrl(rawBg.mediaExternalUrl)) {
      resolvedMediaUrl = rawBg.mediaExternalUrl.trim();
    }
  }

  const incomingBgMode: BackgroundMode =
    typeof rawBg.mode === 'string' && VALID_BG_MODES.has(rawBg.mode as BackgroundMode)
      ? (rawBg.mode as BackgroundMode)
      : base.background.mode;
  const safeBgMode: BackgroundMode = incomingBgMode === 'media' && !resolvedMediaUrl ? 'none' : incomingBgMode;
  const incomingMediaKind: OsmatBackgroundPrefs['mediaKind'] =
    rawBg.mediaKind === 'image' || rawBg.mediaKind === 'video' || rawBg.mediaKind === null
      ? rawBg.mediaKind
      : base.background.mediaKind;
  const safeMediaKind: OsmatBackgroundPrefs['mediaKind'] =
    incomingBgMode === 'media' && safeBgMode === 'none' ? null : incomingMediaKind;

  const background: OsmatBackgroundPrefs = {
    mode: safeBgMode,
    preset:
      typeof rawBg.preset === 'string' && VALID_DYNAMIC_PRESETS.has(rawBg.preset as DynamicPresetId)
        ? (rawBg.preset as DynamicPresetId)
        : base.background.preset,
    diyColorA: pickNonEmptyString(rawBg.diyColorA, base.background.diyColorA),
    diyColorB: pickNonEmptyString(rawBg.diyColorB, base.background.diyColorB),
    diyColorC: pickNonEmptyString(rawBg.diyColorC, base.background.diyColorC),
    motionSpeed:
      typeof rawBg.motionSpeed === 'string' && VALID_MOTION_SPEEDS.has(rawBg.motionSpeed as MotionSpeedKind)
        ? (rawBg.motionSpeed as MotionSpeedKind)
        : base.background.motionSpeed,
    strength:
      typeof rawBg.strength === 'string' && VALID_STRENGTHS.has(rawBg.strength as BackdropStrengthKind)
        ? (rawBg.strength as BackdropStrengthKind)
        : base.background.strength,
    acrylicBlurPx: clampFinite(rawBg.acrylicBlurPx, 0, 48, base.background.acrylicBlurPx),
    glassAlpha: clampFinite(rawBg.glassAlpha, 0, 1, base.background.glassAlpha),
    specularPct: clampFinite(rawBg.specularPct, 0, 100, base.background.specularPct),
    veilPct: clampFinite(rawBg.veilPct, 0, 75, base.background.veilPct),
    glassSchemaVer: pickOptionalFinite(rawBg.glassSchemaVer, base.background.glassSchemaVer),
    mediaKind: safeMediaKind,
    mediaExternalUrl: resolvedMediaUrl,
    hasStoredBlob: false,
    mediaRevision: '',
  };

  // Notification ntfyServer & origin-bound ntfyToken sanitization
  const baseServerChecked = validateNtfyServerUrl(base.notifications.ntfyServer);
  let resolvedNtfyServer = baseServerChecked.ok ? base.notifications.ntfyServer : DEFAULT_UI_PREFS.notifications.ntfyServer;
  let incomingServerFailed = false;

  if (rawNotif.ntfyServer !== undefined) {
    if (typeof rawNotif.ntfyServer !== 'string') {
      incomingServerFailed = true;
    } else if (hasRedactedPlaceholder(rawNotif.ntfyServer)) {
      const resolved = resolveRedactedUrl(rawNotif.ntfyServer, prev.notifications.ntfyServer, mode);
      if (resolved.ok) {
        const validated = validateNtfyServerUrl(resolved.value);
        if (validated.ok) {
          resolvedNtfyServer = validated.normalizedUrl;
        } else {
          resolvedNtfyServer = '';
          incomingServerFailed = true;
        }
      } else {
        resolvedNtfyServer = '';
        incomingServerFailed = true;
      }
    } else if (!rawNotif.ntfyServer.trim()) {
      resolvedNtfyServer = '';
    } else {
      const validated = validateNtfyServerUrl(rawNotif.ntfyServer);
      if (validated.ok) {
        resolvedNtfyServer = validated.normalizedUrl;
      } else {
        incomingServerFailed = true;
      }
    }
  }

  const incomingToken = typeof rawNotif.ntfyToken === 'string' ? rawNotif.ntfyToken.trim() : '';
  const isRedactedToken = !incomingToken || hasRedactedPlaceholder(incomingToken);
  let resolvedNtfyToken = '';
  if (!isRedactedToken) {
    resolvedNtfyToken = incomingToken;
  } else if (mode === 'merge' && !incomingServerFailed) {
    const prevTarget = resolveNormalizedNtfyTarget(prev.notifications.ntfyServer);
    const nextTarget = resolveNormalizedNtfyTarget(resolvedNtfyServer);
    if (prevTarget !== null && nextTarget !== null && prevTarget === nextTarget) {
      resolvedNtfyToken = prev.notifications.ntfyToken;
    }
  }

  const notifications: OsmatNotificationPrefs = {
    enabled: pickOptionalBool(rawNotif.enabled, base.notifications.enabled),
    notifSchemaVer: pickOptionalFinite(rawNotif.notifSchemaVer, base.notifications.notifSchemaVer),
    notifyApprovals: pickBool(rawNotif.notifyApprovals, base.notifications.notifyApprovals),
    notifyReplies: pickBool(rawNotif.notifyReplies, base.notifications.notifyReplies),
    notifyErrors: pickOptionalBool(rawNotif.notifyErrors, base.notifications.notifyErrors),
    soundEnabled: pickOptionalBool(rawNotif.soundEnabled, base.notifications.soundEnabled),
    quietHoursEnabled: pickOptionalBool(rawNotif.quietHoursEnabled, base.notifications.quietHoursEnabled),
    quietHoursStart:
      typeof rawNotif.quietHoursStart === 'string' && rawNotif.quietHoursStart.trim() !== ''
        ? rawNotif.quietHoursStart.trim()
        : base.notifications.quietHoursStart,
    quietHoursEnd:
      typeof rawNotif.quietHoursEnd === 'string' && rawNotif.quietHoursEnd.trim() !== ''
        ? rawNotif.quietHoursEnd.trim()
        : base.notifications.quietHoursEnd,
    inAppBanner: pickBool(rawNotif.inAppBanner, base.notifications.inAppBanner),
    haptics: pickBool(rawNotif.haptics, base.notifications.haptics),
    fcmEnabled: pickBool(rawNotif.fcmEnabled, base.notifications.fcmEnabled),
    agentHubFcmEnabled: pickOptionalBool(rawNotif.agentHubFcmEnabled, base.notifications.agentHubFcmEnabled),
    smartPcActiveMute: pickOptionalBool(rawNotif.smartPcActiveMute, base.notifications.smartPcActiveMute),
    ntfyEnabled: pickBool(rawNotif.ntfyEnabled, base.notifications.ntfyEnabled),
    ntfyServer: resolvedNtfyServer,
    ntfyTopic: typeof rawNotif.ntfyTopic === 'string' ? rawNotif.ntfyTopic : base.notifications.ntfyTopic,
    ntfyToken: resolvedNtfyToken,
  };

  // Chat preferences sanitization (covers both native Osmat & remote AgentHub shared prefs)
  const parsedContextPolicy = isPlainRecord(rawChat.contextPolicy)
    ? parseContextPolicy(rawChat.contextPolicy)
    : base.chat.contextPolicy;

  const chat: OsmatChatUiPrefs = {
    ...(parsedContextPolicy !== undefined ? { contextPolicy: parsedContextPolicy } : {}),
    syncDrafts: pickOptionalBool(rawChat.syncDrafts, base.chat.syncDrafts),
    runningSend:
      rawChat.runningSend === 'steer' || rawChat.runningSend === 'queue'
        ? rawChat.runningSend
        : base.chat.runningSend,
    showReasoning: pickBool(rawChat.showReasoning, base.chat.showReasoning),
    chatSchemaVer: pickOptionalFinite(rawChat.chatSchemaVer, base.chat.chatSchemaVer),
    showToolActivity: pickBool(rawChat.showToolActivity, base.chat.showToolActivity),
    mergeAdjacentTools: pickOptionalBool(rawChat.mergeAdjacentTools, base.chat.mergeAdjacentTools),
    showTimestamps: pickBool(rawChat.showTimestamps, base.chat.showTimestamps),
    wrapCode:
      typeof rawChat.wrapCode === 'string' && VALID_WRAP_CODE.has(rawChat.wrapCode as OsmatChatUiPrefs['wrapCode'])
        ? (rawChat.wrapCode as OsmatChatUiPrefs['wrapCode'])
        : base.chat.wrapCode,
    suggestedReplies: pickBool(rawChat.suggestedReplies, base.chat.suggestedReplies),
    closeToTray: pickBool(rawChat.closeToTray, base.chat.closeToTray),
    zoomPct:
      typeof rawChat.zoomPct === 'number' && VALID_ZOOM_PCT.has(rawChat.zoomPct as OsmatChatUiPrefs['zoomPct'])
        ? (rawChat.zoomPct as OsmatChatUiPrefs['zoomPct'])
        : base.chat.zoomPct,
    pinnedModelIds: sanitizePinnedModelIds(rawChat.pinnedModelIds, base.chat.pinnedModelIds ?? []),
  };

  // Cross-device preferences sanitization
  const baseCross = base.crossDevice ?? DEFAULT_UI_PREFS.crossDevice!;
  const crossDevice: OsmatCrossDevicePrefs = {
    enablePcControlTools: pickBool(rawCross.enablePcControlTools, baseCross.enablePcControlTools),
    enablePhoneControlTools: pickBool(rawCross.enablePhoneControlTools, baseCross.enablePhoneControlTools),
    allowRemoteDeviceControl: pickBool(rawCross.allowRemoteDeviceControl, baseCross.allowRemoteDeviceControl),
    reuseRunnerForRemoteControl: pickBool(rawCross.reuseRunnerForRemoteControl, baseCross.reuseRunnerForRemoteControl),
  };

  const accent: AccentPresetId =
    typeof incoming.accent === 'string' && Object.prototype.hasOwnProperty.call(ACCENT_PALETTES, incoming.accent)
      ? (incoming.accent as AccentPresetId)
      : base.accent;

  return {
    locale: incoming.locale === 'zh' || incoming.locale === 'en' ? incoming.locale : base.locale,
    surfaceStyle:
      typeof incoming.surfaceStyle === 'string' && VALID_SURFACE_STYLES.has(incoming.surfaceStyle as SurfaceMaterialStyle)
        ? (incoming.surfaceStyle as SurfaceMaterialStyle)
        : base.surfaceStyle,
    accent,
    paletteVer: pickOptionalFinite(incoming.paletteVer, base.paletteVer),
    pureBlack: pickBool(incoming.pureBlack, base.pureBlack),
    textSize:
      typeof incoming.textSize === 'string' && VALID_TEXT_SIZES.has(incoming.textSize as TextScaleStop)
        ? (incoming.textSize as TextScaleStop)
        : base.textSize,
    background,
    notifications,
    chat,
    crossDevice,
  };
}
