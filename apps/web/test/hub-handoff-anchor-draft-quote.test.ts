/**
 * Behavioral regression tests for hub identity handoff continuity:
 * 1. Scroll anchor rebasing (`::fromHubSessionId::` -> `::toHubSessionId::`) via `migrateScrollPosition`.
 * 2. Debounced draft flush + late-timer / unmount writeback guard during `resumeCandidate`.
 * 3. Composer quote migration (`migrateRemoteSessionQuotes`), target preservation, LRU cap, and tenant reset.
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
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));
const dispatchBox = vi.hoisted(() => ({ handler: null as null | (() => Promise<unknown>) }));

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function createHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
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
  h.effects = [];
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
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useCallback(fn, deps);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) h.memos[idx] = { value: fn, deps };
      return h.memos[idx]!.value as T;
    },
    useMemo<T>(factory: () => T, deps: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useMemo(factory, deps);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) h.memos[idx] = { value: factory(), deps };
      return h.memos[idx]!.value as T;
    },
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
  };
});

vi.mock('../src/lib/agenthubRemoteClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/agenthubRemoteClient')>();
  return {
    ...actual,
    dispatchRemoteCommand: vi.fn((..._args: unknown[]) => dispatchBox.handler!()),
  };
});
vi.mock('../src/state/productCommandsApi', () => ({ useSlashCommands: () => [] }));
vi.mock('../src/state/useSharedDraft', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/state/useSharedDraft')>();
  return {
    ...actual,
    useSharedDraft: () => ({ conflict: null, status: 'idle', clear: vi.fn(), keepLocal: vi.fn(), useRemote: vi.fn() }),
  };
});

import {
  AgentHubComposerDock,
  migrateRemoteSessionQuotes,
  readRemoteSessionQuotes,
  writeRemoteSessionQuotes,
  type AgentHubComposerDockProps,
  type ComposerDraftHandoff,
} from '../src/components/AgentHubComposerDock';
import { AgentHubComposer } from '../src/components/AgentHubComposer';
import { clearPlatformTenantCaches } from '../src/lib/platformCacheReset';
import { migrateRemoteHubIdentityState } from '../src/lib/remoteCandidateConnect';
import { buildSessionDraftScopeKey, type DraftScopeIdentity } from '../src/state/useSharedDraft';
import { useAgentHubActions } from '../src/state/useAgentHubActions';
import {
  migrateScrollPosition,
  readMessageAnchor,
  readScrollPosition,
  readSessionDraft,
  resetScrollMapCacheForTest,
  resetSessionDraftCacheForTest,
  saveScrollPosition,
  writeSessionDraft,
} from '../src/utils/experienceContinuity';
import type { RemoteDiscoveryCandidate, RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    removeItem: (k: string) => { map.delete(k); },
    setItem: (k: string, v: string) => { map.set(k, String(v)); },
  };
}

function findComposerElement(node: ReactNode): ReactElement<Record<string, unknown>> | null {
  if (!isValidElement(node)) return null;
  if (node.type === AgentHubComposer) return node as ReactElement<Record<string, unknown>>;
  const children = (node.props as { children?: ReactNode }).children;
  if (Array.isArray(children)) {
    for (const c of children) {
      const found = findComposerElement(c);
      if (found) return found;
    }
  } else if (children) {
    return findComposerElement(children);
  }
  return null;
}

const DockFn = (AgentHubComposerDock as unknown as { type: (p: AgentHubComposerDockProps) => ReactNode }).type;
const SCOPE: DraftScopeIdentity = { endpoint: 'https://gw.example.com', account: 'alice', explicitAccount: true };

function makeDockProps(
  session: RemoteSessionInfo,
  sessionScopeKey: string,
  draftHandoffRef?: { current: ComposerDraftHandoff | null },
): AgentHubComposerDockProps {
  return {
    queue: {
      items: [],
      attachments: [],
      busy: false,
      setAttachments: vi.fn(),
      enqueue: vi.fn(async () => true),
      remove: vi.fn(async () => true),
      steer: vi.fn(async () => true),
    } as unknown as AgentHubComposerDockProps['queue'],
    startingTurn: false,
    controlPhase: 'idle',
    sendSessionCommand: vi.fn(async () => true),
    session,
    sessionScopeKey,
    draftScope: SCOPE,
    draftHandoffRef,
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
  };
}

describe('hub identity handoff continuity (anchors, debounced drafts, quotes)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    const localStorage = createMemoryStorage();
    const sessionStorage = createMemoryStorage();
    vi.stubGlobal('window', {
      localStorage,
      sessionStorage,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    });
    vi.stubGlobal('document', {
      hidden: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    clearPlatformTenantCaches();
    resetSessionDraftCacheForTest();
    resetScrollMapCacheForTest();
  });

  afterEach(() => {
    clearPlatformTenantCaches();
    resetSessionDraftCacheForTest();
    resetScrollMapCacheForTest();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('rebases ::fromHubSessionId:: scroll anchors while preserving non-matching, numeric, and existing target anchors', () => {
    // 1. Direct transformAnchor callback does not mutate original anchor and stays optional
    const originalAnchor = { id: 'pc-1::hub-a::item-1', offset: 18 };
    saveScrollPosition('ah:pc-1::hub-a', 420, 4, originalAnchor);
    expect(
      migrateScrollPosition('ah:pc-1::hub-a', 'ah:pc-1::hub-b', (a) => ({ ...a, id: String(a.id).replace('::hub-a::', '::hub-b::') })),
    ).toBe(true);
    expect(readMessageAnchor('ah:pc-1::hub-b')).toEqual({ id: 'pc-1::hub-b::item-1', offset: 18 });
    expect(originalAnchor.id).toBe('pc-1::hub-a::item-1');

    // 2. migrateRemoteHubIdentityState rebases scoped anchor IDs (even with $ characters)
    saveScrollPosition('ah:pc-1::hub-preview', 610, 12, { id: 'pc-1::hub-preview::msg-9', offset: 33 });
    expect(
      migrateRemoteHubIdentityState({
        runnerId: 'pc-1',
        fromHubSessionId: 'hub-preview',
        toHubSessionId: 'hub-$owner',
        draftScope: SCOPE,
      }),
    ).toBe(true);
    expect(readScrollPosition('ah:pc-1::hub-$owner')).toBe(610);
    expect(readMessageAnchor('ah:pc-1::hub-$owner')).toEqual({ id: 'pc-1::hub-$owner::msg-9', offset: 33 });
    expect(readScrollPosition('ah:pc-1::hub-preview')).toBeNull();

    // 3. Numeric anchors and existing target scroll records are preserved
    saveScrollPosition('ah:pc-1::hub-num-from', 200, 2, { id: 77, offset: 9 });
    expect(migrateRemoteHubIdentityState({ runnerId: 'pc-1', fromHubSessionId: 'hub-num-from', toHubSessionId: 'hub-num-to' })).toBe(true);
    expect(readMessageAnchor('ah:pc-1::hub-num-to')).toEqual({ id: 77, offset: 9 });

    saveScrollPosition('ah:pc-1::hub-src', 300, 3, { id: 'pc-1::hub-src::msg-1', offset: 5 });
    saveScrollPosition('ah:pc-1::hub-dst', 900, 20, { id: 'pc-1::hub-dst::msg-8', offset: 11 });
    migrateRemoteHubIdentityState({ runnerId: 'pc-1', fromHubSessionId: 'hub-src', toHubSessionId: 'hub-dst' });
    expect(readMessageAnchor('ah:pc-1::hub-dst')).toEqual({ id: 'pc-1::hub-dst::msg-8', offset: 11 });
  });

  it('flushes debounced draft on resumeCandidate and prevents pending timer or unmount from writing back to old key', async () => {
    const runner: RemoteRunnerInfo = { id: 'pc-1', name: 'PC', online: true, hostGeneration: 'gen-1' };
    const cand: RemoteDiscoveryCandidate = {
      provider: 'codex',
      providerSessionId: 'prov-1',
      title: 'Candidate',
      workspacePath: '/work',
      hubSessionId: 'hub-optimistic',
    };
    const sessionsRef = { current: [] as RemoteSessionInfo[] };
    let activeTarget: { runnerId: string; hubSessionId: string } | null = null;
    let resolveCmd!: (v: unknown) => void;
    dispatchBox.handler = () => new Promise((r) => { resolveCmd = r; });

    const actionsHarness = createHarness();
    const actions = renderWithHarness(actionsHarness, () => useAgentHubActions({
      activeSession: null,
      activeRunner: runner,
      sessionsRef,
      setSessions: (u) => { sessionsRef.current = typeof u === 'function' ? u(sessionsRef.current) : u; },
      setActiveTarget: (u) => { activeTarget = typeof u === 'function' ? u(activeTarget) : u; },
      activeTargetRef: { current: null },
      currentTargetRef: { current: null },
      navigationEpochRef: { current: 1 },
      activeConnectionEpochRef: { current: 1 },
      optimisticPrompts: [],
      setOptimisticPrompts: vi.fn(),
      setControlPhase: vi.fn(),
      refreshSnapshot: vi.fn(async () => {}),
      refreshActiveHistory: vi.fn(async () => {}),
      idempotencyRef: { current: { tryAcquire: () => true, release: vi.fn(), isBusy: () => false, clear: vi.fn() } },
      timersRef: { current: { schedule: vi.fn(), clear: vi.fn() } as never },
      onToastRef: { current: vi.fn() },
      migrateAttachments: vi.fn(),
      draftScope: SCOPE,
    }));
    flushEffects(actionsHarness);

    const resumePromise = actions.resumeCandidate(runner, cand);
    const optimisticSession = sessionsRef.current[0]!;
    const fromDraftKey = buildSessionDraftScopeKey(optimisticSession, SCOPE);
    const toDraftKey = buildSessionDraftScopeKey({ runnerId: 'pc-1', hubSessionId: 'hub-authoritative' }, SCOPE);

    // Mount composer dock on optimistic session and type within the 180ms debounce window
    const dockHarness = createHarness();
    const handoffRef = { current: null as ComposerDraftHandoff | null };
    const dockProps = makeDockProps(optimisticSession, fromDraftKey, handoffRef);
    const el1 = renderWithHarness(dockHarness, () => DockFn(dockProps));
    flushEffects(dockHarness);
    (findComposerElement(el1)!.props.onPromptDraftChange as (v: string) => void)('unsent candidate draft');
    renderWithHarness(dockHarness, () => DockFn(dockProps));
    flushEffects(dockHarness);

    // Add a quote on the optimistic session as well
    handoffRef.current?.addQuote('Snippet', 'Quoted line from candidate');
    expect(readSessionDraft(fromDraftKey)).toBe(''); // still debounced, not yet in storage

    // Resolve connect to authoritative hubSessionId before debounce fires
    resolveCmd({
      ok: true,
      status: 200,
      data: {
        hub_session_id: 'hub-authoritative',
        receipt: {
          result: {
            binding: {
              hub_session_id: 'hub-authoritative',
              workspace_path: '/work',
              execution_state: 'idle',
              control_connected: true,
            },
          },
        },
      },
    });
    expect(await resumePromise).toBe('hub-authoritative');
    expect(activeTarget).toEqual({ runnerId: 'pc-1', hubSessionId: 'hub-authoritative' });

    // Advance past 180ms debounce AND unmount old dock: neither may write stale text back to fromDraftKey
    vi.advanceTimersByTime(500);
    unmountHarness(dockHarness);
    expect(readSessionDraft(toDraftKey)).toBe('unsent candidate draft');
    expect(readSessionDraft(fromDraftKey)).toBe('');

    // New dock mounted on authoritative session receives migrated quotes
    const nextSession: RemoteSessionInfo = { ...optimisticSession, hubSessionId: 'hub-authoritative', controlConnected: true };
    const nextDockHarness = createHarness();
    const el2 = renderWithHarness(nextDockHarness, () => DockFn(makeDockProps(nextSession, toDraftKey)));
    flushEffects(nextDockHarness);
    expect(findComposerElement(el2)!.props.hasQuotes).toBe(true);
    expect(readRemoteSessionQuotes(toDraftKey).map((q) => q.text)).toEqual(['Quoted line from candidate']);
    expect(readRemoteSessionQuotes(fromDraftKey)).toEqual([]);
    unmountHarness(nextDockHarness);
  });

  it('preserves existing target quotes, enforces MAX_REMOTE_QUOTE_SCOPES, and clears quotes on tenant reset', () => {
    const fromKey = buildSessionDraftScopeKey({ runnerId: 'pc-1', hubSessionId: 'hub-q-src' }, SCOPE);
    const toKey = buildSessionDraftScopeKey({ runnerId: 'pc-1', hubSessionId: 'hub-q-dst' }, SCOPE);
    writeRemoteSessionQuotes(fromKey, [{ id: 'q1', label: 'Src', text: 'source quote' }]);
    writeRemoteSessionQuotes(toKey, [{ id: 'q2', label: 'Dst', text: 'existing target quote' }]);

    // Non-empty target quotes are preserved without destructive overwrite
    expect(migrateRemoteSessionQuotes(fromKey, toKey)).toBe(false);
    expect(readRemoteSessionQuotes(toKey).map((q) => q.text)).toEqual(['existing target quote']);
    expect(readRemoteSessionQuotes(fromKey).map((q) => q.text)).toEqual(['source quote']);

    // Custom migrateQuotes hook in migrateRemoteHubIdentityState receives resolved draft keys when target is empty
    const customMigrateQuotes = vi.fn();
    const emptyFromKey = buildSessionDraftScopeKey({ runnerId: 'pc-1', hubSessionId: 'hub-q-custom-src' }, SCOPE);
    const emptyToKey = buildSessionDraftScopeKey({ runnerId: 'pc-1', hubSessionId: 'hub-q-custom-dst' }, SCOPE);
    migrateRemoteHubIdentityState({
      runnerId: 'pc-1',
      fromHubSessionId: 'hub-q-custom-src',
      toHubSessionId: 'hub-q-custom-dst',
      draftScope: SCOPE,
      migrateQuotes: customMigrateQuotes,
    });
    expect(customMigrateQuotes).toHaveBeenCalledWith(emptyFromKey, emptyToKey);

    // Enforce MAX_REMOTE_QUOTE_SCOPES (24) on migration
    clearPlatformTenantCaches();
    for (let i = 0; i < 24; i++) {
      writeRemoteSessionQuotes(`scope-${i}`, [{ id: `id-${i}`, label: 'L', text: `quote-${i}` }]);
    }
    expect(migrateRemoteSessionQuotes('scope-23', 'scope-migrated')).toBe(true);
    expect(readRemoteSessionQuotes('scope-migrated')[0]?.text).toBe('quote-23');
    expect(readRemoteSessionQuotes('scope-23')).toEqual([]);

    // Tenant cache reset clears all remoteQuotesByScope entries
    clearPlatformTenantCaches();
    expect(readRemoteSessionQuotes('scope-migrated')).toEqual([]);
    expect(readRemoteSessionQuotes('scope-0')).toEqual([]);
  });

  it('keeps draft text and quotes paired across handoff for target-draft-only, target-quotes-only, and empty-target cases', () => {
    // 1. Target has only draft text B (no quotes): source draft A + quote A must stay paired on source
    const fromDraftOnly = buildSessionDraftScopeKey({ runnerId: 'pc-1', hubSessionId: 'hub-pair-src-1' }, SCOPE);
    const toDraftOnly = buildSessionDraftScopeKey({ runnerId: 'pc-1', hubSessionId: 'hub-pair-dst-1' }, SCOPE);
    writeSessionDraft(fromDraftOnly, 'draft A');
    writeRemoteSessionQuotes(fromDraftOnly, [{ id: 'qa-1', label: 'A', text: 'quote A' }]);
    writeSessionDraft(toDraftOnly, 'draft B');
    const skippedMigrateQuotes1 = vi.fn();
    expect(
      migrateRemoteHubIdentityState({
        runnerId: 'pc-1',
        fromHubSessionId: 'hub-pair-src-1',
        toHubSessionId: 'hub-pair-dst-1',
        draftScope: SCOPE,
        migrateQuotes: skippedMigrateQuotes1,
      }),
    ).toBe(true);
    expect(skippedMigrateQuotes1).not.toHaveBeenCalled();
    expect(readSessionDraft(fromDraftOnly)).toBe('draft A');
    expect(readRemoteSessionQuotes(fromDraftOnly).map((q) => q.text)).toEqual(['quote A']);
    expect(readSessionDraft(toDraftOnly)).toBe('draft B');
    expect(readRemoteSessionQuotes(toDraftOnly)).toEqual([]);

    // Also verify with default migrateRemoteSessionQuotes
    expect(
      migrateRemoteHubIdentityState({
        runnerId: 'pc-1',
        fromHubSessionId: 'hub-pair-src-1',
        toHubSessionId: 'hub-pair-dst-1',
        draftScope: SCOPE,
      }),
    ).toBe(true);
    expect(readSessionDraft(fromDraftOnly)).toBe('draft A');
    expect(readRemoteSessionQuotes(fromDraftOnly).map((q) => q.text)).toEqual(['quote A']);
    expect(readSessionDraft(toDraftOnly)).toBe('draft B');
    expect(readRemoteSessionQuotes(toDraftOnly)).toEqual([]);

    // 2. Target has only quote B (no draft text): source draft A + quote A must stay paired on source
    const fromQuoteOnly = buildSessionDraftScopeKey({ runnerId: 'pc-1', hubSessionId: 'hub-pair-src-2' }, SCOPE);
    const toQuoteOnly = buildSessionDraftScopeKey({ runnerId: 'pc-1', hubSessionId: 'hub-pair-dst-2' }, SCOPE);
    writeSessionDraft(fromQuoteOnly, 'draft A');
    writeRemoteSessionQuotes(fromQuoteOnly, [{ id: 'qa-2', label: 'A', text: 'quote A' }]);
    writeRemoteSessionQuotes(toQuoteOnly, [{ id: 'qb-2', label: 'B', text: 'quote B' }]);
    expect(
      migrateRemoteHubIdentityState({
        runnerId: 'pc-1',
        fromHubSessionId: 'hub-pair-src-2',
        toHubSessionId: 'hub-pair-dst-2',
        draftScope: SCOPE,
      }),
    ).toBe(true);
    expect(readSessionDraft(fromQuoteOnly)).toBe('draft A');
    expect(readRemoteSessionQuotes(fromQuoteOnly).map((q) => q.text)).toEqual(['quote A']);
    expect(readSessionDraft(toQuoteOnly)).toBe('');
    expect(readRemoteSessionQuotes(toQuoteOnly).map((q) => q.text)).toEqual(['quote B']);

    // 3. Target is completely empty (no draft, no quotes): source draft A + quote A migrate together as a pair
    const fromEmpty = buildSessionDraftScopeKey({ runnerId: 'pc-1', hubSessionId: 'hub-pair-src-3' }, SCOPE);
    const toEmpty = buildSessionDraftScopeKey({ runnerId: 'pc-1', hubSessionId: 'hub-pair-dst-3' }, SCOPE);
    writeSessionDraft(fromEmpty, 'draft A');
    writeRemoteSessionQuotes(fromEmpty, [{ id: 'qa-3', label: 'A', text: 'quote A' }]);
    expect(
      migrateRemoteHubIdentityState({
        runnerId: 'pc-1',
        fromHubSessionId: 'hub-pair-src-3',
        toHubSessionId: 'hub-pair-dst-3',
        draftScope: SCOPE,
      }),
    ).toBe(true);
    expect(readSessionDraft(fromEmpty)).toBe('');
    expect(readRemoteSessionQuotes(fromEmpty)).toEqual([]);
    expect(readSessionDraft(toEmpty)).toBe('draft A');
    expect(readRemoteSessionQuotes(toEmpty).map((q) => q.text)).toEqual(['quote A']);
  });
});
