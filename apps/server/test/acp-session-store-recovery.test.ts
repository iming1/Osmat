import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionTreeEntry } from '@osmat/protocol';
import { AcpSessionStore, type AcpHistoryItem } from '../src/acp-session-store.js';
import {
  openSqliteWithCorruptRecovery,
  tryLoadNodeSqlite,
  type NodeSqliteModule,
  type SqliteDatabaseLike,
} from '../src/product-sqlite-schema.js';

function seedSession(store: AcpSessionStore, sessionId: string, marker: string): void {
  const now = '2026-12-26T12:00:00.000Z';
  store.createSession({
    sessionId,
    cwd: '/tmp/osmat-acp-recovery-ws',
    title: `Seeded ${marker}`,
    modelId: 'claude-sonnet-4',
    harnessMode: 'auto',
    cancelled: false,
    createdAt: now,
    updatedAt: now,
    lastAccessedAt: now,
    historyCount: 0,
  });

  const newEntries: SessionTreeEntry[] = [
    {
      id: `entry_u_${marker}`,
      parentId: null,
      type: 'message',
      role: 'user',
      content: `User prompt ${marker}`,
      createdAt: now,
    },
    {
      id: `entry_a_${marker}`,
      parentId: `entry_u_${marker}`,
      type: 'message',
      role: 'assistant',
      content: `Assistant reply ${marker} ${'x'.repeat(256)}`,
      createdAt: now,
    },
  ];

  const newHistoryItems: AcpHistoryItem[] = Array.from({ length: 12 }, (_, idx) => ({
    id: `hist_${marker}_${idx}`,
    role: idx % 2 === 0 ? 'user' : 'assistant',
    kind: idx % 2 === 0 ? 'user_message' : 'message',
    content: `${marker}-history-row-${idx}-${'payload'.repeat(40)}`,
    timestamp: now,
  }));

  store.commitTurn({
    sessionId,
    title: `Seeded ${marker}`,
    modelId: 'claude-sonnet-4',
    harnessMode: 'auto',
    cancelled: false,
    updatedAt: now,
    lastAccessedAt: now,
    historyCount: newHistoryItems.length,
    entrySeqStart: 0,
    newEntries,
    historySeqStart: 0,
    newHistoryItems,
  });
}

function readSqlitePageSize(buf: Buffer): number {
  const raw = buf.readUInt16BE(16);
  return raw === 1 ? 65536 : raw;
}

describe('AcpSessionStore SQLite startup quick_check recovery', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('quarantines leaf-page corruption when page 1 is intact, returns undefined on loadSession, and accepts new writes', async () => {
    if (!tryLoadNodeSqlite()) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-acp-leaf-corrupt-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const sessionId = 'osmat_leaf_corrupt_1';
    const marker = 'UNIQUE_LEAF_CORRUPT_MARKER';
    const seed = new AcpSessionStore(dataDir);
    seedSession(seed, sessionId, marker);
    seed.close();

    const dbPath = join(dataDir, 'osmat-acp-sessions.db');
    const original = readFileSync(dbPath);
    const pageSize = readSqlitePageSize(original);
    expect(original.length).toBeGreaterThanOrEqual(pageSize * 2);

    const markerOffset = original.indexOf(Buffer.from(marker, 'utf8'));
    expect(markerOffset).toBeGreaterThanOrEqual(pageSize);
    const targetPageIndex = Math.floor(markerOffset / pageSize);
    expect(targetPageIndex).toBeGreaterThanOrEqual(1);

    const corrupted = Buffer.from(original);
    const pageStart = targetPageIndex * pageSize;
    corrupted.fill(0xff, pageStart, pageStart + pageSize);
    // Page 1 (SQLite header + sqlite_master) must remain byte-for-byte intact.
    expect(corrupted.subarray(0, pageSize)).toEqual(original.subarray(0, pageSize));
    writeFileSync(dbPath, corrupted);

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const recovered = new AcpSessionStore(dataDir);
    cleanups.push(() => { recovered.close(); });

    const files = readdirSync(dataDir);
    const dbBackups = files.filter((f) => f.startsWith('osmat-acp-sessions.db.corrupt.'));
    expect(dbBackups).toHaveLength(1);
    expect(readFileSync(join(dataDir, dbBackups[0]!))).toEqual(corrupted);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('[AcpSessionStore] Quarantined corrupt SQLite database'));

    expect(recovered.loadSession(sessionId)).toBeUndefined();
    expect(recovered.listSessions()).toEqual([]);

    // Verify new writes succeed and persist across reopen.
    const freshId = 'osmat_after_recovery_1';
    seedSession(recovered, freshId, 'AFTER_RECOVERY');
    recovered.close();

    const reopened = new AcpSessionStore(dataDir);
    cleanups.push(() => { reopened.close(); });
    const loaded = reopened.loadSession(freshId);
    expect(loaded).toBeDefined();
    expect(loaded?.sessionId).toBe(freshId);
    expect(loaded?.entries).toHaveLength(2);
    expect(loaded?.history).toHaveLength(12);
    expect(loaded?.history[0]?.content).toContain('AFTER_RECOVERY-history-row-0');
  });

  it('preserves all sessions, entries, and history for healthy databases without quarantining', async () => {
    if (!tryLoadNodeSqlite()) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-acp-healthy-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const sessionId = 'osmat_healthy_1';
    const seed = new AcpSessionStore(dataDir);
    seedSession(seed, sessionId, 'HEALTHY_DATA');
    seed.close();

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const reopened = new AcpSessionStore(dataDir);
    cleanups.push(() => { reopened.close(); });

    const files = readdirSync(dataDir);
    expect(files.filter((f) => f.includes('.corrupt.'))).toHaveLength(0);
    expect(errSpy).not.toHaveBeenCalled();

    const listed = reopened.listSessions();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.sessionId).toBe(sessionId);

    const loaded = reopened.loadSession(sessionId);
    expect(loaded).toBeDefined();
    expect(loaded?.title).toBe('Seeded HEALTHY_DATA');
    expect(loaded?.entries).toHaveLength(2);
    expect(loaded?.history).toHaveLength(12);
    expect(loaded?.history[11]?.content).toContain('HEALTHY_DATA-history-row-11');
  });

  it('skips quick_check and works cleanly for :memory: databases', () => {
    if (!tryLoadNodeSqlite()) return;
    const store = new AcpSessionStore();
    cleanups.push(() => { store.close(); });

    expect(store.dbPath).toBe(':memory:');
    seedSession(store, 'osmat_mem_1', 'IN_MEMORY');
    const loaded = store.loadSession('osmat_mem_1');
    expect(loaded?.sessionId).toBe('osmat_mem_1');
    expect(loaded?.entries).toHaveLength(2);
    expect(loaded?.history).toHaveLength(12);
  });

  it('fails fast without quarantining on non-corrupt open errors', async () => {
    if (!tryLoadNodeSqlite()) return;
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-acp-noncorrupt-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    // A directory at the database file path causes SQLITE_CANTOPEN (non-corrupt).
    mkdirSync(join(dataDir, 'osmat-acp-sessions.db'));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(() => new AcpSessionStore(dataDir)).toThrow();
    expect(errSpy).not.toHaveBeenCalled();
    const files = readdirSync(dataDir);
    expect(files.filter((f) => f.includes('.corrupt.'))).toHaveLength(0);
  });

  it('recovers committed data from an uncheckpointed -wal file without quarantining', async () => {
    if (!tryLoadNodeSqlite()) return;
    const seedDir = await mkdtemp(join(tmpdir(), 'osmat-acp-wal-seed-'));
    const crashDir = await mkdtemp(join(tmpdir(), 'osmat-acp-wal-crash-'));
    cleanups.push(() => rm(seedDir, { recursive: true, force: true }));
    cleanups.push(() => rm(crashDir, { recursive: true, force: true }));

    const sessionId = 'osmat_wal_recover_1';
    const seed = new AcpSessionStore(seedDir);
    cleanups.push(() => { seed.close(); });
    seedSession(seed, sessionId, 'UNCHECKPOINTED_WAL');

    const seedWalPath = `${seed.dbPath}-wal`;
    expect(existsSync(seedWalPath)).toBe(true);
    expect(statSync(seedWalPath).size).toBeGreaterThan(0);

    // Snapshot main DB + uncheckpointed -wal before close() to simulate an ungraceful exit.
    const crashDbPath = join(crashDir, 'osmat-acp-sessions.db');
    copyFileSync(seed.dbPath, crashDbPath);
    copyFileSync(seedWalPath, `${crashDbPath}-wal`);
    seed.close();

    expect(statSync(`${crashDbPath}-wal`).size).toBeGreaterThan(0);

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const reopened = new AcpSessionStore(crashDir);
    cleanups.push(() => { reopened.close(); });

    expect(errSpy).not.toHaveBeenCalled();
    expect(readdirSync(crashDir).filter((f) => f.includes('.corrupt.'))).toEqual([]);
    const loaded = reopened.loadSession(sessionId);
    expect(loaded?.sessionId).toBe(sessionId);
    expect(loaded?.title).toBe('Seeded UNCHECKPOINTED_WAL');
    expect(loaded?.entries).toHaveLength(2);
    expect(loaded?.history).toHaveLength(12);
    expect(loaded?.history[0]?.content).toContain('UNCHECKPOINTED_WAL-history-row-0');
  });

  it('runs PRAGMA quick_check(1) once per file open, skips :memory:, and quarantines db + -wal sidecar on failure', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-acp-single-qc-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const dbPath = join(dataDir, 'osmat-acp-sessions.db');
    writeFileSync(dbPath, Buffer.from('corrupt-main-db'));
    writeFileSync(`${dbPath}-wal`, Buffer.from('corrupt-wal-sidecar'));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    let opens = 0;
    const quickCheckCalls: string[] = [];
    const fakeSqlite: NodeSqliteModule = {
      DatabaseSync: class implements SqliteDatabaseLike {
        private readonly id: number;
        constructor(path: string) {
          if (path !== ':memory:') opens += 1;
          this.id = path === ':memory:' ? 0 : opens;
        }
        exec() {}
        prepare(sql: string) {
          return {
            run: () => ({}),
            get: () => {
              if (sql === 'PRAGMA quick_check(1)') {
                quickCheckCalls.push(this.id === 0 ? ':memory:' : `attempt-${this.id}`);
                return { quick_check: this.id === 1 ? 'Page 4: btreeInitPage() returns error code 11' : 'ok' };
              }
              return undefined;
            },
            all: () => [],
          };
        }
        close() {}
      } as unknown as NodeSqliteModule['DatabaseSync'],
    };

    const memDb = openSqliteWithCorruptRecovery({
      sqlite: fakeSqlite,
      dbPath: ':memory:',
      label: 'AcpSessionStore',
      init: () => {},
    });
    memDb.close();
    expect(quickCheckCalls).toEqual([]);

    const fileDb = openSqliteWithCorruptRecovery({
      sqlite: fakeSqlite,
      dbPath,
      label: 'AcpSessionStore',
      init: () => {},
    });
    fileDb.close();

    expect(opens).toBe(2);
    expect(quickCheckCalls).toEqual(['attempt-1', 'attempt-2']);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('SQLITE_CORRUPT: PRAGMA quick_check(1) returned'));
    const files = readdirSync(dataDir);
    expect(files.filter((f) => f.startsWith('osmat-acp-sessions.db.corrupt.'))).toHaveLength(1);
    expect(files.filter((f) => f.startsWith('osmat-acp-sessions.db-wal.corrupt.'))).toHaveLength(1);
  });
});
