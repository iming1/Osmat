/**
 * Regression suite for memoized remote & native timeline streaming overhead (`remote-stage-streaming-overhead.test.ts`).
 * Verifies:
 * 1. Incremental tail-turn cache performs 0 `groupVisibleIntoTurns` calls across 100 pure tail-text deltas
 *    in a 30-turn Codex/Claude session, reuses prefix turn wrappers by reference, and falls back on shrink/prefix/new-user changes.
 * 2. `AgentHubMainStage` triggers 0 `buildRunnerDeviceLabelMap` calls, 0 `formatEntryTime` calls (when `showTimestamps` is false),
 *    and keeps `AgentHubComposerDock`, `AgentHubSwarmPanel`, and historical `AgentHubTurnItem` props shallow-equal across 100 deltas.
 * 3. `OsmatRemoteTimeline` isolates `OsmatHistoricalTurns` from `streamingRun` deltas, preserves `RemoteMessageImages`
 *    prop identity via `toCachedWireImages` across deltas and unrelated appends, and triggers 0 `formatEntryTime` calls when hidden.
 * 4. Opening `MessageMoreMenu` lazily formats raw `timestamp` and renders it in `.msg-more-meta`.
 * Author: Tanner
 */
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  states: unknown[];
  setters: Array<(next: unknown) => void>;
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  stateIdx: number;
  refIdx: number;
  memoIdx: number;
  effects: Array<{ fn: () => void | (() => void); deps?: unknown[]; cleanup?: () => void }>;
  effectIdx: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

function sameDeps(a?: unknown[], b?: unknown[]): boolean {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
        h.setters[idx] = (next: unknown) => {
          h.states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(h.states[idx]) : next;
        };
      }
      return [h.states[idx], h.setters[idx]];
    },
    useRef(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useMemo(fn: () => unknown, deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useMemo(fn, deps);
      const idx = h.memoIdx++;
      const prev = h.memos[idx];
      if (prev && sameDeps(prev.deps, deps)) return prev.value;
      const value = fn();
      h.memos[idx] = { value, deps };
      return value;
    },
    useCallback(fn: unknown, deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useCallback(fn as never, deps as never);
      const idx = h.memoIdx++;
      const prev = h.memos[idx];
      if (prev && sameDeps(prev.deps, deps)) return prev.value;
      h.memos[idx] = { value: fn, deps };
      return fn;
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(fn, deps);
      const idx = h.effectIdx++;
      const prev = h.effects[idx];
      if (!prev || !sameDeps(prev.deps, deps)) {
        if (prev?.cleanup) prev.cleanup();
        h.effects[idx] = { fn, deps };
      }
    },
    useLayoutEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useLayoutEffect(fn, deps);
      const idx = h.effectIdx++;
      const prev = h.effects[idx];
      if (!prev || !sameDeps(prev.deps, deps)) {
        if (prev?.cleanup) prev.cleanup();
        h.effects[idx] = { fn, deps };
      }
    },
    useContext(ctx: { _currentValue?: unknown }) {
      return harnessBox.current ? ctx._currentValue : actual.useContext(ctx as never);
    },
    useSyncExternalStore(sub: () => () => void, getSnap: () => unknown, getServer?: () => unknown) {
      return harnessBox.current
        ? (typeof document !== 'undefined' ? getSnap() : (getServer ?? getSnap)())
        : actual.useSyncExternalStore(sub, getSnap, getServer);
    },
  };
});

vi.mock('react-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-dom')>();
  return {
    ...actual,
    createPortal: (node: ReactNode) => node,
  };
});

import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';
import { AgentHubComposerDock } from '../src/components/AgentHubComposerDock';
import { AgentHubMainStage } from '../src/components/AgentHubMainStage';
import { AgentHubSwarmPanel } from '../src/components/AgentHubSwarmPanel';
import { AgentHubTurnItem, AgentHubTurnList } from '../src/components/AgentHubTurnList';
import { OsmatHistoricalTurnItem, OsmatHistoricalTurns } from '../src/components/OsmatHistoricalTurns';
import { OsmatRemoteTimeline } from '../src/components/OsmatRemoteTimeline';
import { RemoteMessageImages } from '../src/components/RemoteMessageImages';
import { MessageMoreMenu } from '../src/components/TimelineMessageActions';
import * as timelineToolGroupCard from '../src/components/TimelineToolGroupCard';
import * as runnerLabelsMod from '../src/lib/agenthubRunnerLabels';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { buildIncrementalAgentHubTurns, createAgentHubTurnCache } from '../src/lib/agenthubTurnCache';
import { toCachedWireImages } from '../src/lib/remoteImageWireCache';
import type { MergedRemoteTranscriptItem } from '../src/state/agentHubFsm';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { ActiveStreamingRun, OsmatProductStore } from '../src/types/product';
import * as chatViewportStage from '../src/utils/chatViewportStage';

function createHarness(): HookHarness {
  return { states: [], setters: [], refs: [], memos: [], stateIdx: 0, refIdx: 0, memoIdx: 0, effects: [], effectIdx: 0 };
}

function renderWithHarness<P>(component: unknown, props: P, h: HookHarness): ReactNode {
  const fn = (component as { type?: (p: P) => ReactNode }).type ?? (component as (p: P) => ReactNode);
  h.stateIdx = 0;
  h.refIdx = 0;
  h.memoIdx = 0;
  h.effectIdx = 0;
  const prev = harnessBox.current;
  harnessBox.current = h;
  try {
    return fn(props);
  } finally {
    harnessBox.current = prev;
  }
}

function collectElements(node: ReactNode, targetType: unknown, out: ReactElement<Record<string, unknown>>[] = []): ReactElement<Record<string, unknown>>[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, targetType, out);
    return out;
  }
  if (isValidElement<Record<string, unknown>>(node)) {
    if (node.type === targetType) out.push(node);
    if (node.type === OsmatHistoricalTurnItem) {
      collectElements(renderWithHarness(OsmatHistoricalTurnItem, node.props, createHarness()), targetType, out);
    }
    collectElements(node.props?.children as ReactNode, targetType, out);
  }
  return out;
}

function shallowEqual(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!Object.is(a[key], b[key])) return false;
  }
  return true;
}

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (isValidElement<Record<string, unknown>>(node)) return extractText(node.props?.children as ReactNode);
  return '';
}

function makeRemoteItems(turnCount: number, tailText: string): MergedRemoteTranscriptItem[] {
  const items: MergedRemoteTranscriptItem[] = [];
  for (let i = 0; i < turnCount; i += 1) {
    const turnId = `turn-${i + 1}`;
    const baseMs = Date.parse('2026-12-26T08:00:00.000Z') + i * 60_000;
    items.push({
      id: `u-${i + 1}`,
      kind: 'user',
      text: `Prompt ${i + 1}`,
      turnId,
      timestamp: baseMs,
    });
    items.push({
      id: `a-${i + 1}`,
      kind: 'assistant',
      text: i === turnCount - 1 ? tailText : `Answer for turn ${i + 1}`,
      turnId,
      phase: 'final_answer',
      timestamp: baseMs + 5_000,
    });
  }
  return items;
}

function makeRemoteFixtures(items: MergedRemoteTranscriptItem[]) {
  const runner: RemoteRunnerInfo = {
    id: 'runner-1',
    deviceName: 'Workstation-A',
    online: true,
    localDirect: false,
    hostGeneration: 'gen-1',
    workspaces: ['/repo'],
    candidates: [],
  };
  const session: RemoteSessionInfo = {
    hubSessionId: 'hub-1',
    runnerId: 'runner-1',
    title: 'Long Streaming Session',
    agent: 'codex',
    workspacePath: '/repo',
    executionState: 'running',
    controlConnected: true,
    hostGeneration: 'gen-1',
    online: true,
    currentTurnId: 'turn-30',
  };
  const queue: AgentHubGlobalStore['queue'] = {
    items: [],
    busy: false,
    attachments: [],
    setAttachments: vi.fn(),
    migrateAttachments: vi.fn(),
    enqueue: vi.fn(async () => true),
    remove: vi.fn(async () => true),
    steer: vi.fn(async () => true),
  };
  const runners = [runner];
  const sessions = [session];
  const activePendingApprovals: AgentHubGlobalStore['activePendingApprovals'] = [];
  const activePendingQuestions: AgentHubGlobalStore['activePendingQuestions'] = [];
  const activePlanSteps: AgentHubGlobalStore['activePlanSteps'] = [];
  const activeNativeCommands: AgentHubGlobalStore['activeNativeCommands'] = [];
  const resolvingIds = new Set<string>();
  const selectRemoteSession = vi.fn();
  const resumeCandidate = vi.fn(async () => null);
  const sendSessionCommand = vi.fn(async () => true);
  const sendOptimisticPrompt = vi.fn(async () => true);
  const retryOptimisticPrompt = vi.fn(async () => true);
  const dismissOptimisticPrompt = vi.fn();
  const refreshSnapshot = vi.fn(async () => {});
  const refreshActiveHistory = vi.fn(async () => {});
  const changeSessionControl = vi.fn(async () => ({ ok: true as const }));
  const answerQuestion = vi.fn(async () => ({ ok: true as const }));
  const pushToast = vi.fn();
  const pendingCountForSession = vi.fn(() => 0);

  const makeHub = (activeItems: MergedRemoteTranscriptItem[]): AgentHubGlobalStore =>
    ({
      queue,
      endpointKey: 'ep-1',
      draftScope: undefined,
      configured: true,
      loading: false,
      hydratingRunnerIds: new Set<string>(),
      error: null,
      streamState: 'connected',
      browserOnline: true,
      gatewayPhase: 'connected',
      controlPhase: 'controlled',
      lastSyncedAt: 1,
      fromCache: false,
      verifiedLocalRunnerId: null,
      snapshotPartial: false,
      runners,
      onlineRunners: runners,
      sessions,
      activeTarget: { runnerId: session.runnerId, hubSessionId: session.hubSessionId },
      activeSession: session,
      activeRunner: runner,
      activeItems,
      activeContext: null,
      activePromptSuggestion: undefined,
      activePlanSteps,
      activeRetry: null,
      activePendingApprovals,
      activeNativeCommands,
      activePendingQuestions,
      loadingHistory: false,
      historyFailed: false,
      historyError: '',
      hasPendingOptimisticPrompt: false,
      launchingKey: null,
      cmdBusy: false,
      startingTurn: false,
      resolvingIds,
      allPendingApprovals: activePendingApprovals,
      allPendingQuestions: activePendingQuestions,
      pendingCountForSession,
      refreshSnapshot,
      refreshActiveHistory,
      selectRemoteSession,
      warmRemoteSession: vi.fn(),
      clearRemoteTarget: vi.fn(),
      launchWorkspaceSession: vi.fn(async () => null),
      changeSessionControl,
      resumeCandidate,
      sendSessionCommand,
      sendOptimisticPrompt,
      retryOptimisticPrompt,
      dismissOptimisticPrompt,
      resolveApproval: vi.fn(async () => true),
      answerQuestion,
      delegateOsmatToRunner: vi.fn(async () => true),
      pushToast,
    }) as unknown as AgentHubGlobalStore;

  return { session, makeHub, initialItems: items };
}

afterEach(() => {
  vi.restoreAllMocks();
  harnessBox.current = null;
});

describe('Incremental tail-turn cache (`agenthubTurnCache`)', () => {
  it('triggers 0 groupVisibleIntoTurns calls across 100 pure tail-text deltas and reuses prefix turns by reference', () => {
    const groupSpy = vi.spyOn(chatViewportStage, 'groupVisibleIntoTurns');
    const cache = createAgentHubTurnCache();
    let items = makeRemoteItems(30, 'Token 0');

    const initial = buildIncrementalAgentHubTurns(cache, {
      activeItems: items,
      agent: 'codex',
      mergeAdjacentTools: true,
      showReasoning: false,
      showToolActivity: true,
      isRemoteRunning: true,
    });
    expect(initial).toHaveLength(30);
    expect(groupSpy).toHaveBeenCalledTimes(1);
    groupSpy.mockClear();

    let prevTurns = initial;
    for (let i = 1; i <= 100; i += 1) {
      const nextItems = items.slice();
      nextItems[nextItems.length - 1] = {
        ...nextItems[nextItems.length - 1]!,
        text: `Token 0 delta-${i}`,
      };
      items = nextItems;
      const nextTurns = buildIncrementalAgentHubTurns(cache, {
        activeItems: items,
        agent: 'codex',
        mergeAdjacentTools: true,
        showReasoning: false,
        showToolActivity: true,
        isRemoteRunning: true,
      });
      expect(nextTurns).toHaveLength(30);
      for (let t = 0; t < 29; t += 1) {
        expect(nextTurns[t]).toBe(prevTurns[t]);
      }
      expect(nextTurns[29]).not.toBe(prevTurns[29]);
      prevTurns = nextTurns;
    }

    expect(groupSpy).toHaveBeenCalledTimes(0);

    // Fallback when a new user turn starts
    const withNewUser: MergedRemoteTranscriptItem[] = [
      ...items,
      { id: 'u-31', kind: 'user', text: 'Next question', turnId: 'turn-31' },
    ];
    const afterNewUser = buildIncrementalAgentHubTurns(cache, {
      activeItems: withNewUser,
      agent: 'codex',
      mergeAdjacentTools: true,
      showReasoning: false,
      showToolActivity: true,
      isRemoteRunning: true,
    });
    expect(afterNewUser).toHaveLength(31);
    expect(groupSpy).toHaveBeenCalledTimes(1);
    expect(afterNewUser[0]).toBe(prevTurns[0]);

    // Fallback when item count shrinks
    const shrunk = withNewUser.slice(0, 10);
    const afterShrink = buildIncrementalAgentHubTurns(cache, {
      activeItems: shrunk,
      agent: 'codex',
      mergeAdjacentTools: true,
      showReasoning: false,
      showToolActivity: true,
      isRemoteRunning: true,
    });
    expect(afterShrink).toHaveLength(5);
    expect(groupSpy).toHaveBeenCalledTimes(2);

    // Fallback when a prefix item reference changes
    const prefixMutated = shrunk.slice();
    prefixMutated[0] = { ...prefixMutated[0]!, text: 'Edited prompt 1' };
    buildIncrementalAgentHubTurns(cache, {
      activeItems: prefixMutated,
      agent: 'codex',
      mergeAdjacentTools: true,
      showReasoning: false,
      showToolActivity: true,
      isRemoteRunning: true,
    });
    expect(groupSpy).toHaveBeenCalledTimes(3);
  });
});

describe('AgentHubMainStage streaming render isolation', () => {
  it('triggers 0 groupVisibleIntoTurns, 0 buildRunnerDeviceLabelMap, 0 formatEntryTime, and 0 child/historical rerenders per 100 deltas', () => {
    const groupSpy = vi.spyOn(chatViewportStage, 'groupVisibleIntoTurns');
    const runnerLabelSpy = vi.spyOn(runnerLabelsMod, 'buildRunnerDeviceLabelMap');
    const formatTimeSpy = vi.spyOn(timelineToolGroupCard, 'formatEntryTime');

    let items = makeRemoteItems(30, 'Initial tail');
    const { session, makeHub } = makeRemoteFixtures(items);
    const stageHarness = createHarness();
    const listHarness = createHarness();

    const chatPrefs = {
      showTimestamps: false,
      showReasoning: false,
      showToolActivity: true,
      mergeAdjacentTools: true,
      suggestedReplies: false,
    };

    const initialTree = renderWithHarness(AgentHubMainStage, {
      agentHub: makeHub(items),
      stageVisible: true,
      session,
      isMobile: false,
      chatPrefs,
    }, stageHarness);

    const initialDock = collectElements(initialTree, AgentHubComposerDock)[0]!;
    const initialSwarm = collectElements(initialTree, AgentHubSwarmPanel)[0]!;
    const initialListEl = collectElements(initialTree, AgentHubTurnList)[0]!;
    const initialListTree = renderWithHarness(AgentHubTurnList, initialListEl.props, listHarness);
    const initialTurnItems = collectElements(initialListTree, AgentHubTurnItem);
    expect(initialTurnItems.length).toBe(24);

    // Render all turn items once to confirm baseline formatEntryTime count is 0 when showTimestamps is false
    for (const turnItem of initialTurnItems) {
      const itemHarness = createHarness();
      renderWithHarness(AgentHubTurnItem, turnItem.props, itemHarness);
    }
    expect(formatTimeSpy).toHaveBeenCalledTimes(0);

    groupSpy.mockClear();
    runnerLabelSpy.mockClear();
    formatTimeSpy.mockClear();

    let prevDockProps = initialDock.props;
    let prevSwarmProps = initialSwarm.props;
    let prevTurnItems = initialTurnItems;
    let dockRerenders = 0;
    let swarmRerenders = 0;
    let historicalTurnRerenders = 0;

    for (let i = 1; i <= 100; i += 1) {
      const nextItems = items.slice();
      nextItems[nextItems.length - 1] = {
        ...nextItems[nextItems.length - 1]!,
        text: `Initial tail token-${i}`,
      };
      items = nextItems;

      const tree = renderWithHarness(AgentHubMainStage, {
        agentHub: makeHub(items),
        stageVisible: true,
        session,
        isMobile: false,
        chatPrefs,
      }, stageHarness);

      const dockEl = collectElements(tree, AgentHubComposerDock)[0]!;
      const swarmEl = collectElements(tree, AgentHubSwarmPanel)[0]!;
      if (!shallowEqual(prevDockProps, dockEl.props)) dockRerenders += 1;
      if (!shallowEqual(prevSwarmProps, swarmEl.props)) swarmRerenders += 1;
      prevDockProps = dockEl.props;
      prevSwarmProps = swarmEl.props;

      const listEl = collectElements(tree, AgentHubTurnList)[0]!;
      const listTree = renderWithHarness(AgentHubTurnList, listEl.props, listHarness);
      const turnItems = collectElements(listTree, AgentHubTurnItem);
      for (let t = 0; t < turnItems.length - 1; t += 1) {
        if (!shallowEqual(prevTurnItems[t]!.props, turnItems[t]!.props)) {
          historicalTurnRerenders += 1;
        }
      }
      // Render the tail turn item to ensure formatEntryTime stays at 0 even for the changing tail turn
      const tailHarness = createHarness();
      renderWithHarness(AgentHubTurnItem, turnItems[turnItems.length - 1]!.props, tailHarness);
      prevTurnItems = turnItems;
    }

    expect(groupSpy).toHaveBeenCalledTimes(0);
    expect(runnerLabelSpy).toHaveBeenCalledTimes(0);
    expect(dockRerenders).toBe(0);
    expect(swarmRerenders).toBe(0);
    expect(historicalTurnRerenders).toBe(0);
    expect(formatTimeSpy).toHaveBeenCalledTimes(0);
  });
});

describe('OsmatRemoteTimeline native streaming isolation & lazy timestamps', () => {
  it('triggers 0 OsmatHistoricalTurns, 0 RemoteMessageImages, and 0 formatEntryTime calls across 100 streamingRun deltas and appends', () => {
    const formatTimeSpy = vi.spyOn(timelineToolGroupCard, 'formatEntryTime');
    const sharedImg1 = [{ mediaType: 'image/png' as const, dataBase64: 'AAAA', name: 'img1.png' }];
    const sharedImg2 = [{ mediaType: 'image/jpeg' as const, dataBase64: 'BBBB', name: 'img2.jpg' }];

    const entries: SessionTreeEntry[] = [];
    for (let i = 0; i < 10; i += 1) {
      const baseIso = new Date(Date.parse('2026-12-26T09:00:00.000Z') + i * 60_000).toISOString();
      entries.push({
        id: `u-${i}`,
        kind: 'user',
        content: `Native user ${i}`,
        timestamp: baseIso,
        images: i === 0 ? sharedImg1 : i === 1 ? sharedImg2 : undefined,
      });
      entries.push({
        id: `a-${i}`,
        kind: 'assistant',
        content: `Native reply ${i}`,
        timestamp: baseIso,
        modelId: 'm1',
      });
    }

    const session: PersistentChatSession = {
      sessionId: 'sess-native-1',
      title: 'Native Session',
      modelId: 'm1',
      createdAt: '2026-12-26T09:00:00.000Z',
      updatedAt: '2026-12-26T09:10:00.000Z',
      entries,
      todos: [],
    };
    const models = [{ id: 'm1', displayName: 'Osmat Model', provider: 'openai', baseUrl: '', apiKey: '', model: 'gpt-5' }];
    const addQuote = vi.fn();
    const sendPrompt = vi.fn(async () => true);
    const clearSearchJumpTarget = vi.fn();
    const selectSession = vi.fn();
    const setFindInChatOpen = vi.fn();

    const makeStore = (activeSession: PersistentChatSession, streamingRun: ActiveStreamingRun | null): OsmatProductStore =>
      ({
        activeSession,
        models,
        streamingRun,
        findInChatOpen: false,
        findInChatQuery: '',
        searchJumpTarget: null,
        sessionHistory: 'ready',
        addQuote,
        sendPrompt,
        clearSearchJumpTarget,
        selectSession,
        setFindInChatOpen,
      }) as unknown as OsmatProductStore;

    const timelineHarness = createHarness();
    const histHarness = createHarness();
    const chatPrefs = {
      showTimestamps: false,
      showReasoning: false,
      showToolActivity: true,
      mergeAdjacentTools: true,
      suggestedReplies: false,
    };

    const run0: ActiveStreamingRun = {
      runId: 'run-1',
      sessionId: session.sessionId,
      startedAtMs: 1_000,
      assistantText: 'Live 0',
      thinkingText: '',
      activeTools: [],
      todos: [],
    };
    const initialTree = renderWithHarness(OsmatRemoteTimeline, {
      store: makeStore(session, run0),
      isMobile: false,
      chatPrefs,
    }, timelineHarness);
    const initialHistEl = collectElements(initialTree, OsmatHistoricalTurns)[0]!;
    const initialHistTree = renderWithHarness(OsmatHistoricalTurns, initialHistEl.props, histHarness);
    const initialImageEls = collectElements(initialHistTree, RemoteMessageImages);
    expect(initialImageEls).toHaveLength(2);
    expect(formatTimeSpy).toHaveBeenCalledTimes(0);

    let prevHistProps = initialHistEl.props;
    let histRerenders = 0;
    for (let i = 1; i <= 100; i += 1) {
      const nextRun: ActiveStreamingRun = {
        ...run0,
        assistantText: `Live delta ${i}`,
      };
      const tree = renderWithHarness(OsmatRemoteTimeline, {
        store: makeStore(session, nextRun),
        isMobile: false,
        chatPrefs,
      }, timelineHarness);
      const histEl = collectElements(tree, OsmatHistoricalTurns)[0]!;
      if (!shallowEqual(prevHistProps, histEl.props)) histRerenders += 1;
      prevHistProps = histEl.props;
    }

    expect(histRerenders).toBe(0);
    expect(formatTimeSpy).toHaveBeenCalledTimes(0);

    // Unrelated entry append re-renders OsmatHistoricalTurns, but cached wireImages keep RemoteMessageImages props identical
    const appendedSession: PersistentChatSession = {
      ...session,
      entries: [
        ...entries,
        {
          id: 'a-new',
          kind: 'assistant',
          content: 'Appended reply',
          timestamp: '2026-12-26T09:20:00.000Z',
          modelId: 'm1',
        },
      ],
    };
    const appendedTree = renderWithHarness(OsmatRemoteTimeline, {
      store: makeStore(appendedSession, null),
      isMobile: false,
      chatPrefs,
    }, timelineHarness);
    const appendedHistEl = collectElements(appendedTree, OsmatHistoricalTurns)[0]!;
    const appendedHistTree = renderWithHarness(OsmatHistoricalTurns, appendedHistEl.props, histHarness);
    const appendedImageEls = collectElements(appendedHistTree, RemoteMessageImages);
    expect(appendedImageEls).toHaveLength(2);
    expect(appendedImageEls[0]!.props.images).toBe(initialImageEls[0]!.props.images);
    expect(appendedImageEls[1]!.props.images).toBe(initialImageEls[1]!.props.images);
    expect(toCachedWireImages(sharedImg1)).toBe(initialImageEls[0]!.props.images);
    expect(formatTimeSpy).toHaveBeenCalledTimes(0);
  });

  it('formats raw timestamp lazily in MessageMoreMenu only when opened', () => {
    const formatTimeSpy = vi.spyOn(timelineToolGroupCard, 'formatEntryTime');
    const rawTs = '2026-12-26T10:45:00.000Z';
    const menuHarness = createHarness();
    const props = {
      isEn: true,
      align: 'end' as const,
      buttonClass: 'msg-action-btn is-icon-only',
      timestamp: rawTs,
    };

    const closedTree = renderWithHarness(MessageMoreMenu, props, menuHarness);
    expect(formatTimeSpy).toHaveBeenCalledTimes(0);

    const trigger = collectElements(closedTree, 'button')[0]!;
    const onClick = trigger.props.onClick as (event: { currentTarget: { getBoundingClientRect: () => DOMRect } }) => void;
    vi.stubGlobal('window', { innerWidth: 1200, innerHeight: 900 });
    vi.stubGlobal('document', { body: {}, documentElement: { style: {} } });
    onClick({
      currentTarget: {
        getBoundingClientRect: () => ({ left: 100, right: 120, top: 200, bottom: 220, width: 20, height: 20, x: 100, y: 200, toJSON: () => ({}) }),
      },
    });

    const openedTree = renderWithHarness(MessageMoreMenu, props, menuHarness);
    expect(formatTimeSpy).toHaveBeenCalledTimes(1);
    const expectedFormatted = timelineToolGroupCard.formatEntryTime(rawTs);
    expect(extractText(openedTree)).toContain(expectedFormatted);
    vi.unstubAllGlobals();
  });
});
