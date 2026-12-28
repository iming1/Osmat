/**
 * Osmat — Web Terminal Cancellation & Workspace CWD Reset Regression Suite.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TerminalExecResult } from '@osmat/protocol';

let useStatefulHookHarness = false;
const hookStates: unknown[] = [];
const hookRefs: Array<{ current: unknown }> = [];
let hookCursor = 0;

function resetHookHarness(): void {
  hookStates.length = 0;
  hookRefs.length = 0;
  hookCursor = 0;
}

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      if (!useStatefulHookHarness) return actual.useState(initial);
      const idx = hookCursor++;
      if (!(idx in hookStates)) {
        hookStates[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        hookStates[idx] = typeof next === 'function'
          ? (next as (prev: T) => T)(hookStates[idx] as T)
          : next;
      };
      return [hookStates[idx] as T, setState] as const;
    },
    useRef: <T,>(initial: T) => {
      if (!useStatefulHookHarness) return actual.useRef(initial);
      const idx = hookCursor++;
      if (!(idx in hookRefs)) hookRefs[idx] = { current: initial };
      return hookRefs[idx] as { current: T };
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps: readonly unknown[]) =>
      useStatefulHookHarness ? fn : actual.useCallback(fn, deps),
    useMemo: <T,>(factory: () => T, deps: readonly unknown[]) =>
      useStatefulHookHarness ? factory() : actual.useMemo(factory, deps),
    useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => {
      if (!useStatefulHookHarness) return actual.useEffect(effect, deps);
    },
  };
});

import { runProductTerminalExec } from '../src/state/productAndroidBridge';
import * as api from '../src/state/productApiClient';
import { useProductStoreAux } from '../src/state/useProductStoreAux';

afterEach(() => {
  useStatefulHookHarness = false;
  resetHookHarness();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('@osmat/web terminal abort & workspace CWD reset', () => {
  it('returns exitCode 130 immediately when AbortSignal fires without falling back to Android or offline', async () => {
    const ac = new AbortController();
    const fetchJson = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.signal).toBe(ac.signal);
      ac.abort();
      return { ok: false, status: 0, data: null };
    });
    const resolveAndroidNativeUrl = vi.fn(() => 'http://127.0.0.1:4391/v1/android/terminal/exec');

    const res = await runProductTerminalExec(
      { engine: 'host-shell', command: 'sleep 30', cwd: '/ws', signal: ac.signal },
      {
        mode: 'server-hub',
        resolveHubApiUrl: (p) => `http://127.0.0.1:4390${p}`,
        resolveAndroidNativeUrl,
        fetchJson,
        jsonPost: (method, body) => ({ method, body: JSON.stringify(body) }),
      },
    );

    expect(res).toMatchObject({ ok: false, exitCode: 130, timedOut: false, cwd: '/ws' });
    expect(res.stderr).toContain('取消');
    expect(fetchJson).toHaveBeenCalledTimes(1);
    expect(resolveAndroidNativeUrl).not.toHaveBeenCalled();
  });

  it('aborts in-flight command via cancelTerminalCommand and resets terminalCwd on selectWorkspacePath("")', async () => {
    const activeSessionIdRef = { current: 's1' };
    const setWorkspace = vi.fn();
    const setSessions = vi.fn();
    const capturedSignals: AbortSignal[] = [];
    const resolvers: Array<(res: TerminalExecResult) => void> = [];

    vi.spyOn(api, 'execProductTerminal').mockImplementation((params) => {
      if (params.signal) capturedSignals.push(params.signal);
      return new Promise<TerminalExecResult>((resolve) => {
        resolvers.push(resolve);
      });
    });

    let hook!: ReturnType<typeof useProductStoreAux>;
    function Probe() {
      hook = useProductStoreAux({
        activeSessionIdRef,
        selectedWorkspacePath: '/ws/demo',
        setSelectedWorkspacePathState: setWorkspace,
        setSessions,
        pushToast: vi.fn(),
        addQuote: vi.fn(),
        setHostCapabilities: vi.fn(),
      });
      return null;
    }
    renderToStaticMarkup(createElement(Probe));

    const firstExec = hook.execTerminalCommand('sleep 20');
    expect(capturedSignals).toHaveLength(1);
    expect(capturedSignals[0]!.aborted).toBe(false);

    hook.cancelTerminalCommand();
    expect(capturedSignals[0]!.aborted).toBe(true);

    resolvers[0]!({
      ok: false,
      engine: 'host-shell',
      cwd: '/ws/demo',
      exitCode: 130,
      stdout: '',
      stderr: '命令已取消。',
      durationMs: 12,
      timedOut: false,
    });
    const canceled = await firstExec;
    expect(canceled.exitCode).toBe(130);

    // Clearing workspace must cancel active command and reset terminalCwd
    const secondExec = hook.execTerminalCommand('sleep 30');
    expect(capturedSignals).toHaveLength(2);
    expect(capturedSignals[1]!.aborted).toBe(false);

    const clearRes = await hook.selectWorkspacePath('');
    expect(clearRes.ok).toBe(true);
    expect(capturedSignals[1]!.aborted).toBe(true);
    expect(setWorkspace).toHaveBeenCalledWith('');

    resolvers[1]!({
      ok: false,
      engine: 'host-shell',
      cwd: '/ws/demo',
      exitCode: 130,
      stdout: '',
      stderr: '命令已取消。',
      durationMs: 15,
      timedOut: false,
    });
    await secondExec;
  });

  it('fences settling aborted commands on selectWorkspacePath("") and workspace switch, while keeping manual cancelTerminalCommand history', async () => {
    useStatefulHookHarness = true;
    resetHookHarness();

    const activeSessionIdRef = { current: 's-fence' };
    let selectedWs = '/ws/父工作区/子目录';
    const setWorkspace = vi.fn((next: string) => { selectedWs = next; });
    const setSessions = vi.fn();
    const capturedSignals: AbortSignal[] = [];
    const resolvers: Array<(res: TerminalExecResult) => void> = [];

    vi.spyOn(api, 'execProductTerminal').mockImplementation((params) => {
      if (params.signal) capturedSignals.push(params.signal);
      return new Promise<TerminalExecResult>((resolve) => {
        resolvers.push(resolve);
      });
    });
    vi.spyOn(api, 'selectProductWorkspace').mockResolvedValue({
      ok: true,
      workspace: {
        id: 'ws-parent',
        path: '/ws/父工作区',
        label: '父工作区',
        exists: true,
        isGitRepo: false,
        gitBranch: '',
        source: 'manual',
      },
    });
    vi.spyOn(api, 'updateProductSession').mockResolvedValue(null);

    const renderAux = () => {
      hookCursor = 0;
      return useProductStoreAux({
        activeSessionIdRef,
        selectedWorkspacePath: selectedWs,
        setSelectedWorkspacePathState: setWorkspace,
        setSessions,
        pushToast: vi.fn(),
        addQuote: vi.fn(),
        setHostCapabilities: vi.fn(),
      });
    };

    // 1) Manual cancelTerminalCommand in-workspace keeps existing behavior (records exitCode 130 entry)
    let aux = renderAux();
    const manualExec = aux.execTerminalCommand('sleep 20');
    expect(capturedSignals).toHaveLength(1);
    aux.cancelTerminalCommand();
    expect(capturedSignals[0]!.aborted).toBe(true);
    resolvers[0]!({
      ok: false,
      engine: 'host-shell',
      cwd: '/ws/父工作区/子目录',
      exitCode: 130,
      stdout: '',
      stderr: '命令已取消。',
      durationMs: 10,
      timedOut: false,
    });
    await manualExec;
    aux = renderAux();
    expect(aux.terminalHistory).toHaveLength(1);
    expect(aux.terminalHistory[0]!.command).toBe('sleep 20');
    expect(aux.terminalHistory[0]!.exitCode).toBe(130);

    // 2) Switching workspace must fence settling command from appending to terminalHistory or overwriting terminalCwd
    const switchExec = aux.execTerminalCommand('sleep 30');
    expect(capturedSignals).toHaveLength(2);
    const switchRes = await aux.selectWorkspacePath('/ws/父工作区');
    expect(switchRes.ok).toBe(true);
    expect(capturedSignals[1]!.aborted).toBe(true);
    aux = renderAux();
    expect(aux.terminalCwd).toBe('/ws/父工作区');

    resolvers[1]!({
      ok: false,
      engine: 'host-shell',
      cwd: '/ws/父工作区/子目录',
      exitCode: 130,
      stdout: 'stale-output',
      stderr: '命令已取消。',
      durationMs: 18,
      timedOut: false,
    });
    await switchExec;
    aux = renderAux();
    expect(aux.terminalCwd).toBe('/ws/父工作区');
    expect(aux.terminalHistory).toHaveLength(1);

    // 3) Clearing workspace via selectWorkspacePath('') must also fence settling command
    const clearExec = aux.execTerminalCommand('sleep 40');
    expect(capturedSignals).toHaveLength(3);
    const clearRes = await aux.selectWorkspacePath('');
    expect(clearRes.ok).toBe(true);
    expect(capturedSignals[2]!.aborted).toBe(true);
    aux = renderAux();
    expect(aux.terminalCwd).toBe('');

    resolvers[2]!({
      ok: true,
      engine: 'host-shell',
      cwd: '/ws/父工作区',
      exitCode: 0,
      stdout: 'late-output',
      stderr: '',
      durationMs: 22,
      timedOut: false,
    });
    await clearExec;
    aux = renderAux();
    expect(aux.terminalCwd).toBe('');
    expect(aux.terminalHistory).toHaveLength(1);
  });
});
