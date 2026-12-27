/**
 * Osmat — Markdown Preview Live-Follow Pause & Intra-Message Sub-Block Anchor Tests.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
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
  };
});

import { I18nProvider } from '../src/i18n/messages';
import { MarkdownView } from '../src/components/MarkdownView';
import { shouldPauseFollowForClick } from '../src/utils/chatViewportStage';
import {
  readMessageAnchor,
  readScrollPosition,
  resetScrollMapCacheForTest,
  saveScrollPosition,
} from '../src/utils/experienceContinuity';
import { useOsmatChatViewportStage } from '../src/utils/useChatViewportStage';

class MockDomEl {
  constructor(
    public tag: string,
    public attrs: Record<string, string> = {},
    public parent?: MockDomEl,
  ) {}

  closest(selector: string): Element | null {
    const clauses = selector.split(',').map((s) => s.trim()).filter(Boolean);
    let cursor: MockDomEl | undefined = this;
    while (cursor) {
      for (const clause of clauses) {
        const attrMatch = /^([a-z]+)?\[([^\]=]+)(?:="([^"]*)")?\]$/i.exec(clause);
        if (attrMatch) {
          const [, tag, attr, val] = attrMatch;
          const tagOk = !tag || cursor.tag.toLowerCase() === tag.toLowerCase();
          const hasAttr = Object.prototype.hasOwnProperty.call(cursor.attrs, attr!);
          const valOk = val === undefined ? hasAttr : cursor.attrs[attr!] === val;
          if (tagOk && valOk) return cursor as unknown as Element;
        }
      }
      cursor = cursor.parent;
    }
    return null;
  }
}

interface MockSubBlockSpec {
  docTop: number;
  height: number;
}

interface MockCardWithBlocksSpec {
  id: string;
  docTop: number;
  height: number;
  blocks?: MockSubBlockSpec[];
}

function createMockHostWithSubBlocks(initial: {
  clientHeight: number;
  scrollHeight: number;
  scrollTop: number;
  cards: MockCardWithBlocksSpec[];
}) {
  let scrollHeight = initial.scrollHeight;
  let scrollTop = initial.scrollTop;
  let cards = initial.cards.map((c) => ({ ...c, blocks: c.blocks?.map((b) => ({ ...b })) }));
  const listeners: Array<{ type: string; fn: (e: Event) => void; capture: boolean }> = [];
  const timeline = { tagName: 'DIV' };

  const makeBlockEl = (block: MockSubBlockSpec) => ({
    offsetHeight: block.height,
    getBoundingClientRect: () => ({
      top: block.docTop - scrollTop,
      bottom: block.docTop - scrollTop + block.height,
      height: block.height,
    }),
  });

  const makeCardEl = (card: MockCardWithBlocksSpec) => ({
    dataset: { messageId: card.id },
    offsetHeight: card.height,
    getBoundingClientRect: () => ({
      top: card.docTop - scrollTop,
      bottom: card.docTop - scrollTop + card.height,
      height: card.height,
    }),
    querySelectorAll: (selector: string) =>
      selector === '.remote-md-content > *' ? (card.blocks ?? []).map(makeBlockEl) : [],
  });

  return {
    clientHeight: initial.clientHeight,
    clientWidth: 1000,
    offsetWidth: 1000,
    get scrollHeight() { return scrollHeight; },
    set scrollHeight(v: number) { scrollHeight = v; },
    get scrollTop() { return scrollTop; },
    set scrollTop(v: number) {
      const maxTop = Math.max(0, scrollHeight - initial.clientHeight);
      scrollTop = Math.max(0, Math.min(v, maxTop));
    },
    style: { overflowAnchor: '', setProperty: () => {} },
    getBoundingClientRect: () => ({ top: 0, bottom: initial.clientHeight, height: initial.clientHeight }),
    querySelector: (selector: string) => {
      if (selector === '.ah-stage-inner, .remote-timeline, .dovet-stream-body') return timeline;
      if (selector === '[data-message-id]') return cards[0] ? makeCardEl(cards[0]) : null;
      const m = /^\[data-message-id="(.+)"\]$/.exec(selector);
      if (m) {
        const found = cards.find((c) => c.id === m[1]);
        return found ? makeCardEl(found) : null;
      }
      return null;
    },
    querySelectorAll: (selector: string) => (selector === '[data-message-id]' ? cards.map(makeCardEl) : []),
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
      for (const l of listeners) {
        if (l.type === type && l.capture) l.fn(evt);
      }
    },
    dispatchScroll() {
      const evt = { target: null } as unknown as Event;
      for (const l of listeners) {
        if (l.type === 'scroll' && !l.capture) l.fn(evt);
      }
    },
    setCards(nextCards: MockCardWithBlocksSpec[]) {
      cards = nextCards.map((c) => ({ ...c, blocks: c.blocks?.map((b) => ({ ...b })) }));
    },
  };
}

function mountStage(getHost: () => ReturnType<typeof createMockHostWithSubBlocks>, sessionScopeKey: string) {
  const harness: HookHarness = { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
  const getScrollHost = () => getHost() as unknown as HTMLElement;
  let contentVersion = 1;

  const render = (overrides?: Partial<{ contentVersion: number }>) => {
    if (overrides?.contentVersion !== undefined) contentVersion = overrides.contentVersion;
    activeHarness = harness;
    harness.cursor = 0;
    harness.pendingEffects = [];
    try {
      const result = useOsmatChatViewportStage({
        getScrollHost,
        sessionScopeKey,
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
      return result;
    } finally {
      activeHarness = null;
    }
  };

  const unmount = () => {
    for (const eff of harness.effects) eff?.cleanup?.();
  };

  return { render, unmount };
}

describe('@osmat/web Markdown preview pause & intra-message sub-block anchoring', () => {
  const originalCSS = (globalThis as { CSS?: unknown }).CSS;
  const originalElement = (globalThis as { Element?: unknown }).Element;
  const originalResizeObserver = (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
  const originalWindow = (globalThis as { window?: unknown }).window;

  afterEach(() => {
    activeHarness = null;
    resetScrollMapCacheForTest();
    if (originalCSS === undefined) delete (globalThis as { CSS?: unknown }).CSS;
    else (globalThis as { CSS?: unknown }).CSS = originalCSS;
    if (originalElement === undefined) delete (globalThis as { Element?: unknown }).Element;
    else (globalThis as { Element?: unknown }).Element = originalElement;
    if (originalResizeObserver === undefined) delete (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
    else (globalThis as { ResizeObserver?: unknown }).ResizeObserver = originalResizeObserver;
    if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = originalWindow;
  });

  it('marks only the Preview toggle button with data-code-preview-toggle while keeping Wrap unmarked', () => {
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(MarkdownView, {
          content: '```html\n<div>Hello Preview</div>\n```',
          isStreaming: false,
        }),
      ),
    );
    const buttons = [...html.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/g)].map((m) => m[0]);
    const previewBtn = buttons.find((b) => b.includes('data-code-preview-toggle="true"'));
    const wrapBtn = buttons.find((b) => b.includes('aria-pressed="false"') && !b.includes('data-code-preview-toggle'));
    expect(previewBtn).toBeDefined();
    expect(previewBtn).toContain('aria-pressed="false"');
    expect(previewBtn).toContain('data-code-preview-toggle="true"');
    expect(wrapBtn).toBeDefined();
    expect(wrapBtn).toContain('aria-pressed="false"');
    expect(wrapBtn).not.toContain('data-code-preview-toggle');
  });

  it('pauses live follow on Preview toggle click (nested span & keyboard) while keeping Wrap live follow', () => {
    const previewButton = new MockDomEl('button', {
      'aria-pressed': 'false',
      'data-code-preview-toggle': 'true',
    });
    const previewSpan = new MockDomEl('span', {}, previewButton);
    const wrapButton = new MockDomEl('button', { 'aria-pressed': 'false' });

    expect(shouldPauseFollowForClick(previewButton)).toBe(true);
    expect(shouldPauseFollowForClick(previewSpan)).toBe(true);
    expect(shouldPauseFollowForClick(wrapButton)).toBe(false);

    (globalThis as { CSS?: unknown }).CSS = { escape: (v: string) => v };
    (globalThis as { Element?: unknown }).Element = MockDomEl;

    // Preview click pauses follow during active streaming.
    const previewScope = 'remote:preview-pause';
    const previewHost = createMockHostWithSubBlocks({
      clientHeight: 900,
      scrollHeight: 1900,
      scrollTop: 1000,
      cards: [{ id: 'm_1', docTop: 1100, height: 800 }],
    });
    const previewMounted = mountStage(() => previewHost, previewScope);
    previewMounted.render();
    previewHost.dispatchCapture('click', previewSpan);
    expect(readScrollPosition(previewScope)).toBe(1000);
    previewHost.scrollHeight = 2830;
    previewMounted.render({ contentVersion: 2 });
    expect(previewHost.scrollTop).toBe(1000);
    previewMounted.unmount();

    // Wrap click preserves live follow during active streaming.
    const wrapScope = 'remote:wrap-follow';
    const wrapHost = createMockHostWithSubBlocks({
      clientHeight: 900,
      scrollHeight: 1900,
      scrollTop: 1000,
      cards: [{ id: 'm_1', docTop: 1100, height: 800 }],
    });
    const wrapMounted = mountStage(() => wrapHost, wrapScope);
    wrapMounted.render();
    wrapHost.dispatchCapture('click', wrapButton);
    expect(readScrollPosition(wrapScope)).toBeNull();
    wrapHost.scrollHeight = 2830;
    wrapMounted.render({ contentVersion: 2 });
    expect(wrapHost.scrollTop).toBe(1930);
    wrapMounted.unmount();
  });

  it('hydrates legacy anchors without blockIndex, preserves valid blockIndex/blockOffset, and strips invalid sub-block fields', () => {
    const store = new Map<string, string>([
      [
        'osmat.v25.scroll-positions',
        JSON.stringify({
          'legacy:scope': { top: 320, anchor: { id: 'm1', offset: -20 } },
          'valid:zero': { top: 420, anchor: { id: 'm2', offset: -420, blockIndex: 0, blockOffset: 12 } },
          'valid:sub': { top: 600, anchor: { id: 'm3', offset: -600, blockIndex: 3, blockOffset: -8 } },
          'invalid:neg': { top: 500, anchor: { id: 'm4', offset: 0, blockIndex: -1, blockOffset: 10 } },
          'invalid:float': { top: 510, anchor: { id: 'm5', offset: 4, blockIndex: 1.5, blockOffset: 10 } },
          'invalid:no-block-offset': { top: 520, anchor: { id: 'm6', offset: -120, blockIndex: 2 } },
          'invalid:bad-block-offset': { top: 530, anchor: { id: 'm7', offset: -120, blockIndex: 2, blockOffset: 'bad' } },
        }),
      ],
    ]);
    const mockStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    };
    (globalThis as { window?: unknown }).window = {
      localStorage: mockStorage,
      sessionStorage: mockStorage,
    };

    resetScrollMapCacheForTest();
    expect(readMessageAnchor('legacy:scope')).toEqual({ id: 'm1', offset: -20 });
    expect(readMessageAnchor('valid:zero')).toEqual({ id: 'm2', offset: -420, blockIndex: 0, blockOffset: 12 });
    expect(readMessageAnchor('valid:sub')).toEqual({ id: 'm3', offset: -600, blockIndex: 3, blockOffset: -8 });
    expect(readMessageAnchor('invalid:neg')).toEqual({ id: 'm4', offset: 0 });
    expect(readMessageAnchor('invalid:float')).toEqual({ id: 'm5', offset: 4 });
    expect(readMessageAnchor('invalid:no-block-offset')).toEqual({ id: 'm6', offset: -120 });
    expect(readMessageAnchor('invalid:bad-block-offset')).toEqual({ id: 'm7', offset: -120 });
  });

  it('captures sub-block blockIndex/blockOffset mid-message and compensates async Mermaid ResizeObserver expansion with 0px drift', () => {
    (globalThis as { CSS?: unknown }).CSS = { escape: (v: string) => v };
    (globalThis as { Element?: unknown }).Element = MockDomEl;

    let resizeCallback: (() => void) | null = null;
    class MockResizeObserver {
      constructor(cb: () => void) {
        resizeCallback = cb;
      }
      observe() {}
      disconnect() {}
    }
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = MockResizeObserver;

    const scope = 'remote:mermaid-subblock';
    const host = createMockHostWithSubBlocks({
      clientHeight: 900,
      scrollHeight: 2000,
      scrollTop: 600,
      cards: [
        {
          id: 'm_long',
          docTop: 0,
          height: 2000,
          blocks: [
            { docTop: 20, height: 100 },
            { docTop: 140, height: 46 }, // Mermaid loading placeholder
            { docTop: 200, height: 380 },
            { docTop: 600, height: 200 }, // First visible reading block at offset 0
          ],
        },
      ],
    });
    const mounted = mountStage(() => host, scope);
    mounted.render();

    // User scrolls up mid-message to scrollTop = 600 where block #3 sits at viewport top.
    host.scrollTop = 600;
    host.dispatchScroll();
    expect(readMessageAnchor(scope)).toEqual({ id: 'm_long', offset: -600, blockIndex: 3, blockOffset: 0 });

    // Async Mermaid SVG replaces 46px placeholder with 428px diagram (+382px above reading line).
    host.scrollHeight = 2382;
    host.setCards([
      {
        id: 'm_long',
        docTop: 0,
        height: 2382,
        blocks: [
          { docTop: 20, height: 100 },
          { docTop: 140, height: 428 },
          { docTop: 582, height: 380 },
          { docTop: 982, height: 200 },
        ],
      },
    ]);
    expect(resizeCallback).not.toBeNull();
    resizeCallback!();

    // Reading block #3 stays at exact viewport top (982 - 982 = 0px drift).
    expect(host.scrollTop).toBe(982);
    expect(982 - host.scrollTop).toBe(0);
    mounted.unmount();
  });

  it('preserves reading position in card coordinates when an anchored sub-block disappears or collapses on a long card', () => {
    (globalThis as { CSS?: unknown }).CSS = { escape: (v: string) => v };
    (globalThis as { Element?: unknown }).Element = MockDomEl;

    const scope = 'remote:long-card-subblock-disappear';
    const host = createMockHostWithSubBlocks({
      clientHeight: 900,
      scrollHeight: 2600,
      scrollTop: 1250,
      cards: [
        {
          id: 'm_long',
          docTop: 0,
          height: 2600,
          blocks: [
            { docTop: 20, height: 560 },
            { docTop: 600, height: 580 },
            { docTop: 1200, height: 240 }, // First visible sub-block at -50px
            { docTop: 1460, height: 900 },
          ],
        },
      ],
    });
    const mounted = mountStage(() => host, scope);
    mounted.render();

    // Scroll to 1250 inside long card (docTop=0): card offset=-1250, block #2 offset=-50.
    host.scrollTop = 1250;
    host.dispatchScroll();
    expect(readMessageAnchor(scope)).toEqual({ id: 'm_long', offset: -1250, blockIndex: 2, blockOffset: -50 });

    // Sub-block #2 disappears on re-render while card stays at docTop=0 -> stays at 1250 (no jump to 50).
    host.setCards([
      {
        id: 'm_long',
        docTop: 0,
        height: 2600,
        blocks: [
          { docTop: 20, height: 560 },
          { docTop: 600, height: 580 },
        ],
      },
    ]);
    mounted.render({ contentVersion: 2 });
    expect(host.scrollTop).toBe(1250);

    // Sub-block #2 becomes zero-height (hidden) while earlier content prepends +300px above card -> shifts to 1550.
    host.scrollHeight = 2900;
    host.setCards([
      {
        id: 'm_long',
        docTop: 300,
        height: 2600,
        blocks: [
          { docTop: 320, height: 560 },
          { docTop: 900, height: 580 },
          { docTop: 1500, height: 0 }, // hidden
        ],
      },
    ]);
    mounted.render({ contentVersion: 3 });
    expect(host.scrollTop).toBe(1550);
    mounted.unmount();
  });

  it('omits blockIndex when card top is inside viewport and falls back to card offset when sub-block is missing or zero-height', () => {
    (globalThis as { CSS?: unknown }).CSS = { escape: (v: string) => v };
    (globalThis as { Element?: unknown }).Element = MockDomEl;

    // Card top inside viewport -> anchor without blockIndex/blockOffset.
    const topVisibleScope = 'local:card-top-visible';
    const topVisibleHost = createMockHostWithSubBlocks({
      clientHeight: 900,
      scrollHeight: 1900,
      scrollTop: 500,
      cards: [
        {
          id: 'm_vis',
          docTop: 520,
          height: 800,
          blocks: [{ docTop: 540, height: 200 }],
        },
      ],
    });
    const topVisibleMounted = mountStage(() => topVisibleHost, topVisibleScope);
    topVisibleMounted.render();
    topVisibleHost.scrollTop = 500;
    topVisibleHost.dispatchScroll();
    expect(readMessageAnchor(topVisibleScope)).toEqual({ id: 'm_vis', offset: 20 });
    topVisibleMounted.unmount();

    // Stored blockIndex out of bounds or hidden (offsetHeight === 0) falls back to card element with card offset.
    const fallbackScope = 'local:missing-subblock-fallback';
    saveScrollPosition(fallbackScope, 1200, 0, { id: 'm_card', offset: -100, blockIndex: 4, blockOffset: -20 });
    const fallbackHost = createMockHostWithSubBlocks({
      clientHeight: 900,
      scrollHeight: 2600,
      scrollTop: 1200,
      cards: [
        {
          id: 'm_card',
          docTop: 1350,
          height: 600,
          blocks: [
            { docTop: 1370, height: 0 }, // hidden
            { docTop: 1370, height: 200 },
          ],
        },
      ],
    });
    const fallbackMounted = mountStage(() => fallbackHost, fallbackScope);
    fallbackMounted.render();
    // Card top is at 1350, card target offset is -100 -> restoredTop = 1450 (uses card offset, not blockOffset).
    expect(fallbackHost.scrollTop).toBe(1450);
    fallbackMounted.unmount();
  });
});
