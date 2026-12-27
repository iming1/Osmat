/**
 * Osmat Turn-Scoped Checkpoint Preview & Batch Restore (`turn-restore.ts`).
 * - Links timeline turns/entries to `FileCheckpointRecord` snapshots
 * - Supports `files`, `conversation`, and `both` modes + non-mutating `preview: true`
 * - Unwinds multi-edit chains in strict reverse chronological order with post-change conflict detection
 * Author: Tanner
 */
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type {
  FileCheckpointRecord,
  PersistentChatSession,
  SessionTreeEntry,
  TurnRestoreConflict,
  TurnRestoreFilePreview,
  TurnRestoreMode,
  TurnRestoreResponse,
} from '@osmat/protocol';
import { projectActiveBranchEntries, resolveBranchParentIdForEntry } from '@osmat/protocol';
import type { PersistedCheckpointRecord } from './product-store-io.js';
import { getOrCreateWorkspaceOps } from './routes-product-runtime.js';
import { resolveStrictRegisteredWorkspace, type OsmatProductRouteOptions } from './routes-product.js';
import { readJsonBody, sendJson } from './routes-v2.js';
import type { OsmatHubStore } from './store.js';
import type { NodeWorkspaceOperations } from './workspace-ops.js';

const CONFLICT_MESSAGE = 'File changed since this checkpoint. Review the current file before rolling back.';
const STALE_PREVIEW_MESSAGE = 'Session branch or checkpoints changed since preview. Please refresh the preview before restoring.';
const toLf = (text: string): string => (text.includes('\r') ? text.replace(/\r\n/g, '\n').replace(/\r/g, '\n') : text);

function computePreviewToken(
  session: PersistentChatSession,
  target: ResolvedTurnTarget,
  checkpointIds: string[],
): string {
  return createHash('sha256')
    .update(JSON.stringify({
      sessionId: session.sessionId,
      turnId: target.targetEntry.id,
      activeLeafId: session.activeLeafId ?? null,
      targetLeafId: target.targetLeafId ?? null,
      checkpointIds,
    }))
    .digest('hex')
    .slice(0, 32);
}

export interface ResolvedTurnTarget {
  targetEntry: SessionTreeEntry;
  targetLeafId: string | null;
  affectedEntryIds: Set<string>;
}

export function resolveTurnRestoreTarget(
  session: PersistentChatSession,
  turnId: string,
): ResolvedTurnTarget | null {
  const cleanTurnId = turnId.trim();
  if (!cleanTurnId) return null;
  const activeBranch = projectActiveBranchEntries(session.entries, session.activeLeafId);
  const branchIdx = activeBranch.findIndex((e) => e.id === cleanTurnId);
  if (branchIdx !== -1) {
    const targetEntry = activeBranch[branchIdx]!;
    const isUserTurn = targetEntry.kind === 'user';
    const targetLeafId = isUserTurn ? resolveBranchParentIdForEntry(session.entries, targetEntry.id, session.activeLeafId) : targetEntry.id;
    const startIdx = isUserTurn ? branchIdx : branchIdx + 1;
    const affectedEntryIds = new Set<string>();
    for (let i = startIdx; i < activeBranch.length; i += 1) {
      affectedEntryIds.add(activeBranch[i]!.id);
    }
    return { targetEntry, targetLeafId, affectedEntryIds };
  }

  const targetEntry = session.entries.find((e) => e.id === cleanTurnId);
  if (!targetEntry) return null;
  const isUserTurn = targetEntry.kind === 'user';
  const targetLeafId = isUserTurn ? resolveBranchParentIdForEntry(session.entries, targetEntry.id, session.activeLeafId) : targetEntry.id;
  const affectedEntryIds = new Set<string>();
  if (isUserTurn) affectedEntryIds.add(targetEntry.id);
  const childrenByParent = new Map<string, string[]>();
  for (const entry of session.entries) {
    if (!entry.parentId) continue;
    const list = childrenByParent.get(entry.parentId) ?? [];
    list.push(entry.id);
    childrenByParent.set(entry.parentId, list);
  }
  const queue = [...(childrenByParent.get(targetEntry.id) ?? [])];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (affectedEntryIds.has(id)) continue;
    affectedEntryIds.add(id);
    const next = childrenByParent.get(id);
    if (next) queue.push(...next);
  }
  return { targetEntry, targetLeafId, affectedEntryIds };
}

function parseRestoreMode(raw: unknown): TurnRestoreMode | null {
  if (raw === 'files' || raw === 'conversation' || raw === 'both') return raw;
  return null;
}

interface SimulatedFileState {
  exists: boolean;
  content: string;
  conflicted: boolean;
}

interface InspectedCheckpointItem {
  meta: FileCheckpointRecord;
  workspace?: NodeWorkspaceOperations;
  preview: TurnRestoreFilePreview;
  conflict?: TurnRestoreConflict;
}

async function inspectTurnCheckpoints(
  session: PersistentChatSession,
  matched: FileCheckpointRecord[],
  options: OsmatProductRouteOptions,
): Promise<{ items: InspectedCheckpointItem[]; conflicts: TurnRestoreConflict[] }> {
  const { productStore, workspace } = options;
  const items: InspectedCheckpointItem[] = [];
  const conflicts: TurnRestoreConflict[] = [];
  const simulatedByFile = new Map<string, SimulatedFileState>();

  for (const meta of matched) {
    const preview: TurnRestoreFilePreview = {
      checkpointId: meta.checkpointId,
      filePath: meta.filePath,
      ...(meta.workspacePath ? { workspacePath: meta.workspacePath } : {}),
      ...(meta.turnId ? { turnId: meta.turnId } : {}),
      ...(meta.entryId ? { entryId: meta.entryId } : {}),
      existedBefore: meta.existedBefore,
      ...(meta.existsAfter !== undefined ? { existsAfter: meta.existsAfter } : {}),
      additions: meta.additions,
      deletions: meta.deletions,
      diffPatch: meta.diffPatch,
      createdAt: meta.createdAt,
      rolledBack: meta.rolledBack,
    };

    const fail = (reason: string): void => {
      preview.conflict = reason;
      const conflict: TurnRestoreConflict = { checkpointId: meta.checkpointId, filePath: meta.filePath, reason };
      conflicts.push(conflict);
      items.push({ meta, preview, conflict });
    };

    const cpWsRoot = meta.workspacePath ?? session.workspacePath;
    let resolvedRoot = workspace.rootDir;
    if (cpWsRoot?.trim()) {
      const regRoot = resolveStrictRegisteredWorkspace(cpWsRoot, options);
      if (!regRoot) {
        fail('Checkpoint workspace is not registered.');
        continue;
      }
      resolvedRoot = regRoot;
    }

    if ((meta as { truncated?: boolean }).truncated === true) {
      fail(`Checkpoint "${meta.checkpointId}" exceeded 8 MiB capture limit and cannot be rolled back.`);
      continue;
    }
    if ((meta as PersistedCheckpointRecord).blobCorrupt === true) {
      fail(`Checkpoint "${meta.checkpointId}" has a missing or corrupt externalized blob; workspace restore aborted.`);
      continue;
    }

    let full: FileCheckpointRecord | undefined;
    try {
      full = productStore.getCheckpoint(meta.checkpointId);
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
      continue;
    }
    if (!full) {
      fail(`Checkpoint "${meta.checkpointId}" not found.`);
      continue;
    }

    const targetWorkspace = getOrCreateWorkspaceOps(resolvedRoot, workspace, productStore.dataDir);
    const fileKey = `${resolvedRoot}::${meta.filePath.replace(/\\/g, '/')}`;
    const prevSim = simulatedByFile.get(fileKey);

    if (prevSim) {
      if (prevSim.conflicted) {
        fail(CONFLICT_MESSAGE);
        continue;
      }
      const missingWhenExpected = !prevSim.exists && (!full.existedBefore || full.existsAfter === true || full.afterContent !== '');
      const presentWhenDeleted = prevSim.exists && full.existsAfter === false;
      const contentMismatch = prevSim.exists && prevSim.content !== toLf(full.afterContent);
      if (missingWhenExpected || presentWhenDeleted || contentMismatch) {
        simulatedByFile.set(fileKey, { exists: false, content: '', conflicted: true });
        fail(CONFLICT_MESSAGE);
        continue;
      }
      simulatedByFile.set(fileKey, {
        exists: full.existedBefore,
        content: full.existedBefore ? toLf(full.beforeContent) : '',
        conflicted: false,
      });
      items.push({ meta, workspace: targetWorkspace, preview });
      continue;
    }

    const check = await targetWorkspace.inspectCheckpointConflict(full);
    if (!check.ok) {
      const reason = check.error ?? CONFLICT_MESSAGE;
      simulatedByFile.set(fileKey, { exists: false, content: '', conflicted: true });
      fail(reason);
      continue;
    }
    simulatedByFile.set(fileKey, {
      exists: full.existedBefore,
      content: full.existedBefore ? toLf(full.beforeContent) : '',
      conflicted: false,
    });
    items.push({ meta, workspace: targetWorkspace, preview });
  }

  return { items, conflicts };
}

export async function handleTurnRestoreRoute(
  req: IncomingMessage,
  res: ServerResponse,
  sessionId: string,
  turnId: string,
  store: OsmatHubStore,
  options: OsmatProductRouteOptions,
  invalidateSessionCache: (sid: string) => void,
): Promise<boolean> {
  const { productStore } = options;
  const session = productStore.getSession(sessionId);
  if (!session) {
    sendJson(res, 404, { ok: false, error: 'not_found', message: `Session "${sessionId}" not found.` });
    return true;
  }

  const body = await readJsonBody(req);
  const mode = parseRestoreMode(body.mode ?? 'both');
  if (!mode) {
    sendJson(res, 400, { ok: false, error: 'invalid_mode', message: 'mode must be "files", "conversation", or "both".' });
    return true;
  }
  const preview = body.preview === true;

  if (!preview && productStore.getActiveRun(session.sessionId)) {
    sendJson(res, 409, {
      ok: false,
      error: 'run_active',
      message: 'Cannot restore while a run is actively streaming on this session.',
    });
    return true;
  }

  const target = resolveTurnRestoreTarget(session, turnId);
  if (!target) {
    sendJson(res, 404, { ok: false, error: 'turn_not_found', message: `Turn "${turnId}" not found in session "${sessionId}".` });
    return true;
  }

  // `listCheckpoints` returns newest-first (strict reverse chronological order).
  const sessionCheckpoints = productStore.listCheckpoints(session.sessionId);
  const matched: FileCheckpointRecord[] = [];
  const skippedIds: string[] = [];
  for (const cp of sessionCheckpoints) {
    const linkedByTurn = typeof cp.turnId === 'string' && cp.turnId.length > 0 && target.affectedEntryIds.has(cp.turnId);
    const linkedByEntry = typeof cp.entryId === 'string' && cp.entryId.length > 0 && target.affectedEntryIds.has(cp.entryId);
    if (!linkedByTurn && !linkedByEntry) continue;
    if (cp.rolledBack) {
      skippedIds.push(cp.checkpointId);
      continue;
    }
    matched.push(cp);
  }

  const checkpointIds = matched.map((cp) => cp.checkpointId);
  const previewToken = computePreviewToken(session, target, checkpointIds);

  if (!preview && body.previewToken !== undefined) {
    if (typeof body.previewToken !== 'string' || body.previewToken !== previewToken) {
      const payload: TurnRestoreResponse = {
        ok: false,
        preview: false,
        mode,
        sessionId: session.sessionId,
        turnId: target.targetEntry.id,
        targetLeafId: target.targetLeafId,
        previewToken,
        affectedFiles: [],
        checkpointIds,
        conflicts: [],
        ...(skippedIds.length > 0 ? { skippedIds } : {}),
        error: 'stale_preview',
        message: STALE_PREVIEW_MESSAGE,
      };
      sendJson(res, 409, payload);
      return true;
    }
  }

  const inspection = await inspectTurnCheckpoints(session, matched, options);
  const affectedFiles = inspection.items.map((item) => item.preview);

  if (preview) {
    const payload: TurnRestoreResponse = {
      ok: true,
      preview: true,
      mode,
      sessionId: session.sessionId,
      turnId: target.targetEntry.id,
      targetLeafId: target.targetLeafId,
      previewToken,
      affectedFiles,
      checkpointIds,
      conflicts: inspection.conflicts,
      ...(skippedIds.length > 0 ? { skippedIds } : {}),
    };
    sendJson(res, 200, payload);
    return true;
  }

  const restoreFiles = mode === 'files' || mode === 'both';
  const restoreConversation = mode === 'conversation' || mode === 'both';

  if (restoreFiles && inspection.conflicts.length > 0) {
    const first = inspection.conflicts[0]!;
    const payload: TurnRestoreResponse = {
      ok: false,
      preview: false,
      mode,
      sessionId: session.sessionId,
      turnId: target.targetEntry.id,
      targetLeafId: target.targetLeafId,
      affectedFiles,
      checkpointIds,
      conflicts: inspection.conflicts,
      ...(skippedIds.length > 0 ? { skippedIds } : {}),
      error: 'restore_conflict',
      message: `${first.filePath}: ${first.reason}`,
    };
    sendJson(res, 409, payload);
    return true;
  }

  const rolledBackIds: string[] = [];
  const runtimeConflicts: TurnRestoreConflict[] = [];

  if (restoreFiles) {
    const abortedFiles = new Set<string>();
    for (const item of inspection.items) {
      const fileKey = `${item.workspace?.rootDir ?? ''}::${item.meta.filePath.replace(/\\/g, '/')}`;
      if (abortedFiles.has(fileKey) || !item.workspace) {
        runtimeConflicts.push({ checkpointId: item.meta.checkpointId, filePath: item.meta.filePath, reason: CONFLICT_MESSAGE });
        continue;
      }
      const outcome = await productStore.rollbackCheckpoint(item.meta.checkpointId, item.workspace);
      if (!outcome.ok || !outcome.checkpoint) {
        abortedFiles.add(fileKey);
        runtimeConflicts.push({
          checkpointId: item.meta.checkpointId,
          filePath: item.meta.filePath,
          reason: outcome.error ?? CONFLICT_MESSAGE,
        });
        continue;
      }
      rolledBackIds.push(outcome.checkpoint.checkpointId);
      store.publishEvent('checkpoint.rolled_back', {
        checkpointId: outcome.checkpoint.checkpointId,
        filePath: outcome.checkpoint.filePath,
        turnId: target.targetEntry.id,
      });
    }
    if (runtimeConflicts.length > 0) {
      const first = runtimeConflicts[0]!;
      const payload: TurnRestoreResponse = {
        ok: false,
        preview: false,
        mode,
        sessionId: session.sessionId,
        turnId: target.targetEntry.id,
        targetLeafId: target.targetLeafId,
        affectedFiles,
        checkpointIds,
        conflicts: runtimeConflicts,
        rolledBackIds,
        ...(skippedIds.length > 0 ? { skippedIds } : {}),
        checkpoints: productStore.listCheckpoints(session.sessionId),
        error: 'restore_conflict',
        message: `${first.filePath}: ${first.reason}`,
      };
      sendJson(res, 409, payload);
      return true;
    }
  }

  let updatedSession: PersistentChatSession | undefined = session;
  if (restoreConversation) {
    updatedSession = productStore.updateSession(session.sessionId, { activeLeafId: target.targetLeafId });
    invalidateSessionCache(session.sessionId);
  }

  const payload: TurnRestoreResponse = {
    ok: true,
    preview: false,
    mode,
    sessionId: session.sessionId,
    turnId: target.targetEntry.id,
    targetLeafId: target.targetLeafId,
    previewToken,
    affectedFiles,
    checkpointIds,
    conflicts: [],
    rolledBackIds,
    ...(skippedIds.length > 0 ? { skippedIds } : {}),
    session: updatedSession ?? productStore.getSession(session.sessionId),
    checkpoints: productStore.listCheckpoints(session.sessionId),
  };
  sendJson(res, 200, payload);
  return true;
}
