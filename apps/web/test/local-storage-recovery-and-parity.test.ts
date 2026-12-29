import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';
import {
  BOOTSTRAP_SWR_KEY,
  LS_PRODUCT_KEYS,
  OSMAT_LOCAL_STORAGE_QUOTA_EVENT,
  compactSessionsForQuota,
  onLocalStorageQuotaWarning,
  readBootstrapSwrSnapshot,
  resolveBootstrapSwrScopeKey,
  sortSessionsList,
  writeLocalJson,
} from '../src/state/productAndroidBridge';
import { DEFAULT_PRODUCT_SETTINGS, normalizeProductSettings, saveStandaloneSessionTurn } from '../src/state/productSseClient';
import {
  DEFAULT_BUILTIN_AGENTS,
  DEFAULT_HOST_CAPABILITIES,
  branchProductSession,
  createProductSession,
  fetchProductSession,
} from '../src/state/productApiClient';
import { settlePostRunSession } from '../src/state/productRunReconciliation';

function makeEntry(id: string, kind: SessionTreeEntry['kind'], content: string, parentId: string | null = null): SessionTreeEntry {
  return {
    id,
    parentId,
    kind,
    content,
    timestamp: '2026-12-26T10:00:00.000Z',
  };
}

function makeSession(overrides: Partial<PersistentChatSession> & { sessionId: string }): PersistentChatSession {
  return {
    title: '新建对话',
    pinned: false,
    archived: false,
    workspaceLabel: '',
    modelId: 'gpt-5',
    harnessMode: 'pi-sovereign',
    executionPlane: 'hybrid-auto',
    createdAt: '2026-12-26T09:00:00.000Z',
    updatedAt: '2026-12-26T10:00:00.000Z',
    entries: [],
    todos: [],
    ...overrides,
  };
}

function createQuotaError(message = 'QuotaExceededError'): Error {
  const err = new Error(message);
  err.name = 'QuotaExceededError';
  return err;
}

function installMockWindow(opts?: {
  initial?: Record<string, string>;
  maxTotalBytes?: number;
}) {
  const store = new Map<string, string>(Object.entries(opts?.initial ?? {}));
  const dispatched: CustomEvent[] = [];
  const totalBytes = () => {
    let sum = 0;
    for (const [k, v] of store.entries()) sum += k.length + v.length;
    return sum;
  };
  const localStorage = {
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    setItem: (key: string, value: string) => {
      const str = String(value);
      if (opts?.maxTotalBytes !== undefined) {
        const prevLen = store.has(key) ? key.length + store.get(key)!.length : 0;
        const nextTotal = totalBytes() - prevLen + key.length + str.length;
        if (nextTotal > opts.maxTotalBytes) {
          throw createQuotaError(`Quota exceeded (${nextTotal} > ${opts.maxTotalBytes})`);
        }
      }
      store.set(key, str);
    },
    removeItem: (key: string) => { store.delete(key); },
    clear: () => { store.clear(); },
  };
  vi.stubGlobal('window', {
    localStorage,
    matchMedia: () => ({ matches: false }),
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: (ev: CustomEvent) => {
      dispatched.push(ev);
      return true;
    },
    location: { protocol: 'http:', hostname: 'localhost', port: '5173', pathname: '/', search: '', hash: '', origin: 'http://localhost:5173' },
  });
  return { store, dispatched };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('BUG 1: localStorage QuotaExceededError compaction and explicit warning', () => {
  it('deterministically compacts oldest unpinned non-active sessions first and retries once', () => {
    const oldUnpinned = makeSession({
      sessionId: 'sess_old_unpinned',
      title: 'Old Unpinned',
      pinned: false,
      updatedAt: '2026-12-20T00:00:00.000Z',
      entries: [makeEntry('e1', 'user', 'A'.repeat(1800))],
    });
    const oldPinned = makeSession({
      sessionId: 'sess_old_pinned',
      title: 'Old Pinned',
      pinned: true,
      updatedAt: '2026-12-19T00:00:00.000Z',
      entries: [makeEntry('e2', 'user', 'B'.repeat(900))],
    });
    const active = makeSession({
      sessionId: 'sess_active',
      title: 'Active Session',
      pinned: false,
      updatedAt: '2026-12-26T12:00:00.000Z',
      entries: [makeEntry('e3', 'user', 'C'.repeat(900))],
    });

    const fullPayload = [oldUnpinned, oldPinned, active];
    const fullSize = JSON.stringify(fullPayload).length;
    const { store, dispatched } = installMockWindow({ maxTotalBytes: fullSize - 400 });
    const warnings: Array<{ key: string; activeSessionId?: string }> = [];
    const off = onLocalStorageQuotaWarning((detail) => warnings.push(detail));

    try {
      const result = writeLocalJson(LS_PRODUCT_KEYS.sessions, fullPayload, { activeSessionId: 'sess_active' });
      expect(result.ok).toBe(true);
      expect(result.status).toBe('compacted');
      expect(result.compactedSessions).toBe(1);
      expect(result.compactedEntries).toBe(1);
      expect(warnings).toHaveLength(0);
      expect(dispatched).toHaveLength(0);

      const saved = JSON.parse(store.get(LS_PRODUCT_KEYS.sessions) ?? '[]') as PersistentChatSession[];
      const savedActive = saved.find((s) => s.sessionId === 'sess_active');
      const savedPinned = saved.find((s) => s.sessionId === 'sess_old_pinned');
      const savedOld = saved.find((s) => s.sessionId === 'sess_old_unpinned');
      expect(savedActive?.entries).toHaveLength(1);
      expect(savedPinned?.entries).toHaveLength(1);
      expect(savedOld?.entries).toEqual([]);
    } finally {
      off();
    }
  });

  it('keeps active session in memory, never wipes existing storage, and emits quota warning when compaction cannot fit', () => {
    const existingPinned = makeSession({
      sessionId: 'sess_pinned',
      title: 'Pinned',
      pinned: true,
      updatedAt: '2026-12-20T00:00:00.000Z',
      entries: [makeEntry('e_p', 'user', 'P'.repeat(200))],
    });
    const existingRaw = JSON.stringify([existingPinned]);
    const { store, dispatched } = installMockWindow({
      initial: { [LS_PRODUCT_KEYS.sessions]: existingRaw },
      maxTotalBytes: existingRaw.length + 100,
    });
    const warnings: Array<{ key: string; activeSessionId?: string }> = [];
    const off = onLocalStorageQuotaWarning((detail) => warnings.push(detail));

    try {
      const bigEntry = makeEntry('e_big', 'user', 'X'.repeat(2000));
      const inMemory = saveStandaloneSessionTurn('browser-local', 'sess_active_huge', [bigEntry], undefined, 'Huge Prompt');

      // Active session is returned and preserved in memory
      expect(inMemory).not.toBeNull();
      expect(inMemory?.sessionId).toBe('sess_active_huge');
      expect(inMemory?.entries).toHaveLength(1);
      expect(inMemory?.title).toBe('Huge Prompt');

      // Existing localStorage sessions were NOT silently wiped
      expect(store.get(LS_PRODUCT_KEYS.sessions)).toBe(existingRaw);

      // Explicit quota warning emitted
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toEqual({ key: LS_PRODUCT_KEYS.sessions, activeSessionId: 'sess_active_huge' });
      expect(dispatched.some((ev) => ev.type === OSMAT_LOCAL_STORAGE_QUOTA_EVENT)).toBe(true);
    } finally {
      off();
    }
  });

  it('never compacts pinned or active sessions in compactSessionsForQuota', () => {
    const pinned = makeSession({
      sessionId: 's_pin',
      pinned: true,
      updatedAt: '2026-01-01T00:00:00.000Z',
      entries: [makeEntry('e1', 'user', 'P'.repeat(500))],
    });
    const active = makeSession({
      sessionId: 's_act',
      pinned: false,
      updatedAt: '2026-01-02T00:00:00.000Z',
      entries: [makeEntry('e2', 'user', 'A'.repeat(500))],
    });
    const res = compactSessionsForQuota([pinned, active], 's_act');
    expect(res.compactedSessions).toBe(0);
    expect(res.sessions.map((s) => s.sessionId)).toEqual(['s_pin', 's_act']);
    expect(res.sessions[0]?.entries).toHaveLength(1);
    expect(res.sessions[1]?.entries).toHaveLength(1);
  });

  it('evicts bootstrap SWR cache before compacting inactive sessions when SWR eviction frees enough quota', () => {
    const inactive = makeSession({
      sessionId: 'sess_inactive',
      title: 'Inactive Session',
      updatedAt: '2026-12-20T00:00:00.000Z',
      entries: [makeEntry('e1', 'user', 'I'.repeat(1800))],
    });
    const active = makeSession({
      sessionId: 'sess_active',
      title: 'Active Session',
      updatedAt: '2026-12-26T12:00:00.000Z',
      entries: [makeEntry('e2', 'user', 'A'.repeat(1200))],
    });

    const fullPayload = [inactive, active];
    const fullBytes = LS_PRODUCT_KEYS.sessions.length + JSON.stringify(fullPayload).length;
    const swrBlob = JSON.stringify({ cachedAt: Date.now(), filler: 'S'.repeat(7000) });
    const { store, dispatched } = installMockWindow({
      initial: { [BOOTSTRAP_SWR_KEY]: swrBlob },
      maxTotalBytes: fullBytes + 200,
    });
    const warnings: Array<{ key: string; activeSessionId?: string }> = [];
    const off = onLocalStorageQuotaWarning((detail) => warnings.push(detail));

    try {
      const result = writeLocalJson(LS_PRODUCT_KEYS.sessions, fullPayload, { activeSessionId: 'sess_active' });
      expect(result).toEqual({
        ok: true,
        status: 'compacted',
        key: LS_PRODUCT_KEYS.sessions,
        compactedSessions: 0,
        compactedEntries: 0,
      });
      expect(store.has(BOOTSTRAP_SWR_KEY)).toBe(false);
      expect(warnings).toHaveLength(0);
      expect(dispatched).toHaveLength(0);

      const saved = JSON.parse(store.get(LS_PRODUCT_KEYS.sessions) ?? '[]') as PersistentChatSession[];
      expect(saved.find((s) => s.sessionId === 'sess_inactive')?.entries).toHaveLength(1);
      expect(saved.find((s) => s.sessionId === 'sess_active')?.entries).toHaveLength(1);
    } finally {
      off();
    }
  });

  it('evicts bootstrap SWR cache and escalates to session compaction when SWR eviction alone is insufficient', () => {
    const inactive = makeSession({
      sessionId: 'sess_inactive',
      title: 'Inactive Session',
      updatedAt: '2026-12-20T00:00:00.000Z',
      entries: [makeEntry('e1', 'user', 'I'.repeat(5000))],
    });
    const active = makeSession({
      sessionId: 'sess_active',
      title: 'Active Session',
      updatedAt: '2026-12-26T12:00:00.000Z',
      entries: [makeEntry('e2', 'user', 'A'.repeat(4500))],
    });

    const fullPayload = [inactive, active];
    const fullBytes = LS_PRODUCT_KEYS.sessions.length + JSON.stringify(fullPayload).length;
    const swrBlob = JSON.stringify({ cachedAt: Date.now(), filler: 'S'.repeat(7000) });
    const { store, dispatched } = installMockWindow({
      initial: { [BOOTSTRAP_SWR_KEY]: swrBlob },
      // Full payload + SWR > quota, full payload alone > quota, compacted payload without SWR <= quota.
      maxTotalBytes: fullBytes - 1000,
    });
    const warnings: Array<{ key: string; activeSessionId?: string }> = [];
    const off = onLocalStorageQuotaWarning((detail) => warnings.push(detail));

    try {
      const result = writeLocalJson(LS_PRODUCT_KEYS.sessions, fullPayload, { activeSessionId: 'sess_active' });
      expect(result.ok).toBe(true);
      expect(result.status).toBe('compacted');
      expect(result.compactedSessions).toBe(1);
      expect(result.compactedEntries).toBe(1);
      expect(store.has(BOOTSTRAP_SWR_KEY)).toBe(false);
      expect(warnings).toHaveLength(0);
      expect(dispatched).toHaveLength(0);

      const saved = JSON.parse(store.get(LS_PRODUCT_KEYS.sessions) ?? '[]') as PersistentChatSession[];
      expect(saved.find((s) => s.sessionId === 'sess_active')?.entries).toHaveLength(1);
      expect(saved.find((s) => s.sessionId === 'sess_inactive')?.entries).toEqual([]);
    } finally {
      off();
    }
  });

  it('stops immediately with status error when Stage 1 retry throws a non-quota error without compacting sessions', () => {
    const inactive = makeSession({
      sessionId: 'sess_inactive',
      title: 'Inactive Session',
      updatedAt: '2026-12-20T00:00:00.000Z',
      entries: [makeEntry('e1', 'user', 'I'.repeat(1200))],
    });
    const active = makeSession({
      sessionId: 'sess_active',
      title: 'Active Session',
      updatedAt: '2026-12-26T12:00:00.000Z',
      entries: [makeEntry('e2', 'user', 'A'.repeat(600))],
    });
    const fullPayload = [inactive, active];
    const { store, dispatched } = installMockWindow({
      initial: { [BOOTSTRAP_SWR_KEY]: JSON.stringify({ filler: 'S'.repeat(2000) }) },
    });

    const securityErr = new Error('Storage access denied');
    securityErr.name = 'SecurityError';
    let setCalls = 0;
    const setItemSpy = vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
      setCalls += 1;
      if (setCalls === 1) throw createQuotaError('Quota exceeded');
      throw securityErr;
    });

    const warnings: Array<{ key: string; activeSessionId?: string }> = [];
    const off = onLocalStorageQuotaWarning((detail) => warnings.push(detail));

    try {
      const result = writeLocalJson(LS_PRODUCT_KEYS.sessions, fullPayload, { activeSessionId: 'sess_active' });
      expect(result).toEqual({
        ok: false,
        status: 'error',
        key: LS_PRODUCT_KEYS.sessions,
        error: securityErr,
      });
      expect(setItemSpy).toHaveBeenCalledTimes(2);
      expect(store.has(BOOTSTRAP_SWR_KEY)).toBe(false);
      expect(warnings).toHaveLength(0);
      expect(dispatched).toHaveLength(0);
    } finally {
      off();
    }
  });

  it('escalates to session compaction even if removing bootstrap SWR cache throws', () => {
    const inactive = makeSession({
      sessionId: 'sess_inactive',
      title: 'Inactive Session',
      updatedAt: '2026-12-20T00:00:00.000Z',
      entries: [makeEntry('e1', 'user', 'I'.repeat(2400))],
    });
    const active = makeSession({
      sessionId: 'sess_active',
      title: 'Active Session',
      updatedAt: '2026-12-26T12:00:00.000Z',
      entries: [makeEntry('e2', 'user', 'A'.repeat(600))],
    });
    const fullPayload = [inactive, active];
    const swrBlob = JSON.stringify({ filler: 'S'.repeat(1000) });
    const fullBytes = LS_PRODUCT_KEYS.sessions.length + JSON.stringify(fullPayload).length;
    const swrBytes = BOOTSTRAP_SWR_KEY.length + swrBlob.length;
    const { store } = installMockWindow({
      initial: { [BOOTSTRAP_SWR_KEY]: swrBlob },
      maxTotalBytes: swrBytes + fullBytes - 800,
    });
    vi.spyOn(window.localStorage, 'removeItem').mockImplementation(() => {
      throw new Error('removeItem blocked');
    });

    const result = writeLocalJson(LS_PRODUCT_KEYS.sessions, fullPayload, { activeSessionId: 'sess_active' });
    expect(result.ok).toBe(true);
    expect(result.status).toBe('compacted');
    expect(result.compactedSessions).toBe(1);
    expect(result.compactedEntries).toBe(1);
    expect(store.has(BOOTSTRAP_SWR_KEY)).toBe(true);
  });

  it('emits quota warning when both SWR eviction and session compaction still exceed quota', () => {
    const inactive = makeSession({
      sessionId: 'sess_inactive',
      title: 'Inactive Session',
      updatedAt: '2026-12-20T00:00:00.000Z',
      entries: [makeEntry('e1', 'user', 'I'.repeat(1200))],
    });
    const active = makeSession({
      sessionId: 'sess_active',
      title: 'Active Session',
      updatedAt: '2026-12-26T12:00:00.000Z',
      entries: [makeEntry('e2', 'user', 'A'.repeat(3000))],
    });
    const fullPayload = [inactive, active];
    const { store, dispatched } = installMockWindow({
      initial: { [BOOTSTRAP_SWR_KEY]: JSON.stringify({ filler: 'S'.repeat(2000) }) },
      maxTotalBytes: 1500,
    });
    const warnings: Array<{ key: string; activeSessionId?: string }> = [];
    const off = onLocalStorageQuotaWarning((detail) => warnings.push(detail));

    try {
      const result = writeLocalJson(LS_PRODUCT_KEYS.sessions, fullPayload, { activeSessionId: 'sess_active' });
      expect(result.ok).toBe(false);
      expect(result.status).toBe('quota_exceeded');
      expect(result.compactedSessions).toBe(1);
      expect(result.compactedEntries).toBe(1);
      expect(store.has(BOOTSTRAP_SWR_KEY)).toBe(false);
      expect(warnings).toEqual([{ key: LS_PRODUCT_KEYS.sessions, activeSessionId: 'sess_active' }]);
      expect(dispatched.some((ev) => ev.type === OSMAT_LOCAL_STORAGE_QUOTA_EVENT)).toBe(true);

      const silentResult = writeLocalJson(LS_PRODUCT_KEYS.sessions, fullPayload, {
        activeSessionId: 'sess_active',
        silentQuotaWarning: true,
      });
      expect(silentResult.ok).toBe(false);
      expect(silentResult.status).toBe('quota_exceeded');
      expect(warnings).toHaveLength(1);
    } finally {
      off();
    }
  });

  it('recovers session writes across multiple compaction passes when another key consumes most of localStorage without double-counting', () => {
    const oldUnpinned = Array.from({ length: 10 }, (_, idx) =>
      makeSession({
        sessionId: `sess_old_${String(idx).padStart(2, '0')}`,
        title: `Old ${idx}`,
        pinned: false,
        updatedAt: `2026-12-${String(10 + idx).padStart(2, '0')}T00:00:00.000Z`,
        entries: [makeEntry(`e_old_${idx}`, 'user', 'U'.repeat(550))],
      }),
    );
    const pinned = makeSession({
      sessionId: 'sess_pinned',
      title: 'Pinned',
      pinned: true,
      updatedAt: '2026-12-01T00:00:00.000Z',
      entries: [makeEntry('e_pin', 'user', 'P'.repeat(400))],
    });
    const active = makeSession({
      sessionId: 'sess_active',
      title: 'Active',
      pinned: false,
      updatedAt: '2026-12-26T12:00:00.000Z',
      entries: [makeEntry('e_act', 'user', 'A'.repeat(500))],
    });

    const fullPayload = [...oldUnpinned, pinned, active];
    const { store, dispatched } = installMockWindow({
      initial: { 'osmat.other.blob': 'X'.repeat(6500) },
      maxTotalBytes: 12000,
    });
    const setItemSpy = vi.spyOn(window.localStorage, 'setItem');
    const warnings: Array<{ key: string; activeSessionId?: string }> = [];
    const off = onLocalStorageQuotaWarning((detail) => warnings.push(detail));

    try {
      const result = writeLocalJson(LS_PRODUCT_KEYS.sessions, fullPayload, { activeSessionId: 'sess_active' });
      expect(result.ok).toBe(true);
      expect(result.status).toBe('compacted');
      expect(setItemSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(warnings).toHaveLength(0);
      expect(dispatched).toHaveLength(0);

      const saved = JSON.parse(store.get(LS_PRODUCT_KEYS.sessions) ?? '[]') as PersistentChatSession[];
      const savedById = new Map(saved.map((s) => [s.sessionId, s]));
      expect(savedById.get('sess_pinned')?.entries).toHaveLength(1);
      expect(savedById.get('sess_active')?.entries).toHaveLength(1);

      const uniqueTouched = oldUnpinned.filter((s) => {
        const next = savedById.get(s.sessionId);
        return !next || next.entries.length < s.entries.length;
      }).length;
      expect(result.compactedSessions).toBe(uniqueTouched);
      expect(result.compactedSessions).toBeLessThanOrEqual(oldUnpinned.length);
      expect(result.compactedEntries).toBe(uniqueTouched);
    } finally {
      off();
    }
  });

  it('recovers auxiliary key writes across multiple compaction passes over stored sessions', () => {
    const oldUnpinned = Array.from({ length: 8 }, (_, idx) =>
      makeSession({
        sessionId: `sess_aux_${String(idx).padStart(2, '0')}`,
        title: `Aux ${idx}`,
        pinned: false,
        updatedAt: `2026-12-${String(10 + idx).padStart(2, '0')}T00:00:00.000Z`,
        entries: [makeEntry(`e_aux_${idx}`, 'user', 'M'.repeat(650))],
      }),
    );
    const pinned = makeSession({
      sessionId: 'sess_aux_pinned',
      title: 'Pinned',
      pinned: true,
      updatedAt: '2026-12-01T00:00:00.000Z',
      entries: [makeEntry('e_ap', 'user', 'P'.repeat(300))],
    });
    const active = makeSession({
      sessionId: 'sess_aux_active',
      title: 'Active',
      pinned: false,
      updatedAt: '2026-12-26T12:00:00.000Z',
      entries: [makeEntry('e_aa', 'user', 'A'.repeat(300))],
    });

    const initialSessions = [...oldUnpinned, pinned, active];
    const auxKey = 'osmat.v2.drafts';
    const auxValue = { draft: 'D'.repeat(5500) };
    const { store, dispatched } = installMockWindow({
      initial: { [LS_PRODUCT_KEYS.sessions]: JSON.stringify(initialSessions) },
      maxTotalBytes: 10000,
    });
    const warnings: Array<{ key: string; activeSessionId?: string }> = [];
    const off = onLocalStorageQuotaWarning((detail) => warnings.push(detail));

    try {
      const result = writeLocalJson(auxKey, auxValue, { activeSessionId: 'sess_aux_active' });
      expect(result.ok).toBe(true);
      expect(result.status).toBe('compacted');
      expect(result.key).toBe(auxKey);
      expect(result.compactedSessions).toBeGreaterThan(0);
      expect(result.compactedSessions).toBeLessThanOrEqual(oldUnpinned.length);
      expect(store.get(auxKey)).toBe(JSON.stringify(auxValue));
      expect(warnings).toHaveLength(0);
      expect(dispatched).toHaveLength(0);

      const saved = JSON.parse(store.get(LS_PRODUCT_KEYS.sessions) ?? '[]') as PersistentChatSession[];
      expect(saved.find((s) => s.sessionId === 'sess_aux_pinned')?.entries).toHaveLength(1);
      expect(saved.find((s) => s.sessionId === 'sess_aux_active')?.entries).toHaveLength(1);
    } finally {
      off();
    }
  });

  it('preserves existing storage and emits quota warning after multi-pass compaction exhausts all evictable sessions', () => {
    const existingRaw = JSON.stringify([makeSession({ sessionId: 'sess_existing', pinned: true })]);
    const unpinned = Array.from({ length: 3 }, (_, idx) =>
      makeSession({
        sessionId: `sess_evict_${idx}`,
        updatedAt: `2026-12-${String(10 + idx).padStart(2, '0')}T00:00:00.000Z`,
        entries: [makeEntry(`e_ev_${idx}`, 'user', 'E'.repeat(500))],
      }),
    );
    const pinned = makeSession({
      sessionId: 'sess_keep_pinned',
      pinned: true,
      updatedAt: '2026-12-01T00:00:00.000Z',
      entries: [makeEntry('e_kp', 'user', 'P'.repeat(1200))],
    });
    const active = makeSession({
      sessionId: 'sess_keep_active',
      updatedAt: '2026-12-26T12:00:00.000Z',
      entries: [makeEntry('e_ka', 'user', 'A'.repeat(1200))],
    });

    const { store, dispatched } = installMockWindow({
      initial: { [LS_PRODUCT_KEYS.sessions]: existingRaw },
      maxTotalBytes: 2000,
    });
    const warnings: Array<{ key: string; activeSessionId?: string }> = [];
    const off = onLocalStorageQuotaWarning((detail) => warnings.push(detail));

    try {
      const result = writeLocalJson(LS_PRODUCT_KEYS.sessions, [...unpinned, pinned, active], {
        activeSessionId: 'sess_keep_active',
      });
      expect(result.ok).toBe(false);
      expect(result.status).toBe('quota_exceeded');
      expect(result.compactedSessions).toBe(unpinned.length);
      expect(result.compactedEntries).toBe(unpinned.length);
      expect(store.get(LS_PRODUCT_KEYS.sessions)).toBe(existingRaw);
      expect(warnings).toEqual([{ key: LS_PRODUCT_KEYS.sessions, activeSessionId: 'sess_keep_active' }]);
      expect(dispatched.some((ev) => ev.type === OSMAT_LOCAL_STORAGE_QUOTA_EVENT)).toBe(true);
    } finally {
      off();
    }
  });

  it('terminates cleanly on zero progress or when serialized payload length stops shrinking', () => {
    const pinned = makeSession({
      sessionId: 'sess_only_pinned',
      pinned: true,
      entries: [makeEntry('e_p', 'user', 'P'.repeat(600))],
    });
    const active = makeSession({
      sessionId: 'sess_only_active',
      entries: [makeEntry('e_a', 'user', 'A'.repeat(600))],
    });
    installMockWindow({ maxTotalBytes: 200 });
    const zeroProgressSpy = vi.spyOn(window.localStorage, 'setItem');
    const zeroRes = writeLocalJson(LS_PRODUCT_KEYS.sessions, [pinned, active], {
      activeSessionId: 'sess_only_active',
      silentQuotaWarning: true,
    });
    expect(zeroRes.ok).toBe(false);
    expect(zeroRes.status).toBe('quota_exceeded');
    expect(zeroProgressSpy).toHaveBeenCalledTimes(1);

    // Raw unnormalized session whose normalized + compacted JSON is longer than the original payload
    const minimalRaw = [{ sessionId: 's_min', entries: [makeEntry('e_min', 'user', 'x')] }];
    installMockWindow({ maxTotalBytes: 50 });
    const nonShrinkSpy = vi.spyOn(window.localStorage, 'setItem');
    const nonShrinkRes = writeLocalJson(LS_PRODUCT_KEYS.sessions, minimalRaw, {
      silentQuotaWarning: true,
    });
    expect(nonShrinkRes.ok).toBe(false);
    expect(nonShrinkRes.status).toBe('quota_exceeded');
    expect(nonShrinkSpy).toHaveBeenCalledTimes(1);
  });
});

describe('BUG 2: Corrupt or missing entries/todos hydration recovery', () => {
  it('normalizes missing entries and todos arrays in sortSessionsList and fetchProductSession while quarantining unrecoverable items', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const intact = makeSession({
      sessionId: 's_intact',
      title: 'Intact',
      updatedAt: '2026-12-25T00:00:00.000Z',
      entries: [makeEntry('e1', 'user', 'hello')],
      todos: [{ id: 't1', content: 'check', status: 'pending' }],
    });
    const partialMissingArrays = {
      sessionId: 's_partial',
      title: 'Partial',
      pinned: false,
      archived: false,
      updatedAt: '2026-12-26T00:00:00.000Z',
    };
    const corruptEntries = {
      sessionId: 's_bad_entries',
      title: 'Bad Entries',
      updatedAt: '2026-12-24T00:00:00.000Z',
      entries: [null, 'oops', { noId: true }, makeEntry('e_ok', 'assistant', 'kept')],
      todos: 'not-an-array',
    };

    const rawList = [null, 42, { title: 'missing-id' }, intact, partialMissingArrays, corruptEntries];
    const sorted = sortSessionsList(rawList as unknown as PersistentChatSession[]);
    expect(sorted.map((s) => s.sessionId)).toEqual(['s_partial', 's_intact', 's_bad_entries']);
    expect(sorted[0]?.entries).toEqual([]);
    expect(sorted[0]?.todos).toEqual([]);
    expect(sorted[1]?.entries).toHaveLength(1);
    expect(sorted[1]?.todos).toHaveLength(1);
    expect(sorted[2]?.entries).toHaveLength(1);
    expect(sorted[2]?.entries[0]?.id).toBe('e_ok');
    expect(sorted[2]?.todos).toEqual([]);
    expect(warn).toHaveBeenCalled();

    installMockWindow({
      initial: { [LS_PRODUCT_KEYS.sessions]: JSON.stringify(rawList) },
    });
    const fetchedPartial = await fetchProductSession('s_partial');
    expect(fetchedPartial?.entries).toEqual([]);
    expect(fetchedPartial?.todos).toEqual([]);
  });

  it('normalizes malformed session records in readBootstrapSwrSnapshot without throwing', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    installMockWindow();
    const scopeKey = resolveBootstrapSwrScopeKey();
    window.localStorage.setItem(
      BOOTSTRAP_SWR_KEY,
      JSON.stringify({
        cachedAt: Date.now(),
        scopeKey,
        connectionMode: 'browser-local',
        settings: DEFAULT_PRODUCT_SETTINGS,
        sessions: [
          null,
          { title: 'orphan' },
          { sessionId: 'swr_missing_arrays', title: 'SWR Partial', updatedAt: '2026-12-26T10:00:00.000Z' },
        ],
      }),
    );

    const snapshot = readBootstrapSwrSnapshot({
      normalizeSettings: normalizeProductSettings,
      defaultCaps: DEFAULT_HOST_CAPABILITIES,
      defaultAgents: DEFAULT_BUILTIN_AGENTS,
    });
    expect(snapshot).not.toBeNull();
    expect(snapshot?.sessions).toHaveLength(1);
    expect(snapshot?.sessions[0]?.sessionId).toBe('swr_missing_arrays');
    expect(snapshot?.sessions[0]?.entries).toEqual([]);
    expect(snapshot?.sessions[0]?.todos).toEqual([]);
  });
});

describe('BUG 3: Default Chinese title "新建对话" auto-title persistence', () => {
  it('replaces "新建对话" with autoTitle in saveStandaloneSessionTurn and preserves it across settlePostRunSession', async () => {
    installMockWindow();
    const created = await createProductSession({ sessionId: 'sess_zh_default' });
    expect(created?.title).toBe('新建对话');

    const userEntry = makeEntry('u1', 'user', '帮我重构登录流程');
    const assistantEntry = makeEntry('a1', 'assistant', '好的，我们来分析登录流程。', 'u1');

    let stateSessions: PersistentChatSession[] = created ? [created] : [];
    const setSessions = vi.fn((updater: PersistentChatSession[] | ((prev: PersistentChatSession[]) => PersistentChatSession[])) => {
      stateSessions = typeof updater === 'function' ? updater(stateSessions) : updater;
    });

    await settlePostRunSession({
      connectionMode: 'browser-local',
      sessionId: 'sess_zh_default',
      myEpoch: 1,
      runEpochRef: { current: 1 },
      deletedSessionIdsRef: { current: new Set() },
      liveEntries: [userEntry, assistantEntry],
      accTodos: undefined,
      autoTitle: '帮我重构登录流程',
      mutatedStateTools: false,
      sawRunError: false,
      userEntry,
      preRunEntryIds: new Set(),
      runAgentId: 'osmat',
      setSessions,
      refreshAgentHub: vi.fn(async () => {}),
      refreshBootstrap: vi.fn(async () => {}),
    });

    expect(stateSessions[0]?.title).toBe('帮我重构登录流程');
    const persisted = await fetchProductSession('sess_zh_default');
    expect(persisted?.title).toBe('帮我重构登录流程');

    // Subsequent turns must NOT overwrite a non-default title
    const secondTurn = saveStandaloneSessionTurn(
      'browser-local',
      'sess_zh_default',
      [makeEntry('u2', 'user', '第二轮追问', 'a1')],
      undefined,
      '第二轮追问',
    );
    expect(secondTurn?.title).toBe('帮我重构登录流程');
  });
});

describe('BUG 4: branchProductSession preserves workspace and agent metadata', () => {
  it('forwards workspacePath, workspaceLabel, agentId, and strengthProfile on browser-local branch', async () => {
    installMockWindow();
    const source = await createProductSession({
      sessionId: 'sess_parent',
      title: 'Workspace Session',
      workspacePath: '/projects/osmat-demo',
      workspaceLabel: 'Osmat Demo Custom',
      agentId: 'codex-agent',
      strengthProfile: 'strong-pi',
      modelId: 'gpt-5',
      effort: 'high',
      harnessMode: 'pi-sovereign',
      executionPlane: 'local-host',
      allowedTools: ['read_file'],
    });
    expect(source).not.toBeNull();

    const u1 = makeEntry('u1', 'user', 'first prompt');
    const a1 = makeEntry('a1', 'assistant', 'first reply', 'u1');
    const savedParent = saveStandaloneSessionTurn('browser-local', 'sess_parent', [u1, a1]);
    expect(savedParent?.entries).toHaveLength(2);

    const branched = await branchProductSession('sess_parent', 'a1');
    expect(branched).not.toBeNull();
    expect(branched?.parentSessionId).toBe('sess_parent');
    expect(branched?.branchedFromEntryId).toBe('a1');
    expect(branched?.workspacePath).toBe('/projects/osmat-demo');
    expect(branched?.workspaceLabel).toBe('Osmat Demo Custom');
    expect(branched?.agentId).toBe('codex-agent');
    expect(branched?.strengthProfile).toBe('strong-pi');
    expect(branched?.allowedTools).toEqual(['read_file']);
    expect(branched?.entries.map((e) => e.id)).toEqual(['u1', 'a1']);

    const reloaded = await fetchProductSession(branched!.sessionId);
    expect(reloaded?.workspacePath).toBe('/projects/osmat-demo');
    expect(reloaded?.workspaceLabel).toBe('Osmat Demo Custom');
    expect(reloaded?.agentId).toBe('codex-agent');
    expect(reloaded?.strengthProfile).toBe('strong-pi');
  });
});
