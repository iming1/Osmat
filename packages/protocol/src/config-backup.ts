/**
 * Osmat Config Backup Wire Types & Redaction Constant (`config-backup.ts`):
 * - Shared zero-dependency wire contracts for config backup/restore APIs across server and web
 *
 * Author: Tanner
 */

export const REDACTED_SECRET_PLACEHOLDER = '[REDACTED]' as const;

export type ConfigRestoreMode = 'merge' | 'replace';

export interface ConfigBackupValidationIssue {
  code: string;
  path: string;
  message: string;
  messageZh: string;
}

export interface DomainDiffSummary {
  added: number;
  updated: number;
  unchanged: number;
  removed: number;
}

export interface ConfigRestorePreview {
  schemaVersion: number;
  exportedAt: string;
  serverVersion: string;
  secretsIncluded: boolean;
  mode: ConfigRestoreMode;
  dryRun: boolean;
  summary: {
    settingsChangedFields: string[];
    modelProfiles: DomainDiffSummary;
    mcpServers: DomainDiffSummary;
    commands: DomainDiffSummary;
    uiPreferencesIncluded: boolean;
  };
  redactedFields: string[];
  warnings: Array<{ code: string; path?: string; message: string; messageZh: string }>;
}
