/**
 * Regression tests for per-tab shared draft dirty scoping, keepalive save_draft clear,
 * synchronous submit draft clear with deterministic rollback, and persisted in-flight clientCmdId journal.
 * Author: Tanner
 */
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
  subscriptions: Array<{ subscribe: (onStoreChange: () => void) => () => void; unsubscribe?: () => void }>;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));
const tactileCalls = vi.hoisted(() => [] as string[]);

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function createHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [], subscriptions: [] };
}

function renderWithHarness<T>(h: HookHarness, fn: () => T): T {
  harnessBox.current = h;
  h.cursor = 0;
  h.pendingEffects = [];
  try {
    return fn();
  } finally {
    harnessBox.current = null;
  }
}

function flushEffects(h: HookHarness): void {
  const pending = h.pendingEffects.splice(0);
  for (const eff of pending) {
    const prev = h.effects[eff.index];
    if (!prev || depsChanged(prev.deps, eff.deps)) {
      if (typeof prev?.cleanup === 'function') prev.cleanup();
      const cleanup = eff.create();
      h.effects[eff.index] = { deps: eff.deps, cleanup };
    }
  }
}

function unmountHarness(h: HookHarness): void {
  for (const eff of h.effects) {
    if (typeof eff?.cleanup === 'function') eff.cleanup();
  }
  for (const sub of h.subscriptions) {
    sub?.unsubscribe?.();
  }
  h.effects.length = 0;
  h.pendingEffects.length = 0;
  h.subscriptions.length = 0;
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = harnessBox.current;
      if (!h) return actual.useState(initial);
      const idx = h.cursor++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setState] as const;
    },
    useRef<T>(initial: T) {
      const h = harnessBox.current;
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useMemo(factory, deps);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        h.memos[idx] = { value, deps };
        return value;
      }
      return prev.value as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useCallback(fn, deps ?? []);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.memos[idx] = { value: fn, deps };
        return fn;
      }
      return prev.value as T;
    },
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      const prev = h.effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.pendingEffects.push({ index: idx, create, deps });
      }
    },
    useSyncExternalStore<T>(
      subscribe: (onStoreChange: () => void) => () => void,
      getSnapshot: () => T,
      getServerSnapshot?: () => T,
    ): T {
      const h = harnessBox.current;
      if (!h) return actual.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
      const idx = h.cursor++;
      const prev = h.subscriptions[idx];
      if (!prev || prev.subscribe !== subscribe) {
        prev?.unsubscribe?.();
        h.subscriptions[idx] = { subscribe, unsubscribe: subscribe(() => {}) };
      }
      return getSnapshot();
    },
  };
});

vi.mock('../src/state/productCommandsApi', () => ({ useSlashCommands: () => [] }));
vi.mock('../src/utils/interactionPhysics', () => ({
  triggerTactileFeedback: (kind: string) => { tactileCalls.push(kind); },
}));

import { AgentHubComposer, type AgentHubComposerSubmitPayload } from '../src/components/AgentHubComposer';
import { AgentHubComposerDock, type AgentHubComposerDockProps } from '../src/components/AgentHubComposerDock';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { clearPlatformTenantCaches } from '../src/lib/platformCacheReset';
import {
  acquireDirectPromptCmdId,
  clearAllInFlightCmdJournal,
  clearDirectPromptCmdId,
  REMOTE_INFLIGHT_CMD_JOURNAL_KEY,
} from '../src/lib/remoteInFlightJournal';
import {
  enqueueRemoteQueueDraft,
  executeRemoteQueueRequest,
  hydrateRemoteQueueRetryMap,
  recordRemoteEnqueueOutcome,
  remoteQueuePath,
  type QueueRetryEntry,
  type RemoteQueueActionBody,
  type RemoteQueueScope,
} from '../src/state/useRemotePromptQueue';
import {
  buildDraftStorageKey,
  buildSessionDraftScopeKey,
  createSharedDraftSync,
  resetDraftEndpointCapabilities,
  type SharedDraftSnapshot,
  type SharedDraftStatus,
} from '../src/state/useSharedDraft';
import { readSessionDraft, writeSessionDraft } from '../src/utils/experienceContinuity';

const DockFn = (AgentHubComposerDock as unknown as { type: (p: AgentHubComposerDockProps) => ReactElement }).type;
const activeHarnesses: HookHarness[] = [];

function installFakeBrowser() {
  const store = new Map<string, string>();
  const winListeners = new Map<string, Set<() => void>>();
  const docListeners = new Map<string, Set<() => void>>();
  const storage = {
    get length() { return store.size; },
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  };
  const doc = {
    hidden: false,
    addEventListener: (ev: string, fn: () => void) => {
      let set = docListeners.get(ev);
      if (!set) { set = new Set(); docListeners.set(ev, set); }
      set.add(fn);
    },
    removeEventListener: (ev: string, fn: () => void) => { docListeners.get(ev)?.delete(fn); },
  };
  const win = {
    localStorage: storage,
    sessionStorage: storage,
    location: new URL('http://localhost/'),
    addEventListener: (ev: string, fn: () => void) => {
      let set = winListeners.get(ev);
      if (!set) { set = new Set(); winListeners.set(ev, set); }
      set.add(fn);
    },
    removeEventListener: (ev: string, fn: () => void) => { winListeners.get(ev)?.delete(fn); },
    dispatch: (ev: string) => {
      for (const fn of Array.from(winListeners.get(ev) ?? [])) fn();
    },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  return { store, win, doc };
}

function findElement(node: ReactNode, type: unknown): ReactElement<Record<string, unknown>> | null {
  if (!node) return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, type);
      if (found) return found;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  if (node.type === type) return node as ReactElement<Record<string, unknown>>;
  const props = node.props as { children?: ReactNode };
  return findElement(props.children, type);
}

function makeSession(id: string): RemoteSessionInfo {
  return {
    runnerId: 'runner-1',
    hubSessionId: id,
    agent: 'codex',
    workspacePath: '/workspace/osmat',
    title: 'Session',
    online: true,
    controlConnected: true,
    executionState: 'idle',
    hostGeneration: 'gen-1',
  };
}

function makeDockProps(
  session: RemoteSessionInfo,
  overrides: Partial<AgentHubComposerDockProps> = {},
): AgentHubComposerDockProps {
  const scopeKey = buildSessionDraftScopeKey(session);
  return {
    queue: {
      items: [],
      busy: false,
      attachments: [],
      enqueue: vi.fn(async () => true),
      remove: vi.fn(async () => true),
      steer: vi.fn(async () => true),
      setAttachments: vi.fn(),
      migrateAttachments: vi.fn(),
    } as unknown as AgentHubComposerDockProps['queue'],
    startingTurn: false,
    controlPhase: 'controlled',
    sendSessionCommand: vi.fn(async () => true),
    session,
    sessionScopeKey: scopeKey,
    runnerLabel: 'PC',
    modelOptions: [],
    codexGoal: false,
    canSendGoalNow: false,
    isMobile: false,
    isEn: false,
    isRemoteRunning: false,
    cmdBusy: false,
    controlPending: false,
    browserOnline: true,
    canDeliverNow: true,
    canSteer: false,
    syncDrafts: false,
    onDispatchPayload: vi.fn(async () => true),
    ...overrides,
  };
}

function renderDock(h: HookHarness, props: AgentHubComposerDockProps) {
  const tree = renderWithHarness(h, () => DockFn(props));
  flushEffects(h);
  const composer = findElement(tree, AgentHubComposer)!;
  return {
    promptDraft: composer.props.promptDraft as string,
    setDraft: composer.props.onPromptDraftChange as (next: string) => void,
    submit: composer.props.onSubmitPrompt as (
      payload: AgentHubComposerSubmitPayload,
      shouldQueue?: boolean,
      wasSlash?: boolean,
    ) => Promise<void>,
  };
}

beforeEach(() => {
  tactileCalls.length = 0;
  resetDraftEndpointCapabilities();
});

afterEach(() => {
  while (activeHarnesses.length > 0) unmountHarness(activeHarnesses.pop()!);
  clearAllInFlightCmdJournal();
  resetDraftEndpointCapabilities();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Per-tab shared draft dirty scoping and keepalive clear', () => {
  it('prevents Tab B from pushing stale text during Tab A debounce and pulls Tab A revision after save (N=20)', async () => {
    let silentOverwrites = 0;
    for (let i = 0; i < 20; i += 1) {
      vi.useFakeTimers();
      resetDraftEndpointCapabilities();
      const { store } = installFakeBrowser();
      const path = `/sessions/pc/mt-${i}/queue`;
      const scope = { endpoint: 'https://gw.example.com', account: 'user:alice', explicitAccount: true };
      const storageKey = buildDraftStorageKey(path, scope);
      store.set(storageKey, JSON.stringify({ revision: 1, dirty: false }));

      let serverDraft: SharedDraftSnapshot = { revision: 1, text: 'initial' };
      const saves: Array<{ text: string; revision: number }> = [];
      const requestFn = async (_p: string, body: object): Promise<SharedDraftSnapshot> => {
        const req = body as { action: string; text?: string; revision?: number };
        if (req.action === 'draft') return { ...serverDraft };
        saves.push({ text: req.text ?? '', revision: req.revision ?? 0 });
        if (req.revision !== serverDraft.revision) {
          throw Object.assign(new Error('draft_conflict'), { status: 409, code: 'draft_conflict', payload: { ...serverDraft } });
        }
        serverDraft = { revision: serverDraft.revision + 1, text: req.text ?? '' };
        return { ...serverDraft };
      };

      let textA = 'initial';
      let textB = 'initial';
      const engA = createSharedDraftSync({
        path, storageKey, endpoint: scope.endpoint, tabId: `tab-a-${i}`,
        getText: () => textA, setText: (v) => { textA = v; },
        onConflict: () => {}, onStatus: () => {}, requestFn,
      });
      const engB = createSharedDraftSync({
        path, storageKey, endpoint: scope.endpoint, tabId: `tab-b-${i}`,
        getText: () => textB, setText: (v) => { textB = v; },
        onConflict: () => {}, onStatus: () => {}, requestFn,
      });
      engA.start();
      engB.start();
      await vi.advanceTimersByTimeAsync(0);

      // Tab A edits; Tab B reconciles within 650ms debounce window
      textA = `tab-a-edit-${i}`;
      engA.notifyLocalChange(false);
      await engB.reconcile();
      expect(saves).toHaveLength(0);
      expect(textA).toBe(`tab-a-edit-${i}`);

      // Tab A debounce fires -> pushes once, server advances to rev 2
      await vi.advanceTimersByTimeAsync(650);
      if (textA !== `tab-a-edit-${i}`) silentOverwrites += 1;
      expect(saves).toEqual([{ text: `tab-a-edit-${i}`, revision: 1 }]);
      expect(serverDraft).toEqual({ revision: 2, text: `tab-a-edit-${i}` });

      // Tab B reconciles after Tab A saved -> cleanly pulls rev 2
      await engB.reconcile();
      expect(textB).toBe(`tab-a-edit-${i}`);

      engA.stop();
      engB.stop();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
    expect(silentOverwrites).toBe(0);
  });

  it('routes concurrent cross-tab edits to onConflict instead of silently overwriting', async () => {
    vi.useFakeTimers();
    const { store } = installFakeBrowser();
    const path = '/sessions/pc/mt-conflict/queue';
    const scope = { endpoint: 'https://gw.example.com', account: 'user:alice', explicitAccount: true };
    const storageKey = buildDraftStorageKey(path, scope);
    store.set(storageKey, JSON.stringify({ revision: 1, dirty: false }));

    let serverDraft: SharedDraftSnapshot = { revision: 1, text: 'seed' };
    const requestFn = async (_p: string, body: object): Promise<SharedDraftSnapshot> => {
      const req = body as { action: string; text?: string; revision?: number };
      if (req.action === 'draft') return { ...serverDraft };
      if (req.revision !== serverDraft.revision) {
        throw Object.assign(new Error('draft_conflict'), { status: 409, code: 'draft_conflict', payload: { ...serverDraft } });
      }
      serverDraft = { revision: serverDraft.revision + 1, text: req.text ?? '' };
      return { ...serverDraft };
    };

    let textA = 'seed';
    let textB = 'seed';
    let conflictB: SharedDraftSnapshot | null = null;
    let statusB: SharedDraftStatus = 'idle';
    const engA = createSharedDraftSync({
      path, storageKey, endpoint: scope.endpoint, tabId: 'tab-a',
      getText: () => textA, setText: (v) => { textA = v; },
      onConflict: () => {}, onStatus: () => {}, requestFn,
    });
    const engB = createSharedDraftSync({
      path, storageKey, endpoint: scope.endpoint, tabId: 'tab-b',
      getText: () => textB, setText: (v) => { textB = v; },
      onConflict: (c) => { conflictB = c; }, onStatus: (s) => { statusB = s; }, requestFn,
    });
    engA.start();
    engB.start();
    await vi.advanceTimersByTimeAsync(0);

    // Both tabs edit locally before either syncs
    textA = 'edit from A';
    engA.notifyLocalChange(false);
    textB = 'edit from B';
    engB.notifyLocalChange(false);

    // Tab A reconciles first -> saves rev 2
    await engA.reconcile();
    expect(serverDraft).toEqual({ revision: 2, text: 'edit from A' });

    // Tab B reconciles -> hits 409 against baseRevision=1 -> conflict banner, no overwrite
    await engB.reconcile();
    expect(textB).toBe('edit from B');
    expect(serverDraft).toEqual({ revision: 2, text: 'edit from A' });
    expect(conflictB).toEqual({ revision: 2, text: 'edit from A' });
    expect(statusB).toBe('conflict');

    engA.stop();
    engB.stop();
  });

  it('loads legacy osmat.draft-sync:* records without ownerTabId and passes keepalive: true on save_draft clear', async () => {
    vi.useFakeTimers();
    const { store, win, doc } = installFakeBrowser();
    const path = '/sessions/pc/legacy-keepalive/queue';
    const scope = { endpoint: 'https://gw.example.com', account: 'user:alice', explicitAccount: true };
    const storageKey = buildDraftStorageKey(path, scope);
    store.set(storageKey, JSON.stringify({ revision: 2, dirty: true }));

    let serverDraft: SharedDraftSnapshot = { revision: 2, text: 'old-remote' };
    const calls: Array<{ body: object; keepalive?: boolean }> = [];
    const requestFn = async (_p: string, body: object, keepalive?: boolean): Promise<SharedDraftSnapshot> => {
      calls.push({ body, keepalive });
      const req = body as { action: string; text?: string; revision?: number };
      if (req.action === 'draft') return { ...serverDraft };
      serverDraft = { revision: serverDraft.revision + 1, text: req.text ?? '' };
      return { ...serverDraft };
    };

    let text = 'legacy unsaved text';
    const eng = createSharedDraftSync({
      path, storageKey, endpoint: scope.endpoint, tabId: 'tab-legacy',
      getText: () => text, setText: (v) => { text = v; },
      onConflict: () => {}, onStatus: () => {}, requestFn,
    });
    eng.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(serverDraft).toEqual({ revision: 3, text: 'legacy unsaved text' });
    expect(calls[0]).toEqual({
      body: { action: 'save_draft', text: 'legacy unsaved text', revision: 2 },
      keepalive: undefined,
    });

    // Clear draft and fire pagehide while document.hidden = true -> must flush immediately with keepalive: true
    text = '';
    eng.notifyLocalChange(false);
    doc.hidden = true;
    win.dispatch('pagehide');
    await Promise.resolve();
    await Promise.resolve();

    expect(calls[1]).toEqual({
      body: { action: 'save_draft', text: '', revision: 3 },
      keepalive: true,
    });
    expect(serverDraft).toEqual({ revision: 4, text: '' });
    eng.stop();
  });
});

describe('AgentHubComposerDock synchronous clear on submit and deterministic rollback', () => {
  it('clears localStorage synchronously and suppresses beforeunload/pagehide flush during in-flight submit (N=20)', async () => {
    let resurrected = 0;
    for (let i = 0; i < 20; i += 1) {
      const { win } = installFakeBrowser();
      const session = makeSession(`hub-unload-${i}`);
      const scopeKey = buildSessionDraftScopeKey(session);
      const prompt = `Send before unload ${i}`;
      writeSessionDraft(scopeKey, prompt);

      const h = createHarness();
      activeHarnesses.push(h);
      const props = makeDockProps(session, {
        canDeliverNow: false,
        canEnqueuePrompt: true,
        queue: {
          items: [],
          busy: false,
          attachments: [],
          enqueue: vi.fn(() => new Promise<boolean>(() => {})),
          remove: vi.fn(async () => true),
          steer: vi.fn(async () => true),
          setAttachments: vi.fn(),
          migrateAttachments: vi.fn(),
        } as unknown as AgentHubComposerDockProps['queue'],
      });
      const v = renderDock(h, props);
      expect(v.promptDraft).toBe(prompt);

      void v.submit({ prompt });
      // Synchronously cleared before network settles
      expect(readSessionDraft(scopeKey)).toBe('');
      // beforeunload and pagehide must not re-flush the submitted prompt
      win.dispatch('beforeunload');
      win.dispatch('pagehide');
      if (readSessionDraft(scopeKey) !== '') resurrected += 1;

      unmountHarness(activeHarnesses.pop()!);
      vi.unstubAllGlobals();
    }
    expect(resurrected).toBe(0);
  });

  it('restores draft on deterministic non-delivery, keeps confirm haptic after acceptance, and preserves new typing', async () => {
    installFakeBrowser();
    const session = makeSession('hub-rollback-1');
    const scopeKey = buildSessionDraftScopeKey(session);
    const original = 'Important prompt to keep';
    writeSessionDraft(scopeKey, original);

    // 1) Deterministic queue_full rejection restores localStorage draft and does not fire confirm haptic
    let resolveEnqueue!: (ok: boolean) => void;
    const queuePath = remoteQueuePath(session);
    const h = createHarness();
    activeHarnesses.push(h);
    const props = makeDockProps(session, {
      canDeliverNow: false,
      canEnqueuePrompt: true,
      queue: {
        items: [],
        busy: false,
        attachments: [],
        enqueue: vi.fn(() => new Promise<boolean>((resolve) => { resolveEnqueue = resolve; })),
        remove: vi.fn(async () => true),
        steer: vi.fn(async () => true),
        setAttachments: vi.fn(),
        migrateAttachments: vi.fn(),
      } as unknown as AgentHubComposerDockProps['queue'],
    });
    const v1 = renderDock(h, props);
    const p1 = v1.submit({ prompt: original });
    expect(readSessionDraft(scopeKey)).toBe('');

    recordRemoteEnqueueOutcome(queuePath, 'not_delivered');
    resolveEnqueue(false);
    await p1;

    expect(readSessionDraft(scopeKey)).toBe(original);
    expect(tactileCalls).not.toContain('confirm');

    // 2) Indeterminate failure does NOT resurrect localStorage draft
    const p2 = v1.submit({ prompt: original });
    expect(readSessionDraft(scopeKey)).toBe('');
    recordRemoteEnqueueOutcome(queuePath, 'indeterminate');
    resolveEnqueue(false);
    await p2;
    expect(readSessionDraft(scopeKey)).toBe('');

    // 3) User types new text while submit is in flight -> rejection does not clobber new text
    writeSessionDraft(scopeKey, original);
    const p3 = v1.submit({ prompt: original });
    v1.setDraft('User typed something newer');
    renderDock(h, props);
    recordRemoteEnqueueOutcome(queuePath, 'not_delivered');
    resolveEnqueue(false);
    await p3;
    expect(readSessionDraft(scopeKey)).toBe('User typed something newer');

    // 4) Accepted submit fires confirm haptic strictly after resolution
    const p4 = v1.submit({ prompt: 'User typed something newer' });
    expect(tactileCalls).not.toContain('confirm');
    recordRemoteEnqueueOutcome(queuePath, 'accepted');
    resolveEnqueue(true);
    await p4;
    expect(tactileCalls).toContain('confirm');
    expect(readSessionDraft(scopeKey)).toBe('');
  });
});

describe('Persisted in-flight clientCmdId journal and reload reconciliation', () => {
  it('does not replay a hydrated command after changing endpoint during reconciliation', async () => {
    installFakeBrowser();
    const path = '/sessions/runner-1/hub-a/queue';
    const key = JSON.stringify(['https://gw.example.com', path]);
    const draft = { prompt: 'queued command' };
    await enqueueRemoteQueueDraft(draft, key, new Map(), async (_, mark) => {
      mark?.();
      return false;
    }, () => 'original-id');
    const retry = new Map<string, QueueRetryEntry>();
    hydrateRemoteQueueRetryMap(retry);
    let valid = true;
    const requests: string[] = [];
    const result = await enqueueRemoteQueueDraft(draft, key, retry, (body, onBeforeDispatch) =>
      executeRemoteQueueRequest(path, { key, revision: undefined, loading: false, writing: false }, body, {
        isCurrentScope: () => valid,
        isScopeValid: () => valid,
        onSnapshot: vi.fn(),
        toast: vi.fn(),
        onBeforeDispatch,
        requestJson: async (_path, payload) => {
          requests.push((payload as RemoteQueueActionBody).action);
          valid = false;
          return { revision: 'r1', items: [] } as never;
        },
      }),
    );
    expect(requests).toEqual(['list']);
    expect(result).toEqual({ ok: false, id: 'original-id' });
    expect(retry.get(key)?.id).toBe('original-id');
  });

  it('persists queue clientCmdId before keepalive write, hydrates on reload, and reconciles against queue & detail (N=20)', async () => {
    let freshQueueCmdId = 0;
    for (let i = 0; i < 20; i += 1) {
      const { store } = installFakeBrowser();
      const endpoint = 'https://gw.example.com';
      const path = `/sessions/runner-1/hub-q-${i}/queue`;
      const key = JSON.stringify([endpoint, path]);
      const prompt = `queued-item-${i}`;

      // Tab 1 initiates keepalive enqueue and unloads before response resolves
      const retry1 = new Map<string, QueueRetryEntry>();
      const scope1: RemoteQueueScope = { key, revision: 'r1', loading: false, writing: false };
      let firstSentId = '';
      const submit1 = (body: RemoteQueueActionBody, onBeforeDispatch?: () => void) =>
        executeRemoteQueueRequest(path, scope1, body, {
          isCurrentScope: () => true,
          onSnapshot: () => {},
          onBeforeDispatch,
          toast: () => {},
          requestJson: async (_p, reqBody) => {
            const b = reqBody as { id?: string };
            firstSentId = b.id ?? '';
            // Verify journal is already persisted BEFORE keepalive POST resolves
            expect(store.get(REMOTE_INFLIGHT_CMD_JOURNAL_KEY)).toContain(firstSentId);
            return new Promise(() => {});
          },
        });
      void enqueueRemoteQueueDraft({ prompt }, key, retry1, submit1, () => `cmd-q-${i}`);
      await Promise.resolve();
      expect(firstSentId).toBe(`cmd-q-${i}`);
      expect(store.get(REMOTE_INFLIGHT_CMD_JOURNAL_KEY)).not.toContain(prompt);

      // Tab reloads -> hydrate fresh retryMap from localStorage
      const retry2 = new Map<string, QueueRetryEntry>();
      hydrateRemoteQueueRetryMap(retry2, endpoint);
      expect(retry2.get(key)?.id).toBe(`cmd-q-${i}`);

      // Alternate between queue-list hit (even) and session-detail receipt hit (odd)
      const scope2: RemoteQueueScope = { key, revision: undefined, loading: false, writing: false };
      let duplicateEnqueueWrites = 0;
      const submit2 = (body: RemoteQueueActionBody, onBeforeDispatch?: () => void) =>
        executeRemoteQueueRequest(path, scope2, body, {
          isCurrentScope: () => true,
          onSnapshot: () => {},
          onBeforeDispatch,
          toast: () => {},
          requestJson: async (reqPath, reqBody) => {
            const b = reqBody as { action?: string; id?: string } | undefined;
            if (b?.action === 'enqueue') {
              duplicateEnqueueWrites += 1;
              if (b.id !== firstSentId) freshQueueCmdId += 1;
              return { revision: 'r2', items: [] } as never;
            }
            if (b?.action === 'list') {
              return {
                revision: 'r2',
                items: i % 2 === 0
                  ? [{ id: firstSentId, state: 'waiting', command: { text: prompt } }]
                  : [],
              } as never;
            }
            if (reqPath.includes('/sessions/runner-1/')) {
              return {
                commands: [{
                  command: {
                    client_cmd_id: firstSentId,
                    hub_session_id: `hub-q-${i}`,
                    command: { action: 'send_prompt', text: prompt },
                  },
                  receipt: { status: 'accepted' },
                }],
              } as never;
            }
            throw new Error('unexpected_request');
          },
        });

      const res = await enqueueRemoteQueueDraft({ prompt }, key, retry2, submit2, () => `fresh-wrong-${i}`);
      expect(res).toEqual({ ok: true, id: `cmd-q-${i}` });
      expect(duplicateEnqueueWrites).toBe(0);
      expect(retry2.has(key)).toBe(false);
      expect(store.get(REMOTE_INFLIGHT_CMD_JOURNAL_KEY)).toBeUndefined();
      vi.unstubAllGlobals();
    }
    expect(freshQueueCmdId).toBe(0);
  });

  it('reuses persisted direct prompt clientCmdId across reload (N=20) and clears on settlement or tenant reset', () => {
    let freshDirectCmdId = 0;
    for (let i = 0; i < 20; i += 1) {
      const { store } = installFakeBrowser();
      const command = { action: 'send_prompt', text: `private-prompt-${i}`, acquire_control: true, attachments: [{ data: 'private-image' }] };
      const id1 = acquireDirectPromptCmdId('runner-1', `hub-d-${i}`, command, () => `direct-cmd-${i}`);
      expect(store.get(REMOTE_INFLIGHT_CMD_JOURNAL_KEY)).not.toContain('private-');
      // Simulate reload: acquire again for same unsettled command -> must reuse id1
      const id2 = acquireDirectPromptCmdId('runner-1', `hub-d-${i}`, command, () => `fresh-direct-${i}`);
      if (id2 !== id1) freshDirectCmdId += 1;
      expect(id2).toBe(`direct-cmd-${i}`);

      // Once settled, a subsequent identical prompt gets a new clientCmdId
      clearDirectPromptCmdId('runner-1', `hub-d-${i}`, id1);
      const id3 = acquireDirectPromptCmdId('runner-1', `hub-d-${i}`, command, () => `next-direct-${i}`);
      expect(id3).toBe(`next-direct-${i}`);

      // Tenant cache reset clears journal
      clearPlatformTenantCaches();
      const id4 = acquireDirectPromptCmdId('runner-1', `hub-d-${i}`, command, () => `post-reset-${i}`);
      expect(id4).toBe(`post-reset-${i}`);
      vi.unstubAllGlobals();
    }
    expect(freshDirectCmdId).toBe(0);
  });
});
