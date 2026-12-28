/**
 * Behavioral regression tests for unsupported composer pending-patch cleanup
 * and scope-generation fencing in `remoteSessionPreferences.ts`.
 * Author: Tanner
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getPendingPreferenceCount,
  getRemoteComposerSyncStatus,
  rememberRemoteSession,
  resetRemotePreferenceStateForTest,
  sessionChoice,
  setRemotePreferenceScope,
  syncSessionChoice,
} from '../src/state/remoteSessionPreferences';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() { return store.size; },
    clear() { store.clear(); },
    getItem(key: string) { return store.has(key) ? store.get(key)! : null; },
    key(index: number) { return [...store.keys()][index] ?? null; },
    removeItem(key: string) { store.delete(key); },
    setItem(key: string, value: string) { store.set(key, String(value)); },
  };
}

describe('remoteSessionPreferences unsupported pending cleanup and scope fencing', () => {
  beforeEach(() => {
    const localStorage = createMemoryStorage();
    vi.stubGlobal('window', {
      localStorage,
      location: { origin: 'https://osmat.example.test', pathname: '/', search: '', hash: '' },
    });
    vi.stubGlobal('localStorage', localStorage);
    resetRemotePreferenceStateForTest();
  });

  afterEach(() => {
    resetRemotePreferenceStateForTest();
    vi.unstubAllGlobals();
  });

  it('clears pending preference count to 0 when syncSessionChoice sees composer === undefined while preserving local choice', async () => {
    const scopeA = { endpoint: 'https://legacy-gw.example.test', account: 'acct-a', explicitAccount: true };
    const choice = { model: 'o3', custom: false, effort: 'high', permissionMode: 'auto' as const };
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    setRemotePreferenceScope(scopeA);
    rememberRemoteSession('pc', 'hub-1', choice, { effort: 'high' });
    expect(getPendingPreferenceCount(scopeA)).toBe(1);

    const onFailure = vi.fn();
    await syncSessionChoice({ runnerId: 'pc', hubSessionId: 'hub-1', composer: undefined }, onFailure, scopeA);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();
    expect(getRemoteComposerSyncStatus(scopeA)).toBe('unsupported');
    expect(getPendingPreferenceCount(scopeA)).toBe(0);
    expect(sessionChoice({ runnerId: 'pc', hubSessionId: 'hub-1', composer: undefined }, scopeA)).toMatchObject(choice);
  });

  it('blocks stale in-flight sync completion and recursive retry after setRemotePreferenceScope switches to scopeB', async () => {
    const scopeA = { endpoint: 'https://gw-a.example.test', account: 'acct-a', explicitAccount: true };
    const scopeB = { endpoint: 'https://gw-b.example.test', account: 'acct-b', explicitAccount: true };
    const session = { runnerId: 'pc', hubSessionId: 'hub-scope-switch', composer: null };
    const initialChoice = { model: 'o3', custom: false, effort: 'high', permissionMode: 'auto' as const };
    const followUpChoice = { ...initialChoice, effort: 'medium' };

    let resolveReqA!: (res: Response) => void;
    const reqA = new Promise<Response>((resolve) => { resolveReqA = resolve; });
    const fetchMock = vi.fn().mockReturnValueOnce(reqA);
    vi.stubGlobal('fetch', fetchMock);

    setRemotePreferenceScope(scopeA);
    rememberRemoteSession('pc', 'hub-scope-switch', initialChoice, { effort: 'high' });

    const onFailure = vi.fn();
    const syncA = syncSessionChoice(session, onFailure, scopeA);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Queue a second local edit on scopeA while the first request is still in flight,
    // which would otherwise trigger a recursive follow-up POST after reqA resolves.
    rememberRemoteSession('pc', 'hub-scope-switch', followUpChoice, { effort: 'medium' });

    // Switch active scope to scopeB without calling clearPlatformTenantCaches().
    setRemotePreferenceScope(scopeB);

    resolveReqA(Response.json({
      composer: { revision: 2, model: 'o3', effort: 'high', permissionMode: 'auto' },
    }));
    await syncA;

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onFailure).not.toHaveBeenCalled();
    expect(getRemoteComposerSyncStatus(scopeA)).toBe('unknown');
    expect(getRemoteComposerSyncStatus(scopeB)).toBe('unknown');
    expect(getPendingPreferenceCount(scopeA)).toBe(1);
  });

  it('ignores stale in-flight sync 404/error after switching scope to scopeB', async () => {
    const scopeA = { endpoint: 'https://gw-a-err.example.test', account: 'acct-a', explicitAccount: true };
    const scopeB = { endpoint: 'https://gw-b-err.example.test', account: 'acct-b', explicitAccount: true };
    const session = { runnerId: 'pc', hubSessionId: 'hub-scope-err', composer: null };
    const choice = { model: 'o3', custom: false, effort: 'high', permissionMode: 'auto' as const };

    let resolveReqA!: (res: Response) => void;
    const reqA = new Promise<Response>((resolve) => { resolveReqA = resolve; });
    const fetchMock = vi.fn().mockReturnValueOnce(reqA);
    vi.stubGlobal('fetch', fetchMock);

    setRemotePreferenceScope(scopeA);
    rememberRemoteSession('pc', 'hub-scope-err', choice, { effort: 'high' });
    const onFailure = vi.fn();
    const syncA = syncSessionChoice(session, onFailure, scopeA);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    setRemotePreferenceScope(scopeB);
    resolveReqA(Response.json({ error: 'route_not_found' }, { status: 404 }));
    await syncA;

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onFailure).not.toHaveBeenCalled();
    expect(getRemoteComposerSyncStatus(scopeA)).toBe('unknown');
    expect(getPendingPreferenceCount(scopeA)).toBe(1);
  });

  it('handles rapid scopeA -> scopeB -> scopeA without stuck locks, stale mutations, or releasing a fresh lock', async () => {
    const scopeA = { endpoint: 'https://gw-aba.example.test', account: 'acct-a', explicitAccount: true };
    const scopeB = { endpoint: 'https://gw-b2.example.test', account: 'acct-b', explicitAccount: true };
    const session = { runnerId: 'pc', hubSessionId: 'hub-aba', composer: null };
    const choice1 = { model: 'o3', custom: false, effort: 'low', permissionMode: 'auto' as const };
    const choice2 = { model: 'o3', custom: false, effort: 'high', permissionMode: 'auto' as const };

    let resolveStale!: (res: Response) => void;
    let resolveFresh!: (res: Response) => void;
    const stalePromise = new Promise<Response>((resolve) => { resolveStale = resolve; });
    const freshPromise = new Promise<Response>((resolve) => { resolveFresh = resolve; });
    const fetchMock = vi.fn()
      .mockReturnValueOnce(stalePromise)
      .mockReturnValueOnce(freshPromise);
    vi.stubGlobal('fetch', fetchMock);

    setRemotePreferenceScope(scopeA);
    rememberRemoteSession('pc', 'hub-aba', choice1, { effort: 'low' });
    const onStaleFailure = vi.fn();
    const staleSync = syncSessionChoice(session, onStaleFailure, scopeA);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Rapid A -> B -> A transition before staleSync finishes.
    setRemotePreferenceScope(scopeB);
    setRemotePreferenceScope(scopeA);

    // Fresh sync on scopeA must NOT be blocked by the stale lock.
    rememberRemoteSession('pc', 'hub-aba', choice2, { effort: 'high' });
    const freshSync = syncSessionChoice(session, undefined, scopeA);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Stale completion must not mutate capability, overwrite revision, fire follow-up writes, or release freshSync's lock.
    resolveStale(Response.json({
      composer: { revision: 10, model: 'o3', effort: 'low', permissionMode: 'auto' },
    }));
    await staleSync;
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onStaleFailure).not.toHaveBeenCalled();
    expect(getRemoteComposerSyncStatus(scopeA)).toBe('unknown');

    // Fresh lock must still deduplicate concurrent calls until freshSync finishes.
    await syncSessionChoice(session, undefined, scopeA);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    resolveFresh(Response.json({
      composer: { revision: 3, model: 'o3', effort: 'high', permissionMode: 'auto' },
    }));
    await freshSync;

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getRemoteComposerSyncStatus(scopeA)).toBe('supported');
    expect(getPendingPreferenceCount(scopeA)).toBe(0);
    expect(sessionChoice(session, scopeA)).toMatchObject({
      revision: 3,
      model: 'o3',
      effort: 'high',
      permissionMode: 'auto',
    });
  });
});
