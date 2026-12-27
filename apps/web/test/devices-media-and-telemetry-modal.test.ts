/**
 * Behavioral regression tests for:
 * - DevicesAndNodesPage handleMedia surfacing { ok: false, error } transport/HTTP failures
 *   in role="alert" while preserving prior mediaReceipt and distinguishing genuine no-active-session responses
 * - HostTelemetryModal "Open in Settings" button accessible name (aria-label + title) across locales
 * Author: Tanner
 */
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface HarnessState {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: () => void }>;
  pendingEffects: Array<{ idx: number; fn: () => void | (() => void); deps?: unknown[] }>;
  stateCursor: number;
  refCursor: number;
  memoCursor: number;
  effectCursor: number;
  idCounter: number;
  active: boolean;
}

const h = vi.hoisted((): HarnessState => ({
  states: [],
  refs: [],
  memos: [],
  effects: [],
  pendingEffects: [],
  stateCursor: 0,
  refCursor: 0,
  memoCursor: 0,
  effectCursor: 0,
  idCounter: 0,
  active: false,
}));

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      if (!h.active) return actual.useState(initial);
      const idx = h.stateCursor++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setter = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setter] as const;
    },
    useRef<T>(initial: T) {
      if (!h.active) return actual.useRef(initial);
      const idx = h.refCursor++;
      if (!(idx in h.refs)) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      if (!h.active) return actual.useMemo(factory, deps);
      const idx = h.memoCursor++;
      const prev = h.memos[idx];
      if (prev && !depsChanged(prev.deps, deps)) return prev.value as T;
      const value = factory();
      h.memos[idx] = { value, deps };
      return value;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T) {
      if (!h.active) return actual.useCallback(fn, []);
      return fn;
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      if (!h.active) return actual.useEffect(fn, deps);
      const idx = h.effectCursor++;
      const prev = h.effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.pendingEffects.push({ idx, fn, deps });
      }
    },
    useId() {
      if (!h.active) return actual.useId();
      return `:media-modal-test-${++h.idCounter}:`;
    },
    useContext<T>(ctx: React.Context<T>) {
      if (!h.active) return actual.useContext(ctx);
      return (ctx as unknown as { _currentValue: T })._currentValue;
    },
  };
});

import { DevicesAndNodesPage } from '../src/components/DevicesAndNodesPage';
import { HostTelemetryModal } from '../src/components/HostTelemetryModal';
import { I18nContext, I18nProvider, getMessages } from '../src/i18n/messages';
import type { OsmatProductStore } from '../src/types/product';

function resetHarness(locale: 'zh' | 'en' = 'zh'): void {
  h.states = [];
  h.refs = [];
  h.memos = [];
  h.effects = [];
  h.pendingEffects = [];
  h.stateCursor = 0;
  h.refCursor = 0;
  h.memoCursor = 0;
  h.effectCursor = 0;
  h.idCounter = 0;
  h.active = false;
  (I18nContext as unknown as { _currentValue: unknown })._currentValue = {
    locale,
    t: getMessages(locale),
    m: getMessages(locale),
    setLocale: () => {},
  };
}

function renderWithHarness(renderFn: () => ReactElement): { tree: ReactElement; html: string } {
  h.stateCursor = 0;
  h.refCursor = 0;
  h.memoCursor = 0;
  h.effectCursor = 0;
  h.active = true;
  let tree: ReactElement;
  try {
    tree = renderFn();
  } finally {
    h.active = false;
  }
  const html = renderToStaticMarkup(tree);
  return { tree, html };
}

function flushEffects(): void {
  const pending = h.pendingEffects.splice(0);
  for (const item of pending) {
    h.effects[item.idx]?.cleanup?.();
    const cleanup = item.fn();
    h.effects[item.idx] = { deps: item.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
  }
}

function unmountHarness(): void {
  for (const eff of h.effects) eff?.cleanup?.();
  h.effects = [];
  h.pendingEffects = [];
  (I18nContext as unknown as { _currentValue: unknown })._currentValue = null;
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return extractText(node.props.children);
  return '';
}

function findButton(
  node: ReactNode,
  predicate: (el: ReactElement<{ onClick?: () => void; disabled?: boolean; children?: ReactNode; 'aria-label'?: string; title?: string }>) => boolean,
): ReactElement<{ onClick?: () => void; disabled?: boolean; children?: ReactNode; 'aria-label'?: string; title?: string }> | null {
  if (!node) return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findButton(child, predicate);
      if (hit) return hit;
    }
    return null;
  }
  if (isValidElement<{ children?: ReactNode; onClick?: () => void; disabled?: boolean; 'aria-label'?: string; title?: string }>(node)) {
    if (node.type === 'button' && predicate(node)) return node;
    return findButton(node.props.children, predicate);
  }
  return null;
}

function makeDeviceStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    connectionMode: 'server-hub',
    hostCapabilities: { platform: 'windows', adbDevicesCount: 1 },
    pushToast: vi.fn(),
    invokeShizukuAction: vi.fn(async () => ({ ok: true })),
    invokeMediaAction: vi.fn(async () => ({ ok: true })),
    settings: {
      agentHubBaseUrl: '',
      hasAgentHubAuth: false,
    },
    ...overrides,
  } as unknown as OsmatProductStore;
}

describe('DevicesAndNodesPage media transport error surfacing', () => {
  beforeEach(() => {
    resetHarness('zh');
  });

  afterEach(() => {
    unmountHarness();
  });

  it('surfaces { ok: false, error: "request_failed" } in role="alert", preserves prior mediaReceipt, and clears error on next retry', async () => {
    const pushToast = vi.fn();
    const invokeMediaAction = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, trackTitle: 'Moonlight Sonata' })
      .mockResolvedValueOnce({ ok: false, error: 'request_failed' })
      .mockResolvedValueOnce({ ok: true, trackTitle: 'Clair de Lune' });

    const store = makeDeviceStore({ pushToast, invokeMediaAction });

    let view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    flushEffects();

    // 1. Successful media command establishes a track receipt
    const playBtn = findButton(view.tree, (b) => extractText(b.props.children).includes('播放 / 暂停'));
    expect(playBtn).not.toBeNull();
    playBtn!.props.onClick?.();
    await flushMicrotasks();

    view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    expect(view.html).toContain('Moonlight Sonata');
    expect(view.html).not.toContain('role="alert"');

    // 2. Subsequent transport/HTTP failure surfaces role="alert" and preserves previous receipt
    const nextBtn = findButton(view.tree, (b) => extractText(b.props.children).includes('下一曲'));
    expect(nextBtn).not.toBeNull();
    nextBtn!.props.onClick?.();
    await flushMicrotasks();

    view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    expect(view.html).toContain('role="alert"');
    expect(view.html).toContain('媒体控制失败：下一曲');
    expect(view.html).toContain('Moonlight Sonata');
    expect(view.html).not.toContain('未检出活动播放会话');
    expect(pushToast).toHaveBeenLastCalledWith('媒体控制失败：下一曲');
    expect(findButton(view.tree, (b) => extractText(b.props.children).includes('下一曲'))?.props.disabled).toBe(false);

    // 3. Next retry clears mediaError and updates mediaReceipt
    const prevBtn = findButton(view.tree, (b) => extractText(b.props.children).includes('上一曲'));
    prevBtn!.props.onClick?.();
    await flushMicrotasks();

    view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    expect(view.html).not.toContain('role="alert"');
    expect(view.html).toContain('Clair de Lune');
  });

  it('surfaces localized error for android_loopback_unreachable in English without overwriting prior receipt', async () => {
    resetHarness('en');
    const pushToast = vi.fn();
    const invokeMediaAction = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, trackTitle: 'Track One' })
      .mockResolvedValueOnce({
        ok: false,
        error: 'android_loopback_unreachable',
        message: '请在已安装的 Osmat 手机客户端中执行该操作。',
      });

    const store = makeDeviceStore({ pushToast, invokeMediaAction });

    let view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    flushEffects();

    findButton(view.tree, (b) => extractText(b.props.children).includes('Play / Pause'))!.props.onClick?.();
    await flushMicrotasks();

    view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    expect(view.html).toContain('Track One');

    findButton(view.tree, (b) => extractText(b.props.children).includes('Next'))!.props.onClick?.();
    await flushMicrotasks();

    view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    expect(view.html).toContain('role="alert"');
    expect(view.html).toContain('Run this action in the installed Osmat Android app.');
    expect(view.html).toContain('Track One');
    expect(view.html).not.toContain('No active media playback session detected');
    expect(pushToast).toHaveBeenLastCalledWith('Run this action in the installed Osmat Android app.');
  });

  it('keeps genuine no-active-session responses ({ ok: false } and NO_ACTIVE_MEDIA_SESSION) as neutral receipt without role="alert"', async () => {
    const pushToast = vi.fn();
    const invokeMediaAction = vi
      .fn()
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValueOnce({ ok: false, error: 'NO_ACTIVE_MEDIA_SESSION' });

    const store = makeDeviceStore({ pushToast, invokeMediaAction });

    let view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    flushEffects();

    findButton(view.tree, (b) => extractText(b.props.children).includes('播放 / 暂停'))!.props.onClick?.();
    await flushMicrotasks();

    view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    expect(view.html).toContain('未检出活动播放会话');
    expect(view.html).not.toContain('role="alert"');
    expect(pushToast).toHaveBeenLastCalledWith('未检出活动播放会话');

    findButton(view.tree, (b) => extractText(b.props.children).includes('下一曲'))!.props.onClick?.();
    await flushMicrotasks();

    view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    expect(view.html).toContain('未检出活动播放会话');
    expect(view.html).not.toContain('role="alert"');
  });
});

describe('HostTelemetryModal mobile settings button accessible name', () => {
  beforeEach(() => {
    resetHarness('zh');
  });

  afterEach(() => {
    unmountHarness();
  });

  it('renders aria-label and title on the settings button in both zh and en locales and invokes callbacks on click', () => {
    const store = makeDeviceStore();
    const onClose = vi.fn();
    const onOpenSettingsHost = vi.fn();

    const zhHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(HostTelemetryModal, {
          open: true,
          onClose,
          store,
          onOpenSettingsHost,
        }),
      ),
    );
    expect(zhHtml).toContain('aria-label="在设置中管理"');
    expect(zhHtml).toContain('title="在设置中管理"');

    const enHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(HostTelemetryModal, {
          open: true,
          onClose,
          store,
          onOpenSettingsHost,
        }),
      ),
    );
    expect(enHtml).toContain('aria-label="Open in Settings"');
    expect(enHtml).toContain('title="Open in Settings"');

    // Interactive click still closes modal and navigates to settings
    const view = renderWithHarness(() =>
      HostTelemetryModal({
        open: true,
        onClose,
        store,
        onOpenSettingsHost,
      }),
    );
    const settingsBtn = findButton(view.tree, (b) => b.props['aria-label'] === '在设置中管理');
    expect(settingsBtn).not.toBeNull();
    expect(settingsBtn?.props.title).toBe('在设置中管理');
    settingsBtn!.props.onClick?.();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onOpenSettingsHost).toHaveBeenCalledTimes(1);
  });
});
