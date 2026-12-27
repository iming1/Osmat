import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';
import {
  LS_PRODUCT_KEYS,
  mapAndroidRecordToSession,
  readLocalJson,
  resetAndroidLoopbackTokenCacheForTest,
  syncAndroidSessionOverlay,
} from '../src/state/productAndroidBridge';
import { branchProductSession, fetchProductBootstrap, updateProductSession } from '../src/state/productApiClient';
import { createBranchSwitcher } from '../src/state/productBranchSwitcher';
import { applyLocalSessionPatch } from '../src/state/productSessionTree';
import { truncateProductSessionEntries } from '../src/state/productSseClient';

const origWindow = (globalThis as { window?: unknown }).window;
const origFetch = globalThis.fetch;

function createMockStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => { map.set(k, String(v)); },
    removeItem: (k: string) => { map.delete(k); },
    clear: () => { map.clear(); },
  };
}

function makeJsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

afterEach(() => {
  resetAndroidLoopbackTokenCacheForTest();
  (globalThis as { window?: unknown }).window = origWindow;
  globalThis.fetch = origFetch;
  vi.restoreAllMocks();
});

describe('Android allowedTools bridge mapping and browser-local branch todo scoping', () => {
  it('maps allowedTools from Android records, respects empty array over stale overlay, and syncs overlay', () => {
    const storage = createMockStorage();
    (globalThis as { window?: unknown }).window = {
      location: new URL('http://127.0.0.1:4391/'),
      localStorage: storage,
    };

    const mapped = mapAndroidRecordToSession(
      { id: 'sess_a', title: 'A', allowedTools: [' exec_shell ', 'write_file', 'exec_shell', ''] },
      {},
    );
    expect(mapped.allowedTools).toEqual(['exec_shell', 'write_file']);

    syncAndroidSessionOverlay(mapped);
    const savedOverlay = readLocalJson<Record<string, { allowedTools?: string[] }>>(LS_PRODUCT_KEYS.androidOverlay, {});
    expect(savedOverlay.sess_a?.allowedTools).toEqual(['exec_shell', 'write_file']);

    // When raw omits allowedTools, fallback to overlay
    const mappedFromOverlay = mapAndroidRecordToSession({ id: 'sess_a', title: 'A' }, savedOverlay);
    expect(mappedFromOverlay.allowedTools).toEqual(['exec_shell', 'write_file']);

    // When raw explicitly sends empty allowedTools [], do NOT resurrect stale overlay grants
    const mappedCleared = mapAndroidRecordToSession({ id: 'sess_a', title: 'A', allowedTools: [] }, savedOverlay);
    expect(mappedCleared.allowedTools).toBeUndefined();

    syncAndroidSessionOverlay(mappedCleared);
    const clearedOverlay = readLocalJson<Record<string, { allowedTools?: string[] }>>(LS_PRODUCT_KEYS.androidOverlay, {});
    expect(clearedOverlay.sess_a?.allowedTools).toBeUndefined();
  });

  it('scopes todos via resolveBranchTodos on browser-local branchProductSession and keeps legacy fallback', async () => {
    const storage = createMockStorage();
    (globalThis as { window?: unknown }).window = {
      location: { hostname: 'localhost', protocol: 'http:', port: '5173', pathname: '/', search: '', hash: '' },
      history: { state: null, replaceState: vi.fn() },
      localStorage: storage,
    };
    globalThis.fetch = vi.fn(async () => makeJsonResponse({ ok: false }, 503)) as unknown as typeof fetch;
    await fetchProductBootstrap();

    const now = '2026-12-25T00:00:00Z';
    const sessionWithTodos: PersistentChatSession = {
      sessionId: 'sess_todos_local',
      title: 'Scoped Todos',
      agentId: 'osmat',
      modelId: 'm1',
      harnessMode: 'auto',
      executionPlane: 'phone-direct-api',
      createdAt: now,
      updatedAt: now,
      pinned: false,
      archived: false,
      workspaceLabel: '',
      todos: [
        { id: 't1', title: 'Step 1', status: 'completed' },
        { id: 't2', title: 'Step 2', status: 'pending' },
      ],
      entries: [
        { id: 'u1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'auto', content: 'start' },
        {
          id: 'tr1',
          parentId: 'u1',
          timestamp: now,
          kind: 'tool_result',
          toolName: 'todo_write',
          toolStatus: 'completed',
          harnessMode: 'auto',
          content: JSON.stringify({ ok: true, todos: [{ id: 't1', title: 'Step 1', status: 'in_progress' }] }),
        },
        { id: 'a1', parentId: 'tr1', timestamp: now, kind: 'assistant', harnessMode: 'auto', content: 'mid' },
        {
          id: 'tr2',
          parentId: 'a1',
          timestamp: now,
          kind: 'tool_result',
          toolName: 'todo_write',
          toolStatus: 'completed',
          harnessMode: 'auto',
          content: JSON.stringify({
            ok: true,
            todos: [
              { id: 't1', title: 'Step 1', status: 'completed' },
              { id: 't2', title: 'Step 2', status: 'pending' },
            ],
          }),
        },
      ],
    };
    storage.setItem(LS_PRODUCT_KEYS.sessions, JSON.stringify([sessionWithTodos]));

    // Branch at midpoint a1 -> only t1 in_progress, no future t2
    const midBranch = await branchProductSession('sess_todos_local', 'a1', sessionWithTodos);
    expect(midBranch?.todos).toEqual([{ id: 't1', title: 'Step 1', status: 'in_progress' }]);

    // Branch before any todo_write (u1) -> cleared []
    const earlyBranch = await branchProductSession('sess_todos_local', 'u1', sessionWithTodos);
    expect(earlyBranch?.todos).toEqual([]);

    // Legacy session with zero todo_write entries preserves source todos
    const legacySession: PersistentChatSession = {
      ...sessionWithTodos,
      sessionId: 'sess_legacy_local',
      todos: [{ id: 'leg1', title: 'Legacy item', status: 'pending' }],
      entries: [
        { id: 'lu1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'auto', content: 'hi' },
        { id: 'la1', parentId: 'lu1', timestamp: now, kind: 'assistant', harnessMode: 'auto', content: 'hello' },
      ],
    };
    const legacyBranch = await branchProductSession('sess_legacy_local', 'lu1', legacySession);
    expect(legacyBranch?.todos).toEqual([{ id: 'leg1', title: 'Legacy item', status: 'pending' }]);
  });

  it('projects todos via resolveBranchTodos on browser-local truncateProductSessionEntries and preserves legacy fallback', async () => {
    const storage = createMockStorage();
    (globalThis as { window?: unknown }).window = {
      location: { hostname: 'localhost', protocol: 'http:', port: '5173', pathname: '/', search: '', hash: '' },
      history: { state: null, replaceState: vi.fn() },
      localStorage: storage,
    };

    const now = '2026-12-25T00:00:00Z';
    const sessionWithTodos: PersistentChatSession = {
      sessionId: 'sess_trunc_local',
      title: 'Truncate Todos',
      agentId: 'osmat',
      modelId: 'm1',
      harnessMode: 'auto',
      executionPlane: 'phone-direct-api',
      createdAt: now,
      updatedAt: now,
      pinned: false,
      archived: false,
      workspaceLabel: '',
      todos: [
        { id: 't1', title: 'Step 1', status: 'completed' },
        { id: 't2', title: 'Step 2', status: 'in_progress' },
      ],
      entries: [
        { id: 'u1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'auto', content: 'turn 1' },
        {
          id: 'tr1',
          parentId: 'u1',
          timestamp: now,
          kind: 'tool_result',
          toolName: 'todo_write',
          toolStatus: 'completed',
          harnessMode: 'auto',
          content: JSON.stringify({ ok: true, todos: [{ id: 't1', title: 'Step 1', status: 'in_progress' }] }),
        },
        { id: 'a1', parentId: 'tr1', timestamp: now, kind: 'assistant', harnessMode: 'auto', content: 'reply 1' },
        { id: 'u2', parentId: 'a1', timestamp: now, kind: 'user', harnessMode: 'auto', content: 'turn 2' },
        {
          id: 'tr2',
          parentId: 'u2',
          timestamp: now,
          kind: 'tool_result',
          toolName: 'todo_write',
          toolStatus: 'completed',
          harnessMode: 'auto',
          content: JSON.stringify({
            ok: true,
            todos: [
              { id: 't1', title: 'Step 1', status: 'completed' },
              { id: 't2', title: 'Step 2', status: 'in_progress' },
            ],
          }),
        },
        { id: 'a2', parentId: 'tr2', timestamp: now, kind: 'assistant', harnessMode: 'auto', content: 'reply 2' },
      ],
    };
    const legacySession: PersistentChatSession = {
      ...sessionWithTodos,
      sessionId: 'sess_trunc_legacy',
      todos: [{ id: 'leg1', title: 'Legacy item', status: 'pending' }],
      entries: [
        { id: 'lu1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'auto', content: 'first' },
        { id: 'la1', parentId: 'lu1', timestamp: now, kind: 'assistant', harnessMode: 'auto', content: 'ans' },
        { id: 'lu2', parentId: 'la1', timestamp: now, kind: 'user', harnessMode: 'auto', content: 'second' },
      ],
    };
    storage.setItem(LS_PRODUCT_KEYS.sessions, JSON.stringify([sessionWithTodos, legacySession]));

    // Truncate before u2 (edit & resend turn 2) -> reverts checklist to tr1 snapshot
    const midTrunc = await truncateProductSessionEntries('', 'browser-local', 'sess_trunc_local', { beforeEntryId: 'u2' });
    expect(midTrunc?.todos).toEqual([{ id: 't1', title: 'Step 1', status: 'in_progress' }]);

    // Truncate before u1 (edit & resend turn 1, empty prefix) -> clears checklist to []
    const fullTrunc = await truncateProductSessionEntries('', 'browser-local', 'sess_trunc_local', { beforeEntryId: 'u1' });
    expect(fullTrunc?.entries).toEqual([]);
    expect(fullTrunc?.todos).toEqual([]);

    // Legacy session with zero todo_write entries preserves fallback todos across truncation
    const legacyTrunc = await truncateProductSessionEntries('', 'browser-local', 'sess_trunc_legacy', { beforeEntryId: 'lu2' });
    expect(legacyTrunc?.todos).toEqual([{ id: 'leg1', title: 'Legacy item', status: 'pending' }]);
  });

  it('validates activeLeafId and projects branch todos in applyLocalSessionPatch and browser-local updateProductSession', async () => {
    const storage = createMockStorage();
    (globalThis as { window?: unknown }).window = {
      location: { hostname: 'localhost', protocol: 'http:', port: '5173', pathname: '/', search: '', hash: '' },
      history: { state: null, replaceState: vi.fn() },
      localStorage: storage,
    };
    globalThis.fetch = vi.fn(async () => makeJsonResponse({ ok: false }, 503)) as unknown as typeof fetch;
    await fetchProductBootstrap();

    const now = '2026-12-25T00:00:00Z';
    const branchedSession: PersistentChatSession = {
      sessionId: 'sess_local_patch',
      title: 'Branch Patch',
      agentId: 'osmat',
      modelId: 'm1',
      harnessMode: 'auto',
      executionPlane: 'phone-direct-api',
      createdAt: now,
      updatedAt: now,
      pinned: false,
      archived: false,
      workspaceLabel: '',
      activeLeafId: 'a_main',
      todos: [{ id: 'm1', title: 'Main todo', status: 'in_progress' }],
      entries: [
        { id: 'u1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'auto', content: 'root' },
        {
          id: 'tr_main',
          parentId: 'u1',
          timestamp: now,
          kind: 'tool_result',
          toolName: 'todo_write',
          toolStatus: 'completed',
          harnessMode: 'auto',
          content: JSON.stringify({ ok: true, todos: [{ id: 'm1', title: 'Main todo', status: 'in_progress' }] }),
        },
        { id: 'a_main', parentId: 'tr_main', timestamp: now, kind: 'assistant', harnessMode: 'auto', content: 'main reply' },
        { id: 'a_alt', parentId: 'u1', timestamp: now, kind: 'assistant', harnessMode: 'auto', content: 'alt reply without todos' },
      ],
    };
    const legacySession: PersistentChatSession = {
      ...branchedSession,
      sessionId: 'sess_local_legacy',
      activeLeafId: 'la1',
      todos: [{ id: 'leg1', title: 'Legacy item', status: 'pending' }],
      entries: [
        { id: 'lu1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'auto', content: 'hi' },
        { id: 'la1', parentId: 'lu1', timestamp: now, kind: 'assistant', harnessMode: 'auto', content: 'ans 1' },
        { id: 'la2', parentId: 'lu1', timestamp: now, kind: 'assistant', harnessMode: 'auto', content: 'ans 2' },
      ],
    };
    storage.setItem(LS_PRODUCT_KEYS.sessions, JSON.stringify([branchedSession, legacySession]));

    // 1. Invalid activeLeafId returns null and does NOT mutate localStorage
    const rawBeforeInvalid = storage.getItem(LS_PRODUCT_KEYS.sessions);
    const invalidRes = await updateProductSession('sess_local_patch', { activeLeafId: 'nonexistent_leaf' });
    expect(invalidRes).toBeNull();
    expect(storage.getItem(LS_PRODUCT_KEYS.sessions)).toBe(rawBeforeInvalid);

    // 2. Switching to sibling branch without todo_write clears leaked todos and trims activeLeafId
    const switchedAlt = await updateProductSession('sess_local_patch', { activeLeafId: '  a_alt  ' });
    expect(switchedAlt?.activeLeafId).toBe('a_alt');
    expect(switchedAlt?.todos).toEqual([]);
    const persistedAfterAlt = readLocalJson<PersistentChatSession[]>(LS_PRODUCT_KEYS.sessions, []);
    expect(persistedAfterAlt[0]?.activeLeafId).toBe('a_alt');
    expect(persistedAfterAlt[0]?.todos).toEqual([]);

    // 3. Switching back to main branch restores main branch todos
    const switchedMain = await updateProductSession('sess_local_patch', { activeLeafId: 'a_main' });
    expect(switchedMain?.activeLeafId).toBe('a_main');
    expect(switchedMain?.todos).toEqual([{ id: 'm1', title: 'Main todo', status: 'in_progress' }]);

    // 4. Explicit patch.todos array overrides projection even when activeLeafId changes
    const explicitTodos = [{ id: 'custom1', title: 'Explicit', status: 'completed' as const }];
    const withExplicit = applyLocalSessionPatch(branchedSession, { activeLeafId: 'a_alt', todos: explicitTodos }, now);
    expect(withExplicit?.activeLeafId).toBe('a_alt');
    expect(withExplicit?.todos).toEqual(explicitTodos);

    // 5. activeLeafId: null is preserved without failing lookup; empty/whitespace string deletes activeLeafId
    const nullLeaf = applyLocalSessionPatch(branchedSession, { activeLeafId: null }, now);
    expect(nullLeaf?.activeLeafId).toBeNull();
    expect(nullLeaf?.todos).toEqual([]);

    const clearedLeaf = applyLocalSessionPatch(branchedSession, { activeLeafId: '   ' }, now);
    expect(clearedLeaf).not.toBeNull();
    expect('activeLeafId' in clearedLeaf!).toBe(false);
    expect(clearedLeaf?.todos).toEqual([]);

    // 6. Legacy session with zero todo_write entries keeps fallback todos on branch switch
    const switchedLegacy = await updateProductSession('sess_local_legacy', { activeLeafId: 'la2' });
    expect(switchedLegacy?.activeLeafId).toBe('la2');
    expect(switchedLegacy?.todos).toEqual([{ id: 'leg1', title: 'Legacy item', status: 'pending' }]);

    // 7. createBranchSwitcher surfaces failure toast and leaves state intact on invalid leaf, and syncs todos on valid switch
    let sessionsState: PersistentChatSession[] = [branchedSession];
    const setSessions = (updater: PersistentChatSession[] | ((prev: PersistentChatSession[]) => PersistentChatSession[])) => {
      sessionsState = typeof updater === 'function' ? updater(sessionsState) : updater;
    };
    const toasts: string[] = [];
    const switchBranch = createBranchSwitcher(setSessions, (msg) => toasts.push(msg));

    const failedSwitch = await switchBranch('sess_local_patch', 'missing_leaf');
    expect(failedSwitch).toBe(false);
    expect(toasts.length).toBe(1);
    expect(sessionsState[0]?.activeLeafId).toBe('a_main');
    expect(sessionsState[0]?.todos).toEqual([{ id: 'm1', title: 'Main todo', status: 'in_progress' }]);

    const okSwitch = await switchBranch('sess_local_patch', 'a_alt');
    expect(okSwitch).toBe(true);
    expect(sessionsState[0]?.activeLeafId).toBe('a_alt');
    expect(sessionsState[0]?.todos).toEqual([]);
  });
});
