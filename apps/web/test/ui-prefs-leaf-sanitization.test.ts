/**
 * Regression tests for notification and chat preference leaf sanitization on hydration.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CURRENT_CHAT_SCHEMA_VER,
  CURRENT_NOTIF_SCHEMA_VER,
  DEFAULT_UI_PREFS,
  getCachedHapticsEnabled,
  readStoredUiPrefs,
} from '../src/state/uiPreferences';
import { resolveNotificationChannelStatus } from '../src/state/notificationValidation';
import { UI_PREFS_STORAGE_KEY } from '../src/utils/useDocumentMetadata';

function createMemoryStorage(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, String(value)); },
    removeItem: (key: string) => { store.delete(key); },
    clear: () => { store.clear(); },
  };
}

function stubStorage(payload: Record<string, unknown>, search = '') {
  const localStorage = createMemoryStorage({
    [UI_PREFS_STORAGE_KEY]: JSON.stringify(payload),
  });
  vi.stubGlobal('window', {
    localStorage,
    location: { search },
    addEventListener: vi.fn(),
  });
  return localStorage;
}

describe('UI preference leaf sanitization on hydration', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('sanitizes corrupted notification string and boolean leaves per field while preserving valid siblings', () => {
    stubStorage({
      notifications: {
        notifSchemaVer: CURRENT_NOTIF_SCHEMA_VER,
        enabled: true,
        notifyApprovals: false,
        notifyReplies: 'yes',
        notifyErrors: false,
        soundEnabled: 'on',
        quietHoursEnabled: true,
        quietHoursStart: 2200,
        quietHoursEnd: '07:30',
        inAppBanner: 0,
        haptics: false,
        fcmEnabled: null,
        agentHubFcmEnabled: true,
        smartPcActiveMute: [],
        ntfyEnabled: true,
        ntfyServer: 12345,
        ntfyTopic: null,
        ntfyToken: 999,
        extraUnknownKey: 'should-be-dropped',
      },
    });

    const prefs = readStoredUiPrefs();
    expect(prefs.notifications).toEqual({
      enabled: true,
      notifSchemaVer: CURRENT_NOTIF_SCHEMA_VER,
      notifyApprovals: false,
      notifyReplies: DEFAULT_UI_PREFS.notifications.notifyReplies,
      notifyErrors: false,
      soundEnabled: DEFAULT_UI_PREFS.notifications.soundEnabled,
      quietHoursEnabled: true,
      quietHoursStart: DEFAULT_UI_PREFS.notifications.quietHoursStart,
      quietHoursEnd: '07:30',
      inAppBanner: DEFAULT_UI_PREFS.notifications.inAppBanner,
      haptics: false,
      fcmEnabled: DEFAULT_UI_PREFS.notifications.fcmEnabled,
      agentHubFcmEnabled: true,
      smartPcActiveMute: DEFAULT_UI_PREFS.notifications.smartPcActiveMute,
      ntfyEnabled: true,
      ntfyServer: DEFAULT_UI_PREFS.notifications.ntfyServer,
      ntfyTopic: DEFAULT_UI_PREFS.notifications.ntfyTopic,
      ntfyToken: DEFAULT_UI_PREFS.notifications.ntfyToken,
    });
    expect('extraUnknownKey' in prefs.notifications).toBe(false);
    expect(getCachedHapticsEnabled()).toBe(false);

    const status = resolveNotificationChannelStatus(prefs.notifications);
    expect(status).toEqual({
      masterEnabled: true,
      ntfyConfigured: false,
      ntfyActive: false,
      fcmConfigured: true,
      fcmActive: true,
    });
  });

  it('falls back to default haptics and updates cachedHapticsEnabled when haptics leaf is corrupted', () => {
    stubStorage({
      notifications: {
        notifSchemaVer: CURRENT_NOTIF_SCHEMA_VER,
        haptics: 'false',
      },
    });

    const prefs = readStoredUiPrefs();
    expect(prefs.notifications.haptics).toBe(DEFAULT_UI_PREFS.notifications.haptics);
    expect(getCachedHapticsEnabled()).toBe(DEFAULT_UI_PREFS.notifications.haptics);
  });

  it('preserves notifSchemaVer v2 migration for legacy payloads', () => {
    stubStorage({
      notifications: {
        notifyReplies: false,
        ntfyTopic: 'osmat-alerts',
      },
    });
    const migrated = readStoredUiPrefs();
    expect(migrated.notifications.notifSchemaVer).toBe(CURRENT_NOTIF_SCHEMA_VER);
    expect(migrated.notifications.notifyReplies).toBe(true);
    expect(migrated.notifications.ntfyTopic).toBe('osmat-alerts');

    stubStorage({
      notifications: {
        enabled: false,
        notifyReplies: false,
      },
    });
    const optedOut = readStoredUiPrefs();
    expect(optedOut.notifications.enabled).toBe(false);
    expect(optedOut.notifications.notifyReplies).toBe(false);

    stubStorage({
      notifications: {
        notifSchemaVer: CURRENT_NOTIF_SCHEMA_VER,
        enabled: true,
        notifyReplies: false,
      },
    });
    const v2Explicit = readStoredUiPrefs();
    expect(v2Explicit.notifications.notifyReplies).toBe(false);
  });

  it('sanitizes corrupted chat leaves, drops non-plain-object contextPolicy and unknown keys, and preserves valid siblings', () => {
    stubStorage({
      chat: {
        chatSchemaVer: CURRENT_CHAT_SCHEMA_VER,
        runningSend: 'steer',
        syncDrafts: true,
        showReasoning: true,
        showToolActivity: 'nope',
        mergeAdjacentTools: 0,
        showTimestamps: true,
        wrapCode: 'never',
        suggestedReplies: null,
        closeToTray: false,
        zoomPct: 'corrupt',
        contextPolicy: ['not-a-plain-object'],
        extraChatKey: 42,
      },
    });

    const prefs = readStoredUiPrefs();
    expect(prefs.chat).toEqual({
      runningSend: 'steer',
      syncDrafts: true,
      showReasoning: true,
      chatSchemaVer: CURRENT_CHAT_SCHEMA_VER,
      showToolActivity: DEFAULT_UI_PREFS.chat.showToolActivity,
      mergeAdjacentTools: DEFAULT_UI_PREFS.chat.mergeAdjacentTools,
      showTimestamps: true,
      wrapCode: 'never',
      suggestedReplies: DEFAULT_UI_PREFS.chat.suggestedReplies,
      closeToTray: false,
      zoomPct: DEFAULT_UI_PREFS.chat.zoomPct,
      pinnedModelIds: DEFAULT_UI_PREFS.chat.pinnedModelIds,
    });
    expect(prefs.chat.contextPolicy).toBeUndefined();
    expect('extraChatKey' in prefs.chat).toBe(false);
  });

  it('preserves chat migrations (wrapCode boolean, chatSchemaVer v2 showReasoning, valid zoomPct) and sanitizes plain-object contextPolicy', () => {
    stubStorage({
      chat: {
        wrapCode: true,
        showReasoning: true,
        zoomPct: 110,
        contextPolicy: {
          thresholdPct: 85,
          keepRecentTurns: 99,
          extraField: 'drop-me',
        },
      },
    });

    const legacy = readStoredUiPrefs();
    expect(legacy.chat.chatSchemaVer).toBe(CURRENT_CHAT_SCHEMA_VER);
    expect(legacy.chat.wrapCode).toBe('always');
    expect(legacy.chat.showReasoning).toBe(false);
    expect(legacy.chat.zoomPct).toBe(110);
    expect(legacy.chat.contextPolicy).toEqual({ thresholdPct: 85 });

    stubStorage({
      chat: {
        chatSchemaVer: CURRENT_CHAT_SCHEMA_VER,
        zoomPct: 90,
        contextPolicy: {
          thresholdPct: 0,
          keepRecentTurns: 5,
        },
      },
    });

    const validPolicy = readStoredUiPrefs();
    expect(validPolicy.chat.zoomPct).toBe(90);
    expect(validPolicy.chat.contextPolicy).toEqual({ thresholdPct: 0, keepRecentTurns: 5 });

    stubStorage({
      chat: {
        chatSchemaVer: CURRENT_CHAT_SCHEMA_VER,
        zoomPct: 120,
        contextPolicy: {
          thresholdPct: 'bad',
          keepRecentTurns: 0,
        },
      },
    });

    const invalidPolicy = readStoredUiPrefs();
    expect(invalidPolicy.chat.zoomPct).toBe(100);
    expect(invalidPolicy.chat.contextPolicy).toBeUndefined();
  });

  it('sanitizes corrupted notification and chat leaves while synchronously honoring ?lang= on hydration', () => {
    stubStorage(
      {
        locale: 'zh',
        notifications: {
          notifSchemaVer: CURRENT_NOTIF_SCHEMA_VER,
          enabled: true,
          notifyApprovals: 'corrupted',
          haptics: 123,
          ntfyServer: { bad: true },
          ntfyTopic: 'osmat-alerts',
          extraNotifKey: 'drop',
        },
        chat: {
          chatSchemaVer: CURRENT_CHAT_SCHEMA_VER,
          runningSend: 42,
          showToolActivity: 'nope',
          showTimestamps: true,
          zoomPct: 999,
          contextPolicy: { thresholdPct: 'bad', keepRecentTurns: 0 },
          extraChatKey: 'drop',
        },
      },
      '?lang=en',
    );

    const hydrated = readStoredUiPrefs();
    expect(hydrated.locale).toBe('en');
    expect(hydrated.notifications.notifyApprovals).toBe(DEFAULT_UI_PREFS.notifications.notifyApprovals);
    expect(hydrated.notifications.haptics).toBe(DEFAULT_UI_PREFS.notifications.haptics);
    expect(hydrated.notifications.ntfyServer).toBe(DEFAULT_UI_PREFS.notifications.ntfyServer);
    expect(hydrated.notifications.ntfyTopic).toBe('osmat-alerts');
    expect('extraNotifKey' in hydrated.notifications).toBe(false);
    expect(getCachedHapticsEnabled()).toBe(DEFAULT_UI_PREFS.notifications.haptics);
    expect(hydrated.chat.runningSend).toBe('queue');
    expect(hydrated.chat.showToolActivity).toBe(DEFAULT_UI_PREFS.chat.showToolActivity);
    expect(hydrated.chat.showTimestamps).toBe(true);
    expect(hydrated.chat.zoomPct).toBe(DEFAULT_UI_PREFS.chat.zoomPct);
    expect(hydrated.chat.contextPolicy).toBeUndefined();
    expect('extraChatKey' in hydrated.chat).toBe(false);

    const withoutQuery = readStoredUiPrefs({ includeQuery: false });
    expect(withoutQuery.locale).toBe('zh');
    expect(withoutQuery.notifications.ntfyTopic).toBe('osmat-alerts');
    expect(withoutQuery.chat.zoomPct).toBe(DEFAULT_UI_PREFS.chat.zoomPct);

    // Malformed JSON payload in storage still falls back to defaults while honoring ?lang=en
    const brokenStorage = createMemoryStorage({
      [UI_PREFS_STORAGE_KEY]: '{"locale":"zh","chat":',
    });
    vi.stubGlobal('window', {
      localStorage: brokenStorage,
      location: { search: '?lang=en' },
      addEventListener: vi.fn(),
    });
    expect(readStoredUiPrefs().locale).toBe('en');
    expect(readStoredUiPrefs({ includeQuery: false }).locale).toBe('zh');
  });
});
