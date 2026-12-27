/**
 * Server-side schema & range validation for `uiPreferences` inside `osmat.backup.v1` bundles.
 * Extracted into its own module to keep `config-backup-validation.ts` well below the 800-line ceiling.
 * Author: Tanner
 */
import type { ConfigBackupValidationIssue } from './config-backup-validation.js';

const ASCII_CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

const VALID_LOCALES = new Set(['zh', 'en']);
const VALID_SURFACE_STYLES = new Set(['solid', 'acrylic', 'liquid']);
const VALID_ACCENTS = new Set(['osmanthus', 'forest', 'teal', 'blue', 'violet', 'amber', 'rose']);
const VALID_TEXT_SIZES = new Set(['small', 'default', 'large', 'largest']);
const VALID_BG_MODES = new Set(['default', 'none', 'preset', 'diy', 'media']);
const VALID_DYNAMIC_PRESETS = new Set(['aurora', 'bokeh', 'ocean', 'sunset', 'prism', 'emerald']);
const VALID_MOTION_SPEEDS = new Set(['paused', 'calm', 'vivid']);
const VALID_STRENGTHS = new Set(['faint', 'medium', 'strong']);
const VALID_RUNNING_SEND = new Set(['steer', 'queue']);
const VALID_WRAP_CODE = new Set(['auto', 'always', 'never']);
const VALID_ZOOM_PCT = new Set([90, 100, 110]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function checkEnum(
  value: unknown,
  allowed: ReadonlySet<string>,
  path: string,
  issues: ConfigBackupValidationIssue[],
): void {
  if (value === undefined) return;
  if (typeof value !== 'string' || !allowed.has(value)) {
    issues.push({
      code: 'INVALID_UI_PREF_ENUM',
      path,
      message: `${path} must be one of ${Array.from(allowed).join(', ')}.`,
      messageZh: `${path} 不是有效的枚举值（允许：${Array.from(allowed).join(' / ')}）。`,
    });
  }
}

function checkBoolean(
  value: unknown,
  path: string,
  issues: ConfigBackupValidationIssue[],
): void {
  if (value === undefined) return;
  if (typeof value !== 'boolean') {
    issues.push({
      code: 'INVALID_UI_PREF_BOOLEAN',
      path,
      message: `${path} must be a boolean.`,
      messageZh: `${path} 必须是布尔值。`,
    });
  }
}

function checkString(
  value: unknown,
  path: string,
  issues: ConfigBackupValidationIssue[],
): void {
  if (value === undefined) return;
  if (typeof value !== 'string') {
    issues.push({
      code: 'INVALID_UI_PREF_STRING',
      path,
      message: `${path} must be a string.`,
      messageZh: `${path} 必须是字符串。`,
    });
  }
}

function checkFiniteNumber(
  value: unknown,
  path: string,
  issues: ConfigBackupValidationIssue[],
  range?: { min: number; max: number },
): void {
  if (value === undefined) return;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    issues.push({
      code: 'INVALID_UI_PREF_NUMBER',
      path,
      message: `${path} must be a finite number.`,
      messageZh: `${path} 必须是有限数值。`,
    });
    return;
  }
  if (range && (value < range.min || value > range.max)) {
    issues.push({
      code: 'INVALID_UI_PREF_RANGE',
      path,
      message: `${path} must be between ${range.min} and ${range.max}.`,
      messageZh: `${path} 必须在 ${range.min} 到 ${range.max} 之间。`,
    });
  }
}

function checkHttpUrl(
  value: unknown,
  path: string,
  issues: ConfigBackupValidationIssue[],
): void {
  if (value === undefined) return;
  if (typeof value !== 'string') {
    issues.push({
      code: 'INVALID_URL_TYPE',
      path,
      message: `${path} must be a string.`,
      messageZh: `${path} 必须是字符串。`,
    });
    return;
  }
  if (ASCII_CONTROL_CHAR_RE.test(value)) {
    issues.push({
      code: 'INVALID_URL_CONTROL_CHARS',
      path,
      message: `${path} must not contain ASCII control characters.`,
      messageZh: `${path} 不能包含控制字符。`,
    });
    return;
  }
  const trimmed = value.trim();
  if (!trimmed) return;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    issues.push({
      code: 'INVALID_URL',
      path,
      message: `${path} must be a valid http(s) URL.`,
      messageZh: `${path} 必须是有效的 http(s) 地址。`,
    });
    return;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    issues.push({
      code: 'INVALID_URL_SCHEME',
      path,
      message: `${path} must use http: or https: scheme.`,
      messageZh: `${path} 仅允许 http:// 或 https:// 协议。`,
    });
  }
}

export function validateBackupUiPreferences(
  rawUiPrefs: unknown,
  issues: ConfigBackupValidationIssue[],
  validateBaseUrl: (path: string, value: unknown, issues: ConfigBackupValidationIssue[]) => void,
): Record<string, unknown> | undefined {
  if (rawUiPrefs === undefined) return undefined;
  if (!isPlainRecord(rawUiPrefs)) {
    issues.push({
      code: 'INVALID_UI_PREFERENCES',
      path: 'uiPreferences',
      message: '"uiPreferences" must be a JSON object when provided.',
      messageZh: '"uiPreferences" 必须是 JSON 对象。',
    });
    return undefined;
  }

  checkEnum(rawUiPrefs.locale, VALID_LOCALES, 'uiPreferences.locale', issues);
  checkEnum(rawUiPrefs.surfaceStyle, VALID_SURFACE_STYLES, 'uiPreferences.surfaceStyle', issues);
  checkEnum(rawUiPrefs.accent, VALID_ACCENTS, 'uiPreferences.accent', issues);
  checkFiniteNumber(rawUiPrefs.paletteVer, 'uiPreferences.paletteVer', issues);
  checkBoolean(rawUiPrefs.pureBlack, 'uiPreferences.pureBlack', issues);
  checkEnum(rawUiPrefs.textSize, VALID_TEXT_SIZES, 'uiPreferences.textSize', issues);

  if (rawUiPrefs.background !== undefined) {
    if (!isPlainRecord(rawUiPrefs.background)) {
      issues.push({
        code: 'INVALID_UI_PREFERENCES_SECTION',
        path: 'uiPreferences.background',
        message: 'uiPreferences.background must be a JSON object.',
        messageZh: 'uiPreferences.background 必须是 JSON 对象。',
      });
    } else {
      const bg = rawUiPrefs.background;
      checkEnum(bg.mode, VALID_BG_MODES, 'uiPreferences.background.mode', issues);
      checkEnum(bg.preset, VALID_DYNAMIC_PRESETS, 'uiPreferences.background.preset', issues);
      checkString(bg.diyColorA, 'uiPreferences.background.diyColorA', issues);
      checkString(bg.diyColorB, 'uiPreferences.background.diyColorB', issues);
      checkString(bg.diyColorC, 'uiPreferences.background.diyColorC', issues);
      checkEnum(bg.motionSpeed, VALID_MOTION_SPEEDS, 'uiPreferences.background.motionSpeed', issues);
      checkEnum(bg.strength, VALID_STRENGTHS, 'uiPreferences.background.strength', issues);
      checkFiniteNumber(bg.acrylicBlurPx, 'uiPreferences.background.acrylicBlurPx', issues, { min: 0, max: 48 });
      checkFiniteNumber(bg.glassAlpha, 'uiPreferences.background.glassAlpha', issues, { min: 0, max: 1 });
      checkFiniteNumber(bg.specularPct, 'uiPreferences.background.specularPct', issues, { min: 0, max: 100 });
      checkFiniteNumber(bg.veilPct, 'uiPreferences.background.veilPct', issues, { min: 0, max: 75 });
      checkFiniteNumber(bg.glassSchemaVer, 'uiPreferences.background.glassSchemaVer', issues);
      if (bg.mediaKind !== undefined && bg.mediaKind !== null && bg.mediaKind !== 'image' && bg.mediaKind !== 'video') {
        issues.push({
          code: 'INVALID_UI_PREF_ENUM',
          path: 'uiPreferences.background.mediaKind',
          message: 'uiPreferences.background.mediaKind must be "image", "video", or null.',
          messageZh: 'uiPreferences.background.mediaKind 必须是 "image"、"video" 或 null。',
        });
      }
      checkHttpUrl(bg.mediaExternalUrl, 'uiPreferences.background.mediaExternalUrl', issues);
      checkBoolean(bg.hasStoredBlob, 'uiPreferences.background.hasStoredBlob', issues);
      checkString(bg.mediaRevision, 'uiPreferences.background.mediaRevision', issues);
    }
  }

  if (rawUiPrefs.notifications !== undefined) {
    if (!isPlainRecord(rawUiPrefs.notifications)) {
      issues.push({
        code: 'INVALID_UI_PREFERENCES_SECTION',
        path: 'uiPreferences.notifications',
        message: 'uiPreferences.notifications must be a JSON object.',
        messageZh: 'uiPreferences.notifications 必须是 JSON 对象。',
      });
    } else {
      const notif = rawUiPrefs.notifications;
      for (const boolKey of [
        'enabled',
        'notifyApprovals',
        'notifyReplies',
        'notifyErrors',
        'soundEnabled',
        'quietHoursEnabled',
        'inAppBanner',
        'haptics',
        'fcmEnabled',
        'agentHubFcmEnabled',
        'smartPcActiveMute',
        'ntfyEnabled',
      ] as const) {
        checkBoolean(notif[boolKey], `uiPreferences.notifications.${boolKey}`, issues);
      }
      checkString(notif.quietHoursStart, 'uiPreferences.notifications.quietHoursStart', issues);
      checkString(notif.quietHoursEnd, 'uiPreferences.notifications.quietHoursEnd', issues);
      checkFiniteNumber(notif.notifSchemaVer, 'uiPreferences.notifications.notifSchemaVer', issues);
      if (notif.ntfyServer !== undefined) {
        validateBaseUrl('uiPreferences.notifications.ntfyServer', notif.ntfyServer, issues);
      }
      checkString(notif.ntfyTopic, 'uiPreferences.notifications.ntfyTopic', issues);
      checkString(notif.ntfyToken, 'uiPreferences.notifications.ntfyToken', issues);
    }
  }

  if (rawUiPrefs.chat !== undefined) {
    if (!isPlainRecord(rawUiPrefs.chat)) {
      issues.push({
        code: 'INVALID_UI_PREFERENCES_SECTION',
        path: 'uiPreferences.chat',
        message: 'uiPreferences.chat must be a JSON object.',
        messageZh: 'uiPreferences.chat 必须是 JSON 对象。',
      });
    } else {
      const chat = rawUiPrefs.chat;
      if (chat.contextPolicy !== undefined) {
        if (!isPlainRecord(chat.contextPolicy)) {
          issues.push({
            code: 'INVALID_UI_PREFERENCES_SECTION',
            path: 'uiPreferences.chat.contextPolicy',
            message: 'uiPreferences.chat.contextPolicy must be a JSON object.',
            messageZh: 'uiPreferences.chat.contextPolicy 必须是 JSON 对象。',
          });
        } else {
          const { thresholdPct, keepRecentTurns } = chat.contextPolicy;
          if (
            thresholdPct !== undefined &&
            !(thresholdPct === 0 || (typeof thresholdPct === 'number' && Number.isInteger(thresholdPct) && thresholdPct >= 10 && thresholdPct <= 100))
          ) {
            issues.push({
              code: 'INVALID_UI_PREF_RANGE',
              path: 'uiPreferences.chat.contextPolicy.thresholdPct',
              message: 'uiPreferences.chat.contextPolicy.thresholdPct must be 0 or an integer between 10 and 100.',
              messageZh: 'uiPreferences.chat.contextPolicy.thresholdPct 必须是 0 或 10 到 100 之间的整数。',
            });
          }
          if (
            keepRecentTurns !== undefined &&
            !(typeof keepRecentTurns === 'number' && Number.isInteger(keepRecentTurns) && keepRecentTurns >= 1 && keepRecentTurns <= 20)
          ) {
            issues.push({
              code: 'INVALID_UI_PREF_RANGE',
              path: 'uiPreferences.chat.contextPolicy.keepRecentTurns',
              message: 'uiPreferences.chat.contextPolicy.keepRecentTurns must be an integer between 1 and 20.',
              messageZh: 'uiPreferences.chat.contextPolicy.keepRecentTurns 必须是 1 到 20 之间的整数。',
            });
          }
        }
      }
      for (const boolKey of [
        'syncDrafts',
        'showReasoning',
        'showToolActivity',
        'mergeAdjacentTools',
        'showTimestamps',
        'suggestedReplies',
        'closeToTray',
      ] as const) {
        checkBoolean(chat[boolKey], `uiPreferences.chat.${boolKey}`, issues);
      }
      checkFiniteNumber(chat.chatSchemaVer, 'uiPreferences.chat.chatSchemaVer', issues);
      checkEnum(chat.runningSend, VALID_RUNNING_SEND, 'uiPreferences.chat.runningSend', issues);
      checkEnum(chat.wrapCode, VALID_WRAP_CODE, 'uiPreferences.chat.wrapCode', issues);
      if (chat.zoomPct !== undefined && (typeof chat.zoomPct !== 'number' || !VALID_ZOOM_PCT.has(chat.zoomPct))) {
        issues.push({
          code: 'INVALID_UI_PREF_ENUM',
          path: 'uiPreferences.chat.zoomPct',
          message: 'uiPreferences.chat.zoomPct must be 90, 100, or 110.',
          messageZh: 'uiPreferences.chat.zoomPct 必须是 90、100 或 110。',
        });
      }
    }
  }

  if (rawUiPrefs.crossDevice !== undefined) {
    if (!isPlainRecord(rawUiPrefs.crossDevice)) {
      issues.push({
        code: 'INVALID_UI_PREFERENCES_SECTION',
        path: 'uiPreferences.crossDevice',
        message: 'uiPreferences.crossDevice must be a JSON object.',
        messageZh: 'uiPreferences.crossDevice 必须是 JSON 对象。',
      });
    } else {
      const cross = rawUiPrefs.crossDevice;
      for (const boolKey of [
        'enablePcControlTools',
        'enablePhoneControlTools',
        'allowRemoteDeviceControl',
        'reuseRunnerForRemoteControl',
      ] as const) {
        checkBoolean(cross[boolKey], `uiPreferences.crossDevice.${boolKey}`, issues);
      }
    }
  }

  return rawUiPrefs;
}
