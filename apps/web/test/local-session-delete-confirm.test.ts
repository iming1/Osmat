/**
 * Single local session delete confirmation BottomSheet tests (`local-session-delete-confirm.test.ts`).
 * Verifies overflow Delete opens a themed BottomSheet with conversation title, permanent/active-run warning,
 * Cancel / backdrop / overlay-back dismissal, single-submit confirm, and duplicate-submit protection.
 * Author: Tanner
 */
import type { Context, ReactElement, ReactNode } from 'react';
import type { PersistentChatSession } from '@osmat/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface EffectRecord {
  deps?: unknown[];
  cb: () => void | (() => void);
  cleanup?: () => void;
  pending: boolean;
}

interface HookHarness {
  locale: 'zh' | 'en';
  states: unknown[];
  refs: Array<{ current: unknown }>;
  effects: EffectRecord[];
  stateCursor: number;
  refCursor: number;
  effectCursor: number;
}

const box = vi.hoisted(() => ({
  current: null as HookHarness | null,
  sheetProps: null as {
    open: boolean;
    onClose: () => void;
    title: string;
    subtitle?: string;
    children: ReactNode;
  } | null,
  sheetBackUnregister: null as (() => void) | null,
}));

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(prev[i], v));
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const scheduleEffect = (cb: () => void | (() => void), deps?: unknown[]) => {
    const h = box.current;
    if (!h) return actual.useEffect(cb, deps);
    const idx = h.effectCursor++;
    const prev = h.effects[idx];
    if (!prev || depsChanged(prev.deps, deps)) {
      h.effects[idx] = { deps, cb, cleanup: prev?.cleanup, pending: true };
    }
  };
  return {
    ...actual,
    useState: <T,>(init: T | (() => T)) => {
      const h = box.current;
      if (!h) return actual.useState(init);
      const idx = h.stateCursor++;
      if (!(idx in h.states)) h.states[idx] = typeof init === 'function' ? (init as () => T)() : init;
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setState] as const;
    },
    useRef: <T,>(init: T) => {
      const h = box.current;
      if (!h) return actual.useRef(init);
      const idx = h.refCursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: init };
      return h.refs[idx] as { current: T };
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    useMemo: <T,>(fn: () => T, deps?: unknown[]) => (box.current ? fn() : actual.useMemo(fn, deps)),
    useEffect: scheduleEffect,
    useLayoutEffect: scheduleEffect,
    useContext: <T,>(ctx: Context<T>) => {
      const h = box.current;
      if (!h) return actual.useContext(ctx);
      if (ctx === (I18nContext as unknown as Context<T>)) {
        const catalog = getMessages(h.locale);
        return { locale: h.locale, t: catalog, m: catalog, setLocale: () => {} } as unknown as T;
      }
      return (ctx as unknown as { _currentValue: T })._currentValue;
    },
  };
});

vi.mock('../src/components/Primitives', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/components/Primitives')>();
  return {
    ...actual,
    BottomSheet: (props: {
      open: boolean;
      onClose: () => void;
      title: string;
      subtitle?: string;
      children: ReactNode;
    }) => {
      box.sheetProps = props;
      box.sheetBackUnregister?.();
      box.sheetBackUnregister = props.open
        ? actual.registerOverlayBackHandler(() => box.sheetProps?.onClose())
        : null;
      return null;
    },
  };
});

import { LocalSessionActions, type LocalSessionStoreActions } from '../src/components/LocalSessionActions';
import { consumeTopOverlayBack } from '../src/components/Primitives';
import { I18nContext, getMessages } from '../src/i18n/messages';
import { handleGlobalEscapePrecheck } from '../src/utils/globalShortcutGuard';

type AnyEl = ReactElement<Record<string, unknown>>;

function collectElements(node: ReactNode, out: AnyEl[] = []): AnyEl[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  const el = node as AnyEl;
  if (typeof el.type === 'function') {
    collectElements((el.type as (p: Record<string, unknown>) => ReactNode)(el.props), out);
    return out;
  }
  if ('type' in el && 'props' in el) {
    out.push(el);
    if (el.props?.children !== undefined) collectElements(el.props.children as ReactNode, out);
  }
  return out;
}

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (!node || typeof node !== 'object') return '';
  if (Array.isArray(node)) return node.map(extractText).join('');
  const el = node as AnyEl;
  return extractText(el.props?.children as ReactNode);
}

function flushEffects(h: HookHarness) {
  for (const rec of h.effects) {
    if (!rec.pending) continue;
    rec.cleanup?.();
    const res = rec.cb();
    rec.cleanup = typeof res === 'function' ? res : undefined;
    rec.pending = false;
  }
}

function makeSession(overrides: Partial<PersistentChatSession> = {}): PersistentChatSession {
  return {
    sessionId: 'sess_local_1',
    title: 'Sprint planning',
    pinned: false,
    archived: false,
    updatedAtMs: 1000,
    ...overrides,
  } as PersistentChatSession;
}

function setup(locale: 'en' | 'zh' = 'en', sessionOverrides: Partial<PersistentChatSession> = {}) {
  vi.stubGlobal('document', {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  const h: HookHarness = {
    locale,
    states: [],
    refs: [],
    effects: [],
    stateCursor: 0,
    refCursor: 0,
    effectCursor: 0,
  };
  box.current = h;
  const session = makeSession(sessionOverrides);
  const store: LocalSessionStoreActions = {
    renameSession: vi.fn(async () => {}),
    togglePinSession: vi.fn(async () => {}),
    exportSessionMarkdown: vi.fn(async () => {}),
    exportSession: vi.fn(async () => {}),
    archiveSession: vi.fn(async () => {}),
    deleteSession: vi.fn(async () => {}),
  };

  const render = () => {
    h.stateCursor = 0;
    h.refCursor = 0;
    h.effectCursor = 0;
    box.sheetProps = null;
    const tree = LocalSessionActions({ session, store, onRename: vi.fn() });
    const els = collectElements(tree);
    flushEffects(h);
    const trigger = els.find((el) => el.type === 'button' && el.props['aria-haspopup'] === 'menu');
    const menuItems = els.filter((el) => el.props.role === 'menuitem');
    return { trigger, menuItems, sheet: box.sheetProps };
  };

  const openDeleteSheet = () => {
    let view = render();
    (view.trigger!.props.onClick as () => void)();
    view = render();
    const deleteItem = view.menuItems.find(item => item.props.children === getMessages(locale).deleteChat)!;
    (deleteItem.props.onClick as (ev: { stopPropagation: () => void }) => void)({ stopPropagation: vi.fn() });
    return render();
  };

  return { h, session, store, render, openDeleteSheet };
}

describe('LocalSessionActions delete confirmation BottomSheet', () => {
  afterEach(() => {
    box.sheetBackUnregister?.();
    box.sheetBackUnregister = null;
    if (box.current) {
      for (const rec of box.current.effects) rec.cleanup?.();
    }
    box.current = null;
    box.sheetProps = null;
    vi.unstubAllGlobals();
  });

  it('opens BottomSheet with conversation title and permanent/active-run warning without deleting immediately, and cancels cleanly', () => {
    const { store, render, openDeleteSheet } = setup('en');
    const view = openDeleteSheet();

    expect(store.deleteSession).not.toHaveBeenCalled();
    expect(view.menuItems).toHaveLength(0);
    expect(view.sheet?.open).toBe(true);
    expect(view.sheet?.title).toBe('Delete conversation?');
    expect(view.sheet?.subtitle).toContain('cannot be undone');
    const body = extractText(view.sheet?.children);
    expect(body).toContain('Sprint planning');
    expect(body).toContain('active run');

    const buttons = collectElements(view.sheet?.children).filter((el) => el.type === 'button');
    const cancelBtn = buttons.find((el) => extractText(el.props.children as ReactNode) === 'Cancel');
    expect(cancelBtn).toBeDefined();
    (cancelBtn!.props.onClick as () => void)();

    const afterCancel = render();
    expect(afterCancel.sheet?.open).toBe(false);
    expect(store.deleteSession).not.toHaveBeenCalled();
  });

  it('dismisses via Escape (global overlay back stack) and backdrop onClose without deleting', () => {
    const { store, render, openDeleteSheet } = setup('zh', { title: '   ' });
    let view = openDeleteSheet();
    expect(view.sheet?.open).toBe(true);
    expect(extractText(view.sheet?.children)).toContain('未命名对话');
    expect(extractText(view.sheet?.children)).toContain('停止正在进行的运行');

    const preventDefault = vi.fn();
    expect(handleGlobalEscapePrecheck({ defaultPrevented: false, isComposing: false, preventDefault }, consumeTopOverlayBack, null)).toBe(true);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    view = render();
    expect(view.sheet?.open).toBe(false);
    expect(store.deleteSession).not.toHaveBeenCalled();

    view = openDeleteSheet();
    expect(view.sheet?.open).toBe(true);
    view.sheet!.onClose();
    view = render();
    expect(view.sheet?.open).toBe(false);
    expect(store.deleteSession).not.toHaveBeenCalled();
  });

  it('calls store.deleteSession once, disables duplicate submits and dismissal while deleting, then closes', async () => {
    let resolveDelete: (() => void) | null = null;
    const { session, store, render, openDeleteSheet } = setup('en');
    vi.mocked(store.deleteSession).mockImplementation(
      () => new Promise<void>((resolve) => { resolveDelete = resolve; }),
    );

    let view = openDeleteSheet();
    const getButtons = (sheetChildren: ReactNode) => collectElements(sheetChildren).filter((el) => el.type === 'button');
    const deleteBtn = getButtons(view.sheet?.children).find((el) => extractText(el.props.children as ReactNode) === 'Delete');
    expect(deleteBtn).toBeDefined();

    // Trigger twice synchronously before promise settles
    (deleteBtn!.props.onClick as () => void)();
    (deleteBtn!.props.onClick as () => void)();
    expect(store.deleteSession).toHaveBeenCalledTimes(1);
    expect(store.deleteSession).toHaveBeenCalledWith(session.sessionId);

    // While in flight: buttons disabled and onClose / overlay-back blocked
    view = render();
    expect(view.sheet?.open).toBe(true);
    const inFlightButtons = getButtons(view.sheet?.children);
    expect(inFlightButtons.every((b) => b.props.disabled === true)).toBe(true);
    view.sheet!.onClose();
    view = render();
    expect(view.sheet?.open).toBe(true);

    resolveDelete!();
    await Promise.resolve();
    await Promise.resolve();

    view = render();
    expect(view.sheet?.open).toBe(false);
  });
});
