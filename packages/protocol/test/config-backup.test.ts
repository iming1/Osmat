/**
 * Osmat — Unit tests for shared config backup wire exports (`config-backup.ts`).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import {
  isPlainRecord,
  REDACTED_SECRET_PLACEHOLDER,
  type ConfigBackupValidationIssue,
  type ConfigRestoreMode,
  type ConfigRestorePreview,
  type DomainDiffSummary,
} from '@osmat/protocol';

describe('@osmat/protocol config-backup exports', () => {
  it('exports REDACTED_SECRET_PLACEHOLDER and isPlainRecord cleanly from @osmat/protocol', () => {
    expect(REDACTED_SECRET_PLACEHOLDER).toBe('[REDACTED]');
    expect(isPlainRecord({})).toBe(true);
    expect(isPlainRecord({ mode: 'merge' })).toBe(true);
    expect(isPlainRecord(null)).toBe(false);
    expect(isPlainRecord(undefined)).toBe(false);
    expect(isPlainRecord([])).toBe(false);
    expect(isPlainRecord('[REDACTED]')).toBe(false);
  });

  it('exposes compatible config backup wire types for server and web callers', () => {
    const mode: ConfigRestoreMode = 'merge';
    const diff: DomainDiffSummary = { added: 1, updated: 0, unchanged: 2, removed: 0 };
    const issue: ConfigBackupValidationIssue = {
      code: 'INVALID_BUNDLE_ROOT',
      path: '$',
      message: 'Backup file root must be a JSON object.',
      messageZh: '备份文件根节点必须是 JSON 对象。',
    };
    const preview: ConfigRestorePreview = {
      schemaVersion: 1,
      exportedAt: '2026-12-26T00:00:00.000Z',
      serverVersion: '2.11.7',
      secretsIncluded: false,
      mode,
      dryRun: true,
      summary: {
        settingsChangedFields: ['defaultModelId'],
        modelProfiles: diff,
        mcpServers: diff,
        commands: diff,
        uiPreferencesIncluded: true,
      },
      redactedFields: ['settings.upstreamApiKey'],
      warnings: [{ code: 'REDACTED', message: 'Secrets redacted.', messageZh: '凭据已脱敏。' }],
    };

    expect(issue.code).toBe('INVALID_BUNDLE_ROOT');
    expect(preview.mode).toBe('merge');
    expect(preview.summary.modelProfiles.added).toBe(1);
  });
});
