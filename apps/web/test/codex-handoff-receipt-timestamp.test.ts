/**
 * Regression tests verifying confirmedAt is stamped on receipt/detail arrival in codexTakeover.ts
 * so concurrent passive snapshots cannot drop accepted takeover or release receipts, while
 * preserving snapshotStartedAt reuse and active desktop-turn conflict fences.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { applyConfirmedControlWithOutcome } from '../src/lib/codexControlView';
import { releaseSessionControl, takeOverIdleCodex } from '../src/lib/codexTakeover';
import type { AgentHubControlPhase } from '../src/state/agentHubFsm';
import { createTimerBag } from '../src/state/ephemeralStores';
import { useAgentHubActions, type ActiveRemoteTarget } from '../src/state/useAgentHubActions';
import {
  createIdempotencyGuard,
  readSessionDraft,
  writeSessionDraft,
} from '../src/utils/experienceContinuity';

const THREAD_ID = '01234567-1234-4321-9123-123456789abc';
const WORKSPACE = 'ws-osmat-0123456789abcdef';

const baseSession: RemoteSessionInfo = {
  runnerId: 'pc',
  hubSessionId: 'hub-1',
  hostGeneration: 'gen-1',
  title: 'Codex Thread',
  agent: 'codex',
  workspacePath: WORKSPACE,
  providerSessionId: THREAD_ID,
  online: true,
  executionState: 'idle',
  controlConnected: false,
  currentTurnId: null,
};

const baseRunner: RemoteRunnerInfo = {
  id: 'pc',
  online: true,
  hostGeneration: 'gen-1',
  workspaces: [WORKSPACE],
  workspaceLabels: {},
  remoteFsSupported: true,
  candidates: [
    {
      provider: 'codex',
      providerSessionId: THREAD_ID,
      executionState: 'idle',
      desktopActive: false,
      workspacePath: WORKSPACE,
      title: baseSession.title,
    },
  ],
};

function makeBinding(overrides: Record<string, unknown> = {}) {
  return {
    hub_session_id: 'hub-1',
    provider_session_id: THREAD_ID,
    workspace_path: WORKSPACE,
    host_generation: 'gen-1',
    execution_state: 'idle',
    control_connected: false,
    current_turn_id: null,
    ...overrides,
  };
}

function makeSnapshotResponse(sessions = [makeBinding()]) {
  return Response.json({
    runners: [
      {
        runner_id: 'pc',
        online: true,
        hello: {
          host_generation: 'gen-1',
          discovery: {
            candidates: [
              {
                provider_session_id: THREAD_ID,
                provider: 'codex',
                desktop_active: false,
                execution_state: 'idle',
              },
            ],
          },
        },
      },
    ],
    sessions: sessions.map((binding) => ({
      runner_id: 'pc',
      provider: 'codex',
      online: true,
      binding,
    })),
  });
}

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (key: string) => store.get(key) ?? null,
    key: (index: number) => [...store.keys()][index] ?? null,
    removeItem: (key: string) => {
      store.delete(key);
    },
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
  };
}

function captureActions(opts: {
  activeSession: RemoteSessionInfo;
  sessions?: RemoteSessionInfo[];
  runner?: RemoteRunnerInfo;
  initialPhase?: AgentHubControlPhase;
  migrateAttachments?: (from: ActiveRemoteTarget, to: ActiveRemoteTarget) => void;
}) {
  const runner = opts.runner ?? baseRunner;
  let liveSessions = [...(opts.sessions ?? [opts.activeSession])];
  let controlPhase: AgentHubControlPhase = opts.initialPhase ?? (opts.activeSession.controlConnected ? 'controlled' : 'readonly');
  const sessionsRef = { current: liveSessions };
  const navigationEpochRef = { current: 1 };
  const activeConnectionEpochRef = { current: 1 };
  const idempotencyRef = { current: createIdempotencyGuard() };
  const timersRef = { current: createTimerBag() };
  const onToastRef = { current: vi.fn() };
  const setSessions = (updater: (prev: RemoteSessionInfo[]) => RemoteSessionInfo[]) => {
    liveSessions = updater(liveSessions);
    sessionsRef.current = liveSessions;
  };
  let api!: ReturnType<typeof useAgentHubActions>;
  function Harness() {
    api = useAgentHubActions({
      activeSession: opts.activeSession,
      activeRunner: runner,
      sessionsRef,
      optimisticPrompts: [],
      pendingStartRef: { current: null },
      idempotencyRef,
      timersRef,
      activeConnectionEpochRef,
      navigationEpochRef,
      onToastRef,
      migrateAttachments: opts.migrateAttachments,
      setActiveTarget: vi.fn(),
      setSessions,
      setOptimisticPrompts: vi.fn(),
      setCmdBusy: vi.fn(),
      setLaunchingKey: vi.fn(),
      setControlPhase: (next) => {
        controlPhase = typeof next === 'function' ? next(controlPhase) : next;
      },
      refreshSnapshot: vi.fn(async () => {}),
      refreshActiveHistory: vi.fn(async () => {}),
    });
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  return {
    api,
    getSessions: () => liveSessions,
    getControlPhase: () => controlPhase,
    setLiveSessions: (next: RemoteSessionInfo[]) => {
      liveSessions = next;
      sessionsRef.current = next;
    },
  };
}

describe('Codex handoff confirmedAt receipt arrival timestamp', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('commits synchronous HTTP 200 takeover when a passive snapshot advances bindingStateAtMs mid-flight', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);

    const ctx = captureActions({
      activeSession: { ...baseSession, bindingStateAtMs: 9_900 },
      initialPhase: 'readonly',
    });

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/sessions')) return makeSnapshotResponse();
      const { client_cmd_id } = JSON.parse(String(init?.body ?? '{}'));
      // Passive background poll arrives mid-flight and advances bindingStateAtMs to 10_050.
      vi.setSystemTime(10_050);
      ctx.setLiveSessions([{ ...baseSession, bindingStateAtMs: 10_050 }]);
      // Command acceptance arrives at 10_120.
      vi.setSystemTime(10_120);
      return Response.json({
        receipt: {
          client_cmd_id,
          status: 'accepted',
          result: { binding: makeBinding({ control_connected: true, execution_state: 'idle' }) },
        },
      });
    }));

    const ownerId = await ctx.api.changeSessionControl('acquire', new AbortController().signal, vi.fn());
    expect(ownerId).toBe('hub-1');
    expect(ctx.getControlPhase()).toBe('controlled');
    expect(ctx.getSessions()[0]).toMatchObject({
      controlConnected: true,
      executionState: 'idle',
      bindingStateAtMs: 10_120,
    });
  });

  it('preserves snapshotStartedAt and migrates drafts/attachments when reusing an already-connected sibling binding', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(12_000);
    const storage = createMemoryStorage();
    vi.stubGlobal('window', {
      location: { hostname: 'localhost', protocol: 'http:', origin: 'http://localhost', port: '', pathname: '/', href: 'http://localhost/' },
      localStorage: storage,
    });
    vi.stubGlobal('localStorage', storage);
    writeSessionDraft('ah:pc::hub-1', 'unsent follow-up');

    const migrateAttachments = vi.fn();
    const siblingOwner: RemoteSessionInfo = { ...baseSession, hubSessionId: 'hub-owner', controlConnected: false, bindingStateAtMs: 11_900 };
    const ctx = captureActions({
      activeSession: { ...baseSession, bindingStateAtMs: 11_900 },
      sessions: [{ ...baseSession, bindingStateAtMs: 11_900 }, siblingOwner],
      initialPhase: 'readonly',
      migrateAttachments,
    });

    vi.stubGlobal('fetch', vi.fn(async () => {
      vi.setSystemTime(12_250);
      return makeSnapshotResponse([
        makeBinding({ hub_session_id: 'hub-1', control_connected: false }),
        makeBinding({ hub_session_id: 'hub-owner', control_connected: true }),
      ]);
    }));

    const ownerId = await ctx.api.changeSessionControl('acquire', new AbortController().signal, vi.fn());
    expect(ownerId).toBe('hub-owner');
    expect(ctx.getControlPhase()).toBe('controlled');
    expect(ctx.getSessions().find((item) => item.hubSessionId === 'hub-owner')).toMatchObject({
      controlConnected: true,
      bindingStateAtMs: 12_000,
    });
    expect(readSessionDraft('ah:pc::hub-owner')).toBe('unsent follow-up');
    expect(migrateAttachments).toHaveBeenCalledWith(
      { runnerId: 'pc', hubSessionId: 'hub-1' },
      { runnerId: 'pc', hubSessionId: 'hub-owner' },
    );
  });

  it('commits synchronous HTTP 200 release when a passive snapshot advances bindingStateAtMs mid-flight', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(20_000);

    const controlled: RemoteSessionInfo = { ...baseSession, controlConnected: true, bindingStateAtMs: 19_900 };
    const ctx = captureActions({
      activeSession: controlled,
      initialPhase: 'controlled',
    });

    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const { client_cmd_id } = JSON.parse(String(init?.body ?? '{}'));
      // Passive snapshot advances bindingStateAtMs while release_control is in flight.
      vi.setSystemTime(20_060);
      ctx.setLiveSessions([{ ...controlled, bindingStateAtMs: 20_060 }]);
      vi.setSystemTime(20_110);
      return Response.json({
        receipt: {
          client_cmd_id,
          status: 'accepted',
          result: { binding: makeBinding({ control_connected: false, execution_state: 'idle' }) },
        },
      });
    }));

    const ownerId = await ctx.api.changeSessionControl('release', new AbortController().signal, vi.fn());
    expect(ownerId).toBe('hub-1');
    expect(ctx.getControlPhase()).toBe('readonly');
    expect(ctx.getSessions()[0]).toMatchObject({
      controlConnected: false,
      executionState: 'idle',
      bindingStateAtMs: 20_110,
    });
  });

  it('stamps confirmedAt on arrival for HTTP 202 queued receipt polling under concurrent snapshot advance', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(30_000);

    let liveSessions: RemoteSessionInfo[] = [{ ...baseSession, bindingStateAtMs: 29_900 }];
    let postedCmdId = '';
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/sessions')) return makeSnapshotResponse();
      if (init?.method === 'POST') {
        postedCmdId = JSON.parse(String(init.body ?? '{}')).client_cmd_id;
        return Response.json({ status: 'queued', client_cmd_id: postedCmdId }, { status: 202 });
      }
      // Passive snapshot arrives during fetchRemoteSessionDetail at 30_850; detail resolves at 30_900.
      vi.setSystemTime(30_850);
      liveSessions = [{ ...baseSession, bindingStateAtMs: 30_850 }];
      vi.setSystemTime(30_900);
      return Response.json({
        commands: [
          {
            command: {
              client_cmd_id: postedCmdId,
              host_generation: 'gen-1',
              hub_session_id: 'hub-1',
            },
            receipt: {
              status: 'accepted',
              result: { binding: makeBinding({ control_connected: true, execution_state: 'idle' }) },
            },
          },
        ],
      });
    }));

    const takeoverPromise = takeOverIdleCodex(baseSession, new AbortController().signal, vi.fn());
    await vi.advanceTimersByTimeAsync(800);
    const confirmed = await takeoverPromise;

    expect(confirmed.confirmedAt).toBe(30_900);
    const applied = applyConfirmedControlWithOutcome(liveSessions, 'pc', confirmed, confirmed.confirmedAt);
    expect(applied.accepted).toBe(true);
    expect(applied.sessions[0]).toMatchObject({
      controlConnected: true,
      executionState: 'idle',
      bindingStateAtMs: 30_900,
    });
  });

  it('stamps confirmedAt on arrival for releasing_control settle polling under concurrent snapshot advance', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(40_000);

    const controlled: RemoteSessionInfo = { ...baseSession, controlConnected: true, bindingStateAtMs: 39_900 };
    let liveSessions: RemoteSessionInfo[] = [controlled];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const { client_cmd_id } = JSON.parse(String(init.body ?? '{}'));
        return Response.json({
          receipt: {
            client_cmd_id,
            status: 'accepted',
            result: { binding: makeBinding({ control_connected: false, execution_state: 'releasing_control' }) },
          },
        });
      }
      // Passive snapshot advances bindingStateAtMs during the 1500ms settle detail fetch.
      vi.setSystemTime(41_550);
      liveSessions = [{ ...baseSession, controlConnected: false, executionState: 'idle', bindingStateAtMs: 41_550 }];
      vi.setSystemTime(41_620);
      return Response.json({
        binding: makeBinding({ control_connected: false, execution_state: 'idle' }),
      });
    }));

    const releasePromise = releaseSessionControl(controlled, new AbortController().signal, vi.fn());
    await vi.advanceTimersByTimeAsync(1_500);
    const settled = await releasePromise;

    expect(settled.confirmedAt).toBe(41_620);
    const applied = applyConfirmedControlWithOutcome(liveSessions, 'pc', settled, settled.confirmedAt);
    expect(applied.accepted).toBe(true);
    expect(applied.sessions[0]).toMatchObject({
      controlConnected: false,
      executionState: 'idle',
      bindingStateAtMs: 41_620,
    });
  });

  it('preserves snapshotStartedAt when takeOverIdleCodex reuses an already-connected sibling binding', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(50_000);

    vi.stubGlobal('fetch', vi.fn(async () => {
      vi.setSystemTime(50_250);
      return makeSnapshotResponse([
        makeBinding({ hub_session_id: 'hub-1', control_connected: false }),
        makeBinding({ hub_session_id: 'hub-owner', control_connected: true }),
      ]);
    }));

    const reused = await takeOverIdleCodex(baseSession, new AbortController().signal, vi.fn());
    expect(reused.hubSessionId).toBe('hub-owner');
    expect(reused.controlConnected).toBe(true);
    expect(reused.confirmedAt).toBe(50_000);
  });

  it('still rejects delayed release when Codex Desktop starts an active turn mid-flight', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(60_000);

    const controlled: RemoteSessionInfo = { ...baseSession, controlConnected: true, bindingStateAtMs: 59_900 };
    const ctx = captureActions({
      activeSession: controlled,
      initialPhase: 'controlled',
    });

    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const { client_cmd_id } = JSON.parse(String(init?.body ?? '{}'));
      // Desktop takes over and starts an active turn before release receipt arrives.
      vi.setSystemTime(60_050);
      ctx.setLiveSessions([
        {
          ...baseSession,
          controlConnected: false,
          executionState: 'running',
          desktopActive: true,
          bindingStateAtMs: 60_050,
        },
      ]);
      vi.setSystemTime(60_120);
      return Response.json({
        receipt: {
          client_cmd_id,
          status: 'accepted',
          result: { binding: makeBinding({ control_connected: false, execution_state: 'unknown' }) },
        },
      });
    }));

    const result = await ctx.api.changeSessionControl('release', new AbortController().signal, vi.fn());
    expect(result).toBeUndefined();
    expect(ctx.getControlPhase()).toBe('readonly');
    expect(ctx.getSessions()[0]).toMatchObject({
      controlConnected: false,
      executionState: 'running',
      desktopActive: true,
      bindingStateAtMs: 60_050,
    });
  });
});
