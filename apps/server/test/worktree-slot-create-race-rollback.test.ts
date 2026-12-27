/**
 * Regression tests for WorktreeSlotManager.createSlot per-repo serialization,
 * targeted prune-on-stale-error retry, and post-add failure rollback cleanup.
 * Author: Tanner
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RepoArbiter, resolveCanonicalRepoIdentity } from '../src/repo-arbiter.js';
import { addWorktreeBranchWithPruneRetry } from '../src/worktree-create-helpers.js';
import { WorktreeSlotManager } from '../src/worktree-slot-manager.js';

const tempDirs: string[] = [];
const closables: Array<{ close: () => void | Promise<void> }> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(): string {
  const repo = makeTempDir('osmat-slot-create-repo-');
  const git = (args: string[]) => execFileSync('git', args, { cwd: repo, windowsHide: true, stdio: 'pipe' });
  git(['init']);
  git(['config', 'user.email', 'test@osmat.dev']);
  git(['config', 'user.name', 'Osmat Test']);
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src', 'app.ts'), 'export const version = 1;\n', 'utf8');
  writeFileSync(join(repo, 'package.json'), '{"name":"slot-create-test"}\n', 'utf8');
  git(['add', '.']);
  git(['commit', '-m', 'init']);
  return repo;
}

afterEach(async () => {
  for (const c of closables.splice(0)) await c.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('WorktreeSlotManager.createSlot serialization, prune-retry, and rollback', () => {
  it('serializes parallel createSlot calls per repo with zero Git lock failures and distinct portOffsets', async () => {
    const repo = initGitRepo();
    const { repoKey } = resolveCanonicalRepoIdentity(repo);
    const arbiter = new RepoArbiter();
    const worktreesRoot = makeTempDir('osmat-slot-parallel-wt-');
    const mgr = new WorktreeSlotManager({ arbiter, worktreesRoot });
    closables.push(arbiter, mgr);

    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        mgr.createSlot({
          repoPath: repo,
          taskTitle: `Parallel Task ${i + 1}`,
          ownerRunId: `run-parallel-${i + 1}`,
        }),
      ),
    );

    expect(results.every((r) => r.ok && r.slot)).toBe(true);
    const slots = results.map((r) => r.slot!);
    const offsets = slots.map((s) => s.portOffset).sort((a, b) => a - b);
    expect(offsets).toEqual([10, 20, 30, 40, 50, 60]);
    for (const slot of slots) {
      expect(existsSync(slot.worktreePath)).toBe(true);
      expect(existsSync(join(slot.worktreePath, '.git'))).toBe(true);
      expect(arbiter.getLease(slot.ownerRunId!)).toBeTruthy();
    }
    expect(mgr.listSlots(repoKey, false)).toHaveLength(6);
  });

  it('prunes and retries once in addWorktreeBranchWithPruneRetry only on stale worktree metadata errors', async () => {
    const repo = initGitRepo();
    const git = (args: string[]) =>
      execFileSync('git', args, { cwd: repo, windowsHide: true, stdio: 'pipe', encoding: 'utf8' });
    const wtRoot = makeTempDir('osmat-slot-prune-retry-');
    const stalePath = join(wtRoot, 'slot_stale');

    // Create a worktree then delete its directory without pruning to leave stale Git registration metadata
    git(['worktree', 'add', '-b', 'osmat/slot/stale-old', stalePath, 'HEAD']);
    rmSync(stalePath, { recursive: true, force: true });
    expect(git(['worktree', 'list', '--porcelain'])).toContain('prunable');

    const recovered = await addWorktreeBranchWithPruneRetry(repo, 'osmat/slot/stale-new', stalePath, 'HEAD');
    expect(recovered.ok).toBe(true);
    expect(existsSync(join(stalePath, '.git'))).toBe(true);

    const invalidRef = await addWorktreeBranchWithPruneRetry(
      repo,
      'osmat/slot/bad-ref',
      join(wtRoot, 'slot_bad_ref'),
      'refs/heads/does-not-exist',
    );
    expect(invalidRef.ok).toBe(false);
  });

  it('rolls back worktree directory, branch, and DB row when saveSlot or acquireLease throws, but keeps slot if onRegisterSlotWorkspace throws', async () => {
    const repo = initGitRepo();
    const { repoKey } = resolveCanonicalRepoIdentity(repo);
    const git = (args: string[]) =>
      execFileSync('git', args, { cwd: repo, windowsHide: true, stdio: 'pipe', encoding: 'utf8' });
    const arbiter = new RepoArbiter();
    const worktreesRoot = makeTempDir('osmat-slot-rollback-wt-');
    let failRegister = false;
    const mgr = new WorktreeSlotManager({
      arbiter,
      worktreesRoot,
      onRegisterSlotWorkspace: () => {
        if (failRegister) throw new Error('best-effort workspace register failed');
      },
    });
    closables.push(arbiter, mgr);

    const repoWtContainer = join(worktreesRoot, repoKey);
    const assertClean = () => {
      expect(mgr.listSlots(repoKey, true)).toEqual([]);
      expect(existsSync(repoWtContainer) ? readdirSync(repoWtContainer) : []).toEqual([]);
      expect(git(['branch', '--list', 'osmat/slot/*']).trim()).toBe('');
      expect(git(['worktree', 'list', '--porcelain'])).not.toContain('slot_');
    };

    // 1. Injected saveSlot failure -> rolls back worktree dir and branch, preserves original error
    const saveSpy = vi
      .spyOn(mgr as unknown as { saveSlot: (slot: unknown) => void }, 'saveSlot')
      .mockImplementationOnce(() => {
        throw new Error('SQLITE_FULL: injected saveSlot error');
      });
    await expect(
      mgr.createSlot({ repoPath: repo, taskTitle: 'Save Failure', ownerRunId: 'run-save-fail' }),
    ).rejects.toThrow('SQLITE_FULL: injected saveSlot error');
    saveSpy.mockRestore();
    assertClean();
    expect(arbiter.getLease('run-save-fail')).toBeNull();

    // 2. Injected acquireLease failure -> deletes already-saved DB row, removes dir and branch, preserves original error
    const leaseSpy = vi.spyOn(arbiter, 'acquireLease').mockImplementationOnce(() => {
      throw new Error('LEASE_DB_ERROR: injected acquireLease error');
    });
    await expect(
      mgr.createSlot({ repoPath: repo, taskTitle: 'Lease Failure', ownerRunId: 'run-lease-fail' }),
    ).rejects.toThrow('LEASE_DB_ERROR: injected acquireLease error');
    leaseSpy.mockRestore();
    assertClean();
    expect(arbiter.getLease('run-lease-fail')).toBeNull();

    // 3. Subsequent createSlot succeeds (queue not poisoned) and onRegisterSlotWorkspace error does not trigger rollback
    failRegister = true;
    const okRes = await mgr.createSlot({ repoPath: repo, taskTitle: 'After Rollback', ownerRunId: 'run-after-rb' });
    expect(okRes.ok).toBe(true);
    expect(okRes.slot).toBeTruthy();
    expect(existsSync(okRes.slot!.worktreePath)).toBe(true);
    expect(mgr.getSlot(okRes.slot!.slotId)?.status).toBe('active');
    expect(arbiter.getLease('run-after-rb')).toBeTruthy();
  });
});
