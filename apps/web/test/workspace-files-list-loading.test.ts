/**
 * Regression tests for `ContextWorkspaceFilesPanel` persistent list mounting,
 * stale-row action disabling during subfolder navigation, and identity resets
 * (`workspace-files-list-loading.test.ts`).
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MESSAGES } from '../src/i18n/messages';
import type { DovetPluginStore } from '../src/state/useDovetPluginStore';
import type { OsmatProductStore } from '../src/types/product';

type AnyEl = ReactElement<Record<string, unknown>>;
type TreeItem = { path: string; name: string; isDir: boolean; sizeBytes: number; updatedAt: string };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function makeMinimalStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    selectedWorkspacePath: '/tmp/ws-a',
    rightSidebarOpen: true,
    rightSidebarTab: 'files',
    settingsOpen: false,
    listWorkspaceTree: vi.fn(async () => []),
    readWorkspaceFile: vi.fn(async (path: string) => ({ ok: true, path, content: '', truncated: false })),
    addQuote: vi.fn(),
    pushToast: vi.fn(),
    ...overrides,
  } as unknown as OsmatProductStore;
}

function makeDovetPlugin(overrides: Partial<DovetPluginStore> = {}): DovetPluginStore {
  return {
    config: { enabled: true },
    sending: false,
    deliverFile: vi.fn(async () => true),
    ...overrides,
  } as unknown as DovetPluginStore;
}

function extractText(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (typeof node === 'object') {
    const el = node as AnyEl;
    if (typeof el.type === 'function') {
      return extractText((el.type as (props: Record<string, unknown>) => ReactNode)(el.props));
    }
    return extractText(el.props?.children as ReactNode);
  }
  return '';
}

function collectElements(node: ReactNode, out: AnyEl[] = []): AnyEl[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  const el = node as AnyEl;
  if (typeof el.type === 'function') {
    collectElements((el.type as (props: Record<string, unknown>) => ReactNode)(el.props), out);
    return out;
  }
  if (el.props) {
    out.push(el);
    collectElements(el.props.children as ReactNode, out);
  }
  return out;
}

function findButtonContaining(tree: ReactNode, text: string): AnyEl | undefined {
  return collectElements(tree).find(
    (el) => el.type === 'button' && extractText(el.props.children as ReactNode).includes(text),
  );
}

function findAlerts(tree: ReactNode): string[] {
  return collectElements(tree)
    .filter((el) => el.props.role === 'alert')
    .map((el) => extractText(el.props.children as ReactNode).trim());
}

function findFileList(tree: ReactNode): AnyEl | undefined {
  return collectElements(tree).find(
    (el) => typeof el.props.className === 'string' && el.props.className.split(/\s+/).includes('ctx-file-list'),
  );
}

function findPathText(tree: ReactNode): string {
  const el = collectElements(tree).find(
    (item) => typeof item.props.className === 'string' && item.props.className.split(/\s+/).includes('ctx-path-text'),
  );
  return el ? extractText(el).trim() : '';
}

function activateButton(btn: AnyEl, mode: 'click' | 'Enter' | ' '): boolean {
  if (btn.props.disabled) return false;
  const onClick = btn.props.onClick as ((ev?: { type: string; key?: string }) => void) | undefined;
  onClick?.(mode === 'click' ? { type: 'click' } : { type: 'keydown', key: mode });
  return true;
}

async function flushMicrotasks(ticks = 8): Promise<void> {
  for (let i = 0; i < ticks; i += 1) await Promise.resolve();
}

async function mountFilesPanel() {
  vi.resetModules();
  const refs: Array<{ current: unknown }> = [];
  const states: Array<{ value: unknown }> = [];
  const callbacks: Array<{ deps?: unknown[]; fn: unknown }> = [];
  const effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }> = [];
  let pendingEffects: Array<() => void> = [];
  let refIdx = 0;
  let stateIdx = 0;
  let cbIdx = 0;
  let effectIdx = 0;

  const depsChanged = (prev?: unknown[], next?: unknown[]) =>
    !prev || !next || prev.length !== next.length || next.some((d, i) => !Object.is(d, prev[i]));

  vi.doMock('react', async () => {
    const actual = await vi.importActual<typeof import('react')>('react');
    return {
      ...actual,
      useRef: <T,>(init: T) => {
        const idx = refIdx++;
        if (!refs[idx]) refs[idx] = { current: init };
        return refs[idx];
      },
      useState: <T,>(init: T | (() => T)) => {
        const idx = stateIdx++;
        if (!states[idx]) states[idx] = { value: typeof init === 'function' ? (init as () => T)() : init };
        return [
          states[idx]!.value as T,
          (next: T | ((prev: T) => T)) => {
            states[idx]!.value = typeof next === 'function' ? (next as (p: T) => T)(states[idx]!.value as T) : next;
          },
        ] as const;
      },
      useCallback: <T,>(fn: T, deps?: unknown[]) => {
        const idx = cbIdx++;
        if (!callbacks[idx] || depsChanged(callbacks[idx]!.deps, deps)) {
          callbacks[idx] = { deps, fn };
        }
        return callbacks[idx]!.fn as T;
      },
      useEffect: (effect: () => (() => void) | void, deps?: unknown[]) => {
        const idx = effectIdx++;
        const prev = effects[idx];
        if (!prev || depsChanged(prev.deps, deps)) {
          pendingEffects.push(() => {
            if (typeof prev?.cleanup === 'function') prev.cleanup();
            effects[idx] = { deps, cleanup: effect() };
          });
        }
      },
    };
  });
  vi.doMock('../src/i18n/messages', () => ({
    useI18n: () => ({ t: MESSAGES.zh }),
  }));
  vi.doMock('../src/components/ScrollableCodeRegion', () => ({
    ScrollableCodeRegion: ({ children, ...rest }: Record<string, unknown>) => ({
      type: 'pre',
      props: { ...rest, children },
    }),
  }));

  const mod = await import('../src/components/ContextWorkspaceFilesPanel');
  return {
    render: (props: Parameters<typeof mod.ContextWorkspaceFilesPanel>[0]) => {
      refIdx = 0;
      stateIdx = 0;
      cbIdx = 0;
      effectIdx = 0;
      pendingEffects = [];
      const tree = mod.ContextWorkspaceFilesPanel(props);
      const toRun = pendingEffects;
      pendingEffects = [];
      for (const run of toRun) run();
      return tree;
    },
    unmount: () => {
      for (const eff of effects) {
        if (typeof eff?.cleanup === 'function') eff.cleanup();
      }
    },
  };
}

describe('ContextWorkspaceFilesPanel loading, stale-row guard, and identity reset', () => {
  it('keeps .ctx-file-list mounted with aria-busy during refresh/subfolder load and preserves entries on same-dir error', async () => {
    const rootItems: TreeItem[] = [
      { path: 'src', name: 'src', isDir: true, sizeBytes: 0, updatedAt: '' },
      { path: 'README.md', name: 'README.md', isDir: false, sizeBytes: 256, updatedAt: '' },
    ];
    const pending: Array<{ resolve: (items: TreeItem[]) => void; reject: (err: Error) => void }> = [];
    const listWorkspaceTree = vi.fn<OsmatProductStore['listWorkspaceTree']>(
      () => new Promise<TreeItem[]>((resolve, reject) => { pending.push({ resolve, reject }); }),
    );
    const store = makeMinimalStore({ selectedWorkspacePath: '/tmp/ws-a', listWorkspaceTree });
    const panel = await mountFilesPanel();

    // 1. Initial empty loading exposes role="status" + aria-live="polite"
    panel.render({ store, refresh: 0 });
    let tree = panel.render({ store, refresh: 0 });
    const statusEl = collectElements(tree).find((el) => el.props.role === 'status');
    expect(statusEl?.props['aria-live']).toBe('polite');
    expect(findFileList(tree)).toBeUndefined();

    pending.shift()!.resolve(rootItems);
    await flushMicrotasks();
    tree = panel.render({ store, refresh: 0 });
    expect(findFileList(tree)?.props['aria-busy']).toBe(false);
    expect(String(findFileList(tree)?.props.className)).not.toContain('is-loading');

    // 2. Refresh while populated keeps .ctx-file-list mounted with aria-busy + is-loading
    panel.render({ store, refresh: 1 });
    tree = panel.render({ store, refresh: 1 });
    const refreshingList = findFileList(tree);
    expect(refreshingList?.props['aria-busy']).toBe(true);
    expect(String(refreshingList?.props.className)).toContain('is-loading');
    expect(extractText(refreshingList)).toContain('README.md');

    // 3. Same-directory refresh error keeps loaded entries visible alongside role="alert"
    pending.shift()!.reject(new Error('Refresh timeout'));
    await flushMicrotasks();
    tree = panel.render({ store, refresh: 1 });
    expect(findAlerts(tree)).toEqual([expect.stringContaining('Refresh timeout')]);
    expect(findFileList(tree)?.props['aria-busy']).toBe(false);
    expect(extractText(findFileList(tree))).toContain('README.md');

    // 4. Subfolder load keeps .ctx-file-list mounted while pending, then clears parent entries on error
    (findButtonContaining(tree, 'src')!.props.onClick as () => void)();
    panel.render({ store, refresh: 1 });
    tree = panel.render({ store, refresh: 1 });
    expect(findFileList(tree)?.props['aria-busy']).toBe(true);

    pending.shift()!.reject(new Error('Subfolder denied'));
    await flushMicrotasks();
    tree = panel.render({ store, refresh: 1 });
    expect(findAlerts(tree)).toEqual([expect.stringContaining('Subfolder denied')]);
    expect(findFileList(tree)).toBeUndefined();
    expect(extractText(tree)).not.toContain('README.md');
    expect(extractText(tree)).not.toContain('当前目录为空');
    panel.unmount();
  });

  it('disables stale row open and Dovet actions for mouse and keyboard during slow subfolder load while keeping same-dir refresh interactive', async () => {
    const rootItems: TreeItem[] = [
      { path: 'src', name: 'src', isDir: true, sizeBytes: 0, updatedAt: '' },
      { path: 'README.md', name: 'README.md', isDir: false, sizeBytes: 256, updatedAt: '' },
    ];
    const srcItems: TreeItem[] = [
      { path: 'src/README.md', name: 'README.md', isDir: false, sizeBytes: 512, updatedAt: '' },
    ];
    const pending: Array<{ subPath?: string; resolve: (items: TreeItem[]) => void }> = [];
    const listWorkspaceTree = vi.fn<OsmatProductStore['listWorkspaceTree']>(
      (subPath) => new Promise<TreeItem[]>((resolve) => { pending.push({ subPath, resolve }); }),
    );
    const readWorkspaceFile = vi.fn(async (path: string) => ({ ok: true, path, content: `content:${path}`, truncated: false }));
    const deliverFile = vi.fn(async () => true);
    const store = makeMinimalStore({ selectedWorkspacePath: '/tmp/ws-a', listWorkspaceTree, readWorkspaceFile });
    const dovetPlugin = makeDovetPlugin({ deliverFile });
    const panel = await mountFilesPanel();

    // Load root directory
    panel.render({ store, dovetPlugin, refresh: 0 });
    pending.shift()!.resolve(rootItems);
    await flushMicrotasks();
    let tree = panel.render({ store, dovetPlugin, refresh: 0 });

    // Same-directory refresh keeps buttons enabled and interactive
    panel.render({ store, dovetPlugin, refresh: 1 });
    tree = panel.render({ store, dovetPlugin, refresh: 1 });
    expect(findFileList(tree)?.props['aria-busy']).toBe(true);
    const refreshReadmeBtn = findButtonContaining(tree, 'README.md')!;
    const refreshDovetBtn = findButtonContaining(tree, 'Dovet')!;
    expect(refreshReadmeBtn.props.disabled).toBe(false);
    expect(refreshDovetBtn.props.disabled).toBe(false);
    expect(activateButton(refreshDovetBtn, 'click')).toBe(true);
    expect(deliverFile).toHaveBeenCalledWith('README.md', { workspacePath: '/tmp/ws-a' });
    deliverFile.mockClear();

    pending.shift()!.resolve(rootItems);
    await flushMicrotasks();
    tree = panel.render({ store, dovetPlugin, refresh: 1 });

    // Click 'src' and leave subfolder request pending -> stale root rows must be disabled for mouse & keyboard
    expect(activateButton(findButtonContaining(tree, 'src')!, 'click')).toBe(true);
    panel.render({ store, dovetPlugin, refresh: 1 });
    tree = panel.render({ store, dovetPlugin, refresh: 1 });

    expect(findPathText(tree)).toContain('src');
    expect(findFileList(tree)?.props['aria-busy']).toBe(true);
    const staleSrcBtn = findButtonContaining(tree, 'src')!;
    const staleReadmeBtn = findButtonContaining(tree, 'README.md')!;
    const staleDovetBtn = findButtonContaining(tree, 'Dovet')!;
    const parentBtn = findButtonContaining(tree, '上一级')!;
    expect(staleSrcBtn.props.disabled).toBe(true);
    expect(staleReadmeBtn.props.disabled).toBe(true);
    expect(staleDovetBtn.props.disabled).toBe(true);
    expect(parentBtn.props.disabled).toBeFalsy();

    // Mouse click and keyboard Enter/Space on disabled stale rows do not trigger open or deliver
    for (const mode of ['click', 'Enter', ' '] as const) {
      expect(activateButton(staleReadmeBtn, mode)).toBe(false);
      expect(activateButton(staleDovetBtn, mode)).toBe(false);
    }
    // Even direct programmatic handler invocation is guarded while stale
    (staleReadmeBtn.props.onClick as () => void)();
    (staleDovetBtn.props.onClick as () => void)();
    expect(readWorkspaceFile).not.toHaveBeenCalled();
    expect(deliverFile).not.toHaveBeenCalled();

    // Once 'src' resolves, new src/README.md row is enabled and delivers src/README.md
    pending.shift()!.resolve(srcItems);
    await flushMicrotasks();
    tree = panel.render({ store, dovetPlugin, refresh: 1 });
    expect(findFileList(tree)?.props['aria-busy']).toBe(false);
    const srcReadmeBtn = findButtonContaining(tree, 'README.md')!;
    const srcDovetBtn = findButtonContaining(tree, 'Dovet')!;
    expect(srcReadmeBtn.props.disabled).toBe(false);
    expect(srcDovetBtn.props.disabled).toBe(false);
    expect(activateButton(srcDovetBtn, 'Enter')).toBe(true);
    expect(deliverFile).toHaveBeenCalledWith('src/README.md', { workspacePath: '/tmp/ws-a' });
    expect(activateButton(srcReadmeBtn, ' ')).toBe(true);
    expect(readWorkspaceFile).toHaveBeenCalledWith('src/README.md', expect.any(AbortSignal));
    await flushMicrotasks();
    tree = panel.render({ store, dovetPlugin, refresh: 1 });

    // Navigating back to parent via 上一级 while slow-loading disables stale src/README.md row
    deliverFile.mockClear();
    readWorkspaceFile.mockClear();
    expect(activateButton(findButtonContaining(tree, '上一级')!, 'click')).toBe(true);
    tree = panel.render({ store, dovetPlugin, refresh: 1 });
    // First click closes preview; second click navigates to parent directory
    expect(activateButton(findButtonContaining(tree, '上一级')!, 'click')).toBe(true);
    panel.render({ store, dovetPlugin, refresh: 1 });
    tree = panel.render({ store, dovetPlugin, refresh: 1 });

    expect(findPathText(tree)).not.toContain('src');
    expect(findFileList(tree)?.props['aria-busy']).toBe(true);
    expect(findButtonContaining(tree, 'README.md')!.props.disabled).toBe(true);
    expect(findButtonContaining(tree, 'Dovet')!.props.disabled).toBe(true);
    (findButtonContaining(tree, 'Dovet')!.props.onClick as () => void)();
    expect(deliverFile).not.toHaveBeenCalled();
    panel.unmount();
  });

  it('clears files and resets subPath without stale-path fetch when switching workspace or remote session', async () => {
    const localCalls: Array<{ ws: string; subPath?: string }> = [];
    const makeLocalStore = (ws: string) => makeMinimalStore({
      selectedWorkspacePath: ws,
      listWorkspaceTree: vi.fn(async (subPath) => {
        localCalls.push({ ws, subPath });
        return subPath === 'src'
          ? [{ path: 'src/a.ts', name: 'a.ts', isDir: false, sizeBytes: 64, updatedAt: '' }]
          : [
              { path: 'src', name: 'src', isDir: true, sizeBytes: 0, updatedAt: '' },
              { path: `${ws.slice(-1)}.txt`, name: `${ws.slice(-1)}.txt`, isDir: false, sizeBytes: 32, updatedAt: '' },
            ];
      }),
    });
    const remoteCalls: Array<{ runnerId: string; hubSessionId: string; path: string }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const runnerId = new URL(url, 'http://localhost').pathname.split('/')[4] ?? '';
      const body = JSON.parse(String(init?.body ?? '{}')) as { hub_session_id?: string; path?: string };
      const hubSessionId = body.hub_session_id ?? '';
      const path = body.path ?? '';
      remoteCalls.push({ runnerId, hubSessionId, path });
      const entries = path === 'nested'
        ? [{ path: 'nested/r.ts', name: 'r.ts', isDir: false, sizeBytes: 16 }]
        : [
            { path: 'nested', name: 'nested', isDir: true, sizeBytes: 0 },
            { path: `${hubSessionId}.md`, name: `${hubSessionId}.md`, isDir: false, sizeBytes: 16 },
          ];
      return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), json: async () => ({ entries, truncated: false }) };
    }));

    const panel = await mountFilesPanel();
    const storeA = makeLocalStore('/tmp/ws-a');
    panel.render({ store: storeA, refresh: 0 });
    await flushMicrotasks();
    let tree = panel.render({ store: storeA, refresh: 0 });
    (findButtonContaining(tree, 'src')!.props.onClick as () => void)();
    panel.render({ store: storeA, refresh: 0 });
    await flushMicrotasks();
    expect(extractText(panel.render({ store: storeA, refresh: 0 }))).toContain('a.ts');

    // Switch local workspace -> resets subPath without fetching 'src' on ws-b
    const storeB = makeLocalStore('/tmp/ws-b');
    panel.render({ store: storeB, refresh: 0 });
    expect(findFileList(panel.render({ store: storeB, refresh: 0 }))).toBeUndefined();
    await flushMicrotasks();
    tree = panel.render({ store: storeB, refresh: 0 });
    expect(localCalls.filter((c) => c.ws === '/tmp/ws-b')).toEqual([{ ws: '/tmp/ws-b', subPath: undefined }]);
    expect(extractText(tree)).toContain('b.txt');

    // Switch to empty local workspace -> clears files and renders unselected-workspace card
    const emptyStore = makeLocalStore('');
    panel.render({ store: emptyStore, refresh: 0 });
    tree = panel.render({ store: emptyStore, refresh: 0 });
    expect(findFileList(tree)).toBeUndefined();
    expect(extractText(tree)).toContain('未选择工作区');

    // Switch remote session -> resets subPath without fetching 'nested' on r2/h2
    const remote1 = { runnerId: 'r1', hubSessionId: 'h1' } as never;
    const remote2 = { runnerId: 'r2', hubSessionId: 'h2' } as never;
    panel.render({ store: emptyStore, remote: remote1, refresh: 0 });
    await flushMicrotasks();
    tree = panel.render({ store: emptyStore, remote: remote1, refresh: 0 });
    (findButtonContaining(tree, 'nested')!.props.onClick as () => void)();
    panel.render({ store: emptyStore, remote: remote1, refresh: 0 });
    await flushMicrotasks();
    expect(extractText(panel.render({ store: emptyStore, remote: remote1, refresh: 0 }))).toContain('r.ts');

    panel.render({ store: emptyStore, remote: remote2, refresh: 0 });
    panel.render({ store: emptyStore, remote: remote2, refresh: 0 });
    await flushMicrotasks();
    tree = panel.render({ store: emptyStore, remote: remote2, refresh: 0 });
    expect(remoteCalls.filter((c) => c.hubSessionId === 'h2')).toEqual([{ runnerId: 'r2', hubSessionId: 'h2', path: '' }]);
    expect(extractText(tree)).toContain('h2.md');
    panel.unmount();
  });
});
