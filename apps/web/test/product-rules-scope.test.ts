/**
 * Regression tests for `useProductRulesState` workspace & gateway scope isolation.
 * Covers both response orderings when switching from workspace A to workspace B
 * while a PATCH from workspace A is still in flight.
 * Author: Tanner
 */
import type { ProjectRulesSummary } from '@osmat/protocol';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const stateSlots: unknown[] = [];
const refSlots: Array<{ current: unknown }> = [];
const callbackSlots: Array<{ fn: unknown; deps?: unknown[] }> = [];
const effectSlots: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }> = [];
let stateIdx = 0;
let refIdx = 0;
let callbackIdx = 0;
let effectIdx = 0;
let pendingEffects: Array<() => void> = [];

vi.mock('react', () => ({
  useState: <T,>(initial: T | (() => T)) => {
    const idx = stateIdx++;
    if (!(idx in stateSlots)) {
      stateSlots[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
    }
    const setState = (next: T | ((prev: T) => T)) => {
      stateSlots[idx] = typeof next === 'function' ? (next as (prev: T) => T)(stateSlots[idx] as T) : next;
    };
    return [stateSlots[idx] as T, setState] as const;
  },
  useRef: <T,>(initial: T) => {
    const idx = refIdx++;
    if (!refSlots[idx]) refSlots[idx] = { current: initial };
    return refSlots[idx] as { current: T };
  },
  useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) => {
    const idx = callbackIdx++;
    const prev = callbackSlots[idx];
    const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps![i]));
    if (changed) callbackSlots[idx] = { fn, deps };
    return callbackSlots[idx].fn as T;
  },
  useEffect: (fn: () => (() => void) | void, deps?: unknown[]) => {
    const idx = effectIdx++;
    const prev = effectSlots[idx];
    const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps![i]));
    if (changed) {
      pendingEffects.push(() => {
        prev?.cleanup?.();
        effectSlots[idx] = { deps, cleanup: fn() };
      });
    }
  },
}));

interface MockFetchRes {
  ok: boolean;
  status: number;
  data: Record<string, unknown> | null;
  error?: string;
}

const fetchProductJsonMock = vi.fn<(url: string, init?: RequestInit, timeoutMs?: number) => Promise<MockFetchRes>>();
let storedGatewayBase = 'http://127.0.0.1:4390';

vi.mock('../src/state/productApiClient', () => ({
  fetchProductJson: (url: string, init?: RequestInit, timeoutMs?: number) => fetchProductJsonMock(url, init, timeoutMs),
  getActiveConnectionInfo: () => ({ mode: 'server-hub', hubOrigin: storedGatewayBase, androidOrigin: null }),
  getStoredGatewayBaseUrl: () => storedGatewayBase,
  resolveHubApiUrl: (path: string) => `${storedGatewayBase}${path}`,
}));

import { EMPTY_RULES_SUMMARY, useProductRulesState } from '../src/state/productRulesApi';
import type { ConnectionRuntimeMode } from '../src/types/product';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function makeSummary(workspaceLabel: string, content: string): ProjectRulesSummary {
  return {
    rules: [
      {
        id: 'workspace-root:AGENTS.md',
        name: 'AGENTS.md',
        scope: 'workspace-root',
        relativePath: 'AGENTS.md',
        enabled: true,
        charCount: content.length,
        content,
        updatedAt: '2026-12-26T00:00:00.000Z',
      },
    ],
    enabledCount: 1,
    totalCount: 1,
    totalChars: content.length,
    maxChars: 24_000,
    truncated: false,
    omittedHeadings: [workspaceLabel],
  };
}

function renderRulesHook(params: {
  connectionMode: ConnectionRuntimeMode;
  selectedWorkspacePath: string;
  bootstrapSeq: number;
  pushToast: (message: string) => void;
  refreshCompiledPromptRef?: { current: ((invalidate?: boolean) => Promise<void>) | null };
  gatewayScopeSeqRef?: { current: number };
}) {
  stateIdx = 0;
  refIdx = 0;
  callbackIdx = 0;
  effectIdx = 0;
  pendingEffects = [];
  const res = useProductRulesState(params);
  for (const run of pendingEffects) run();
  return res;
}

function resetHookState() {
  for (const slot of effectSlots) slot?.cleanup?.();
  stateSlots.length = 0;
  refSlots.length = 0;
  callbackSlots.length = 0;
  effectSlots.length = 0;
  pendingEffects = [];
  storedGatewayBase = 'http://127.0.0.1:4390';
  fetchProductJsonMock.mockReset();
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('useProductRulesState workspace and gateway scope isolation', () => {
  beforeEach(() => {
    resetHookState();
  });

  it('does not let a late PATCH from workspace A overwrite workspace B when B GET completes first', async () => {
    const pushToast = vi.fn();
    const refreshCompiledPrompt = vi.fn(async () => undefined);
    const refreshCompiledPromptRef = { current: refreshCompiledPrompt };

    const getA = createDeferred<MockFetchRes>();
    const patchA = createDeferred<MockFetchRes>();
    const getB = createDeferred<MockFetchRes>();
    const patchB = createDeferred<MockFetchRes>();

    const summaryA = makeSummary('ws-a', 'Workspace A rules');
    const summaryAUpdated = makeSummary('ws-a', 'Workspace A updated');
    const summaryB = makeSummary('ws-b', 'Workspace B rules');
    const summaryBUpdated = makeSummary('ws-b', 'Workspace B updated');

    const patchPayloads: Array<Record<string, unknown>> = [];

    fetchProductJsonMock.mockImplementation((url, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET' && url.includes(encodeURIComponent('/ws/a'))) return getA.promise;
      if (method === 'GET' && url.includes(encodeURIComponent('/ws/b'))) return getB.promise;
      if (method === 'PATCH') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        patchPayloads.push(body);
        return body.workspacePath === '/ws/a' ? patchA.promise : patchB.promise;
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    const propsA = {
      connectionMode: 'server-hub' as const,
      selectedWorkspacePath: '/ws/a',
      bootstrapSeq: 1,
      pushToast,
      refreshCompiledPromptRef,
    };
    let hook = renderRulesHook(propsA);
    getA.resolve({ ok: true, status: 200, data: { ok: true, ...summaryA } });
    await flushMicrotasks();

    hook = renderRulesHook(propsA);
    expect(hook.rulesSummary.rules[0]?.content).toBe('Workspace A rules');

    // Start PATCH on workspace A, then immediately switch to workspace B
    const patchAPromise = hook.patchRule({ id: 'workspace-root:AGENTS.md', content: 'Workspace A updated' });
    const propsB = { ...propsA, selectedWorkspacePath: '/ws/b' };
    renderRulesHook(propsB);

    // Switching workspace immediately clears stale A summary
    hook = renderRulesHook(propsB);
    expect(hook.rulesSummary).toEqual(EMPTY_RULES_SUMMARY);

    // Order 1: B GET completes first, then late A PATCH completes
    getB.resolve({ ok: true, status: 200, data: { ok: true, ...summaryB } });
    await flushMicrotasks();
    hook = renderRulesHook(propsB);
    expect(hook.rulesSummary.rules[0]?.content).toBe('Workspace B rules');

    patchA.resolve({ ok: true, status: 200, data: { ok: true, ...summaryAUpdated } });
    await patchAPromise;
    await flushMicrotasks();

    // Summary must remain B, and stale A PATCH must not trigger prompt recompilation
    hook = renderRulesHook(propsB);
    expect(hook.rulesSummary.rules[0]?.content).toBe('Workspace B rules');
    expect(refreshCompiledPrompt).not.toHaveBeenCalled();

    // Subsequent save operates strictly on B
    const patchBPromise = hook.patchRule({ id: 'workspace-root:AGENTS.md', content: 'Workspace B updated' });
    patchB.resolve({ ok: true, status: 200, data: { ok: true, ...summaryBUpdated } });
    await patchBPromise;
    await flushMicrotasks();

    hook = renderRulesHook(propsB);
    expect(patchPayloads).toEqual([
      { id: 'workspace-root:AGENTS.md', content: 'Workspace A updated', workspacePath: '/ws/a' },
      { id: 'workspace-root:AGENTS.md', content: 'Workspace B updated', workspacePath: '/ws/b' },
    ]);
    expect(hook.rulesSummary.rules[0]?.content).toBe('Workspace B updated');
    expect(refreshCompiledPrompt).toHaveBeenCalledTimes(1);
  });

  it('does not let a late PATCH from workspace A drop B GET when A PATCH completes first after switch', async () => {
    const pushToast = vi.fn();
    const refreshCompiledPrompt = vi.fn(async () => undefined);
    const refreshCompiledPromptRef = { current: refreshCompiledPrompt };

    const getA = createDeferred<MockFetchRes>();
    const patchA = createDeferred<MockFetchRes>();
    const getB = createDeferred<MockFetchRes>();
    const patchB = createDeferred<MockFetchRes>();

    const summaryA = makeSummary('ws-a', 'Workspace A rules');
    const summaryAUpdated = makeSummary('ws-a', 'Workspace A updated');
    const summaryB = makeSummary('ws-b', 'Workspace B rules');
    const summaryBUpdated = makeSummary('ws-b', 'Workspace B updated');

    const patchPayloads: Array<Record<string, unknown>> = [];

    fetchProductJsonMock.mockImplementation((url, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET' && url.includes(encodeURIComponent('/ws/a'))) return getA.promise;
      if (method === 'GET' && url.includes(encodeURIComponent('/ws/b'))) return getB.promise;
      if (method === 'PATCH') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        patchPayloads.push(body);
        return body.workspacePath === '/ws/a' ? patchA.promise : patchB.promise;
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    const propsA = {
      connectionMode: 'server-hub' as const,
      selectedWorkspacePath: '/ws/a',
      bootstrapSeq: 1,
      pushToast,
      refreshCompiledPromptRef,
    };
    renderRulesHook(propsA);
    getA.resolve({ ok: true, status: 200, data: { ok: true, ...summaryA } });
    await flushMicrotasks();

    let hook = renderRulesHook(propsA);
    const patchAPromise = hook.patchRule({ id: 'workspace-root:AGENTS.md', content: 'Workspace A updated' });

    // Switch to workspace B while A PATCH is in flight
    const propsB = { ...propsA, selectedWorkspacePath: '/ws/b' };
    renderRulesHook(propsB);

    // Order 2: A PATCH resolves BEFORE B GET finishes
    patchA.resolve({ ok: true, status: 200, data: { ok: true, ...summaryAUpdated } });
    await patchAPromise;
    await flushMicrotasks();

    // Stale A PATCH must NOT write A's summary or bump syncSeqRef to ignore B GET
    hook = renderRulesHook(propsB);
    expect(hook.rulesSummary).toEqual(EMPTY_RULES_SUMMARY);
    expect(refreshCompiledPrompt).not.toHaveBeenCalled();

    // Now B GET finishes and must populate B's summary
    getB.resolve({ ok: true, status: 200, data: { ok: true, ...summaryB } });
    await flushMicrotasks();
    hook = renderRulesHook(propsB);
    expect(hook.rulesSummary.rules[0]?.content).toBe('Workspace B rules');

    // Subsequent save targets workspace B only
    const patchBPromise = hook.patchRule({ id: 'workspace-root:AGENTS.md', content: 'Workspace B updated' });
    patchB.resolve({ ok: true, status: 200, data: { ok: true, ...summaryBUpdated } });
    await patchBPromise;
    await flushMicrotasks();

    hook = renderRulesHook(propsB);
    expect(patchPayloads[1]).toEqual({
      id: 'workspace-root:AGENTS.md',
      content: 'Workspace B updated',
      workspacePath: '/ws/b',
    });
    expect(hook.rulesSummary.rules[0]?.content).toBe('Workspace B updated');
  });

  it('clears summary and ignores stale create/delete responses across gateway switches', async () => {
    const pushToast = vi.fn();
    const gatewayScopeSeqRef = { current: 1 };

    const getGw1 = createDeferred<MockFetchRes>();
    const createGw1 = createDeferred<MockFetchRes>();
    const getGw2 = createDeferred<MockFetchRes>();

    const summaryGw1 = makeSummary('gw-1', 'Gateway 1 rules');
    const summaryGw1Created = makeSummary('gw-1', 'Gateway 1 created');
    const summaryGw2 = makeSummary('gw-2', 'Gateway 2 rules');

    fetchProductJsonMock.mockImplementation((url, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET' && url.startsWith('http://127.0.0.1:4390')) return getGw1.promise;
      if (method === 'POST' && url.startsWith('http://127.0.0.1:4390')) return createGw1.promise;
      if (method === 'GET' && url.startsWith('http://127.0.0.1:5390')) return getGw2.promise;
      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    const propsGw1 = {
      connectionMode: 'server-hub' as const,
      selectedWorkspacePath: '/ws/shared',
      bootstrapSeq: 1,
      pushToast,
      gatewayScopeSeqRef,
    };
    renderRulesHook(propsGw1);
    getGw1.resolve({ ok: true, status: 200, data: { ok: true, ...summaryGw1 } });
    await flushMicrotasks();

    let hook = renderRulesHook(propsGw1);
    expect(hook.rulesSummary.rules[0]?.content).toBe('Gateway 1 rules');

    // Initiate create on gateway 1, then switch to gateway 2
    const createPromise = hook.createRule({ scope: 'workspace', name: 'extra.md', content: 'gw1' });
    storedGatewayBase = 'http://127.0.0.1:5390';
    gatewayScopeSeqRef.current = 2;
    const propsGw2 = { ...propsGw1, bootstrapSeq: 2 };
    renderRulesHook(propsGw2);

    // Summary is cleared immediately on gateway switch
    hook = renderRulesHook(propsGw2);
    expect(hook.rulesSummary).toEqual(EMPTY_RULES_SUMMARY);

    // Gateway 2 GET completes, then late Gateway 1 POST completes
    getGw2.resolve({ ok: true, status: 200, data: { ok: true, ...summaryGw2 } });
    await flushMicrotasks();
    createGw1.resolve({ ok: true, status: 200, data: { ok: true, ...summaryGw1Created } });
    await createPromise;
    await flushMicrotasks();

    hook = renderRulesHook(propsGw2);
    expect(hook.rulesSummary.rules[0]?.content).toBe('Gateway 2 rules');
    expect(pushToast).not.toHaveBeenCalled();
  });
});
