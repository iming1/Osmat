/**
 * Regression Suite for Strict Permission Mode in Remote Preference Sync.
 * Verifies `isComposerPermission`, `parseSharedComposer`, `rememberRemoteSession`/`syncSessionChoice`
 * with `permissionMode: 'strict'`, multi-account/endpoint isolation, rapid ABA toggles, and legacy/business 404 guards.
 * Author: Tanner
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseSharedComposer } from '../src/lib/agenthubRemoteClient';
import { isComposerPermission } from '../src/lib/composerPermissions';
import {
  getPendingPreferenceCount,
  getRemoteComposerSyncStatus,
  rememberRemoteSession,
  resetRemotePreferenceStateForTest,
  sessionChoice,
  setRemotePreferenceScope,
  syncSessionChoice,
} from '../src/state/remoteSessionPreferences';
import { readRemoteChoice } from '../src/state/useRemoteComposerPreferences';

function stubStorageWindow() {
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  };
  vi.stubGlobal('window', {
    localStorage: storage,
    sessionStorage: storage,
    location: new URL('http://localhost/'),
  });
  return { store };
}

describe('Strict permission mode in remote preference sync', () => {
  beforeEach(() => {
    resetRemotePreferenceStateForTest();
    stubStorageWindow();
  });

  afterEach(() => {
    resetRemotePreferenceStateForTest();
    vi.unstubAllGlobals();
  });

  it('validates all COMPOSER_PERMISSIONS in isComposerPermission and parseSharedComposer while ignoring invalid or omitted modes', () => {
    expect(isComposerPermission('strict')).toBe(true);
    expect(isComposerPermission('auto')).toBe(true);
    expect(isComposerPermission('bypassPermissions')).toBe(true);
    expect(isComposerPermission('default')).toBe(false);
    expect(isComposerPermission('')).toBe(false);
    expect(isComposerPermission(null)).toBe(false);
    expect(isComposerPermission(undefined)).toBe(false);
    expect(isComposerPermission(42)).toBe(false);

    for (const mode of ['strict', 'auto', 'bypassPermissions'] as const) {
      expect(parseSharedComposer({
        revision: 3,
        model: 'gpt-5.4',
        custom: true,
        effort: 'high',
        permissionMode: mode,
      })).toEqual({
        revision: 3,
        model: 'gpt-5.4',
        custom: true,
        effort: 'high',
        permissionMode: mode,
      });
    }

    // Legacy gateways omitting permissionMode still parse revision/model/custom/effort cleanly
    expect(parseSharedComposer({
      revision: 2,
      model: 'o3',
      custom: false,
      effort: 'medium',
    })).toEqual({
      revision: 2,
      model: 'o3',
      custom: false,
      effort: 'medium',
    });

    // Unknown or corrupted permissionMode strings are ignored cleanly
    expect(parseSharedComposer({
      revision: 4,
      model: 'gpt-5.4',
      effort: 'low',
      permissionMode: 'unknown_mode',
    })).toEqual({
      revision: 4,
      model: 'gpt-5.4',
      custom: false,
      effort: 'low',
    });
  });

  it('sends permissionMode strict in one POST and retains it across snapshots and subsequent effort/model edits', async () => {
    setRemotePreferenceScope({ endpoint: 'https://gw.example', account: 'acct-1' });
    const baseSession = {
      runnerId: 'pc',
      hubSessionId: 'hub-strict',
      agent: 'codex',
      workspacePath: '/repo',
      composer: { revision: 1, model: 'gpt-5.4', effort: 'medium', permissionMode: 'bypassPermissions' as const },
    };

    const postedBodies: string[] = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const bodyStr = typeof init?.body === 'string' ? init.body : '';
      postedBodies.push(bodyStr);
      const patch = JSON.parse(bodyStr) as Record<string, unknown>;
      if (postedBodies.length === 1) {
        return Response.json({
          composer: { revision: 2, model: 'gpt-5.4', effort: 'medium', permissionMode: patch.permissionMode },
        });
      }
      if (postedBodies.length === 2) {
        return Response.json({
          composer: { revision: 3, model: 'gpt-5.4', effort: patch.effort, permissionMode: 'strict' },
        });
      }
      return Response.json({
        composer: { revision: 4, model: patch.model, custom: patch.custom === true, effort: 'high', permissionMode: 'strict' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    // 1. Selecting strict queues 1 pending entry and sends 1 POST with { permissionMode: 'strict' }
    rememberRemoteSession(
      'pc',
      'hub-strict',
      { model: 'gpt-5.4', custom: false, effort: 'medium', permissionMode: 'strict' },
      { permissionMode: 'strict' },
      { composer: baseSession.composer, observeCapability: true },
    );
    expect(getPendingPreferenceCount()).toBe(1);
    expect(sessionChoice(baseSession).permissionMode).toBe('strict');

    await syncSessionChoice(baseSession);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(postedBodies[0])).toEqual({ permissionMode: 'strict' });
    expect(getPendingPreferenceCount()).toBe(0);

    // 2. Subsequent gateway snapshot with strict preserves strict (no revert to bypassPermissions)
    const rev2Session = {
      ...baseSession,
      composer: parseSharedComposer({ revision: 2, model: 'gpt-5.4', effort: 'medium', permissionMode: 'strict' })!,
    };
    expect(rev2Session.composer.permissionMode).toBe('strict');
    expect(readRemoteChoice(rev2Session)).toMatchObject({
      model: 'gpt-5.4',
      effort: 'medium',
      permissionMode: 'strict',
    });

    // 3. Subsequent effort edit retains strict
    rememberRemoteSession(
      'pc',
      'hub-strict',
      { model: 'gpt-5.4', custom: false, effort: 'high', permissionMode: 'strict' },
      { effort: 'high' },
      { composer: rev2Session.composer, observeCapability: true },
    );
    await syncSessionChoice(rev2Session);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(postedBodies[1])).toEqual({ effort: 'high' });

    const rev3Session = {
      ...baseSession,
      composer: parseSharedComposer({ revision: 3, model: 'gpt-5.4', effort: 'high', permissionMode: 'strict' })!,
    };
    expect(readRemoteChoice(rev3Session)).toMatchObject({
      model: 'gpt-5.4',
      effort: 'high',
      permissionMode: 'strict',
    });

    // 4. Subsequent model edit retains strict
    rememberRemoteSession(
      'pc',
      'hub-strict',
      { model: 'o3', custom: false, effort: 'high', permissionMode: 'strict' },
      { model: 'o3', custom: false },
      { composer: rev3Session.composer, observeCapability: true },
    );
    await syncSessionChoice(rev3Session);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(JSON.parse(postedBodies[2])).toEqual({ model: 'o3', custom: false });

    const rev4Session = {
      ...baseSession,
      composer: parseSharedComposer({ revision: 4, model: 'o3', custom: false, effort: 'high', permissionMode: 'strict' })!,
    };
    expect(readRemoteChoice(rev4Session)).toMatchObject({
      model: 'o3',
      effort: 'high',
      permissionMode: 'strict',
    });
  });

  it('isolates strict permission preferences across accounts and endpoints', () => {
    const scopeA = { endpoint: 'https://gw-a.example', account: 'acct-a' };
    const scopeB = { endpoint: 'https://gw-a.example', account: 'acct-b' };
    const scopeOtherEndpoint = { endpoint: 'https://gw-b.example', account: 'acct-a' };
    const session = {
      runnerId: 'pc',
      hubSessionId: 'hub-iso',
      agent: 'codex',
      workspacePath: '/repo',
      composer: { revision: 1, model: 'gpt-5.4', effort: 'medium', permissionMode: 'bypassPermissions' as const },
    };

    setRemotePreferenceScope(scopeA);
    rememberRemoteSession(
      'pc',
      'hub-iso',
      { model: 'gpt-5.4', custom: false, effort: 'medium', permissionMode: 'strict' },
      { permissionMode: 'strict' },
    );
    expect(getPendingPreferenceCount()).toBe(1);
    expect(readRemoteChoice(session).permissionMode).toBe('strict');

    // Different account on same endpoint sees zero leakage
    setRemotePreferenceScope(scopeB);
    expect(getPendingPreferenceCount()).toBe(0);
    expect(readRemoteChoice(session).permissionMode).toBe('bypassPermissions');

    // Same account on different endpoint sees zero leakage
    setRemotePreferenceScope(scopeOtherEndpoint);
    expect(getPendingPreferenceCount()).toBe(0);
    expect(readRemoteChoice(session).permissionMode).toBe('bypassPermissions');

    // Switching back to scopeA preserves strict pending patch
    setRemotePreferenceScope(scopeA);
    expect(getPendingPreferenceCount()).toBe(1);
    expect(readRemoteChoice(session).permissionMode).toBe('strict');
  });

  it('preserves rapid ABA permissionMode toggles involving strict via monotonic field tokens', async () => {
    setRemotePreferenceScope({ endpoint: 'https://gw.example', account: 'acct-aba' });
    const session = {
      runnerId: 'pc',
      hubSessionId: 'hub-aba',
      agent: 'codex',
      workspacePath: '/repo',
      composer: { revision: 1, model: 'gpt-5.4', effort: 'medium', permissionMode: 'auto' as const },
    };

    let resolveFirst!: (res: Response) => void;
    const posted: Array<Record<string, unknown>> = [];
    const abaFetch = vi.fn()
      .mockImplementationOnce((_url: string | URL | Request, init?: RequestInit) => {
        posted.push(JSON.parse(String(init?.body ?? '{}')));
        return new Promise<Response>((r) => { resolveFirst = r; });
      })
      .mockImplementationOnce(async (_url: string | URL | Request, init?: RequestInit) => {
        posted.push(JSON.parse(String(init?.body ?? '{}')));
        return Response.json({
          composer: { revision: 3, model: 'gpt-5.4', effort: 'medium', permissionMode: 'strict' },
        });
      });
    vi.stubGlobal('fetch', abaFetch);

    // A: strict (starts first POST)
    rememberRemoteSession(
      'pc',
      'hub-aba',
      { model: 'gpt-5.4', custom: false, effort: 'medium', permissionMode: 'strict' },
      { permissionMode: 'strict' },
    );
    const inFlightSync = syncSessionChoice(session);

    // B -> A while first POST is in flight: bypassPermissions -> strict
    rememberRemoteSession(
      'pc',
      'hub-aba',
      { model: 'gpt-5.4', custom: false, effort: 'medium', permissionMode: 'bypassPermissions' },
      { permissionMode: 'bypassPermissions' },
    );
    rememberRemoteSession(
      'pc',
      'hub-aba',
      { model: 'gpt-5.4', custom: false, effort: 'medium', permissionMode: 'strict' },
      { permissionMode: 'strict' },
    );

    resolveFirst(Response.json({
      composer: { revision: 2, model: 'gpt-5.4', effort: 'medium', permissionMode: 'strict' },
    }));
    await inFlightSync;

    expect(abaFetch).toHaveBeenCalledTimes(2);
    expect(posted).toEqual([{ permissionMode: 'strict' }, { permissionMode: 'strict' }]);
    expect(getPendingPreferenceCount()).toBe(0);
    expect(sessionChoice({
      ...session,
      composer: { revision: 3, model: 'gpt-5.4', effort: 'medium', permissionMode: 'strict' },
    })).toMatchObject({ permissionMode: 'strict', revision: 3 });
  });

  it('does not blacklist gateway on business 404 when syncing strict permissionMode', async () => {
    setRemotePreferenceScope({ endpoint: 'https://modern-strict.example', account: 'acct-1' });
    const onFail = vi.fn();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(
      Response.json({ error: 'session_not_found' }, { status: 404 }),
    ));
    const session = {
      runnerId: 'pc',
      hubSessionId: 'unbound-strict',
      composer: { revision: 1, model: 'gpt-5.4', effort: 'medium', permissionMode: 'auto' as const },
    };

    rememberRemoteSession(
      session.runnerId,
      session.hubSessionId,
      { model: 'gpt-5.4', custom: false, effort: 'medium', permissionMode: 'strict' },
      { permissionMode: 'strict' },
    );
    await syncSessionChoice(session, onFail);

    expect(getRemoteComposerSyncStatus()).toBe('supported');
    expect(onFail).toHaveBeenCalledTimes(1);
    expect(getPendingPreferenceCount()).toBe(1);
  });
});
