/**
 * Osmat — Unit tests for shared config backup wire exports (`config-backup.ts`).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import {
  hasRedactedPlaceholder,
  isPlainRecord,
  REDACTED_SECRET_PLACEHOLDER,
  redactUrlSecrets,
  resolveRedactedUrl,
  SENSITIVE_KEY_RE,
  SENSITIVE_VALUE_RE,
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

describe('@osmat/protocol config-backup URL redaction & merge restore', () => {
  it('matches sensitive keys and values without false positives on benign inputs', () => {
    expect(SENSITIVE_KEY_RE.test('api_key')).toBe(true);
    expect(SENSITIVE_KEY_RE.test('x-auth-token')).toBe(true);
    expect(SENSITIVE_KEY_RE.test('sig')).toBe(true);
    expect(SENSITIVE_KEY_RE.test('x_sig_v2')).toBe(true);
    expect(SENSITIVE_KEY_RE.test('design')).toBe(false);
    expect(SENSITIVE_KEY_RE.test('theme')).toBe(false);

    expect(SENSITIVE_VALUE_RE.test('Bearer tok_123456')).toBe(true);
    expect(SENSITIVE_VALUE_RE.test('sk-1234567890')).toBe(true);
    expect(SENSITIVE_VALUE_RE.test('ghp_1234567890')).toBe(true);
    expect(SENSITIVE_VALUE_RE.test('AIzaSyA1234567890abcd')).toBe(true);
    expect(SENSITIVE_VALUE_RE.test('https://example.com/v1')).toBe(false);
  });

  it('detects literal and percent-encoded redacted placeholders', () => {
    expect(hasRedactedPlaceholder('[REDACTED]')).toBe(true);
    expect(hasRedactedPlaceholder('https://example.com/?token=[REDACTED]')).toBe(true);
    expect(hasRedactedPlaceholder('https://%5BREDACTED%5D@example.com/')).toBe(true);
    expect(hasRedactedPlaceholder('https://%5bredacted%5d@example.com/')).toBe(true);
    expect(hasRedactedPlaceholder('https://example.com/?token=live-secret')).toBe(false);
  });

  it('redacts basic-auth userinfo, sensitive query params, and key-value hash params', () => {
    const raw = 'https://alice:s3cr3t@example.com/v1/api?mode=fast&token=abc123&payload=sk-1234567890#access_token=hashsecret&tab=2';
    expect(redactUrlSecrets(raw, true)).toBe(raw);
    expect(redactUrlSecrets('   ', false)).toBe('   ');

    const clean = 'https://example.com/v1/api?mode=fast#overview';
    expect(redactUrlSecrets(clean, false)).toBe(clean);

    const redacted = redactUrlSecrets(raw, false);
    expect(redacted).toBe(
      'https://[REDACTED]:[REDACTED]@example.com/v1/api?mode=fast&token=[REDACTED]&payload=[REDACTED]#access_token=[REDACTED]&tab=2',
    );
  });

  it('falls back safely when redacting malformed URLs', () => {
    expect(redactUrlSecrets('sk-1234567890abcdef', false)).toBe('[REDACTED]');
    expect(redactUrlSecrets('not a valid url?api_key=secret123&page=2&raw=ghp_12345678', false)).toBe(
      'not a valid url?api_key=[REDACTED]&page=2&raw=[REDACTED]',
    );
    expect(redactUrlSecrets('not a valid url?page=2', false)).toBe('not a valid url?page=2');
  });

  it('passes through URLs without placeholders in resolveRedactedUrl', () => {
    const plain = 'https://example.com/v1?mode=fast';
    expect(resolveRedactedUrl(plain, undefined, 'replace')).toEqual({
      ok: true,
      value: plain,
      hadRedacted: false,
    });
  });

  it('restores redacted userinfo, query params, and hash params only in merge mode with matching origin and pathname', () => {
    const existing =
      'https://alice:s3cr3t@example.com/v1/api?token=first&token=second&mode=old#access_token=hashval&tab=1';
    const incoming =
      'https://[REDACTED]:[REDACTED]@example.com/v1/api?token=[REDACTED]&token=[REDACTED]&mode=new#access_token=[REDACTED]&tab=2';

    expect(resolveRedactedUrl(incoming, existing, 'merge')).toEqual({
      ok: true,
      value: 'https://alice:s3cr3t@example.com/v1/api?token=first&token=second&mode=new#access_token=hashval&tab=2',
      hadRedacted: true,
    });

    // Rejects replace mode, missing existing URL, malformed URLs, and origin/pathname mismatches
    expect(resolveRedactedUrl(incoming, existing, 'replace')).toEqual({ ok: false, hadRedacted: true });
    expect(resolveRedactedUrl(incoming, undefined, 'merge')).toEqual({ ok: false, hadRedacted: true });
    expect(resolveRedactedUrl('bad-url?token=[REDACTED]', existing, 'merge')).toEqual({ ok: false, hadRedacted: true });
    expect(resolveRedactedUrl(incoming, 'https://other.example.com/v1/api?token=first', 'merge')).toEqual({
      ok: false,
      hadRedacted: true,
    });
    expect(resolveRedactedUrl(incoming, 'https://alice:s3cr3t@example.com/v2/api?token=first', 'merge')).toEqual({
      ok: false,
      hadRedacted: true,
    });
  });

  it('rejects merge restore when existing secret is missing, redacted, or placeholder is partial/unstructured', () => {
    // Missing existing password
    expect(
      resolveRedactedUrl('https://alice:[REDACTED]@example.com/v1', 'https://alice@example.com/v1', 'merge'),
    ).toEqual({ ok: false, hadRedacted: true });

    // Existing secret itself is redacted
    expect(
      resolveRedactedUrl(
        'https://example.com/v1?token=[REDACTED]',
        'https://example.com/v1?token=[REDACTED]',
        'merge',
      ),
    ).toEqual({ ok: false, hadRedacted: true });

    // Partial placeholder inside query param value
    expect(
      resolveRedactedUrl(
        'https://example.com/v1?token=prefix-[REDACTED]',
        'https://example.com/v1?token=real-secret',
        'merge',
      ),
    ).toEqual({ ok: false, hadRedacted: true });

    // Unstructured hash containing placeholder
    expect(
      resolveRedactedUrl('https://example.com/v1#[REDACTED]', 'https://example.com/v1#real', 'merge'),
    ).toEqual({ ok: false, hadRedacted: true });
  });
});
