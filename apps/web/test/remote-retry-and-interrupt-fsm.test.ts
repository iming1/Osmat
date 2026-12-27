import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import {
  transitionControlFsm,
  type AgentHubControlPhase,
  type OptimisticRemotePrompt,
} from '../src/state/agentHubFsm';
import { createTimerBag } from '../src/state/ephemeralStores';
import { useAgentHubActions } from '../src/state/useAgentHubActions';
import { createIdempotencyGuard } from '../src/utils/experienceContinuity';
import { makeRemoteTestSession } from './helpers/agentHubActionsHarness';

function mountActions(opts: {
  activeSession: RemoteSessionInfo;
  liveSessions?: RemoteSessionInfo[];
  initialPrompts?: OptimisticRemotePrompt[];
  initialPhase?: AgentHubControlPhase;
}) {
  const sessionsRef = { current: opts.liveSessions ?? [opts.activeSession] };
  const navigationEpochRef = { current: 1 };
  const connectionEpochRef = { current: 1 };
  const idempotencyRef = { current: createIdempotencyGuard() };
  const timersRef = { current: createTimerBag() };
  const onToast = vi.fn();
  const onToastRef = { current: onToast };
  const refreshSnapshot = vi.fn(async () => {});
  const refreshActiveHistory = vi.fn(async () => {});
  let prompts: OptimisticRemotePrompt[] = opts.initialPrompts ? [...opts.initialPrompts] : [];
  let promptMutations = 0;
  let controlPhase: AgentHubControlPhase = opts.initialPhase ?? 'controlled';
  let actions!: ReturnType<typeof useAgentHubActions>;

  function Harness() {
    actions = useAgentHubActions({
      runners: [],
      sessionsRef,
      navigationEpochRef,
      connectionEpochRef,
      activeSession: opts.activeSession,
      activeRunner: null,
      canonicalItems: [],
      optimisticPrompts: prompts,
      setOptimisticPrompts: (updater) => {
        promptMutations += 1;
        prompts = typeof updater === 'function' ? updater(prompts) : updater;
      },
      setSessions: (updater) => {
        sessionsRef.current = typeof updater === 'function' ? updater(sessionsRef.current) : updater;
      },
      setActiveTarget: vi.fn(),
      setControlPhase: (updater) => {
        controlPhase = typeof updater === 'function' ? updater(controlPhase) : updater;
      },
      setGlobalApprovals: vi.fn(),
      setGlobalQuestions: vi.fn(),
      refreshSnapshot,
      refreshActiveHistory,
      idempotencyRef,
      timersRef,
      onToastRef,
    });
    return null;
  }

  renderToStaticMarkup(createElement(Harness));
  return {
    actions,
    sessionsRef,
    navigationEpochRef,
    connectionEpochRef,
    timersRef,
    onToast,
    refreshSnapshot,
    refreshActiveHistory,
    getPrompts: () => prompts,
    getPromptMutations: () => promptMutations,
    getControlPhase: () => controlPhase,
  };
}

function makeUnknownOutcomePrompt(
  session: RemoteSessionInfo,
  overrides: Partial<OptimisticRemotePrompt> = {},
): OptimisticRemotePrompt {
  return {
    id: 'opt-unknown-1',
    runnerId: session.runnerId,
    hubSessionId: session.hubSessionId,
    text: 'retry me',
    rawText: 'retry me',
    clientCmdId: 'cmd-unknown-1',
    createdAt: 1000,
    status: 'failed',
    errorCode: 'command_outcome_unknown',
    errorMessage: '执行结果未知',
    acquireControl: true,
    retryCommand: {
      hostGeneration: session.hostGeneration ?? 'gen-1',
      command: { action: 'send_prompt', text: 'retry me', acquire_control: true },
    },
    ...overrides,
  };
}

describe('transitionControlFsm CMD_FAIL phase scoping', () => {
  it('preserves acquiring on unrelated command failures and exits on acquire, prompt, or omitted action', () => {
    for (const action of ['command', 'release', 'interrupt'] as const) {
      expect(transitionControlFsm('acquiring', { type: 'CMD_FAIL', action, fallbackControlled: false })).toBe('acquiring');
      expect(transitionControlFsm('acquiring', { type: 'CMD_FAIL', action, fallbackControlled: true })).toBe('acquiring');
    }
    expect(transitionControlFsm('acquiring', { type: 'CMD_FAIL', action: 'acquire', fallbackControlled: false })).toBe('readonly');
    expect(transitionControlFsm('acquiring', { type: 'CMD_FAIL', action: 'acquire', fallbackControlled: true })).toBe('controlled');
    expect(transitionControlFsm('acquiring', { type: 'CMD_FAIL', action: 'prompt', fallbackControlled: false })).toBe('readonly');
    expect(transitionControlFsm('acquiring', { type: 'CMD_FAIL', action: 'prompt', fallbackControlled: true })).toBe('controlled');
    expect(transitionControlFsm('acquiring', { type: 'CMD_FAIL', fallbackControlled: false })).toBe('readonly');
    expect(transitionControlFsm('acquiring', { type: 'CMD_FAIL', fallbackControlled: true })).toBe('controlled');
  });

  it('preserves releasing on unrelated command failures and exits on release or omitted action', () => {
    for (const action of ['command', 'prompt', 'acquire', 'interrupt'] as const) {
      expect(transitionControlFsm('releasing', { type: 'CMD_FAIL', action, fallbackControlled: false })).toBe('releasing');
      expect(transitionControlFsm('releasing', { type: 'CMD_FAIL', action, fallbackControlled: true })).toBe('releasing');
    }
    expect(transitionControlFsm('releasing', { type: 'CMD_FAIL', action: 'release', fallbackControlled: false })).toBe('readonly');
    expect(transitionControlFsm('releasing', { type: 'CMD_FAIL', action: 'release', fallbackControlled: true })).toBe('controlled');
    expect(transitionControlFsm('releasing', { type: 'CMD_FAIL', fallbackControlled: true })).toBe('controlled');
    expect(transitionControlFsm('releasing', { type: 'CMD_FAIL', fallbackControlled: false })).toBe('readonly');
  });

  it('preserves interrupting on unrelated command failures and exits on interrupt or omitted action', () => {
    for (const action of ['command', 'prompt', 'acquire', 'release'] as const) {
      expect(transitionControlFsm('interrupting', { type: 'CMD_FAIL', action, fallbackControlled: true })).toBe('interrupting');
      expect(transitionControlFsm('interrupting', { type: 'CMD_FAIL', action, fallbackControlled: false })).toBe('interrupting');
    }
    expect(transitionControlFsm('interrupting', { type: 'CMD_FAIL', action: 'interrupt', fallbackControlled: true })).toBe('controlled');
    expect(transitionControlFsm('interrupting', { type: 'CMD_FAIL', action: 'interrupt', fallbackControlled: false })).toBe('readonly');
    expect(transitionControlFsm('interrupting', { type: 'CMD_FAIL', fallbackControlled: true })).toBe('controlled');
  });
});

describe('Unknown-outcome retry send-block guards and session lock', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('blocks and toasts without dispatching or mutating prompts when liveSession is releasing_control', async () => {
    const staleActive = makeRemoteTestSession('hub-release');
    const liveReleasing: RemoteSessionInfo = { ...staleActive, executionState: 'releasing_control' };
    const prompt = makeUnknownOutcomePrompt(staleActive);
    const harness = mountActions({ activeSession: staleActive, liveSessions: [liveReleasing], initialPrompts: [prompt] });
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const ok = await harness.actions.retryOptimisticPrompt(prompt.id);
    expect(ok).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(harness.getPromptMutations()).toBe(0);
    expect(harness.onToast).toHaveBeenCalledWith('会话正在释放控制权，请稍候重试');
  });

  it('blocks and toasts without dispatching when hostGeneration is empty', async () => {
    const session: RemoteSessionInfo = { ...makeRemoteTestSession('hub-no-gen'), hostGeneration: '' };
    const prompt = makeUnknownOutcomePrompt(session, { retryCommand: undefined });
    const harness = mountActions({ activeSession: session, initialPrompts: [prompt] });
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const ok = await harness.actions.retryOptimisticPrompt(prompt.id);
    expect(ok).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(harness.getPromptMutations()).toBe(0);
    expect(harness.onToast).toHaveBeenCalledWith('该 Runner 尚未就绪（缺少 host_generation），请稍候自动同步');
  });

  it('blocks unknown-outcome retry while another prompt send holds the session lock', async () => {
    const session = makeRemoteTestSession('hub-locked');
    const prompt = makeUnknownOutcomePrompt(session);
    const harness = mountActions({ activeSession: session, initialPrompts: [prompt] });
    let resolveSend!: (res: Response) => void;
    const fetchSpy = vi.fn((_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { client_cmd_id: string };
      return new Promise<Response>((resolve) => {
        resolveSend = () => resolve(Response.json({ receipt: { client_cmd_id: body.client_cmd_id, status: 'accepted' } }));
      });
    });
    vi.stubGlobal('fetch', fetchSpy);

    const sendPromise = harness.actions.sendOptimisticPrompt('concurrent send');
    const mutationsAfterSendStart = harness.getPromptMutations();

    const retryOk = await harness.actions.retryOptimisticPrompt(prompt.id);
    expect(retryOk).toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(harness.getPromptMutations()).toBe(mutationsAfterSendStart);
    expect(harness.onToast).toHaveBeenCalledWith('当前会话正在发送指令，请稍候重试');

    resolveSend(new Response());
    expect(await sendPromise).toBe(true);
  });

  it('holds the session lock across executeUnknownOutcomeRetry and releases it in finally on matching connEpoch', async () => {
    const session = makeRemoteTestSession('hub-hold-lock');
    const prompt = makeUnknownOutcomePrompt(session);
    const harness = mountActions({ activeSession: session, initialPrompts: [prompt] });
    let resolveDetail!: (res: Response) => void;
    const fetchSpy = vi.fn((_url: string, init?: RequestInit) => {
      if (!init?.method || init.method === 'GET') {
        return new Promise<Response>((resolve) => {
          resolveDetail = resolve;
        });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { client_cmd_id: string };
      return Promise.resolve(Response.json({
        receipt: { client_cmd_id: body.client_cmd_id, status: 'accepted', result: { turn: { id: 'turn-after-retry' } } },
      }));
    });
    vi.stubGlobal('fetch', fetchSpy);

    const retryPromise = harness.actions.retryOptimisticPrompt(prompt.id);
    const blockedSend = await harness.actions.sendOptimisticPrompt('while retrying');
    expect(blockedSend).toBe(false);
    expect(harness.onToast).toHaveBeenCalledWith('当前会话正在发送指令，请稍候重试');

    resolveDetail(Response.json({
      commands: [{ client_cmd_id: prompt.clientCmdId, status: 'accepted', result: { turn: { id: 'turn-reconciled' } } }],
    }));
    expect(await retryPromise).toBe(true);

    const nextSend = await harness.actions.sendOptimisticPrompt('after retry released');
    expect(nextSend).toBe(true);
  });

  it('does not release a newer connection epoch lock when an older unknown-outcome retry settles', async () => {
    const session = makeRemoteTestSession('hub-epoch-fence');
    const prompt = makeUnknownOutcomePrompt(session);
    const harness = mountActions({ activeSession: session, initialPrompts: [prompt] });
    let resolveOldDetail!: (res: Response) => void;
    let resolveNewSend!: (res: Response) => void;
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
      if (!init?.method || init.method === 'GET') {
        return new Promise<Response>((resolve) => { resolveOldDetail = resolve; });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { client_cmd_id: string };
      return new Promise<Response>((resolve) => {
        resolveNewSend = () => resolve(Response.json({ receipt: { client_cmd_id: body.client_cmd_id, status: 'accepted' } }));
      });
    }));

    const oldRetry = harness.actions.retryOptimisticPrompt(prompt.id);
    // Simulate connection reset clearing the lock and advancing connectionEpoch
    harness.actions.resetActionState();
    harness.connectionEpochRef.current += 1;

    const newSend = harness.actions.sendOptimisticPrompt('new epoch send');
    resolveOldDetail(Response.json({ commands: [] }));
    await oldRetry;

    // The lock held by newSend in the new epoch must still block a concurrent send
    expect(await harness.actions.sendOptimisticPrompt('should stay blocked')).toBe(false);
    expect(harness.onToast).toHaveBeenCalledWith('当前会话正在发送指令，请稍候重试');

    resolveNewSend(new Response());
    expect(await newSend).toBe(true);
  });

  it('re-checks live session before resending when releasing_control arrives during fetchDetail, sends 0 POSTs, keeps card retryable, and unlocks in finally', async () => {
    const session = makeRemoteTestSession('hub-release-mid-detail');
    const prompt = makeUnknownOutcomePrompt(session);
    const harness = mountActions({ activeSession: session, initialPrompts: [prompt] });
    let resolveDetail!: (res: Response) => void;
    let postCount = 0;
    const fetchSpy = vi.fn((_url: string, init?: RequestInit) => {
      if (!init?.method || init.method === 'GET') {
        return new Promise<Response>((resolve) => {
          resolveDetail = resolve;
        });
      }
      postCount += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as { client_cmd_id: string };
      return Promise.resolve(Response.json({
        receipt: { client_cmd_id: body.client_cmd_id, status: 'accepted' },
      }));
    });
    vi.stubGlobal('fetch', fetchSpy);

    const retryPromise = harness.actions.retryOptimisticPrompt(prompt.id);
    // Snapshot/other client transitions the same session to releasing_control while GET is in flight.
    harness.sessionsRef.current = [{ ...session, executionState: 'releasing_control' }];
    resolveDetail(Response.json({ commands: [] }));

    expect(await retryPromise).toBe(false);
    expect(postCount).toBe(0);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(harness.onToast).toHaveBeenCalledWith('会话正在释放控制权，请稍候重试');
    expect(harness.getPrompts()[0]).toMatchObject({
      id: prompt.id,
      status: 'failed',
      clientCmdId: prompt.clientCmdId,
      errorCode: 'command_outcome_unknown',
      errorMessage: '执行结果未知',
      retryCommand: prompt.retryCommand,
    });

    // Once releasing_control finishes, finally must have released the session lock so sending succeeds.
    harness.sessionsRef.current = [{ ...session, executionState: 'idle' }];
    expect(await harness.actions.sendOptimisticPrompt('after release')).toBe(true);
    expect(postCount).toBe(1);
  });

  it('does not block reconcile-only branch when releasing_control arrives during fetchDetail and unlocks in finally', async () => {
    const session = makeRemoteTestSession('hub-reconcile-mid-release');
    const prompt = makeUnknownOutcomePrompt(session);
    const harness = mountActions({ activeSession: session, initialPrompts: [prompt] });
    let resolveDetail!: (res: Response) => void;
    let postCount = 0;
    const fetchSpy = vi.fn((_url: string, init?: RequestInit) => {
      if (!init?.method || init.method === 'GET') {
        return new Promise<Response>((resolve) => {
          resolveDetail = resolve;
        });
      }
      postCount += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as { client_cmd_id: string };
      return Promise.resolve(Response.json({
        receipt: { client_cmd_id: body.client_cmd_id, status: 'accepted' },
      }));
    });
    vi.stubGlobal('fetch', fetchSpy);

    const retryPromise = harness.actions.retryOptimisticPrompt(prompt.id);
    harness.sessionsRef.current = [{ ...session, executionState: 'releasing_control' }];
    resolveDetail(Response.json({
      commands: [{
        command: { client_cmd_id: prompt.clientCmdId, hub_session_id: session.hubSessionId },
        receipt: { client_cmd_id: prompt.clientCmdId, status: 'accepted', result: { turn: { id: 'turn-reconciled-release' } } },
      }],
    }));

    expect(await retryPromise).toBe(true);
    expect(postCount).toBe(0);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(harness.getPrompts()[0]).toMatchObject({
      id: prompt.id,
      status: 'sent',
      turnId: 'turn-reconciled-release',
    });

    harness.sessionsRef.current = [{ ...session, executionState: 'idle' }];
    expect(await harness.actions.sendOptimisticPrompt('after reconcile')).toBe(true);
    expect(postCount).toBe(1);
  });
});

describe('Indeterminate interrupt reconciliation in sendSessionCommand', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('schedules silent snapshot refresh and calls background refreshActiveHistory on indeterminate interrupt failure', async () => {
    vi.useFakeTimers();
    const session: RemoteSessionInfo = {
      ...makeRemoteTestSession('hub-interrupt-indeterminate'),
      executionState: 'running',
      currentTurnId: 'turn-running-1',
    };
    const harness = mountActions({ activeSession: session, initialPhase: 'controlled' });
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { client_cmd_id: string };
      return Response.json({ receipt: { client_cmd_id: body.client_cmd_id, status: 'indeterminate' } });
    }));

    const ok = await harness.actions.sendSessionCommand({ action: 'interrupt' }, '中断当前轮次');
    expect(ok).toBe(false);
    expect(harness.refreshActiveHistory).toHaveBeenCalledTimes(1);
    expect(harness.refreshActiveHistory).toHaveBeenCalledWith(true, { background: true });
    expect(harness.refreshSnapshot).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(600);
    expect(harness.refreshSnapshot).toHaveBeenCalledTimes(1);
    expect(harness.refreshSnapshot).toHaveBeenCalledWith({ silent: true });
  });

  it('skips refreshActiveHistory when navigationEpoch changed before indeterminate interrupt settles', async () => {
    vi.useFakeTimers();
    const session: RemoteSessionInfo = {
      ...makeRemoteTestSession('hub-interrupt-nav-changed'),
      executionState: 'running',
      currentTurnId: 'turn-running-2',
    };
    const harness = mountActions({ activeSession: session, initialPhase: 'controlled' });
    let resolveInterrupt!: (res: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { resolveInterrupt = resolve; })));

    const pending = harness.actions.sendSessionCommand({ action: 'interrupt' }, '中断当前轮次');
    harness.navigationEpochRef.current += 1;
    resolveInterrupt(new Response(JSON.stringify({ error: 'command_outcome_unknown' }), { status: 502 }));

    expect(await pending).toBe(false);
    expect(harness.refreshActiveHistory).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(600);
    expect(harness.refreshSnapshot).toHaveBeenCalledTimes(1);
    expect(harness.refreshSnapshot).toHaveBeenCalledWith({ silent: true });
  });

  it('does not trigger snapshot or history reconciliation on deterministic interrupt failure', async () => {
    vi.useFakeTimers();
    const session: RemoteSessionInfo = {
      ...makeRemoteTestSession('hub-interrupt-det-fail'),
      executionState: 'running',
      currentTurnId: 'turn-running-3',
    };
    const harness = mountActions({ activeSession: session, initialPhase: 'controlled' });
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { client_cmd_id: string };
      return Response.json({ receipt: { client_cmd_id: body.client_cmd_id, status: 'failed', code: 'interrupt_failed' } });
    }));

    expect(await harness.actions.sendSessionCommand({ action: 'interrupt' }, '中断当前轮次')).toBe(false);
    expect(harness.refreshActiveHistory).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(600);
    expect(harness.refreshSnapshot).not.toHaveBeenCalled();
  });
});

describe('N=20 deterministic control FSM and retry-guard repro verification', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('records 0/20 acquiring clobbers, 0/20 releasing clobbers, and 20/20 retry-guard enforcement', async () => {
    let acquiringClobbers = 0;
    let releasingClobbers = 0;
    let retryBlocksEnforced = 0;
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    for (let i = 0; i < 20; i += 1) {
      if (transitionControlFsm('acquiring', { type: 'CMD_FAIL', action: 'command', fallbackControlled: false }) !== 'acquiring') {
        acquiringClobbers += 1;
      }
      if (transitionControlFsm('releasing', { type: 'CMD_FAIL', action: 'command', fallbackControlled: true }) !== 'releasing') {
        releasingClobbers += 1;
      }

      const staleActive = makeRemoteTestSession(`n20-hub-${i}`);
      const liveReleasing: RemoteSessionInfo = { ...staleActive, executionState: 'releasing_control' };
      const prompt = makeUnknownOutcomePrompt(staleActive, { id: `opt-n20-${i}`, clientCmdId: `cmd-n20-${i}` });
      const harness = mountActions({ activeSession: staleActive, liveSessions: [liveReleasing], initialPrompts: [prompt] });
      const blocked = !(await harness.actions.retryOptimisticPrompt(prompt.id));
      if (blocked && harness.getPromptMutations() === 0 && harness.onToast.mock.calls.length === 1) {
        retryBlocksEnforced += 1;
      }
    }

    expect(acquiringClobbers).toBe(0);
    expect(releasingClobbers).toBe(0);
    expect(retryBlocksEnforced).toBe(20);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
