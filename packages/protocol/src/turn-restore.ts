import type { PersistentChatSession } from './v2-product.js';

/**
 * Osmat File Checkpoints & Turn-Level Batch Restore Contracts (`turn-restore.ts`).
 * Zero-dependency protocol types shared by `@osmat/harness`, `@osmat/server`, and `@osmat/web`.
 * Author: Tanner
 */

export interface FileCheckpointRecord {
  checkpointId: string;
  sessionId: string;
  workspacePath?: string;
  /** Originating user turn entry ID in the session timeline (absent on legacy checkpoints). */
  turnId?: string;
  /** Originating timeline entry ID (e.g. tool call entry) that produced this checkpoint. */
  entryId?: string;
  filePath: string;
  existedBefore: boolean;
  /** Absent on legacy checkpoints where deletion and writing an empty file were indistinguishable. */
  existsAfter?: boolean;
  beforeContent: string;
  afterContent: string;
  additions: number;
  deletions: number;
  diffPatch: string;
  diffDeferred?: boolean;
  createdAt: string;
  rolledBack: boolean;
}

export type TurnRestoreMode = 'files' | 'conversation' | 'both';

export interface TurnRestoreRequest {
  mode: TurnRestoreMode;
  preview?: boolean;
  /** Opaque version token returned by preview; verified before mutating disk or session state. */
  previewToken?: string;
}

export interface TurnRestoreConflict {
  checkpointId: string;
  filePath: string;
  reason: string;
}

export interface TurnRestoreFilePreview {
  checkpointId: string;
  filePath: string;
  workspacePath?: string;
  turnId?: string;
  entryId?: string;
  existedBefore: boolean;
  existsAfter?: boolean;
  additions: number;
  deletions: number;
  diffPatch: string;
  createdAt: string;
  rolledBack: boolean;
  conflict?: string;
}

export interface TurnRestoreResponse {
  ok: boolean;
  preview: boolean;
  mode: TurnRestoreMode;
  sessionId: string;
  turnId: string;
  targetLeafId?: string | null;
  /** Opaque version token representing the active branch leaf and matched checkpoint set. */
  previewToken?: string;
  affectedFiles: TurnRestoreFilePreview[];
  checkpointIds: string[];
  conflicts: TurnRestoreConflict[];
  rolledBackIds?: string[];
  skippedIds?: string[];
  session?: PersistentChatSession;
  checkpoints?: FileCheckpointRecord[];
  error?: string;
  message?: string;
}
