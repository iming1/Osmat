/**
 * Worktree Creation, Targeted Prune-on-Stale-Error Retry, and Failure Rollback Helpers (`worktree-create-helpers.ts`).
 * Author: Tanner
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { WorktreeSlotRecord } from '@osmat/protocol';
import {
  execGit,
  removeWorktreeDirectory,
  sanitizeBranchSlug,
  tryLinkNodeModules,
  type GitExecResult,
} from './worktree-git-helpers.js';
import { copyGitIgnoredWorktreeIncludes } from './worktree-include-guard.js';

export interface CreateWorktreeSlotInput {
  repoPath: string;
  taskTitle: string;
  intentSummary?: string;
  baseBranch?: string;
  ownerRunId?: string;
  ownerSessionId?: string;
  agentId?: string;
  linkNodeModules?: boolean;
}

interface PreparedWorktreeSlotTarget {
  baseBranch: string;
  slotId: string;
  taskTitle: string;
  intentSummary: string;
  branchName: string;
  worktreePath: string;
}

const STALE_WORKTREE_ADD_ERROR_RE =
  /already registered worktree|missing but already registered|gitdir file points to non-existent|use '[^']*prune'|\bworktree prune\b|\bprunable\b/i;

function isStaleWorktreeAddError(output: string): boolean {
  return STALE_WORKTREE_ADD_ERROR_RE.test(output);
}

export interface AddWorktreeBranchResult extends GitExecResult {
  createdBranchCommit?: string;
}

async function resolveGitRefCommit(mainRepoPath: string, ref: string): Promise<string | null> {
  const res = await execGit(mainRepoPath, ['rev-parse', '--verify', '--quiet', ref]);
  if (!res.ok) return null;
  const sha = res.stdout.trim();
  return sha || null;
}

async function deleteCreatedBranchIfUnchanged(
  mainRepoPath: string,
  branchName: string,
  expectedCommit: string | null | undefined,
): Promise<void> {
  if (!branchName.startsWith('osmat/slot/') || !expectedCommit) return;
  const currentCommit = await resolveGitRefCommit(mainRepoPath, `refs/heads/${branchName}`);
  if (currentCommit !== expectedCommit) return;
  await execGit(mainRepoPath, ['branch', '-D', branchName]);
}

export async function addWorktreeBranchWithPruneRetry(
  mainRepoPath: string,
  branchName: string,
  worktreePath: string,
  baseBranch: string,
): Promise<AddWorktreeBranchResult> {
  const preExistingCommit = await resolveGitRefCommit(mainRepoPath, `refs/heads/${branchName}`);
  const expectedBaseCommit = await resolveGitRefCommit(mainRepoPath, `${baseBranch}^{commit}`);
  const addArgs = ['worktree', 'add', '-b', branchName, worktreePath, baseBranch];
  const first = await execGit(mainRepoPath, addArgs);
  if (first.ok) {
    return expectedBaseCommit ? { ...first, createdBranchCommit: expectedBaseCommit } : first;
  }
  if (!isStaleWorktreeAddError(`${first.stderr}\n${first.stdout}`)) return first;
  await execGit(mainRepoPath, ['worktree', 'prune']);
  if (!preExistingCommit) {
    await deleteCreatedBranchIfUnchanged(mainRepoPath, branchName, expectedBaseCommit);
  }
  const retried = await execGit(mainRepoPath, addArgs);
  if (retried.ok && expectedBaseCommit) {
    return { ...retried, createdBranchCommit: expectedBaseCommit };
  }
  return retried;
}

export async function rollbackCreatedWorktree(opts: {
  mainRepoPath: string;
  worktreesRoot: string;
  worktreePath: string;
  branchName: string;
  expectedBranchCommit?: string;
}): Promise<void> {
  try {
    await removeWorktreeDirectory(opts.mainRepoPath, opts.worktreesRoot, opts.worktreePath);
  } catch { /* best effort directory teardown */ }

  if (opts.mainRepoPath && existsSync(opts.mainRepoPath)) {
    try {
      await execGit(opts.mainRepoPath, ['worktree', 'prune']);
    } catch { /* best effort prune */ }
    try {
      await deleteCreatedBranchIfUnchanged(opts.mainRepoPath, opts.branchName, opts.expectedBranchCommit);
    } catch { /* best effort branch cleanup */ }
  }
}

export async function prepareWorktreeSlotTarget(
  repoRoot: string,
  repoKey: string,
  worktreesRoot: string,
  headCommit: string,
  input: CreateWorktreeSlotInput,
): Promise<PreparedWorktreeSlotTarget> {
  let baseBranch = input.baseBranch?.trim() || '';
  if (!baseBranch) {
    const br = await execGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
    baseBranch = br.ok ? br.stdout.trim() : 'HEAD';
    if (!baseBranch || baseBranch === 'HEAD') baseBranch = headCommit;
  }
  const shortId = randomUUID().replace(/-/g, '').slice(0, 8);
  const slotId = `slot_${shortId}`;
  const taskTitle = input.taskTitle.trim().slice(0, 120) || 'Parallel Task';
  const intentSummary = (input.intentSummary ?? taskTitle).trim().slice(0, 320);
  const branchName = `osmat/slot/${sanitizeBranchSlug(taskTitle)}-${shortId}`;
  const repoWorktreeContainer = join(worktreesRoot, repoKey);
  mkdirSync(repoWorktreeContainer, { recursive: true });
  const worktreePath = join(repoWorktreeContainer, slotId);
  return { baseBranch, slotId, taskTitle, intentSummary, branchName, worktreePath };
}

export async function buildCreatedWorktreeSlotRecord(
  repoRoot: string,
  repoKey: string,
  target: PreparedWorktreeSlotTarget,
  input: CreateWorktreeSlotInput,
  portOffset: number,
): Promise<WorktreeSlotRecord> {
  const copiedIncludes = await copyGitIgnoredWorktreeIncludes(repoRoot, target.worktreePath);
  const linkedNodeModules =
    input.linkNodeModules === false ? false : tryLinkNodeModules(repoRoot, target.worktreePath);
  const nowIso = new Date().toISOString();
  return {
    slotId: target.slotId,
    repoKey,
    mainRepoPath: repoRoot,
    worktreePath: target.worktreePath,
    branchName: target.branchName,
    baseBranch: target.baseBranch,
    taskTitle: target.taskTitle,
    intentSummary: target.intentSummary,
    ...(input.ownerRunId ? { ownerRunId: input.ownerRunId } : {}),
    ...(input.ownerSessionId ? { ownerSessionId: input.ownerSessionId } : {}),
    ...(input.agentId ? { agentId: input.agentId } : {}),
    status: 'active',
    portOffset,
    linkedNodeModules,
    copiedIncludes,
    changedFiles: [],
    additions: 0,
    deletions: 0,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}
