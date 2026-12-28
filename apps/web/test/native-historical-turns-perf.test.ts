/**
 * Regression suite for Native timeline per-turn memoization & turn caching (`native-historical-turns-perf.test.ts`).
 * Verifies:
 * 1. `buildTimelineBlocks` reuses unchanged `entry` blocks (including `omitThinking`) and `tool_group` blocks.
 * 2. `buildSiblingBranchIndex` reuses `previousIndex` Map when unchanged (linear and branched conversations).
 * 3. `buildCachedNativeTurns` reuses `NativeTurnSlice` wrappers and invalidates on `hiddenEarlierCount` / item changes.
 * 4. `TurnDuration` is wrapped in `React.memo`.
 * 5. `OsmatHistoricalTurnItem` isolates per-turn re-renders across inline-edit keystrokes, Find-in-Chat stepping
 *    with collapsed tool/thinking reveal and stable `groupRevealTarget`, live streaming entry commits,
 *    branch switching, and `showToolActivity`/`showReasoning` toggles.
 * Author: Tanner
 */
import { isValidElement, type ReactElement, type ReactNode } from 'react';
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

import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';
import { TurnDuration } from '../src/components/LiveTurnProgress';
import {
  OsmatHistoricalTurnItem,
  OsmatHistoricalTurns,
  type OsmatHistoricalTurnsProps,
} from '../src/components/OsmatHistoricalTurns';
import { OsmatRemoteTimeline } from '../src/components/OsmatRemoteTimeline';
import { MessageActionRow } from '../src/components/TimelineMessageActions';
import { buildTimelineBlocks, ThinkingBlock, ToolGroupCard, type TimelineBlock } from '../src/components/TimelineToolGroupCard';
import { buildCachedNativeTurns, createNativeTurnCache } from '../src/lib/nativeTurnCache';
import { buildSiblingBranchIndex } from '../src/state/productSessionTree';
import type { ActiveStreamingRun, OsmatProductStore } from '../src/types/product';
import type { TimelineFindMatch } from '../src/utils/timelineFindIndex';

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

function collectElements(
  node: ReactNode,
  targetType: unknown,
  out: ReactElement<Record<string, unknown>>[] = [],
  expandTurns = false,
): ReactElement<Record<string, unknown>>[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, targetType, out, expandTurns);
    return out;
  }
  if (isValidElement<Record<string, unknown>>(node)) {
    if (node.type === targetType) out.push(node);
    if (expandTurns && (node.type === OsmatHistoricalTurns || node.type === OsmatHistoricalTurnItem)) {
      collectElements(renderWithHarness(node.type, node.props, createHarness()), targetType, out, expandTurns);
    }
    collectElements(node.props?.children as ReactNode, targetType, out, expandTurns);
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

function makeTurnEntries(idx: number, parentId: string | null, opts?: { withTool?: boolean; withThinking?: boolean }): SessionTreeEntry[] {
  const pad = String(idx).padStart(2, '0');
  const uId = `u${idx}`;
  const out: SessionTreeEntry[] = [
    { id: uId, parentId, timestamp: `2026-12-27T00:${pad}:00Z`, kind: 'user', harnessMode: 'auto', content: `Prompt ${idx} needle` },
  ];
  let curParent = uId;
  if (opts?.withTool) {
    const tcId = `tc${idx}`;
    const trId = `tr${idx}`;
    out.push(
      { id: tcId, parentId: curParent, timestamp: `2026-12-27T00:${pad}:01Z`, kind: 'tool_call', harnessMode: 'auto', toolName: 'read_file', toolInput: { path: `src/f${idx}.ts` }, toolStatus: 'completed' },
      { id: trId, parentId: tcId, timestamp: `2026-12-27T00:${pad}:02Z`, kind: 'tool_result', harnessMode: 'auto', toolName: 'read_file', toolStatus: 'completed', content: `tool output ${idx} needle` },
    );
    curParent = trId;
  }
  out.push({
    id: `a${idx}`,
    parentId: curParent,
    timestamp: `2026-12-27T00:${pad}:05Z`,
    kind: 'assistant',
    harnessMode: 'auto',
    content: `Answer ${idx} needle`,
    ...(opts?.withThinking ? { thinking: `Reasoning step ${idx} needle` } : {}),
  });
  return out;
}

function makeConversation(turnCount: number, opts?: { withTool?: boolean; withThinking?: boolean }): SessionTreeEntry[] {
  const entries: SessionTreeEntry[] = [];
  let parentId: string | null = null;
  for (let i = 1; i <= turnCount; i += 1) {
    const turn = makeTurnEntries(i, parentId, opts);
    entries.push(...turn);
    parentId = turn.at(-1)!.id;
  }
  return entries;
}

function makeBaseHistoricalProps(
  entries: SessionTreeEntry[],
  overrides: Partial<OsmatHistoricalTurnsProps> = {},
): OsmatHistoricalTurnsProps {
  const blocks = buildTimelineBlocks(entries, false, true);
  const turns = buildCachedNativeTurns(createNativeTurnCache(), blocks, 0);
  const models = [{ id: 'm1', displayName: 'Osmat Model' }] as unknown as OsmatProductStore['models'];
  const lastAssistant = [...entries].reverse().find((e) => e.kind === 'assistant')?.id ?? '';
  return {
    turns,
    sessionModelId: 'm1',
    models,
    modelById: new Map(models.map((m) => [m.id, m])),
    siblingBranches: buildSiblingBranchIndex(entries),
    isStreamingSession: false,
    isAnySessionStreaming: false,
    isMobile: false,
    showReasoning: true,
    showToolActivity: true,
    mergeAdjacentTools: true,
    showTimestamps: false,
    showSuggestedReplies: true,
    lastAssistantEntryId: lastAssistant,
    activeJumpTarget: null,
    findQuery: '',
    matchingBlockIds: new Set(),
    activeFindMatch: null,
    revealToken: 0,
    editingEntryId: null,
    editingDraft: '',
    onEditingDraftChange: vi.fn(),
    onCancelEditEntry: vi.fn(),
    onSubmitInlineEdit: vi.fn().mockResolvedValue(undefined),
    onAddQuote: vi.fn(),
    onSendPrompt: vi.fn().mockResolvedValue(undefined),
    onClearSearchJumpTarget: vi.fn(),
    onSwitchBranch: vi.fn(),
    onBranchEntry: vi.fn(),
    onRestoreEntry: vi.fn(),
    onStartEditEntry: vi.fn(),
    onUserRetryEntry: vi.fn(),
    onAssistantRegenerateEntry: vi.fn(),
    onAssistantRegenerateWithModel: vi.fn(),
    onRetryLastTurn: vi.fn(),
    ...overrides,
  };
}

afterEach(() => {
  harnessBox.current = null;
  vi.restoreAllMocks();
});

describe('Native timeline block, branch, and turn reference preservation', () => {
  it('reuses unchanged entry blocks (including omitThinking) and tool_group blocks in buildTimelineBlocks', () => {
    const entries1 = makeConversation(3, { withTool: true, withThinking: true });
    const blocks1 = buildTimelineBlocks(entries1, false, true);
    const entries2 = [...entries1, ...makeTurnEntries(4, entries1.at(-1)!.id, { withTool: true, withThinking: true })];
    const blocks2 = buildTimelineBlocks(entries2, false, true, blocks1);

    expect(blocks2.length).toBeGreaterThan(blocks1.length);
    for (let i = 0; i < blocks1.length; i += 1) {
      expect(blocks2[i]).toBe(blocks1[i]);
    }

    // Mutating one entry object reference invalidates only that entry block
    const updatedAssistant = { ...entries1[3]!, content: 'Updated answer 1' };
    const entries3 = [entries1[0]!, entries1[1]!, entries1[2]!, updatedAssistant, ...entries1.slice(4)];
    const blocks3 = buildTimelineBlocks(entries3, false, true, blocks1);
    expect(blocks3[0]).toBe(blocks1[0]);
    expect(blocks3[1]).toBe(blocks1[1]);
    expect(blocks3[2]).not.toBe(blocks1[2]);
    expect(blocks3[3]).toBe(blocks1[3]);
  });

  it('reuses previousIndex Map in buildSiblingBranchIndex when branch topology is unchanged', () => {
    // Linear conversation (empty branch map)
    const linear1 = makeConversation(2);
    const map1 = buildSiblingBranchIndex(linear1);
    const linear2 = [...linear1, ...makeTurnEntries(3, linear1.at(-1)!.id)];
    const map2 = buildSiblingBranchIndex(linear2, map1);
    expect(map2).toBe(map1);

    // Branched conversation (non-empty branch map)
    const branchAlt: SessionTreeEntry = {
      id: 'a1_alt',
      parentId: 'u1',
      timestamp: '2026-12-27T00:01:06Z',
      kind: 'assistant',
      harnessMode: 'auto',
      content: 'Alt answer 1',
    };
    const branched1 = [...linear1, branchAlt];
    const bMap1 = buildSiblingBranchIndex(branched1, map2);
    expect(bMap1).not.toBe(map2);
    expect(bMap1.size).toBe(2);

    // Appending a turn on the active branch without changing sibling leaves keeps Map identity
    // (note: leafId of a1 updates when appending under a1, so append under an unrelated branch-free node or keep same entries)
    const bMapSame = buildSiblingBranchIndex([...branched1], bMap1);
    expect(bMapSame).toBe(bMap1);
  });

  it('reuses unchanged NativeTurnSlice wrappers in buildCachedNativeTurns and invalidates on hiddenEarlierCount or item shifts', () => {
    const cache = createNativeTurnCache();
    const entries1 = makeConversation(4, { withTool: true });
    const blocks1 = buildTimelineBlocks(entries1, false, true);
    const turns1 = buildCachedNativeTurns(cache, blocks1, 0);
    expect(turns1).toHaveLength(4);

    // Tail append reuses prefix turn slices by reference
    const entries2 = [...entries1, ...makeTurnEntries(5, entries1.at(-1)!.id, { withTool: true })];
    const blocks2 = buildTimelineBlocks(entries2, false, true, blocks1);
    const turns2 = buildCachedNativeTurns(cache, blocks2, 0);
    expect(turns2).toHaveLength(5);
    for (let i = 0; i < 4; i += 1) {
      expect(turns2[i]).toBe(turns1[i]);
    }

    // Changing one block inside turn 2 invalidates only turn 2
    const modifiedBlocks: TimelineBlock[] = blocks2.slice();
    modifiedBlocks[3] = { ...(blocks2[3] as Extract<TimelineBlock, { kind: 'entry' }>), omitThinking: true };
    const turns3 = buildCachedNativeTurns(cache, modifiedBlocks, 0);
    expect(turns3[0]).toBe(turns2[0]);
    expect(turns3[1]).not.toBe(turns2[1]);
    expect(turns3[2]).toBe(turns2[2]);
    expect(turns3[3]).toBe(turns2[3]);
    expect(turns3[4]).toBe(turns2[4]);

    // Shifting hiddenEarlierCount updates turn slices/indices cleanly while reusing still-visible turns
    const turnsWindowed = buildCachedNativeTurns(cache, modifiedBlocks, 3);
    expect(turnsWindowed).toHaveLength(4);
    expect(turnsWindowed[0]!.turnIndex).toBe(1);
    expect(turnsWindowed[0]).toBe(turns3[1]);
    expect(turnsWindowed[3]).toBe(turns3[4]);
  });

  it('wraps TurnDuration in React.memo', () => {
    expect((TurnDuration as unknown as { $$typeof?: symbol }).$$typeof).toBe(Symbol.for('react.memo'));
  });
});

describe('OsmatHistoricalTurnItem per-turn render isolation', () => {
  it('isolates inline-edit keystrokes to the edited turn only', () => {
    const entries = makeConversation(6);
    const baseProps = makeBaseHistoricalProps(entries);
    const h = createHarness();

    const tree0 = renderWithHarness(OsmatHistoricalTurns, baseProps, h);
    const items0 = collectElements(tree0, OsmatHistoricalTurnItem);
    expect(items0).toHaveLength(6);

    // Start editing turn 3 (u3) and type 10 keystrokes
    let prevItems = collectElements(
      renderWithHarness(OsmatHistoricalTurns, { ...baseProps, editingEntryId: 'u3', editingDraft: 'Prompt 3' }, h),
      OsmatHistoricalTurnItem,
    );
    const rerenderCounts = new Array<number>(6).fill(0);
    for (let step = 1; step <= 10; step += 1) {
      const nextItems = collectElements(
        renderWithHarness(
          OsmatHistoricalTurns,
          { ...baseProps, editingEntryId: 'u3', editingDraft: `Prompt 3 edit ${step}` },
          h,
        ),
        OsmatHistoricalTurnItem,
      );
      for (let i = 0; i < 6; i += 1) {
        if (!shallowEqual(prevItems[i]!.props, nextItems[i]!.props)) rerenderCounts[i]! += 1;
      }
      prevItems = nextItems;
    }

    expect(rerenderCounts).toEqual([0, 0, 10, 0, 0, 0]);
    expect(prevItems[2]!.props.editingEntryId).toBe('u3');
    expect(prevItems[2]!.props.editingDraft).toBe('Prompt 3 edit 10');
    expect(prevItems[0]!.props.editingEntryId).toBeNull();
    expect(prevItems[0]!.props.editingDraft).toBe('');
  });

  it('isolates Find-in-Chat stepping to old/new matched turns, stabilizes groupRevealTarget, and keeps TurnDuration/followups hidden while finding', () => {
    // Turn 2 has standalone assistant thinking (no preceding tool group) so ThinkingBlock renders inline
    const entries: SessionTreeEntry[] = [];
    let parentId: string | null = null;
    for (let i = 1; i <= 5; i += 1) {
      const turn = makeTurnEntries(i, parentId, { withTool: i !== 2, withThinking: true });
      entries.push(...turn);
      parentId = turn.at(-1)!.id;
    }
    const blocks = buildTimelineBlocks(entries, false, true);
    const tg1 = blocks.find((b) => b.kind === 'tool_group' && b.id === 'tg_tc1')!;
    const tg4 = blocks.find((b) => b.kind === 'tool_group' && b.id === 'tg_tc4')!;
    const matchingBlockIds = new Set<string>([tg1.kind === 'tool_group' ? tg1.id : '', 'a2', tg4.kind === 'tool_group' ? tg4.id : '']);

    const match1: TimelineFindMatch = { blockId: 'tg_tc1', toolItemId: 'tc1', inThinking: false, indexInBlock: 0 };
    const match2: TimelineFindMatch = { blockId: 'a2', inThinking: true, indexInBlock: 0 };
    const match3: TimelineFindMatch = { blockId: 'tg_tc4', toolItemId: 'tc4', inThinking: false, indexInBlock: 0 };

    const baseProps = makeBaseHistoricalProps(entries, {
      turns: buildCachedNativeTurns(createNativeTurnCache(), blocks, 0),
      findQuery: 'needle',
      matchingBlockIds,
      activeFindMatch: match1,
      revealToken: 1,
    });
    const h = createHarness();

    const items1 = collectElements(renderWithHarness(OsmatHistoricalTurns, baseProps, h), OsmatHistoricalTurnItem);
    expect(items1).toHaveLength(5);
    // Non-matching turns receive empty findQuery and shared empty matchingBlockIds, but isFinding=true
    expect(items1[0]!.props.findQuery).toBe('needle');
    expect(items1[2]!.props.findQuery).toBe('');
    expect(items1[2]!.props.isFinding).toBe(true);
    expect(items1[4]!.props.findQuery).toBe('');
    expect(items1[4]!.props.isFinding).toBe(true);

    // TurnDuration and suggested replies remain hidden while finding, even on non-matching turns
    const turn4Rendered = renderWithHarness(OsmatHistoricalTurnItem, items1[4]!.props, createHarness());
    expect(collectElements(turn4Rendered, TurnDuration)).toHaveLength(0);
    const followupRows = collectElements(turn4Rendered, 'div').filter(
      (el) => el.props.className === 'timeline-followup-row',
    );
    expect(followupRows).toHaveLength(0);

    // groupRevealTarget inside matched turn stays referentially stable when revealToken/toolItemId/inThinking don't change
    const turn0Harness = createHarness();
    const turn0TreeA = renderWithHarness(OsmatHistoricalTurnItem, items1[0]!.props, turn0Harness);
    const turn0TreeB = renderWithHarness(
      OsmatHistoricalTurnItem,
      { ...items1[0]!.props, activeFindMatch: { ...match1 } },
      turn0Harness,
    );
    const cardA = collectElements(turn0TreeA, ToolGroupCard)[0]!;
    const cardB = collectElements(turn0TreeB, ToolGroupCard)[0]!;
    expect(cardA.props.revealTarget).toEqual({ token: 1, toolItemId: 'tc1', inThinking: false });
    expect(cardB.props.revealTarget).toBe(cardA.props.revealTarget);

    // Step from match1 (turn 0) -> match2 (turn 1): only turns 0 and 1 change props
    const items2 = collectElements(
      renderWithHarness(OsmatHistoricalTurns, { ...baseProps, activeFindMatch: match2, revealToken: 2 }, h),
      OsmatHistoricalTurnItem,
    );
    const step1Changed = items1.map((el, i) => !shallowEqual(el.props, items2[i]!.props));
    expect(step1Changed).toEqual([true, true, false, false, false]);

    // Turn 1 passes revealToken to ThinkingBlock for inThinking match
    const turn1Rendered = renderWithHarness(OsmatHistoricalTurnItem, items2[1]!.props, createHarness());
    const thinkingBlocks = collectElements(turn1Rendered, ThinkingBlock);
    expect(thinkingBlocks).toHaveLength(1);
    expect(thinkingBlocks[0]!.props.revealToken).toBe(2);

    // Step from match2 (turn 1) -> match3 (turn 3): only turns 1 and 3 change props
    const items3 = collectElements(
      renderWithHarness(OsmatHistoricalTurns, { ...baseProps, activeFindMatch: match3, revealToken: 3 }, h),
      OsmatHistoricalTurnItem,
    );
    const step2Changed = items2.map((el, i) => !shallowEqual(el.props, items3[i]!.props));
    expect(step2Changed).toEqual([false, true, false, true, false]);
  });

  it('isolates live streaming entry commits to the tail turn while preserving retryDisabled and lastAssistantEntryId handoff', () => {
    const entries1 = makeConversation(4, { withTool: true });
    const models = [{ id: 'm1', displayName: 'Osmat Model' }];
    const addQuote = vi.fn();
    const sendPrompt = vi.fn().mockResolvedValue(undefined);
    const makeStore = (entries: SessionTreeEntry[], streamingRun: ActiveStreamingRun | null): OsmatProductStore => ({
      activeSession: {
        sessionId: 's-live',
        modelId: 'm1',
        entries,
        activeLeafId: entries.at(-1)!.id,
        todos: [],
      } as unknown as PersistentChatSession,
      streamingRun,
      models,
      findInChatOpen: false,
      findInChatQuery: '',
      sessionHistory: 'ready',
      addQuote,
      sendPrompt,
    } as unknown as OsmatProductStore);

    const timelineHarness = createHarness();
    const histHarness = createHarness();
    const chatPrefs = { showReasoning: false, showToolActivity: true, mergeAdjacentTools: true, showTimestamps: false, suggestedReplies: true };
    const run: ActiveStreamingRun = {
      runId: 'r-1',
      sessionId: 's-live',
      startedAtMs: 1000,
      assistantText: 'Working...',
      thinkingText: '',
      activeTools: [],
      todos: [],
    };

    // Start streaming with a new user turn u5
    const entriesStreaming1: SessionTreeEntry[] = [
      ...entries1,
      { id: 'u5', parentId: 'a4', timestamp: '2026-12-27T00:05:00Z', kind: 'user', harnessMode: 'auto', content: 'Prompt 5' },
    ];
    const t1 = renderWithHarness(OsmatRemoteTimeline, { store: makeStore(entriesStreaming1, run), isMobile: false, chatPrefs }, timelineHarness);
    const h1 = collectElements(t1, OsmatHistoricalTurns)[0]!;
    const turns1 = collectElements(renderWithHarness(OsmatHistoricalTurns, h1.props, histHarness), OsmatHistoricalTurnItem);
    expect(turns1).toHaveLength(5);
    // While streaming, previous assistant turn (turn 3) must NOT receive lastAssistantEntryId, and retryDisabled=true
    expect(turns1[3]!.props.lastAssistantEntryId).toBe('');
    expect(turns1[3]!.props.isAnySessionStreaming).toBe(true);
    expect(turns1[4]!.props.isStreamingTail).toBe(true);
    const prevTurnRows = collectElements(renderWithHarness(OsmatHistoricalTurnItem, turns1[3]!.props, createHarness()), MessageActionRow);
    expect(prevTurnRows.every((row) => row.props.retryDisabled === true)).toBe(true);

    // Commit a tool call + result + assistant entry into the tail turn while still streaming
    const entriesStreaming2: SessionTreeEntry[] = [
      ...entriesStreaming1,
      { id: 'tc5', parentId: 'u5', timestamp: '2026-12-27T00:05:01Z', kind: 'tool_call', harnessMode: 'auto', toolName: 'read_file', toolInput: { path: 'a.ts' }, toolStatus: 'completed' },
      { id: 'tr5', parentId: 'tc5', timestamp: '2026-12-27T00:05:02Z', kind: 'tool_result', harnessMode: 'auto', toolName: 'read_file', toolStatus: 'completed', content: 'ok' },
    ];
    const t2 = renderWithHarness(OsmatRemoteTimeline, { store: makeStore(entriesStreaming2, run), isMobile: false, chatPrefs }, timelineHarness);
    const h2 = collectElements(t2, OsmatHistoricalTurns)[0]!;
    const turns2 = collectElements(renderWithHarness(OsmatHistoricalTurns, h2.props, histHarness), OsmatHistoricalTurnItem);
    expect(turns2).toHaveLength(5);
    // All 4 earlier historical turns must have 0 prop changes!
    for (let i = 0; i < 4; i += 1) {
      expect(shallowEqual(turns1[i]!.props, turns2[i]!.props)).toBe(true);
    }

    // Complete streaming with final assistant answer a5
    const entriesDone: SessionTreeEntry[] = [
      ...entriesStreaming2,
      { id: 'a5', parentId: 'tr5', timestamp: '2026-12-27T00:05:06Z', kind: 'assistant', harnessMode: 'auto', content: 'Final answer 5' },
    ];
    const t3 = renderWithHarness(OsmatRemoteTimeline, { store: makeStore(entriesDone, null), isMobile: false, chatPrefs }, timelineHarness);
    const h3 = collectElements(t3, OsmatHistoricalTurns)[0]!;
    const turns3 = collectElements(renderWithHarness(OsmatHistoricalTurns, h3.props, histHarness), OsmatHistoricalTurnItem);
    expect(turns3[4]!.props.isStreamingTail).toBe(false);
    expect(turns3[4]!.props.lastAssistantEntryId).toBe('a5');
    expect(turns3[0]!.props.isAnySessionStreaming).toBe(false);
  });

  it('preserves unaffected turns across branch switching and reuses filtered tool_group blocks when showToolActivity/showReasoning toggle', () => {
    const baseEntries = makeConversation(3, { withTool: true, withThinking: true });
    const altA2: SessionTreeEntry = {
      id: 'a2_alt',
      parentId: 'tr2',
      timestamp: '2026-12-27T00:02:09Z',
      kind: 'assistant',
      harnessMode: 'auto',
      content: 'Alt answer 2',
    };
    const allEntries = [...baseEntries, altA2];
    const models = [{ id: 'm1', displayName: 'Osmat Model' }];
    const addQuote = vi.fn();
    const sendPrompt = vi.fn().mockResolvedValue(undefined);
    const makeStore = (entries: SessionTreeEntry[], activeLeafId: string): OsmatProductStore => ({
      activeSession: {
        sessionId: 's-branch',
        modelId: 'm1',
        entries,
        activeLeafId,
        todos: [],
      } as unknown as PersistentChatSession,
      streamingRun: null,
      models,
      findInChatOpen: false,
      findInChatQuery: '',
      sessionHistory: 'ready',
      addQuote,
      sendPrompt,
    } as unknown as OsmatProductStore);

    const timelineHarness = createHarness();
    const histHarness = createHarness();
    const prefsToolHidden = { showReasoning: true, showToolActivity: false, mergeAdjacentTools: true, showTimestamps: false, suggestedReplies: false };

    const t1 = renderWithHarness(OsmatRemoteTimeline, { store: makeStore(allEntries, 'a3'), isMobile: false, chatPrefs: prefsToolHidden }, timelineHarness);
    const h1 = collectElements(t1, OsmatHistoricalTurns)[0]!;
    const turns1 = collectElements(renderWithHarness(OsmatHistoricalTurns, h1.props, histHarness), OsmatHistoricalTurnItem);
    expect(turns1).toHaveLength(3);

    // Switch branch on turn 2 to a2_alt: turn 0 (u1..a1) stays memo-equal and siblingBranches Map stays identical
    const t2 = renderWithHarness(OsmatRemoteTimeline, { store: makeStore(allEntries, 'a2_alt'), isMobile: false, chatPrefs: prefsToolHidden }, timelineHarness);
    const h2 = collectElements(t2, OsmatHistoricalTurns)[0]!;
    expect(h2.props.siblingBranches).toBe(h1.props.siblingBranches);
    const turns2 = collectElements(renderWithHarness(OsmatHistoricalTurns, h2.props, histHarness), OsmatHistoricalTurnItem);
    expect(turns2).toHaveLength(2);
    expect(shallowEqual(turns1[0]!.props, turns2[0]!.props)).toBe(true);
    expect(turns2[1]!.props.turn).not.toBe(turns1[1]!.props.turn);

    // Appending turn 3 under a2_alt with showToolActivity=false reuses filtered tool_group block in turn 0
    const appendedEntries = [...allEntries, ...makeTurnEntries(4, 'a2_alt', { withTool: true, withThinking: true })];
    const t3 = renderWithHarness(OsmatRemoteTimeline, { store: makeStore(appendedEntries, 'a4'), isMobile: false, chatPrefs: prefsToolHidden }, timelineHarness);
    const h3 = collectElements(t3, OsmatHistoricalTurns)[0]!;
    const turns3 = collectElements(renderWithHarness(OsmatHistoricalTurns, h3.props, histHarness), OsmatHistoricalTurnItem);
    expect(turns3).toHaveLength(3);
    expect(turns3[0]!.props.turn).toBe(turns2[0]!.props.turn);

    // Toggling showReasoning off updates turns cleanly
    const prefsBothHidden = { ...prefsToolHidden, showReasoning: false };
    const t4 = renderWithHarness(OsmatRemoteTimeline, { store: makeStore(appendedEntries, 'a4'), isMobile: false, chatPrefs: prefsBothHidden }, timelineHarness);
    const h4 = collectElements(t4, OsmatHistoricalTurns)[0]!;
    const turns4 = collectElements(renderWithHarness(OsmatHistoricalTurns, h4.props, histHarness), OsmatHistoricalTurnItem);
    expect(turns4[0]!.props.showReasoning).toBe(false);
    expect(turns4[0]!.props.turn).not.toBe(turns3[0]!.props.turn);
  });
});
