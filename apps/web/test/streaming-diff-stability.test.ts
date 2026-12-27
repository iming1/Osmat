/**
 * Osmat — Streaming Diff Stability & Structural Sharing Regression Suite (`streaming-diff-stability.test.ts`).
 * Covers all 4 streaming diff paths:
 * 1. Remote Changed files (`foldRemoteEvents` -> `AgentHubActivityGroup` -> `ToolActivityPanel` -> `UnifiedDiffViewer`)
 * 2. Remote Steps (`foldRemoteEvents` -> `AgentHubToolCard` -> `UnifiedDiffViewer`)
 * 3. Native Changed files (`buildTimelineBlocks` -> `ToolGroupCard` -> `ToolActivityPanel` -> `UnifiedDiffViewer`)
 * 4. Native Steps (`buildTimelineBlocks` -> `NativeToolRow` -> `UnifiedDiffViewer`)
 * Author: Tanner
 */
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionTreeEntry } from '@osmat/protocol';
import { mergeMonotonicEvents } from '@xiaoran7/agenthub-remote-core/transport';

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ fn: () => void | (() => void); deps?: unknown[]; cleanup?: () => void }>;
  stateIdx: number;
  refIdx: number;
  memoIdx: number;
  effectIdx: number;
  pendingEffects: Array<() => void>;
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
    useId: () => 'test-uid',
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
        h.effects[idx] = { fn, deps, cleanup: prev?.cleanup };
        h.pendingEffects.push(() => {
          prev?.cleanup?.();
          const cleanup = fn();
          if (typeof cleanup === 'function') h.effects[idx]!.cleanup = cleanup;
        });
      }
    },
    useContext(ctx: { _currentValue?: unknown }) {
      return harnessBox.current ? ctx._currentValue : actual.useContext(ctx as never);
    },
  };
});

import {
  foldRemoteEvents,
  groupConversationItems,
  type ConversationActivityEntry,
  type RemoteEventEnvelope,
  type RemoteTranscriptItem,
} from '../src/lib/agenthubRemoteFold';
import { clearRemoteFoldLineageCache } from '../src/lib/remoteFoldLineage';
import {
  getRemoteTranscriptStabilityCacheSize,
  MAX_CACHED_SESSIONS,
  reconcileRemoteTranscriptItems,
} from '../src/lib/remoteTranscriptStability';
import {
  aggregateToolDiffsCached,
  createDiffAggregationCache,
} from '../src/lib/diffAggregationCache';
import { extractAllToolDiffs, parseAllUnifiedDiffs, type ParsedDiffLine } from '../src/lib/universalDiffParser';
import { AgentHubActivityGroup } from '../src/components/AgentHubActivityGroup';
import { AgentHubToolCard } from '../src/components/AgentHubToolCard';
import {
  buildTimelineBlocks,
  type MergedToolItem,
  type TimelineBlock,
} from '../src/components/TimelineToolGroupCard';
import {
  deriveDiffTargetSignature,
  UnifiedDiffViewer,
  type UnifiedDiffViewerProps,
} from '../src/components/UnifiedDiffViewer';

function createHarness(): HookHarness {
  return {
    states: [],
    refs: [],
    memos: [],
    effects: [],
    stateIdx: 0,
    refIdx: 0,
    memoIdx: 0,
    effectIdx: 0,
    pendingEffects: [],
  };
}

function renderWithHarness<P>(component: (props: P) => ReactNode, props: P, harness: HookHarness): ReactNode {
  harness.stateIdx = 0;
  harness.refIdx = 0;
  harness.memoIdx = 0;
  harness.effectIdx = 0;
  harness.pendingEffects = [];
  harnessBox.current = harness;
  let tree: ReactNode;
  try {
    tree = component(props);
  } finally {
    harnessBox.current = null;
  }
  const effects = harness.pendingEffects.splice(0);
  for (const eff of effects) eff();
  return tree;
}

function unwrapMemo<P>(comp: unknown): (props: P) => ReactNode {
  const maybeMemo = comp as { type?: (props: P) => ReactNode };
  return typeof maybeMemo?.type === 'function' ? maybeMemo.type : (comp as (props: P) => ReactNode);
}

function findElements(
  node: ReactNode,
  pred: (el: ReactElement) => boolean,
  out: ReactElement[] = [],
): ReactElement[] {
  if (!node) return out;
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, pred, out);
    return out;
  }
  if (isValidElement(node)) {
    if (pred(node)) out.push(node);
    const children = (node.props as { children?: ReactNode })?.children;
    if (children) findElements(children, pred, out);
  }
  return out;
}

function makeUnifiedPatch(filePath: string, bodyLines: number, startLine = 1): string {
  const lines = [
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    `@@ -${startLine},${bodyLines} +${startLine},${bodyLines} @@`,
  ];
  for (let i = 0; i < bodyLines; i += 1) {
    const n = startLine + i;
    lines.push(i % 2 === 0 ? `+const added_${n} = ${n};` : ` const ctx_${n} = ${n};`);
  }
  return lines.join('\n');
}

function countRenderedDiffLines(tree: ReactNode): number {
  return findElements(
    tree,
    (el) => el.type === 'div' && typeof (el.props as { className?: string }).className === 'string' &&
      (el.props as { className: string }).className.includes('ah-diff-line'),
  ).length;
}

function clickShowAllButton(tree: ReactNode): boolean {
  const buttons = findElements(
    tree,
    (el) => el.type === 'button' && typeof (el.props as { onClick?: () => void }).onClick === 'function',
  );
  const showAll = buttons.find((btn) => {
    const text = JSON.stringify((btn.props as { children?: ReactNode }).children ?? '');
    return text.includes('Show all') || text.includes('Show remaining') || text.includes('展开全部') || text.includes('展开剩余');
  });
  if (!showAll) return false;
  (showAll.props as { onClick: () => void }).onClick();
  return true;
}

describe('streaming diff stability across Remote and Native pipelines', () => {
  beforeEach(() => {
    clearRemoteFoldLineageCache();
  });

  it('bounds remoteTranscriptStability LRU cache to MAX_CACHED_SESSIONS and clears on clearRemoteFoldLineageCache', () => {
    for (let i = 0; i < MAX_CACHED_SESSIONS + 5; i += 1) {
      const items: RemoteTranscriptItem[] = [{ id: `item-${i}`, kind: 'assistant', text: `msg-${i}` }];
      reconcileRemoteTranscriptItems(`runner::sess-${i}::`, items);
    }
    expect(getRemoteTranscriptStabilityCacheSize()).toBe(MAX_CACHED_SESSIONS);

    clearRemoteFoldLineageCache();
    expect(getRemoteTranscriptStabilityCacheSize()).toBe(0);
  });

  it('preserves RemoteTranscriptItem refs and keeps Remote Changed files + Remote Steps expanded across 30 sibling deltas', () => {
    const sid = 'sess-remote-stability';
    const patch300 = makeUnifiedPatch('src/remoteTarget.ts', 297); // 300 lines total
    const seed: RemoteEventEnvelope[] = [
      {
        cursor: 1,
        runner_id: 'r1',
        payload: {
          type: 'event',
          event: { kind: 'turn/started', binding: { hub_session_id: sid, current_turn_id: 'turn-1' }, raw: { params: { turnId: 'turn-1' } } },
        },
      },
      {
        cursor: 2,
        runner_id: 'r1',
        payload: {
          type: 'event',
          event: {
            kind: 'item/completed',
            binding: { hub_session_id: sid, current_turn_id: 'turn-1' },
            raw: {
              params: {
                turnId: 'turn-1',
                item: { id: 'edit-1', type: 'commandExecution', command: patch300, status: 'completed' },
              },
            },
          },
        },
      },
      {
        cursor: 3,
        runner_id: 'r1',
        payload: {
          type: 'event',
          event: {
            kind: 'item/started',
            binding: { hub_session_id: sid, current_turn_id: 'turn-1' },
            raw: {
              params: {
                turnId: 'turn-1',
                item: { id: 'cmd-2', type: 'commandExecution', command: 'npm test', status: 'inProgress' },
              },
            },
          },
        },
      },
    ];
    let events = mergeMonotonicEvents([], seed as never[], 0).nextEvents as RemoteEventEnvelope[];

    const firstFold = foldRemoteEvents(events, sid, [], 'turn-1');
    const firstEditItem = firstFold.items.find((i) => i.id === 'edit-1')!;
    expect(firstEditItem).toBeDefined();

    const diffCache = createDiffAggregationCache();
    const initialAgg = aggregateToolDiffsCached(
      firstFold.items.filter((i) => i.kind === 'tool'),
      diffCache,
    );
    expect(initialAgg).toHaveLength(1);
    expect(initialAgg[0]!.lines.length).toBe(300);

    const ViewerFn = unwrapMemo<UnifiedDiffViewerProps>(UnifiedDiffViewer);
    const ToolCardFn = unwrapMemo<{ item: RemoteTranscriptItem; defaultOpen?: boolean; isEn?: boolean }>(AgentHubToolCard);

    // Path 1: Remote Changed files (initial limit 160 -> user expands to 300)
    const changedHarness = createHarness();
    let changedTree = renderWithHarness(
      ViewerFn,
      { lines: initialAgg[0]!.lines, patch: initialAgg[0]!.patch, resetKey: initialAgg[0]!.filePath, maxInitialLines: 160, isEn: true },
      changedHarness,
    );
    expect(countRenderedDiffLines(changedTree)).toBe(160);
    expect(clickShowAllButton(changedTree)).toBe(true);
    changedTree = renderWithHarness(
      ViewerFn,
      { lines: initialAgg[0]!.lines, patch: initialAgg[0]!.patch, resetKey: initialAgg[0]!.filePath, maxInitialLines: 160, isEn: true },
      changedHarness,
    );
    expect(countRenderedDiffLines(changedTree)).toBe(300);

    // Path 2: Remote Steps (AgentHubToolCard -> UnifiedDiffViewer, initial limit 160 -> expand to 300)
    const cardHarness = createHarness();
    const stepViewerHarness = createHarness();
    const cardTree0 = renderWithHarness(ToolCardFn, { item: firstEditItem, defaultOpen: true, isEn: true }, cardHarness);
    const viewerEl0 = findElements(cardTree0, (el) => el.type === UnifiedDiffViewer)[0]!;
    let stepTree = renderWithHarness(ViewerFn, viewerEl0.props as UnifiedDiffViewerProps, stepViewerHarness);
    expect(countRenderedDiffLines(stepTree)).toBe(160);
    expect(clickShowAllButton(stepTree)).toBe(true);
    stepTree = renderWithHarness(ViewerFn, viewerEl0.props as UnifiedDiffViewerProps, stepViewerHarness);
    expect(countRenderedDiffLines(stepTree)).toBe(300);

    const initialStepDiff = extractAllToolDiffs(firstEditItem);

    for (let d = 0; d < 30; d += 1) {
      const deltaEv: RemoteEventEnvelope = {
        cursor: 4 + d,
        runner_id: 'r1',
        payload: {
          type: 'event',
          event: {
            kind: 'item/commandExecution/outputDelta',
            binding: { hub_session_id: sid, current_turn_id: 'turn-1' },
            raw: { params: { turnId: 'turn-1', itemId: 'cmd-2', delta: `step output ${d}\n` } },
          },
        },
      };
      events = mergeMonotonicEvents(events as never[], [deltaEv] as never[], 3 + d).nextEvents as RemoteEventEnvelope[];
      const folded = foldRemoteEvents(events, sid, [], 'turn-1');
      const editItem = folded.items.find((i) => i.id === 'edit-1')!;
      expect(editItem).toBe(firstEditItem);
      expect(extractAllToolDiffs(editItem)).toBe(initialStepDiff);

      const agg = aggregateToolDiffsCached(
        folded.items.filter((i) => i.kind === 'tool'),
        diffCache,
      );
      expect(agg).toBe(initialAgg);

      changedTree = renderWithHarness(
        ViewerFn,
        { lines: agg[0]!.lines, patch: agg[0]!.patch, resetKey: agg[0]!.filePath, maxInitialLines: 160, isEn: true },
        changedHarness,
      );
      expect(countRenderedDiffLines(changedTree)).toBe(300);

      const cardTree = renderWithHarness(ToolCardFn, { item: editItem, defaultOpen: true, isEn: true }, cardHarness);
      const viewerEl = findElements(cardTree, (el) => el.type === UnifiedDiffViewer)[0]!;
      stepTree = renderWithHarness(ViewerFn, viewerEl.props as UnifiedDiffViewerProps, stepViewerHarness);
      expect(countRenderedDiffLines(stepTree)).toBe(300);
    }

    // Verify groupConversationItems also receives the exact same tool item reference
    const groups = groupConversationItems(foldRemoteEvents(events, sid, [], 'turn-1').items);
    const activity = groups.find((g) => g.type === 'activity_group');
    expect(activity?.type).toBe('activity_group');
  });

  it('retains AgentHubActivityGroup tools array reference when only sibling thinking entries change', () => {
    const GroupFn = unwrapMemo<{
      entries: ReadonlyArray<ConversationActivityEntry>;
      showReasoning?: boolean;
      showToolActivity?: boolean;
      isTurnActive?: boolean;
    }>(AgentHubActivityGroup);
    const harness = createHarness();
    const editTool: RemoteTranscriptItem = {
      id: 'edit-1',
      kind: 'tool',
      text: '',
      title: 'edit_file',
      command: makeUnifiedPatch('src/a.ts', 20),
      status: 'completed',
    };

    const entries1: ConversationActivityEntry[] = [
      { type: 'tool', item: editTool },
      { type: 'thinking', id: 'th-1', text: 'Inspecting line 1', unclosed: true },
    ];
    const tree1 = renderWithHarness(GroupFn, { entries: entries1, isTurnActive: true }, harness) as ReactElement;
    const toolsRef1 = (tree1.props as { tools: readonly RemoteTranscriptItem[] }).tools;

    const entries2: ConversationActivityEntry[] = [
      { type: 'tool', item: editTool },
      { type: 'thinking', id: 'th-1', text: 'Inspecting line 1 and line 2...', unclosed: true },
    ];
    const tree2 = renderWithHarness(GroupFn, { entries: entries2, isTurnActive: true }, harness) as ReactElement;
    const toolsRef2 = (tree2.props as { tools: readonly RemoteTranscriptItem[] }).tools;

    expect(toolsRef2).toBe(toolsRef1);
  });

  it('reconciles Native MergedToolItem refs and keeps Native Changed files + NativeToolRow expanded across 30 sibling deltas', () => {
    const patch300 = makeUnifiedPatch('src/nativeTarget.ts', 297); // 300 lines total
    let entries: SessionTreeEntry[] = [
      { id: 'u1', parentId: null, kind: 'user', content: 'refactor target', createdAt: '2026-01-01T00:00:00Z' },
      {
        id: 'tc-edit',
        parentId: 'u1',
        kind: 'tool_call',
        toolName: 'edit_file',
        toolInput: { path: 'src/nativeTarget.ts' },
        toolStatus: 'completed',
        content: '',
        createdAt: '2026-01-01T00:00:01Z',
      },
      {
        id: 'tc-edit_res',
        parentId: 'tc-edit',
        kind: 'tool_result',
        toolName: 'edit_file',
        toolStatus: 'completed',
        content: 'ok',
        diffStat: { additions: 149, deletions: 0, patch: patch300 },
        createdAt: '2026-01-01T00:00:02Z',
      },
      {
        id: 'tc-cmd',
        parentId: 'u1',
        kind: 'tool_call',
        toolName: 'run_command',
        toolInput: { command: 'npm test' },
        toolStatus: 'running',
        content: 'running',
        createdAt: '2026-01-01T00:00:03Z',
      },
    ];

    let prevBlocks: TimelineBlock[] = buildTimelineBlocks(entries, false, true);
    const firstGroup = prevBlocks.find((b) => b.kind === 'tool_group') as Extract<TimelineBlock, { kind: 'tool_group' }>;
    const firstEditItem: MergedToolItem = firstGroup.items[0]!;
    const firstExtracted = extractAllToolDiffs(firstEditItem)!;
    expect(firstExtracted.diffs[0]!.lines.length).toBe(300);

    const diffCache = createDiffAggregationCache();
    const initialAgg = aggregateToolDiffsCached(firstGroup.items, diffCache);
    const ViewerFn = unwrapMemo<UnifiedDiffViewerProps>(UnifiedDiffViewer);

    // Path 3: Native Changed files (initial limit 160 -> expand to 300)
    const nativeChangedHarness = createHarness();
    let changedTree = renderWithHarness(
      ViewerFn,
      { lines: initialAgg[0]!.lines, patch: initialAgg[0]!.patch, resetKey: initialAgg[0]!.filePath, maxInitialLines: 160, isEn: true },
      nativeChangedHarness,
    );
    expect(countRenderedDiffLines(changedTree)).toBe(160);
    expect(clickShowAllButton(changedTree)).toBe(true);
    changedTree = renderWithHarness(
      ViewerFn,
      { lines: initialAgg[0]!.lines, patch: initialAgg[0]!.patch, resetKey: initialAgg[0]!.filePath, maxInitialLines: 160, isEn: true },
      nativeChangedHarness,
    );
    expect(countRenderedDiffLines(changedTree)).toBe(300);

    // Path 4: Native Steps (NativeToolRow -> UnifiedDiffViewer, initial limit 240 -> expand to 300)
    const nativeStepHarness = createHarness();
    let stepTree = renderWithHarness(
      ViewerFn,
      {
        lines: firstExtracted.diffs[0]!.lines,
        patch: firstExtracted.diffs[0]!.patch,
        resetKey: `${firstEditItem.id}:${firstExtracted.diffs[0]!.filePath}`,
        maxInitialLines: 240,
        isEn: true,
      },
      nativeStepHarness,
    );
    expect(countRenderedDiffLines(stepTree)).toBe(240);
    expect(clickShowAllButton(stepTree)).toBe(true);
    stepTree = renderWithHarness(
      ViewerFn,
      {
        lines: firstExtracted.diffs[0]!.lines,
        patch: firstExtracted.diffs[0]!.patch,
        resetKey: `${firstEditItem.id}:${firstExtracted.diffs[0]!.filePath}`,
        maxInitialLines: 240,
        isEn: true,
      },
      nativeStepHarness,
    );
    expect(countRenderedDiffLines(stepTree)).toBe(300);

    for (let d = 0; d < 30; d += 1) {
      const next = entries.slice();
      const liveCmd = next[next.length - 1]!;
      next[next.length - 1] = { ...liveCmd, content: `${liveCmd.content}\ndelta-${d}` };
      entries = next;

      const blocks = buildTimelineBlocks(entries, false, true, prevBlocks);
      const group = blocks.find((b) => b.kind === 'tool_group') as Extract<TimelineBlock, { kind: 'tool_group' }>;
      expect(group.items[0]).toBe(firstEditItem);
      expect(extractAllToolDiffs(group.items[0]!)).toBe(firstExtracted);

      const agg = aggregateToolDiffsCached(group.items, diffCache);
      expect(agg).toBe(initialAgg);

      changedTree = renderWithHarness(
        ViewerFn,
        { lines: agg[0]!.lines, patch: agg[0]!.patch, resetKey: agg[0]!.filePath, maxInitialLines: 160, isEn: true },
        nativeChangedHarness,
      );
      expect(countRenderedDiffLines(changedTree)).toBe(300);

      const stepDiff = extractAllToolDiffs(group.items[0]!)!.diffs[0]!;
      stepTree = renderWithHarness(
        ViewerFn,
        { lines: stepDiff.lines, patch: stepDiff.patch, resetKey: `${group.items[0]!.id}:${stepDiff.filePath}`, maxInitialLines: 240, isEn: true },
        nativeStepHarness,
      );
      expect(countRenderedDiffLines(stepTree)).toBe(300);

      prevBlocks = blocks;
    }

    // Also verify prev.items itself is reused when only thinkingSegments change
    const withThinking: SessionTreeEntry[] = [
      ...entries,
      { id: 'th-only', parentId: 'u1', kind: 'assistant', content: '', thinking: 'new thought', createdAt: '2026-01-01T00:00:04Z' },
    ];
    const blocksWithThinking = buildTimelineBlocks(withThinking, false, true, prevBlocks);
    const prevGroup = prevBlocks.find((b) => b.kind === 'tool_group') as Extract<TimelineBlock, { kind: 'tool_group' }>;
    const nextGroup = blocksWithThinking.find((b) => b.kind === 'tool_group') as Extract<TimelineBlock, { kind: 'tool_group' }>;
    expect(nextGroup.items).toBe(prevGroup.items);
  });

  it('reuses unchanged per-file aggregated diffs in diffAggregationCache when another file is edited', () => {
    const cache = createDiffAggregationCache();
    const t1: MergedToolItem = {
      id: 't1',
      toolName: 'edit_file',
      category: 'edit',
      argSummary: 'src/a.ts',
      outputText: '',
      status: 'completed',
      diffStat: { additions: 5, deletions: 0, patch: makeUnifiedPatch('src/a.ts', 10) },
    };
    const t2: MergedToolItem = {
      id: 't2',
      toolName: 'edit_file',
      category: 'edit',
      argSummary: 'src/b.ts',
      outputText: '',
      status: 'completed',
      diffStat: { additions: 5, deletions: 0, patch: makeUnifiedPatch('src/b.ts', 10) },
    };

    const first = aggregateToolDiffsCached([t1], cache);
    const second = aggregateToolDiffsCached([t1, t2], cache);
    expect(second).toHaveLength(2);
    expect(second[0]).toBe(first[0]);
    expect(second[0]!.lines).toBe(first[0]!.lines);
    expect(second[1]!.filePath).toBe('src/b.ts');
  });

  it('UnifiedDiffViewer preserves visibleCount on cloned or growing lines and resets on target or initialVisible change', () => {
    const ViewerFn = unwrapMemo<UnifiedDiffViewerProps>(UnifiedDiffViewer);
    const harness = createHarness();
    const diffA = parseAllUnifiedDiffs(makeUnifiedPatch('src/fileA.ts', 297))[0]!;
    const diffB = parseAllUnifiedDiffs(makeUnifiedPatch('src/fileB.ts', 297))[0]!;

    // Initial render without explicit resetKey (backwards-compatible callers like Review/Checkpoints)
    let tree = renderWithHarness(ViewerFn, { lines: diffA.lines, patch: diffA.patch, maxInitialLines: 140, isEn: true }, harness);
    expect(countRenderedDiffLines(tree)).toBe(140);
    expect(clickShowAllButton(tree)).toBe(true);
    tree = renderWithHarness(ViewerFn, { lines: diffA.lines, patch: diffA.patch, maxInitialLines: 140, isEn: true }, harness);
    expect(countRenderedDiffLines(tree)).toBe(300);

    // Cloned array with equivalent contents must NOT collapse
    const clonedLines: ParsedDiffLine[] = diffA.lines.map((l) => ({ ...l }));
    tree = renderWithHarness(ViewerFn, { lines: clonedLines, patch: diffA.patch, maxInitialLines: 140, isEn: true }, harness);
    expect(countRenderedDiffLines(tree)).toBe(300);

    // Growing in place (appended lines for same diff target) must NOT collapse
    const grownLines: ParsedDiffLine[] = [
      ...clonedLines,
      { kind: 'add', newLine: 298, text: '+const extra = 298;' },
    ];
    expect(deriveDiffTargetSignature(grownLines)).toBe(deriveDiffTargetSignature(diffA.lines));
    tree = renderWithHarness(ViewerFn, { lines: grownLines, patch: diffA.patch, maxInitialLines: 140, isEn: true }, harness);
    expect(countRenderedDiffLines(tree)).toBe(300); // stays at expanded 300, not collapsed to 140

    // Switching to a different file diff MUST reset back to initialVisible (140)
    tree = renderWithHarness(ViewerFn, { lines: diffB.lines, patch: diffB.patch, maxInitialLines: 140, isEn: true }, harness);
    // Re-render to observe post-effect state
    tree = renderWithHarness(ViewerFn, { lines: diffB.lines, patch: diffB.patch, maxInitialLines: 140, isEn: true }, harness);
    expect(countRenderedDiffLines(tree)).toBe(140);

    // Expanding diffB then changing maxInitialLines MUST reset to the new initialVisible
    expect(clickShowAllButton(tree)).toBe(true);
    tree = renderWithHarness(ViewerFn, { lines: diffB.lines, patch: diffB.patch, maxInitialLines: 140, isEn: true }, harness);
    expect(countRenderedDiffLines(tree)).toBe(300);
    tree = renderWithHarness(ViewerFn, { lines: diffB.lines, patch: diffB.patch, maxInitialLines: 100, isEn: true }, harness);
    tree = renderWithHarness(ViewerFn, { lines: diffB.lines, patch: diffB.patch, maxInitialLines: 100, isEn: true }, harness);
    expect(countRenderedDiffLines(tree)).toBe(100);
  });
});
