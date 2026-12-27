/**
 * Pure UI preference backup sanitization, URL credential redaction, and typed merge/replace restore helpers.
 * Extracted from `SettingsBackupCard.tsx` to keep every module focused and well under the 800-line ceiling.
 * Author: Tanner
 */
import { parseContextPolicy } from '@osmat/protocol';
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

export const REDACTED_SECRET_PLACEHOLDER = '[REDACTED]';
export type RestoreMode = 'merge' | 'replace';

const SENSITIVE_KEY_RE =
  /(?:key|token|secret|pass|pwd|auth|cookie|cred|bearer|private|signature|cert|dsn|connection_string|(?:^|[-_])sig(?:$|[-_]))/i;
const SENSITIVE_VALUE_RE =
  /^(?:bearer\s+\S+|basic\s+\S+|sk-[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9_-]{8,}|xox[baprs]-[a-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,})/i;
const ENCODED_REDACTED_RE = /%5BREDACTED%5D/i;

const VALID_SURFACE_STYLES = new Set<SurfaceMaterialStyle>(['solid', 'acrylic', 'liquid']);
const VALID_TEXT_SIZES = new Set<TextScaleStop>(['small', 'default', 'large', 'largest']);
const VALID_BG_MODES = new Set<BackgroundMode>(['default', 'none', 'preset', 'diy', 'media']);
const VALID_DYNAMIC_PRESETS = new Set<DynamicPresetId>(['aurora', 'bokeh', 'ocean', 'sunset', 'prism', 'emerald']);
const VALID_MOTION_SPEEDS = new Set<MotionSpeedKind>(['paused', 'calm', 'vivid']);
const VALID_STRENGTHS = new Set<BackdropStrengthKind>(['faint', 'medium', 'strong']);
const VALID_WRAP_CODE = new Set<OsmatChatUiPrefs['wrapCode']>(['auto', 'always', 'never']);
const VALID_ZOOM_PCT = new Set<OsmatChatUiPrefs['zoomPct']>([90, 100, 110]);

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function hasRedactedPlaceholder(value: string): boolean {
  return value.includes(REDACTED_SECRET_PLACEHOLDER) || ENCODED_REDACTED_RE.test(value);
}

function unencodeRedactedPlaceholder(text: string): string {
  return text.replace(/%5BREDACTED%5D/gi, REDACTED_SECRET_PLACEHOLDER);
}

function redactKeyValueSegment(segment: string): { value: string; changed: boolean } {
  const params = new URLSearchParams(segment);
  const next = new URLSearchParams();
  let changed = false;
  for (const [k, v] of params.entries()) {
    const sensitive = Boolean(v.trim()) && (SENSITIVE_KEY_RE.test(k) || SENSITIVE_VALUE_RE.test(v.trim()));
    if (sensitive) {
      next.append(k, REDACTED_SECRET_PLACEHOLDER);
      changed = true;
    } else {
      next.append(k, v);
    }
  }
  return { value: unencodeRedactedPlaceholder(next.toString()), changed };
}

/**
 * Redacts basic-auth userinfo and sensitive query/hash parameters in URLs when `includeSecrets` is false.
 * Mirrors `redactUrlSecrets` in `apps/server/src/config-backup-validation.ts`.
 */
export function redactUrlSecrets(rawUrl: string, includeSecrets: boolean): string {
  if (includeSecrets) return rawUrl;
  const trimmed = rawUrl.trim();
  if (!trimmed) return rawUrl;
  try {
    const parsed = new URL(trimmed);
    let changed = false;
    if (parsed.username !== '') {
      parsed.username = REDACTED_SECRET_PLACEHOLDER;
      changed = true;
    }
    if (parsed.password !== '') {
      parsed.password = REDACTED_SECRET_PLACEHOLDER;
      changed = true;
    }
    if (parsed.search) {
      const redactedQuery = redactKeyValueSegment(parsed.search.slice(1));
      if (redactedQuery.changed) {
        parsed.search = `?${redactedQuery.value}`;
        changed = true;
      }
    }
    if (parsed.hash.length > 1 && parsed.hash.includes('=')) {
      const redactedHash = redactKeyValueSegment(parsed.hash.slice(1));
      if (redactedHash.changed) {
        parsed.hash = `#${redactedHash.value}`;
        changed = true;
      }
    }
    return changed ? unencodeRedactedPlaceholder(parsed.toString()) : rawUrl;
  } catch {
    if (SENSITIVE_VALUE_RE.test(trimmed)) return REDACTED_SECRET_PLACEHOLDER;
    return rawUrl.replace(/([?&][^=&#]+=)([^&#]+)/g, (full, prefix: string, val: string) => {
      const key = prefix.slice(1, -1);
      if (val.trim() && (SENSITIVE_KEY_RE.test(key) || SENSITIVE_VALUE_RE.test(val.trim()))) {
        return `${prefix}${REDACTED_SECRET_PLACEHOLDER}`;
      }
      return full;
    });
  }
}

function resolveRedactedKeyValueSegment(
  incomingSegment: string,
  existingSegment: string,
): { ok: true; value: string } | { ok: false } {
  const incParams = new URLSearchParams(incomingSegment);
  const prevParams = new URLSearchParams(existingSegment);
  const prevByKey = new Map<string, string[]>();
  for (const [k, v] of prevParams.entries()) {
    const list = prevByKey.get(k);
    if (list) list.push(v);
    else prevByKey.set(k, [v]);
  }
  const seen = new Map<string, number>();
  const next = new URLSearchParams();
  for (const [k, v] of incParams.entries()) {
    const idx = seen.get(k) ?? 0;
    seen.set(k, idx + 1);
    if (v === REDACTED_SECRET_PLACEHOLDER) {
      const prevVal = prevByKey.get(k)?.[idx];
      if (!prevVal || !prevVal.trim() || hasRedactedPlaceholder(prevVal)) return { ok: false };
      next.append(k, prevVal);
    } else if (hasRedactedPlaceholder(v)) {
      return { ok: false };
    } else {
      next.append(k, v);
    }
  }
  return { ok: true, value: next.toString() };
}

/**
 * Restores redacted URL credentials only in `merge` mode when origin and pathname match.
 * Mirrors `resolveRedactedUrl` in `apps/server/src/config-backup-validation.ts`.
 */
export function resolveRedactedUrl(
  incomingUrl: string,
  existingUrl: string | undefined,
  mode: RestoreMode,
): { ok: true; value: string; hadRedacted: boolean } | { ok: false; hadRedacted: true } {
  if (!hasRedactedPlaceholder(incomingUrl)) return { ok: true, value: incomingUrl, hadRedacted: false };
  if (mode !== 'merge' || !existingUrl?.trim()) return { ok: false, hadRedacted: true };
  let incParsed: URL;
  let prevParsed: URL;
  try {
    incParsed = new URL(incomingUrl.trim());
    prevParsed = new URL(existingUrl.trim());
  } catch {
    return { ok: false, hadRedacted: true };
  }
  if (incParsed.origin !== prevParsed.origin || incParsed.pathname !== prevParsed.pathname) {
    return { ok: false, hadRedacted: true };
  }
  if (hasRedactedPlaceholder(incParsed.username)) {
    const prevUser = prevParsed.username;
    if (decodeURIComponent(incParsed.username) !== REDACTED_SECRET_PLACEHOLDER || !prevUser || hasRedactedPlaceholder(prevUser)) {
      return { ok: false, hadRedacted: true };
    }
    incParsed.username = prevUser;
  }
  if (hasRedactedPlaceholder(incParsed.password)) {
    const prevPass = prevParsed.password;
    if (decodeURIComponent(incParsed.password) !== REDACTED_SECRET_PLACEHOLDER || !prevPass || hasRedactedPlaceholder(prevPass)) {
      return { ok: false, hadRedacted: true };
    }
    incParsed.password = prevPass;
  }
  if (incParsed.search && hasRedactedPlaceholder(incParsed.search)) {
    const resolvedSearch = resolveRedactedKeyValueSegment(incParsed.search.slice(1), prevParsed.search.slice(1));
    if (!resolvedSearch.ok) return { ok: false, hadRedacted: true };
    incParsed.search = resolvedSearch.value ? `?${resolvedSearch.value}` : '';
  }
  if (incParsed.hash.length > 1 && hasRedactedPlaceholder(incParsed.hash)) {
    if (!incParsed.hash.includes('=') || !prevParsed.hash.includes('=')) return { ok: false, hadRedacted: true };
    const resolvedHash = resolveRedactedKeyValueSegment(incParsed.hash.slice(1), prevParsed.hash.slice(1));
    if (!resolvedHash.ok) return { ok: false, hadRedacted: true };
    incParsed.hash = resolvedHash.value ? `#${resolvedHash.value}` : '';
  }
  const resolved = incParsed.toString();
  if (hasRedactedPlaceholder(resolved)) return { ok: false, hadRedacted: true };
  return { ok: true, value: resolved, hadRedacted: true };
}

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
