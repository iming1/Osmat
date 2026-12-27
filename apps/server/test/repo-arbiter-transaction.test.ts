/**
 * Regression tests for RepoArbiter BEGIN IMMEDIATE transaction serialization,
 * atomic cross-instance mutual exclusion, error rollback, and conflict return shapes
 * (`repo-arbiter-transaction.test.ts`).
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it } from 'vitest';
import { tryLoadNodeSqlite } from '../src/product-sqlite-schema.js';
import { RepoArbiter } from '../src/repo-arbiter.js';
import { runInImmediateTransaction } from '../src/repo-arbiter-schema.js';

const tempDirs: string[] = [];
const activeClosables: Array<{ close: () => void }> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function openRawDb(dataDir: string) {
  const sqlite = tryLoadNodeSqlite();
  if (!sqlite) throw new Error('node:sqlite unavailable');
  const db = new sqlite.DatabaseSync(join(dataDir, 'osmat-collab.db'));
  activeClosables.push(db);
  return db;
}

function spawnDelayedWriter(workerData: {
  dbPath: string;
  holdMs: number;
  sql: string;
  params: Array<string | number | null>;
}): Promise<{ ready: () => Promise<void>; done: Promise<void> }> {
  const script = `
    const { parentPort, workerData } = require('node:worker_threads');
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(workerData.dbPath);
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      db.exec('BEGIN IMMEDIATE');
      parentPort.postMessage('locked');
      const until = Date.now() + workerData.holdMs;
      while (Date.now() < until) { /* hold write lock briefly */ }
      db.prepare(workerData.sql).run(...workerData.params);
      db.exec('COMMIT');
      parentPort.postMessage('committed');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    } finally {
      db.close();
    }
  `;

  return Promise.resolve().then(() => {
    const worker = new Worker(script, { eval: true, workerData });
    let resolveReady!: () => void;
    let rejectReady!: (err: unknown) => void;
    const readyPromise = new Promise<void>((res, rej) => {
      resolveReady = res;
      rejectReady = rej;
    });
    const done = new Promise<void>((res, rej) => {
      worker.on('message', (msg) => {
        if (msg === 'locked') resolveReady();
        if (msg === 'committed') res();
      });
      worker.on('error', (err) => {
        rejectReady(err);
        rej(err);
      });
      worker.on('exit', (code) => {
        if (code !== 0) {
          const err = new Error(`Worker exited with code ${code}`);
          rejectReady(err);
          rej(err);
        }
      });
    });
    return { ready: () => readyPromise, done };
  });
}

afterEach(() => {
  while (activeClosables.length > 0) {
    try { activeClosables.pop()!.close(); } catch { /* ignore */ }
  }
  while (tempDirs.length > 0) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('runInImmediateTransaction and RepoArbiter transaction atomicity', () => {
  it('commits on normal return and rolls back writes before rethrowing on error', () => {
    const sqlite = tryLoadNodeSqlite();
    if (!sqlite) throw new Error('node:sqlite unavailable');
    const db = new sqlite.DatabaseSync(':memory:');
    activeClosables.push(db);
    db.exec('CREATE TABLE items (id TEXT PRIMARY KEY)');

    const val = runInImmediateTransaction(db, () => {
      db.prepare('INSERT INTO items (id) VALUES (?)').run('ok-1');
      return 'committed';
    });
    expect(val).toBe('committed');
    expect(db.prepare('SELECT id FROM items').all()).toEqual([{ id: 'ok-1' }]);

    expect(() =>
      runInImmediateTransaction(db, () => {
        db.prepare('INSERT INTO items (id) VALUES (?)').run('rolled-back');
        throw new Error('boom');
      }),
    ).toThrow('boom');

    expect(db.prepare('SELECT id FROM items').all()).toEqual([{ id: 'ok-1' }]);

    // Database remains usable for subsequent transactions after rollback
    runInImmediateTransaction(db, () => {
      db.prepare('INSERT INTO items (id) VALUES (?)').run('ok-2');
    });
    expect(db.prepare('SELECT id FROM items ORDER BY id').all()).toEqual([{ id: 'ok-1' }, { id: 'ok-2' }]);
  });

  it('enforces mutual exclusion across two RepoArbiter instances sharing osmat-collab.db and preserves conflict shapes', () => {
    const dataDir = makeTempDir('osmat-arbiter-tx-shared-');
    const workspace = makeTempDir('osmat-arbiter-tx-ws-');
    const repoKey = 'repo-shared-tx';

    const arbiterA = new RepoArbiter(dataDir, { ownerPid: 10001, isPidAlive: () => true });
    const arbiterB = new RepoArbiter(dataDir, { ownerPid: 10002, isPidAlive: () => true });
    activeClosables.push(arbiterA, arbiterB);

    // Pre-transaction input validation guards
    expect(
      arbiterA.acquireResourceLock({ repoKey, resourceName: '   ', holderRunId: 'run-a' }),
    ).toEqual({ ok: false, code: 'RESOURCE_LOCKED', reason: 'resourceName is required.' });

    expect(
      arbiterA.acquireLease({
        runId: 'run-invalid-slot',
        repoKey,
        workspacePath: workspace,
        mode: 'isolated_worktree',
        agentLabel: 'Agent-A',
        taskTitle: 'Missing slot',
      }),
    ).toEqual({
      ok: false,
      code: 'INVALID_WORKTREE_SLOT',
      reason: 'INVALID_WORKTREE_SLOT: isolated_worktree lease requires a non-empty active worktree slotId.',
    });

    // Resource lock mutual exclusion across instances
    const lockA = arbiterA.acquireResourceLock({
      repoKey,
      resourceName: 'vitest',
      holderRunId: 'run-a',
      holderLabel: 'Agent-A',
    });
    expect(lockA.ok).toBe(true);

    const lockB = arbiterB.acquireResourceLock({
      repoKey,
      resourceName: 'vitest',
      holderRunId: 'run-b',
      holderLabel: 'Agent-B',
    });
    expect(lockB.ok).toBe(false);
    expect(lockB.code).toBe('RESOURCE_LOCKED');
    expect(lockB.holder?.holderRunId).toBe('run-a');
    expect(lockB.holder?.holderLabel).toBe('Agent-A');
    expect(lockB.reason).toContain('Agent-A');

    // Same-holder re-entrant acquisition succeeds
    const lockAReacquire = arbiterA.acquireResourceLock({
      repoKey,
      resourceName: 'vitest',
      holderRunId: 'run-a',
      holderLabel: 'Agent-A',
    });
    expect(lockAReacquire.ok).toBe(true);
    expect(arbiterB.listResourceLocks(repoKey)).toHaveLength(1);
    expect(arbiterB.listResourceLocks(repoKey)[0]?.holderRunId).toBe('run-a');

    // Write lease overlap mutual exclusion across instances
    const leaseA = arbiterA.acquireLease({
      runId: 'run-a',
      repoKey,
      workspacePath: workspace,
      mode: 'scoped_shared',
      agentLabel: 'Agent-A',
      taskTitle: 'Edit server',
      writeScope: { allowGlobs: ['apps/server/**'] },
    });
    expect(leaseA.ok).toBe(true);

    const leaseB = arbiterB.acquireLease({
      runId: 'run-b',
      repoKey,
      workspacePath: workspace,
      mode: 'scoped_shared',
      agentLabel: 'Agent-B',
      taskTitle: 'Edit arbiter',
      writeScope: { allowGlobs: ['apps/server/src/repo-arbiter.ts'] },
    });
    expect(leaseB.ok).toBe(false);
    expect(leaseB.code).toBe('LEASE_SCOPE_OVERLAP');
    expect(leaseB.conflictingLeases).toHaveLength(1);
    expect(leaseB.conflictingLeases?.[0]?.runId).toBe('run-a');
    expect(leaseB.reason).toContain('Agent-A(Edit server)');
    expect(arbiterA.listActiveLeases(repoKey).map((l) => l.runId)).toEqual(['run-a']);
  });

  it('rolls back expired-row pruning when an error is thrown inside acquireResourceLock or acquireLease', () => {
    const dataDir = makeTempDir('osmat-arbiter-tx-rollback-');
    const workspace = makeTempDir('osmat-arbiter-tx-rollback-ws-');
    const repoKey = 'repo-rollback';

    // Initialize schema with a clean arbiter first
    const setup = new RepoArbiter(dataDir, { ownerPid: 20001, isPidAlive: () => true });
    setup.close();

    const db = openRawDb(dataDir);
    const pastIso = new Date(Date.now() - 60_000).toISOString();
    const futureIso = new Date(Date.now() + 600_000).toISOString();

    // Seed one expired resource lock (deleted first in pruneExpired) and one live foreign-PID lock (triggers isPidAlive)
    db.prepare(`
      INSERT INTO resource_locks (lock_key, repo_key, resource_name, holder_run_id, holder_label, acquired_at, expires_at, owner_pid)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      `${repoKey}::expired-lock`, repoKey, 'expired-lock', 'run-old', 'Old', pastIso, pastIso, 20001,
      `${repoKey}::live-lock`, repoKey, 'live-lock', 'run-live', 'Live', pastIso, futureIso, 29999,
    );

    // Seed one expired lease and one live foreign-PID lease
    db.prepare(`
      INSERT INTO write_leases (
        run_id, lease_id, repo_key, workspace_path, mode, is_implicit, agent_label,
        task_title, intent_summary, write_scope_json, created_at, updated_at, expires_at, owner_pid
      ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'run-old-lease', 'lease-old', repoKey, workspace, 'scoped_shared', 'Old', 'Old', 'Old', '{"allowGlobs":["a/**"]}', pastIso, pastIso, pastIso, 20001,
      'run-live-lease', 'lease-live', repoKey, workspace, 'scoped_shared', 'Live', 'Live', 'Live', '{"allowGlobs":["b/**"]}', pastIso, pastIso, futureIso, 29999,
    );

    let shouldThrow = false;
    const arbiter = new RepoArbiter(dataDir, {
      ownerPid: 20002,
      isPidAlive: (pid) => {
        if (shouldThrow && pid === 29999) throw new Error('simulated liveness failure');
        return true;
      },
    });
    activeClosables.push(arbiter);

    // Now re-seed expired rows (constructor pruned them) and enable throwing during acquire*
    db.prepare(`
      INSERT INTO resource_locks (lock_key, repo_key, resource_name, holder_run_id, holder_label, acquired_at, expires_at, owner_pid)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(`${repoKey}::expired-lock`, repoKey, 'expired-lock', 'run-old', 'Old', pastIso, pastIso, 20002);
    db.prepare(`
      INSERT INTO write_leases (
        run_id, lease_id, repo_key, workspace_path, mode, is_implicit, agent_label,
        task_title, intent_summary, write_scope_json, created_at, updated_at, expires_at, owner_pid
      ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('run-old-lease', 'lease-old', repoKey, workspace, 'scoped_shared', 'Old', 'Old', 'Old', '{"allowGlobs":["a/**"]}', pastIso, pastIso, pastIso, 20002);

    shouldThrow = true;

    expect(() =>
      arbiter.acquireResourceLock({ repoKey, resourceName: 'new-lock', holderRunId: 'run-new' }),
    ).toThrow('simulated liveness failure');

    // Because acquireResourceLock ran inside BEGIN IMMEDIATE, the earlier DELETE of expired-lock was rolled back
    const locksAfterError = db.prepare('SELECT lock_key FROM resource_locks ORDER BY lock_key').all();
    expect(locksAfterError.map((r) => r.lock_key)).toEqual([`${repoKey}::expired-lock`, `${repoKey}::live-lock`]);

    expect(() =>
      arbiter.acquireLease({
        runId: 'run-new-lease',
        repoKey,
        workspacePath: workspace,
        mode: 'scoped_shared',
        agentLabel: 'New',
        taskTitle: 'New',
        writeScope: { allowGlobs: ['c/**'] },
      }),
    ).toThrow('simulated liveness failure');

    // Because acquireLease ran inside BEGIN IMMEDIATE, the earlier DELETE of run-old-lease was rolled back
    const leasesAfterError = db.prepare('SELECT run_id FROM write_leases ORDER BY run_id').all();
    expect(leasesAfterError.map((r) => r.run_id)).toEqual(['run-live-lease', 'run-old-lease']);
  });

  it('serializes concurrent resource lock and write lease acquisition across competing connections via BEGIN IMMEDIATE', async () => {
    const dataDir = makeTempDir('osmat-arbiter-tx-race-');
    const workspace = makeTempDir('osmat-arbiter-tx-race-ws-');
    const repoKey = 'repo-race';

    const arbiter = new RepoArbiter(dataDir, { ownerPid: 30001, isPidAlive: () => true });
    activeClosables.push(arbiter);

    const nowIso = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 600_000).toISOString();

    // 1. Worker holds BEGIN IMMEDIATE, inserts resource lock for run-worker, then commits after 120ms.
    //    Main thread's acquireResourceLock must wait for COMMIT and observe run-worker instead of overwriting it.
    const lockWriter = await spawnDelayedWriter({
      dbPath: arbiter.dbPath,
      holdMs: 120,
      sql: `INSERT INTO resource_locks (
        lock_key, repo_key, resource_name, holder_run_id, holder_label, acquired_at, expires_at, owner_pid, heartbeat_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [`${repoKey}::build`, repoKey, 'build', 'run-worker', 'Worker-Agent', nowIso, expiresAt, 30002, nowIso],
    });
    await lockWriter.ready();

    const lockRes = arbiter.acquireResourceLock({
      repoKey,
      resourceName: 'build',
      holderRunId: 'run-main',
      holderLabel: 'Main-Agent',
    });
    await lockWriter.done;

    expect(lockRes.ok).toBe(false);
    expect(lockRes.code).toBe('RESOURCE_LOCKED');
    expect(lockRes.holder?.holderRunId).toBe('run-worker');
    expect(arbiter.listResourceLocks(repoKey).map((l) => l.holderRunId)).toEqual(['run-worker']);

    // 2. Worker holds BEGIN IMMEDIATE, inserts overlapping scoped_shared lease for run-worker, then commits after 120ms.
    //    Main thread's acquireLease must wait for COMMIT and reject with LEASE_SCOPE_OVERLAP.
    const leaseWriter = await spawnDelayedWriter({
      dbPath: arbiter.dbPath,
      holdMs: 120,
      sql: `INSERT INTO write_leases (
        run_id, lease_id, repo_key, workspace_path, mode, is_implicit, agent_label,
        task_title, intent_summary, write_scope_json, created_at, updated_at, expires_at, owner_pid, heartbeat_at
      ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        'run-worker', 'lease-worker', repoKey, workspace, 'scoped_shared', 'Worker-Agent',
        'Worker Task', 'Worker Task', JSON.stringify({ allowGlobs: ['src/**'] }), nowIso, nowIso, expiresAt, 30002, nowIso,
      ],
    });
    await leaseWriter.ready();

    const leaseRes = arbiter.acquireLease({
      runId: 'run-main',
      repoKey,
      workspacePath: workspace,
      mode: 'scoped_shared',
      agentLabel: 'Main-Agent',
      taskTitle: 'Main Task',
      writeScope: { allowGlobs: ['src/index.ts'] },
    });
    await leaseWriter.done;

    expect(leaseRes.ok).toBe(false);
    expect(leaseRes.code).toBe('LEASE_SCOPE_OVERLAP');
    expect(leaseRes.conflictingLeases?.map((l) => l.runId)).toEqual(['run-worker']);
    expect(arbiter.listActiveLeases(repoKey).map((l) => l.runId)).toEqual(['run-worker']);
  });
});
