/**
 * Behavioral regression tests for Tauri mutating IPC timeout guards and silent unmount aborts
 * in AgentHubRunnerSidecarCard (`triggerAction`, `handleAutoBindRunner`, `handleMigrateLegacy`,
 * `handleToggleAutoStart`, `handleToggleLoginAutostart`, `handleTakeoverLegacy`).
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const hookHarness = vi.hoisted(() => {
  const states: unknown[] = [];
  const refs: Array<{ current: unknown }> = [];
  const effectDeps: Array<unknown[] | undefined> = [];
  const effectCleanups: Array<(() => void) | null> = [];
  const pendingEffects: Array<{ idx: number; fn: () => void | (() => void) }> = [];
  let stateCursor = 0;
  let refCursor = 0;
  let effectCursor = 0;
  return {
    reset() {
      for (let i = 0; i < effectCleanups.length; i += 1) {
        effectCleanups[i]?.();
        effectCleanups[i] = null;
      }
      states.length = 0;
      refs.length = 0;
      effectDeps.length = 0;
      effectCleanups.length = 0;
      pendingEffects.length = 0;
      stateCursor = 0;
      refCursor = 0;
      effectCursor = 0;
    },
    beginRender() {
      stateCursor = 0;
      refCursor = 0;
      effectCursor = 0;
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
    useCallback<T extends (...args: never[]) => unknown>(fn: T): T {
      return fn;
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
    useEffect: hookHarness.useEffect,
  };
});

import { AgentHubRunnerSidecarCard } from '../src/components/AgentHubRunnerSidecarCard';
import { SettingsSwitchRow } from '../src/components/Primitives';
import type { OsmatProductStore } from '../src/types/product';
import { RUNNER_ACTION_TIMEOUT_MS } from '../src/components/runnerSidecarHelpers';
import { findButtons, findElements, getText, makeStatus } from './helpers/runnerSidecarTestHelpers';

function stubTauriWindow(invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>) {
  vi.stubGlobal('window', {
    __TAURI_INTERNALS__: { invoke },
    location: { origin: 'http://127.0.0.1:4390', protocol: 'http:', hostname: '127.0.0.1', port: '4390' },
  });
}

function makeStore(pushToast = vi.fn()): OsmatProductStore {
  return {
    connectionMode: 'server-hub',
    hostCapabilities: { platform: 'windows' },
    selectedWorkspacePath: 'C:\\Work\\repo',
    pushToast,
    settings: {
      hasAgentHubAuth: true,
      agentHubAuthFingerprint: 'fp-1',
      agentHubBaseUrl: 'https://hub.example.test',
    },
  } as unknown as OsmatProductStore;
}

describe('AgentHubRunnerSidecarCard Tauri IPC timeout guards', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    hookHarness.reset();
  });

  it('times out stalled Tauri start, stop, and auto-bind IPC calls, releases busyAction, and shows timeout toast', async () => {
    vi.useFakeTimers();
    const pushToast = vi.fn();
    const store = makeStore(pushToast);
    let currentStatus = makeStatus({
      state: 'stopped',
      running: false,
      managedByOsmat: true,
      boundGateway: null,
    });

    const invokeMock = vi.fn((cmd: string) => {
      if (cmd === 'osmat_runner_status') return Promise.resolve(currentStatus);
      if (cmd === 'osmat_runner_start' || cmd === 'osmat_runner_stop') {
        return new Promise(() => undefined);
      }
      return Promise.reject(new Error(`unexpected ${cmd}`));
    });
    stubTauriWindow(invokeMock);

    hookHarness.beginRender();
    AgentHubRunnerSidecarCard({ store });
    hookHarness.flushEffects();
    await vi.advanceTimersByTimeAsync(0);

    // 1) Start action stalls -> times out at RUNNER_ACTION_TIMEOUT_MS
    hookHarness.beginRender();
    let tree = AgentHubRunnerSidecarCard({ store });
    const startBtn = findButtons(tree).find((b) => getText(b.props.children).includes('启动 osmat-runner'))!;
    const startPromise = (startBtn.props.onClick as () => Promise<void>)();

    hookHarness.beginRender();
    tree = AgentHubRunnerSidecarCard({ store });
    expect(findButtons(tree).find((b) => b.props['aria-busy'] === true)).toBeDefined();

    await vi.advanceTimersByTimeAsync(RUNNER_ACTION_TIMEOUT_MS + 1);
    await startPromise;

    hookHarness.beginRender();
    tree = AgentHubRunnerSidecarCard({ store });
    expect(findButtons(tree).find((b) => b.props['aria-busy'] === true)).toBeUndefined();
    expect(pushToast).toHaveBeenLastCalledWith(expect.stringContaining('查询本机 osmat-runner 状态超时'));

    // 2) Stop action stalls -> times out and unlocks
    const stopBtn = findButtons(tree).find((b) => getText(b.props.children).includes('停止'))!;
    const stopPromise = (stopBtn.props.onClick as () => Promise<void>)();
    await vi.advanceTimersByTimeAsync(RUNNER_ACTION_TIMEOUT_MS + 1);
    await stopPromise;

    hookHarness.beginRender();
    tree = AgentHubRunnerSidecarCard({ store });
    expect(findButtons(tree).find((b) => b.props['aria-busy'] === true)).toBeUndefined();
    expect(pushToast).toHaveBeenCalledTimes(2);
    expect(pushToast).toHaveBeenLastCalledWith(expect.stringContaining('查询本机 osmat-runner 状态超时'));

    // 3) Auto-bind stalls inside startDesktopOsmatRunner -> times out and unlocks
    const bindBtn = findButtons(tree).find((b) => getText(b.props.children).includes('一键绑定'))!;
    const bindPromise = (bindBtn.props.onClick as () => Promise<void>)();
    await vi.advanceTimersByTimeAsync(RUNNER_ACTION_TIMEOUT_MS + 1);
    await bindPromise;

    hookHarness.beginRender();
    tree = AgentHubRunnerSidecarCard({ store });
    expect(findButtons(tree).find((b) => b.props['aria-busy'] === true)).toBeUndefined();
    expect(pushToast).toHaveBeenCalledTimes(3);
    expect(pushToast).toHaveBeenLastCalledWith(expect.stringContaining('查询本机 osmat-runner 状态超时'));
  });

  it('times out stalled Tauri migrate, autostart toggles, and legacy takeover IPC calls', async () => {
    vi.useFakeTimers();
    const pushToast = vi.fn();
    const store = makeStore(pushToast);
    const status = makeStatus({
      state: 'external_running',
      running: true,
      managedByOsmat: false,
      legacyMigrationAvailable: true,
      runningBinaryKind: 'legacy-agenthub-runner',
      autoStartWithOsmat: true,
      launchAtLogin: false,
    });

    const invokeMock = vi.fn((cmd: string) => {
      if (cmd === 'osmat_runner_status') return Promise.resolve(status);
      if (
        cmd === 'osmat_runner_migrate_legacy_config' ||
        cmd === 'osmat_runner_set_auto_start' ||
        cmd === 'osmat_set_launch_at_login' ||
        cmd === 'osmat_runner_takeover_legacy'
      ) {
        return new Promise(() => undefined);
      }
      return Promise.reject(new Error(`unexpected ${cmd}`));
    });
    stubTauriWindow(invokeMock);

    hookHarness.beginRender();
    AgentHubRunnerSidecarCard({ store });
    hookHarness.flushEffects();
    await vi.advanceTimersByTimeAsync(0);

    // 1) Migrate legacy
    hookHarness.beginRender();
    let tree = AgentHubRunnerSidecarCard({ store });
    const migrateBtn = findButtons(tree).find((b) => getText(b.props.children).includes('无损迁移'))!;
    const migratePromise = (migrateBtn.props.onClick as () => Promise<void>)();
    await vi.advanceTimersByTimeAsync(RUNNER_ACTION_TIMEOUT_MS + 1);
    await migratePromise;
    expect(pushToast).toHaveBeenCalledTimes(1);
    expect(pushToast).toHaveBeenLastCalledWith(expect.stringContaining('查询本机 osmat-runner 状态超时'));

    // 2) Auto-start with Osmat toggle
    hookHarness.beginRender();
    tree = AgentHubRunnerSidecarCard({ store });
    const switches = findElements(tree, (el) => el.type === SettingsSwitchRow);
    expect(switches).toHaveLength(2);
    const autoStartPromise = (switches[0].props.onChange as (next: boolean) => Promise<void>)(false);
    await vi.advanceTimersByTimeAsync(RUNNER_ACTION_TIMEOUT_MS + 1);
    await autoStartPromise;
    expect(pushToast).toHaveBeenCalledTimes(2);
    expect(pushToast).toHaveBeenLastCalledWith(expect.stringContaining('查询本机 osmat-runner 状态超时'));

    // 3) Launch at login toggle
    hookHarness.beginRender();
    tree = AgentHubRunnerSidecarCard({ store });
    const switchesAfter = findElements(tree, (el) => el.type === SettingsSwitchRow);
    expect(switchesAfter[0].props.disabled).toBe(false);
    const loginPromise = (switchesAfter[1].props.onChange as (next: boolean) => Promise<void>)(true);
    await vi.advanceTimersByTimeAsync(RUNNER_ACTION_TIMEOUT_MS + 1);
    await loginPromise;
    expect(pushToast).toHaveBeenCalledTimes(3);
    expect(pushToast).toHaveBeenLastCalledWith(expect.stringContaining('查询本机 osmat-runner 状态超时'));

    // 4) Takeover legacy runner
    hookHarness.beginRender();
    tree = AgentHubRunnerSidecarCard({ store });
    const takeoverBtn = findButtons(tree).find((b) => getText(b.props.children).includes('切换为 Osmat 内置执行器'))!;
    (takeoverBtn.props.onClick as () => void)();
    await vi.advanceTimersByTimeAsync(RUNNER_ACTION_TIMEOUT_MS + 1);
    expect(pushToast).toHaveBeenCalledTimes(4);
    expect(pushToast).toHaveBeenLastCalledWith(expect.stringContaining('查询本机 osmat-runner 状态超时'));

    hookHarness.beginRender();
    tree = AgentHubRunnerSidecarCard({ store });
    expect(findButtons(tree).find((b) => b.props['aria-busy'] === true)).toBeUndefined();
  });

  it('suppresses error toasts when unmounting during an in-flight Tauri runner action', async () => {
    vi.useFakeTimers();
    const pushToast = vi.fn();
    const store = makeStore(pushToast);
    const status = makeStatus({ state: 'stopped', running: false, managedByOsmat: true });

    const invokeMock = vi.fn((cmd: string) => {
      if (cmd === 'osmat_runner_status') return Promise.resolve(status);
      if (cmd === 'osmat_runner_start') return new Promise(() => undefined);
      return Promise.reject(new Error(`unexpected ${cmd}`));
    });
    stubTauriWindow(invokeMock);

    hookHarness.beginRender();
    AgentHubRunnerSidecarCard({ store });
    hookHarness.flushEffects();
    await vi.advanceTimersByTimeAsync(0);

    hookHarness.beginRender();
    const tree = AgentHubRunnerSidecarCard({ store });
    const startBtn = findButtons(tree).find((b) => getText(b.props.children).includes('启动 osmat-runner'))!;
    const startPromise = (startBtn.props.onClick as () => Promise<void>)();

    hookHarness.unmount();
    await startPromise;
    await vi.advanceTimersByTimeAsync(RUNNER_ACTION_TIMEOUT_MS + 1);
    expect(pushToast).not.toHaveBeenCalled();
  });
});
