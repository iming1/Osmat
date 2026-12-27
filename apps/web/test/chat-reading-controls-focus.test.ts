/**
 * Regression suite for keyboard focus handoff and Escape containment across shared chat reading controls
 * (`TimelineFindBar`, `JumpToLatest`, `.msg-branch-pager`, `MessageMoreMenu`) on Native & Remote tracks.
 * Author: Tanner
 */
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ fn: () => void | (() => void); deps?: unknown[]; cleanup?: () => void }>;
  stateIdx: number;
  refIdx: number;
  memoIdx: number;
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
        prev?.cleanup?.();
        h.effects[idx] = { fn, deps };
      }
    },
    useLayoutEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useLayoutEffect(fn, deps);
      const idx = h.effectIdx++;
      const prev = h.effects[idx];
      if (!prev || !sameDeps(prev.deps, deps)) {
        prev?.cleanup?.();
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
import { OsmatRemoteTimeline } from '../src/components/OsmatRemoteTimeline';
import { TimelineFindBar } from '../src/components/TimelineFindBar';
import { TimelineFindController } from '../src/components/TimelineFindController';
import { MessageActionRow, MessageMoreMenu } from '../src/components/TimelineMessageActions';
import { useRemoteTimelineFind } from '../src/lib/remoteChatFind';
import type { BranchSiblingInfo } from '../src/state/productSessionTree';
import type { OsmatProductStore } from '../src/types/product';
import {
  clearPendingBranchPagerFocus,
  getPendingBranchPagerFocus,
  handoffJumpToLatestFocus,
  recordPendingBranchPagerFocus,
  restoreBranchPagerFocus,
} from '../src/utils/readingControlFocus';

function createHarness(): HookHarness {
  return { states: [], refs: [], memos: [], effects: [], stateIdx: 0, refIdx: 0, memoIdx: 0, effectIdx: 0 };
}

function renderWithHarness<P>(component: unknown, props: P, h: HookHarness): ReactNode {
  const fn = (component as { type?: (p: P) => ReactNode }).type ?? (component as (p: P) => ReactNode);
  h.stateIdx = 0;
  h.refIdx = 0;
  h.memoIdx = 0;
  h.effectIdx = 0;
  harnessBox.current = h;
  try {
    const tree = fn(props);
    for (const eff of h.effects) {
      if (!eff.cleanup) {
        const cleanup = eff.fn();
        eff.cleanup = typeof cleanup === 'function' ? cleanup : () => {};
      }
    }
    return tree;
  } finally {
    harnessBox.current = null;
  }
}

function unmountHarness(h: HookHarness): void {
  for (const eff of h.effects) eff.cleanup?.();
}

function collectElements(node: ReactNode, predicate: (el: ReactElement) => boolean, out: ReactElement[] = []): ReactElement[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, out);
    return out;
  }
  if (isValidElement(node)) {
    if (predicate(node)) out.push(node);
    const props = node.props as { children?: ReactNode };
    if (props.children !== undefined) collectElements(props.children, predicate, out);
  }
  return out;
}

interface MockFocusable {
  id: string;
  isConnected: boolean;
  disabled?: boolean;
  focusCalls: Array<FocusOptions | undefined>;
  focus: (opts?: FocusOptions) => void;
  closest?: (sel: string) => unknown;
  contains?: (node: unknown) => boolean;
}

function makeFocusable(id: string, opts: { isConnected?: boolean; disabled?: boolean; closest?: (sel: string) => unknown } = {}): MockFocusable {
  const focusCalls: Array<FocusOptions | undefined> = [];
  return {
    id,
    isConnected: opts.isConnected ?? true,
    disabled: opts.disabled,
    focusCalls,
    focus(focusOpts?: FocusOptions) {
      focusCalls.push(focusOpts);
    },
    closest: opts.closest,
  };
}

function installMockDocument(initialActive: unknown = null) {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const body = { tagName: 'BODY' };
  const documentElement = { tagName: 'HTML', style: { zoom: '' } };
  const doc = {
    body,
    documentElement,
    activeElement: initialActive,
    addEventListener(type: string, fn: (event: unknown) => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: (event: unknown) => void) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type: string, event: unknown) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn(event);
    },
  };
  const win = {
    innerWidth: 1440,
    innerHeight: 900,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', win);
  return { doc, win };
}

afterEach(() => {
  harnessBox.current = null;
  clearPendingBranchPagerFocus();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('TimelineFindBar focus handoff and Escape containment', () => {
  it('contains Escape on .timeline-find-bar container, guards IME, refocuses input on Clear, and restores prior focus with preventScroll', () => {
    const priorTrigger = makeFocusable('find-trigger');
    const fallbackLandmark = makeFocusable('timeline-landmark');
    const inputNode = makeFocusable('find-input');
    const { doc } = installMockDocument(priorTrigger);

    const onClear = vi.fn();
    const onClose = vi.fn();
    const onStep = vi.fn();
    const h = createHarness();
    const tree = renderWithHarness(
      TimelineFindBar,
      {
        query: 'needle',
        activeQuery: 'needle',
        currentIndex: 0,
        totalCount: 2,
        locale: 'en' as const,
        findLabel: 'Find in chat',
        clearLabel: 'Clear',
        closeLabel: 'Close',
        fallbackFocusRef: { current: fallbackLandmark as unknown as HTMLElement },
        onQueryChange: vi.fn(),
        onStep,
        onClear,
        onClose,
      },
      h,
    );

    const barEl = collectElements(tree, (el) => (el.props as { className?: string }).className === 'timeline-find-bar')[0]!;
    const inputEl = collectElements(tree, (el) => el.type === 'input')[0]!;
    const clearBtn = collectElements(tree, (el) => (el.props as { className?: string }).className === 'remote-search-clear')[0]!;
    expect(barEl).toBeDefined();
    expect(inputEl).toBeDefined();
    expect(clearBtn).toBeDefined();

    // Wire refs as React would on commit
    ((inputEl.props as { ref?: { current: unknown } }).ref)!.current = inputNode;
    ((barEl.props as { ref?: { current: unknown } }).ref)!.current = {
      contains: (node: unknown) => node === inputNode,
    };
    doc.activeElement = inputNode;

    // 1. Clear refocuses <input type="search"> with preventScroll: true
    (clearBtn.props as { onClick: () => void }).onClick();
    expect(onClear).toHaveBeenCalledTimes(1);
    expect(inputNode.focusCalls).toEqual([{ preventScroll: true }]);

    // 2. Enter / Shift+Enter on input step matches and respect IME
    const inputKeyDown = (inputEl.props as { onKeyDown: (e: Record<string, unknown>) => void }).onKeyDown;
    const imeEnter = { key: 'Enter', isComposing: true, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    inputKeyDown(imeEnter);
    expect(onStep).not.toHaveBeenCalled();
    expect(imeEnter.preventDefault).not.toHaveBeenCalled();

    const normalEnter = { key: 'Enter', shiftKey: true, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    inputKeyDown(normalEnter);
    expect(onStep).toHaveBeenCalledWith(-1);
    expect(normalEnter.preventDefault).toHaveBeenCalledTimes(1);

    // 3. Container Escape guards IME composition
    const barKeyDown = (barEl.props as { onKeyDown: (e: Record<string, unknown>) => void }).onKeyDown;
    const imeEsc = { key: 'Escape', keyCode: 229, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    barKeyDown(imeEsc);
    expect(onClose).not.toHaveBeenCalled();
    expect(imeEsc.preventDefault).not.toHaveBeenCalled();
    expect(imeEsc.stopPropagation).not.toHaveBeenCalled();

    // 4. Container Escape from any child prevents default, stops propagation, restores prior trigger with preventScroll, and closes
    const esc = { key: 'Escape', preventDefault: vi.fn(), stopPropagation: vi.fn() };
    barKeyDown(esc);
    expect(esc.preventDefault).toHaveBeenCalledTimes(1);
    expect(esc.stopPropagation).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(priorTrigger.focusCalls).toEqual([{ preventScroll: true }]);
    expect(fallbackLandmark.focusCalls).toHaveLength(0);

    unmountHarness(h);
  });

  it('falls back to connected timeline landmark when prior active element is absent or disconnected', () => {
    const disconnectedPrior = makeFocusable('stale-btn', { isConnected: false });
    const fallbackLandmark = makeFocusable('timeline-landmark');
    installMockDocument(disconnectedPrior);

    const onClose = vi.fn();
    const h = createHarness();
    const tree = renderWithHarness(
      TimelineFindBar,
      {
        query: '',
        activeQuery: '',
        currentIndex: 0,
        totalCount: 0,
        locale: 'zh' as const,
        findLabel: '查找',
        clearLabel: '清除',
        closeLabel: '关闭',
        fallbackFocusRef: { current: fallbackLandmark as unknown as HTMLElement },
        onQueryChange: vi.fn(),
        onStep: vi.fn(),
        onClear: vi.fn(),
        onClose,
      },
      h,
    );

    const closeBtn = collectElements(tree, (el) => el.type === 'button' && (el.props as { children?: unknown }).children === '关闭')[0]!;
    (closeBtn.props as { onClick: () => void }).onClick();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(disconnectedPrior.focusCalls).toHaveLength(0);
    expect(fallbackLandmark.focusCalls).toEqual([{ preventScroll: true }]);
    unmountHarness(h);
  });

  it('restores focus on external unmount only when focus stayed inside bar or dropped to body', () => {
    const priorTrigger = makeFocusable('prior');
    const externalComposer = makeFocusable('composer');
    const { doc } = installMockDocument(priorTrigger);

    // Case A: focus moved to external composer -> unmount must not steal focus
    const h1 = createHarness();
    const tree1 = renderWithHarness(
      TimelineFindBar,
      {
        query: '',
        activeQuery: '',
        currentIndex: 0,
        totalCount: 0,
        locale: 'en' as const,
        findLabel: 'Find',
        clearLabel: 'Clear',
        closeLabel: 'Close',
        onQueryChange: vi.fn(),
        onStep: vi.fn(),
        onClear: vi.fn(),
        onClose: vi.fn(),
      },
      h1,
    );
    const barEl1 = collectElements(tree1, (el) => (el.props as { className?: string }).className === 'timeline-find-bar')[0]!;
    ((barEl1.props as { ref?: { current: unknown } }).ref)!.current = { contains: () => false };
    doc.activeElement = externalComposer;
    unmountHarness(h1);
    expect(priorTrigger.focusCalls).toHaveLength(0);

    // Case B: focus dropped to document.body -> unmount restores prior trigger with preventScroll
    doc.activeElement = priorTrigger;
    const h2 = createHarness();
    renderWithHarness(
      TimelineFindBar,
      {
        query: '',
        activeQuery: '',
        currentIndex: 0,
        totalCount: 0,
        locale: 'en' as const,
        findLabel: 'Find',
        clearLabel: 'Clear',
        closeLabel: 'Close',
        onQueryChange: vi.fn(),
        onStep: vi.fn(),
        onClear: vi.fn(),
        onClose: vi.fn(),
      },
      h2,
    );
    doc.activeElement = doc.body;
    unmountHarness(h2);
    expect(priorTrigger.focusCalls).toEqual([{ preventScroll: true }]);
  });
});

describe('JumpToLatest focus handoff', () => {
  it('transfers focus with preventScroll to enabled composer textarea, or timeline landmark when composer is absent', () => {
    const jumpBtn = makeFocusable('jump-btn', {
      closest: (sel: string) => (sel === '.remote-scroll-bottom-btn' ? jumpBtn : null),
    });
    const composer = makeFocusable('composer-textarea');
    const timelineLandmark = makeFocusable('timeline-landmark');
    const { doc } = installMockDocument(jumpBtn);

    const stageWithComposer = {
      querySelector: (sel: string) => (sel.includes('textarea') ? composer : null),
    };
    const host1 = {
      closest: () => stageWithComposer,
      querySelector: () => timelineLandmark,
    } as unknown as HTMLElement;

    expect(handoffJumpToLatestFocus(host1, doc as unknown as Document)).toBe(true);
    expect(composer.focusCalls).toEqual([{ preventScroll: true }]);
    expect(timelineLandmark.focusCalls).toHaveLength(0);

    // When composer textarea is unavailable/disabled, fall back to timeline landmark
    const stageWithoutComposer = { querySelector: () => null };
    const host2 = {
      closest: () => stageWithoutComposer,
      querySelector: (sel: string) => (sel.includes('remote-timeline') ? timelineLandmark : null),
    } as unknown as HTMLElement;

    expect(handoffJumpToLatestFocus(host2, doc as unknown as Document)).toBe(true);
    expect(timelineLandmark.focusCalls).toEqual([{ preventScroll: true }]);

    // When focus is elsewhere, do not steal focus
    doc.activeElement = composer;
    expect(handoffJumpToLatestFocus(host2, doc as unknown as Document)).toBe(false);
    expect(timelineLandmark.focusCalls).toHaveLength(1);
  });
});

describe('MessageMoreMenu Escape containment and preventScroll focus restoration', () => {
  it('contains Escape on both menu onKeyDown and document listener with IME guard and preventScroll', () => {
    const triggerBtn = makeFocusable('more-trigger');
    const { doc } = installMockDocument(triggerBtn);
    const h = createHarness();

    // Render closed first, click trigger to open
    const closedTree = renderWithHarness(
      MessageMoreMenu,
      { isEn: true, align: 'start' as const, buttonClass: 'msg-action-btn', quote: vi.fn() },
      h,
    );
    const triggerEl = collectElements(closedTree, (el) => el.type === 'button')[0]!;
    ((triggerEl.props as { ref?: { current: unknown } }).ref)!.current = triggerBtn;
    (triggerEl.props as { onClick: (e: unknown) => void }).onClick({
      currentTarget: { getBoundingClientRect: () => ({ left: 100, right: 130, top: 200, bottom: 230 }) },
    });

    // Re-render open
    const openTree = renderWithHarness(
      MessageMoreMenu,
      { isEn: true, align: 'start' as const, buttonClass: 'msg-action-btn', quote: vi.fn() },
      h,
    );
    const menuEl = collectElements(openTree, (el) => (el.props as { className?: string }).className === 'msg-more-menu')[0]!;
    expect(menuEl).toBeDefined();

    // 1. IME Escape on menu onKeyDown is ignored
    const menuKeyDown = (menuEl.props as { onKeyDown: (e: Record<string, unknown>) => void }).onKeyDown;
    const imeEvent = { key: 'Escape', isComposing: true, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    menuKeyDown(imeEvent);
    expect(imeEvent.preventDefault).not.toHaveBeenCalled();
    expect(imeEvent.stopPropagation).not.toHaveBeenCalled();
    expect(triggerBtn.focusCalls).toHaveLength(0);

    // 2. Real Escape on menu onKeyDown prevents default, stops propagation, closes, and restores trigger with preventScroll
    const menuEsc = { key: 'Escape', preventDefault: vi.fn(), stopPropagation: vi.fn() };
    menuKeyDown(menuEsc);
    expect(menuEsc.preventDefault).toHaveBeenCalledTimes(1);
    expect(menuEsc.stopPropagation).toHaveBeenCalledTimes(1);
    expect(triggerBtn.focusCalls).toEqual([{ preventScroll: true }]);

    // 3. Document-level Escape listener also guards IME, calls preventDefault + stopPropagation, and uses preventScroll
    const docImeEsc = { key: 'Escape', keyCode: 229, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    doc.dispatch('keydown', docImeEsc);
    expect(docImeEsc.preventDefault).not.toHaveBeenCalled();

    const docEsc = { key: 'Escape', preventDefault: vi.fn(), stopPropagation: vi.fn() };
    doc.dispatch('keydown', docEsc);
    expect(docEsc.preventDefault).toHaveBeenCalledTimes(1);
    expect(docEsc.stopPropagation).toHaveBeenCalledTimes(1);
    expect(triggerBtn.focusCalls).toEqual([{ preventScroll: true }, { preventScroll: true }]);

    unmountHarness(h);
  });
});

describe('.msg-branch-pager focus preservation across branch switches', () => {
  it('records focused pager intent and restores same-direction or boundary-opposite pager button with preventScroll', () => {
    const prevBtnEl = makeFocusable('prev-btn');
    const { doc } = installMockDocument(prevBtnEl);
    const onSwitchBranch = vi.fn();
    const branchInfo: BranchSiblingInfo = {
      index: 1,
      total: 3,
      prevLeafId: 'leaf-1',
      nextLeafId: 'leaf-3',
      siblings: [
        { entryId: 'e1', leafId: 'leaf-1' },
        { entryId: 'e2', leafId: 'leaf-2' },
        { entryId: 'e3', leafId: 'leaf-3' },
      ],
    };

    const h = createHarness();
    const tree = renderWithHarness(
      MessageActionRow,
      {
        content: 'Branch 2 reply',
        quoteLabel: 'Model',
        entryId: 'e2',
        isEn: true,
        branchSiblingInfo: branchInfo,
        onSwitchBranch,
      },
      h,
    );
    const prevButton = collectElements(tree, (el) => (el.props as Record<string, unknown>)['data-branch-dir'] === 'prev')[0]!;
    expect(prevButton).toBeDefined();

    // Activate prev button while focused
    doc.activeElement = prevBtnEl;
    (prevButton.props as { onClick: (e: { currentTarget: unknown }) => void }).onClick({ currentTarget: prevBtnEl });
    expect(onSwitchBranch).toHaveBeenCalledWith('leaf-1', 'e2', 'e1');
    expect(getPendingBranchPagerFocus()).toEqual({ targetEntryId: 'e1', direction: 'prev' });

    // At 1/3 boundary on e1, prev is disabled so restoreBranchPagerFocus falls back to enabled next button
    const nextEnabledBtn = makeFocusable('e1-next');
    const mockRoot = {
      querySelector: (sel: string) => {
        if (sel === '[data-message-id="e1"]') {
          return {
            querySelector: (subSel: string) => (subSel.includes('data-branch-dir="next"') ? nextEnabledBtn : null),
          };
        }
        return null;
      },
    } as unknown as ParentNode;

    expect(restoreBranchPagerFocus(mockRoot)).toBe(true);
    expect(nextEnabledBtn.focusCalls).toEqual([{ preventScroll: true }]);
    expect(getPendingBranchPagerFocus()).toBeNull();

    // When same-direction button is enabled (e.g. middle branch 2/3), restores same direction
    recordPendingBranchPagerFocus({ targetEntryId: 'e2', direction: 'next' });
    const sameDirNextBtn = makeFocusable('e2-next');
    const mockMidRoot = {
      querySelector: (sel: string) => {
        if (sel === '[data-message-id="e2"]') {
          return {
            querySelector: (subSel: string) => (subSel.includes('data-branch-dir="next"') ? sameDirNextBtn : null),
          };
        }
        return null;
      },
    } as unknown as ParentNode;
    expect(restoreBranchPagerFocus(mockMidRoot)).toBe(true);
    expect(sameDirNextBtn.focusCalls).toEqual([{ preventScroll: true }]);

    // In compact mode (no inline pager button), falls back to .msg-more-wrap trigger button
    recordPendingBranchPagerFocus({ targetEntryId: 'u2', direction: 'prev' });
    const moreBtn = makeFocusable('u2-more');
    const mockCompactRoot = {
      querySelector: (sel: string) => {
        if (sel === '[data-message-id="u2"]') {
          return {
            querySelector: (subSel: string) => (subSel.includes('.msg-more-wrap button') ? moreBtn : null),
          };
        }
        return null;
      },
    } as unknown as ParentNode;
    expect(restoreBranchPagerFocus(mockCompactRoot)).toBe(true);
    expect(moreBtn.focusCalls).toEqual([{ preventScroll: true }]);

    unmountHarness(h);
  });
});

describe('Dual-track parity wiring (Native & Remote)', () => {
  it('wires fallbackFocusRef on TimelineFindController (native) and useRemoteTimelineFind (remote), and adds tabIndex=-1 to native .remote-timeline', () => {
    const timelineRef = { current: null as HTMLDivElement | null };
    const hNative = createHarness();
    const nativeFindTree = renderWithHarness(
      TimelineFindController,
      {
        visibleBlocks: [],
        showReasoning: false,
        storeFindQuery: '',
        sessionId: 's1',
        locale: 'en' as const,
        findLabel: 'Find',
        clearLabel: 'Clear',
        closeLabel: 'Close',
        timelineRef,
        hiddenEarlierCount: 0,
        getScrollContainer: () => null,
        jumpToMessage: () => false,
        keepAnchorPosition: () => {},
        notifyStreamingFrame: () => {},
        onExpandHistoryForMatch: () => {},
        onFindStateChange: () => {},
        onClose: () => {},
      },
      hNative,
    );
    const findBarEl = collectElements(nativeFindTree, (el) => el.type === TimelineFindBar)[0]!;
    expect((findBarEl.props as { fallbackFocusRef?: unknown }).fallbackFocusRef).toBe(timelineRef);
    unmountHarness(hNative);

    const stageInnerRef = { current: null as HTMLDivElement | null };
    const hRemote = createHarness();
    harnessBox.current = hRemote;
    const remoteFind = useRemoteTimelineFind({
      turns: [],
      findInChatOpen: true,
      findInChatQuery: '',
      showReasoning: false,
      showToolActivity: true,
      locale: 'en',
      findLabel: 'Find',
      clearLabel: 'Clear',
      closeLabel: 'Close',
      sessionScopeKey: 'ah:r1::h1',
      hiddenEarlierCount: 0,
      stageInnerRef,
      getScrollHost: () => null,
      viewportStage: {
        jumpToMessage: () => false,
        keepAnchorPosition: () => {},
        keepHistoryPosition: () => {},
        notifyStreamingFrame: () => {},
      },
      setWindowLimit: () => {},
    });
    harnessBox.current = null;
    expect(remoteFind.findBarProps.fallbackFocusRef).toBe(stageInnerRef);
    unmountHarness(hRemote);

    const entries: SessionTreeEntry[] = [
      { id: 'u1', parentId: null, timestamp: '2026-12-26T00:00:00Z', kind: 'user', harnessMode: 'auto', content: 'Hi' },
    ];
    const store = {
      activeSession: { sessionId: 's1', modelId: 'm1', entries, activeLeafId: 'u1', todos: [] } as unknown as PersistentChatSession,
      streamingRun: null,
      models: [{ id: 'm1', displayName: 'Model' }],
      findInChatOpen: false,
      findInChatQuery: '',
      addQuote: () => {},
    } as unknown as OsmatProductStore;
    const html = renderToStaticMarkup(createElement(OsmatRemoteTimeline, { store, isMobile: false }));
    expect(html).toContain('class="remote-timeline" tabindex="-1"');
  });
});
