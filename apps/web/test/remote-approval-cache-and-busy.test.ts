/**
 * Osmat — Remote approval Frame 1 cached session switch projection & per-attempt busy-state regressions.
 * Author: Tanner
 */
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

type Cleanup = (() => void) | void;
interface EffectSlot {
  deps?: unknown[];
  cleanup?: Cleanup;
}

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

const reactHarness = vi.hoisted(() => {
  let states: unknown[] = [];
  let refs: Array<{ current: unknown }> = [];
  let memos: Array<{ deps?: unknown[]; value: unknown }> = [];
  let effects: EffectSlot[] = [];
  let pendingEffects: Array<{ idx: number; fn: () => Cleanup; deps?: unknown[] }> = [];
  let stateIdx = 0;
  let refIdx = 0;
  let memoIdx = 0;
  let effectIdx = 0;
  let renderFn: (() => unknown) | null = null;
  let renderScheduled = false;
  let latestResult: unknown = null;

  const flushEffects = () => {
    const batch = pendingEffects;
    pendingEffects = [];
    for (const item of batch) {
      const slot = effects[item.idx];
      if (slot?.cleanup) slot.cleanup();
      effects[item.idx] = { deps: item.deps, cleanup: item.fn() };
    }
  };

  const renderOnce = (autoFlush = true) => {
    renderScheduled = false;
    if (!renderFn) return latestResult;
    stateIdx = 0;
    refIdx = 0;
    memoIdx = 0;
    effectIdx = 0;
    latestResult = renderFn();
    if (autoFlush) flushEffects();
    return latestResult;
  };

  const scheduleRender = () => {
    if (renderScheduled || !renderFn) return;
    renderScheduled = true;
    queueMicrotask(() => {
      if (renderScheduled) renderOnce(true);
    });
  };

  return {
    reset() {
      for (const slot of effects) {
        if (slot?.cleanup) slot.cleanup();
      }
      states = [];
      refs = [];
      memos = [];
      effects = [];
      pendingEffects = [];
      renderFn = null;
      renderScheduled = false;
      latestResult = null;
    },
    mount<T>(fn: () => T): {
      get: () => T;
      rerender: (autoFlush?: boolean) => T;
      flushPendingEffects: () => void;
      unmount: () => void;
    } {
      this.reset();
      renderFn = fn;
      renderOnce(true);
      return {
        get: () => latestResult as T,
        rerender: (autoFlush = true) => renderOnce(autoFlush) as T,
        flushPendingEffects: () => flushEffects(),
        unmount: () => this.reset(),
      };
    },
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const idx = stateIdx++;
      if (!(idx in states)) {
        states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const prev = states[idx] as T;
        const resolved = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
        if (Object.is(prev, resolved)) return;
        states[idx] = resolved;
        scheduleRender();
      };
      return [states[idx] as T, setState];
    },
    useRef<T>(initial: T): { current: T } {
      const idx = refIdx++;
      if (!(idx in refs)) refs[idx] = { current: initial };
      return refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: unknown[]): T {
      const idx = memoIdx++;
      const slot = memos[idx];
      if (!slot || depsChanged(slot.deps, deps)) {
        const value = factory();
        memos[idx] = { deps, value };
        return value;
      }
      return slot.value as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]): T {
      return this.useMemo(() => fn, deps);
    },
    useEffect(fn: () => Cleanup, deps?: unknown[]) {
      const idx = effectIdx++;
      const slot = effects[idx];
      if (!slot || depsChanged(slot.deps, deps)) {
        pendingEffects.push({ idx, fn, deps });
      }
    },
    useSyncExternalStore<T>(subscribe: (onStoreChange: () => void) => () => void, getSnapshot: () => T): T {
      const snap = getSnapshot();
      this.useEffect(() => subscribe(() => scheduleRender()), [subscribe]);
      return snap;
    },
  };
});

const preloaderSpy = vi.hoisted(() => ({
  resync: vi.fn(),
  clear: vi.fn(),
  update: vi.fn(),
  warm: vi.fn(),
  accept: vi.fn(),
  waitInFlight: vi.fn(async () => false),
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState: reactHarness.useState.bind(reactHarness),
    useRef: reactHarness.useRef.bind(reactHarness),
    useMemo: reactHarness.useMemo.bind(reactHarness),
    useCallback: reactHarness.useCallback.bind(reactHarness),
    useEffect: reactHarness.useEffect.bind(reactHarness),
    useLayoutEffect: reactHarness.useEffect.bind(reactHarness),
    useSyncExternalStore: reactHarness.useSyncExternalStore.bind(reactHarness),
    useContext: (ctx: { _currentValue?: unknown }) => ctx._currentValue,
  };
});

vi.mock('../src/state/agentHubPreload', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/state/agentHubPreload')>();
  return {
    ...actual,
    createRemotePreloader: () => preloaderSpy,
  };
});

vi.mock('../src/state/agentHubWake', () => ({
  createAgentHubWakeController: () => ({ attach: () => () => {} }),
}));

vi.mock('../src/lib/agenthubRemoteClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/agenthubRemoteClient')>();
  return {
    ...actual,
    subscribeRemoteStream: () => () => {},
    reviveRemoteStreams: vi.fn(() => true),
    resetRemoteStreamAuthBlocks: vi.fn(),
  };
});

import { AgentHubApprovalCard } from '../src/components/AgentHubApprovalCard';
import type { RemoteCommandRecord, RemoteEventEnvelope, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { approvalAttemptKey, type GlobalRemoteApproval } from '../src/state/agentHubFsm';
import { clearCachedRemoteSessionEvents, setCachedRemoteSessionEvents } from '../src/state/agentHubPreload';
import { useAgentHubStore, type AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import { setupBrowserGlobals } from './helpers/agentHubAuthBrowser';

function findElements(
  node: unknown,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>>[] {
  const results: ReactElement<Record<string, unknown>>[] = [];
  const walk = (cur: unknown) => {
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      for (const item of cur) walk(item);
      return;
    }
    const el = cur as ReactElement<Record<string, unknown>>;
    if ('type' in el && 'props' in el) {
      if (predicate(el)) results.push(el);
      walk(el.props?.children);
    }
  };
  walk(node);
  return results;
}

function makeSession(overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo {
  return {
    runnerId: 'runner-1',
    hubSessionId: 'hub-1',
    title: 'Test Session',
    agent: 'codex',
    workspacePath: '/ws/demo',
    executionState: 'waiting_approval',
    controlConnected: true,
    hostGeneration: 'gen-1',
    online: true,
    currentTurnId: 'turn-1',
    ...overrides,
  };
}

function makeApproval(overrides: Partial<GlobalRemoteApproval> = {}): GlobalRemoteApproval {
  return {
    runnerId: 'runner-1',
    hubSessionId: 'hub-1',
    hostGeneration: 'gen-1',
    turnId: 'turn-1',
    approvalId: 'appr-1',
    toolName: 'Bash',
    commandPreview: 'npm test',
    ...overrides,
  };
}

function makeAgentHub(overrides: Partial<AgentHubGlobalStore> = {}): AgentHubGlobalStore {
  return {
    browserOnline: true,
    cmdBusy: false,
    resolvingIds: new Set<string>(),
    refreshSnapshot: vi.fn(async () => {}),
    refreshActiveHistory: vi.fn(async () => {}),
    sendSessionCommand: vi.fn(async () => true),
    resolveApproval: vi.fn(async () => 'confirmed' as const),
    ...overrides,
  } as unknown as AgentHubGlobalStore;
}

describe('Remote approval Frame 1 cached switch projection and per-attempt busy state', () => {
  afterEach(() => {
    reactHarness.reset();
    clearCachedRemoteSessionEvents();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('applies cached resolve_approval commands on Frame 1 of a cached session switch without flashing accepted approvals or dropping pending decisions', async () => {
    vi.useFakeTimers();
    setupBrowserGlobals();

    const snapshotPayload = {
      ok: true,
      cursor: 20,
      runners: [{
        id: 'runner-1',
        device_name: 'pc',
        online: true,
        host_generation: 'gen-1',
        workspaces: ['/ws/demo'],
        workspace_labels: {},
        remote_fs_supported: false,
        candidates: [],
        hello: {
          host_generation: 'gen-1',
          discovery: { candidates: [] },
          pending_approvals: [
            {
              approval_id: 'appr-accepted',
              hub_session_id: 'hub-b',
              host_generation: 'gen-1',
              turn_id: 'turn-b',
              tool_name: 'Bash',
              command_preview: 'echo ok',
            },
            {
              approval_id: 'appr-pending',
              hub_session_id: 'hub-b',
              host_generation: 'gen-1',
              turn_id: 'turn-b',
              tool_name: 'Bash',
              command_preview: 'npm run build',
            },
          ],
        },
      }],
      sessions: [
        {
          runner_id: 'runner-1',
          hub_session_id: 'hub-a',
          title: 'Session A',
          agent: 'codex',
          workspace_path: '/ws/demo',
          execution_state: 'idle',
          control_connected: true,
          host_generation: 'gen-1',
          online: true,
          current_turn_id: 'turn-a',
        },
        {
          runner_id: 'runner-1',
          hub_session_id: 'hub-b',
          title: 'Session B',
          agent: 'codex',
          workspace_path: '/ws/demo',
          execution_state: 'waiting_approval',
          control_connected: true,
          host_generation: 'gen-1',
          online: true,
          current_turn_id: 'turn-b',
        },
      ],
    };

    const cachedEventsB: RemoteEventEnvelope[] = [
      {
        cursor: 1,
        runner_id: 'runner-1',
        hub_session_id: 'hub-b',
        kind: 'user_prompt',
        payload: { event: { kind: 'user_prompt', text: 'Run checks', turn_id: 'turn-b' } },
      },
    ];
    const cachedCommandsB: RemoteCommandRecord[] = [
      {
        command: {
          client_cmd_id: 'cmd-accepted',
          hub_session_id: 'hub-b',
          host_generation: 'gen-1',
          turn_id: 'turn-b',
          command: { action: 'resolve_approval', approval_id: 'appr-accepted', approved: true },
        },
        receipt: {
          status: 'accepted',
          client_cmd_id: 'cmd-accepted',
          result: { approval_id: 'appr-accepted', host_generation: 'gen-1', turn_id: 'turn-b' },
        },
      },
      {
        command: {
          client_cmd_id: 'cmd-pending',
          hub_session_id: 'hub-b',
          host_generation: 'gen-1',
          turn_id: 'turn-b',
          command: { action: 'resolve_approval', approval_id: 'appr-pending', approved: true },
        },
        receipt: {
          status: 'indeterminate',
          client_cmd_id: 'cmd-pending',
        },
      },
    ];

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/hello')) {
        return Response.json(snapshotPayload.runners[0], { status: 200 });
      }
      if (url.includes('/v3/remote/sessions')) {
        if (url.includes('/events')) {
          return Response.json({ ok: true, cursor: 20, events: [], commands: [] }, { status: 200 });
        }
        return Response.json(snapshotPayload, { status: 200 });
      }
      return Response.json({ ok: true }, { status: 200 });
    }));

    const mounted = reactHarness.mount(() => useAgentHubStore({
      agentHubBaseUrl: 'https://hub.example.test',
      hasAgentHubAuth: true,
      onToast: () => {},
    }));

    // Wait for initial snapshot and 450ms approval settle delay while viewing Session A.
    await vi.advanceTimersByTimeAsync(0);
    expect(mounted.get().error).toBe('');
    expect(mounted.get().runners[0]?.pendingApprovals?.map(a => a.approvalId)).toEqual(['appr-accepted', 'appr-pending']);
    mounted.get().selectRemoteSession('runner-1', 'hub-a');
    await vi.advanceTimersByTimeAsync(500);
    expect(mounted.get().allPendingApprovals.map(a => a.approvalId).sort()).toEqual(['appr-accepted', 'appr-pending']);

    // Pre-populate Session B cache with its history events and resolve_approval commands.
    setCachedRemoteSessionEvents('runner-1', 'hub-b', cachedEventsB, 20, { commands: cachedCommandsB });

    // Switch to cached Session B and inspect Frame 1 (the very first render after activeTarget updates,
    // before the post-render useEffect updates historyOwner).
    mounted.get().selectRemoteSession('runner-1', 'hub-b');
    const frame1 = mounted.rerender(false);

    expect(frame1.activeTarget).toEqual({ runnerId: 'runner-1', hubSessionId: 'hub-b' });
    expect(frame1.activePendingApprovals.map(a => a.approvalId)).toEqual(['appr-pending']);
    expect(frame1.allPendingApprovals.find(a => a.approvalId === 'appr-accepted')).toBeUndefined();
    expect(frame1.activePendingApprovals[0]?.decision).toEqual({
      approved: true,
      status: 'pending',
      clientCmdId: 'cmd-pending',
    });

    // After flushing effects (Frame 2), state stays identical with no flash or flicker.
    mounted.flushPendingEffects();
    const frame2 = mounted.rerender(true);
    expect(frame2.activePendingApprovals.map(a => a.approvalId)).toEqual(['appr-pending']);
    expect(frame2.activePendingApprovals[0]?.decision).toEqual({
      approved: true,
      status: 'pending',
      clientCmdId: 'cmd-pending',
    });

    mounted.unmount();
  });

  it('keeps sibling approval buttons interactive while unrelated cmdBusy is true, while preserving per-attempt resolvingIds and externalBusy locks', async () => {
    const session = makeSession();
    const approval1 = makeApproval({ approvalId: 'appr-1', commandPreview: 'npm run lint' });
    const approval2 = makeApproval({ approvalId: 'appr-2', commandPreview: 'npm test' });
    const attemptKey1 = approvalAttemptKey(session.runnerId, approval1);
    const resolveApproval = vi.fn(async () => 'confirmed' as const);

    const agentHub = makeAgentHub({
      cmdBusy: true,
      resolvingIds: new Set([attemptKey1]),
      resolveApproval,
    });

    // Card 1 is locked because its own attemptKey is in resolvingIds.
    const card1Mount = reactHarness.mount(() => AgentHubApprovalCard({
      approval: approval1,
      session,
      agentHub,
      isEn: true,
    }));
    const card1Buttons = findElements(card1Mount.get(), (el) => el.type === 'button');
    expect(card1Buttons).toHaveLength(2);
    expect(card1Buttons.every((btn) => btn.props.disabled === true)).toBe(true);
    card1Mount.unmount();

    // Sibling card 2 remains interactive despite cmdBusy === true.
    const card2Mount = reactHarness.mount(() => AgentHubApprovalCard({
      approval: approval2,
      session,
      agentHub,
      isEn: true,
    }));
    const card2Buttons = findElements(card2Mount.get(), (el) => el.type === 'button');
    expect(card2Buttons).toHaveLength(2);
    expect(card2Buttons.every((btn) => btn.props.disabled === false)).toBe(true);

    const allowBtn = findElements(
      card2Mount.get(),
      (el) => el.type === 'button' && String(el.props.className).includes('btn-primary'),
    )[0]!;
    (allowBtn.props.onClick as () => void)();
    expect(resolveApproval).toHaveBeenCalledTimes(1);
    expect(resolveApproval).toHaveBeenCalledWith(approval2, true, session.runnerId);
    card2Mount.unmount();

    // Session-level externalBusy (interventionsBlocked) still disables sibling approval 2.
    const blockedMount = reactHarness.mount(() => AgentHubApprovalCard({
      approval: approval2,
      session,
      agentHub,
      isEn: true,
      busy: true,
    }));
    const blockedButtons = findElements(blockedMount.get(), (el) => el.type === 'button');
    expect(blockedButtons).toHaveLength(2);
    expect(blockedButtons.every((btn) => btn.props.disabled === true)).toBe(true);
    blockedMount.unmount();
  });
});
