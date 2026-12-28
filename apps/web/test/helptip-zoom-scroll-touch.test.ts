/**
 * Osmat — Behavioral tests for `HelpTip` CSS zoom clamping, capture-phase scroll
 * dismissal (ignoring inner popover scrolls), window resize dismissal, and listener cleanup.
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type EffectEntry = {
  deps: readonly unknown[] | undefined;
  effect: () => void | (() => void);
  cleanup: (() => void) | void;
};

interface HarnessState {
  hookIndex: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  callbacks: Array<{ fn: unknown; deps: readonly unknown[] | undefined }>;
  memos: Array<{ value: unknown; deps: readonly unknown[] | undefined }>;
  effects: Array<EffectEntry | undefined>;
  pendingEffects: number[];
}

const harness: HarnessState = {
  hookIndex: 0,
  states: [],
  refs: [],
  callbacks: [],
  memos: [],
  effects: [],
  pendingEffects: [],
};

const zoomMock = vi.hoisted(() => ({
  getActiveCssZoom: vi.fn<() => number>(() => 1),
}));

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function resetHarness() {
  for (const entry of harness.effects) {
    if (entry && typeof entry.cleanup === 'function') entry.cleanup();
  }
  harness.hookIndex = 0;
  harness.states = [];
  harness.refs = [];
  harness.callbacks = [];
  harness.memos = [];
  harness.effects = [];
  harness.pendingEffects = [];
}

function flushEffects() {
  const queue = harness.pendingEffects.splice(0);
  for (const idx of queue) {
    const entry = harness.effects[idx];
    if (!entry) continue;
    if (typeof entry.cleanup === 'function') entry.cleanup();
    entry.cleanup = entry.effect();
  }
}

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      const idx = harness.hookIndex++;
      if (!(idx in harness.states)) {
        harness.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const prev = harness.states[idx] as T;
        harness.states[idx] = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
      };
      return [harness.states[idx] as T, setState] as const;
    },
    useRef: <T,>(initial: T) => {
      const idx = harness.hookIndex++;
      if (!(idx in harness.refs)) {
        harness.refs[idx] = { current: initial };
      }
      return harness.refs[idx] as { current: T };
    },
    useCallback: <T extends Function>(fn: T, deps?: readonly unknown[]) => {
      const idx = harness.hookIndex++;
      const prev = harness.callbacks[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        harness.callbacks[idx] = { fn, deps };
      }
      return harness.callbacks[idx]!.fn as T;
    },
    useMemo: <T,>(factory: () => T, deps?: readonly unknown[]) => {
      const idx = harness.hookIndex++;
      const prev = harness.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        harness.memos[idx] = { value: factory(), deps };
      }
      return harness.memos[idx]!.value as T;
    },
    useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => {
      const idx = harness.hookIndex++;
      const prev = harness.effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        harness.effects[idx] = { deps, effect, cleanup: prev?.cleanup };
        harness.pendingEffects.push(idx);
      }
    },
    useLayoutEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => {
      const idx = harness.hookIndex++;
      const prev = harness.effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        harness.effects[idx] = { deps, effect, cleanup: prev?.cleanup };
        harness.pendingEffects.push(idx);
      }
    },
    useId: () => {
      const idx = harness.hookIndex++;
      return `helptip-test-id-${idx}`;
    },
  };
});

vi.mock('../src/utils/tauriHostBridge', async () => {
  const actual = await vi.importActual<typeof import('../src/utils/tauriHostBridge')>('../src/utils/tauriHostBridge');
  return {
    ...actual,
    getActiveCssZoom: () => zoomMock.getActiveCssZoom(),
  };
});

import { HelpTip } from '../src/components/Primitives';

interface WindowListener {
  type: string;
  capture: boolean;
  fn: (event: Event) => void;
}

function installFakeWindow(width = 1152) {
  const listeners: WindowListener[] = [];
  const fakeWindow = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener: (type: string, fn: (event: Event) => void, capture = false) => {
      listeners.push({ type, capture: Boolean(capture), fn });
    },
    removeEventListener: (type: string, fn: (event: Event) => void, capture = false) => {
      const idx = listeners.findIndex(
        (item) => item.type === type && item.fn === fn && item.capture === Boolean(capture),
      );
      if (idx !== -1) listeners.splice(idx, 1);
    },
    matchMedia: () => ({ matches: false }),
    innerWidth: width,
    innerHeight: 720,
    visualViewport: { width, height: 720 },
  };
  vi.stubGlobal('window', fakeWindow);

  const dispatchWindowEvent = (type: string, target?: unknown) => {
    const event = { type, target } as unknown as Event;
    for (const listener of [...listeners]) {
      if (listener.type === type && listener.capture) {
        listener.fn(event);
      }
    }
    for (const listener of [...listeners]) {
      if (listener.type === type && !listener.capture) {
        listener.fn(event);
      }
    }
  };

  return { listeners, fakeWindow, dispatchWindowEvent };
}

function findElement(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate);
      if (found) return found;
    }
    return null;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (typeof el.type === 'function') {
    const rendered = (el.type as (props: Record<string, unknown>) => ReactNode)(el.props);
    return findElement(rendered, predicate);
  }
  if (predicate(el)) return el;
  return findElement(el.props?.children as ReactNode, predicate);
}

function renderWithHooks<T>(fn: () => T): T {
  harness.hookIndex = 0;
  const result = fn();
  flushEffects();
  return result;
}

describe('HelpTip zoom clamping, scroll dismissal, and resize cleanup', () => {
  let listeners: WindowListener[];
  let dispatchWindowEvent: (type: string, target?: unknown) => void;

  beforeEach(() => {
    vi.useFakeTimers();
    resetHarness();
    zoomMock.getActiveCssZoom.mockReturnValue(1);
    const win = installFakeWindow(1152);
    listeners = win.listeners;
    dispatchWindowEvent = win.dispatchWindowEvent;
  });

  afterEach(() => {
    resetHarness();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('scales horizontal shiftX clamping by active 125% CSS zoom on both right and left edges', () => {
    zoomMock.getActiveCssZoom.mockReturnValue(1.25);
    // Viewport width 1152 / 1.25 = 921.6 CSS px. Right gutter boundary = 921.6 - 12 = 909.6.
    // Popover rect.right = 1180 -> scaled right = 944.0 -> delta = 909.6 - 944.0 = -34.4 -> -34px.
    // (Unscaled math would wrongly compute 1152 - 12 - 1180 = -40px.)
    let popRect = { left: 820, right: 1180, top: 100, bottom: 180, width: 360, height: 80 };
    const popNode = {
      nodeType: 1,
      getBoundingClientRect: () => popRect,
      contains: () => false,
    };

    const renderHelpTip = () =>
      renderWithHooks(() => {
        const tree = HelpTip({ label: 'FCM 说明', content: '关于 AgentHub 推送防重' });
        const pop = findElement(tree, (el) => el.props.className === 'helptip-popover');
        const popRef = pop?.props.ref as { current: unknown } | undefined;
        if (popRef) popRef.current = popNode;
        return tree;
      });

    let tree = renderHelpTip();
    const trigger = findElement(tree, (el) => el.type === 'button' && el.props.className === 'helptip-trigger')!;
    (trigger.props.onClick as (e: { stopPropagation: () => void }) => void)({ stopPropagation: () => {} });

    // First render mounts popover and runs useLayoutEffect -> setShiftX(-34)
    tree = renderHelpTip();
    // Second render reflects updated shiftX state in inline transform
    tree = renderHelpTip();
    const rightClampedPop = findElement(tree, (el) => el.props.className === 'helptip-popover')!;
    expect((rightClampedPop.props.style as { transform?: string } | undefined)?.transform).toBe(
      'translateX(calc(-50% + -34px))',
    );

    // Close and test left-edge clamping at 125% zoom:
    // Popover rect.left = -25 -> scaled left = -20 -> delta = 12 - (-20) = 32px.
    // (Unscaled math would wrongly compute 12 - (-25) = 37px.)
    (trigger.props.onClick as (e: { stopPropagation: () => void }) => void)({ stopPropagation: () => {} });
    tree = renderHelpTip();
    expect(findElement(tree, (el) => el.props.className === 'helptip-popover')).toBeNull();

    popRect = { left: -25, right: 335, top: 100, bottom: 180, width: 360, height: 80 };
    (trigger.props.onClick as (e: { stopPropagation: () => void }) => void)({ stopPropagation: () => {} });
    tree = renderHelpTip();
    tree = renderHelpTip();
    const leftClampedPop = findElement(tree, (el) => el.props.className === 'helptip-popover')!;
    expect((leftClampedPop.props.style as { transform?: string } | undefined)?.transform).toBe(
      'translateX(calc(-50% + 32px))',
    );
  });

  it('falls back to zoom=1 when getActiveCssZoom returns invalid or non-positive values', () => {
    const popRect = { left: 820, right: 1180, top: 100, bottom: 180, width: 360, height: 80 };
    const popNode = {
      nodeType: 1,
      getBoundingClientRect: () => popRect,
      contains: () => false,
    };

    for (const invalidZoom of [0, -1.25, Number.NaN, Number.POSITIVE_INFINITY]) {
      resetHarness();
      zoomMock.getActiveCssZoom.mockReturnValue(invalidZoom);

      const renderHelpTip = () =>
        renderWithHooks(() => {
          const tree = HelpTip({ label: '说明', content: '内容' });
          const pop = findElement(tree, (el) => el.props.className === 'helptip-popover');
          const popRef = pop?.props.ref as { current: unknown } | undefined;
          if (popRef) popRef.current = popNode;
          return tree;
        });

      let tree = renderHelpTip();
      const trigger = findElement(tree, (el) => el.type === 'button' && el.props.className === 'helptip-trigger')!;
      (trigger.props.onClick as (e: { stopPropagation: () => void }) => void)({ stopPropagation: () => {} });
      tree = renderHelpTip();
      tree = renderHelpTip();
      const pop = findElement(tree, (el) => el.props.className === 'helptip-popover')!;
      // At zoom=1: 1152 - 12 - 1180 = -40px
      expect((pop.props.style as { transform?: string } | undefined)?.transform).toBe(
        'translateX(calc(-50% + -40px))',
      );
    }
  });

  it('dismisses on capture-phase ancestor scroll, ignores inner popover scroll, dismisses on resize, and cleans up listeners', () => {
    const innerChildNode = { nodeType: 1 };
    const ancestorScrollContainer = { nodeType: 1 };
    const popNode = {
      nodeType: 1,
      getBoundingClientRect: () => ({ left: 200, right: 480, top: 100, bottom: 180, width: 280, height: 80 }),
      contains: (node: unknown) => node === innerChildNode,
    };

    const renderHelpTip = () =>
      renderWithHooks(() => {
        const tree = HelpTip({ label: '滚动说明', content: '详情内容' });
        const pop = findElement(tree, (el) => el.props.className === 'helptip-popover');
        const popRef = pop?.props.ref as { current: unknown } | undefined;
        if (popRef) popRef.current = popNode;
        return tree;
      });

    let tree = renderHelpTip();
    const trigger = () => findElement(tree, (el) => el.type === 'button' && el.props.className === 'helptip-trigger')!;
    const popover = () => findElement(tree, (el) => el.props.className === 'helptip-popover');

    expect(listeners.filter((l) => l.type === 'scroll' || l.type === 'resize')).toHaveLength(0);

    // Open HelpTip
    (trigger().props.onClick as (e: { stopPropagation: () => void }) => void)({ stopPropagation: () => {} });
    tree = renderHelpTip();
    expect(popover()).not.toBeNull();

    // Verify capture-phase scroll listener and resize listener are registered
    expect(listeners.some((l) => l.type === 'scroll' && l.capture === true)).toBe(true);
    expect(listeners.some((l) => l.type === 'resize' && l.capture === false)).toBe(true);

    // Scrolling directly on the popover element must NOT close it
    dispatchWindowEvent('scroll', popNode);
    tree = renderHelpTip();
    expect(popover()).not.toBeNull();

    // Scrolling a descendant node inside the popover must NOT close it
    dispatchWindowEvent('scroll', innerChildNode);
    tree = renderHelpTip();
    expect(popover()).not.toBeNull();

    // Capture-phase scroll on an ancestor container (e.g. .settings-md-detail) closes immediately
    dispatchWindowEvent('scroll', ancestorScrollContainer);
    tree = renderHelpTip();
    expect(popover()).toBeNull();

    // Listeners are cleaned up once closed
    expect(listeners.filter((l) => l.type === 'scroll' || l.type === 'resize')).toHaveLength(0);

    // Reopen and verify window resize dismisses immediately and cleans up
    (trigger().props.onClick as (e: { stopPropagation: () => void }) => void)({ stopPropagation: () => {} });
    tree = renderHelpTip();
    expect(popover()).not.toBeNull();
    expect(listeners.filter((l) => l.type === 'scroll' || l.type === 'resize')).toHaveLength(2);

    dispatchWindowEvent('resize');
    tree = renderHelpTip();
    expect(popover()).toBeNull();
    expect(listeners.filter((l) => l.type === 'scroll' || l.type === 'resize')).toHaveLength(0);

    // Reopen and verify unmount cleans up listeners
    (trigger().props.onClick as (e: { stopPropagation: () => void }) => void)({ stopPropagation: () => {} });
    tree = renderHelpTip();
    expect(popover()).not.toBeNull();
    expect(listeners.filter((l) => l.type === 'scroll' || l.type === 'resize')).toHaveLength(2);

    resetHarness();
    expect(listeners.filter((l) => l.type === 'scroll' || l.type === 'resize')).toHaveLength(0);
  });
});
