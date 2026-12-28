/**
 * Osmat — Bounded Tool Output Tail Window, Live Inner Tail-Follow & Capped Find Marks
 * Regression Suite (`streaming-tool-output.test.ts`).
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: () => void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
}

let activeHarness: HookHarness | null = null;
function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = activeHarness;
      if (!h) return actual.useState(initial);
      const idx = h.cursor++;
      if (!(idx in h.states)) h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setState] as const;
    },
    useRef<T>(initial: T) {
      const h = activeHarness;
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useCallback(fn, deps ?? []);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.memos[idx] = { value: fn, deps };
        return fn;
      }
      return prev.value as T;
    },
    useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useLayoutEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useMemo(factory, deps ?? []);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        h.memos[idx] = { value, deps };
        return value;
      }
      return prev.value as T;
    },
  };
});

import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nProvider } from '../src/i18n/messages';
import { AgentHubToolCard } from '../src/components/AgentHubToolCard';
import { ScrollableCodeRegion } from '../src/components/ScrollableCodeRegion';
import { ToolGroupCard, type MergedToolItem } from '../src/components/TimelineToolGroupCard';
import { ToolCodeSection } from '../src/components/ToolActivitySummary';
import { buildRemoteTimelineFindIndex } from '../src/lib/remoteChatFind';
import { DETAIL_CLICK_SELECTOR, shouldPauseFollowForClick } from '../src/utils/chatViewportStage';
import { readScrollPosition, resetScrollMapCacheForTest } from '../src/utils/experienceContinuity';
import {
  buildTimelineFindIndex,
  locateActiveFindMark,
  scrollFindMarkIntoHost,
  stepFindMatchIndex,
} from '../src/utils/timelineFindIndex';
import {
  clearProgrammaticInnerScroll,
  collectBoundedFindRanges,
  DEFAULT_TOOL_OUTPUT_TAIL_LINES,
  isProgrammaticInnerScroll,
  markProgrammaticInnerScroll,
  MAX_TOOL_OUTPUT_FIND_MARKS,
  resolveAnchorForFindMatch,
  resolveVisibleLinesForFindMatch,
  sliceToolOutputTail,
  sliceToolOutputWindow,
  stepAnchorEarlier,
  TOOL_OUTPUT_REVEAL_BATCH_LINES,
} from '../src/utils/toolOutputWindow';
import { useOsmatChatViewportStage } from '../src/utils/useChatViewportStage';

function buildLines(count: number, template = (n: number) => `line ${n}: ok`): string {
  const out: string[] = [];
  for (let i = 1; i <= count; i += 1) out.push(template(i));
  return `${out.join('\n')}\n`;
}

describe('toolOutputWindow pure slicing and bounded find', () => {
  it('slices trailing lines without losing exact bytes and reports hidden counts accurately', () => {
    expect(sliceToolOutputTail('')).toEqual({
      visibleText: '',
      hiddenLineCount: 0,
      totalLineCount: 0,
      startOffset: 0,
      isTruncated: false,
    });

    const exact = buildLines(DEFAULT_TOOL_OUTPUT_TAIL_LINES);
    const exactSlice = sliceToolOutputTail(exact);
    expect(exactSlice.isTruncated).toBe(false);
    expect(exactSlice.hiddenLineCount).toBe(0);
    expect(exactSlice.totalLineCount).toBe(DEFAULT_TOOL_OUTPUT_TAIL_LINES);
    expect(exactSlice.visibleText).toBe(exact);

    const stream = buildLines(2401);
    const tail = sliceToolOutputTail(stream);
    expect(tail.isTruncated).toBe(true);
    expect(tail.totalLineCount).toBe(2401);
    expect(tail.hiddenLineCount).toBe(2101);
    expect(tail.visibleText.startsWith('line 2102: ok\n')).toBe(true);
    expect(tail.visibleText.endsWith('line 2401: ok\n')).toBe(true);

    const expanded = sliceToolOutputTail(stream, DEFAULT_TOOL_OUTPUT_TAIL_LINES + TOOL_OUTPUT_REVEAL_BATCH_LINES);
    expect(expanded.hiddenLineCount).toBe(1801);
    expect(expanded.visibleText.startsWith('line 1802: ok\n')).toBe(true);
  });

  it('freezes the earliest visible line and keeps the window bounded when paused while new lines append', () => {
    const base300 = buildLines(DEFAULT_TOOL_OUTPUT_TAIL_LINES);
    const initial = sliceToolOutputWindow(base300, DEFAULT_TOOL_OUTPUT_TAIL_LINES, null);
    expect(initial.startOffset).toBe(0);
    expect(initial.visibleText.startsWith('line 1: ok\n')).toBe(true);
    expect(initial.trailingHiddenLineCount).toBe(0);

    // Pause at startOffset = 0, then append to 301, 310, and 650 lines.
    for (const total of [301, 310, 650]) {
      const grown = buildLines(total);
      const frozen = sliceToolOutputWindow(grown, DEFAULT_TOOL_OUTPUT_TAIL_LINES, initial.startOffset);
      expect(frozen.startOffset).toBe(0);
      expect(frozen.hiddenLineCount).toBe(0);
      expect(frozen.trailingHiddenLineCount).toBe(total - DEFAULT_TOOL_OUTPUT_TAIL_LINES);
      expect(frozen.totalLineCount).toBe(total);
      expect(frozen.isTruncated).toBe(true);
      expect(frozen.visibleText.startsWith('line 1: ok\n')).toBe(true);
      expect(frozen.visibleText.endsWith('line 300: ok\n')).toBe(true);
      expect(frozen.visibleText).not.toContain('line 301: ok');
    }

    // Mid-stream pause at line 201 (500 lines total), append to 550 lines.
    const base500 = buildLines(500);
    const midTail = sliceToolOutputWindow(base500, DEFAULT_TOOL_OUTPUT_TAIL_LINES, null);
    expect(midTail.visibleText.startsWith('line 201: ok\n')).toBe(true);

    const grown550 = buildLines(550);
    const midFrozen = sliceToolOutputWindow(grown550, DEFAULT_TOOL_OUTPUT_TAIL_LINES, midTail.startOffset);
    expect(midFrozen.hiddenLineCount).toBe(200);
    expect(midFrozen.trailingHiddenLineCount).toBe(50);
    expect(midFrozen.visibleText.startsWith('line 201: ok\n')).toBe(true);
    expect(midFrozen.visibleText.endsWith('line 500: ok\n')).toBe(true);

    // Stepping earlier while paused prepends earlier lines without shifting the end line.
    const stepped = stepAnchorEarlier(grown550, midFrozen.startOffset, 100);
    expect(stepped.addedLines).toBe(100);
    const expandedFrozen = sliceToolOutputWindow(
      grown550,
      DEFAULT_TOOL_OUTPUT_TAIL_LINES + stepped.addedLines,
      stepped.startOffset,
    );
    expect(expandedFrozen.hiddenLineCount).toBe(100);
    expect(expandedFrozen.trailingHiddenLineCount).toBe(50);
    expect(expandedFrozen.visibleText.startsWith('line 101: ok\n')).toBe(true);
    expect(expandedFrozen.visibleText.endsWith('line 500: ok\n')).toBe(true);

    // Resuming (anchor = null) immediately follows the latest tail.
    const resumed = sliceToolOutputWindow(grown550, DEFAULT_TOOL_OUTPUT_TAIL_LINES, null);
    expect(resumed.trailingHiddenLineCount).toBe(0);
    expect(resumed.visibleText.startsWith('line 251: ok\n')).toBe(true);
    expect(resumed.visibleText.endsWith('line 550: ok\n')).toBe(true);

    // Find-in-Chat on a paused window steps earlier or anchors to the jumped trailing window.
    const findText = buildLines(550, (n) => (n === 50 || n === 520 ? `line ${n}: TARGET` : `line ${n}: ok`));
    const findAnchor = findText.indexOf('line 201: ok\n');
    const pausedFindWin = sliceToolOutputWindow(findText, DEFAULT_TOOL_OUTPUT_TAIL_LINES, findAnchor);
    expect(pausedFindWin.trailingHiddenLineCount).toBe(50);
    const toEarlier = resolveAnchorForFindMatch(findText, 'TARGET', pausedFindWin, DEFAULT_TOOL_OUTPUT_TAIL_LINES, 0, 100);
    expect(toEarlier.changed).toBe(true);
    expect(toEarlier.nextStartOffset).toBe(0);
    const toTrailing = resolveAnchorForFindMatch(findText, 'TARGET', pausedFindWin, DEFAULT_TOOL_OUTPUT_TAIL_LINES, 1, 100);
    expect(toTrailing.changed).toBe(true);
    expect(toTrailing.nextStartOffset).toBe(findText.indexOf('line 251: ok\n'));
    // Out-of-range target index does not jump.
    expect(resolveAnchorForFindMatch(findText, 'TARGET', pausedFindWin, DEFAULT_TOOL_OUTPUT_TAIL_LINES, 9, 100).changed).toBe(false);

    // Pause at 1–300 of 450 -> jump to match on line 450 (window 151–450) -> append to 500 stays frozen on 151–450.
    const find450 = buildLines(450, (n) => (n === 450 ? 'line 450: END_HIT' : `line ${n}: ok`));
    const paused1To300 = sliceToolOutputWindow(find450, DEFAULT_TOOL_OUTPUT_TAIL_LINES, 0);
    const jumped = resolveAnchorForFindMatch(find450, 'END_HIT', paused1To300, DEFAULT_TOOL_OUTPUT_TAIL_LINES, 0);
    expect(jumped).toEqual({
      nextStartOffset: find450.indexOf('line 151: ok\n'),
      nextVisibleLines: DEFAULT_TOOL_OUTPUT_TAIL_LINES,
      changed: true,
    });
    const find500 = `${find450}${Array.from({ length: 50 }, (_, i) => `line ${451 + i}: ok\n`).join('')}`;
    const afterAppend = sliceToolOutputWindow(find500, jumped.nextVisibleLines, jumped.nextStartOffset);
    expect(afterAppend.visibleText.startsWith('line 151: ok\n')).toBe(true);
    expect(afterAppend.visibleText.endsWith('line 450: END_HIT\n')).toBe(true);
    expect(afterAppend.trailingHiddenLineCount).toBe(50);

    // Invalid (non-line-boundary) anchor safely falls back to tail slicing.
    const fallback = sliceToolOutputWindow(grown550, DEFAULT_TOOL_OUTPUT_TAIL_LINES, midTail.startOffset + 2);
    expect(fallback.trailingHiddenLineCount).toBe(0);
    expect(fallback.visibleText.endsWith('line 550: ok\n')).toBe(true);
  });

  it('caps Find-in-Chat match ranges at MAX_TOOL_OUTPUT_FIND_MARKS', () => {
    const dense = buildLines(400, (n) => `line ${n}: error foo error`);
    const bounded = collectBoundedFindRanges(dense, 'error');
    expect(bounded.ranges.length).toBe(MAX_TOOL_OUTPUT_FIND_MARKS);
    expect(bounded.truncated).toBe(true);

    const none = collectBoundedFindRanges(dense, 'missing-token');
    expect(none.ranges.length).toBe(0);
    expect(none.truncated).toBe(false);
  });

  it('auto-expands visibleLines in batches when Find-in-Chat activates a match in hidden earlier lines', () => {
    const text = buildLines(950, (n) => (n === 120 ? 'line 120: NEEDLE failure' : `line ${n}: ok`));
    const unchanged = resolveVisibleLinesForFindMatch(text, 'missing', DEFAULT_TOOL_OUTPUT_TAIL_LINES, 0);
    expect(unchanged).toBe(DEFAULT_TOOL_OUTPUT_TAIL_LINES);

    const expanded = resolveVisibleLinesForFindMatch(text, 'NEEDLE', DEFAULT_TOOL_OUTPUT_TAIL_LINES, 0);
    expect(expanded).toBe(900);
    const revealed = sliceToolOutputTail(text, expanded);
    expect(revealed.visibleText).toContain('line 120: NEEDLE failure');
  });

  it('tracks programmatic inner scroll marks with expiry and user-override clearing', () => {
    const el = { scrollTop: 1200, scrollHeight: 1460, clientHeight: 260 } as unknown as Element;
    expect(isProgrammaticInnerScroll(el, 100)).toBe(false);

    markProgrammaticInnerScroll(el, 1200, 100);
    expect(isProgrammaticInnerScroll(el, 150)).toBe(true);

    // User scrolling away from expectedScrollTop invalidates the programmatic mark.
    (el as unknown as { scrollTop: number }).scrollTop = 900;
    expect(isProgrammaticInnerScroll(el, 150)).toBe(false);

    // Explicit clear on wheel/touch/pointer/keyboard invalidates immediately.
    (el as unknown as { scrollTop: number }).scrollTop = 1200;
    markProgrammaticInnerScroll(el, 1200, 200);
    clearProgrammaticInnerScroll(el);
    expect(isProgrammaticInnerScroll(el, 210)).toBe(false);

    // Expired marks return false.
    markProgrammaticInnerScroll(el, 1200, 300);
    expect(isProgrammaticInnerScroll(el, 600)).toBe(false);
  });
});

describe('Programmatic inner tail-follow isolation from outer chat viewport stage', () => {
  const originalCSS = (globalThis as { CSS?: unknown }).CSS;
  const originalElement = (globalThis as { Element?: unknown }).Element;

  afterEach(() => {
    activeHarness = null;
    resetScrollMapCacheForTest();
    if (originalCSS === undefined) delete (globalThis as { CSS?: unknown }).CSS;
    else (globalThis as { CSS?: unknown }).CSS = originalCSS;
    if (originalElement === undefined) delete (globalThis as { Element?: unknown }).Element;
    else (globalThis as { Element?: unknown }).Element = originalElement;
  });

  it('ignores programmatic inner tail scrolls in readDetailsScroll while still pausing on genuine user scroll', () => {
    (globalThis as { CSS?: unknown }).CSS = { escape: (v: string) => v };
    class MockOutputEl {
      constructor(
        public scrollHeight: number,
        public clientHeight: number,
        public scrollTop: number,
      ) {}
      closest(selector: string) {
        return selector.includes('.ah-tool-card') ? this : null;
      }
    }
    (globalThis as { Element?: unknown }).Element = MockOutputEl;

    const listeners: Array<{ type: string; fn: (e: Event) => void; capture: boolean }> = [];
    let scrollHeight = 2000;
    let scrollTop = 1100;
    const host = {
      clientHeight: 900,
      clientWidth: 1000,
      offsetWidth: 1000,
      get scrollHeight() { return scrollHeight; },
      set scrollHeight(v: number) { scrollHeight = v; },
      get scrollTop() { return scrollTop; },
      set scrollTop(v: number) {
        scrollTop = Math.max(0, Math.min(v, Math.max(0, scrollHeight - 900)));
      },
      style: { overflowAnchor: '', setProperty: () => {} },
      getBoundingClientRect: () => ({ top: 0, bottom: 900, height: 900 }),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: (type: string, fn: (e: Event) => void, opts?: boolean | AddEventListenerOptions) => {
        listeners.push({ type, fn, capture: typeof opts === 'boolean' ? opts : Boolean(opts?.capture) });
      },
      removeEventListener: (type: string, fn: (e: Event) => void, opts?: boolean | EventListenerOptions) => {
        const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
        const idx = listeners.findIndex((l) => l.type === type && l.fn === fn && l.capture === capture);
        if (idx >= 0) listeners.splice(idx, 1);
      },
      dispatchCapture(type: string, target: unknown) {
        const evt = { target } as unknown as Event;
        for (const l of listeners) if (l.type === type && l.capture) l.fn(evt);
      },
    };

    const harness: HookHarness = { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
    const scope = 'ah:runner::streaming-tool';
    const render = (contentVersion: number) => {
      activeHarness = harness;
      harness.cursor = 0;
      harness.pendingEffects = [];
      try {
        useOsmatChatViewportStage({
          getScrollHost: () => host as unknown as HTMLElement,
          sessionScopeKey: scope,
          hasItems: true,
          isLoading: false,
          contentVersion,
        });
        for (const eff of harness.pendingEffects) {
          const prev = harness.effects[eff.index];
          if (!prev || depsChanged(prev.deps, eff.deps)) {
            prev?.cleanup?.();
            const cleanup = eff.create();
            harness.effects[eff.index] = { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
          }
        }
      } finally {
        activeHarness = null;
      }
    };

    render(1);
    const outputEl = new MockOutputEl(1800, 260, 1540);
    markProgrammaticInnerScroll(outputEl as unknown as Element, 1540);
    host.dispatchCapture('scroll', outputEl);
    expect(readScrollPosition(scope)).toBeNull();

    // Outer timeline still follows new content.
    host.scrollHeight = 2300;
    render(2);
    expect(host.scrollTop).toBe(1400);

    // Genuine user scroll inside .ah-output-pre pauses outer follow.
    clearProgrammaticInnerScroll(outputEl as unknown as Element);
    outputEl.scrollTop = 1200;
    host.dispatchCapture('scroll', outputEl);
    expect(readScrollPosition(scope)).toBe(1400);
    host.scrollHeight = 2600;
    render(3);
    expect(host.scrollTop).toBe(1400);

    for (const eff of harness.effects) eff?.cleanup?.();
  });

  it('registers .ah-tool-output-reveal-btn in DETAIL_CLICK_SELECTOR without pausing on jump-to-latest', () => {
    expect(DETAIL_CLICK_SELECTOR).toContain('.ah-tool-output-reveal-btn');
    const makeBtn = (cls: string) => ({
      closest: (sel: string) => (sel.split(',').some((s) => s.trim() === `.${cls}`) ? ({} as Element) : null),
    });
    expect(shouldPauseFollowForClick(makeBtn('ah-tool-output-reveal-btn'))).toBe(true);
    expect(shouldPauseFollowForClick(makeBtn('ah-tool-output-jump-btn'))).toBe(false);
  });
});

describe('Dual-track ToolCodeSection rendering parity (Remote & Native)', () => {
  it('renders bounded tail slice, tabular hidden count, reveal button, and capped find marks on Remote & Native cards', () => {
    const longOutput = buildLines(700, (n) => `line ${n}: error check error`);

    const remoteHtml = renderToStaticMarkup(
      createElement(AgentHubToolCard, {
        item: {
          id: 'r-1',
          kind: 'tool',
          title: 'Run: npm test',
          command: 'npm test',
          output: longOutput,
          text: '',
          status: 'running',
        } as never,
        isEn: true,
        defaultOpen: true,
        findQuery: 'error',
      }),
    );
    expect(remoteHtml).toContain('400 earlier lines hidden');
    expect(remoteHtml).toContain('ah-tool-output-meta tabular');
    expect(remoteHtml).toContain('ah-tool-output-reveal-btn');
    expect(remoteHtml).toContain('Show 300 earlier');
    expect(remoteHtml).not.toContain('line 1: error check error');
    expect(remoteHtml).toContain('line 700:');
    const remoteMarks = remoteHtml.match(/class="chat-find-mark"/g) ?? [];
    expect(remoteMarks.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_FIND_MARKS);

    const nativeItem: MergedToolItem = {
      id: 'n-1',
      toolName: 'run_command',
      category: 'command',
      argSummary: 'npm test',
      rawInput: { command: 'npm test' },
      outputText: longOutput,
      status: 'running',
    };
    const nativeHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(ToolGroupCard, {
          blockId: 'tg-1',
          items: [nativeItem],
          defaultExpanded: true,
          unwrapSingle: true,
          findQuery: 'error',
          revealTarget: { token: 1, toolItemId: 'n-1', inThinking: false },
          onQuote: () => {},
        }),
      ),
    );
    expect(nativeHtml).toContain('已折叠更早 400 行');
    expect(nativeHtml).toContain('ah-tool-output-reveal-btn');
    expect(nativeHtml).toContain('展开更早 300 行');
    const nativeMarks = nativeHtml.match(/class="chat-find-mark"/g) ?? [];
    expect(nativeMarks.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_FIND_MARKS);
  });

  it('preserves full raw text for Quote/Copy even when output is tail-windowed', () => {
    const longOutput = buildLines(500, (n) => `line ${n}: payload`);
    const quoted: Array<{ label: string; text: string }> = [];
    const ToolComp = (AgentHubToolCard as unknown as { type: (p: Record<string, unknown>) => ReactElement }).type;
    activeHarness = { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
    let tree: ReactElement;
    try {
      tree = ToolComp({
        item: {
          id: 'r-copy',
          kind: 'tool',
          title: 'Run: echo',
          output: longOutput,
          text: '',
          status: 'completed',
        },
        isEn: true,
        defaultOpen: true,
        onQuote: (label: string, text: string) => quoted.push({ label, text }),
      });
    } finally {
      activeHarness = null;
    }
    const findQuoteBtn = (node: unknown): ((...args: unknown[]) => void) | null => {
      if (!node || typeof node !== 'object') return null;
      const el = node as { type?: unknown; props?: { children?: unknown; onClick?: (...args: unknown[]) => void } };
      if (el.type === 'button' && el.props?.onClick) {
        const text = JSON.stringify(el.props.children ?? '');
        if (text.includes('Quote')) return el.props.onClick;
      }
      const children = el.props?.children;
      if (Array.isArray(children)) {
        for (const c of children) {
          const hit = findQuoteBtn(c);
          if (hit) return hit;
        }
      } else if (children) {
        return findQuoteBtn(children);
      }
      return null;
    };
    const onQuoteClick = findQuoteBtn(tree);
    expect(onQuoteClick).not.toBeNull();
    onQuoteClick?.();
    expect(quoted.length).toBe(1);
    expect(quoted[0]?.text).toContain('line 1: payload\n');
  });

  it('keeps ScrollableCodeRegion ref forwarding and ToolCodeSection accessibility attributes intact', () => {
    const refObj = { current: null };
    const preHtml = renderToStaticMarkup(
      createElement(ScrollableCodeRegion, { ref: refObj, className: 'ah-output-pre mono', 'aria-label': 'Output' }, 'ok'),
    );
    expect(preHtml).toContain('role="region"');
    expect(preHtml).toContain('tabindex="0"');
    expect(preHtml).toContain('aria-label="Output"');

    const shortHtml = renderToStaticMarkup(
      createElement(ToolCodeSection, { label: 'Output', text: 'hello\nworld', output: true, isLive: true, isEn: true }),
    );
    expect(shortHtml).toContain('role="region"');
    expect(shortHtml).toContain('tabindex="0"');
    expect(shortHtml).not.toContain('ah-tool-output-reveal-btn');
  });

  it('keeps single-line 201st match highlightable and locatable on Next/Prev across Remote & Native cards within the 200-mark cap', () => {
    const singleLine201 = 'needle '.repeat(201);

    const parseMarksFromHtml = (html: string) => {
      const attrs: Array<string | null> = [];
      const re = /<mark\b([^>]*)class="chat-find-mark"([^>]*)>/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(html)) !== null) {
        const joined = `${m[1] ?? ''} ${m[2] ?? ''}`;
        const occ = /data-find-occurrence="([^"]*)"/.exec(joined)?.[1] ?? null;
        attrs.push(occ);
      }
      return attrs.map((occ, idx) => ({
        idx,
        occ,
        getAttribute: (name: string) => (name === 'data-find-occurrence' ? occ : null),
        closest: () => null,
      }));
    };

    const makeRootForTool = (toolId: string, marks: ReturnType<typeof parseMarksFromHtml>) =>
      ({
        querySelector: (sel: string) =>
          sel === `[data-message-id="tool:${toolId}"]` ? { querySelectorAll: () => marks } : null,
      }) as unknown as HTMLElement;

    // 1. Remote card: single-line 201 matches (no hidden lines to expand)
    const remoteItem = {
      id: 'r-201',
      kind: 'tool' as const,
      title: 'Run: echo',
      command: 'echo ok',
      output: singleLine201,
      text: '',
      status: 'completed' as const,
    };
    const remoteIndex = buildRemoteTimelineFindIndex(
      [{ blocks: [{ kind: 'activity', key: 'act-201', entries: [{ type: 'tool', item: remoteItem }] }] }],
      'needle',
      { showReasoning: false, showToolActivity: true },
    );
    expect(remoteIndex.totalCount).toBe(201);

    // Step Next from 200th (index 199) -> 201st (index 200), Prev -> 199, Next from 200 -> wraps to 0, Prev from 0 -> wraps to 200
    const idx201 = stepFindMatchIndex(199, remoteIndex.totalCount, 1);
    expect(idx201).toBe(200);
    expect(stepFindMatchIndex(idx201, remoteIndex.totalCount, -1)).toBe(199);
    expect(stepFindMatchIndex(idx201, remoteIndex.totalCount, 1)).toBe(0);
    expect(stepFindMatchIndex(0, remoteIndex.totalCount, -1)).toBe(200);

    for (const targetIdx of [0, 199, 200]) {
      const match = remoteIndex.matches[targetIdx]!;
      const html = renderToStaticMarkup(
        createElement(AgentHubToolCard, {
          item: remoteItem as never,
          isEn: true,
          defaultOpen: true,
          findQuery: 'needle',
          revealToken: targetIdx + 1,
          revealMatchIndex: match.localOccurrenceIndex,
        }),
      );
      const marks = parseMarksFromHtml(html);
      expect(marks.length).toBeGreaterThan(0);
      expect(marks.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_FIND_MARKS);
      const located = locateActiveFindMark(makeRootForTool('r-201', marks), match) as unknown as { occ: string | null } | null;
      expect(located).not.toBeNull();
      expect(located?.occ).toBe(String(targetIdx));
    }

    // 2. Native card: preceding matches in header/command + single-line 201 matches in output (203 total)
    const nativeItem: MergedToolItem = {
      id: 'n-201',
      toolName: 'run_command',
      category: 'command',
      argSummary: 'needle',
      rawInput: { command: 'needle' },
      outputText: singleLine201,
      status: 'completed',
    };
    const nativeIndex = buildTimelineFindIndex(
      [{ kind: 'tool_group', id: 'tg-201', items: [nativeItem] }],
      'needle',
      false,
    );
    expect(nativeIndex.totalCount).toBe(203);

    const lastNativeIdx = stepFindMatchIndex(0, nativeIndex.totalCount, -1);
    expect(lastNativeIdx).toBe(202);
    const prevFromLast = stepFindMatchIndex(lastNativeIdx, nativeIndex.totalCount, -1);
    expect(prevFromLast).toBe(201);

    for (const targetIdx of [0, 1, 2, prevFromLast, lastNativeIdx]) {
      const match = nativeIndex.matches[targetIdx]!;
      const html = renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale: 'en', setLocale: () => {} },
          createElement(ToolGroupCard, {
            blockId: 'tg-201',
            items: [nativeItem],
            defaultExpanded: true,
            unwrapSingle: true,
            findQuery: 'needle',
            revealTarget: {
              token: targetIdx + 1,
              toolItemId: 'n-201',
              inThinking: false,
              localOccurrenceIndex: match.localOccurrenceIndex,
            },
            onQuote: () => {},
          }),
        ),
      );
      const marks = parseMarksFromHtml(html);
      // 1 preview + 1 command + <= 200 bounded output marks
      expect(marks.length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_FIND_MARKS + 2);
      const located = locateActiveFindMark(makeRootForTool('n-201', marks), match);
      expect(located).not.toBeNull();
      if (targetIdx >= 2) {
        expect((located as unknown as { occ: string | null }).occ).toBe(String(targetIdx));
      }
    }
  });

  it('centers active find marks inside scrollable .ah-output-pre before centering the outer timeline host', () => {
    const inner = {
      clientHeight: 200,
      scrollHeight: 1000,
      scrollTop: 0,
      getBoundingClientRect: () => ({ top: 100, height: 200 }),
    };
    const mark = {
      closest: (sel: string) => (sel.includes('.ah-output-pre') ? inner : null),
      getBoundingClientRect: () => ({ top: 100 + 620 - inner.scrollTop, height: 20, width: 40 }),
    } as unknown as HTMLElement;
    const host = {
      clientHeight: 600,
      scrollHeight: 2000,
      scrollTop: 0,
      getBoundingClientRect: () => ({ top: 0, height: 600 }),
    } as unknown as HTMLElement;

    expect(scrollFindMarkIntoHost(mark, host, 1)).toBe(true);
    expect(inner.scrollTop).toBe(530);
    expect(isProgrammaticInnerScroll(inner as unknown as Element)).toBe(true);
    expect(host.scrollTop).toBe(0);
  });

  it('preserves earliest visible line identity in ToolCodeSection when paused and resumes latest tail on Jump to latest', () => {
    const harness: HookHarness = { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
    const preEl = { scrollTop: 0, scrollHeight: 1200, clientHeight: 260 };

    const findNode = (
      node: unknown,
      predicate: (el: { type?: unknown; props?: Record<string, unknown> }) => boolean,
    ): { type?: unknown; props?: Record<string, unknown> } | null => {
      if (!node || typeof node !== 'object') return null;
      const el = node as { type?: unknown; props?: Record<string, unknown> };
      if (predicate(el)) return el;
      const children = el.props?.children;
      if (Array.isArray(children)) {
        for (const c of children) {
          const hit = findNode(c, predicate);
          if (hit) return hit;
        }
      } else if (children) {
        return findNode(children, predicate);
      }
      return null;
    };

    const renderSection = (
      text: string,
      opts?: { isLive?: boolean; findQuery?: string; revealToken?: number; revealMatchIndex?: number },
    ) => {
      activeHarness = harness;
      harness.cursor = 0;
      harness.pendingEffects = [];
      let tree: ReactElement;
      try {
        tree = ToolCodeSection({
          label: 'Output',
          text,
          output: true,
          isLive: opts?.isLive ?? true,
          isEn: true,
          findQuery: opts?.findQuery,
          revealToken: opts?.revealToken,
          revealMatchIndex: opts?.revealMatchIndex,
        });
        if (harness.refs[0]) harness.refs[0].current = preEl;
        for (const eff of harness.pendingEffects) {
          const prev = harness.effects[eff.index];
          if (!prev || depsChanged(prev.deps, eff.deps)) {
            prev?.cleanup?.();
            const cleanup = eff.create();
            harness.effects[eff.index] = { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
          }
        }
      } finally {
        activeHarness = null;
      }
      return tree;
    };

    const flattenText = (node: unknown): string => {
      if (typeof node === 'string') return node;
      if (Array.isArray(node)) return node.map(flattenText).join('');
      if (node && typeof node === 'object') return flattenText((node as { props?: { children?: unknown } }).props?.children);
      return '';
    };
    const readVisibleText = (tree: ReactElement): string =>
      flattenText(findNode(tree, (el) => el.type === ScrollableCodeRegion)?.props?.children);

    // 1. Initial live render with 300 lines: pinned to bottom.
    const tree300 = renderSection(buildLines(300));
    expect(readVisibleText(tree300).startsWith('line 1: ok\n')).toBe(true);
    expect(preEl.scrollTop).toBe(940);

    // 2. User scrolls up to scrollTop = 0 and pauses tail-follow.
    const region300 = findNode(tree300, (el) => el.type === ScrollableCodeRegion);
    (region300?.props?.onWheel as (e: unknown) => void)?.({ deltaY: -40, currentTarget: preEl });
    preEl.scrollTop = 0;
    (region300?.props?.onScroll as (e: unknown) => void)?.({ currentTarget: preEl });

    // 3. Stream appends to 301, 310, and 450 lines while paused: line 1 stays visible and window remains bounded.
    const lines450 = buildLines(450, (n) => (n === 450 ? 'line 450: END_HIT' : `line ${n}: ok`));
    for (const sample of [buildLines(301), buildLines(310), lines450]) {
      const pausedTree = renderSection(sample);
      const text = readVisibleText(pausedTree);
      expect(text.startsWith('line 1: ok\n')).toBe(true);
      expect(text.endsWith('line 300: ok\n')).toBe(true);
      expect(text).not.toContain('line 301: ok');
      expect(preEl.scrollTop).toBe(0);
    }

    // 4. While paused on 1–300, Find-in-Chat navigates to line 450 -> window anchors at 151–450 and stays frozen on append to 500.
    const findOpts = { findQuery: 'END_HIT', revealToken: 1, revealMatchIndex: 0 };
    renderSection(lines450, findOpts);
    const jumped450 = renderSection(lines450, findOpts);
    expect(readVisibleText(jumped450).startsWith('line 151: ok\n')).toBe(true);
    expect(readVisibleText(jumped450).endsWith('line 450: END_HIT\n')).toBe(true);
    // Programmatic inner scroll to the bottom match does not unpause tailPaused.
    markProgrammaticInnerScroll(preEl as unknown as Element, 940);
    preEl.scrollTop = 940;
    (findNode(jumped450, (el) => el.type === ScrollableCodeRegion)?.props?.onScroll as (e: unknown) => void)?.({ currentTarget: preEl });

    const lines500 = `${lines450}${Array.from({ length: 50 }, (_, i) => `line ${451 + i}: ok\n`).join('')}`;
    const afterAppend500 = renderSection(lines500, findOpts);
    expect(readVisibleText(afterAppend500).startsWith('line 151: ok\n')).toBe(true);
    expect(readVisibleText(afterAppend500).endsWith('line 450: END_HIT\n')).toBe(true);

    // 5. Clicking "Jump to latest" resumes tail-following to 201–500 and pins scrollTop to bottom without re-pausing.
    const jumpBtn = findNode(afterAppend500, (el) => el.type === 'button' && el.props?.className === 'ah-tool-output-jump-btn');
    expect(jumpBtn).not.toBeNull();
    (jumpBtn?.props?.onClick as () => void)?.();
    const resumedTree = renderSection(lines500, findOpts);
    expect(readVisibleText(resumedTree).startsWith('line 201: ok\n')).toBe(true);
    expect(readVisibleText(resumedTree).endsWith('line 500: ok\n')).toBe(true);
    expect(preEl.scrollTop).toBe(940);
    expect(findNode(resumedTree, (el) => el.type === 'button' && el.props?.className === 'ah-tool-output-jump-btn')).toBeNull();

    const lines900 = `${lines500}${Array.from({ length: 400 }, (_, index) => `line ${501 + index}: ok\n`).join('')}`;
    renderSection(lines900, findOpts);
    expect(readVisibleText(renderSection(lines900, findOpts)).startsWith('line 601: ok\n')).toBe(true);
    const next = { ...findOpts, revealToken: 2 };
    renderSection(lines900, next);
    expect(readVisibleText(renderSection(lines900, next))).toContain('line 450: END_HIT');

    for (const eff of harness.effects) eff?.cleanup?.();
  });
});
