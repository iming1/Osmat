/**
 * Gitignore & Managed-Local-Path Guards for Worktree Includes (`worktree-include-guard.ts`).
 * - Ensures worktree include files (`.env`, `.env.local`, `.worktreeinclude`) are only copied when Git ignores them
 * - Excludes slot-managed local paths (linked `node_modules` and `slot.copiedIncludes`) from dirty probes and staging
 * Author: Tanner
 */
import { realpathSync } from 'node:fs';
import type { WorktreeSlotRecord } from '@osmat/protocol';
import { normalizeCollabRelPath } from '@osmat/harness';
import {
  copyWorktreeIncludes,
  execGit,
  readWorktreeIncludeCandidates,
} from './worktree-git-helpers.js';

function normalizePathKey(raw: string): string {
  const normalized = normalizeCollabRelPath(raw);
  if (!normalized) return '';
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export async function copyGitIgnoredWorktreeIncludes(
  mainRepoPath: string,
  worktreePath: string,
): Promise<string[]> {
  let realMainRepo: string;
  try {
    realMainRepo = realpathSync.native(mainRepoPath);
  } catch {
    return [];
  }

  const candidates = readWorktreeIncludeCandidates(realMainRepo);
  if (candidates.length === 0) return [];

  const check = await execGit(realMainRepo, [
    '-c',
    'core.quotePath=false',
    'check-ignore',
    '--no-index',
    '--',
    ...candidates,
  ]);
  if (!check.ok) {
    // Exit code 1 means none of the candidates are ignored; any other non-zero exit is an error.
    // Fail closed so unignored secrets are never copied into worktrees.
    return [];
  }

  const allowedRelPaths = new Set<string>();
  for (const line of check.stdout.split(/\r?\n/)) {
    const clean = normalizeCollabRelPath(line);
    if (clean) allowedRelPaths.add(clean);
  }
  if (allowedRelPaths.size === 0) return [];

  return copyWorktreeIncludes(realMainRepo, worktreePath, { allowedRelPaths });
}

export function isSlotManagedLocalPath(
  slot: Pick<WorktreeSlotRecord, 'linkedNodeModules' | 'copiedIncludes'>,
  relPath: string,
): boolean {
  const targetKey = normalizePathKey(relPath);
  if (!targetKey) return false;
  if (slot.linkedNodeModules && (targetKey === 'node_modules' || targetKey.startsWith('node_modules/'))) {
    return true;
  }
  for (const inc of slot.copiedIncludes) {
    const incKey = normalizePathKey(inc);
    if (incKey && incKey === targetKey) return true;
  }
  return false;
}
