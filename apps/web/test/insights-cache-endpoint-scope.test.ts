/**
 * Regression suite for:
 * 1. `agenthubInsightsCache` endpointKey scoping & `exceptScope` preservation on endpoint switch
 * 2. `AgentHubInsightsPanel` zero cross-account bleed & no silent abort on parent effect order
 * 3. `SettingsUsagePanel` `--` unknown-state rendering when disconnected, loading, or errored without cache
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockFetchRemoteUsageSummary = vi.fn();

vi.mock('../src/lib/agenthubRemoteClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/agenthubRemoteClient')>();
  return {
    ...actual,
    fetchRemoteUsageSummary: (...args: unknown[]) => mockFetchRemoteUsageSummary(...args),
  };
});

import {
  clearAgentHubInsightsCache,
  fetchCachedUsageSummary,
  getCachedUsageSummaryMeta,
} from '../src/lib/agenthubInsightsCache';
import { I18nProvider } from '../src/i18n/messages';
import { AgentHubInsightsPanel } from '../src/components/AgentHubInsightsPanel';
import { SettingsUsagePanel } from '../src/components/SettingsUsagePanel';
import type { RemoteUsageSummaryResponse } from '../src/lib/agenthubRemoteClient';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';

function makeSummary(tokens: number, cost: number): RemoteUsageSummaryResponse {
  return {
    period: '7d',
    aggregate: {
      tokens,
      input: Math.floor(tokens * 0.7),
      output: Math.floor(tokens * 0.3),
      cache_read: 0,
      cache_write: 0,
      cost,
      calls: 10,
      sessions: 2,
      errors: 0,
      series: [],
      heat: [],
      by: { model: [], agent: [], provider: [] },
    },
    runners: [],
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeProductStore(overrides?: Partial<OsmatProductStore>): OsmatProductStore {
  return {
    settings: {
      hasAgentHubAuth: false,
      agentHubBaseUrl: '',
    },
    sessions: [
      { sessionId: 'local-1', archived: false, entries: [] },
      { sessionId: 'local-2', archived: false, entries: [] },
      { sessionId: 'local-archived', archived: true, entries: [] },
    ],
    checkpoints: [],
    models: [],
    pushToast: vi.fn(),
    ...overrides,
  } as unknown as OsmatProductStore;
}

function makeAgentHubStore(overrides?: Partial<AgentHubGlobalStore>): AgentHubGlobalStore {
  return {
    endpointKey: '0',
    configured: false,
    loading: false,
    error: '',
    lastSyncedAt: null,
    fromCache: false,
    runners: [],
    onlineRunners: [],
    sessions: [],
    ...overrides,
  } as unknown as AgentHubGlobalStore;
}

beforeEach(() => {
  clearAgentHubInsightsCache();
  mockFetchRemoteUsageSummary.mockReset();
});

afterEach(() => {
  clearAgentHubInsightsCache();
});

describe('agenthubInsightsCache endpointKey scoping & switch race guard', () => {
  it('isolates cached entries and in-flight requests by endpointKey and preserves new scope on exceptScope clear', async () => {
    const accountADeferred = deferred<{ ok: boolean; status: number; data: RemoteUsageSummaryResponse }>();
    const accountBDeferred = deferred<{ ok: boolean; status: number; data: RemoteUsageSummaryResponse }>();

    mockFetchRemoteUsageSummary
      .mockImplementationOnce(() => accountADeferred.promise)
      .mockImplementationOnce(() => accountBDeferred.promise);

    // 1. Fetch & commit Account A under endpointKey='0'
    const reqA = fetchCachedUsageSummary('7d', false, undefined, '0');
    accountADeferred.resolve({ ok: true, status: 200, data: makeSummary(12_000, 1.25) });
    const resA = await reqA;
    expect(resA.ok).toBe(true);
    expect(getCachedUsageSummaryMeta('7d', '0')?.data.aggregate.tokens).toBe(12_000);

    // 2. Account B ('1') sees cache miss even before clearAgentHubInsightsCache runs
    expect(getCachedUsageSummaryMeta('7d', '1')).toBeNull();
    const htmlBeforeClear = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(AgentHubInsightsPanel, { endpointKey: '1', runners: [], onToast: () => {} }),
      ),
    );
    expect(htmlBeforeClear).not.toContain('12.0k');
    expect(htmlBeforeClear).not.toContain('$1.25');

    // 3. Account B starts fetch in child effect, then parent effect clears old scopes except '1'
    const reqB = fetchCachedUsageSummary('7d', false, undefined, '1');
    clearAgentHubInsightsCache({ exceptScope: '1' });

    // Old scope '0' is cleared, while Account B's in-flight request completes and commits cleanly
    expect(getCachedUsageSummaryMeta('7d', '0')).toBeNull();
    accountBDeferred.resolve({ ok: true, status: 200, data: makeSummary(34_500, 3.45) });
    const resB = await reqB;
    expect(resB.ok).toBe(true);
    expect(resB.superseded).toBeUndefined();
    expect(resB.aborted).toBeUndefined();
    expect(resB.data?.aggregate.tokens).toBe(34_500);
    expect(getCachedUsageSummaryMeta('7d', '1')?.data.aggregate.tokens).toBe(34_500);
  });

  it('aborts old-scope in-flight requests on exceptScope clear without disturbing new-scope requests', async () => {
    let oldSignal: AbortSignal | undefined;
    let newSignal: AbortSignal | undefined;
    const oldPending = deferred<{ ok: boolean; status: number; data: RemoteUsageSummaryResponse }>();
    const newPending = deferred<{ ok: boolean; status: number; data: RemoteUsageSummaryResponse }>();

    mockFetchRemoteUsageSummary
      .mockImplementationOnce((_period: string, _force: boolean, signal?: AbortSignal) => {
        oldSignal = signal;
        return oldPending.promise;
      })
      .mockImplementationOnce((_period: string, _force: boolean, signal?: AbortSignal) => {
        newSignal = signal;
        return newPending.promise;
      });

    const pOld = fetchCachedUsageSummary('7d', false, undefined, '0');
    const pNew = fetchCachedUsageSummary('7d', false, undefined, '1');

    clearAgentHubInsightsCache({ exceptScope: '1' });
    expect(oldSignal?.aborted).toBe(true);
    expect(newSignal?.aborted).toBe(false);

    oldPending.resolve({ ok: true, status: 200, data: makeSummary(999, 0.99) });
    newPending.resolve({ ok: true, status: 200, data: makeSummary(5_000, 0.5) });

    const [rOld, rNew] = await Promise.all([pOld, pNew]);
    expect(rOld.superseded).toBe(true);
    expect(rNew.ok).toBe(true);
    expect(rNew.data?.aggregate.tokens).toBe(5_000);
    expect(getCachedUsageSummaryMeta('7d', '0')).toBeNull();
    expect(getCachedUsageSummaryMeta('7d', '1')?.data.aggregate.tokens).toBe(5_000);
  });

  it('coalesces same-gateway non-force fetches (including onto in-flight force), isolates cross-gateway flights, and never reuses non-force flight for force refresh', async () => {
    // 1. Same-gateway concurrent non-force requests coalesce into a single upstream fetch
    const gwANonForce = deferred<{ ok: boolean; status: number; data: RemoteUsageSummaryResponse }>();
    mockFetchRemoteUsageSummary.mockImplementationOnce(() => gwANonForce.promise);

    const a1 = fetchCachedUsageSummary('7d', false, undefined, 'gw-a');
    const a2 = fetchCachedUsageSummary('7d', false, undefined, 'gw-a');
    expect(mockFetchRemoteUsageSummary).toHaveBeenCalledTimes(1);

    // 2. Force refresh on the same gateway does NOT reuse the existing non-force in-flight request
    const gwAForce = deferred<{ ok: boolean; status: number; data: RemoteUsageSummaryResponse }>();
    mockFetchRemoteUsageSummary.mockImplementationOnce(() => gwAForce.promise);

    const aForce = fetchCachedUsageSummary('7d', true, undefined, 'gw-a');
    expect(mockFetchRemoteUsageSummary).toHaveBeenCalledTimes(2);
    expect(mockFetchRemoteUsageSummary.mock.calls[0]?.[1]).toBe(false);
    expect(mockFetchRemoteUsageSummary.mock.calls[1]?.[1]).toBe(true);

    // 3. Another non-force request on the SAME gateway coalesces onto the in-flight force refresh (resolveFlightKey)
    const aJoinForce = fetchCachedUsageSummary('7d', false, undefined, 'gw-a');
    expect(mockFetchRemoteUsageSummary).toHaveBeenCalledTimes(2);

    // 4. Concurrent request on a DIFFERENT gateway ('gw-b') is isolated and starts its own upstream fetch
    const gwBReq = deferred<{ ok: boolean; status: number; data: RemoteUsageSummaryResponse }>();
    mockFetchRemoteUsageSummary.mockImplementationOnce(() => gwBReq.promise);

    const bNonForce = fetchCachedUsageSummary('7d', false, undefined, 'gw-b');
    expect(mockFetchRemoteUsageSummary).toHaveBeenCalledTimes(3);
    expect(mockFetchRemoteUsageSummary.mock.calls[2]?.[1]).toBe(false);

    // Resolve force refresh first -> both force caller and coalesced non-force caller get fresh data
    gwAForce.resolve({ ok: true, status: 200, data: makeSummary(9_000, 0.9) });
    const [resAForce, resAJoinForce] = await Promise.all([aForce, aJoinForce]);
    expect(resAForce.ok).toBe(true);
    expect(resAForce.data?.aggregate.tokens).toBe(9_000);
    expect(resAJoinForce.ok).toBe(true);
    expect(resAJoinForce.data?.aggregate.tokens).toBe(9_000);

    // Late resolution of the earlier non-force flight is fenced as SUPERSEDED and does not clobber cache
    gwANonForce.resolve({ ok: true, status: 200, data: makeSummary(1_000, 0.1) });
    const [resA1, resA2] = await Promise.all([a1, a2]);
    expect(resA1.superseded).toBe(true);
    expect(resA2.superseded).toBe(true);
    expect(getCachedUsageSummaryMeta('7d', 'gw-a')?.data.aggregate.tokens).toBe(9_000);

    // Different gateway commits independently to its own scope
    gwBReq.resolve({ ok: true, status: 200, data: makeSummary(4_200, 0.42) });
    const resB = await bNonForce;
    expect(resB.ok).toBe(true);
    expect(resB.data?.aggregate.tokens).toBe(4_200);
    expect(getCachedUsageSummaryMeta('7d', 'gw-b')?.data.aggregate.tokens).toBe(4_200);
    expect(getCachedUsageSummaryMeta('7d', 'gw-a')?.data.aggregate.tokens).toBe(9_000);
  });
});

describe('SettingsUsagePanel unknown-state rendering', () => {
  const renderOverview = (agentHub: AgentHubGlobalStore | undefined, hasAuth: boolean) =>
    renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(SettingsUsagePanel, {
          store: makeProductStore({
            settings: { hasAgentHubAuth: hasAuth, agentHubBaseUrl: hasAuth ? 'https://hub.example' : '' } as OsmatProductStore['settings'],
          }),
          agentHub,
          subView: 'root',
          onNavigate: () => {},
        }),
      ),
    );

  const extractCardValues = (html: string): string[] =>
    Array.from(html.matchAll(/class="settings-usage-card-val">([^<]+)<\/span>/g)).map((m) => m[1]!);

  it('renders -- for Online Workstations and AgentHub Sessions when disconnected, loading without cache, or errored without cache', () => {
    // 1. Disconnected
    const disconnectedHtml = renderOverview(makeAgentHubStore({ configured: false }), false);
    expect(extractCardValues(disconnectedHtml)).toEqual(['--', '--', '2']);

    // 2. Connected but loading with no cached/synced snapshot
    const loadingHtml = renderOverview(
      makeAgentHubStore({ configured: true, loading: true, lastSyncedAt: null, fromCache: false }),
      true,
    );
    expect(extractCardValues(loadingHtml)).toEqual(['--', '--', '2']);

    // 3. Connected but errored with no cached/synced snapshot
    const erroredHtml = renderOverview(
      makeAgentHubStore({ configured: true, error: 'HTTP 503', lastSyncedAt: null, fromCache: false }),
      true,
    );
    expect(extractCardValues(erroredHtml)).toEqual(['--', '--', '2']);
  });

  it('renders confirmed zero and non-zero counts when backed by a live or cached snapshot', () => {
    // 1. Live snapshot confirmed with 0 runners & 0 sessions
    const liveZeroHtml = renderOverview(
      makeAgentHubStore({ configured: true, lastSyncedAt: 1_700_000_000_000, runners: [], sessions: [] }),
      true,
    );
    expect(extractCardValues(liveZeroHtml)).toEqual(['0 / 0', '0', '2']);

    // 2. Cached snapshot while refreshing or errored
    const cachedHtml = renderOverview(
      makeAgentHubStore({
        configured: true,
        loading: true,
        error: 'reconnecting',
        fromCache: true,
        runners: [
          { id: 'r1', online: true } as AgentHubGlobalStore['runners'][number],
          { id: 'r2', online: false } as AgentHubGlobalStore['runners'][number],
        ],
        sessions: [{ hubSessionId: 's1' } as AgentHubGlobalStore['sessions'][number]],
      }),
      true,
    );
    expect(extractCardValues(cachedHtml)).toEqual(['1 / 2', '1', '2']);
  });
});
