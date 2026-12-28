/**
 * Regression Suite for Insights Cache Force-Refresh Coalescing & Panel Offline/Power-Resume Recovery.
 * Covers Cases A/B across all 4 cached fetchers, preload coalescing, shared AbortController ref-counting,
 * plugin invalidation/cache clear, and Panel C1 (offline load recovery) + C2 (offline power-resume staleness).
 * Author: Tanner
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  stateIdx: number;
  refIdx: number;
  effects: Array<() => void | (() => void)>;
  cleanups: Array<() => void>;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useId: () => 'test-id',
    useContext(ctx: { _currentValue?: unknown }) {
      return harnessBox.current ? ctx._currentValue : actual.useContext(ctx as never);
    },
    useState(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      const setter = (next: unknown) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(h.states[idx]) : next;
      };
      return [h.states[idx], setter];
    },
    useRef(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useCallback(fn: unknown, deps: unknown[]) {
      return harnessBox.current ? fn : actual.useCallback(fn as never, deps);
    },
    useMemo(fn: () => unknown, deps: unknown[]) {
      return harnessBox.current ? fn() : actual.useMemo(fn, deps);
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(fn, deps);
      h.effects.push(fn);
    },
    useLayoutEffect: (fn: () => void | (() => void), deps?: unknown[]) =>
      harnessBox.current ? harnessBox.current.effects.push(fn) : actual.useLayoutEffect(fn, deps),
  };
});

import {
  clearAgentHubInsightsCache,
  fetchCachedRemotePlugins,
  fetchCachedRunnerCapabilities,
  fetchCachedRunnerUsage,
  fetchCachedUsageSummary,
  getCachedRemotePlugins,
  getCachedRunnerCapabilities,
  getCachedRunnerUsage,
  getCachedUsageSummary,
  INSIGHTS_FRESH_TTL_MS,
  invalidateRemotePluginsCache,
  preloadRemoteUsageSummary,
} from '../src/lib/agenthubInsightsCache';
import { AgentHubInsightsPanel } from '../src/components/AgentHubInsightsPanel';
import type {
  RemoteCapabilitiesResponse,
  RemotePluginsResponse,
  RemoteRunnerInfo,
  RemoteRunnerUsageResponse,
  RemoteUsageDigest,
  RemoteUsageSummaryResponse,
} from '../src/lib/agenthubRemoteClient';
import { OSMAT_POWER_RESUMED_EVENT } from '../src/utils/experienceContinuity';

function makeDigest(tokens: number): RemoteUsageDigest {
  return {
    calls: 4,
    sessions: 2,
    input: Math.round(tokens * 0.7),
    output: Math.round(tokens * 0.3),
    cache_read: 80,
    cache_write: 0,
    tokens,
    cost: 0.2,
    errors: 0,
    floor_out: 200,
    floor_ms: 1000,
    series: [],
    by: { model: [], agent: [], provider: [] },
    heat: [],
    session_rows: [],
  };
}

const makeSummary = (tokens: number): RemoteUsageSummaryResponse => ({
  period: '7d',
  runners: [{ runner: 'runner-1', device_name: 'Workstation-A', online: true, usage: makeDigest(tokens) }],
  aggregate: makeDigest(tokens),
});

const makeRunnerUsage = (runner: string, tokens: number): RemoteRunnerUsageResponse => ({
  runner,
  period: '7d',
  usage: makeDigest(tokens),
});

const makeCaps = (runner: string, mcpCount: number): RemoteCapabilitiesResponse => ({
  runner,
  agents: [{ id: 'codex', name: 'Codex', available: true }],
  capabilities: {
    total_mcp_servers: mcpCount,
    total_skills: 1,
    total_hooks: 1,
    mcp_servers: [],
    skills: [],
    hooks: [],
  },
});

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

afterEach(() => {
  harnessBox.current = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  clearAgentHubInsightsCache();
});

describe('AgentHub Insights Cache: non-force coalesces onto active force refresh', () => {
  it('Cases A & B: joins active force=true across all four fetchers with 1 HTTP request and fresh commits', async () => {
    const requestedUrls: string[] = [];
    const forceResolvers = new Map<string, (res: Response) => void>();
    const nonForceResolvers = new Map<string, (res: Response) => void>();

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      const isForce = url.includes('force=1');
      return new Promise<Response>((resolve) => {
        if (url.includes('/usage/summary')) {
          (isForce ? forceResolvers : nonForceResolvers).set('summary', resolve);
        } else if (url.includes('/runners/runner-1/usage')) {
          (isForce ? forceResolvers : nonForceResolvers).set('runnerUsage', resolve);
        } else if (url.includes('/runners/runner-1/capabilities')) {
          (isForce ? forceResolvers : nonForceResolvers).set('caps', resolve);
        } else if (url.includes('/remote/plugins')) {
          (isForce ? forceResolvers : nonForceResolvers).set('plugins', resolve);
        }
      });
    }));

    // 1. Usage summary: force=true followed by overlapping force=false
    const sumForceP = fetchCachedUsageSummary('7d', true);
    const sumNonForceP = fetchCachedUsageSummary('7d', false);
    expect(nonForceResolvers.has('summary')).toBe(false);
    forceResolvers.get('summary')!(jsonResponse(makeSummary(9999)));
    const [sumForce, sumNonForce] = await Promise.all([sumForceP, sumNonForceP]);
    expect(sumForce.ok).toBe(true);
    expect(sumForce.superseded).toBeUndefined();
    expect(sumForce.fresh).toBe(true);
    expect(sumForce.data?.aggregate.tokens).toBe(9999);
    expect(sumNonForce.data?.aggregate.tokens).toBe(9999);
    expect(getCachedUsageSummary('7d')?.aggregate.tokens).toBe(9999);

    // 2. Runner usage: force=true followed by overlapping force=false
    const ruForceP = fetchCachedRunnerUsage('runner-1', '7d', true);
    const ruNonForceP = fetchCachedRunnerUsage('runner-1', '7d', false);
    expect(nonForceResolvers.has('runnerUsage')).toBe(false);
    forceResolvers.get('runnerUsage')!(jsonResponse(makeRunnerUsage('runner-1', 8888)));
    const [ruForce, ruNonForce] = await Promise.all([ruForceP, ruNonForceP]);
    expect(ruForce.ok).toBe(true);
    expect(ruForce.superseded).toBeUndefined();
    expect(ruForce.data?.usage.tokens).toBe(8888);
    expect(ruNonForce.data?.usage.tokens).toBe(8888);
    expect(getCachedRunnerUsage('runner-1', '7d')?.usage.tokens).toBe(8888);

    // 3. Runner capabilities: force=true followed by overlapping force=false
    const capForceP = fetchCachedRunnerCapabilities('runner-1', true);
    const capNonForceP = fetchCachedRunnerCapabilities('runner-1', false);
    expect(nonForceResolvers.has('caps')).toBe(false);
    forceResolvers.get('caps')!(jsonResponse(makeCaps('runner-1', 12)));
    const [capForce, capNonForce] = await Promise.all([capForceP, capNonForceP]);
    expect(capForce.ok).toBe(true);
    expect(capForce.superseded).toBeUndefined();
    expect(capForce.data?.capabilities.total_mcp_servers).toBe(12);
    expect(capNonForce.data?.capabilities.total_mcp_servers).toBe(12);
    expect(getCachedRunnerCapabilities('runner-1')?.capabilities.total_mcp_servers).toBe(12);

    // 4. Remote plugins: force=true followed by overlapping force=false
    const plugPayload: RemotePluginsResponse = { plugins: [{ id: 'fresh-plugin', name: 'Fresh' }] };
    const plugForceP = fetchCachedRemotePlugins('runner-1', true);
    const plugNonForceP = fetchCachedRemotePlugins('runner-1', false);
    expect(nonForceResolvers.has('plugins')).toBe(false);
    forceResolvers.get('plugins')!(jsonResponse(plugPayload));
    const [plugForce, plugNonForce] = await Promise.all([plugForceP, plugNonForceP]);
    expect(plugForce.ok).toBe(true);
    expect(plugForce.superseded).toBeUndefined();
    expect(plugForce.data?.plugins?.[0]?.id).toBe('fresh-plugin');
    expect(plugNonForce.data?.plugins?.[0]?.id).toBe('fresh-plugin');
    expect(getCachedRemotePlugins('runner-1')?.plugins?.[0]?.id).toBe('fresh-plugin');

    // Only 4 upstream force=1 requests total (zero duplicate non-force requests)
    expect(requestedUrls).toHaveLength(4);
    expect(requestedUrls.every((u) => u.includes('force=1'))).toBe(true);
  });

  it('coalesces preloadRemoteUsageSummary onto an active force=true refresh with zero duplicate HTTP calls', async () => {
    let resolveForce!: (res: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => { resolveForce = resolve; }));
    vi.stubGlobal('fetch', fetchMock);

    const forceP = fetchCachedUsageSummary('7d', true);
    preloadRemoteUsageSummary('7d');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('force=1');

    resolveForce(jsonResponse(makeSummary(7777)));
    const res = await forceP;
    expect(res.ok).toBe(true);
    expect(res.superseded).toBeUndefined();
    expect(res.data?.aggregate.tokens).toBe(7777);
    expect(getCachedUsageSummary('7d')?.aggregate.tokens).toBe(7777);
  });

  it('preserves shared AbortController reference counting when a non-force subscriber joins a force refresh', async () => {
    let upstreamSignal!: AbortSignal;
    let resolveFetch!: (res: Response) => void;
    vi.stubGlobal('fetch', vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      upstreamSignal = init?.signal as AbortSignal;
      return new Promise<Response>((resolve, reject) => {
        resolveFetch = resolve;
        upstreamSignal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    }));

    const forceCtrl = new AbortController();
    const preloadCtrl = new AbortController();
    const forceP = fetchCachedUsageSummary('7d', true, forceCtrl.signal);
    const nonForceP = fetchCachedUsageSummary('7d', false, preloadCtrl.signal);

    // Aborting only the joined non-force subscriber keeps upstream alive for force=true
    preloadCtrl.abort();
    const abortedRes = await nonForceP;
    expect(abortedRes.aborted).toBe(true);
    expect(upstreamSignal.aborted).toBe(false);

    resolveFetch(jsonResponse(makeSummary(6500)));
    const forceRes = await forceP;
    expect(forceRes.ok).toBe(true);
    expect(forceRes.data?.aggregate.tokens).toBe(6500);

    // When all joined subscribers abort, upstream is aborted
    clearAgentHubInsightsCache();
    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = fetchCachedUsageSummary('7d', true, c1.signal);
    const p2 = fetchCachedUsageSummary('7d', false, c2.signal);
    c1.abort();
    expect((await p1).aborted).toBe(true);
    expect(upstreamSignal.aborted).toBe(false);
    c2.abort();
    expect((await p2).aborted).toBe(true);
    expect(upstreamSignal.aborted).toBe(true);
  });

  it('preserves invalidateRemotePluginsCache semantics for joined force + non-force subscribers', async () => {
    let upstreamSignal!: AbortSignal;
    vi.stubGlobal('fetch', vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      upstreamSignal = init?.signal as AbortSignal;
      return new Promise<Response>((_resolve, reject) => {
        upstreamSignal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    }));

    const forceP = fetchCachedRemotePlugins('runner-1', true);
    const nonForceP = fetchCachedRemotePlugins('runner-1', false);
    invalidateRemotePluginsCache('runner-1');

    const [r1, r2] = await Promise.all([forceP, nonForceP]);
    expect(upstreamSignal.aborted).toBe(true);
    expect(r1.superseded).toBe(true);
    expect(r2.superseded).toBe(true);
    expect(getCachedRemotePlugins('runner-1')).toBeNull();
  });
});

describe('AgentHubInsightsPanel: offline recovery & offline power-resume staleness', () => {
  const runners: RemoteRunnerInfo[] = [
    {
      id: 'runner-a', deviceName: 'Office-Mac', online: true, hostGeneration: 'g1',
      universalPreview: true, hasFullDiscovery: true, workspaces: [], workspaceLabels: {},
      remoteFsSupported: true, candidates: [],
    },
  ];

  function createWindowStub() {
    const winListeners = new Map<string, Set<() => void>>();
    const fakeWin = {
      location: { origin: 'http://localhost', protocol: 'http:', hostname: 'localhost', port: '', pathname: '/', href: 'http://localhost/' },
      addEventListener: (type: string, fn: () => void) => {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        winListeners.get(type)?.delete(fn);
      },
    };
    return { fakeWin, winListeners };
  }

  function createDocumentStub(initialVisibility: 'visible' | 'hidden' = 'visible') {
    const docListeners = new Map<string, Set<() => void>>();
    const fakeDoc = {
      visibilityState: initialVisibility,
      addEventListener: (type: string, fn: () => void) => {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        docListeners.get(type)?.delete(fn);
      },
    };
    return { fakeDoc, docListeners };
  }

  it('Case C1: registers online listener after offline initial load failure and auto-recovers on reconnect', async () => {
    vi.useFakeTimers();
    const t0 = new Date('2026-12-26T10:00:00Z').getTime();
    vi.setSystemTime(t0);

    let online = false;
    const fetchMock = vi.fn(() =>
      online
        ? Promise.resolve(jsonResponse(makeSummary(5200)))
        : Promise.reject(new TypeError('Failed to fetch')),
    );
    vi.stubGlobal('fetch', fetchMock);
    const { fakeWin, winListeners } = createWindowStub();
    vi.stubGlobal('window', fakeWin);

    const h: HookHarness = { states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [], cleanups: [] };
    harnessBox.current = h;
    const render = () => {
      h.stateIdx = 0; h.refIdx = 0; h.effects = [];
      return AgentHubInsightsPanel({ runners, onToast: () => {} });
    };

    // 1. Initial load fails offline -> lastFetchedAt is null, errorMsg is non-empty
    render();
    h.effects[0]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.states[12]).toBeNull();
    expect(String(h.states[6])).not.toBe('');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 2. Mount staleness/resume effect (effects[1]) -> online listener MUST be registered
    render();
    const cleanup = h.effects[1]!();
    expect(winListeners.get('online')?.size ?? 0).toBe(1);

    // 3. Network reconnects -> online event triggers loadData(false) and restores telemetry
    online = true;
    for (const fn of winListeners.get('online') ?? []) fn();
    await vi.advanceTimersByTimeAsync(0);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((h.states[7] as RemoteUsageDigest | null)?.tokens).toBe(5200);
    expect(h.states[6]).toBe('');
    expect(h.states[12]).toBe(t0);
    expect(h.states[13]).toBe(false);

    if (typeof cleanup === 'function') cleanup();
    expect(winListeners.get('online')?.size ?? 0).toBe(0);
  });

  it('Case C1b: registers online listener when stale cache refresh fails offline and recovers on reconnect', async () => {
    vi.useFakeTimers();
    const t0 = new Date('2026-12-26T11:00:00Z').getTime();
    vi.setSystemTime(t0);

    let mode: 'initial' | 'offline' | 'recovered' = 'initial';
    const fetchMock = vi.fn(() => {
      if (mode === 'offline') return Promise.reject(new TypeError('network down'));
      return Promise.resolve(jsonResponse(makeSummary(mode === 'initial' ? 2000 : 6400)));
    });
    vi.stubGlobal('fetch', fetchMock);
    const { fakeWin, winListeners } = createWindowStub();
    vi.stubGlobal('window', fakeWin);

    const h: HookHarness = { states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [], cleanups: [] };
    harnessBox.current = h;
    const render = () => {
      h.stateIdx = 0; h.refIdx = 0; h.effects = [];
      return AgentHubInsightsPanel({ runners, onToast: () => {} });
    };

    // Initial fresh load
    render();
    h.effects[0]!();
    await vi.advanceTimersByTimeAsync(0);
    expect((h.states[7] as RemoteUsageDigest | null)?.tokens).toBe(2000);

    // Expire cache and fail refresh while offline -> isStale=true and errorMsg non-empty
    vi.setSystemTime(t0 + INSIGHTS_FRESH_TTL_MS + 5_000);
    mode = 'offline';
    render();
    h.effects[0]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.states[13]).toBe(true);
    expect(String(h.states[6])).not.toBe('');

    // effects[1] still registers online listener even though isStale === true
    render();
    const cleanup = h.effects[1]!();
    expect(winListeners.get('online')?.size ?? 0).toBe(1);

    // Reconnect triggers recovery fetch and updates stale cache
    mode = 'recovered';
    for (const fn of winListeners.get('online') ?? []) fn();
    await vi.advanceTimersByTimeAsync(0);
    expect((h.states[7] as RemoteUsageDigest | null)?.tokens).toBe(6400);
    expect(h.states[6]).toBe('');
    expect(h.states[13]).toBe(false);

    if (typeof cleanup === 'function') cleanup();
    expect(winListeners.get('online')?.size ?? 0).toBe(0);
  });

  it('Case C2: marks cached telemetry stale on osmat:power-resumed even when navigator.onLine is false', async () => {
    vi.useFakeTimers();
    const t0 = new Date('2026-12-26T12:00:00Z').getTime();
    vi.setSystemTime(t0);

    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(jsonResponse(makeSummary(3300)))));
    vi.stubGlobal('navigator', { onLine: false });
    const { fakeWin, winListeners } = createWindowStub();
    vi.stubGlobal('window', fakeWin);

    const h: HookHarness = { states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [], cleanups: [] };
    harnessBox.current = h;
    const render = () => {
      h.stateIdx = 0; h.refIdx = 0; h.effects = [];
      return AgentHubInsightsPanel({ runners, onToast: () => {} });
    };

    // 1. Populate fresh telemetry at t0
    render();
    h.effects[0]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.states[12]).toBe(t0);
    expect(h.states[13]).toBe(false);

    // 2. Mount staleness/resume effect while offline
    render();
    const cleanup = h.effects[1]!();
    expect(winListeners.get(OSMAT_POWER_RESUMED_EVENT)?.size ?? 0).toBe(1);

    // 3. System sleeps 65s and wakes while still offline -> osmat:power-resumed marks stale immediately
    vi.setSystemTime(t0 + 65_000);
    for (const fn of winListeners.get(OSMAT_POWER_RESUMED_EVENT) ?? []) fn();
    expect(h.states[13]).toBe(true);
    expect(renderToStaticMarkup(render())).toContain('缓存已过期');

    if (typeof cleanup === 'function') cleanup();
    expect(winListeners.get(OSMAT_POWER_RESUMED_EVENT)?.size ?? 0).toBe(0);
  });

  it('Case C3: refreshes expired cache (errorMsg === "") on online after offline osmat:power-resumed and stays silent after cleanup', async () => {
    vi.useFakeTimers();
    const t0 = new Date('2026-12-26T13:00:00Z').getTime();
    vi.setSystemTime(t0);

    let tokens = 2000;
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse(makeSummary(tokens))));
    vi.stubGlobal('fetch', fetchMock);
    const nav = { onLine: true };
    vi.stubGlobal('navigator', nav);
    const { fakeWin, winListeners } = createWindowStub();
    const { fakeDoc, docListeners } = createDocumentStub('visible');
    vi.stubGlobal('window', fakeWin);
    vi.stubGlobal('document', fakeDoc);

    const h: HookHarness = { states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [], cleanups: [] };
    harnessBox.current = h;
    const render = () => {
      h.stateIdx = 0; h.refIdx = 0; h.effects = [];
      return AgentHubInsightsPanel({ runners, onToast: () => {} });
    };

    // 1. Initial fresh load (errorMsg === '')
    render();
    h.effects[0]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((h.states[7] as RemoteUsageDigest | null)?.tokens).toBe(2000);
    expect(h.states[6]).toBe('');
    expect(h.states[13]).toBe(false);

    // 2. Mount recovery effect, go offline, sleep past TTL, and wake via osmat:power-resumed
    render();
    let cleanup = h.effects[1]!();
    nav.onLine = false;
    tokens = 6400;
    vi.setSystemTime(t0 + INSIGHTS_FRESH_TTL_MS + 5_000);
    for (const fn of winListeners.get(OSMAT_POWER_RESUMED_EVENT) ?? []) fn();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.states[13]).toBe(true);
    expect(h.states[6]).toBe('');
    expect(fetchMock).toHaveBeenCalledTimes(1); // zero doomed fetches while offline

    // 3. Re-render with isStale === true; listeners stay attached and online refreshes automatically
    if (typeof cleanup === 'function') cleanup();
    render();
    cleanup = h.effects[1]!();
    expect(winListeners.get('online')?.size ?? 0).toBe(1);
    expect(winListeners.get(OSMAT_POWER_RESUMED_EVENT)?.size ?? 0).toBe(1);
    expect(docListeners.get('visibilitychange')?.size ?? 0).toBe(1);

    nav.onLine = true;
    for (const fn of winListeners.get('online') ?? []) fn();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((h.states[7] as RemoteUsageDigest | null)?.tokens).toBe(6400);
    expect(h.states[13]).toBe(false);

    // 4. Cleanup removes all listeners and prevents post-unmount fetches
    if (typeof cleanup === 'function') cleanup();
    expect(winListeners.get('online')?.size ?? 0).toBe(0);
    expect(winListeners.get(OSMAT_POWER_RESUMED_EVENT)?.size ?? 0).toBe(0);
    expect(docListeners.get('visibilitychange')?.size ?? 0).toBe(0);
    vi.setSystemTime(t0 + INSIGHTS_FRESH_TTL_MS * 3);
    for (const fn of winListeners.get('online') ?? []) fn();
    for (const fn of winListeners.get(OSMAT_POWER_RESUMED_EVENT) ?? []) fn();
    for (const fn of docListeners.get('visibilitychange') ?? []) fn();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('Case C4: refreshes expired cache on visibilitychange when visible and online, skipping hidden and offline states', async () => {
    vi.useFakeTimers();
    const t0 = new Date('2026-12-26T14:00:00Z').getTime();
    vi.setSystemTime(t0);

    let tokens = 2000;
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse(makeSummary(tokens))));
    vi.stubGlobal('fetch', fetchMock);
    const nav = { onLine: true };
    vi.stubGlobal('navigator', nav);
    const { fakeWin, winListeners } = createWindowStub();
    const { fakeDoc, docListeners } = createDocumentStub('hidden');
    vi.stubGlobal('window', fakeWin);
    vi.stubGlobal('document', fakeDoc);

    const h: HookHarness = { states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [], cleanups: [] };
    harnessBox.current = h;
    const render = () => {
      h.stateIdx = 0; h.refIdx = 0; h.effects = [];
      return AgentHubInsightsPanel({ runners, onToast: () => {} });
    };

    render();
    h.effects[0]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    render();
    const cleanup = h.effects[1]!();
    tokens = 7100;
    vi.setSystemTime(t0 + INSIGHTS_FRESH_TTL_MS + 10_000);

    // Hidden document skips both online and visibilitychange refreshes
    for (const fn of winListeners.get('online') ?? []) fn();
    for (const fn of docListeners.get('visibilitychange') ?? []) fn();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Visible while offline marks stale without firing a doomed fetch
    fakeDoc.visibilityState = 'visible';
    nav.onLine = false;
    for (const fn of docListeners.get('visibilitychange') ?? []) fn();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.states[13]).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Visible while online refreshes expired cache automatically
    nav.onLine = true;
    for (const fn of docListeners.get('visibilitychange') ?? []) fn();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((h.states[7] as RemoteUsageDigest | null)?.tokens).toBe(7100);
    expect(h.states[13]).toBe(false);

    if (typeof cleanup === 'function') cleanup();
    expect(docListeners.get('visibilitychange')?.size ?? 0).toBe(0);
  });

  it('Case C5: refreshes expired cache on online osmat:power-resumed and avoids duplicate fetches when fresh or loading', async () => {
    vi.useFakeTimers();
    const t0 = new Date('2026-12-26T15:00:00Z').getTime();
    vi.setSystemTime(t0);

    let tokens = 2000;
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse(makeSummary(tokens))));
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('navigator', { onLine: true });
    const { fakeWin, winListeners } = createWindowStub();
    const { fakeDoc, docListeners } = createDocumentStub('visible');
    vi.stubGlobal('window', fakeWin);
    vi.stubGlobal('document', fakeDoc);

    const h: HookHarness = { states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [], cleanups: [] };
    harnessBox.current = h;
    const render = () => {
      h.stateIdx = 0; h.refIdx = 0; h.effects = [];
      return AgentHubInsightsPanel({ runners, onToast: () => {} });
    };

    render();
    h.effects[0]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    render();
    let cleanup = h.effects[1]!();

    // Fresh cache: zero duplicate fetches across all three resume events
    vi.setSystemTime(t0 + 10_000);
    for (const fn of winListeners.get('online') ?? []) fn();
    for (const fn of winListeners.get(OSMAT_POWER_RESUMED_EVENT) ?? []) fn();
    for (const fn of docListeners.get('visibilitychange') ?? []) fn();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(h.states[13]).toBe(false);

    // Loading guard: expired cache does not trigger overlapping fetch while loading === true
    if (typeof cleanup === 'function') cleanup();
    h.states[5] = true; // loading = true
    render();
    cleanup = h.effects[1]!();
    tokens = 8200;
    vi.setSystemTime(t0 + INSIGHTS_FRESH_TTL_MS + 2_000);
    for (const fn of winListeners.get(OSMAT_POWER_RESUMED_EVENT) ?? []) fn();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Once loading finishes, online osmat:power-resumed refreshes expired cache automatically
    if (typeof cleanup === 'function') cleanup();
    h.states[5] = false; // loading = false
    render();
    cleanup = h.effects[1]!();
    for (const fn of winListeners.get(OSMAT_POWER_RESUMED_EVENT) ?? []) fn();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((h.states[7] as RemoteUsageDigest | null)?.tokens).toBe(8200);
    expect(h.states[13]).toBe(false);

    if (typeof cleanup === 'function') cleanup();
  });
});
