/**
 * Behavioral regression tests for A->B->A remote session switching during in-flight
 * queue writes and composer dock remounts (`remote-queue-scope-switch-aba.test.ts`).
 * Covers:
 * 1) N=20 A->B->A HTTP 200 enqueue -> 0 dropped snapshots, 20/20 rememberSentImages, 0 leaks to Session B.
 * 2) N=20 A->B->A REQUEST_TIMEOUT enqueue -> 0 skipped list + clientCmdId receipt reconciliations, 0 false toasts.
 * 3) N=20 A->B->A Dock remount during handleEditQueued & handleRetryQueued -> 0 lost restored drafts/attachments,
 *    subsequent keystroke appends instead of overwriting, delayed unmount of Dock A1 never clobbers Dock A2.
 * 4) Staying on Session B isolates items, rememberSentImages, attachments, and error toasts from Session A.
 * 5) Endpoint change (ep1 -> ep2 and ep1 -> ep2 -> ep1) clears scopesByKey and ignores late completions.
 * Author: Tanner
 */
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));
const depsChanged = (a?: unknown[], b?: unknown[]) =>
  !a || !b || a.length !== b.length || a.some((v, i) => !Object.is(v, b[i]));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useId: () => (harnessBox.current ? `:aba${harnessBox.current.cursor++}:` : actual.useId()),
    useSyncExternalStore: <T,>(s: (cb: () => void) => () => void, snap: () => T, ss?: () => T) =>
      (harnessBox.current ? (harnessBox.current.cursor++, snap()) : actual.useSyncExternalStore(s, snap, ss)),
    useRef<T>(initial: T) {
      const h = harnessBox.current;
      if (!h) return actual.useRef(initial);
      const i = h.cursor++;
      return (h.refs[i] ??= { current: initial }) as { current: T };
    },
    useState<T>(initial: T | (() => T)) {
      const h = harnessBox.current;
      if (!h) return actual.useState(initial);
      const i = h.cursor++;
      if (!(i in h.states)) h.states[i] = typeof initial === 'function' ? (initial as () => T)() : initial;
      const set = (next: T | ((p: T) => T)) => {
        h.states[i] = typeof next === 'function' ? (next as (p: T) => T)(h.states[i] as T) : next;
      };
      return [h.states[i] as T, set] as const;
    },
    useMemo<T>(fn: () => T, deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useMemo(fn, deps);
      const i = h.cursor++;
      const prev = h.memos[i];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = fn();
        h.memos[i] = { value, deps };
        return value;
      }
      return prev.value as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useCallback(fn, deps ?? []);
      const i = h.cursor++;
      const prev = h.memos[i];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.memos[i] = { value: fn, deps };
        return fn;
      }
      return prev.value as T;
    },
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(create, deps);
      h.pendingEffects.push({ index: h.cursor++, create, deps });
    },
    useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useLayoutEffect(create, deps);
      h.pendingEffects.push({ index: h.cursor++, create, deps });
    },
  };
});

import { AgentHubComposer, type AgentHubComposerProps } from '../src/components/AgentHubComposer';
import { AgentHubComposerDock, type AgentHubComposerDockProps } from '../src/components/AgentHubComposerDock';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import type { OptimisticRemoteAttachment } from '../src/state/agentHubFsm';
import { clearPromptImages, restorePromptImages } from '../src/state/remotePromptImages';
import { formatRemoteQueueError, useRemotePromptQueue, type RemoteQueueEntry } from '../src/state/useRemotePromptQueue';
import { buildSessionDraftScopeKey } from '../src/state/useSharedDraft';
import { readSessionDraft } from '../src/utils/experienceContinuity';

const createHarness = (): HookHarness => ({
  cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [],
});

const runHarness = <T,>(h: HookHarness, render: () => T): T => {
  harnessBox.current = h;
  h.cursor = 0;
  h.pendingEffects = [];
  try {
    const out = render();
    for (const eff of h.pendingEffects.splice(0)) {
      const prev = h.effects[eff.index];
      if (!prev || depsChanged(prev.deps, eff.deps)) {
        if (typeof prev?.cleanup === 'function') prev.cleanup();
        const cleanup = eff.create();
        h.effects[eff.index] = { deps: eff.deps, cleanup };
      }
    }
    return out;
  } finally {
    harnessBox.current = null;
  }
};

const unmountHarness = (h: HookHarness) => {
  for (const eff of h.effects) {
    if (typeof eff?.cleanup === 'function') eff.cleanup();
  }
  h.effects = [];
};

const DockFn = (AgentHubComposerDock as unknown as { type: (p: AgentHubComposerDockProps) => ReactElement }).type;

function findComposerProps(node: ReactNode): AgentHubComposerProps {
  if (!node || typeof node !== 'object') throw new Error('AgentHubComposer not found');
  if (Array.isArray(node)) {
    for (const child of node) {
      try { return findComposerProps(child); } catch { /* continue */ }
    }
    throw new Error('AgentHubComposer not found');
  }
  if (!isValidElement(node)) throw new Error('AgentHubComposer not found');
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.type === AgentHubComposer) return el.props as unknown as AgentHubComposerProps;
  return findComposerProps(el.props.children as ReactNode);
}

function stubBrowserEnv() {
  const store = new Map<string, string>();
  const storage = {
    get length() { return store.size; },
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => { store.clear(); },
  };
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('document', { hidden: false, visibilityState: 'visible', addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal('window', {
    location: new URL('http://localhost/'),
    localStorage: storage,
    sessionStorage: storage,
    setInterval: vi.fn(() => 1),
    clearInterval: vi.fn(),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const makeSession = (hubSessionId: string): RemoteSessionInfo => ({
  hubSessionId, runnerId: 'pc', title: hubSessionId, agent: 'codex', workspacePath: '/repo',
  executionState: 'running', controlConnected: true, hostGeneration: 'g1', online: true, currentTurnId: 'turn-1',
});

const IMG_ATT: OptimisticRemoteAttachment = {
  name: 'capture.png', media_type: 'image/png', encoding: 'base64', data: 'aGVsbG8=',
};

describe('Remote prompt queue & composer dock A->B->A scope-switch regressions', () => {
  afterEach(() => {
    harnessBox.current = null;
    clearPromptImages();
    vi.unstubAllGlobals();
  });

  it('delivers HTTP 200 snapshots and rememberSentImages across N=20 A->B->A switches with 0 leaks to Session B', async () => {
    const N = 20;
    const sessionA = makeSession('hub-aba-200-a');
    const sessionB = makeSession('hub-aba-200-b');
    let droppedSnapshots = 0;
    let droppedImages = 0;
    let crossSessionLeaks = 0;
    let totalWrites = 0;

    for (let i = 0; i < N; i += 1) {
      stubBrowserEnv();
      clearPromptImages();
      let releaseWrite: (() => void) | null = null;
      let capturedId = '';

      vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
        const payload = JSON.parse(String(init?.body ?? '{}')) as { action: string; id?: string; command?: RemoteQueueEntry['command'] };
        if (payload.action === 'enqueue') {
          totalWrites += 1;
          capturedId = payload.id ?? `cmd-${i}`;
          return new Promise<Response>((resolve) => {
            releaseWrite = () => resolve(jsonResponse({
              revision: String(i + 1),
              items: [{ id: capturedId, state: 'waiting', command: payload.command ?? { text: `prompt-${i}` } }],
            }));
          });
        }
        return Promise.resolve(jsonResponse({ revision: String(i + 1), items: [] }));
      }));

      const qh = createHarness();
      const qA1 = runHarness(qh, () => useRemotePromptQueue('ep-200', false, sessionA, [], () => {}));
      const enqueuePromise = qA1.enqueue({ prompt: `prompt-${i}`, attachments: [IMG_ATT] });
      await vi.waitFor(() => expect(releaseWrite).not.toBeNull());

      // Switch to Session B while write is in-flight -> Session B must remain idle and empty
      const qB = runHarness(qh, () => useRemotePromptQueue('ep-200', false, sessionB, [], () => {}));
      if (qB.busy || qB.items.length > 0) crossSessionLeaks += 1;

      // Return to Session A before HTTP 200 returns -> reuses scope (busy === true)
      const qABack = runHarness(qh, () => useRemotePromptQueue('ep-200', false, sessionA, [], () => {}));
      expect(qABack.busy).toBe(true);

      releaseWrite!();
      expect(await enqueuePromise).toBe(true);

      const qAAfter = runHarness(qh, () => useRemotePromptQueue('ep-200', false, sessionA, [], () => {}));
      expect(qAAfter.busy).toBe(false);
      if (qAAfter.items.length !== 1 || qAAfter.items[0]?.id !== capturedId) droppedSnapshots += 1;

      const restoredA = restorePromptImages(
        [{ id: capturedId, kind: 'user', text: `prompt-${i}`, missingImageCount: 1, imageNames: ['capture.png'] }],
        sessionA.runnerId, sessionA.hubSessionId, [],
      );
      if (!restoredA[0]?.images?.length) droppedImages += 1;

      const restoredB = restorePromptImages(
        [{ id: capturedId, kind: 'user', text: `prompt-${i}`, missingImageCount: 1, imageNames: ['capture.png'] }],
        sessionB.runnerId, sessionB.hubSessionId, [],
      );
      const qBAfter = runHarness(qh, () => useRemotePromptQueue('ep-200', false, sessionB, [], () => {}));
      if (qBAfter.items.length > 0 || restoredB[0]?.images?.length) crossSessionLeaks += 1;

      unmountHarness(qh);
    }

    expect(droppedSnapshots).toBe(0);
    expect(droppedImages).toBe(0);
    expect(crossSessionLeaks).toBe(0);
    expect(totalWrites / N).toBe(1);
  });

  it('reconciles REQUEST_TIMEOUT via list and clientCmdId receipt across N=20 A->B->A switches without false failure toasts', async () => {
    const N = 20;
    const sessionA = makeSession('hub-aba-to-a');
    const sessionB = makeSession('hub-aba-to-b');
    let skippedReconciliations = 0;
    let falseToasts = 0;
    let totalWrites = 0;

    for (let i = 0; i < N; i += 1) {
      stubBrowserEnv();
      let rejectWrite: (() => void) | null = null;
      let capturedId = '';
      let listCalls = 0;
      let detailCalls = 0;
      const toasts: string[] = [];

      vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET') {
          detailCalls += 1;
          return Promise.resolve(jsonResponse({
            binding: null,
            cursor: 20 + i,
            commands: [{
              command: { client_cmd_id: capturedId, hub_session_id: sessionA.hubSessionId, command: { action: 'send_prompt', text: `to-${i}` } },
              receipt: { status: 'accepted', result: { turn: { id: `turn-${i}` } } },
            }],
          }));
        }
        const payload = JSON.parse(String(init?.body ?? '{}')) as { action: string; id?: string };
        if (payload.action === 'enqueue') {
          totalWrites += 1;
          capturedId = payload.id ?? `to-cmd-${i}`;
          return new Promise<Response>((_resolve, reject) => {
            rejectWrite = () => reject(new Error('REQUEST_TIMEOUT'));
          });
        }
        listCalls += 1;
        return Promise.resolve(jsonResponse({ revision: String(i + 2), items: [] }));
      }));

      const qh = createHarness();
      const qA1 = runHarness(qh, () => useRemotePromptQueue('ep-to', false, sessionA, [], (m) => toasts.push(m)));
      const enqueuePromise = qA1.enqueue({ prompt: `to-${i}` });
      await vi.waitFor(() => expect(rejectWrite).not.toBeNull());

      runHarness(qh, () => useRemotePromptQueue('ep-to', false, sessionB, [], (m) => toasts.push(m)));
      runHarness(qh, () => useRemotePromptQueue('ep-to', false, sessionA, [], (m) => toasts.push(m)));

      rejectWrite!();
      const ok = await enqueuePromise;
      if (!ok || listCalls < 1 || detailCalls < 1) skippedReconciliations += 1;
      if (toasts.length > 0) falseToasts += 1;

      unmountHarness(qh);
    }

    expect(skippedReconciliations).toBe(0);
    expect(falseToasts).toBe(0);
    expect(totalWrites / N).toBe(1);
  });

  it('hydrates remounted Dock A2 live state and attachments across N=20 A->B->A edit/retry remounts and resists delayed unmount', async () => {
    const N = 20;
    const sessionA = makeSession('hub-aba-dock-a');
    const sessionB = makeSession('hub-aba-dock-b');
    const scopeKeyA = buildSessionDraftScopeKey(sessionA);
    const scopeKeyB = buildSessionDraftScopeKey(sessionB);
    let lostDrafts = 0;
    let crossSessionLeaks = 0;

    for (let i = 0; i < N; i += 1) {
      for (const mode of ['edit', 'retry'] as const) {
        stubBrowserEnv();
        let releaseRemove: (() => void) | null = null;
        const qh = createHarness();
        const stagedFiles: Record<string, OptimisticRemoteAttachment[]> = {};
        const setAttachmentsMock = vi.fn((
          action: OptimisticRemoteAttachment[] | ((prev: OptimisticRemoteAttachment[]) => OptimisticRemoteAttachment[]),
          target?: Pick<RemoteSessionInfo, 'runnerId' | 'hubSessionId'>,
        ) => {
          const targetId = target ? `${target.runnerId}:${target.hubSessionId}` : `${sessionA.runnerId}:${sessionA.hubSessionId}`;
          const prev = stagedFiles[targetId] ?? [];
          stagedFiles[targetId] = typeof action === 'function' ? action(prev) : action;
        });

        const queuedItem: RemoteQueueEntry = {
          id: `q-${mode}-${i}`,
          state: mode === 'retry' ? 'failed' : 'waiting',
          error: mode === 'retry' ? 'runner_offline' : undefined,
          command: { text: `restored-${mode}-${i}`, attachments: [IMG_ATT] },
        };

        const makeProps = (session: RemoteSessionInfo, scopeKey: string): AgentHubComposerDockProps => ({
          startingTurn: false,
          controlPhase: 'controlled',
          pushToast: vi.fn(),
          sendSessionCommand: vi.fn(async () => true),
          queue: {
            items: session.hubSessionId === sessionA.hubSessionId ? [queuedItem] : [],
            busy: false,
            attachments: stagedFiles[`${session.runnerId}:${session.hubSessionId}`] ?? [],
            setAttachments: setAttachmentsMock,
            migrateAttachments: vi.fn(),
            enqueue: vi.fn(async () => true),
            remove: vi.fn(() => new Promise<boolean>((resolve) => {
              releaseRemove = () => resolve(true);
            })),
            steer: vi.fn(async () => true),
          },
          session,
          sessionScopeKey: scopeKey,
          runnerLabel: 'pc', modelOptions: [], codexGoal: false, canSendGoalNow: false,
          isMobile: false, isEn: true, isRemoteRunning: true, cmdBusy: false, controlPending: false, browserOnline: true,
          canDeliverNow: false, canEnqueuePrompt: true, canSteer: false, syncDrafts: false, onDispatchPayload: async () => true,
        });

        const dockA1 = createHarness();
        const c1 = findComposerProps(runHarness(dockA1, () => DockFn(makeProps(sessionA, scopeKeyA))));
        const opPromise = mode === 'edit' ? c1.onEditQueued() : c1.onRetryQueued();
        await vi.waitFor(() => expect(releaseRemove).not.toBeNull());

        // Mount Dock B briefly, then remount Dock A2 before Dock A1's delayed unmount runs on even trials
        const dockB = createHarness();
        runHarness(dockB, () => DockFn(makeProps(sessionB, scopeKeyB)));
        const dockA2 = createHarness();
        if (i % 2 === 0) {
          runHarness(dockA2, () => DockFn(makeProps(sessionA, scopeKeyA)));
          unmountHarness(dockA1); // Delayed unmount of Dock A1 must NOT clobber Dock A2 handle
        } else {
          unmountHarness(dockA1);
          runHarness(dockA2, () => DockFn(makeProps(sessionA, scopeKeyA)));
        }

        releaseRemove!();
        await opPromise;

        const c2After = findComposerProps(runHarness(dockA2, () => DockFn(makeProps(sessionA, scopeKeyA))));
        expect(c2After.promptDraft).toBe(`restored-${mode}-${i}`);
        expect(readSessionDraft(scopeKeyA)).toBe(`restored-${mode}-${i}`);
        expect(setAttachmentsMock).toHaveBeenCalledTimes(1);
        c2After.onPromptDraftChange(`${c2After.promptDraft} + typed`);
        const c2Typed = findComposerProps(runHarness(dockA2, () => DockFn(makeProps(sessionA, scopeKeyA))));

        if (c2Typed.promptDraft !== `restored-${mode}-${i} + typed`) lostDrafts += 1;
        expect(stagedFiles[`${sessionA.runnerId}:${sessionA.hubSessionId}`]).toEqual([IMG_ATT]);

        const cBAfter = findComposerProps(runHarness(dockB, () => DockFn(makeProps(sessionB, scopeKeyB))));
        if (cBAfter.promptDraft !== '' || (stagedFiles[`${sessionB.runnerId}:${sessionB.hubSessionId}`]?.length ?? 0) > 0) {
          crossSessionLeaks += 1;
        }

        unmountHarness(dockA2);
        expect(readSessionDraft(scopeKeyA)).toBe(`restored-${mode}-${i} + typed`);
        unmountHarness(dockB);
        unmountHarness(qh);
      }
    }

    expect(lostDrafts).toBe(0);
    expect(crossSessionLeaks).toBe(0);
  });

  it('isolates Session B from Session A late 200 snapshots and rememberSentImages while surfacing same-endpoint failure toasts', async () => {
    stubBrowserEnv();
    const sessionA = makeSession('hub-iso-a');
    const sessionB = makeSession('hub-iso-b');
    const toasts: string[] = [];
    let releaseFirst: (() => void) | null = null;
    let rejectSecond: (() => void) | null = null;
    let callIdx = 0;

    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body ?? '{}')) as { action: string; id?: string; command?: RemoteQueueEntry['command'] };
      if (payload.action === 'enqueue') {
        callIdx += 1;
        if (callIdx === 1) {
          return new Promise<Response>((resolve) => {
            releaseFirst = () => resolve(jsonResponse({
              revision: '2',
              items: [{ id: payload.id ?? 'id-1', state: 'waiting', command: payload.command ?? { text: 'a-ok' } }],
            }));
          });
        }
        return new Promise<Response>((_resolve, reject) => {
          rejectSecond = () => reject(new Error('HTTP_413'));
        });
      }
      return Promise.resolve(jsonResponse({ revision: '2', items: [] }));
    }));

    const qh = createHarness();
    const qA = runHarness(qh, () => useRemotePromptQueue('ep-iso', false, sessionA, [], (m) => toasts.push(m)));
    const p1 = qA.enqueue({ prompt: 'a-ok', attachments: [IMG_ATT] });
    await vi.waitFor(() => expect(releaseFirst).not.toBeNull());

    // Stay on Session B while Session A's HTTP 200 completes
    runHarness(qh, () => useRemotePromptQueue('ep-iso', false, sessionB, [], (m) => toasts.push(m)));
    releaseFirst!();
    expect(await p1).toBe(true);

    const qBAfterOk = runHarness(qh, () => useRemotePromptQueue('ep-iso', false, sessionB, [], (m) => toasts.push(m)));
    expect(qBAfterOk.items).toEqual([]);
    const restoredB = restorePromptImages(
      [{ id: 'id-1', kind: 'user', text: 'a-ok', missingImageCount: 1, imageNames: ['capture.png'] }],
      sessionB.runnerId, sessionB.hubSessionId, [],
    );
    expect(restoredB[0]?.images).toBeUndefined();

    // Start a failing write on Session A, switch to Session B on the same endpoint before it fails -> error toast still notifies user
    const qA2 = runHarness(qh, () => useRemotePromptQueue('ep-iso', false, sessionA, [], (m) => toasts.push(m)));
    const p2 = qA2.enqueue({ prompt: 'a-fail' });
    await vi.waitFor(() => expect(rejectSecond).not.toBeNull());
    runHarness(qh, () => useRemotePromptQueue('ep-iso', false, sessionB, [], (m) => toasts.push(m)));
    rejectSecond!();
    expect(await p2).toBe(false);
    expect(toasts).toEqual([formatRemoteQueueError('NETWORK_ERROR', false)]);

    unmountHarness(qh);
  });

  it('clears scopesByKey on endpoint change and ignores late completions from the previous endpoint', async () => {
    stubBrowserEnv();
    const sessionA = makeSession('hub-ep-a');
    let releaseEp1: (() => void) | null = null;

    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body ?? '{}')) as { action: string; id?: string; command?: RemoteQueueEntry['command'] };
      if (payload.action === 'enqueue') {
        return new Promise<Response>((resolve) => {
          releaseEp1 = () => resolve(jsonResponse({
            revision: '5',
            items: [{ id: payload.id ?? 'old-ep1', state: 'waiting', command: payload.command ?? { text: 'from-ep1' } }],
          }));
        });
      }
      return Promise.resolve(jsonResponse({ revision: '5', items: [] }));
    }));

    const qh = createHarness();
    const qEp1 = runHarness(qh, () => useRemotePromptQueue('https://gw-1.test', false, sessionA, [], () => {}));
    const pOld = qEp1.enqueue({ prompt: 'from-ep1', attachments: [IMG_ATT] });
    await vi.waitFor(() => expect(releaseEp1).not.toBeNull());

    // Switch endpoint ep1 -> ep2 -> ep1 before the old write finishes
    const qEp2 = runHarness(qh, () => useRemotePromptQueue('https://gw-2.test', false, sessionA, [], () => {}));
    expect(qEp2.busy).toBe(false);
    expect(qEp2.items).toEqual([]);

    const qEp1New = runHarness(qh, () => useRemotePromptQueue('https://gw-1.test', false, sessionA, [], () => {}));
    expect(qEp1New.busy).toBe(false);

    // Late completion from pre-switch ep1 must not hydrate the new ep1 epoch
    releaseEp1!();
    await pOld;
    const qEp1After = runHarness(qh, () => useRemotePromptQueue('https://gw-1.test', false, sessionA, [], () => {}));
    expect(qEp1After.items).toEqual([]);
    expect(qEp1After.busy).toBe(false);

    unmountHarness(qh);
  });

  it('preserves per-key snapshots across ready=true A->B->A conditional list responses without in-flight writes', async () => {
    stubBrowserEnv();
    const sessionA = makeSession('hub-cond-a');
    const sessionB = makeSession('hub-cond-b');
    const itemA: RemoteQueueEntry = { id: 'q-a-1', state: 'waiting', command: { text: 'queued-on-A' } };
    const itemB: RemoteQueueEntry = { id: 'q-b-1', state: 'waiting', command: { text: 'queued-on-B' } };
    const serverState: Record<string, { revision: string; items: RemoteQueueEntry[] }> = {
      [sessionA.hubSessionId]: { revision: 'rev-A', items: [itemA] },
      [sessionB.hubSessionId]: { revision: 'rev-B', items: [itemB] },
    };
    const listRequests: Array<{ sessionId: string; revision?: string }> = [];

    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body ?? '{}')) as { action: string; revision?: string };
      const sessionId = url.includes(sessionA.hubSessionId) ? sessionA.hubSessionId : sessionB.hubSessionId;
      const current = serverState[sessionId]!;
      listRequests.push({ sessionId, revision: payload.revision });
      if (payload.revision === current.revision) {
        return Promise.resolve(jsonResponse({ revision: current.revision }));
      }
      return Promise.resolve(jsonResponse({ revision: current.revision, items: current.items }));
    }));

    const flushAsync = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
    const noop = () => {};

    const qh = createHarness();
    // 1) Visit Session A -> fetches full [itemA] at rev-A
    runHarness(qh, () => useRemotePromptQueue('ep-cond', true, sessionA, [], noop));
    await vi.waitFor(() => {
      const q = runHarness(qh, () => useRemotePromptQueue('ep-cond', true, sessionA, [], noop));
      expect(q.items).toEqual([itemA]);
    });

    // 2) Switch to Session B -> fetches full [itemB] at rev-B
    const beforeB = listRequests.length;
    runHarness(qh, () => useRemotePromptQueue('ep-cond', true, sessionB, [], noop));
    await vi.waitFor(() => expect(listRequests.length).toBeGreaterThan(beforeB));
    await vi.waitFor(() => {
      const q = runHarness(qh, () => useRemotePromptQueue('ep-cond', true, sessionB, [], noop));
      expect(q.items).toEqual([itemB]);
    });

    // 3) Switch back to Session A -> conditional list sends rev-A and receives { revision: 'rev-A' } without items;
    //    paired per-key snapshot must still show [itemA] after list completes.
    const beforeABack = listRequests.length;
    runHarness(qh, () => useRemotePromptQueue('ep-cond', true, sessionA, [], noop));
    await vi.waitFor(() => expect(listRequests.length).toBeGreaterThan(beforeABack));
    await flushAsync();
    const qA2 = runHarness(qh, () => useRemotePromptQueue('ep-cond', true, sessionA, [], noop));
    expect(listRequests[beforeABack]).toEqual({ sessionId: sessionA.hubSessionId, revision: 'rev-A' });
    expect(qA2.items).toEqual([itemA]);

    // 4) Subsequent server revision change on Session A still updates items via online refresh
    const itemA2: RemoteQueueEntry = { id: 'q-a-2', state: 'waiting', command: { text: 'queued-on-A-v2' } };
    serverState[sessionA.hubSessionId] = { revision: 'rev-A-2', items: [itemA2] };
    const onlineHandler = (window.addEventListener as ReturnType<typeof vi.fn>).mock.calls
      .findLast(([event]) => event === 'online')?.[1] as (() => void) | undefined;
    expect(onlineHandler).toBeTypeOf('function');
    const beforePoll = listRequests.length;
    onlineHandler!();
    await vi.waitFor(() => expect(listRequests.length).toBeGreaterThan(beforePoll));
    await vi.waitFor(() => {
      const q = runHarness(qh, () => useRemotePromptQueue('ep-cond', true, sessionA, [], noop));
      expect(q.items).toEqual([itemA2]);
    });
    expect(listRequests[beforePoll]).toEqual({ sessionId: sessionA.hubSessionId, revision: 'rev-A' });

    // 5) Switching endpoint clears both scopesByKey and saved snapshots so returning to ep-cond requests without stale revision
    runHarness(qh, () => useRemotePromptQueue('ep-cond-other', false, sessionA, [], noop));
    const beforeEpReturn = listRequests.length;
    runHarness(qh, () => useRemotePromptQueue('ep-cond', true, sessionA, [], noop));
    await vi.waitFor(() => expect(listRequests.length).toBeGreaterThan(beforeEpReturn));
    await vi.waitFor(() => {
      const q = runHarness(qh, () => useRemotePromptQueue('ep-cond', true, sessionA, [], noop));
      expect(q.items).toEqual([itemA2]);
    });
    expect(listRequests[beforeEpReturn]).toEqual({ sessionId: sessionA.hubSessionId, revision: undefined });

    unmountHarness(qh);
  });
});
