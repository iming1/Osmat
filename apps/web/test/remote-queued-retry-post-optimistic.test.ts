import type { ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentHubComposerProps, AgentHubComposerSubmitPayload } from '../src/components/AgentHubComposer';
import type { AgentHubComposerDockProps, ComposerDraftHandoff } from '../src/components/AgentHubComposerDock';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import type { OptimisticRemotePrompt } from '../src/state/agentHubFsm';
import { createTimerBag } from '../src/state/ephemeralStores';
import type { RemoteQueueEntry } from '../src/state/useRemotePromptQueue';
import { createIdempotencyGuard } from '../src/utils/experienceContinuity';

function makeSession(hubSessionId = 'hub-retry-1', overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo {
  return {
    hubSessionId,
    runnerId: 'pc-retry-1',
    title: hubSessionId,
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

function makeAttachment(name = 'trace.log') {
  return { name, media_type: 'text/plain', encoding: 'utf8' as const, data: 'sample' };
}

function createStorageStub() {
  const map = new Map<string, string>();
  const storage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v); },
    removeItem: (k: string) => { map.delete(k); },
  };
  return { map, storage };
}

function findElement(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findElement(child, predicate);
      if (hit) return hit;
    }
    return null;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) return el;
  return findElement(el.props?.children as ReactNode, predicate);
}

const pendingWindowTimers = new Set<ReturnType<typeof setTimeout>>();

function clearPendingWindowTimers() {
  for (const id of pendingWindowTimers) clearTimeout(id);
  pendingWindowTimers.clear();
}

async function setupIntegratedHarness(opts: {
  session?: RemoteSessionInfo;
  sessions?: RemoteSessionInfo[];
  initialDraft?: string;
  desktopOccupied?: boolean;
  isReleasing?: boolean;
} = {}) {
  vi.resetModules();
  const { map: storedDrafts, storage } = createStorageStub();
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('window', {
    localStorage: storage,
    location: new URL('http://127.0.0.1:4390/'),
    setTimeout: (fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      const id = globalThis.setTimeout(() => {
        pendingWindowTimers.delete(id);
        fn(...args);
      }, ms);
      pendingWindowTimers.add(id);
      return id;
    },
    clearTimeout: (id: ReturnType<typeof setTimeout>) => {
      pendingWindowTimers.delete(id);
      globalThis.clearTimeout(id);
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    requestAnimationFrame: (cb: () => void) => { cb(); return 0; },
  });
  vi.stubGlobal('document', {
    hidden: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  });

  type HookSlot = { states: unknown[]; refs: Array<{ current: unknown }>; stateIdx: number; refIdx: number; effects: Array<() => void> };
  let activeSlot: HookSlot = { states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [] };
  const makeSlot = (): HookSlot => ({ states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [] });
  const runInSlot = <T,>(slot: HookSlot, fn: () => T): T => {
    const prev = activeSlot;
    activeSlot = slot;
    slot.stateIdx = 0;
    slot.refIdx = 0;
    slot.effects.length = 0;
    try {
      const out = fn();
      for (const eff of slot.effects) eff();
      return out;
    } finally {
      activeSlot = prev;
    }
  };

  vi.doMock('react', async () => {
    const actual = await vi.importActual<typeof import('react')>('react');
    return {
      ...actual,
      useState: (initial: unknown) => {
        const i = activeSlot.stateIdx++;
        if (!(i in activeSlot.states)) {
          activeSlot.states[i] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
        }
        const slot = activeSlot;
        const setState = (next: unknown) => {
          slot.states[i] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(slot.states[i]) : next;
        };
        return [slot.states[i], setState];
      },
      useRef: (initial: unknown) => {
        const i = activeSlot.refIdx++;
        if (!(i in activeSlot.refs)) activeSlot.refs[i] = { current: initial };
        return activeSlot.refs[i];
      },
      useEffect: (fn: () => void) => { activeSlot.effects.push(fn); },
      useLayoutEffect: (fn: () => void) => { activeSlot.effects.push(fn); },
      useCallback: <T,>(fn: T) => fn,
      useMemo: <T,>(fn: () => T) => fn(),
      useSyncExternalStore: <T,>(_subscribe: unknown, getSnapshot: () => T) => getSnapshot(),
      useId: () => 'test-id',
    };
  });

  const actionsMod = await import('../src/state/useAgentHubActions');
  const dockMod = await import('../src/components/AgentHubComposerDock');
  const composerMod = await import('../src/components/AgentHubComposer');
  const DockFn = (dockMod.AgentHubComposerDock as unknown as { type: (p: AgentHubComposerDockProps) => ReactElement }).type;

  const session = opts.session ?? makeSession();
  const sessions = opts.sessions ?? [session];
  const toasts: string[] = [];
  const pushToast = vi.fn((msg: string) => { toasts.push(msg); });
  let prompts: OptimisticRemotePrompt[] = [];
  const connectionEpochRef = { current: 1 };
  const navigationEpochRef = { current: 1 };
  const actionsSlot = makeSlot();
  const dockSlot = makeSlot();

  const renderActions = (activeSession: RemoteSessionInfo) =>
    runInSlot(actionsSlot, () =>
      actionsMod.useAgentHubActions({
        runners: [],
        sessionsRef: { current: sessions },
        navigationEpochRef,
        connectionEpochRef,
        activeSession,
        activeRunner: null,
        canonicalItems: [],
        optimisticPrompts: prompts,
        setOptimisticPrompts: (updater) => {
          prompts = typeof updater === 'function' ? updater(prompts) : updater;
        },
        setSessions: vi.fn(),
        setActiveTarget: vi.fn(),
        setControlPhase: vi.fn(),
        setGlobalApprovals: vi.fn(),
        setGlobalQuestions: vi.fn(),
        refreshSnapshot: vi.fn(async () => {}),
        refreshActiveHistory: vi.fn(async () => {}),
        idempotencyRef: { current: createIdempotencyGuard() },
        timersRef: { current: createTimerBag() },
        onToastRef: { current: pushToast },
      }),
    );

  let currentActions = renderActions(session);
  let stageOccupied = opts.desktopOccupied ?? false;
  let stageReleasing = opts.isReleasing ?? false;

  // Mirrors AgentHubMainStage.tsx dispatchPayload contract
  const dispatchPayload = vi.fn(async (payload: AgentHubComposerSubmitPayload, steer = false): Promise<boolean | 'failed_optimistic'> => {
    if (stageOccupied || stageReleasing) return false;
    let optimisticFailed = false;
    const accepted = await currentActions.sendOptimisticPrompt(payload.prompt, {
      acquireControl: !steer,
      expectedTurnId: steer ? session.currentTurnId ?? undefined : undefined,
      model: payload.model,
      permissionMode: payload.permissionMode,
      effort: payload.effort,
      attachments: payload.attachments,
      onOptimisticFailed: () => { optimisticFailed = true; },
    });
    return accepted ? true : optimisticFailed ? 'failed_optimistic' : false;
  });

  let stagedAttachments: Array<ReturnType<typeof makeAttachment>> = [];
  const setAttachments = vi.fn((updater: unknown) => {
    stagedAttachments = typeof updater === 'function'
      ? (updater as (prev: Array<ReturnType<typeof makeAttachment>>) => Array<ReturnType<typeof makeAttachment>>)(stagedAttachments)
      : (updater as Array<ReturnType<typeof makeAttachment>>);
  });

  const draftHandoffRef: { current: ComposerDraftHandoff | null } = { current: null };
  const queue = {
    items: [] as RemoteQueueEntry[],
    busy: false,
    attachments: stagedAttachments,
    setAttachments,
    migrateAttachments: vi.fn(),
    enqueue: vi.fn(async () => true),
    remove: vi.fn(async () => true),
    steer: vi.fn(async () => true),
  };

  const baseProps: AgentHubComposerDockProps = {
    queue,
    startingTurn: false,
    controlPhase: 'controlling',
    sendSessionCommand: vi.fn(async () => true),
    pushToast,
    session,
    sessionScopeKey: `ah:${session.runnerId}::${session.hubSessionId}`,
    draftHandoffRef,
    runnerLabel: session.runnerId,
    modelOptions: [],
    codexGoal: false,
    canSendGoalNow: false,
    isMobile: false,
    isEn: true,
    isRemoteRunning: false,
    cmdBusy: false,
    controlPending: false,
    browserOnline: true,
    canDeliverNow: true,
    canEnqueuePrompt: true,
    canSteer: false,
    syncDrafts: false,
    onDispatchPayload: dispatchPayload,
  };

  if (opts.initialDraft !== undefined) {
    dockSlot.states[0] = opts.initialDraft;
  }

  const renderDock = (overrides: Partial<AgentHubComposerDockProps> = {}) => {
    const merged: AgentHubComposerDockProps = { ...baseProps, ...overrides };
    const tree = runInSlot(dockSlot, () => DockFn(merged));
    const composerEl = findElement(tree, (el) => el.type === composerMod.AgentHubComposer);
    if (!composerEl) throw new Error('AgentHubComposer not found');
    return { composerProps: composerEl.props as unknown as AgentHubComposerProps };
  };

  return {
    baseProps,
    queue,
    toasts,
    pushToast,
    dispatchPayload,
    draftHandoffRef,
    connectionEpochRef,
    navigationEpochRef,
    storedDrafts,
    getPrompts: () => prompts,
    getDraft: () => dockSlot.states[0] as string,
    setDraft: (v: string) => { dockSlot.states[0] = v; },
    getAttachments: () => stagedAttachments,
    setAttachmentsMock: setAttachments,
    setStageFlags: (flags: { desktopOccupied?: boolean; isReleasing?: boolean }) => {
      if (flags.desktopOccupied !== undefined) stageOccupied = flags.desktopOccupied;
      if (flags.isReleasing !== undefined) stageReleasing = flags.isReleasing;
    },
    remountActions: (nextSession: RemoteSessionInfo) => {
      currentActions = renderActions(nextSession);
      return currentActions;
    },
    getActions: () => currentActions,
    renderDock,
  };
}

describe('Post-optimistic dispatch failure handling in queued prompt retry', () => {
  afterEach(() => {
    clearPendingWindowTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('skips draft duplication and second toast when direct retry fails after creating a failed optimistic card', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(JSON.stringify({ error: 'runner_offline', message: 'Workstation offline' }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      }),
    ));

    const attachment = makeAttachment('build.log');
    const h = await setupIntegratedHarness({ initialDraft: 'Existing draft' });
    h.queue.items = [
      { id: 'q-1', state: 'failed', error: 'runner_offline', command: { text: 'Retry queued prompt', attachments: [attachment] } },
    ];

    const { composerProps } = h.renderDock();
    await composerProps.onRetryQueued?.();

    expect(h.queue.remove).toHaveBeenCalledWith('q-1');
    expect(h.dispatchPayload).toHaveBeenCalledTimes(1);
    await expect(h.dispatchPayload.mock.results[0]!.value).resolves.toBe('failed_optimistic');

    // Failed optimistic card exists on timeline
    const failedPrompts = h.getPrompts();
    expect(failedPrompts).toHaveLength(1);
    expect(failedPrompts[0]).toMatchObject({ status: 'failed', rawText: 'Retry queued prompt' });

    // Existing composer draft & staged attachments are NOT polluted
    expect(h.getDraft()).toBe('Existing draft');
    expect(h.getAttachments()).toEqual([]);

    // Exactly one toast from sendOptimisticPrompt, NO second rollback toast
    expect(h.toasts).toHaveLength(1);
    expect(h.toasts[0]).not.toContain('Restored message to the composer draft');
  });

  it('keeps prompt only on the failed optimistic card with clientCmdId intact on command_outcome_unknown', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(JSON.stringify({ error: 'command_outcome_unknown', message: 'Execution outcome unknown' }), {
        status: 504,
        headers: { 'content-type': 'application/json' },
      }),
    ));

    const h = await setupIntegratedHarness({ initialDraft: '' });
    h.queue.items = [
      { id: 'q-unk', state: 'failed', error: 'runner_offline', command: { text: 'Deploy migration' } },
    ];

    const { composerProps } = h.renderDock();
    await composerProps.onRetryQueued?.();

    const failedPrompts = h.getPrompts();
    expect(failedPrompts).toHaveLength(1);
    expect(failedPrompts[0]).toMatchObject({
      status: 'failed',
      rawText: 'Deploy migration',
      errorCode: 'command_outcome_unknown',
    });
    expect(failedPrompts[0]!.clientCmdId).toBeTruthy();

    // Draft remains empty so user cannot accidentally double-send a non-idempotent prompt
    expect(h.getDraft()).toBe('');
    expect(h.toasts).toHaveLength(1);
  });

  it('does not pollute origin session persisted draft when switching sessions mid-flight and failing post-optimistically', async () => {
    let resolveFetch!: (res: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { resolveFetch = resolve; })));

    const sessionA = makeSession('hub-A');
    const sessionB = makeSession('hub-B');
    const attachment = makeAttachment('session-a.log');
    const h = await setupIntegratedHarness({ session: sessionA, sessions: [sessionA, sessionB], initialDraft: '' });
    h.queue.items = [
      { id: 'q-switch', state: 'failed', error: 'runner_offline', command: { text: 'Prompt from A', attachments: [attachment] } },
    ];

    const { composerProps } = h.renderDock();
    const retryPromise = composerProps.onRetryQueued?.();
    await vi.waitFor(() => expect(resolveFetch).toBeDefined());

    // Switch to Session B while dispatch is in flight
    h.navigationEpochRef.current += 1;
    h.setDraft('Draft in B');
    h.renderDock({ session: sessionB, sessionScopeKey: `ah:${sessionB.runnerId}::${sessionB.hubSessionId}` });

    resolveFetch(new Response(JSON.stringify({ error: 'runner_offline', message: 'Offline' }), {
      status: 503,
      headers: { 'content-type': 'application/json' },
    }));
    await retryPromise;

    expect(h.getPrompts()).toHaveLength(1);
    expect(h.getPrompts()[0]).toMatchObject({ status: 'failed', hubSessionId: 'hub-A', rawText: 'Prompt from A' });
    expect(h.getDraft()).toBe('Draft in B');
    expect(h.setAttachmentsMock).not.toHaveBeenCalled();

    const rawDraftMap = h.storedDrafts.get('osmat.v25.session-drafts') ?? '{}';
    const parsed = JSON.parse(rawDraftMap) as Record<string, string>;
    expect(parsed[`ah:${sessionA.runnerId}::${sessionA.hubSessionId}`]).toBeUndefined();
  });

  it('still rolls back to draft and emits rollback toast on pre-optimistic rejections (desktopOccupied, isReleasing, getSendPromptBlockReason, connEpoch mismatch)', async () => {
    const attachment = makeAttachment('keep.log');

    // 1. desktopOccupied / isReleasing in dispatchPayload
    const h1 = await setupIntegratedHarness({ initialDraft: 'Draft 1', desktopOccupied: true });
    h1.queue.items = [
      { id: 'q-occ', state: 'failed', error: 'runner_offline', command: { text: 'Blocked by desktop', attachments: [attachment] } },
    ];
    await h1.renderDock().composerProps.onRetryQueued?.();
    expect(h1.getPrompts()).toHaveLength(0);
    expect(h1.getDraft()).toBe('Draft 1\nBlocked by desktop');
    expect(h1.getAttachments()).toEqual([attachment]);
    expect(h1.toasts).toContain('Retry failed. Restored message to the composer draft.');

    // 2. isReleasing in dispatchPayload
    const h2 = await setupIntegratedHarness({ initialDraft: '', isReleasing: true });
    h2.queue.items = [
      { id: 'q-rel', state: 'failed', error: 'runner_offline', command: { text: 'Blocked by releasing' } },
    ];
    await h2.renderDock().composerProps.onRetryQueued?.();
    expect(h2.getPrompts()).toHaveLength(0);
    expect(h2.getDraft()).toBe('Blocked by releasing');
    expect(h2.toasts).toContain('Retry failed. Restored message to the composer draft.');

    // 3. getSendPromptBlockReason (missing hostGeneration)
    const blockedSession = makeSession('hub-blocked', { hostGeneration: '' });
    const h3 = await setupIntegratedHarness({ session: blockedSession, initialDraft: '' });
    h3.queue.items = [
      { id: 'q-gen', state: 'failed', error: 'runner_offline', command: { text: 'Blocked by hostGen', attachments: [attachment] } },
    ];
    await h3.renderDock().composerProps.onRetryQueued?.();
    expect(h3.getPrompts()).toHaveLength(0);
    expect(h3.getDraft()).toBe('Blocked by hostGen');
    expect(h3.getAttachments()).toEqual([attachment]);
    expect(h3.toasts).toContain('Retry failed. Restored message to the composer draft.');

    // 4. connEpoch mismatch mid-flight (sendOptimisticPrompt returns false without calling onOptimisticFailed)
    let resolveEpochFetch!: (res: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { resolveEpochFetch = resolve; })));
    const h4 = await setupIntegratedHarness({ initialDraft: '' });
    h4.queue.items = [
      { id: 'q-epoch', state: 'failed', error: 'runner_offline', command: { text: 'Epoch changed', attachments: [attachment] } },
    ];
    const retry4 = h4.renderDock().composerProps.onRetryQueued?.();
    await vi.waitFor(() => expect(resolveEpochFetch).toBeDefined());
    h4.connectionEpochRef.current += 1;
    resolveEpochFetch(new Response(JSON.stringify({ error: 'runner_offline' }), {
      status: 503,
      headers: { 'content-type': 'application/json' },
    }));
    await retry4;
    expect(h4.getDraft()).toBe('Epoch changed');
    expect(h4.getAttachments()).toEqual([attachment]);
    expect(h4.toasts).toContain('Retry failed. Restored message to the composer draft.');
  });

  it('does not clear composer draft in handleComposerSubmit when onDispatchPayload returns failed_optimistic', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(JSON.stringify({ error: 'runner_offline', message: 'Offline' }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      }),
    ));

    const h = await setupIntegratedHarness({ initialDraft: 'Initial submit text' });
    const { composerProps } = h.renderDock();
    await composerProps.onSubmitPrompt({ prompt: 'Initial submit text' });

    await expect(h.dispatchPayload.mock.results[0]!.value).resolves.toBe('failed_optimistic');
    expect(h.getDraft()).toBe('Initial submit text');
    expect(h.getPrompts()).toHaveLength(1);
    expect(h.getPrompts()[0]).toMatchObject({ status: 'failed', rawText: 'Initial submit text' });
  });

  it('routes non-direct retry through queue.enqueue and rolls back to draft when enqueue fails without creating an optimistic card', async () => {
    const attachment = makeAttachment('queued.log');

    // 1. queue.enqueue returns true -> accepted without rollback or toast
    const hOk = await setupIntegratedHarness({ initialDraft: 'Keep draft' });
    hOk.queue.enqueue.mockResolvedValueOnce(true);
    hOk.queue.items = [
      { id: 'q-enq-ok', state: 'failed', error: 'runner_offline', command: { text: 'Re-enqueue ok', attachments: [attachment] } },
    ];
    await hOk.renderDock({ canDeliverNow: false, canRetryQueueHeadNow: false, canEnqueuePrompt: true }).composerProps.onRetryQueued?.();
    expect(hOk.queue.remove).toHaveBeenCalledWith('q-enq-ok');
    expect(hOk.queue.enqueue).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'Re-enqueue ok', attachments: [attachment] }));
    expect(hOk.dispatchPayload).not.toHaveBeenCalled();
    expect(hOk.getPrompts()).toHaveLength(0);
    expect(hOk.getDraft()).toBe('Keep draft');
    expect(hOk.getAttachments()).toEqual([]);
    expect(hOk.toasts).toEqual([]);

    // 2. queue.enqueue returns false -> rolls back to draft and emits rollback toast
    const hFail = await setupIntegratedHarness({ initialDraft: 'Draft before' });
    hFail.queue.enqueue.mockResolvedValueOnce(false);
    hFail.queue.items = [
      { id: 'q-enq-fail', state: 'failed', error: 'runner_offline', command: { text: 'Re-enqueue fail', attachments: [attachment] } },
    ];
    await hFail.renderDock({ canDeliverNow: false, canRetryQueueHeadNow: false, canEnqueuePrompt: true }).composerProps.onRetryQueued?.();
    expect(hFail.queue.remove).toHaveBeenCalledWith('q-enq-fail');
    expect(hFail.queue.enqueue).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'Re-enqueue fail', attachments: [attachment] }));
    expect(hFail.dispatchPayload).not.toHaveBeenCalled();
    expect(hFail.getPrompts()).toHaveLength(0);
    expect(hFail.getDraft()).toBe('Draft before\nRe-enqueue fail');
    expect(hFail.getAttachments()).toEqual([attachment]);
    expect(hFail.toasts).toContain('Retry failed. Restored message to the composer draft.');
  });

  it('preserves sendOptimisticPrompt Promise<boolean> return type and never calls onOptimisticFailed on empty input', async () => {
    const h = await setupIntegratedHarness();
    const onOptimisticFailed = vi.fn();
    const res = await h.getActions().sendOptimisticPrompt('   ', { onOptimisticFailed });
    expect(res).toBe(false);
    expect(onOptimisticFailed).not.toHaveBeenCalled();
  });
});
