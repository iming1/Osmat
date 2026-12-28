import type { ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  LocalMcpConfigResponse,
  LocalMcpReconnectResponse,
  LocalMcpScope,
  LocalMcpStatusResponse,
} from '../src/state/localMcpApi';
import type { OsmatProductStore } from '../src/types/product';

function collectElements(node: ReactNode, out: ReactElement<Record<string, unknown>>[] = []): ReactElement<Record<string, unknown>>[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.props) {
    out.push(el);
    collectElements(el.props.children as ReactNode, out);
  }
  return out;
}

function textContent(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (!node || typeof node !== 'object') return '';
  if (Array.isArray(node)) return node.map(textContent).join('');
  const el = node as ReactElement<Record<string, unknown>>;
  return el.props ? textContent(el.props.children as ReactNode) : '';
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

async function mountPanel(opts: {
  fetchStatus: () => Promise<LocalMcpStatusResponse>;
  reconnect?: (server: string, workspacePath?: string) => Promise<LocalMcpReconnectResponse>;
}) {
  vi.resetModules();

  const refs: Array<{ current: unknown }> = [];
  const states: Array<{ value: unknown }> = [];
  const memos: Array<{ deps?: unknown[]; value: unknown }> = [];
  const callbacks: Array<{ deps?: unknown[]; fn: unknown }> = [];
  const effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }> = [];
  let pendingEffects: Array<() => void> = [];
  let refIdx = 0;
  let stateIdx = 0;
  let memoIdx = 0;
  let cbIdx = 0;
  let effectIdx = 0;
  let idIdx = 0;

  const depsChanged = (prev?: unknown[], next?: unknown[]) =>
    !prev || !next || prev.length !== next.length || next.some((d, i) => !Object.is(d, prev[i]));

  vi.doMock('react', async () => {
    const actual = await vi.importActual<typeof import('react')>('react');
    return {
      ...actual,
      useId: () => `:state-sync-test-${idIdx++}:`,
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
      useMemo: <T,>(factory: () => T, deps?: unknown[]) => {
        const idx = memoIdx++;
        if (!memos[idx] || depsChanged(memos[idx]!.deps, deps)) {
          memos[idx] = { deps, value: factory() };
        }
        return memos[idx]!.value as T;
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

  vi.doMock('../src/i18n/messages', () => ({ useI18n: () => ({ locale: 'en' }) }));

  const fetchLocalMcpStatus = vi.fn(opts.fetchStatus);
  const fetchLocalMcpConfig = vi.fn(async (scope: LocalMcpScope): Promise<LocalMcpConfigResponse> => ({
    ok: true,
    scope,
    path: scope === 'global' ? '/home/example/.Osmat/mcp.json' : '/repo/app/.Osmat/mcp.json',
    exists: true,
    content: '{\n  "mcpServers": {}\n}\n',
    valid: true,
  }));
  const reconnectLocalMcpServerApi = vi.fn(
    opts.reconnect ?? (async () => ({ ok: false, error: 'unused', message: 'unused' })),
  );

  vi.doMock('../src/state/localMcpApi', async () => {
    const actual = await vi.importActual<typeof import('../src/state/localMcpApi')>('../src/state/localMcpApi');
    return {
      ...actual,
      fetchLocalMcpStatus,
      fetchLocalMcpConfig,
      reconnectLocalMcpServerApi,
    };
  });

  const { SettingsLocalMcpPanel } = await import('../src/components/SettingsLocalMcpPanel');
  const { LocalMcpCatalogDialog } = await import('../src/components/LocalMcpCatalogDialog');

  const store = {
    connectionMode: 'server-hub',
    selectedWorkspacePath: '/repo/app',
    activeSession: null,
    hostCapabilities: { workspaceRoot: '' },
    pushToast: vi.fn(),
    refreshCompiledPrompt: vi.fn(async () => undefined),
  } as unknown as OsmatProductStore;

  const render = () => {
    refIdx = 0;
    stateIdx = 0;
    memoIdx = 0;
    cbIdx = 0;
    effectIdx = 0;
    pendingEffects = [];
    const tree = SettingsLocalMcpPanel({ store, onBack: vi.fn() });
    const toRun = pendingEffects.slice();
    pendingEffects = [];
    for (const run of toRun) run();
    return { tree, elements: collectElements(tree) };
  };

  const cleanup = () => {
    for (const eff of effects) {
      if (typeof eff?.cleanup === 'function') eff.cleanup();
    }
  };

  return { render, cleanup, store, reconnectLocalMcpServerApi, LocalMcpCatalogDialog };
}

describe('SettingsLocalMcpPanel state synchronization', () => {
  afterEach(() => {
    vi.doUnmock('react');
    vi.doUnmock('../src/i18n/messages');
    vi.doUnmock('../src/state/localMcpApi');
    vi.restoreAllMocks();
  });

  it('refreshes compiled prompt after successful reconnect and skips refresh on failure', async () => {
    let shouldSucceed = true;
    const harness = await mountPanel({
      fetchStatus: async () => ({
        ok: true,
        servers: [
          {
            name: 'filesystem',
            scope: 'global',
            source: 'home',
            transport: 'stdio',
            status: 'failed',
            toolCount: 0,
            tools: [],
            error: 'offline',
            checkedAt: '2026-12-26T00:00:00.000Z',
          },
        ],
        configuredNamesByScope: { global: ['filesystem'], workspace: [] },
        configPaths: { global: '/home/example/.Osmat/mcp.json', workspace: '/repo/app/.Osmat/mcp.json' },
        configErrors: [],
        checkedAt: '2026-12-26T00:00:00.000Z',
      }),
      reconnect: async () =>
        shouldSucceed
          ? {
              ok: true,
              server: {
                name: 'filesystem',
                scope: 'global',
                source: 'home',
                transport: 'stdio',
                status: 'connected',
                toolCount: 4,
                tools: [{ name: 'read_file', description: 'Read a file' }],
                error: null,
                checkedAt: '2026-12-26T00:01:00.000Z',
              },
            }
          : { ok: false, error: 'reconnect_failed', message: 'Connection refused' },
    });

    harness.render();
    await flushMicrotasks();
    let { elements } = harness.render();

    const reconnectBtn = elements.find((el) => el.type === 'button' && textContent(el).trim() === 'Reconnect');
    expect(reconnectBtn).toBeTruthy();

    await (reconnectBtn!.props.onClick as () => Promise<void>)();
    expect(harness.reconnectLocalMcpServerApi).toHaveBeenCalledWith('filesystem', '/repo/app');
    expect(harness.store.refreshCompiledPrompt).toHaveBeenCalledTimes(1);
    expect(harness.store.refreshCompiledPrompt).toHaveBeenCalledWith(true);

    shouldSucceed = false;
    ({ elements } = harness.render());
    const reconnectBtnAgain = elements.find((el) => el.type === 'button' && textContent(el).trim() === 'Reconnect');
    await (reconnectBtnAgain!.props.onClick as () => Promise<void>)();
    expect(harness.store.refreshCompiledPrompt).toHaveBeenCalledTimes(1);
    harness.cleanup();
  });

  it('passes shadowed workspace names from configuredNamesByScope to LocalMcpCatalogDialog and falls back to servers when absent', async () => {
    const withInventory = await mountPanel({
      fetchStatus: async () => ({
        ok: true,
        // Merged effective list only shows the global entry because global shadows workspace
        servers: [
          {
            name: 'github',
            scope: 'global',
            source: 'home',
            transport: 'stdio',
            status: 'connected',
            toolCount: 2,
            tools: [],
            error: null,
            checkedAt: '2026-12-26T00:00:00.000Z',
          },
        ],
        configuredNamesByScope: {
          global: ['github'],
          workspace: ['github', 'filesystem'],
        },
        configPaths: { global: '/home/example/.Osmat/mcp.json', workspace: '/repo/app/.Osmat/mcp.json' },
        configErrors: [],
        checkedAt: '2026-12-26T00:00:00.000Z',
      }),
    });

    withInventory.render();
    await flushMicrotasks();
    let { elements } = withInventory.render();
    const browseBtn = elements.find((el) => el.type === 'button' && textContent(el).trim() === 'Browse Catalog');
    (browseBtn!.props.onClick as () => void)();
    ({ elements } = withInventory.render());

    const dialog = elements.find((el) => el.type === withInventory.LocalMcpCatalogDialog);
    expect(dialog).toBeTruthy();
    const names = dialog!.props.existingNamesByScope as { global: ReadonlySet<string>; workspace: ReadonlySet<string> };
    expect(Array.from(names.global)).toEqual(['github']);
    expect(Array.from(names.workspace)).toEqual(['github', 'filesystem']);
    withInventory.cleanup();

    // Backward compatibility: older server without configuredNamesByScope falls back to servers
    const withoutInventory = await mountPanel({
      fetchStatus: async () => ({
        ok: true,
        servers: [
          {
            name: 'github',
            scope: 'global',
            source: 'home',
            transport: 'stdio',
            status: 'connected',
            toolCount: 2,
            tools: [],
            error: null,
            checkedAt: '2026-12-26T00:00:00.000Z',
          },
          {
            name: 'filesystem',
            scope: 'workspace',
            source: 'project',
            transport: 'stdio',
            status: 'unapproved',
            toolCount: 0,
            tools: [],
            error: null,
            checkedAt: '2026-12-26T00:00:00.000Z',
          },
        ],
        configPaths: { global: '/home/example/.Osmat/mcp.json', workspace: '/repo/app/.Osmat/mcp.json' },
        configErrors: [],
        checkedAt: '2026-12-26T00:00:00.000Z',
      }),
    });

    withoutInventory.render();
    await flushMicrotasks();
    ({ elements } = withoutInventory.render());
    const browseFallback = elements.find((el) => el.type === 'button' && textContent(el).trim() === 'Browse Catalog');
    (browseFallback!.props.onClick as () => void)();
    ({ elements } = withoutInventory.render());

    const fallbackDialog = elements.find((el) => el.type === withoutInventory.LocalMcpCatalogDialog);
    const fallbackNames = fallbackDialog!.props.existingNamesByScope as {
      global: ReadonlySet<string>;
      workspace: ReadonlySet<string>;
    };
    expect(Array.from(fallbackNames.global)).toEqual(['github']);
    expect(Array.from(fallbackNames.workspace)).toEqual(['filesystem']);
    withoutInventory.cleanup();
  });
});
