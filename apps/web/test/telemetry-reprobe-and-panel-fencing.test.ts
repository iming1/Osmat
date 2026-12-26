/**
 * Behavioral regression tests for:
 * - ContextHostTelemetryCard local runner re-probe triggers, sequence fencing, deduplication, and 10s timeout
 * - WindowsControlPanel monotonic manageSeqRef fencing and bounded timeout
 * - SettingsConnectionPanel AgentHub logout error, network, and timeout handling
 * - productConfigActions Chinese bind-failure guidance copy
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const hookHarness = vi.hoisted(() => {
  const states: unknown[] = [];
  const refs: Array<{ current: unknown }> = [];
  const callbacks: Array<{ fn: unknown; deps: unknown[] | undefined }> = [];
  const effectDeps: Array<unknown[] | undefined> = [];
  const effectCleanups: Array<(() => void) | null> = [];
  const pendingEffects: Array<{ idx: number; fn: () => void | (() => void) }> = [];
  let stateCursor = 0;
  let refCursor = 0;
  let callbackCursor = 0;
  let effectCursor = 0;
  let idCursor = 0;
  return {
    reset() {
      for (let i = 0; i < effectCleanups.length; i += 1) {
        effectCleanups[i]?.();
        effectCleanups[i] = null;
      }
      states.length = 0;
      refs.length = 0;
      callbacks.length = 0;
      effectDeps.length = 0;
      effectCleanups.length = 0;
      pendingEffects.length = 0;
      stateCursor = 0;
      refCursor = 0;
      callbackCursor = 0;
      effectCursor = 0;
      idCursor = 0;
    },
    beginRender() {
      stateCursor = 0;
      refCursor = 0;
      callbackCursor = 0;
      effectCursor = 0;
      idCursor = 0;
      pendingEffects.length = 0;
    },
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const idx = stateCursor++;
      if (!(idx in states)) {
        states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setter = (next: T | ((prev: T) => T)) => {
        states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(states[idx] as T) : next;
      };
      return [states[idx] as T, setter];
    },
    useRef<T>(initial: T): { current: T } {
      const idx = refCursor++;
      if (!(idx in refs)) {
        refs[idx] = { current: initial };
      }
      return refs[idx] as { current: T };
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]): T {
      const idx = callbackCursor++;
      const prev = callbacks[idx];
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps![i]));
      if (changed) {
        callbacks[idx] = { fn, deps: deps ? [...deps] : undefined };
      }
      return callbacks[idx].fn as T;
    },
    useMemo<T>(factory: () => T): T {
      return factory();
    },
    useId(): string {
      return `:r${idCursor++}:`;
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const idx = effectCursor++;
      const prev = effectDeps[idx];
      const changed =
        !deps ||
        !prev ||
        deps.length !== prev.length ||
        deps.some((d, i) => !Object.is(d, prev[i]));
      if (changed) {
        effectDeps[idx] = deps ? [...deps] : undefined;
        pendingEffects.push({ idx, fn });
      }
    },
    flushEffects() {
      const batch = pendingEffects.splice(0, pendingEffects.length);
      for (const item of batch) {
        effectCleanups[item.idx]?.();
        const cleanup = item.fn();
        effectCleanups[item.idx] = typeof cleanup === 'function' ? cleanup : null;
      }
    },
    unmount() {
      for (let i = 0; i < effectCleanups.length; i += 1) {
        effectCleanups[i]?.();
        effectCleanups[i] = null;
      }
    },
  };
});

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useState: hookHarness.useState,
    useRef: hookHarness.useRef,
    useCallback: hookHarness.useCallback,
    useMemo: hookHarness.useMemo,
    useId: hookHarness.useId,
    useEffect: hookHarness.useEffect,
  };
});

vi.mock('../src/state/useHostTelemetry', () => ({
  useHostTelemetry: () => ({
    snapshot: null,
    loading: false,
    errorMsg: '',
    showStale: false,
    refresh: vi.fn(),
  }),
}));

import { ContextHostTelemetryCard } from '../src/components/ContextHostTelemetryCard';
import { SettingsConnectionPanel } from '../src/components/SettingsConnectionPanel';
import { WindowsControlPanel } from '../src/components/WindowsControlPanel';
import { RUNNER_ACTION_TIMEOUT_MS } from '../src/components/runnerSidecarHelpers';
import { formatAgentHubSignInMessage } from '../src/state/productConfigActions';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';
import { findButtons, findElements, getText } from './helpers/runnerSidecarTestHelpers';

function stubTauriWindow(invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>) {
  vi.stubGlobal('window', {
    __TAURI_INTERNALS__: { invoke },
    location: { origin: 'http://127.0.0.1:4390', protocol: 'http:', hostname: '127.0.0.1', port: '4390' },
  });
}

function makeTelemetryStore(overrides: Partial<OsmatProductStore['settings']> = {}): OsmatProductStore {
  return {
    connectionMode: 'server-hub',
    hostCapabilities: { platform: 'windows' },
    pushToast: vi.fn(),
    setSettingsOpen: vi.fn(),
    openContextSidebar: vi.fn(),
    settings: {
      hasAgentHubAuth: true,
      agentHubAuthFingerprint: 'fp-1',
      agentHubBaseUrl: 'https://hub.example.test',
      ...overrides,
    },
  } as unknown as OsmatProductStore;
}

describe('ContextHostTelemetryCard local runner re-probe and sequence fencing', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    hookHarness.reset();
  });

  it('re-probes on Refresh, auth fingerprint change, and runners update when localRunnerId is empty to deduplicate local PC', async () => {
    vi.useFakeTimers();
    const responses = [
      { running: false, deviceId: null, boundGateway: null, remoteConnected: false },
      { running: true, deviceId: null, boundGateway: 'https://hub.example.test', remoteConnected: false },
      { running: true, deviceId: 'runner-local-1', boundGateway: 'https://hub.example.test', remoteConnected: true },
      { running: true, deviceId: 'runner-local-1', boundGateway: 'https://hub.example.test', remoteConnected: true },
    ];
    let probeIndex = 0;
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/desktop/osmat-runner/status')) {
        const runner = responses[Math.min(probeIndex++, responses.length - 1)];
        return Promise.resolve(new Response(JSON.stringify({ ok: true, runner }), { status: 200 }));
      }
      throw new Error(`unexpected ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    let store = makeTelemetryStore();
    let agentHub = {
      runners: [],
      sessions: [],
      activeRunner: null,
    } as unknown as AgentHubGlobalStore;

    // 1) Mount probe -> standby, localRunnerId empty
    hookHarness.beginRender();
    ContextHostTelemetryCard({ store, agentHub, onOpenAgentHubRunner: vi.fn() });
    hookHarness.flushEffects();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    hookHarness.beginRender();
    let tree = ContextHostTelemetryCard({ store, agentHub, onOpenAgentHubRunner: vi.fn() });
    expect(getText(tree)).toContain('osmat-runner 待启动');

    // 2) Refresh click triggers re-probe -> local_only
    const refreshBtn = findButtons(tree).find((b) => b.props.className === 'ctx-host-refresh-btn')!;
    (refreshBtn.props.onClick as () => void)();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    hookHarness.beginRender();
    tree = ContextHostTelemetryCard({ store, agentHub, onOpenAgentHubRunner: vi.fn() });
    expect(getText(tree)).toContain('osmat-runner 本地运行 · 未连网关');

    // 3) agentHub.runners updates while localRunnerId is empty -> triggers re-probe & deduplicates local PC
    agentHub = {
      runners: [{ id: 'runner-local-1', deviceName: 'My-PC', online: true }],
      sessions: [],
      activeRunner: null,
    } as unknown as AgentHubGlobalStore;
    hookHarness.beginRender();
    ContextHostTelemetryCard({ store, agentHub, onOpenAgentHubRunner: vi.fn() });
    hookHarness.flushEffects();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    hookHarness.beginRender();
    tree = ContextHostTelemetryCard({ store, agentHub, onOpenAgentHubRunner: vi.fn() });
    expect(getText(tree)).toContain('osmat-runner 运行中 · 供手机直连');
    // Deduplicated: only 1 target, so switcher is not rendered
    const switcher = findElements(tree, (el) => el.props?.className === 'ctx-host-switcher');
    expect(switcher).toHaveLength(0);

    // 4) Auth fingerprint change triggers re-probe
    store = makeTelemetryStore({ agentHubAuthFingerprint: 'fp-2' });
    hookHarness.beginRender();
    ContextHostTelemetryCard({ store, agentHub, onOpenAgentHubRunner: vi.fn() });
    hookHarness.flushEffects();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('ignores stale Tauri probe responses via sequence fencing and bounds hanging probes at 10s', async () => {
    vi.useFakeTimers();
    const resolvers: Array<(val: unknown) => void> = [];
    const invokeMock = vi.fn((cmd: string) => {
      if (cmd === 'osmat_runner_status') {
        return new Promise((resolve) => {
          resolvers.push(resolve);
        });
      }
      return Promise.reject(new Error(`unexpected ${cmd}`));
    });
    stubTauriWindow(invokeMock);

    let store = makeTelemetryStore({ agentHubBaseUrl: 'https://hub-a.example.test' });
    hookHarness.beginRender();
    ContextHostTelemetryCard({ store, onOpenAgentHubRunner: vi.fn() });
    hookHarness.flushEffects();
    expect(resolvers).toHaveLength(1);

    // Trigger a newer probe via baseUrl change before the first resolves
    store = makeTelemetryStore({ agentHubBaseUrl: 'https://hub-b.example.test' });
    hookHarness.beginRender();
    ContextHostTelemetryCard({ store, onOpenAgentHubRunner: vi.fn() });
    hookHarness.flushEffects();
    expect(resolvers).toHaveLength(2);

    // Newer probe resolves first as ready
    resolvers[1]({ running: true, deviceId: 'dev-new', boundGateway: 'https://hub-b.example.test', remoteConnected: true });
    await vi.advanceTimersByTimeAsync(0);

    // Stale probe resolves later as standby -> must be ignored
    resolvers[0]({ running: false, deviceId: 'dev-old', boundGateway: null, remoteConnected: false });
    await vi.advanceTimersByTimeAsync(0);

    hookHarness.beginRender();
    const tree = ContextHostTelemetryCard({ store, onOpenAgentHubRunner: vi.fn() });
    expect(getText(tree)).toContain('osmat-runner 运行中 · 供手机直连');

    // Trigger a hanging probe and ensure 10s timeout cleans up without throwing
    store = makeTelemetryStore({ agentHubBaseUrl: 'https://hub-c.example.test' });
    hookHarness.beginRender();
    ContextHostTelemetryCard({ store, onOpenAgentHubRunner: vi.fn() });
    hookHarness.flushEffects();
    await vi.advanceTimersByTimeAsync(10_001);
    expect(resolvers).toHaveLength(3);
  });
});

describe('WindowsControlPanel sequence fencing and timeout', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    hookHarness.reset();
  });

  it('prevents slower mount status response or error from overwriting newer user action state', async () => {
    vi.useFakeTimers();
    let resolveMountStatus!: (val: string) => void;
    let resolveEnable!: (val: string) => void;

    const invokeMock = vi.fn((cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'osmat_codex_control' && args?.action === 'status') {
        return new Promise<string>((resolve) => {
          resolveMountStatus = resolve;
        });
      }
      if (cmd === 'osmat_codex_control' && args?.action === 'enable') {
        return new Promise<string>((resolve) => {
          resolveEnable = resolve;
        });
      }
      return Promise.reject(new Error(`unexpected ${cmd}`));
    });
    stubTauriWindow(invokeMock);

    // 1) Mount starts status probe (seq 1)
    hookHarness.beginRender();
    let tree = WindowsControlPanel({ target: { runnerId: 'r1', hubSessionId: 's1' } });
    hookHarness.flushEffects();
    expect(invokeMock).toHaveBeenCalledWith('osmat_codex_control', { action: 'status' });

    // Resolve first status to show Enable button, then trigger a second mount/effect race
    resolveMountStatus('absent');
    await vi.advanceTimersByTimeAsync(0);

    hookHarness.beginRender();
    tree = WindowsControlPanel({ target: { runnerId: 'r1', hubSessionId: 's1' } });
    expect(getText(tree)).toContain('未注册');

    // Start Probe (calls status seq 2) AND immediately click Enable (seq 3) before seq 2 settles
    const probeBtn = findButtons(tree).find((b) => getText(b.props.children).includes('检测连接'))!;
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }))));
    void (probeBtn.props.onClick as () => Promise<void>)();

    const enableBtn = findButtons(tree).find((b) => getText(b.props.children).includes('为 CLI 启用'))!;
    const enablePromise = (enableBtn.props.onClick as () => Promise<void>)();

    // Newer enable finishes first -> ready
    resolveEnable('ready');
    await enablePromise;

    // Older status finishes later -> absent (must be ignored!)
    resolveMountStatus('absent');
    await vi.advanceTimersByTimeAsync(0);

    hookHarness.beginRender();
    tree = WindowsControlPanel({ target: { runnerId: 'r1', hubSessionId: 's1' } });
    expect(getText(tree)).toContain('已注册');
    expect(getText(tree)).not.toContain('未注册');
  });

  it('times out hanging osmat_codex_control IPC and unlocks busyAction', async () => {
    vi.useFakeTimers();
    const invokeMock = vi.fn((cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'osmat_codex_control' && args?.action === 'status') return Promise.resolve('absent');
      if (cmd === 'osmat_codex_control' && args?.action === 'enable') return new Promise(() => undefined);
      return Promise.reject(new Error(`unexpected ${cmd}`));
    });
    stubTauriWindow(invokeMock);

    hookHarness.beginRender();
    WindowsControlPanel({ target: { runnerId: 'r1', hubSessionId: 's1' } });
    hookHarness.flushEffects();
    await vi.advanceTimersByTimeAsync(0);

    hookHarness.beginRender();
    let tree = WindowsControlPanel({ target: { runnerId: 'r1', hubSessionId: 's1' } });
    const enableBtn = findButtons(tree).find((b) => getText(b.props.children).includes('为 CLI 启用'))!;
    const enablePromise = (enableBtn.props.onClick as () => Promise<void>)();

    await vi.advanceTimersByTimeAsync(RUNNER_ACTION_TIMEOUT_MS + 1);
    await enablePromise;

    hookHarness.beginRender();
    tree = WindowsControlPanel({ target: { runnerId: 'r1', hubSessionId: 's1' } });
    const alerts = findElements(tree, (el) => el.props?.role === 'alert');
    expect(alerts).toHaveLength(1);
    expect(getText(alerts[0].props.children)).toContain('超时');
    const enableAfter = findButtons(tree).find((b) => getText(b.props.children).includes('为 CLI 启用'))!;
    expect(enableAfter.props.disabled).toBe(false);
  });
});

describe('SettingsConnectionPanel logout error handling and Chinese bind-failure copy', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    hookHarness.reset();
  });

  function makeSettingsStore(pushToast = vi.fn(), refreshBootstrap = vi.fn().mockResolvedValue(undefined)): OsmatProductStore {
    return {
      connectionMode: 'server-hub',
      gatewayBaseUrl: '',
      magpieConnected: false,
      models: [],
      toasts: [],
      hostCapabilities: { platform: 'windows' },
      pushToast,
      dismissToast: vi.fn(),
      refreshBootstrap,
      updateSettings: vi.fn(),
      saveGatewayBaseUrl: vi.fn(),
      settings: {
        hasAgentHubAuth: true,
        agentHubBaseUrl: 'https://hub.example.test',
        agentHubTokenMasked: '••••1234',
        upstreamBaseUrl: '',
      },
    } as unknown as OsmatProductStore;
  }

  it('shows error toast on HTTP error, network failure, and timeout, and succeeds on HTTP 200', async () => {
    vi.useFakeTimers();
    const pushToast = vi.fn();
    const refreshBootstrap = vi.fn().mockResolvedValue(undefined);
    const store = makeSettingsStore(pushToast, refreshBootstrap);

    // 1) HTTP 500 with JSON error -> error toast, no refreshBootstrap
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response(JSON.stringify({ error: 'session_revoke_failed' }), { status: 500 }))),
    );
    hookHarness.beginRender();
    let tree = SettingsConnectionPanel({ store, initialSubView: 'agenthub', initialSubViewSeq: 1 });
    let logoutBtn = findButtons(tree).find((b) => getText(b.props.children).includes('退出登录'))!;
    (logoutBtn.props.onClick as () => void)();
    await vi.advanceTimersByTimeAsync(0);

    expect(pushToast).toHaveBeenLastCalledWith('退出登录失败：session_revoke_failed');
    expect(refreshBootstrap).not.toHaveBeenCalled();

    // 2) Network failure -> error toast, busy reset
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('Failed to fetch'))));
    hookHarness.beginRender();
    tree = SettingsConnectionPanel({ store, initialSubView: 'agenthub', initialSubViewSeq: 1 });
    logoutBtn = findButtons(tree).find((b) => getText(b.props.children).includes('退出登录'))!;
    expect(logoutBtn.props.disabled).toBe(false);
    (logoutBtn.props.onClick as () => void)();
    await vi.advanceTimersByTimeAsync(0);

    expect(pushToast).toHaveBeenLastCalledWith('退出登录失败：Failed to fetch');
    expect(refreshBootstrap).not.toHaveBeenCalled();

    // 3) Timeout at 10s -> timeout error toast, busy reset
    vi.stubGlobal(
      'fetch',
      vi.fn((_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        }),
      ),
    );
    hookHarness.beginRender();
    tree = SettingsConnectionPanel({ store, initialSubView: 'agenthub', initialSubViewSeq: 1 });
    logoutBtn = findButtons(tree).find((b) => getText(b.props.children).includes('退出登录'))!;
    (logoutBtn.props.onClick as () => void)();
    await vi.advanceTimersByTimeAsync(10_001);

    expect(pushToast).toHaveBeenLastCalledWith('退出登录失败：请求超时');
    expect(refreshBootstrap).not.toHaveBeenCalled();

    // 4) HTTP 200 -> signed-out toast and refreshBootstrap called
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }))));
    hookHarness.beginRender();
    tree = SettingsConnectionPanel({ store, initialSubView: 'agenthub', initialSubViewSeq: 1 });
    logoutBtn = findButtons(tree).find((b) => getText(b.props.children).includes('退出登录'))!;
    (logoutBtn.props.onClick as () => void)();
    await vi.advanceTimersByTimeAsync(0);

    expect(pushToast).toHaveBeenLastCalledWith('已退出 AgentHub 登录');
    expect(refreshBootstrap).toHaveBeenCalledTimes(1);
  });

  it('directs Chinese bind-failure copy to runner settings instead of a missing card below the login form', () => {
    const withReason = formatAgentHubSignInMessage({ attempted: true, bound: false, reason: 'TIMEOUT' }, false);
    const withoutReason = formatAgentHubSignInMessage({ attempted: true, bound: false }, false);
    expect(withReason).toContain('执行器设置页');
    expect(withReason).toContain('重新绑定');
    expect(withReason).not.toContain('下方执行器卡片');
    expect(withoutReason).toContain('执行器设置页');
    expect(withoutReason).not.toContain('下方执行器卡片');
  });
});
