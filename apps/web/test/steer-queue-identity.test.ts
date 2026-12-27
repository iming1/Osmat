/**
 * Regression tests for mid-run steer queue identity matching and serialization
 * between `reattachActiveSessionRun` and `steerActiveRun`.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';
import { useProductRunActions, type ProductRunActionsDeps } from '../src/state/productRunActions';
import { settleSessionQueue } from '../src/state/productSessionTree';
import * as productSseClient from '../src/state/productSseClient';
import { DEFAULT_PRODUCT_SETTINGS } from '../src/state/productApiClient';
import type { QueuedFollowUpItem } from '../src/types/product';

function makeSession(sessionId: string): PersistentChatSession {
  const now = '2026-12-26T08:00:00.000Z';
  return {
    sessionId,
    title: sessionId,
    createdAt: now,
    updatedAt: now,
    agentId: 'osmat',
    modelId: 'openai/codex-fast',
    harnessMode: 'auto',
    strengthProfile: 'auto',
    executionPlane: 'cloud-hub',
    entries: [],
    todos: [],
  };
}

function createRunActionsHarness(overrides: Partial<ProductRunActionsDeps> = {}) {
  let sessionsState: PersistentChatSession[] = [makeSession('sess_1')];
  let queuedBySession: Record<string, QueuedFollowUpItem[]> = {};
  const queuedBySessionRef = { current: queuedBySession };
  const enqueuePrompt = vi.fn((text: string, targetSessionId?: string) => {
    const sid = targetSessionId || 'sess_1';
    const item: QueuedFollowUpItem = { id: `q_${Date.now()}_${Math.random()}`, sessionId: sid, text, createdAt: Date.now() };
    queuedBySession = { ...queuedBySession, [sid]: [...(queuedBySession[sid] ?? []), item] };
    queuedBySessionRef.current = queuedBySession;
  });
  const removeQueuedPrompt = vi.fn((id: string) => {
    const next: Record<string, QueuedFollowUpItem[]> = {};
    for (const [k, list] of Object.entries(queuedBySession)) {
      const filtered = list.filter((it) => it.id !== id);
      if (filtered.length > 0) next[k] = filtered;
    }
    queuedBySession = next;
    queuedBySessionRef.current = next;
  });
  const pushToast = vi.fn();
  const sendPromptRef = { current: vi.fn(async () => false) as ProductRunActionsDeps['sendPromptRef']['current'] };
  const deps: ProductRunActionsDeps = {
    connectionMode: 'server-hub',
    settings: DEFAULT_PRODUCT_SETTINGS,
    hostCapabilities: {
      platform: 'linux', workspaceRoot: '/tmp', localOnly: false,
      canSpawnTerminal: false, supportsNativeNotifications: false, supportsTray: false,
    } as ProductRunActionsDeps['hostCapabilities'],
    models: [{ id: 'openai/codex-fast', displayName: 'Codex Fast', provider: 'openai' }],
    selectedWorkspacePath: '/tmp',
    selectedAgentId: 'osmat',
    strengthProfile: 'auto',
    selectedModelId: 'openai/codex-fast',
    harnessMode: 'auto',
    executionPlane: 'cloud-hub',
    effortLevel: 'medium',
    quotesByScopeRef: { current: {} },
    imagesByScopeRef: { current: {} },
    clearQuotes: vi.fn(),
    clearImageAttachments: vi.fn(),
    pendingApproval: null,
    pendingApprovals: [],
    setPendingApprovals: vi.fn(),
    setActivePageState: vi.fn(),
    setSessions: (updater) => {
      sessionsState = typeof updater === 'function' ? updater(sessionsState) : updater;
      deps.sessionsRef.current = sessionsState;
    },
    setStreamingRun: vi.fn(),
    setLastRunAborted: vi.fn(),
    setQueuedBySession: (updater) => {
      queuedBySession = typeof updater === 'function' ? updater(queuedBySession) : updater;
      queuedBySessionRef.current = queuedBySession;
    },
    setCheckpoints: vi.fn(),
    setCompiledPrompt: vi.fn(),
    setActiveSessionId: vi.fn(),
    enqueuePrompt,
    removeQueuedPrompt,
    pushToast,
    refreshAgentHub: vi.fn(async () => {}),
    refreshBootstrap: vi.fn(async () => {}),
    activeSessionIdRef: { current: 'sess_1' },
    sessionsRef: { current: sessionsState },
    streamingRunRef: { current: null },
    queuedBySessionRef,
    runAbortRef: { current: null },
    manualAbortedRef: { current: false },
    startingRunRef: { current: false },
    runEpochRef: { current: 1 },
    activeRunSettledRef: { current: null },
    deletedSessionIdsRef: { current: new Set() },
    sendPromptRef,
    ...overrides,
  };

  let actions!: ReturnType<typeof useProductRunActions>;
  function Harness() {
    actions = useProductRunActions(deps);
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  return { actions, deps, removeQueuedPrompt, pushToast, getQueued: () => queuedBySession };
}

const originalFetch = globalThis.fetch;

beforeEach(() => {
  vi.stubGlobal('window', {
    location: {
      origin: 'http://127.0.0.1:4390',
      hostname: '127.0.0.1',
      port: '4390',
      protocol: 'http:',
      pathname: '/',
      search: '',
      href: 'http://127.0.0.1:4390/',
    },
  });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Steer queue identity matching & reattachActiveSessionRun serialization', () => {
  it('awaits in-flight steer during reattachActiveSessionRun and restores entry on HTTP 404 rejection', async () => {
    const { actions, deps, pushToast, getQueued } = createRunActionsHarness();
    deps.streamingRunRef.current = {
      runId: 'run_1',
      sessionId: 'sess_1',
      startedAtMs: Date.now(),
      thinkingText: '',
      assistantText: '',
      activeTools: [],
      todos: [],
    };

    let resolveSteerFetch!: (res: Response) => void;
    globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/runs/run_1/steer')) {
        return new Promise<Response>((resolve) => {
          resolveSteerFetch = resolve;
        });
      }
      if (url.includes('/v1/runs/active')) {
        return Promise.resolve(new Response(JSON.stringify({ runs: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }));
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    }) as typeof fetch;

    const onAccepted = vi.fn();
    const steerPromise = actions.steerActiveRun('follow up after run finish', undefined, { onAccepted });

    // Run ends locally before steer HTTP response arrives, then 4s polling runs.
    deps.streamingRunRef.current = null;
    let reattachSettled = false;
    const reattachPromise = actions.reattachActiveSessionRun('sess_1').then((res) => {
      reattachSettled = true;
      return res;
    });

    // Give reattachActiveSessionRun time to finish fetchActiveProductRuns and hit await promoting.current.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(reattachSettled).toBe(false);
    expect(getQueued().sess_1?.[0]?.paused).toBe(false);

    // Server explicitly rejects steer with HTTP 404 (run already finished).
    resolveSteerFetch(new Response(JSON.stringify({ error: 'run_not_found' }), { status: 404 }));

    const [steerResult, reattachResult] = await Promise.all([steerPromise, reattachPromise]);
    expect(steerResult).toBe(true);
    expect(reattachResult).toBe(false);
    expect(onAccepted).toHaveBeenCalledTimes(1);
    expect(pushToast).toHaveBeenCalledTimes(1);

    const restored = getQueued().sess_1?.[0];
    expect(restored?.text).toBe('follow up after run finish');
    expect(restored?.steerRunId).toBeUndefined();
    expect(restored?.paused).toBeUndefined();

    // Queue is not stuck: settleSessionQueue can promote the restored item as next.
    const settled = settleSessionQueue(getQueued(), 'sess_1', false);
    expect(settled.next?.id).toBe(restored?.id);
  });

  it('recovers a pending steer entry even if it was cloned with paused: true before HTTP 4xx rejection', async () => {
    const { actions, deps, getQueued } = createRunActionsHarness();
    deps.streamingRunRef.current = {
      runId: 'run_clone',
      sessionId: 'sess_1',
      startedAtMs: Date.now(),
      thinkingText: '',
      assistantText: '',
      activeTools: [],
      todos: [],
    };

    let resolveSteer!: (ok: boolean | undefined) => void;
    vi.spyOn(productSseClient, 'steerActiveProductRun').mockImplementationOnce(
      () => new Promise<boolean | undefined>((resolve) => { resolveSteer = resolve; }),
    );

    const steerPromise = actions.steerActiveRun('cloned steer follow up');
    expect(getQueued().sess_1).toHaveLength(1);
    const originalPending = getQueued().sess_1![0];
    expect(originalPending.steerRunId).toBe('run_clone');

    // Simulate settleSessionQueue cloning the entry with paused: true while steer is still in flight.
    const { queues } = settleSessionQueue(deps.queuedBySessionRef.current, 'sess_1', true);
    deps.queuedBySessionRef.current = queues;
    deps.setQueuedBySession(queues);
    expect(getQueued().sess_1![0]).not.toBe(originalPending);
    expect(getQueued().sess_1![0].paused).toBe(true);

    // Explicit 4xx rejection (ok === false) must match by id + steerRunId and restore to unpaused normal item.
    resolveSteer(false);
    await steerPromise;

    const restored = getQueued().sess_1?.[0];
    expect(restored?.id).toBe(originalPending.id);
    expect(restored?.steerRunId).toBeUndefined();
    expect(restored?.paused).toBeUndefined();
    expect(settleSessionQueue(getQueued(), 'sess_1', false).next?.id).toBe(originalPending.id);
  });

  it('preserves pausing on indeterminate HTTP 5xx steer failures', async () => {
    const { actions, deps, getQueued } = createRunActionsHarness();
    deps.streamingRunRef.current = {
      runId: 'run_500',
      sessionId: 'sess_1',
      startedAtMs: Date.now(),
      thinkingText: '',
      assistantText: '',
      activeTools: [],
      todos: [],
    };

    let resolveSteerFetch!: (res: Response) => void;
    globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/runs/run_500/steer')) {
        return new Promise<Response>((resolve) => {
          resolveSteerFetch = resolve;
        });
      }
      if (url.includes('/v1/runs/active')) {
        return Promise.resolve(new Response(JSON.stringify({ runs: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }));
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    }) as typeof fetch;

    const steerPromise = actions.steerActiveRun('indeterminate 5xx steer');
    deps.streamingRunRef.current = null;
    const reattachPromise = actions.reattachActiveSessionRun('sess_1');

    resolveSteerFetch(new Response('internal error', { status: 500 }));
    await Promise.all([steerPromise, reattachPromise]);

    const pausedItem = getQueued().sess_1?.[0];
    expect(pausedItem?.steerRunId).toBe('run_500');
    expect(pausedItem?.paused).toBe(true);
    expect(settleSessionQueue(getQueued(), 'sess_1', false).next).toBeUndefined();
  });

  it('does not re-insert or toast when onSteerApplied removes the queued item before HTTP 4xx resolves', async () => {
    const { actions, deps, removeQueuedPrompt, pushToast, getQueued } = createRunActionsHarness();
    deps.streamingRunRef.current = {
      runId: 'run_applied',
      sessionId: 'sess_1',
      startedAtMs: Date.now(),
      thinkingText: '',
      assistantText: '',
      activeTools: [],
      todos: [],
    };

    let resolveSteer!: (ok: boolean | undefined) => void;
    vi.spyOn(productSseClient, 'steerActiveProductRun').mockImplementationOnce(
      () => new Promise<boolean | undefined>((resolve) => { resolveSteer = resolve; }),
    );

    const onAccepted = vi.fn();
    const steerPromise = actions.steerActiveRun('already applied via stream', undefined, { onAccepted });
    const pendingId = getQueued().sess_1![0].id;

    // Simulate stream receipt (onSteerApplied) removing the queued entry first.
    removeQueuedPrompt(pendingId);
    expect(getQueued().sess_1).toBeUndefined();

    resolveSteer(false);
    const result = await steerPromise;
    expect(result).toBe(true);
    expect(onAccepted).toHaveBeenCalledTimes(1);
    expect(pushToast).not.toHaveBeenCalled();
    expect(getQueued().sess_1).toBeUndefined();
  });

  it('still settles cleanId when another session is streaming, but exits safely when cleanId becomes active or stale', async () => {
    const { actions, deps, getQueued } = createRunActionsHarness();
    deps.streamingRunRef.current = {
      runId: 'run_s1',
      sessionId: 'sess_1',
      startedAtMs: Date.now(),
      thinkingText: '',
      assistantText: '',
      activeTools: [],
      todos: [],
    };

    let resolveSteer!: (ok: boolean | undefined) => void;
    vi.spyOn(productSseClient, 'steerActiveProductRun').mockImplementationOnce(
      () => new Promise<boolean | undefined>((resolve) => { resolveSteer = resolve; }),
    );
    vi.spyOn(productSseClient, 'fetchActiveProductRuns').mockResolvedValue([]);

    const steerPromise = actions.steerActiveRun('steer before switching session');
    // Another session becomes active in streamingRunRef while sess_1 is no longer streaming.
    deps.streamingRunRef.current = {
      runId: 'run_s2',
      sessionId: 'sess_2',
      startedAtMs: Date.now(),
      thinkingText: '',
      assistantText: '',
      activeTools: [],
      todos: [],
    };
    const reattachPromise = actions.reattachActiveSessionRun('sess_1');

    // Indeterminate steer result leaves steerRunId set; reattach for sess_1 must still pause sess_1.
    resolveSteer(undefined);
    await Promise.all([steerPromise, reattachPromise]);
    expect(getQueued().sess_1?.[0]?.paused).toBe(true);

    // If cleanId itself becomes active before promoting.current resolves, reattach must exit without pausing.
    const harness2 = createRunActionsHarness();
    harness2.deps.streamingRunRef.current = {
      runId: 'run_s1_b',
      sessionId: 'sess_1',
      startedAtMs: Date.now(),
      thinkingText: '',
      assistantText: '',
      activeTools: [],
      todos: [],
    };
    let resolveSteer2!: (ok: boolean | undefined) => void;
    vi.spyOn(productSseClient, 'steerActiveProductRun').mockImplementationOnce(
      () => new Promise<boolean | undefined>((resolve) => { resolveSteer2 = resolve; }),
    );
    vi.spyOn(productSseClient, 'fetchActiveProductRuns').mockResolvedValue([]);

    const steerPromise2 = harness2.actions.steerActiveRun('steer while reattach races');
    harness2.deps.streamingRunRef.current = null;
    const reattachPromise2 = harness2.actions.reattachActiveSessionRun('sess_1');
    await Promise.resolve();
    await Promise.resolve();

    // sess_1 becomes active again while reattach is awaiting promoting.current.
    harness2.deps.streamingRunRef.current = {
      runId: 'run_s1_b',
      sessionId: 'sess_1',
      startedAtMs: Date.now(),
      thinkingText: '',
      assistantText: '',
      activeTools: [],
      todos: [],
    };
    resolveSteer2(undefined);
    await Promise.all([steerPromise2, reattachPromise2]);
    expect(harness2.getQueued().sess_1?.[0]?.paused).toBe(false);
  });
});
