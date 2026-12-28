/**
 * Behavioral regression tests for Codex control epoch fencing and release availability guards.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isSameActiveRemoteTarget,
  resolveCodexControlView,
  type CodexControlViewInput,
} from '../src/lib/codexControlView';
import type {
  RemoteDiscoveryCandidate,
  RemoteRunnerInfo,
  RemoteSessionInfo,
} from '../src/lib/agenthubRemoteClient';
import type { AgentHubControlPhase } from '../src/state/agentHubFsm';
import { useAgentHubActions } from '../src/state/useAgentHubActions';
import { createTimerBag } from '../src/state/ephemeralStores';
import { createIdempotencyGuard } from '../src/utils/experienceContinuity';

const providerId = '01234567-1234-4321-9123-123456789abc';
const otherProviderId = '99999999-1234-4321-9123-123456789def';

const baseSession: RemoteSessionInfo = {
  runnerId: 'pc-1',
  hubSessionId: 'hub-1',
  hostGeneration: 'gen-1',
  title: 'Review session',
  agent: 'codex',
  workspacePath: 'ws-test-0123456789abcdef',
  providerSessionId: providerId,
  online: true,
  executionState: 'idle',
  controlConnected: false,
  currentTurnId: null,
};

const baseCandidate: RemoteDiscoveryCandidate = {
  provider: 'codex',
  providerSessionId: providerId,
  executionState: 'idle',
  desktopActive: false,
  workspacePath: baseSession.workspacePath,
  title: baseSession.title,
};

const otherSession: RemoteSessionInfo = {
  ...baseSession,
  hubSessionId: 'hub-2',
  providerSessionId: otherProviderId,
  title: 'Other session',
};

const otherCandidate: RemoteDiscoveryCandidate = {
  ...baseCandidate,
  providerSessionId: otherProviderId,
  title: 'Other session',
};

const baseRunner: RemoteRunnerInfo = {
  id: 'pc-1',
  online: true,
  hostGeneration: 'gen-1',
  candidates: [baseCandidate, otherCandidate],
  workspaces: [baseSession.workspacePath],
  workspaceLabels: {},
  remoteFsSupported: true,
};

const makeBinding = (overrides: Record<string, unknown> = {}) => ({
  hub_session_id: 'hub-1',
  provider_session_id: providerId,
  workspace_path: baseSession.workspacePath,
  host_generation: 'gen-1',
  execution_state: 'idle',
  control_connected: true,
  current_turn_id: null,
  ...overrides,
});

const makeSnapshotResponse = (controlConnected = false, executionState = 'idle') =>
  Response.json({
    runners: [
      {
        runner_id: 'pc-1',
        online: true,
        hello: {
          host_generation: 'gen-1',
          discovery: {
            candidates: [
              {
                provider_session_id: providerId,
                provider: 'codex',
                desktop_active: false,
                execution_state: 'idle',
              },
            ],
          },
        },
      },
    ],
    sessions: [
      {
        runner_id: 'pc-1',
        provider: 'codex',
        online: true,
        binding: makeBinding({
          control_connected: controlConnected,
          execution_state: executionState,
        }),
      },
    ],
  });

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeControlViewInput(overrides: Partial<CodexControlViewInput> = {}): CodexControlViewInput {
  const session: RemoteSessionInfo = overrides.session ?? { ...baseSession, controlConnected: true };
  return {
    session,
    runner: baseRunner,
    sessions: [session],
    controlPhase: 'controlled',
    browserOnline: true,
    fromCache: false,
    isEn: false,
    waiting: false,
    isRemoteRunning: false,
    releasing: false,
    hasQueued: false,
    hasPendingOptimisticPrompt: false,
    cmdBusy: false,
    controlPending: false,
    controlNotice: '',
    controlReleased: false,
    ...overrides,
  };
}

function mountActions(opts: {
  sessions: RemoteSessionInfo[];
  activeSession: RemoteSessionInfo;
  activeRunner?: RemoteRunnerInfo;
  navigationEpochRef?: { current: number };
  connectionEpochRef?: { current: number };
  activeTargetRef?: { current: { runnerId: string; hubSessionId: string } | null };
}) {
  let liveSessions = [...opts.sessions];
  const sessionsRef = { current: liveSessions };
  const navigationEpochRef = opts.navigationEpochRef ?? { current: 1 };
  const connectionEpochRef = opts.connectionEpochRef ?? { current: 1 };
  const activeTargetRef = opts.activeTargetRef ?? {
    current: { runnerId: opts.activeSession.runnerId, hubSessionId: opts.activeSession.hubSessionId },
  };
  let phase: AgentHubControlPhase = opts.activeSession.controlConnected ? 'controlled' : 'readonly';
  const phaseHistory: AgentHubControlPhase[] = [];

  const setSessions = vi.fn((updater: RemoteSessionInfo[] | ((prev: RemoteSessionInfo[]) => RemoteSessionInfo[])) => {
    liveSessions = typeof updater === 'function' ? updater(liveSessions) : updater;
    sessionsRef.current = liveSessions;
  });
  const setControlPhase = vi.fn((updater: AgentHubControlPhase | ((prev: AgentHubControlPhase) => AgentHubControlPhase)) => {
    phase = typeof updater === 'function' ? updater(phase) : updater;
    phaseHistory.push(phase);
  });
  const setActiveTarget = vi.fn();
  const refreshSnapshot = vi.fn(async () => {});

  let api!: ReturnType<typeof useAgentHubActions>;
  const Probe = () => {
    api = useAgentHubActions({
      runners: [opts.activeRunner ?? baseRunner],
      sessionsRef,
      navigationEpochRef,
      connectionEpochRef,
      activeTargetRef,
      activeSession: opts.activeSession,
      activeRunner: opts.activeRunner ?? baseRunner,
      canonicalItems: [],
      optimisticPrompts: [],
      setOptimisticPrompts: vi.fn(),
      setSessions,
      setActiveTarget,
      setControlPhase,
      setGlobalApprovals: vi.fn(),
      setGlobalQuestions: vi.fn(),
      refreshSnapshot,
      refreshActiveHistory: vi.fn(async () => {}),
      idempotencyRef: { current: createIdempotencyGuard() },
      timersRef: { current: createTimerBag() },
      onToastRef: { current: vi.fn() },
    });
    return null;
  };
  renderToStaticMarkup(createElement(Probe));

  return {
    api,
    sessionsRef,
    navigationEpochRef,
    connectionEpochRef,
    activeTargetRef,
    getSessions: () => liveSessions,
    getPhase: () => phase,
    phaseHistory,
    setSessions,
    setControlPhase,
    setActiveTarget,
    refreshSnapshot,
  };
}

describe('Codex control epoch fencing and release guards', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('evaluates same active remote target accurately in isSameActiveRemoteTarget', () => {
    expect(isSameActiveRemoteTarget({ runnerId: 'pc-1', hubSessionId: 'hub-1' }, 'pc-1', 'hub-1')).toBe(true);
    expect(isSameActiveRemoteTarget({ runnerId: 'pc-1', hubSessionId: 'hub-1' }, 'pc-1', 'hub-2')).toBe(false);
    expect(isSameActiveRemoteTarget({ runnerId: 'pc-1', hubSessionId: 'hub-1' }, 'pc-2', 'hub-1')).toBe(false);
    expect(isSameActiveRemoteTarget(null, 'pc-1', 'hub-1')).toBe(false);
    expect(isSameActiveRemoteTarget(undefined, 'pc-1', 'hub-1')).toBe(false);
  });

  it('does not strand in-flight takeover when re-entering the active Codex session via resumeCandidate', async () => {
    const commandGate = createDeferred<Response>();
    vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
      if (url.endsWith('/sessions')) return makeSnapshotResponse(false, 'idle');
      const { client_cmd_id } = JSON.parse(String(options?.body));
      await commandGate.promise;
      return Response.json({
        receipt: {
          client_cmd_id,
          status: 'accepted',
          result: { binding: makeBinding({ control_connected: true, execution_state: 'idle' }) },
        },
      });
    });

    const harness = mountActions({
      sessions: [baseSession, otherSession],
      activeSession: baseSession,
    });
    const onOptimisticOpen = vi.fn();

    const pendingTakeover = harness.api.changeSessionControl('acquire', new AbortController().signal, vi.fn());
    expect(harness.getPhase()).toBe('acquiring');
    expect(harness.navigationEpochRef.current).toBe(1);

    // Re-clicking the already active session focuses it without bumping navigationEpochRef.
    const returnedHubId = await harness.api.resumeCandidate(baseRunner, baseCandidate, { onOptimisticOpen });
    expect(returnedHubId).toBe('hub-1');
    expect(harness.navigationEpochRef.current).toBe(1);
    expect(onOptimisticOpen).toHaveBeenCalledWith('pc-1', 'hub-1');

    commandGate.resolve(Response.json({ ok: true }));
    await expect(pendingTakeover).resolves.toBe('hub-1');
    expect(harness.getPhase()).toBe('controlled');
    expect(harness.getSessions().find(s => s.hubSessionId === 'hub-1')?.controlConnected).toBe(true);
  });

  it('does not strand in-flight release when re-entering the active Codex session via resumeCandidate', async () => {
    const controlledSession: RemoteSessionInfo = { ...baseSession, controlConnected: true };
    const releaseGate = createDeferred<void>();
    vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
      if (url.endsWith('/sessions')) return makeSnapshotResponse(false, 'idle');
      const { client_cmd_id } = JSON.parse(String(options?.body));
      await releaseGate.promise;
      return Response.json({
        receipt: {
          client_cmd_id,
          status: 'accepted',
          result: { binding: makeBinding({ control_connected: false, execution_state: 'idle' }) },
        },
      });
    });

    const harness = mountActions({
      sessions: [controlledSession],
      activeSession: controlledSession,
    });

    const pendingRelease = harness.api.changeSessionControl('release', new AbortController().signal, vi.fn());
    expect(harness.getPhase()).toBe('releasing');

    await harness.api.resumeCandidate(baseRunner, baseCandidate);
    expect(harness.navigationEpochRef.current).toBe(1);

    releaseGate.resolve();
    await expect(pendingRelease).resolves.toBe('hub-1');
    expect(harness.getPhase()).toBe('readonly');
    expect(harness.getSessions()[0]?.controlConnected).toBe(false);
  });

  it('still increments navigationEpochRef when resumeCandidate switches to a different existing session', async () => {
    const commandGate = createDeferred<void>();
    vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
      if (url.endsWith('/sessions')) return makeSnapshotResponse(false, 'idle');
      const { client_cmd_id } = JSON.parse(String(options?.body));
      await commandGate.promise;
      return Response.json({
        receipt: {
          client_cmd_id,
          status: 'accepted',
          result: { binding: makeBinding({ control_connected: true, execution_state: 'idle' }) },
        },
      });
    });

    const harness = mountActions({
      sessions: [baseSession, otherSession],
      activeSession: baseSession,
    });

    const pendingTakeover = harness.api.changeSessionControl('acquire', new AbortController().signal, vi.fn());
    expect(harness.navigationEpochRef.current).toBe(1);

    await harness.api.resumeCandidate(baseRunner, otherCandidate);
    expect(harness.navigationEpochRef.current).toBe(2);

    commandGate.resolve();
    await expect(pendingTakeover).resolves.toBeUndefined();
    expect(harness.getPhase()).toBe('acquiring');
  });

  it('fences late changeSessionControl acquire reply across endpoint switch without leaking sessions or refreshing', async () => {
    const commandGate = createDeferred<void>();
    vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
      if (url.endsWith('/sessions')) return makeSnapshotResponse(false, 'idle');
      const { client_cmd_id } = JSON.parse(String(options?.body));
      await commandGate.promise;
      return Response.json({
        receipt: {
          client_cmd_id,
          status: 'accepted',
          result: {
            binding: makeBinding({
              hub_session_id: 'hub-1',
              control_connected: true,
              execution_state: 'idle',
            }),
          },
        },
      });
    });

    const harness = mountActions({
      sessions: [baseSession],
      activeSession: baseSession,
    });

    const pendingTakeover = harness.api.changeSessionControl('acquire', new AbortController().signal, vi.fn());
    expect(harness.getPhase()).toBe('acquiring');

    // Simulate endpoint switch: bump connectionEpochRef and clear sessions to new endpoint's empty list.
    harness.connectionEpochRef.current += 1;
    harness.setSessions([]);
    harness.setSessions.mockClear();
    harness.setControlPhase.mockClear();

    commandGate.resolve();
    await expect(pendingTakeover).resolves.toBeUndefined();

    expect(harness.getSessions()).toEqual([]);
    expect(harness.setSessions).not.toHaveBeenCalled();
    expect(harness.setControlPhase).not.toHaveBeenCalled();
    expect(harness.refreshSnapshot).not.toHaveBeenCalled();
  });

  it('fences late changeSessionControl release progress, completion, and failure across endpoint switch', async () => {
    vi.useFakeTimers();
    const controlledSession: RemoteSessionInfo = { ...baseSession, controlConnected: true };
    const releasePostGate = createDeferred<void>();
    vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
      if (url.endsWith('/sessions')) return makeSnapshotResponse(false, 'idle');
      if (options?.method !== 'POST') {
        return Response.json({
          binding: makeBinding({ control_connected: false, execution_state: 'idle' }),
        });
      }
      const { client_cmd_id } = JSON.parse(String(options.body));
      await releasePostGate.promise;
      return Response.json({
        receipt: {
          client_cmd_id,
          status: 'accepted',
          result: { binding: makeBinding({ control_connected: false, execution_state: 'releasing_control' }) },
        },
      });
    });

    const harness = mountActions({
      sessions: [controlledSession],
      activeSession: controlledSession,
    });

    const pendingRelease = harness.api.changeSessionControl('release', new AbortController().signal, vi.fn());

    // Switch endpoint before release response arrives.
    harness.connectionEpochRef.current += 1;
    harness.setSessions([]);
    harness.setSessions.mockClear();
    harness.setControlPhase.mockClear();

    releasePostGate.resolve();
    await vi.advanceTimersByTimeAsync(1_600);
    await expect(pendingRelease).resolves.toBeUndefined();

    expect(harness.getSessions()).toEqual([]);
    expect(harness.setSessions).not.toHaveBeenCalled();
    expect(harness.setControlPhase).not.toHaveBeenCalled();
    expect(harness.refreshSnapshot).not.toHaveBeenCalled();

    // Also verify late rejection after endpoint switch skips catch phase reset and finally refresh.
    const failGate = createDeferred<void>();
    vi.stubGlobal('fetch', async () => {
      await failGate.promise;
      throw new Error('network failed');
    });
    const failHarness = mountActions({
      sessions: [controlledSession],
      activeSession: controlledSession,
    });
    const failingRelease = failHarness.api.changeSessionControl('release', new AbortController().signal, vi.fn());
    failHarness.connectionEpochRef.current += 1;
    failHarness.setControlPhase.mockClear();

    failGate.resolve();
    await expect(failingRelease).rejects.toThrow('尚未确认释放结果');
    expect(failHarness.setControlPhase).not.toHaveBeenCalled();
    expect(failHarness.refreshSnapshot).not.toHaveBeenCalled();
  });

  it('guards canRelease against cached snapshots, offline states, and hostGeneration mismatches', () => {
    // Baseline fresh, online, generation-matched controlled session allows release.
    expect(resolveCodexControlView(makeControlViewInput()).canRelease).toBe(true);

    // Cached snapshot must disable canRelease.
    expect(resolveCodexControlView(makeControlViewInput({ fromCache: true })).canRelease).toBe(false);

    // Offline browser must disable canRelease.
    expect(resolveCodexControlView(makeControlViewInput({ browserOnline: false })).canRelease).toBe(false);

    // Offline runner must disable canRelease even if session.online is stale true.
    expect(
      resolveCodexControlView(makeControlViewInput({ runner: { ...baseRunner, online: false } })).canRelease,
    ).toBe(false);

    // Mismatched runner.hostGeneration vs session.hostGeneration must disable canRelease.
    expect(
      resolveCodexControlView(makeControlViewInput({ runner: { ...baseRunner, hostGeneration: 'gen-2' } })).canRelease,
    ).toBe(false);

    // Empty session.hostGeneration when runner reports hostGeneration must disable canRelease.
    expect(
      resolveCodexControlView(
        makeControlViewInput({ session: { ...baseSession, controlConnected: true, hostGeneration: '' } }),
      ).canRelease,
    ).toBe(false);

    // Null runner or runner without hostGeneration remains allowed when session/browser are live.
    expect(resolveCodexControlView(makeControlViewInput({ runner: null })).canRelease).toBe(true);
    expect(
      resolveCodexControlView(makeControlViewInput({ runner: { ...baseRunner, hostGeneration: undefined } })).canRelease,
    ).toBe(true);
  });
});
