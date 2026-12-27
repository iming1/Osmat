/**
 * Behavioral regression tests for ComposerAddMenuPopover async lifecycle guards,
 * in-flight deduplication, read error handling, and remote launch file-picker gating.
 * Author: Tanner
 */
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
};

let activeHarness: HookHarness | null = null;
let mockLocale: 'en' | 'zh' = 'en';

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function createHookHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
}

function flushEffects(h: HookHarness) {
  const queue = h.pendingEffects.splice(0);
  for (const item of queue) {
    const prev = h.effects[item.index];
    if (!prev || depsChanged(prev.deps, item.deps)) {
      if (typeof prev?.cleanup === 'function') prev.cleanup();
      h.effects[item.index] = { deps: item.deps, cleanup: item.create() };
    }
  }
}

function unmountHarness(h: HookHarness) {
  for (const eff of h.effects) {
    if (typeof eff?.cleanup === 'function') eff.cleanup();
  }
  h.effects.length = 0;
  h.pendingEffects.length = 0;
}

function renderWithHarness<T>(h: HookHarness, fn: () => T): T {
  const prev = activeHarness;
  activeHarness = h;
  h.cursor = 0;
  h.pendingEffects.length = 0;
  try {
    return fn();
  } finally {
    activeHarness = prev;
  }
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = activeHarness;
      if (!h) return actual.useState(initial);
      const idx = h.cursor++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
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
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useMemo(factory, deps);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        h.memos[idx] = { value, deps };
        return value;
      }
      return prev.value as T;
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
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useEffect(create, deps);
      h.pendingEffects.push({ index: h.cursor++, create, deps });
    },
    useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useLayoutEffect(create, deps);
      h.pendingEffects.push({ index: h.cursor++, create, deps });
    },
    useId() {
      return activeHarness ? `:r${activeHarness.cursor++}:` : actual.useId();
    },
    useSyncExternalStore<T>(
      subscribe: (onStoreChange: () => void) => () => void,
      getSnapshot: () => T,
      getServerSnapshot?: () => T,
    ) {
      const h = activeHarness;
      if (!h) return actual.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
      const idx = h.cursor++;
      const prev = h.effects[idx];
      if (!prev || !Object.is(prev.deps?.[0], subscribe)) {
        if (typeof prev?.cleanup === 'function') prev.cleanup();
        h.effects[idx] = { deps: [subscribe], cleanup: subscribe(() => {}) };
      }
      return getSnapshot();
    },
  };
});

vi.mock('react-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-dom')>();
  return { ...actual, createPortal: (children: unknown) => children };
});

vi.mock('../src/i18n/messages', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/i18n/messages')>();
  return {
    ...actual,
    useI18n: () => ({ locale: mockLocale, setLocale: () => {}, t: actual.MESSAGES[mockLocale] }),
  };
});

import { ComposerAddMenuPopover } from '../src/components/ComposerToolsPopovers';
import { OsmatRemoteComposer } from '../src/components/OsmatRemoteComposer';
import type { OsmatProductStore } from '../src/types/product';

class FakeElement {
  tagName: string;
  props: Record<string, unknown>;
  children: FakeElement[] = [];
  isConnected = true;

  constructor(tagName: string, props: Record<string, unknown> = {}) {
    this.tagName = tagName.toUpperCase();
    this.props = props;
  }

  append(...nodes: FakeElement[]): this {
    this.children.push(...nodes);
    return this;
  }

  focus(): void {}
  contains(node: unknown): boolean {
    return node === this || this.children.some((c) => c.contains(node));
  }
  getBoundingClientRect() {
    return { left: 100, top: 600, width: 120, height: 32, right: 220, bottom: 632 };
  }
  closest() { return null; }
  addEventListener() {}
  removeEventListener() {}
  querySelectorAll(): FakeElement[] { return []; }
  querySelector(): FakeElement | null { return null; }
}

function setupFakeDom() {
  const storageMap = new Map<string, string>();
  const storage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => { storageMap.set(k, v); },
    removeItem: (k: string) => { storageMap.delete(k); },
  };
  const makeEl = (tag: string, props?: Record<string, unknown>) => new FakeElement(tag, props);
  vi.stubGlobal('HTMLElement', FakeElement);
  vi.stubGlobal('document', {
    body: makeEl('body'),
    documentElement: { style: {} },
    activeElement: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => null,
  });
  vi.stubGlobal('window', {
    innerWidth: 1280,
    innerHeight: 800,
    localStorage: storage,
    sessionStorage: storage,
    getComputedStyle: () => ({ getPropertyValue: () => '0' }),
    visualViewport: { width: 1280, height: 800, offsetTop: 0, addEventListener: () => {}, removeEventListener: () => {} },
    matchMedia: () => ({ matches: true }),
    requestAnimationFrame: (cb: () => void) => { cb(); return 1; },
    cancelAnimationFrame: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  return { makeEl };
}

function findElements(
  node: unknown,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>>[] {
  const results: ReactElement<Record<string, unknown>>[] = [];
  const walk = (cur: unknown) => {
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) { for (const item of cur) walk(item); return; }
    const el = cur as ReactElement<Record<string, unknown>>;
    if ('type' in el && 'props' in el) {
      if (predicate(el)) results.push(el);
      if (el.props && 'children' in el.props) walk(el.props.children);
    }
  };
  walk(node);
  return results;
}

function extractText(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (!node || typeof node !== 'object') return '';
  if (Array.isArray(node)) return node.map(extractText).join('');
  const el = node as ReactElement<{ children?: unknown }>;
  return extractText(el.props?.children);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flushMicrotasks() {
  return new Promise((r) => setTimeout(r, 0));
}

function createAddMenuStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    activeSessionId: 'sess-a',
    activeSession: { sessionId: 'sess-a', workspacePath: '/repo-a' },
    selectedWorkspacePath: '/repo-a',
    skills: [],
    checkpoints: [],
    listWorkspaceTree: vi.fn(async () => [{ path: 'README.md', isDir: false }]),
    readWorkspaceFile: vi.fn(async () => ({ ok: true, path: 'README.md', content: 'hello', truncated: false })),
    openContextSidebar: vi.fn(),
    addQuote: vi.fn(),
    pushToast: vi.fn(),
    ...overrides,
  } as unknown as OsmatProductStore;
}

function mountAddMenu(
  getStore: () => OsmatProductStore,
  opts: { onClose?: () => void; hideWorkspaceFiles?: boolean } = {},
) {
  const { makeEl } = setupFakeDom();
  const h = createHookHarness();
  const anchorRef = { current: makeEl('div') as unknown as HTMLElement };
  const composerCardRef = { current: makeEl('div') as unknown as HTMLElement };
  const onClose = opts.onClose ?? vi.fn();
  const render = () => {
    const tree = renderWithHarness(h, () =>
      ComposerAddMenuPopover({
        store: getStore(),
        hideWorkspaceFiles: opts.hideWorkspaceFiles,
        onTriggerFileUpload: () => {},
        onTriggerPhotoUpload: () => {},
        onOpenWorkspacePicker: () => {},
        isMobile: false,
        anchorRef,
        composerCardRef,
        onClose,
      }),
    );
    flushEffects(h);
    return tree;
  };
  return { h, render, onClose, unmount: () => unmountHarness(h) };
}

afterEach(() => {
  activeHarness = null;
  mockLocale = 'en';
  vi.unstubAllGlobals();
});

describe('ComposerAddMenuPopover async lifecycle, dedup, error handling & remote gating', () => {
  it('ignores readWorkspaceFile resolution and rejection after popover unmounts', async () => {
    const readRes = deferred<{ ok: boolean; path: string; content: string; truncated: boolean }>();
    const onClose = vi.fn();
    const store = createAddMenuStore({
      readWorkspaceFile: vi.fn(() => readRes.promise),
    });
    const m1 = mountAddMenu(() => store, { onClose });

    let tree = m1.render();
    const filesBtn = findElements(tree, (el) => el.type === 'button' && extractText(el).includes('Mentions / Project Files'))[0]!;
    (filesBtn.props.onClick as () => void)();
    await flushMicrotasks();
    tree = m1.render();

    const row = findElements(tree, (el) => el.props.className === 'composer-ws-dir-row')[0]!;
    (row.props.onClick as () => void)();

    // Unmount before readWorkspaceFile resolves
    m1.unmount();
    readRes.resolve({ ok: true, path: 'README.md', content: 'stale content', truncated: false });
    await flushMicrotasks();

    expect(store.addQuote).not.toHaveBeenCalled();
    expect(store.pushToast).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    // Also verify post-unmount rejection is swallowed silently without stale toast
    const readRej = deferred<{ ok: boolean; path: string; content: string; truncated: boolean }>();
    const store2 = createAddMenuStore({
      readWorkspaceFile: vi.fn(() => readRej.promise),
    });
    const m2 = mountAddMenu(() => store2, { onClose });
    let tree2 = m2.render();
    (findElements(tree2, (el) => el.type === 'button' && extractText(el).includes('Mentions / Project Files'))[0]!.props.onClick as () => void)();
    await flushMicrotasks();
    tree2 = m2.render();
    (findElements(tree2, (el) => el.props.className === 'composer-ws-dir-row')[0]!.props.onClick as () => void)();

    m2.unmount();
    readRej.reject(new Error('network abort'));
    await flushMicrotasks();

    expect(store2.addQuote).not.toHaveBeenCalled();
    expect(store2.pushToast).not.toHaveBeenCalled();
  });

  it('discards stale readWorkspaceFile and resets file view when workspace switches before or after list resolves', async () => {
    const readPending = deferred<{ ok: boolean; path: string; content: string; truncated: boolean }>();
    const onClose = vi.fn();
    let store = createAddMenuStore({
      readWorkspaceFile: vi.fn(() => readPending.promise),
    });
    const m1 = mountAddMenu(() => store, { onClose });

    let tree = m1.render();
    (findElements(tree, (el) => el.type === 'button' && extractText(el).includes('Mentions / Project Files'))[0]!.props.onClick as () => void)();
    await flushMicrotasks();
    tree = m1.render();
    (findElements(tree, (el) => el.props.className === 'composer-ws-dir-row')[0]!.props.onClick as () => void)();

    // Switch active session before read finishes
    store = {
      ...store,
      activeSessionId: 'sess-b',
      activeSession: { sessionId: 'sess-b', workspacePath: '/repo-b' },
      selectedWorkspacePath: '/repo-b',
    } as OsmatProductStore;
    m1.render();

    readPending.resolve({ ok: true, path: 'README.md', content: 'from sess-a', truncated: false });
    await flushMicrotasks();

    expect(store.addQuote).not.toHaveBeenCalled();
    expect(store.pushToast).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    m1.unmount();

    // Order 1: switch workspace BEFORE A's list resolves (same sess-a) -> exits loading, ignores late A, allows C
    const listA = deferred<Array<{ path: string; isDir: boolean }>>();
    const listC = deferred<Array<{ path: string; isDir: boolean }>>();
    const onCloseBefore = vi.fn();
    let beforeStore = createAddMenuStore({
      listWorkspaceTree: vi.fn(() => (beforeStore.selectedWorkspacePath === '/repo-a' ? listA.promise : listC.promise)),
      readWorkspaceFile: vi.fn(async (p: string) => ({ ok: true, path: p, content: `content:${beforeStore.selectedWorkspacePath}:${p}`, truncated: false })),
    });
    const m2 = mountAddMenu(() => beforeStore, { onClose: onCloseBefore });
    let listTree = m2.render();
    (findElements(listTree, (el) => el.type === 'button' && extractText(el).includes('Mentions / Project Files'))[0]!.props.onClick as () => void)();
    listTree = m2.render();
    expect(extractText(listTree)).toContain('Loading files');

    // Switch workspace to /repo-c while keeping sess-a before listA resolves
    beforeStore = {
      ...beforeStore,
      activeSession: { sessionId: 'sess-a', workspacePath: '/repo-c' },
      selectedWorkspacePath: '/repo-c',
    } as OsmatProductStore;
    listTree = m2.render();
    expect(findElements(listTree, (el) => el.props.className === 'composer-ws-dir-row')).toHaveLength(0);
    expect(extractText(listTree)).not.toContain('Loading files');
    expect(findElements(listTree, (el) => el.type === 'button' && extractText(el).includes('Mentions / Project Files'))).toHaveLength(1);

    // Late resolution from /repo-a must be discarded and must not leave loading stuck
    listA.resolve([{ path: 'old-repo-file.ts', isDir: false }]);
    await flushMicrotasks();
    listTree = m2.render();
    expect(findElements(listTree, (el) => el.props.className === 'composer-ws-dir-row')).toHaveLength(0);
    expect(extractText(listTree)).not.toContain('Loading files');

    // User can continue operating in /repo-c
    (findElements(listTree, (el) => el.type === 'button' && extractText(el).includes('Mentions / Project Files'))[0]!.props.onClick as () => void)();
    listC.resolve([{ path: 'fresh-c.ts', isDir: false }]);
    await flushMicrotasks();
    listTree = m2.render();
    const freshRows = findElements(listTree, (el) => el.props.className === 'composer-ws-dir-row');
    expect(freshRows.map(extractText)).toEqual(['fresh-c.ts']);
    (freshRows[0]!.props.onClick as () => void)();
    await flushMicrotasks();
    expect(beforeStore.readWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(beforeStore.addQuote).toHaveBeenCalledWith('fresh-c.ts', 'content:/repo-c:fresh-c.ts');
    expect(onCloseBefore).toHaveBeenCalledTimes(1);
    m2.unmount();

    // Order 2: switch workspace AFTER A's list resolves (same sess-a) -> drops old rows, blocks stale click, allows C
    const onCloseAfter = vi.fn();
    let afterStore = createAddMenuStore({
      listWorkspaceTree: vi.fn(async () =>
        afterStore.selectedWorkspacePath === '/repo-a'
          ? [{ path: 'same-name.ts', isDir: false }]
          : [{ path: 'c-only.ts', isDir: false }],
      ),
      readWorkspaceFile: vi.fn(async (p: string) => ({ ok: true, path: p, content: `content:${afterStore.selectedWorkspacePath}:${p}`, truncated: false })),
    });
    const m3 = mountAddMenu(() => afterStore, { onClose: onCloseAfter });
    let afterTree = m3.render();
    (findElements(afterTree, (el) => el.type === 'button' && extractText(el).includes('Mentions / Project Files'))[0]!.props.onClick as () => void)();
    await flushMicrotasks();
    afterTree = m3.render();
    const staleRowA = findElements(afterTree, (el) => el.props.className === 'composer-ws-dir-row')[0]!;
    expect(extractText(staleRowA)).toBe('same-name.ts');

    // Keep sess-a, switch both activeSession.workspacePath and selectedWorkspacePath to /repo-c
    afterStore = {
      ...afterStore,
      activeSession: { sessionId: 'sess-a', workspacePath: '/repo-c' },
      selectedWorkspacePath: '/repo-c',
    } as OsmatProductStore;
    afterTree = m3.render();

    // Old row from A must no longer be rendered, and even invoking its cached click handler must not read from C
    expect(findElements(afterTree, (el) => el.props.className === 'composer-ws-dir-row')).toHaveLength(0);
    expect(extractText(afterTree)).not.toContain('same-name.ts');
    expect(extractText(afterTree)).not.toContain('Loading files');
    (staleRowA.props.onClick as () => void)();
    await flushMicrotasks();
    expect(afterStore.readWorkspaceFile).not.toHaveBeenCalled();
    expect(afterStore.addQuote).not.toHaveBeenCalled();
    expect(onCloseAfter).not.toHaveBeenCalled();

    // User can reopen files in /repo-c and quote a file from C's list
    (findElements(afterTree, (el) => el.type === 'button' && extractText(el).includes('Mentions / Project Files'))[0]!.props.onClick as () => void)();
    await flushMicrotasks();
    afterTree = m3.render();
    const cRows = findElements(afterTree, (el) => el.props.className === 'composer-ws-dir-row');
    expect(cRows.map(extractText)).toEqual(['c-only.ts']);
    (cRows[0]!.props.onClick as () => void)();
    await flushMicrotasks();
    expect(afterStore.readWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(afterStore.readWorkspaceFile).toHaveBeenCalledWith('c-only.ts');
    expect(afterStore.addQuote).toHaveBeenCalledWith('c-only.ts', 'content:/repo-c:c-only.ts');
    expect(onCloseAfter).toHaveBeenCalledTimes(1);
    m3.unmount();
  });

  it('discards out-of-order listWorkspaceTree response when a newer request starts', async () => {
    const req1 = deferred<Array<{ path: string; isDir: boolean }>>();
    const req2 = deferred<Array<{ path: string; isDir: boolean }>>();
    let callCount = 0;
    const store = createAddMenuStore({
      listWorkspaceTree: vi.fn(() => {
        callCount += 1;
        return callCount === 1 ? req1.promise : req2.promise;
      }),
    });
    const m = mountAddMenu(() => store);

    let tree = m.render();
    // Start request #1 (slow)
    (findElements(tree, (el) => el.type === 'button' && extractText(el).includes('Mentions / Project Files'))[0]!.props.onClick as () => void)();
    tree = m.render();
    // Go back and start request #2 (fast)
    (findElements(tree, (el) => el.props.className === 'remote-card-mini-copy')[0]!.props.onClick as () => void)();
    tree = m.render();
    (findElements(tree, (el) => el.type === 'button' && extractText(el).includes('Mentions / Project Files'))[0]!.props.onClick as () => void)();
    tree = m.render();

    req2.resolve([{ path: 'fresh.ts', isDir: false }]);
    await flushMicrotasks();
    tree = m.render();
    expect(findElements(tree, (el) => el.props.className === 'composer-ws-dir-row').map(extractText)).toEqual(['fresh.ts']);

    // Request #1 resolves late — must NOT overwrite fresh.ts
    req1.resolve([{ path: 'stale.ts', isDir: false }]);
    await flushMicrotasks();
    tree = m.render();
    expect(findElements(tree, (el) => el.props.className === 'composer-ws-dir-row').map(extractText)).toEqual(['fresh.ts']);
    m.unmount();
  });

  it('deduplicates rapid double-clicks on the same file and allows retry after failure', async () => {
    const firstRead = deferred<{ ok: boolean; path: string; content: string; truncated: boolean }>();
    const secondRead = deferred<{ ok: boolean; path: string; content: string; truncated: boolean }>();
    let reads = 0;
    const onClose = vi.fn();
    const store = createAddMenuStore({
      readWorkspaceFile: vi.fn(() => {
        reads += 1;
        return reads === 1 ? firstRead.promise : secondRead.promise;
      }),
    });
    const m = mountAddMenu(() => store, { onClose });

    let tree = m.render();
    (findElements(tree, (el) => el.type === 'button' && extractText(el).includes('Mentions / Project Files'))[0]!.props.onClick as () => void)();
    await flushMicrotasks();
    tree = m.render();

    const row = findElements(tree, (el) => el.props.className === 'composer-ws-dir-row')[0]!;
    // Rapid double-click within same tick
    (row.props.onClick as () => void)();
    (row.props.onClick as () => void)();
    expect(store.readWorkspaceFile).toHaveBeenCalledTimes(1);

    // Button is marked disabled while in-flight
    tree = m.render();
    const rowInFlight = findElements(tree, (el) => el.props.className === 'composer-ws-dir-row')[0]!;
    expect(rowInFlight.props.disabled).toBe(true);

    // Reject first attempt -> shows English error toast & unlocks retry
    firstRead.reject(new Error('disk timeout'));
    await flushMicrotasks();
    expect(store.pushToast).toHaveBeenCalledWith('Unable to read workspace file');
    expect(store.addQuote).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    // Retry succeeds
    tree = m.render();
    const rowRetry = findElements(tree, (el) => el.props.className === 'composer-ws-dir-row')[0]!;
    expect(rowRetry.props.disabled).toBe(false);
    (rowRetry.props.onClick as () => void)();
    expect(store.readWorkspaceFile).toHaveBeenCalledTimes(2);

    secondRead.resolve({ ok: true, path: 'README.md', content: 'retried ok', truncated: false });
    await flushMicrotasks();
    expect(store.addQuote).toHaveBeenCalledTimes(1);
    expect(store.addQuote).toHaveBeenCalledWith('README.md', 'retried ok');
    expect(onClose).toHaveBeenCalledTimes(1);
    m.unmount();
  });

  it('locks all file rows across alternating A -> B -> A clicks while pending and allows retry after failure', async () => {
    const firstReadA = deferred<{ ok: boolean; path: string; content: string; truncated: boolean }>();
    const retryReadA = deferred<{ ok: boolean; path: string; content: string; truncated: boolean }>();
    let reads = 0;
    const onClose = vi.fn();
    const store = createAddMenuStore({
      listWorkspaceTree: vi.fn(async () => [
        { path: 'alpha.ts', isDir: false },
        { path: 'beta.ts', isDir: false },
      ]),
      readWorkspaceFile: vi.fn(() => {
        reads += 1;
        return reads === 1 ? firstReadA.promise : retryReadA.promise;
      }),
    });
    const m = mountAddMenu(() => store, { onClose });

    let tree = m.render();
    (findElements(tree, (el) => el.type === 'button' && extractText(el).includes('Mentions / Project Files'))[0]!.props.onClick as () => void)();
    await flushMicrotasks();
    tree = m.render();

    const getRows = () => findElements(tree, (el) => el.props.className === 'composer-ws-dir-row');

    // Click A -> re-render
    (getRows()[0]!.props.onClick as () => void)();
    tree = m.render();
    expect(getRows().map((r) => r.props.disabled)).toEqual([true, true]);

    // Click B while A is pending -> re-render (must be blocked synchronously)
    (getRows()[1]!.props.onClick as () => void)();
    tree = m.render();
    expect(getRows().map((r) => r.props.disabled)).toEqual([true, true]);

    // Click A again while A is still pending -> re-render (must NOT trigger duplicate read of A)
    (getRows()[0]!.props.onClick as () => void)();
    tree = m.render();
    expect(store.readWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(store.readWorkspaceFile).toHaveBeenCalledWith('alpha.ts');

    // Fail A -> unlocks all rows so A can be retried
    firstReadA.reject(new Error('read failed'));
    await flushMicrotasks();
    tree = m.render();
    expect(store.pushToast).toHaveBeenCalledWith('Unable to read workspace file');
    expect(getRows().map((r) => r.props.disabled)).toEqual([false, false]);

    // Retry A -> succeeds
    (getRows()[0]!.props.onClick as () => void)();
    expect(store.readWorkspaceFile).toHaveBeenCalledTimes(2);
    retryReadA.resolve({ ok: true, path: 'alpha.ts', content: 'alpha ok', truncated: false });
    await flushMicrotasks();
    expect(store.addQuote).toHaveBeenCalledTimes(1);
    expect(store.addQuote).toHaveBeenCalledWith('alpha.ts', 'alpha ok');
    expect(onClose).toHaveBeenCalledTimes(1);
    m.unmount();
  });

  it('shows Chinese error toast when readWorkspaceFile rejects in zh locale', async () => {
    mockLocale = 'zh';
    const onClose = vi.fn();
    const store = createAddMenuStore({
      readWorkspaceFile: vi.fn(async () => {
        throw new Error('EACCES');
      }),
    });
    const m = mountAddMenu(() => store, { onClose });

    let tree = m.render();
    (findElements(tree, (el) => el.type === 'button' && extractText(el).includes('引用项目文件'))[0]!.props.onClick as () => void)();
    await flushMicrotasks();
    tree = m.render();
    (findElements(tree, (el) => el.props.className === 'composer-ws-dir-row')[0]!.props.onClick as () => void)();
    await flushMicrotasks();

    expect(store.pushToast).toHaveBeenCalledWith('无法读取该工作区文件');
    expect(store.addQuote).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    m.unmount();
  });

  it('hides Mentions / Project Files when hideWorkspaceFiles=true and gates it from OsmatRemoteComposer on remote launch', () => {
    const store = createAddMenuStore();
    const m = mountAddMenu(() => store, { hideWorkspaceFiles: true });
    const tree = m.render();

    expect(findElements(tree, (el) => el.type === 'button' && extractText(el).includes('Mentions / Project Files'))).toHaveLength(0);
    expect(findElements(tree, (el) => el.type === 'button' && extractText(el).includes('Folder'))).toHaveLength(1);
    expect(findElements(tree, (el) => el.type === 'button' && extractText(el).includes('Files'))).toHaveLength(1);
    m.unmount();

    // Verify OsmatRemoteComposer passes hideWorkspaceFiles={true} on activeRemoteLaunch and false on local session
    const RawComposer = (OsmatRemoteComposer as unknown as { type: (p: Record<string, unknown>) => ReactElement }).type;
    const composerStore = {
      activeSession: null,
      connectionMode: 'server-hub',
      hostCapabilities: { platform: 'win32', workspaceRoot: '/local/osmat' },
      selectedWorkspacePath: '/local/osmat',
      workspaces: [{ id: 'ws-local', path: '/local/osmat', label: 'osmat', exists: true }],
      models: [{ id: 'gpt-5', displayName: 'GPT-5', provider: 'openai', contextWindow: 128_000, supportsVision: true, supportsTools: true }],
      agents: [{ id: 'osmat', label: 'Osmat', kind: 'builtin', available: true, launchable: true }],
      selectedModelId: 'gpt-5',
      selectedAgentId: 'osmat',
      effortLevel: '',
      harnessMode: 'omo-guarded',
      strengthProfile: 'auto',
      skills: [],
      checkpoints: [],
      quotes: [],
      attachedImages: [],
      queuedPrompt: '',
      queuedPrompts: [],
      pendingApproval: null,
      streamingRun: null,
      setComposerText: vi.fn(),
      setSelectedAgentId: vi.fn(),
      setEffortLevel: vi.fn(),
      selectWorkspacePath: vi.fn(async () => ({ ok: true })),
      pushToast: vi.fn(),
      removeQuote: vi.fn(),
      enqueuePrompt: vi.fn(),
      resolvePendingApproval: vi.fn(),
      openContextSidebar: vi.fn(),
      setSettingsOpen: vi.fn(),
      listWorkspaceTree: vi.fn(async () => []),
      readWorkspaceFile: vi.fn(async () => ({ ok: false })),
      abortRun: vi.fn(),
    } as unknown as OsmatProductStore;

    const renderComposer = (withRemoteLaunch: boolean) => {
      const ch = createHookHarness();
      const doRender = () => {
        const t = renderWithHarness(ch, () =>
          RawComposer({
            store: composerStore,
            isMobile: false,
            ...(withRemoteLaunch
              ? {
                initialRemoteLaunchTarget: {
                  runnerId: 'runner-pc',
                  runnerName: 'DevPC',
                  workspacePath: 'ws-remote',
                  displayPath: '/srv/remote-app',
                  label: 'remote-app',
                  agentType: 'codex',
                  agentLabel: 'Codex',
                },
              }
              : {}),
          }),
        );
        flushEffects(ch);
        return t;
      };
      let ct = doRender();
      const addBtn = findElements(ct, (el) => el.type === 'button' && String(el.props.className ?? '').includes('is-add-plus'))[0]!;
      (addBtn.props.onClick as () => void)();
      ct = doRender();
      const popover = findElements(ct, (el) => el.type === ComposerAddMenuPopover)[0]!;
      unmountHarness(ch);
      return popover;
    };

    expect(renderComposer(true).props.hideWorkspaceFiles).toBe(true);
    expect(renderComposer(false).props.hideWorkspaceFiles).toBe(false);
  });
});
