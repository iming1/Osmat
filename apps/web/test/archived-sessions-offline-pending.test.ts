/**
 * Regression suite for offline archive delta persistence and mirror generation fencing:
 * 1) Offline archive/unarchive after disconnectArchiveSync() flushes on reconnect to revision > 0
 * 2) Cold-boot batch archive + app restart + reconnect converges with undo stack & list uniqueness
 * 3) Interleaved desktop restore, stale receipts, and newer scoped pending entry preservation
 * 4) Pre-sync LEGACY_KEY pruning without resurrection & unrelated runner key preservation
 * 5) Account switch (clearPlatformTenantCaches) & workstation switch isolation
 * 6) syncMirroredArchives fencing across gateway-origin switch and tenant reset
 * Author: Tanner
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { clearPlatformTenantCaches } from '../src/lib/platformCacheReset';
import type { Conversation } from '../src/lib/conversationList';
import {
  disconnectArchiveSync,
  flushArchiveChanges,
  getActiveArchiveScope,
  getArchiveSyncCapability,
  popArchiveUndoForScope,
  pushArchiveUndo,
  readArchivedRemoteSessionKeys,
  resetArchivedRemoteSessionCacheForTests,
  syncMirroredArchives,
  syncRemoteArchives,
  writeArchivedRemoteSessionKeys,
  type ArchiveUndoEntry,
} from '../src/state/archivedSessionsStore';

const LEGACY_KEY = 'osmat.archivedRemoteSessions.v1';
const OFFLINE_PENDING_KEY = `${LEGACY_KEY}.offlinePending`;

function installMemoryLocalStorage() {
  const bag = new Map<string, string>();
  const mock = {
    getItem: (k: string) => (bag.has(k) ? bag.get(k)! : null),
    setItem: (k: string, v: string) => { bag.set(k, String(v)); },
    removeItem: (k: string) => { bag.delete(k); },
    clear: () => { bag.clear(); },
    key: (i: number) => Array.from(bag.keys())[i] ?? null,
    get length() { return bag.size; },
  };
  Object.defineProperty(globalThis, 'localStorage', { value: mock, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'sessionStorage', { value: mock, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'window', {
    value: {
      localStorage: mock,
      sessionStorage: mock,
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
    },
    configurable: true,
    writable: true,
  });
  return bag;
}

function makeMirroredConversation(sessionId: string, archived: boolean, runnerId = 'r1'): Conversation {
  return {
    kind: 'local',
    session: {
      sessionId,
      title: `Local ${sessionId}`,
      archived,
      updatedAt: 1000,
    },
    mirror: {
      runnerId,
      hubSessionId: `hub-${sessionId}`,
    },
  } as unknown as Conversation;
}

describe('archivedSessionsStore — offline pending queue & mirror generation fencing', () => {
  beforeEach(() => {
    installMemoryLocalStorage();
    resetArchivedRemoteSessionCacheForTests();
  });

  it('keeps the offline delta when the scoped pending write fails', async () => {
    const scope = 'storage-failure';
    const key = 'h:r1:pending';
    disconnectArchiveSync();
    writeArchivedRemoteSessionKeys(new Set([key]));
    const original = localStorage.setItem.bind(localStorage);
    localStorage.setItem = (name, value) => {
      if (name === `${LEGACY_KEY}.${scope}.pending`) throw new Error('storage unavailable');
      original(name, value);
    };
    const snapshot = { scope, revision: 2, keys: [] };
    const runners = [{ id: 'r1' }];
    const send = async () => ({ ...snapshot, revision: 3, keys: [key] });
    await syncRemoteArchives(snapshot, runners, send);
    expect(JSON.parse(localStorage.getItem(OFFLINE_PENDING_KEY) ?? '{}')[key]?.archived).toBe(true);
    localStorage.setItem = original;
    expect(await syncRemoteArchives(snapshot, runners, send)).toBe('synced');
    expect(readArchivedRemoteSessionKeys().has(key)).toBe(true);
  });

  it('persists offline archive and unarchive deltas after disconnectArchiveSync() and flushes on reconnect to revision > 0', async () => {
    const scope = 'acct-user-1';
    const origin = 'https://gw.example.com';
    const runners = [{ id: 'r1' }];
    const serverKeys = new Set<string>(['h:r1:itemA', 'h:r1:itemC']);
    let serverRev = 5;
    const sendCalls: Array<Record<string, boolean>> = [];
    const sendPatch = async (sc: string, changes: Record<string, boolean>) => {
      sendCalls.push({ ...changes });
      for (const [k, archived] of Object.entries(changes)) {
        if (archived) serverKeys.add(k);
        else serverKeys.delete(k);
      }
      serverRev += 1;
      return { scope: sc, revision: serverRev, keys: [...serverKeys] };
    };

    // Initial sync establishes revision 5.
    expect(await syncRemoteArchives({ scope, revision: serverRev, keys: [...serverKeys] }, runners, sendPatch, undefined, origin)).toBe('noop');

    // Disconnect and verify capability stays localOnly + disconnected.
    disconnectArchiveSync();
    expect(getArchiveSyncCapability()).toEqual({
      scope: LEGACY_KEY,
      status: 'unknown',
      localOnly: true,
      reason: 'disconnected',
    });

    // Offline: archive itemB, then archive & unarchive itemC (resulting in itemC: false).
    writeArchivedRemoteSessionKeys(new Set(['h:r1:itemB', 'h:r1:itemC']));
    writeArchivedRemoteSessionKeys(new Set(['h:r1:itemB']));

    const offlineRaw = JSON.parse(localStorage.getItem(OFFLINE_PENDING_KEY) || '{}') as Record<string, { archived: boolean; seq: number }>;
    expect(offlineRaw['h:r1:itemB']?.archived).toBe(true);
    expect(offlineRaw['h:r1:itemC']?.archived).toBe(false);
    expect(offlineRaw['h:r1:itemC']!.seq).toBeGreaterThan(offlineRaw['h:r1:itemB']!.seq);

    // Reconnect to revision > 0: both offline archive and unarchive deltas flush and converge.
    const status = await syncRemoteArchives({ scope, revision: serverRev, keys: [...serverKeys] }, runners, sendPatch, undefined, origin);
    expect(status).toBe('synced');
    expect(sendCalls).toEqual([{ 'h:r1:itemB': true, 'h:r1:itemC': false }]);
    expect([...readArchivedRemoteSessionKeys()].sort()).toEqual(['h:r1:itemA', 'h:r1:itemB']);
    expect(JSON.parse(localStorage.getItem(OFFLINE_PENDING_KEY) || '{}')).toEqual({});
    expect(JSON.parse(localStorage.getItem(`${LEGACY_KEY}.${scope}.pending`) || '{}')).toEqual({});

    // Follow-up polls do not duplicate sends.
    expect(await syncRemoteArchives({ scope, revision: serverRev, keys: [...serverKeys] }, runners, sendPatch, undefined, origin)).toBe('noop');
    expect(await flushArchiveChanges()).toBe('noop');
    expect(sendCalls).toHaveLength(1);
  });

  it('preserves cold-boot offline batch archives across app restart, undo stack order, and list uniqueness on reconnect', async () => {
    const scope = 'acct-mobile';
    const origin = 'https://gw.example.com';
    const runners = [{ id: 'r1' }];
    const undoStack: ArchiveUndoEntry[] = [];

    // Cold boot: storageKey === LEGACY_KEY, user archives a batch offline and records undo stack.
    expect(getActiveArchiveScope()).toBe(LEGACY_KEY);
    const batchRefs = [
      { runnerId: 'r1', hubSessionId: 's1' },
      { runnerId: 'r1', hubSessionId: 's2' },
      { runnerId: 'r1', hubSessionId: 's1' }, // duplicate ref should deduplicate in undo stack
    ];
    writeArchivedRemoteSessionKeys(new Set(['h:r1:s1', 'h:r1:s2']));
    pushArchiveUndo(undoStack, {
      scope: getActiveArchiveScope(),
      targetArchived: false,
      remoteRefs: batchRefs,
      localSessionIds: [],
    });
    writeArchivedRemoteSessionKeys(new Set(['h:r1:s1', 'h:r1:s2', 'h:r1:s3']));
    pushArchiveUndo(undoStack, {
      scope: getActiveArchiveScope(),
      targetArchived: false,
      remoteRefs: [{ runnerId: 'r1', hubSessionId: 's3' }],
      localSessionIds: [],
    });

    // Undo stack pops in LIFO order with deduplicated refs.
    const latestUndo = popArchiveUndoForScope(undoStack, LEGACY_KEY);
    expect(latestUndo?.remoteRefs).toEqual([{ runnerId: 'r1', hubSessionId: 's3' }]);
    const firstUndo = popArchiveUndoForScope(undoStack, LEGACY_KEY);
    expect(firstUndo?.remoteRefs).toEqual([
      { runnerId: 'r1', hubSessionId: 's1' },
      { runnerId: 'r1', hubSessionId: 's2' },
    ]);

    // Simulate app restart (in-memory caches wiped, localStorage retained).
    resetArchivedRemoteSessionCacheForTests();
    expect(getActiveArchiveScope()).toBe(LEGACY_KEY);

    // Archive one more session during cold boot after restart before reconnect.
    const afterRestart = readArchivedRemoteSessionKeys();
    afterRestart.add('h:r1:s4');
    writeArchivedRemoteSessionKeys(afterRestart);

    const serverKeys = new Set<string>(['h:r1:existing']);
    let rev = 8;
    const sendCalls: Array<Record<string, boolean>> = [];
    const sendPatch = async (sc: string, changes: Record<string, boolean>) => {
      sendCalls.push({ ...changes });
      for (const [k, archived] of Object.entries(changes)) {
        if (archived) serverKeys.add(k);
        else serverKeys.delete(k);
      }
      rev += 1;
      return { scope: sc, revision: rev, keys: [...serverKeys] };
    };

    expect(await syncRemoteArchives({ scope, revision: rev, keys: [...serverKeys] }, runners, sendPatch, undefined, origin)).toBe('synced');
    expect(sendCalls).toEqual([
      { 'h:r1:s1': true, 'h:r1:s2': true, 'h:r1:s3': true, 'h:r1:s4': true },
    ]);
    const finalKeys = [...readArchivedRemoteSessionKeys()].sort();
    expect(finalKeys).toEqual(['h:r1:existing', 'h:r1:s1', 'h:r1:s2', 'h:r1:s3', 'h:r1:s4']);
    expect(new Set(finalKeys).size).toBe(finalKeys.length);

    // No duplicate sends on subsequent flush or poll.
    expect(await flushArchiveChanges()).toBe('noop');
    expect(sendCalls).toHaveLength(1);
  });

  it('handles interleaved desktop restore, stale receipts, and preserves newer scoped pending entries', async () => {
    const scope = 'acct-interleaved';
    const origin = 'https://gw.example.com';
    const runners = [{ id: 'r1' }];

    // Seed a newer scoped pending entry (seq: 10) and an older offlinePending entry (seq: 3) for the same key,
    // plus an offlinePending entry (seq: 4) for a desktop-restored session.
    localStorage.setItem(
      `${LEGACY_KEY}.${scope}.pending`,
      JSON.stringify({ 'h:r1:scoped-newer': { archived: false, seq: 10 } }),
    );
    localStorage.setItem(
      OFFLINE_PENDING_KEY,
      JSON.stringify({
        'h:r1:scoped-newer': { archived: true, seq: 3 },
        'h:r1:desktop-restored': { archived: true, seq: 4 },
      }),
    );

    let resolvePatch1!: (snap: { scope: string; revision: number; keys: string[] }) => void;
    const sendCalls: Array<Record<string, boolean>> = [];
    const sendPatch = (sc: string, changes: Record<string, boolean>) => {
      sendCalls.push({ ...changes });
      if (sendCalls.length === 1) {
        return new Promise<{ scope: string; revision: number; keys: string[] }>((resolve) => {
          resolvePatch1 = resolve;
        });
      }
      return Promise.resolve({
        scope: sc,
        revision: 12,
        keys: ['h:r1:desktop-restored', 'h:r1:extra'],
      });
    };

    // Reconnect against revision 9 where desktop restored h:r1:desktop-restored (absent from server snapshot).
    const firstSync = syncRemoteArchives({ scope, revision: 9, keys: ['h:r1:scoped-newer'] }, runners, sendPatch, undefined, origin);
    await Promise.resolve();

    // Newer scoped pending entry (archived: false) must NOT be overwritten by older offlinePending (archived: true).
    expect(sendCalls).toEqual([
      { 'h:r1:scoped-newer': false, 'h:r1:desktop-restored': true },
    ]);
    // Both runner-matching entries were removed from offlinePending.
    expect(JSON.parse(localStorage.getItem(OFFLINE_PENDING_KEY) || '{}')).toEqual({});

    // While patch 1 is still in flight, user archives h:r1:extra and a stale snapshot (revision 7) arrives.
    writeArchivedRemoteSessionKeys(new Set(['h:r1:desktop-restored', 'h:r1:extra']));
    expect(await syncRemoteArchives({ scope, revision: 7, keys: [] }, runners, sendPatch, undefined, origin)).toBe('noop');
    expect(readArchivedRemoteSessionKeys().has('h:r1:desktop-restored')).toBe(true);
    expect(readArchivedRemoteSessionKeys().has('h:r1:extra')).toBe(true);

    // Delayed receipt for patch 1 arrives; h:r1:extra remains pending and immediately flushes in patch 2.
    resolvePatch1({ scope, revision: 10, keys: ['h:r1:desktop-restored'] });
    expect(await firstSync).toBe('synced');
    expect(sendCalls).toEqual([
      { 'h:r1:scoped-newer': false, 'h:r1:desktop-restored': true },
      { 'h:r1:extra': true },
    ]);
    expect([...readArchivedRemoteSessionKeys()].sort()).toEqual(['h:r1:desktop-restored', 'h:r1:extra']);
    expect(JSON.parse(localStorage.getItem(`${LEGACY_KEY}.${scope}.pending`) || '{}')).toEqual({});
    expect(await flushArchiveChanges()).toBe('noop');
    expect(sendCalls).toHaveLength(2);
  });

  it('prunes superseded LEGACY_KEY entries on revision > 0 without resurrecting them while keeping unrelated runner offline deltas', async () => {
    const scope = 'acct-prune';
    const origin = 'https://gw.example.com';
    const sendCalls: Array<Record<string, boolean>> = [];
    const sendPatch = async (sc: string, changes: Record<string, boolean>) => {
      sendCalls.push({ ...changes });
      return { scope: sc, revision: 6, keys: Object.keys(changes).filter((k) => changes[k]) };
    };

    // Pre-sync legacy key in LEGACY_KEY has NO offlinePending entry; unrelated runner r2 has both legacy & offlinePending.
    localStorage.setItem(
      LEGACY_KEY,
      JSON.stringify(['h:r1:superseded-pre-sync', 'h:r2:other-workstation-legacy']),
    );
    localStorage.setItem(
      OFFLINE_PENDING_KEY,
      JSON.stringify({
        'h:r1:explicit-offline': { archived: true, seq: 1 },
        'h:r2:other-workstation-offline': { archived: true, seq: 2 },
      }),
    );

    // Reconnect with only runner r1 connected at revision 5.
    const status = await syncRemoteArchives({ scope, revision: 5, keys: [] }, [{ id: 'r1' }], sendPatch, undefined, origin);
    expect(status).toBe('synced');
    expect(sendCalls).toEqual([{ 'h:r1:explicit-offline': true }]);
    expect([...readArchivedRemoteSessionKeys()]).toEqual(['h:r1:explicit-offline']);

    // r1's superseded LEGACY_KEY entry was pruned without resurrection; r2's keys remain in both LEGACY_KEY and offlinePending.
    expect(JSON.parse(localStorage.getItem(LEGACY_KEY) || '[]')).toEqual(['h:r2:other-workstation-legacy']);
    expect(JSON.parse(localStorage.getItem(OFFLINE_PENDING_KEY) || '{}')).toEqual({
      'h:r2:other-workstation-offline': { archived: true, seq: 2 },
    });

    // Later when workstation r2 connects, r2's offlinePending delta merges and drains cleanly.
    const statusR2 = await syncRemoteArchives({ scope, revision: 6, keys: ['h:r1:explicit-offline'] }, [{ id: 'r1' }, { id: 'r2' }], sendPatch, undefined, origin);
    expect(statusR2).toBe('synced');
    expect(sendCalls).toEqual([
      { 'h:r1:explicit-offline': true },
      { 'h:r2:other-workstation-offline': true },
    ]);
    expect(JSON.parse(localStorage.getItem(OFFLINE_PENDING_KEY) || '{}')).toEqual({});
  });

  it('wipes offlinePending on clearPlatformTenantCaches() so account switches never leak offline archives', async () => {
    const runners = [{ id: 'r1' }];
    const sendCalls: Array<{ scope: string; changes: Record<string, boolean> }> = [];
    const sendPatch = async (sc: string, changes: Record<string, boolean>) => {
      sendCalls.push({ scope: sc, changes: { ...changes } });
      return { scope: sc, revision: 2, keys: Object.keys(changes).filter((k) => changes[k]) };
    };

    // Account A disconnects and archives offline.
    disconnectArchiveSync();
    writeArchivedRemoteSessionKeys(new Set(['h:r1:acct-a-offline-secret']));
    expect(localStorage.getItem(OFFLINE_PENDING_KEY)).not.toBeNull();

    // Sign-out / account switch triggers clearPlatformTenantCaches().
    clearPlatformTenantCaches();
    expect(localStorage.getItem(OFFLINE_PENDING_KEY)).toBeNull();
    expect(localStorage.getItem(LEGACY_KEY)).toBeNull();

    // Account B connects with revision > 0: zero cross-scope leak and zero sendPatch calls.
    const status = await syncRemoteArchives({ scope: 'acct-b', revision: 4, keys: [] }, runners, sendPatch, undefined, 'https://gw.example.com');
    expect(status).toBe('noop');
    expect(sendCalls).toEqual([]);
    expect([...readArchivedRemoteSessionKeys()]).toEqual([]);
  });

  it('fences syncMirroredArchives against gateway-origin switch and tenant reset', async () => {
    const scope = 'acct-mirror';
    const runners = [{ id: 'r1' }];
    const sendOk = async (sc: string, changes: Record<string, boolean>) => ({
      scope: sc,
      revision: 2,
      keys: Object.keys(changes).filter((k) => changes[k]),
    });
    const nativeKey = `${LEGACY_KEY}.${scope}.native`;

    // 1. Gateway-origin switch fencing: start mirroring local session on Gateway A, then switch to Gateway B.
    await syncRemoteArchives({ scope, revision: 1, keys: ['h:r1:hub-local-1'] }, runners, sendOk, undefined, 'https://gw-a.example.com');
    let resolveOldMirror!: (saved: boolean) => void;
    let mirrorCalls = 0;
    const archiveSessionSlow = () => {
      mirrorCalls += 1;
      return new Promise<boolean>((resolve) => {
        resolveOldMirror = resolve;
      });
    };
    const item = makeMirroredConversation('local-1', false, 'r1');
    syncMirroredArchives([item], readArchivedRemoteSessionKeys(), archiveSessionSlow);
    expect(mirrorCalls).toBe(1);

    // Switch to Gateway B under the same scope before Gateway A's archiveSession completes.
    await syncRemoteArchives({ scope, revision: 1, keys: ['h:r1:hub-local-1'] }, runners, sendOk, undefined, 'https://gw-b.example.com');

    // Gateway A's stale mirror promise resolves with false (failure) or true — must neither mutate .native nor set retryMirror.
    resolveOldMirror(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(localStorage.getItem(nativeKey)).toBeNull();

    // Gateway B must NOT be blocked by Gateway A's applying key and can reconcile immediately.
    let resolveGwBMirror!: (saved: boolean) => void;
    const archiveSessionGwB = () => new Promise<boolean>((resolve) => {
      resolveGwBMirror = resolve;
    });
    syncMirroredArchives([item], readArchivedRemoteSessionKeys(), archiveSessionGwB);
    resolveGwBMirror(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(JSON.parse(localStorage.getItem(nativeKey) || '[]')).toEqual(['local-1']);

    // 2. Tenant reset fencing: start mirroring, then call clearPlatformTenantCaches() and re-login to same scope & origin.
    localStorage.removeItem(nativeKey);
    let rejectStaleTenant!: (err: unknown) => void;
    const archiveSessionReject = () => new Promise<boolean>((_resolve, reject) => {
      rejectStaleTenant = reject;
    });
    syncMirroredArchives([item], readArchivedRemoteSessionKeys(), archiveSessionReject);

    clearPlatformTenantCaches();
    await syncRemoteArchives({ scope, revision: 1, keys: ['h:r1:hub-local-1'] }, runners, sendOk, undefined, 'https://gw-b.example.com');

    // Stale rejection from before clearPlatformTenantCaches() must not set retryMirror or touch .native.
    rejectStaleTenant(new Error('stale_tenant_error'));
    await Promise.resolve();
    await Promise.resolve();
    expect(localStorage.getItem(nativeKey)).toBeNull();

    // Verify a subsequent syncRemoteArchives with same snapshot does not spuriously notify because retryMirror stayed false.
    let resolveFresh!: (saved: boolean) => void;
    const archiveSessionFresh = () => new Promise<boolean>((resolve) => {
      resolveFresh = resolve;
    });
    syncMirroredArchives([item], readArchivedRemoteSessionKeys(), archiveSessionFresh);
    resolveFresh(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(JSON.parse(localStorage.getItem(nativeKey) || '[]')).toEqual(['local-1']);
  });
});
