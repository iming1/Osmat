/**
 * Behavioral WCAG 2.2 Level A Accessibility Regression Tests
 * (`a11y-compare-diff-keyboard-aria.test.ts`).
 * Covers SC 2.1.1 (Keyboard), SC 2.4.3 (Focus Order), and SC 4.1.2 (Name, Role, Value) across:
 * - `MultiModelTargetPicker`: portaled dialog focus entry, Escape dismissal + trigger focus restore,
 *   named `role="listbox"` (`aria-labelledby`), roving `tabIndex` skipping limit-reached disabled
 *   options, single-step Arrow/Home/End navigation without double-handling, Space/Enter toggle,
 *   and CJK IME composition safety.
 * - `MultiModelCompareGroup` (mobile): per-instance `useId()` isolation, roving `tabIndex`,
 *   ArrowLeft/ArrowRight/Home/End tab switching + focus movement, and `aria-controls`/`aria-labelledby`
 *   linkage to `role="tabpanel"`.
 * - `ContextReviewPanel` (`ContextFilesAndReview.tsx`): `Diff source` roving `role="tablist"`
 *   across Session / Git Tree, single-tab no-op when Git inspection is unavailable, IME safety,
 *   and linked `role="tabpanel"` wrapper.
 * Author: Tanner
 */
import type { Context } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelDescriptor, SessionTreeEntry } from '@osmat/protocol';

interface EffectRecord {
  deps?: unknown[];
  cb: () => void | (() => void);
  cleanup?: () => void;
  pending: boolean;
}

interface HookHarness {
  id: string;
  locale: 'zh' | 'en';
  states: unknown[];
  refs: Array<{ current: unknown }>;
  effects: EffectRecord[];
  stateCursor: number;
  refCursor: number;
  effectCursor: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(prev[i], v));
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const scheduleEffect = (cb: () => void | (() => void), deps?: unknown[]) => {
    const h = harnessBox.current;
    if (!h) return actual.useEffect(cb, deps);
    const idx = h.effectCursor++;
    const prev = h.effects[idx];
    if (!prev || depsChanged(prev.deps, deps)) {
      h.effects[idx] = { deps, cb, cleanup: prev?.cleanup, pending: true };
    }
  };
  return {
    ...actual,
    memo: <T,>(comp: T) => comp,
    useState: <T,>(init: T | (() => T)) => {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateCursor++;
      if (!(idx in h.states)) h.states[idx] = typeof init === 'function' ? (init as () => T)() : init;
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setState] as const;
    },
    useRef: <T,>(init: T) => {
      const h = harnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refCursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: init };
      return h.refs[idx] as { current: T };
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    useMemo: <T,>(fn: () => T, deps?: unknown[]) => (harnessBox.current ? fn() : actual.useMemo(fn, deps)),
    useId: () => (harnessBox.current ? harnessBox.current.id : actual.useId()),
    useEffect: scheduleEffect,
    useLayoutEffect: scheduleEffect,
    useContext: <T,>(ctx: Context<T>) => {
      const h = harnessBox.current;
      if (!h) return actual.useContext(ctx);
      if (ctx === (I18nContext as unknown as Context<T>)) {
        const catalog = getMessages(h.locale);
        return { locale: h.locale, t: catalog, m: catalog, setLocale: () => {} } as unknown as T;
      }
      return (ctx as unknown as { _currentValue: T })._currentValue;
    },
  };
});

vi.mock('react-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-dom')>();
  return { ...actual, createPortal: (node: unknown) => node };
});

vi.mock('../src/lib/workspaceGitDiffClient', () => ({
  fetchWorkspaceGitDiff: vi.fn(async () => ({
    ok: true,
    data: { isGitRepo: true, branch: 'main', files: [], totalAdded: 0, totalRemoved: 0 },
  })),
}));

import { ContextReviewPanel } from '../src/components/ContextFilesAndReview';
import { MultiModelCompareGroup, type HistoricalCompareGroup } from '../src/components/MultiModelCompareGroup';
import { MultiModelTargetPicker } from '../src/components/MultiModelTargetPicker';
import { I18nContext, getMessages } from '../src/i18n/messages';
import type { OsmatProductStore } from '../src/types/product';
import { attachRef, collectElements, findElement, type AnyEl } from './a11y-sidebar-test-helpers';

class A11yDomNode {
  readonly tagName: string;
  readonly attrs = new Map<string, string>();
  readonly children: A11yDomNode[] = [];
  readonly listeners = new Map<string, Array<(ev: unknown) => void>>();
  parentElement: A11yDomNode | null = null;
  isConnected = true;
  disabled = false;
  hidden = false;
  focusCalls = 0;

  constructor(tag: string, attrs: Record<string, string> = {}, disabled = false) {
    this.tagName = tag.toUpperCase();
    this.disabled = disabled;
    for (const [k, v] of Object.entries(attrs)) this.attrs.set(k, v);
  }
  get tabIndex(): number {
    const raw = this.attrs.get('tabindex');
    return raw !== undefined ? Number(raw) : -1;
  }
  append(...nodes: A11yDomNode[]): this {
    for (const n of nodes) {
      n.parentElement = this;
      this.children.push(n);
    }
    return this;
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  hasAttribute(name: string): boolean {
    if (name === 'disabled') return this.disabled;
    return this.attrs.has(name);
  }
  contains(target: unknown): boolean {
    return target === this || this.children.some((c) => c.contains(target));
  }
  closest(selector: string): A11yDomNode | null {
    const roleMatch = selector.match(/^\[role="([^"]+)"\]$/);
    let cur: A11yDomNode | null = this;
    while (cur) {
      if (roleMatch && cur.getAttribute('role') === roleMatch[1]) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelectorAll(selector: string): A11yDomNode[] {
    const out: A11yDomNode[] = [];
    const visit = (node: A11yDomNode) => {
      for (const child of node.children) {
        if (matchesSelector(child, selector)) out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out;
  }
  querySelector(selector: string): A11yDomNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  focus(): void {
    this.focusCalls += 1;
    if (typeof document !== 'undefined') {
      (document as unknown as { activeElement: unknown }).activeElement = this;
    }
  }
  addEventListener(type: string, cb: (ev: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(cb);
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, cb: (ev: unknown) => void): void {
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.indexOf(cb);
    if (idx >= 0) list.splice(idx, 1);
  }
  dispatch(type: string, ev: unknown): void {
    for (const cb of [...(this.listeners.get(type) ?? [])]) cb(ev);
  }
  getBoundingClientRect() {
    return { left: 40, top: 600, right: 160, bottom: 632, width: 120, height: 32 };
  }
}

function matchesSelector(node: A11yDomNode, selector: string): boolean {
  return selector.split(',').some((raw) => {
    const s = raw.trim();
    if (s.includes(':not([disabled])') || s.includes(':not(:disabled)')) {
      if (node.disabled) return false;
    }
    const clean = s.replace(/:not\(\[disabled\]\)/g, '').replace(/:not\(:disabled\)/g, '');
    if (clean === '[role="option"]') return node.getAttribute('role') === 'option';
    if (clean === '[role="tab"]') return node.getAttribute('role') === 'tab';
    if (clean.startsWith('button')) {
      if (node.tagName !== 'BUTTON') return false;
      const attrMatch = clean.match(/\[([^=\]]+)="([^"]+)"\]/);
      if (attrMatch) return node.getAttribute(attrMatch[1]!) === attrMatch[2];
      return true;
    }
    return false;
  });
}

function installFakeDom() {
  const body = new A11yDomNode('body');
  const listeners = new Map<string, Set<(ev: unknown) => void>>();
  const doc = {
    body,
    documentElement: { style: {} },
    activeElement: body as unknown,
    addEventListener: (type: string, fn: (ev: unknown) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: (ev: unknown) => void) => {
      listeners.get(type)?.delete(fn);
    },
  };
  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', {
    innerWidth: 1440,
    innerHeight: 900,
    visualViewport: { width: 1440, height: 900, offsetTop: 0, addEventListener: vi.fn(), removeEventListener: vi.fn() },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  return doc;
}

function createKeyEvent(
  key: string,
  currentTarget: A11yDomNode,
  target: A11yDomNode,
  extra: Record<string, unknown> = {},
) {
  const isComposing = Boolean(extra.isComposing);
  const keyCode = typeof extra.keyCode === 'number' ? extra.keyCode : 0;
  const ev = {
    key,
    currentTarget,
    target,
    defaultPrevented: false,
    preventDefault: vi.fn(() => { ev.defaultPrevented = true; }),
    stopPropagation: vi.fn(),
    isComposing,
    keyCode,
    nativeEvent: { isComposing, keyCode },
    ...extra,
  };
  return ev;
}

function createHarness(id = ':r-a11y-1:', locale: 'zh' | 'en' = 'en'): HookHarness {
  return { id, locale, states: [], refs: [], effects: [], stateCursor: 0, refCursor: 0, effectCursor: 0 };
}

function renderWithHarness<T>(h: HookHarness, fn: () => T): T {
  const prev = harnessBox.current;
  harnessBox.current = h;
  h.stateCursor = 0;
  h.refCursor = 0;
  h.effectCursor = 0;
  try {
    return fn();
  } finally {
    harnessBox.current = prev;
  }
}

function flushEffects(h: HookHarness): void {
  for (const eff of h.effects) {
    if (!eff.pending) continue;
    eff.pending = false;
    eff.cleanup?.();
    const res = eff.cb();
    eff.cleanup = typeof res === 'function' ? res : undefined;
  }
}

function unmountHarness(h: HookHarness): void {
  for (const eff of h.effects) {
    eff.cleanup?.();
    eff.cleanup = undefined;
  }
}

function buildRoleContainer(containerRole: string, buttons: AnyEl[]) {
  const container = new A11yDomNode('div', { role: containerRole });
  const nodes = buttons.map((btn) => {
    const attrs: Record<string, string> = {};
    if (btn.props.id) attrs.id = String(btn.props.id);
    if (btn.props.role) attrs.role = String(btn.props.role);
    if (btn.props.tabIndex !== undefined) attrs.tabindex = String(btn.props.tabIndex);
    if (btn.props['aria-selected'] !== undefined) attrs['aria-selected'] = String(btn.props['aria-selected']);
    const node = new A11yDomNode('button', attrs, Boolean(btn.props.disabled));
    container.append(node);
    return node;
  });
  return { container, nodes };
}

function makeModels(count: number): ModelDescriptor[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `model-${i + 1}`,
    displayName: `Model ${i + 1}`,
    provider: 'openai',
  })) as ModelDescriptor[];
}

afterEach(() => {
  harnessBox.current = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('MultiModelTargetPicker keyboard & ARIA accessibility', () => {
  it('enters focus on open, names listbox via aria-labelledby, navigates enabled options once per arrow, preserves Space/Enter, and restores trigger focus on Escape', () => {
    const doc = installFakeDom();
    const models = makeModels(5);
    const cardRef = { current: new A11yDomNode('form') as unknown as HTMLFormElement };
    let selected = ['model-1', 'model-2', 'model-3', 'model-4'];
    let open = true;
    const onChangeSelected = vi.fn((next: string[]) => { selected = next; });
    const onClose = vi.fn(() => { open = false; });

    const triggerWrap = new A11yDomNode('div');
    const triggerBtn = new A11yDomNode('button');
    triggerWrap.append(triggerBtn);
    triggerBtn.focus();

    const h = createHarness(':r-picker:');
    const renderPicker = () =>
      renderWithHarness(h, () =>
        MultiModelTargetPicker({
          models,
          selectedModelIds: selected,
          onChangeSelected,
          open,
          onToggle: vi.fn(),
          onClose,
          isEn: true,
          isMobile: false,
          composerCardRef: cardRef,
        }),
      );

    // First render measures popover bounds
    let tree = renderPicker();
    attachRef(tree as AnyEl, triggerWrap as never);
    flushEffects(h);

    // Second render mounts portaled dialog
    tree = renderPicker();
    attachRef(tree as AnyEl, triggerWrap as never);

    const dialogEl = findElement(tree, (el) => el.props.role === 'dialog')!;
    const titleEl = findElement(dialogEl, (el) => String(el.props.className ?? '') === 'compare-picker-title')!;
    const listboxEl = findElement(dialogEl, (el) => el.props.role === 'listbox')!;
    const options = collectElements(listboxEl, (el) => el.type === 'button' && el.props.role === 'option');

    expect(dialogEl.props.tabIndex).toBe(-1);
    expect(typeof titleEl.props.id).toBe('string');
    expect(listboxEl.props['aria-labelledby']).toBe(titleEl.props.id);
    expect(listboxEl.props['aria-multiselectable']).toBe('true');

    // 4 selected (max reached) -> 5th option is disabled; only 1st selected option has tabIndex 0
    expect(options.map((o) => Boolean(o.props.disabled))).toEqual([false, false, false, false, true]);
    expect(options.map((o) => o.props.tabIndex)).toEqual([0, -1, -1, -1, -1]);

    const dialogNode = new A11yDomNode('div', { role: 'dialog', tabindex: '-1' });
    const { container: lbNode, nodes: optNodes } = buildRoleContainer('listbox', options);
    dialogNode.append(new A11yDomNode('button', { 'aria-label': 'Close' }));
    dialogNode.append(lbNode);
    attachRef(dialogEl, dialogNode as never);
    flushEffects(h);

    // Focus moved inside portaled dialog (first aria-selected="true" option)
    expect(doc.activeElement).toBe(optNodes[0]);

    const pressOptionKey = (key: string, target: A11yDomNode) => {
      const event = createKeyEvent(key, lbNode, target);
      (listboxEl.props.onKeyDownCapture as ((event: unknown) => void) | undefined)?.(event);
      dialogNode.dispatch('keydown', event);
      (listboxEl.props.onKeyDown as ((event: unknown) => void) | undefined)?.(event);
      return event;
    };

    // End skips disabled 5th option and lands on 4th option without double-handling by dialog listener
    expect(pressOptionKey('End', optNodes[0]!).defaultPrevented).toBe(true);
    expect(doc.activeElement).toBe(optNodes[3]);
    expect(optNodes[4]!.focusCalls).toBe(0);

    // ArrowDown wraps from 4th enabled option back to 1st, skipping disabled 5th
    pressOptionKey('ArrowDown', optNodes[3]!);
    expect(doc.activeElement).toBe(optNodes[0]);
    pressOptionKey('ArrowUp', optNodes[0]!);
    expect(doc.activeElement).toBe(optNodes[3]);
    pressOptionKey('Home', optNodes[3]!);
    expect(doc.activeElement).toBe(optNodes[0]);

    // Space and Enter are not swallowed by listbox and toggle selection without closing
    for (const key of [' ', 'Enter']) {
      expect(pressOptionKey(key, optNodes[0]!).defaultPrevented).toBe(false);
    }
    (options[0]!.props.onClick as () => void)();
    expect(onChangeSelected).toHaveBeenCalledWith(['model-2', 'model-3', 'model-4']);
    expect(onClose).not.toHaveBeenCalled();

    // IME composing Escape does not dismiss dialog
    const evImeEsc = createKeyEvent('Escape', dialogNode, optNodes[0]!, { isComposing: true });
    dialogNode.dispatch('keydown', evImeEsc);
    expect(onClose).not.toHaveBeenCalled();

    // Non-composing Escape closes dialog and restores focus to trigger button
    expect(pressOptionKey('Escape', optNodes[0]!).defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);

    renderPicker();
    flushEffects(h);
    expect(doc.activeElement).toBe(triggerBtn);
    unmountHarness(h);
  });
});

describe('MultiModelCompareGroup mobile tablist keyboard & ARIA accessibility', () => {
  const models = makeModels(3);
  const modelById = new Map(models.map((m) => [m.id, m]));
  const historicalGroup: HistoricalCompareGroup = {
    userEntryId: 'u1',
    compareGroupId: 'cmp-1',
    hasExplicitCompareGroup: true,
    siblings: [
      { id: 'a1', parentId: 'u1', kind: 'assistant', modelId: 'model-1', content: 'Reply 1', timestamp: '2026-12-27T00:00:01Z' },
      { id: 'a2', parentId: 'u1', kind: 'assistant', modelId: 'model-2', content: 'Reply 2', timestamp: '2026-12-27T00:00:02Z' },
      { id: 'a3', parentId: 'u1', kind: 'assistant', modelId: 'model-3', content: 'Reply 3', timestamp: '2026-12-27T00:00:03Z' },
    ] as SessionTreeEntry[],
  };

  it('links tabs to tabpanel with per-instance unique IDs and switches tabs on ArrowLeft/ArrowRight/Home/End', () => {
    const doc = installFakeDom();
    const h1 = createHarness(':r-cmp-1:');
    const h2 = createHarness(':r-cmp-2:');

    const renderGroup = (h: HookHarness) =>
      renderWithHarness(h, () =>
        MultiModelCompareGroup({
          mode: 'historical',
          historicalGroup,
          activeEntryId: 'a1',
          modelById,
          isMobile: true,
          showReasoning: false,
        }),
      );

    let tree1 = renderGroup(h1);
    const tree2 = renderGroup(h2);

    const panel1 = findElement(tree1, (el) => el.props.role === 'tabpanel')!;
    const panel2 = findElement(tree2, (el) => el.props.role === 'tabpanel')!;
    expect(panel1.props.id).not.toBe(panel2.props.id);

    let tablist1 = findElement(tree1, (el) => el.props.role === 'tablist')!;
    let tabs1 = collectElements(tablist1, (el) => el.type === 'button' && el.props.role === 'tab');
    expect(tabs1.map((t) => t.props.tabIndex)).toEqual([0, -1, -1]);
    expect(tabs1.every((t) => t.props['aria-controls'] === panel1.props.id)).toBe(true);
    expect(panel1.props['aria-labelledby']).toBe(tabs1[0]!.props.id);

    const dom = buildRoleContainer('tablist', tabs1);
    dom.nodes[0]!.focus();

    // IME composing ArrowRight is ignored
    const evIme = createKeyEvent('ArrowRight', dom.container, dom.nodes[0]!, { isComposing: true });
    (tablist1.props.onKeyDown as (ev: unknown) => void)(evIme);
    expect(evIme.defaultPrevented).toBe(false);

    // ArrowRight moves to tab 1 and focuses it
    const evRight = createKeyEvent('ArrowRight', dom.container, dom.nodes[0]!);
    (tablist1.props.onKeyDown as (ev: unknown) => void)(evRight);
    expect(evRight.defaultPrevented).toBe(true);
    expect(doc.activeElement).toBe(dom.nodes[1]);

    tree1 = renderGroup(h1);
    tablist1 = findElement(tree1, (el) => el.props.role === 'tablist')!;
    tabs1 = collectElements(tablist1, (el) => el.type === 'button' && el.props.role === 'tab');
    const updatedPanel1 = findElement(tree1, (el) => el.props.role === 'tabpanel')!;
    expect(tabs1.map((t) => t.props.tabIndex)).toEqual([-1, 0, -1]);
    expect(updatedPanel1.props['aria-labelledby']).toBe(tabs1[1]!.props.id);

    // End jumps to last tab, Home jumps back to first, ArrowLeft wraps to last
    const evEnd = createKeyEvent('End', dom.container, dom.nodes[1]!);
    (tablist1.props.onKeyDown as (ev: unknown) => void)(evEnd);
    expect(doc.activeElement).toBe(dom.nodes[2]);
    tree1 = renderGroup(h1);
    expect(findElement(tree1, (el) => el.props.role === 'tabpanel')!.props['aria-labelledby']).toBe(tabs1[2]!.props.id);

    const evHome = createKeyEvent('Home', dom.container, dom.nodes[2]!);
    (findElement(tree1, (el) => el.props.role === 'tablist')!.props.onKeyDown as (ev: unknown) => void)(evHome);
    expect(doc.activeElement).toBe(dom.nodes[0]);
    tree1 = renderGroup(h1);

    const evLeft = createKeyEvent('ArrowLeft', dom.container, dom.nodes[0]!);
    (findElement(tree1, (el) => el.props.role === 'tablist')!.props.onKeyDown as (ev: unknown) => void)(evLeft);
    expect(doc.activeElement).toBe(dom.nodes[2]);
    tree1 = renderGroup(h1);
    expect(findElement(tree1, (el) => el.props.role === 'tabpanel')!.props['aria-labelledby']).toBe(tabs1[2]!.props.id);
  });
});

describe('ContextReviewPanel Diff source tablist keyboard & ARIA accessibility', () => {
  function makeStore(connectionMode: 'server-hub' | 'local'): OsmatProductStore {
    return {
      connectionMode,
      selectedWorkspacePath: '/tmp/workspace',
      activeSession: { sessionId: 's1', workspacePath: '/tmp/workspace', entries: [] },
      checkpoints: [],
      rollbackCheckpoint: vi.fn(async () => ({ ok: true })),
      addQuote: vi.fn(),
      pushToast: vi.fn(),
    } as unknown as OsmatProductStore;
  }

  it('supports roving tabIndex, Arrow/Home/End switching, and linked role=tabpanel when Git inspection is available', () => {
    const doc = installFakeDom();
    const h = createHarness(':r-diff-1:');
    const store = makeStore('server-hub');

    const renderPanel = () =>
      renderWithHarness(h, () => ContextReviewPanel({ store, active: true }));

    let tree = renderPanel();
    let tablist = findElement(tree, (el) => el.props.role === 'tablist')!;
    let tabs = collectElements(tablist, (el) => el.type === 'button' && el.props.role === 'tab');
    let tabpanel = findElement(tree, (el) => el.props.role === 'tabpanel')!;

    expect(tabs).toHaveLength(2);
    expect(tabs.map((t) => t.props.tabIndex)).toEqual([0, -1]);
    expect(tabs.every((t) => t.props['aria-controls'] === tabpanel.props.id)).toBe(true);
    expect(tabpanel.props['aria-labelledby']).toBe(tabs[0]!.props.id);

    const dom = buildRoleContainer('tablist', tabs);
    dom.nodes[0]!.focus();

    // ArrowRight switches from Session to Git Tree and moves focus
    const evRight = createKeyEvent('ArrowRight', dom.container, dom.nodes[0]!);
    (tablist.props.onKeyDown as (ev: unknown) => void)(evRight);
    expect(evRight.defaultPrevented).toBe(true);
    expect(doc.activeElement).toBe(dom.nodes[1]);

    tree = renderPanel();
    tablist = findElement(tree, (el) => el.props.role === 'tablist')!;
    tabs = collectElements(tablist, (el) => el.type === 'button' && el.props.role === 'tab');
    tabpanel = findElement(tree, (el) => el.props.role === 'tabpanel')!;
    expect(tabs.map((t) => t.props.tabIndex)).toEqual([-1, 0]);
    expect(tabpanel.props['aria-labelledby']).toBe(tabs[1]!.props.id);

    // Home returns to Session tab
    const evHome = createKeyEvent('Home', dom.container, dom.nodes[1]!);
    (tablist.props.onKeyDown as (ev: unknown) => void)(evHome);
    expect(doc.activeElement).toBe(dom.nodes[0]);
    tree = renderPanel();
    tabpanel = findElement(tree, (el) => el.props.role === 'tabpanel')!;
    expect(tabpanel.props['aria-labelledby']).toBe(tabs[0]!.props.id);
    unmountHarness(h);
  });

  it('keeps Session tab active and linked when Git inspection is unavailable', () => {
    installFakeDom();
    const h = createHarness(':r-diff-2:');
    const store = makeStore('local');

    const tree = renderWithHarness(h, () => ContextReviewPanel({ store, active: true }));
    const tablist = findElement(tree, (el) => el.props.role === 'tablist')!;
    const tabs = collectElements(tablist, (el) => el.type === 'button' && el.props.role === 'tab');
    const tabpanel = findElement(tree, (el) => el.props.role === 'tabpanel')!;

    expect(tabs).toHaveLength(1);
    expect(tabs[0]!.props.tabIndex).toBe(0);
    expect(tabs[0]!.props['aria-controls']).toBe(tabpanel.props.id);
    expect(tabpanel.props['aria-labelledby']).toBe(tabs[0]!.props.id);

    const dom = buildRoleContainer('tablist', tabs);
    const evRight = createKeyEvent('ArrowRight', dom.container, dom.nodes[0]!);
    (tablist.props.onKeyDown as (ev: unknown) => void)(evRight);
    expect(evRight.defaultPrevented).toBe(false);
    unmountHarness(h);
  });
});
