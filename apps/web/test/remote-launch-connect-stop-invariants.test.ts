/**
 * Osmat — Remote v3 Launch Reconciliation, Candidate Pending Preservation & Turn Fencing Regression Suite.
 * Covers non-atomic launch unknown-connect recovery, candidate pendingMap retention across 503/not_delivered
 * retries, cmdBusy tracking, debounced draft flushing on hub identity migration, and client-owned turn stop fencing.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoteDiscoveryCandidate, RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import {
  executeCandidateConnect,
  migrateRemoteHubIdentityState,
  shouldPreservePendingCandidateConnect,
  type PendingCandidateConnect,
} from '../src/lib/remoteCandidateConnect';
import {
  applyLaunchDispatchOutcomeToOptimisticPrompt,
  canInterruptAfterStart,
} from '../src/lib/remoteCommandReconcile';
import type { OptimisticRemotePrompt } from '../src/state/agentHubFsm';
import { createTimerBag } from '../src/state/ephemeralStores';
import { useAgentHubActions, type ActiveRemoteTarget } from '../src/state/useAgentHubActions';
import {
  createIdempotencyGuard,
  readSessionDraft,
  registerPreReleaseFlushHandler,
  writeSessionDraft,
} from '../src/utils/experienceContinuity';

function makeRunner(overrides: Partial<RemoteRunnerInfo> = {}): RemoteRunnerInfo {
  return {
    id: 'runner-inv',
    hostGeneration: 'gen-1',
    online: true,
    workspaces: ['/repo'],
    workspaceLabels: {},
    remoteFsSupported: false,
    connectInitialPrompt: false,
    candidates: [],
    pendingQuestions: [],
    ...overrides,
  };
}

function makeCandidate(overrides: Partial<RemoteDiscoveryCandidate> = {}): RemoteDiscoveryCandidate {
  return {
    provider: 'claude',
    providerSessionId: 'prov-inv-1',
    workspacePath: '/repo',
    title: 'Candidate Invariant',
    executionState: 'idle',
    lastActivityAtMs: 1_700_000_000_000,
    ...overrides,
  };
}

function makeSession(overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo {
  return {
    hubSessionId: 'hub-1',
    runnerId: 'runner-inv',
    title: 'Session',
    agent: 'codex',
    workspacePath: '/repo',
    executionState: 'idle',
    controlConnected: true,
    hostGeneration: 'gen-1',
    online: true,
    currentTurnId: null,
    bindingStateAtMs: 1000,
    ...overrides,
  };
}

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() { return store.size; },
    clear: () => store.clear(),
    getItem: (key: string) => store.get(key) ?? null,
    key: (index: number) => Array.from(store.keys())[index] ?? null,
    removeItem: (key: string) => { store.delete(key); },
    setItem: (key: string, value: string) => { store.set(key, String(value)); },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Non-atomic launch unknown connect reconciliation', () => {
  it('transitions optimistic prompt out of sending into failed with reconciled launchCmdId and preserved launch metadata', () => {
    const initial: OptimisticRemotePrompt[] = [{
      id: 'opt_first_1',
      runnerId: 'runner-inv',
      hubSessionId: 'hub-new',
      text: 'analyze repo',
      rawText: 'analyze repo',
      clientCmdId: 'first-cmd-1',
      createdAt: 1000,
      status: 'sending',
      acquireControl: true,
      retryCommand: { hostGeneration: 'gen-1', command: { action: 'send_prompt', text: 'analyze repo' } },
    }];
    const connectCmd = { action: 'connect', mode: 'create', workspace_path: '/repo' };
    const sendCmd = { action: 'send_prompt', acquire_control: true, text: 'analyze repo' };

    const next = applyLaunchDispatchOutcomeToOptimisticPrompt(initial, {
      promptClientCmdId: 'first-cmd-1',
      launchClientCmdId: 'launch-cmd-1',
      supportsAtomicInitialPrompt: false,
      connectSucceeded: false,
      hostGeneration: 'gen-1',
      connectCommand: connectCmd,
      initialPromptCommand: sendCmd,
      launch: { workspacePath: '/repo', label: 'repo', agentType: 'codex' },
      result: {
        ok: false,
        status: 504,
        data: null,
        errorCode: 'command_outcome_unknown',
        errorMessage: '未收到工作站回执',
        clientCmdId: 'launch-cmd-1',
      },
    });

    expect(next).toHaveLength(1);
    expect(next[0]).toMatchObject({
      id: 'opt_first_1',
      status: 'failed',
      clientCmdId: 'launch-cmd-1',
      errorCode: 'command_outcome_unknown',
      launch: { workspacePath: '/repo', label: 'repo', agentType: 'codex' },
      retryCommand: { hostGeneration: 'gen-1', command: connectCmd },
    });

    // Confirmed turnId must never be overwritten
    const confirmed: OptimisticRemotePrompt[] = [{ ...initial[0]!, status: 'sent', turnId: 'turn-bound' }];
    const unchanged = applyLaunchDispatchOutcomeToOptimisticPrompt(confirmed, {
      promptClientCmdId: 'first-cmd-1',
      launchClientCmdId: 'launch-cmd-1',
      supportsAtomicInitialPrompt: false,
      connectSucceeded: false,
      hostGeneration: 'gen-1',
      connectCommand: connectCmd,
      initialPromptCommand: sendCmd,
      launch: { workspacePath: '/repo', label: 'repo' },
      result: { ok: false, status: 504, data: null, errorCode: 'command_outcome_unknown', clientCmdId: 'launch-cmd-1' },
    });
    expect(unchanged[0]).toEqual(confirmed[0]);
  });

  it('exits sending on non-atomic connect 504 and reconciles connect before sending initial prompt on retry', async () => {
    const runner = makeRunner({ connectInitialPrompt: false });
    let prompts: OptimisticRemotePrompt[] = [];
    let sessions: RemoteSessionInfo[] = [];
    let activeTarget: ActiveRemoteTarget | null = null;
    const posted: Array<{ action: string; hub: string; cmdId: string }> = [];
    let detailConnectCommitted = true;

    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          hub_session_id: string;
          client_cmd_id: string;
          command: { action: string };
        };
        posted.push({ action: body.command.action, hub: body.hub_session_id, cmdId: body.client_cmd_id });
        if (posted.length === 1) {
          return Response.json({ error: 'gateway_timeout' }, { status: 504 });
        }
        return Response.json({
          hub_session_id: body.hub_session_id,
          receipt: {
            client_cmd_id: body.client_cmd_id,
            status: 'accepted',
            result: { turn: { id: 'turn-after-reconcile' } },
          },
        });
      }
      const first = posted[0]!;
      return Response.json({
        binding: detailConnectCommitted
          ? { hub_session_id: first.hub, workspace_path: '/repo', execution_state: 'idle', control_connected: true }
          : null,
        commands: detailConnectCommitted
          ? [{
              command: { client_cmd_id: first.cmdId, hub_session_id: first.hub },
              receipt: { client_cmd_id: first.cmdId, status: 'succeeded' },
            }]
          : [],
        events: [],
        cursor: 1,
      });
    }));

    const renderActions = (activeSession: RemoteSessionInfo | null) => {
      let actions!: ReturnType<typeof useAgentHubActions>;
      function Harness() {
        actions = useAgentHubActions({
          runners: [runner],
          sessionsRef: { current: sessions },
          navigationEpochRef: { current: 1 },
          connectionEpochRef: { current: 1 },
          activeSession,
          activeRunner: runner,
          canonicalItems: [],
          optimisticPrompts: prompts,
          setOptimisticPrompts: (u) => { prompts = typeof u === 'function' ? u(prompts) : u; },
          setSessions: (u) => { sessions = typeof u === 'function' ? u(sessions) : u; },
          setActiveTarget: (u) => { activeTarget = typeof u === 'function' ? u(activeTarget) : u; },
          setControlPhase: vi.fn(),
          setGlobalApprovals: vi.fn(),
          setGlobalQuestions: vi.fn(),
          refreshSnapshot: vi.fn(async () => {}),
          refreshActiveHistory: vi.fn(async () => {}),
          idempotencyRef: { current: createIdempotencyGuard() },
          timersRef: { current: createTimerBag() },
          onToastRef: { current: vi.fn() },
        });
        return null;
      }
      renderToStaticMarkup(createElement(Harness));
      return actions;
    };

    const hubId = await renderActions(null).launchWorkspaceSession(runner, '/repo', 'repo', {
      initialPrompt: 'fix bug',
      agentType: 'codex',
    });
    expect(hubId).toBeTruthy();
    expect(posted).toHaveLength(1);
    expect(posted[0]?.action).toBe('connect');
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatchObject({
      status: 'failed',
      clientCmdId: posted[0]!.cmdId,
      errorCode: 'command_outcome_unknown',
      launch: { workspacePath: '/repo', label: 'repo', agentType: 'codex' },
    });
    expect(prompts[0]?.retryCommand?.command).toMatchObject({ action: 'connect', mode: 'create' });

    // Retry when connect was already committed on server: reconciles connect (no duplicate connect POST), then sends send_prompt once
    const session = makeSession({ hubSessionId: hubId!, runnerId: runner.id });
    sessions = [session];
    const retried = await renderActions(session).retryOptimisticPrompt(prompts[0]!.id);
    expect(retried).toBe(true);
    expect(posted.map((p) => p.action)).toEqual(['connect', 'send_prompt']);
    expect(posted[1]?.hub).toBe(hubId);
    expect(prompts[0]).toMatchObject({ status: 'sent', turnId: 'turn-after-reconcile' });

    // Also verify retry when connect was NOT committed: resends connect with same cmdId/hubId then sends send_prompt
    detailConnectCommitted = false;
    posted.length = 0;
    prompts = [];
    const hubId2 = await renderActions(null).launchWorkspaceSession(runner, '/repo', 'repo', { initialPrompt: 'second try' });
    const session2 = makeSession({ hubSessionId: hubId2!, runnerId: runner.id });
    sessions = [session2];
    const retried2 = await renderActions(session2).retryOptimisticPrompt(prompts[0]!.id);
    expect(retried2).toBe(true);
    expect(posted.map((p) => p.action)).toEqual(['connect', 'connect', 'send_prompt']);
    expect(posted[1]?.cmdId).toBe(posted[0]?.cmdId);
    expect(posted[1]?.hub).toBe(hubId2);
    expect(posted[2]?.hub).toBe(hubId2);
  });

  it('holds session lock during non-atomic connect retry, releases before chained send_prompt, and allows consecutive sends', async () => {
    const runner = makeRunner({ connectInitialPrompt: false });
    const session = makeSession({ hubSessionId: 'hub-chain-lock', runnerId: runner.id });
    const sessionsRef = { current: [session] };
    const navigationEpochRef = { current: 1 };
    const connectionEpochRef = { current: 1 };
    const idempotencyRef = { current: createIdempotencyGuard() };
    const timersRef = { current: createTimerBag() };
    const onToast = vi.fn();
    let prompts: OptimisticRemotePrompt[] = [{
      id: 'opt_connect_chain',
      runnerId: runner.id,
      hubSessionId: session.hubSessionId,
      text: 'first prompt',
      rawText: 'first prompt',
      clientCmdId: 'launch-cmd-chain',
      createdAt: 1000,
      status: 'failed',
      errorCode: 'command_outcome_unknown',
      errorMessage: '未收到工作站回执',
      acquireControl: true,
      launch: { workspacePath: '/repo', label: 'repo', agentType: 'codex' },
      retryCommand: { hostGeneration: 'gen-1', command: { action: 'connect', mode: 'create', workspace_path: '/repo' } },
    }];
    let resolveDetail!: (res: Response) => void;
    const postedTexts: string[] = [];

    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET') {
        return new Promise<Response>((resolve) => { resolveDetail = resolve; });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { client_cmd_id: string; command: { action: string; text?: string } };
      postedTexts.push(`${body.command.action}:${body.command.text ?? ''}`);
      return Promise.resolve(Response.json({
        receipt: { client_cmd_id: body.client_cmd_id, status: 'accepted', result: { turn: { id: `turn-${postedTexts.length}` } } },
      }));
    }));

    let actions!: ReturnType<typeof useAgentHubActions>;
    function Harness() {
      actions = useAgentHubActions({
        runners: [runner],
        sessionsRef,
        navigationEpochRef,
        connectionEpochRef,
        activeSession: session,
        activeRunner: runner,
        canonicalItems: [],
        optimisticPrompts: prompts,
        setOptimisticPrompts: (u) => { prompts = typeof u === 'function' ? u(prompts) : u; },
        setSessions: (u) => { sessionsRef.current = typeof u === 'function' ? u(sessionsRef.current) : u; },
        setActiveTarget: vi.fn(),
        setControlPhase: vi.fn(),
        setGlobalApprovals: vi.fn(),
        setGlobalQuestions: vi.fn(),
        refreshSnapshot: vi.fn(async () => {}),
        refreshActiveHistory: vi.fn(async () => {}),
        idempotencyRef,
        timersRef,
        onToastRef: { current: onToast },
      });
      return null;
    }
    renderToStaticMarkup(createElement(Harness));

    const retryPromise = actions.retryOptimisticPrompt('opt_connect_chain');
    expect(await actions.sendOptimisticPrompt('blocked during retry')).toBe(false);
    expect(onToast).toHaveBeenCalledWith('当前会话正在发送指令，请稍候重试');
    expect(postedTexts).toEqual([]);

    resolveDetail(Response.json({
      binding: { hub_session_id: session.hubSessionId, workspace_path: '/repo', execution_state: 'idle', control_connected: true },
      commands: [{
        command: { client_cmd_id: 'launch-cmd-chain', hub_session_id: session.hubSessionId },
        receipt: { client_cmd_id: 'launch-cmd-chain', status: 'succeeded' },
      }],
      events: [],
      cursor: 1,
    }));

    expect(await retryPromise).toBe(true);
    expect(postedTexts).toEqual(['send_prompt:first prompt']);

    // Consecutive send immediately after retry completes must succeed without lock leak
    expect(await actions.sendOptimisticPrompt('consecutive follow-up')).toBe(true);
    expect(postedTexts).toEqual(['send_prompt:first prompt', 'send_prompt:consecutive follow-up']);
  });

  it('does not dispatch stale chained send_prompt or unlock a newer epoch after switching Runner during non-atomic connect retry', async () => {
    const runnerA = makeRunner({ id: 'runner-a', hostGeneration: 'gen-a', connectInitialPrompt: false });
    const runnerB = makeRunner({ id: 'runner-b', hostGeneration: 'gen-b', connectInitialPrompt: true });
    const sessionA = makeSession({ hubSessionId: 'hub-switch', runnerId: runnerA.id, hostGeneration: 'gen-a' });
    const sessionB = makeSession({ hubSessionId: 'hub-switch', runnerId: runnerB.id, hostGeneration: 'gen-b' });
    const sessionsRef = { current: [sessionA, sessionB] };
    const navigationEpochRef = { current: 1 };
    const connectionEpochRef = { current: 1 };
    const idempotencyRef = { current: createIdempotencyGuard() };
    const timersRef = { current: createTimerBag() };
    const onToast = vi.fn();
    let prompts: OptimisticRemotePrompt[] = [{
      id: 'opt_connect_switch',
      runnerId: runnerA.id,
      hubSessionId: sessionA.hubSessionId,
      text: 'stale runner A prompt',
      rawText: 'stale runner A prompt',
      clientCmdId: 'launch-cmd-a',
      createdAt: 1000,
      status: 'failed',
      errorCode: 'command_outcome_unknown',
      errorMessage: '未收到工作站回执',
      acquireControl: true,
      launch: { workspacePath: '/repo', label: 'repo', agentType: 'codex' },
      retryCommand: { hostGeneration: 'gen-a', command: { action: 'connect', mode: 'create', workspace_path: '/repo' } },
    }];
    let resolveDetailA!: (res: Response) => void;
    let resolveSendB!: () => void;
    const postedUrls: string[] = [];

    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET') {
        return new Promise<Response>((resolve) => { resolveDetailA = resolve; });
      }
      postedUrls.push(String(url));
      const body = JSON.parse(String(init?.body ?? '{}')) as { client_cmd_id: string };
      if (postedUrls.length === 1) {
        return new Promise<Response>((resolve) => {
          resolveSendB = () => resolve(Response.json({
            receipt: { client_cmd_id: body.client_cmd_id, status: 'accepted', result: { turn: { id: 'turn-b-1' } } },
          }));
        });
      }
      return Promise.resolve(Response.json({
        receipt: { client_cmd_id: body.client_cmd_id, status: 'accepted', result: { turn: { id: 'turn-b-2' } } },
      }));
    }));

    const renderWith = (activeSession: RemoteSessionInfo, activeRunner: RemoteRunnerInfo) => {
      let actions!: ReturnType<typeof useAgentHubActions>;
      function Harness() {
        actions = useAgentHubActions({
          runners: [runnerA, runnerB],
          sessionsRef,
          navigationEpochRef,
          connectionEpochRef,
          activeSession,
          activeRunner,
          canonicalItems: [],
          optimisticPrompts: prompts,
          setOptimisticPrompts: (u) => { prompts = typeof u === 'function' ? u(prompts) : u; },
          setSessions: (u) => { sessionsRef.current = typeof u === 'function' ? u(sessionsRef.current) : u; },
          setActiveTarget: vi.fn(),
          setControlPhase: vi.fn(),
          setGlobalApprovals: vi.fn(),
          setGlobalQuestions: vi.fn(),
          refreshSnapshot: vi.fn(async () => {}),
          refreshActiveHistory: vi.fn(async () => {}),
          idempotencyRef,
          timersRef,
          onToastRef: { current: onToast },
        });
        return null;
      }
      renderToStaticMarkup(createElement(Harness));
      return actions;
    };

    const actionsA = renderWith(sessionA, runnerA);
    const staleRetry = actionsA.retryOptimisticPrompt('opt_connect_switch');

    // Switch Runner: reset action state and advance connectionEpoch
    actionsA.resetActionState();
    connectionEpochRef.current += 1;
    navigationEpochRef.current += 1;

    const actionsB = renderWith(sessionB, runnerB);
    const sendB = actionsB.sendOptimisticPrompt('runner B prompt', true, sessionB);

    // Stale Runner A detail resolves as committed — must neither dispatch on Runner A nor clear Runner B's lock
    resolveDetailA(Response.json({
      binding: { hub_session_id: sessionA.hubSessionId, workspace_path: '/repo', execution_state: 'idle', control_connected: true },
      commands: [{
        command: { client_cmd_id: 'launch-cmd-a', hub_session_id: sessionA.hubSessionId },
        receipt: { client_cmd_id: 'launch-cmd-a', status: 'succeeded' },
      }],
      events: [],
      cursor: 1,
    }));
    await staleRetry;

    expect(postedUrls).toHaveLength(1);
    expect(postedUrls[0]).toContain('runner-b');
    expect(await actionsB.sendOptimisticPrompt('blocked on runner B', true, sessionB)).toBe(false);
    expect(onToast).toHaveBeenCalledWith('当前会话正在发送指令，请稍候重试');

    resolveSendB();
    expect(await sendB).toBe(true);
    expect(await actionsB.sendOptimisticPrompt('runner B next', true, sessionB)).toBe(true);
    expect(postedUrls).toHaveLength(2);
    expect(postedUrls.every((u) => u.includes('runner-b'))).toBe(true);
  });
});

describe('Candidate connect pendingMap preservation, cmdBusy, and draft flush', () => {
  it('preserves pendingMap on 503 runner_offline, daemon_starting, network_offline, and not_delivered until confirmed or terminal receipt', async () => {
    expect(shouldPreservePendingCandidateConnect({
      hasUnreconciledPending: true,
      activeCmdId: 'cmd-1',
      result: { ok: false, status: 503, errorCode: 'runner_offline', outcome: 'not_delivered', data: null },
    })).toBe(true);
    expect(shouldPreservePendingCandidateConnect({
      hasUnreconciledPending: true,
      activeCmdId: 'cmd-1',
      result: { ok: false, status: 503, errorCode: 'daemon_starting', outcome: 'not_delivered', data: null },
    })).toBe(true);
    expect(shouldPreservePendingCandidateConnect({
      hasUnreconciledPending: true,
      activeCmdId: 'cmd-1',
      result: { ok: false, status: 0, errorCode: 'network_offline', outcome: 'not_delivered', data: null },
    })).toBe(true);
    // Terminal receipt for activeCmdId allows deleting pendingMap
    expect(shouldPreservePendingCandidateConnect({
      hasUnreconciledPending: true,
      activeCmdId: 'cmd-1',
      result: { ok: false, status: 200, errorCode: 'connect_failed', outcome: 'failed', data: { receipt: { status: 'failed', client_cmd_id: 'cmd-1' } } },
    })).toBe(false);
    // Terminal receipt for a DIFFERENT command does not clear activeCmdId
    expect(shouldPreservePendingCandidateConnect({
      hasUnreconciledPending: true,
      activeCmdId: 'cmd-1',
      result: { ok: false, status: 200, errorCode: 'connect_failed', outcome: 'failed', data: { receipt: { status: 'failed', client_cmd_id: 'cmd-other' } } },
    })).toBe(true);
    // First attempt (no unreconciled pending) is not preserved
    expect(shouldPreservePendingCandidateConnect({
      hasUnreconciledPending: false,
      activeCmdId: 'cmd-1',
      result: { ok: false, status: 503, errorCode: 'runner_offline', outcome: 'not_delivered', data: null },
    })).toBe(false);

    const runner = makeRunner({ connectInitialPrompt: true });
    const cand = makeCandidate();
    const pendingMap = new Map<string, PendingCandidateConnect>();
    const candCmdKey = `${runner.id}::${cand.providerSessionId}`;
    const initialSession = makeSession({ hubSessionId: 'hub-cand-1', controlConnected: false });
    const seenCmdIds: string[] = [];
    let step = 0;
    const dispatchMock = vi.fn(async (_r: string, _h: string, _g: string, _c: Record<string, unknown>, cid?: string) => {
      step += 1;
      seenCmdIds.push(cid ?? '');
      if (step === 1) return { ok: false, status: 504, data: null, errorCode: 'command_outcome_unknown', errorMessage: 'timeout', outcome: 'indeterminate' as const, clientCmdId: cid ?? '' };
      if (step === 2) return { ok: false, status: 503, data: null, errorCode: 'runner_offline', errorMessage: 'offline', outcome: 'not_delivered' as const, clientCmdId: cid ?? '' };
      if (step === 3) return { ok: false, status: 503, data: null, errorCode: 'daemon_starting', errorMessage: 'starting', outcome: 'not_delivered' as const, clientCmdId: cid ?? '' };
      return {
        ok: true,
        status: 200,
        data: { hub_session_id: 'hub-cand-1', receipt: { status: 'accepted', result: { binding: { hub_session_id: 'hub-cand-1', execution_state: 'idle', control_connected: true } } } },
        outcome: 'executed' as const,
        clientCmdId: cid ?? '',
      };
    });
    const fetchDetailMock = vi.fn(async () => ({ ok: true as const, status: 200, data: { binding: null, commands: [], events: [], cursor: 0 } }));
    let seq = 0;
    const makeCmdId = () => `cand-cmd-${++seq}`;

    const r1 = await executeCandidateConnect({
      runner, cand, targetHubId: 'hub-cand-1', initialSession, candCmdKey,
      pending: undefined, pendingMap, isStaleConnection: () => false,
      makeCmdId, dispatchCommand: dispatchMock as never, fetchDetail: fetchDetailMock as never,
    });
    expect(r1?.status).toBe('unknown');
    expect(pendingMap.get(candCmdKey)).toEqual({ hubSessionId: 'hub-cand-1', clientCmdId: 'cand-cmd-1' });

    const r2 = await executeCandidateConnect({
      runner, cand, targetHubId: 'hub-cand-1', initialSession, candCmdKey,
      pending: pendingMap.get(candCmdKey), pendingMap, isStaleConnection: () => false,
      makeCmdId, dispatchCommand: dispatchMock as never, fetchDetail: fetchDetailMock as never,
    });
    expect(r2?.status).toBe('unknown');
    expect(pendingMap.get(candCmdKey)).toEqual({ hubSessionId: 'hub-cand-1', clientCmdId: 'cand-cmd-1' });

    const r3 = await executeCandidateConnect({
      runner, cand, targetHubId: 'hub-cand-1', initialSession, candCmdKey,
      pending: pendingMap.get(candCmdKey), pendingMap, isStaleConnection: () => false,
      makeCmdId, dispatchCommand: dispatchMock as never, fetchDetail: fetchDetailMock as never,
    });
    expect(r3?.status).toBe('unknown');
    expect(pendingMap.get(candCmdKey)).toEqual({ hubSessionId: 'hub-cand-1', clientCmdId: 'cand-cmd-1' });

    const r4 = await executeCandidateConnect({
      runner, cand, targetHubId: 'hub-cand-1', initialSession, candCmdKey,
      pending: pendingMap.get(candCmdKey), pendingMap, isStaleConnection: () => false,
      makeCmdId, dispatchCommand: dispatchMock as never, fetchDetail: fetchDetailMock as never,
    });
    expect(r4?.status).toBe('connected');
    expect(pendingMap.has(candCmdKey)).toBe(false);
    expect(new Set(seenCmdIds)).toEqual(new Set(['cand-cmd-1']));
  });

  it('flushes 180ms debounced draft via flushPreReleaseSync before migrating hub identity state', () => {
    const localStorage = createMemoryStorage();
    const sessionStorage = createMemoryStorage();
    vi.stubGlobal('window', { localStorage, sessionStorage });

    const fromKey = 'ah:runner-inv::hub-optimistic';
    const toKey = 'ah:runner-inv::hub-authoritative';
    const unregister = registerPreReleaseFlushHandler(() => {
      writeSessionDraft(fromKey, 'unsaved debounced draft');
    });
    try {
      expect(readSessionDraft(fromKey)).toBe('');
      const migrated = migrateRemoteHubIdentityState({
        runnerId: 'runner-inv',
        fromHubSessionId: 'hub-optimistic',
        toHubSessionId: 'hub-authoritative',
      });
      expect(migrated).toBe(true);
      expect(readSessionDraft(toKey)).toBe('unsaved debounced draft');
      expect(readSessionDraft(fromKey)).toBe('');
    } finally {
      unregister();
    }
  });
});

describe('Turn-start ownership fencing in canInterruptAfterStart and sendSessionCommand', () => {
  it('rejects deterministic start failures and superseded 202/indeterminate starts while preserving legitimate fast stops', () => {
    const turn2Session = makeSession({ executionState: 'running', currentTurnId: 'turn-2', bindingStateAtMs: 5000 });

    // Deterministic start failures are rejected even with an active turn (no ownership needed)
    expect(canInterruptAfterStart(turn2Session, 'gen-1', 1000, { ok: false, status: 400, errorCode: 'invalid_request', outcome: 'failed', data: null })).toBe(false);
    expect(canInterruptAfterStart(turn2Session, 'gen-1', 1000, { ok: false, status: 409, errorCode: 'busy', outcome: 'failed', data: null })).toBe(false);
    expect(canInterruptAfterStart(turn2Session, 'gen-1', 1000, { ok: false, status: 503, errorCode: 'runner_offline', outcome: 'not_delivered', data: null })).toBe(false);
    expect(canInterruptAfterStart(turn2Session, 'gen-1', 1000, { ok: false, status: 200, errorCode: 'command_rejected', outcome: 'failed', data: { receipt: { status: 'failed' } } })).toBe(false);

    // Non-2xx response with terminal receipt inside errorPayload.receipt (#1247) -> rejected
    expect(canInterruptAfterStart(turn2Session, 'gen-1', 1000, {
      ok: false,
      status: 500,
      errorCode: 'command_rejected',
      data: null,
      errorPayload: { receipt: { status: 'rejected' } },
    })).toBe(false);

    // Non-2xx candidate connect retry with terminal receipt inside errorPayload.receipt (#1247) -> clears pendingMap
    expect(shouldPreservePendingCandidateConnect({
      hasUnreconciledPending: true,
      activeCmdId: 'cand-cmd-1',
      result: {
        ok: false,
        status: 409,
        errorCode: 'command_rejected',
        data: null,
        errorPayload: { receipt: { status: 'rejected', client_cmd_id: 'cand-cmd-1' } },
      },
    })).toBe(false);

    // 202 without turnId or indeterminate 504 superseded by a newer start command -> rejected
    const http202 = { ok: true, status: 202, data: null };
    const timeout504 = { ok: false, status: 504, errorCode: 'command_outcome_unknown', outcome: 'indeterminate', data: null };
    expect(canInterruptAfterStart(turn2Session, 'gen-1', 1000, http202, {
      startCmdId: 'cmd-t1',
      latestStartCmdId: 'cmd-t2',
      sessionPrompts: [
        { clientCmdId: 'cmd-t1', status: 'sent' },
        { clientCmdId: 'cmd-t2', status: 'sent', turnId: 'turn-2' },
      ],
    })).toBe(false);
    expect(canInterruptAfterStart(turn2Session, 'gen-1', 1000, timeout504, {
      startCmdId: 'cmd-t1',
      latestStartCmdId: 'cmd-t2',
      sessionPrompts: [
        { clientCmdId: 'cmd-t1', status: 'failed' },
        { clientCmdId: 'cmd-t2', status: 'sent', turnId: 'turn-2' },
      ],
    })).toBe(false);

    // 202 without turnId where own prompt already bound to turn-1 while turn-2 is active -> rejected
    expect(canInterruptAfterStart(turn2Session, 'gen-1', 1000, http202, {
      startCmdId: 'cmd-t1',
      latestStartCmdId: 'cmd-t1',
      sessionPrompts: [{ clientCmdId: 'cmd-t1', status: 'sent', turnId: 'turn-1' }],
    })).toBe(false);

    // Legitimate same-turn fast stop: 202 without turnId and same start ownership -> allowed even with future server bindingStateAtMs (no cross-clock compare)
    expect(canInterruptAfterStart(
      makeSession({ executionState: 'running', currentTurnId: 'turn-1', bindingStateAtMs: 99_999 }),
      'gen-1',
      1000,
      http202,
      {
        startCmdId: 'cmd-t1',
        latestStartCmdId: 'cmd-t1',
        sessionPrompts: [{ clientCmdId: 'cmd-t1', status: 'sent' }],
      },
    )).toBe(true);
    expect(canInterruptAfterStart(
      makeSession({ executionState: 'running', currentTurnId: 'turn-1', bindingStateAtMs: 99_999 }),
      'gen-1',
      1000,
      timeout504,
      {
        startCmdId: 'cmd-t1',
        latestStartCmdId: 'cmd-t1',
        sessionPrompts: [{ clientCmdId: 'cmd-t1', status: 'sending' }],
      },
    )).toBe(true);
  });
});
