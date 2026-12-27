/**
 * Server-side unit tests for `uiPreferences` schema, range, and URL validation
 * inside `osmat.backup.v1` bundles (`validateConfigBackupBundle`).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import {
  OSMAT_BACKUP_SCHEMA,
  OSMAT_BACKUP_SCHEMA_VERSION,
  REDACTED_SECRET_PLACEHOLDER,
  validateConfigBackupBundle,
} from '../src/config-backup-validation.js';

function makeValidBundle(uiPreferences?: unknown): Record<string, unknown> {
  return {
    $schema: OSMAT_BACKUP_SCHEMA,
    schemaVersion: OSMAT_BACKUP_SCHEMA_VERSION,
    exportedAt: '2026-12-26T00:00:00.000Z',
    serverVersion: '2.11.7',
    secretsIncluded: false,
    settings: {
      startInstruction: '',
      defaultModelId: 'gpt-5',
      defaultHarnessMode: 'omo-guarded',
      defaultExecutionPlane: 'hybrid-auto',
      upstreamBaseUrl: 'https://api.openai.com/v1',
      upstreamApiKey: '',
      modelProfiles: [],
      activeModelProfileId: '',
      agentHubBaseUrl: '',
      agentHubToken: '',
      agentHubCookie: '',
      agentHubCfClientId: '',
      agentHubCfClientSecret: '',
      sidebarPages: ['chat', 'settings'],
      smartPcActiveMute: true,
      fcmEnabled: true,
      notificationsEnabled: true,
      autoApprove: {},
    },
    mcpServers: {},
    commands: [],
    ...(uiPreferences !== undefined ? { uiPreferences } : {}),
  };
}

describe('server config backup uiPreferences validation', () => {
  it('accepts valid osmat.backup.v1 bundles with complete uiPreferences including redacted URLs', () => {
    const res = validateConfigBackupBundle(
      makeValidBundle({
        locale: 'zh',
        surfaceStyle: 'acrylic',
        accent: 'osmanthus',
        paletteVer: 2,
        pureBlack: false,
        textSize: 'default',
        background: {
          mode: 'media',
          preset: 'sunset',
          diyColorA: '#d97757',
          diyColorB: '#e6a94e',
          diyColorC: '#9c6644',
          motionSpeed: 'calm',
          strength: 'medium',
          acrylicBlurPx: 22,
          glassAlpha: 0.72,
          specularPct: 64,
          veilPct: 14,
          glassSchemaVer: 7,
          mediaKind: 'image',
          mediaExternalUrl: `https://cdn.example.test/wall.jpg?token=${REDACTED_SECRET_PLACEHOLDER}`,
          hasStoredBlob: false,
          mediaRevision: '',
        },
        notifications: {
          enabled: true,
          notifSchemaVer: 2,
          notifyApprovals: true,
          notifyReplies: true,
          inAppBanner: true,
          haptics: true,
          fcmEnabled: true,
          agentHubFcmEnabled: false,
          smartPcActiveMute: true,
          ntfyEnabled: true,
          ntfyServer: `https://ntfy.example.test/alerts?auth=${REDACTED_SECRET_PLACEHOLDER}`,
          ntfyTopic: 'osmat-alerts',
          ntfyToken: REDACTED_SECRET_PLACEHOLDER,
        },
        chat: {
          contextPolicy: { thresholdPct: 80, keepRecentTurns: 6 },
          syncDrafts: true,
          runningSend: 'queue',
          showReasoning: false,
          chatSchemaVer: 2,
          showToolActivity: true,
          mergeAdjacentTools: true,
          showTimestamps: false,
          wrapCode: 'auto',
          suggestedReplies: false,
          closeToTray: true,
          zoomPct: 100,
        },
        crossDevice: {
          enablePcControlTools: true,
          enablePhoneControlTools: true,
          allowRemoteDeviceControl: false,
          reuseRunnerForRemoteControl: true,
        },
      }),
    );

    expect(res.ok).toBe(true);
  });

  it('rejects bad glassAlpha, javascript: mediaExternalUrl, and numeric ntfyServer with bilingual issues', () => {
    const res = validateConfigBackupBundle(
      makeValidBundle({
        background: {
          glassAlpha: 'bad-alpha',
          acrylicBlurPx: 99,
          veilPct: -5,
          specularPct: Number.NaN,
          mediaExternalUrl: 'javascript:alert(1)',
        },
        notifications: {
          ntfyServer: 12345,
        },
      }),
    );

    expect(res.ok).toBe(false);
    if (res.ok) return;
    const paths = res.issues.map((i) => i.path);
    expect(paths).toContain('uiPreferences.background.glassAlpha');
    expect(paths).toContain('uiPreferences.background.acrylicBlurPx');
    expect(paths).toContain('uiPreferences.background.veilPct');
    expect(paths).toContain('uiPreferences.background.specularPct');
    expect(paths).toContain('uiPreferences.background.mediaExternalUrl');
    expect(paths).toContain('uiPreferences.notifications.ntfyServer');
    for (const issue of res.issues) {
      expect(issue.code).toBeTruthy();
      expect(issue.message).toBeTruthy();
      expect(issue.messageZh).toBeTruthy();
    }
  });

  it('rejects malformed uiPreferences sections, invalid enums/booleans, and out-of-range contextPolicy', () => {
    const res = validateConfigBackupBundle(
      makeValidBundle({
        locale: 'fr',
        accent: 'neon',
        pureBlack: 'yes',
        background: {
          mode: 'invalid-mode',
          mediaKind: 'audio',
          hasStoredBlob: 'true',
        },
        notifications: {
          ntfyEnabled: 1,
          ntfyServer: 'http://127.0.0.1:3430/ntfy',
        },
        chat: {
          zoomPct: 125,
          wrapCode: 'sometimes',
          showReasoning: 'no',
          contextPolicy: { thresholdPct: 5, keepRecentTurns: 99 },
        },
        crossDevice: 'not-an-object',
      }),
    );

    expect(res.ok).toBe(false);
    if (res.ok) return;
    const paths = new Set(res.issues.map((i) => i.path));
    expect(paths.has('uiPreferences.locale')).toBe(true);
    expect(paths.has('uiPreferences.accent')).toBe(true);
    expect(paths.has('uiPreferences.pureBlack')).toBe(true);
    expect(paths.has('uiPreferences.background.mode')).toBe(true);
    expect(paths.has('uiPreferences.background.mediaKind')).toBe(true);
    expect(paths.has('uiPreferences.background.hasStoredBlob')).toBe(true);
    expect(paths.has('uiPreferences.notifications.ntfyEnabled')).toBe(true);
    expect(paths.has('uiPreferences.notifications.ntfyServer')).toBe(true);
    expect(paths.has('uiPreferences.chat.zoomPct')).toBe(true);
    expect(paths.has('uiPreferences.chat.wrapCode')).toBe(true);
    expect(paths.has('uiPreferences.chat.showReasoning')).toBe(true);
    expect(paths.has('uiPreferences.chat.contextPolicy.thresholdPct')).toBe(true);
    expect(paths.has('uiPreferences.chat.contextPolicy.keepRecentTurns')).toBe(true);
    expect(paths.has('uiPreferences.crossDevice')).toBe(true);
  });
});
