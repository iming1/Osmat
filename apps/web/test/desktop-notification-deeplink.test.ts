/**
 * Regression tests for desktop Tauri notification deep-link hydration guard & StrictMode drain
 * (`desktop-notification-deeplink.test.ts`).
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  states: [] as unknown[],
  stateIdx: 0,
  refs: [] as Array<{ current: unknown }>,
  refIdx: 0,
  effects: [] as Array<{ deps?: unknown[]; cleanup?: () => void }>,
  effIdx: 0,
  contextOverrides: new Map<unknown, unknown>(),
  rerender: () => {},
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    createContext: (def: unknown) => ({ _def: def }),
    useContext: (ctx: { _def?: unknown }) =>
      harness.contextOverrides.has(ctx) ? harness.contextOverrides.get(ctx) : ctx._def,
    useSyncExternalStore: (_sub: unknown, getSnap: () => unknown) => getSnap(),
    useState: (init: unknown) => {
      const idx = harness.stateIdx++;
      if (!(idx in harness.states)) {
        harness.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      }
      const setState = (next: unknown) => {
        const prev = harness.states[idx];
        const val = typeof next === 'function' ? (next as (p: unknown) => unknown)(prev) : next;
        if (!Object.is(prev, val)) {
          harness.states[idx] = val;
          harness.rerender();
        }
      };
      return [harness.states[idx], setState];
    },
    useRef: (init: unknown) => {
      const idx = harness.refIdx++;
      if (!harness.refs[idx]) harness.refs[idx] = { current: init };
      return harness.refs[idx];
    },
    useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
      const idx = harness.effIdx++;
      const prev = harness.effects[idx];
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps![i]));
      if (changed) {
        prev?.cleanup?.();
        const cleanup = fn();
        harness.effects[idx] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
      }
    },
  };
});

import { PlatformGatewayContext } from '../src/lib/platformGateway';
import { applyExplicitRemoteSelection } from '../src/state/agentHubNativeHandoff';
import { approvalAttemptKey, questionAttemptKey, type GlobalRemoteApproval, type GlobalRemoteQuestion } from '../src/state/agentHubInterventions';
import { nativeApprovalKey, setReviewedNativeApprovalKey, useReviewedNativeApprovalKey } from '../src/state/nativeApprovalStore';
import type { ActiveRemoteTarget } from '../src/state/useAgentHubActions';
import {
  useDesktopNotificationDeepLink,
  type UseDesktopNotificationDeepLinkParams,
} from '../src/state/useDesktopNotificationDeepLink';
import type { PendingRuntimeApproval } from '../src/types/product';
import { INTERVENTION_ATTR, INTERVENTION_KEY_ATTR } from '../src/utils/interventionFocus';
import {
  OSMAT_DESKTOP_NOTIFICATION_CLICK_EVENT,
  clearPendingDesktopNotificationTargetCache,
  takePendingDesktopNotificationTarget,
  type DesktopNotificationTarget,
} from '../src/utils/tauriNotificationBridge';

function unmountHarness() {
  for (const eff of harness.effects) eff?.cleanup?.();
  harness.effects.length = 0;
  harness.states.length = 0;
  harness.refs.length = 0;
  harness.contextOverrides.clear();
  harness.stateIdx = 0;
  harness.refIdx = 0;
  harness.effIdx = 0;
}

function resetHarness() {
  unmountHarness();
  harness.rerender = () => {};
}

async function flushMicrotasks(ticks = 12) {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

function createFakeTauriWindow(
  invoke: ReturnType<typeof vi.fn>,
): {
  emitClick: (detail: DesktopNotificationTarget | null | undefined) => void;
  listenerCount: () => number;
} {
  const listeners = new Map<string, Set<(ev: Event) => void>>();
  vi.stubGlobal('window', {
    __TAURI_INTERNALS__: { invoke },
    addEventListener: (type: string, fn: (ev: Event) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: (ev: Event) => void) => {
      listeners.get(type)?.delete(fn);
    },
  });
  return {
    emitClick: (detail) => {
      const ev = { detail } as unknown as Event;
      for (const fn of listeners.get(OSMAT_DESKTOP_NOTIFICATION_CLICK_EVENT) ?? []) {
        fn(ev);
      }
    },
    listenerCount: () => listeners.get(OSMAT_DESKTOP_NOTIFICATION_CLICK_EVENT)?.size ?? 0,
  };
}

function mountHook(initialParams: UseDesktopNotificationDeepLinkParams) {
  let params = { ...initialParams };
  const render = () => {
    harness.stateIdx = 0;
    harness.refIdx = 0;
    harness.effIdx = 0;
    useDesktopNotificationDeepLink(params);
  };
  harness.rerender = render;
  render();
  return {
    rerender: (patch?: Partial<UseDesktopNotificationDeepLinkParams>) => {
      if (patch) params = { ...params, ...patch };
      render();
    },
    getParams: () => params,
  };
}

describe('desktop notification deep-link hydration guard', () => {
  afterEach(() => {
    resetHarness();
    clearPendingDesktopNotificationTargetCache();
    setReviewedNativeApprovalKey(null);
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('survives React StrictMode mount-unmount-remount without draining the one-shot Rust slot to null', async () => {
    let rustSlot: DesktopNotificationTarget | null = {
      runnerId: 'win-1',
      hubSessionId: 'hub-42',
      sessionId: 'ah:win-1::hub-42',
    };
    let resolveIpc!: (value: DesktopNotificationTarget | null) => void;
    const invoke = vi.fn((cmd: string) => {
      if (cmd !== 'osmat_take_pending_notification_target') return Promise.resolve(null);
      const taken = rustSlot;
      rustSlot = null;
      return new Promise<DesktopNotificationTarget | null>((resolve) => {
        resolveIpc = () => resolve(taken);
      });
    });
    createFakeTauriWindow(invoke);

    const onOpenRemoteSession = vi.fn();
    const onOpenLocalSession = vi.fn();
    const baseParams: UseDesktopNotificationDeepLinkParams = {
      enabled: true,
      bootstrapped: false,
      activeLocalSessionId: '',
      activeRemoteTarget: null,
      agentHubConfigured: false,
      agentHubFromCache: false,
      agentHubLastSyncedAt: null,
      onOpenRemoteSession,
      onOpenLocalSession,
    };

    // StrictMode Mount 1
    mountHook(baseParams);
    expect(invoke).toHaveBeenCalledTimes(1);

    // StrictMode simulated unmount before IPC resolves
    unmountHarness();

    // StrictMode Mount 2 shares the same in-flight startup drain instead of re-reading null
    const mounted = mountHook(baseParams);
    expect(invoke).toHaveBeenCalledTimes(1);

    resolveIpc(null);
    await flushMicrotasks();
    expect(onOpenRemoteSession).not.toHaveBeenCalled();

    // Bootstrap & AgentHub live hydration complete -> target dispatches once
    mounted.rerender({
      bootstrapped: true,
      agentHubConfigured: true,
      agentHubFromCache: false,
      agentHubLastSyncedAt: 1_700_000_000_000,
      agentHubSessions: [{ runnerId: 'win-1', hubSessionId: 'hub-42' }],
    });
    expect(onOpenRemoteSession).toHaveBeenCalledTimes(1);
    expect(onOpenRemoteSession).toHaveBeenCalledWith('win-1', 'hub-42');
    expect(onOpenLocalSession).not.toHaveBeenCalled();
  });

  it('preserves resolved startup target across StrictMode unmount and clears cache when a warm click arrives', async () => {
    let rustSlot: DesktopNotificationTarget | null = {
      runnerId: 'win-old',
      hubSessionId: 'hub-old',
    };
    const invoke = vi.fn(async (cmd: string) => {
      if (cmd !== 'osmat_take_pending_notification_target') return null;
      const taken = rustSlot;
      rustSlot = null;
      return taken;
    });
    const fakeWin = createFakeTauriWindow(invoke);

    // First drain populates the startup cache; second call shares cached target without hitting Rust again
    const first = await takePendingDesktopNotificationTarget();
    const second = await takePendingDesktopNotificationTarget();
    expect(first).toEqual({ runnerId: 'win-old', hubSessionId: 'hub-old' });
    expect(second).toEqual({ runnerId: 'win-old', hubSessionId: 'hub-old' });
    expect(invoke).toHaveBeenCalledTimes(1);

    const onOpenRemoteSession = vi.fn();
    const mounted = mountHook({
      enabled: true,
      bootstrapped: true,
      activeLocalSessionId: 'local-1',
      activeRemoteTarget: null,
      agentHubConfigured: true,
      agentHubFromCache: true,
      agentHubLastSyncedAt: 1000,
      onOpenRemoteSession,
      onOpenLocalSession: vi.fn(),
    });

    // Warm click arrives before startup microtask settles -> clears startup cache and wins
    fakeWin.emitClick({ runnerId: 'win-new', hubSessionId: 'hub-new' });
    await flushMicrotasks();

    mounted.rerender({
      agentHubFromCache: false,
      agentHubLastSyncedAt: 2000,
      agentHubSessions: [{ runnerId: 'win-new', hubSessionId: 'hub-new' }],
    });
    expect(onOpenRemoteSession).toHaveBeenCalledTimes(1);
    expect(onOpenRemoteSession).toHaveBeenCalledWith('win-new', 'hub-new');
  });

  it('holds cold-start remote toast across resetConnection() and fromCache until live handoff succeeds', async () => {
    let rustSlot: DesktopNotificationTarget | null = {
      runnerId: 'local-runner',
      hubSessionId: 'hub-native-1',
    };
    const invoke = vi.fn(async (cmd: string) => {
      if (cmd !== 'osmat_take_pending_notification_target') return null;
      const taken = rustSlot;
      rustSlot = null;
      return taken;
    });
    createFakeTauriWindow(invoke);

    let activeTarget: ActiveRemoteTarget | null = { runnerId: 'stale-r', hubSessionId: 'stale-s' };
    const activeTargetRef: { current: ActiveRemoteTarget | null } = { current: activeTarget };
    let fromCache = true;
    const onSelectNative = vi.fn();
    const onOpenRemoteSession = vi.fn((runnerId: string, hubSessionId: string) => {
      applyExplicitRemoteSelection(
        { runnerId, hubSessionId },
        {
          nativeIds: new Set(['native-sess-1']),
          runners: [{ id: 'local-runner', localDirect: true }],
          sessions: [
            {
              runnerId: 'local-runner',
              hubSessionId: 'hub-native-1',
              providerSessionId: 'native-sess-1',
              agent: 'osmat',
            },
          ],
          fromCache,
          activeTargetRef,
          onSelectNative,
          setActiveTarget: (updater) => {
            activeTarget = updater(activeTarget);
          },
        },
      );
    });

    const mounted = mountHook({
      enabled: true,
      bootstrapped: false,
      activeLocalSessionId: '',
      activeRemoteTarget: activeTarget,
      agentHubConfigured: true,
      agentHubFromCache: true,
      agentHubLastSyncedAt: 1000,
      onOpenRemoteSession,
      onOpenLocalSession: vi.fn(),
    });
    await flushMicrotasks();
    expect(onOpenRemoteSession).not.toHaveBeenCalled();

    // Simulate useAgentHubStore.resetConnection() clearing activeTarget & configured during startup
    activeTarget = null;
    activeTargetRef.current = null;
    fromCache = false;
    mounted.rerender({
      activeRemoteTarget: null,
      agentHubConfigured: false,
      agentHubFromCache: false,
      agentHubLastSyncedAt: null,
    });
    expect(onOpenRemoteSession).not.toHaveBeenCalled();

    // Bootstrap finishes and restores persisted local session; AgentHub loads cached snapshot (fromCache: true)
    fromCache = true;
    mounted.rerender({
      bootstrapped: true,
      activeLocalSessionId: 'local-restored',
      agentHubConfigured: true,
      agentHubFromCache: true,
      agentHubLastSyncedAt: 1500,
    });
    expect(onOpenRemoteSession).not.toHaveBeenCalled();
    expect(onSelectNative).not.toHaveBeenCalled();

    // Live AgentHub snapshot finishes (fromCache: false) -> dispatches and performs native handoff
    fromCache = false;
    mounted.rerender({
      agentHubConfigured: true,
      agentHubFromCache: false,
      agentHubLastSyncedAt: 2500,
      agentHubSessions: [{ runnerId: 'local-runner', hubSessionId: 'hub-native-1' }],
    });
    expect(onOpenRemoteSession).toHaveBeenCalledTimes(1);
    expect(onOpenRemoteSession).toHaveBeenCalledWith('local-runner', 'hub-native-1');
    expect(onSelectNative).toHaveBeenCalledTimes(1);
    expect(onSelectNative).toHaveBeenCalledWith('native-sess-1');
  });

  it('cancels queued remote target when the user manually switches local or remote sessions first', async () => {
    const invoke = vi.fn(async (cmd: string) =>
      cmd === 'osmat_take_pending_notification_target'
        ? { runnerId: 'win-1', hubSessionId: 'hub-9' }
        : null,
    );
    createFakeTauriWindow(invoke);

    const onOpenRemoteSession = vi.fn();
    const mounted = mountHook({
      enabled: true,
      bootstrapped: false,
      activeLocalSessionId: '',
      activeRemoteTarget: null,
      agentHubConfigured: false,
      agentHubFromCache: false,
      agentHubLastSyncedAt: null,
      onOpenRemoteSession,
      onOpenLocalSession: vi.fn(),
    });
    await flushMicrotasks();

    // Bootstrap restores local-1
    mounted.rerender({ bootstrapped: true, activeLocalSessionId: 'local-1' });
    // User explicitly switches to local-2 before AgentHub hydrates
    mounted.rerender({ activeLocalSessionId: 'local-2' });
    // AgentHub finishes live hydration -> must not hijack navigation
    mounted.rerender({
      agentHubConfigured: true,
      agentHubFromCache: false,
      agentHubLastSyncedAt: 3000,
    });
    expect(onOpenRemoteSession).not.toHaveBeenCalled();

    // Also test explicit remote session selection cancellation
    resetHarness();
    clearPendingDesktopNotificationTargetCache();
    createFakeTauriWindow(invoke);
    const onOpenRemote2 = vi.fn();
    const mounted2 = mountHook({
      enabled: true,
      bootstrapped: true,
      activeLocalSessionId: 'local-1',
      activeRemoteTarget: null,
      agentHubConfigured: true,
      agentHubFromCache: true,
      agentHubLastSyncedAt: 1000,
      onOpenRemoteSession: onOpenRemote2,
      onOpenLocalSession: vi.fn(),
    });
    await flushMicrotasks();

    // User clicks another remote session from cached sidebar
    mounted2.rerender({ activeRemoteTarget: { runnerId: 'win-2', hubSessionId: 'hub-manual' } });
    // Live hydration finishes -> must not override user selection
    mounted2.rerender({ agentHubFromCache: false, agentHubLastSyncedAt: 4000 });
    expect(onOpenRemote2).not.toHaveBeenCalled();
  });

  it('dispatches local targets once bootstrapped even if AgentHub is unconfigured', async () => {
    const invoke = vi.fn(async (cmd: string) =>
      cmd === 'osmat_take_pending_notification_target' ? { sessionId: 'local-77' } : null,
    );
    createFakeTauriWindow(invoke);

    const onOpenLocalSession = vi.fn();
    const onOpenRemoteSession = vi.fn();
    const mounted = mountHook({
      enabled: true,
      bootstrapped: false,
      activeLocalSessionId: '',
      activeRemoteTarget: null,
      agentHubConfigured: false,
      agentHubFromCache: false,
      agentHubLastSyncedAt: null,
      onOpenRemoteSession,
      onOpenLocalSession,
    });
    await flushMicrotasks();
    expect(onOpenLocalSession).not.toHaveBeenCalled();

    mounted.rerender({ bootstrapped: true, activeLocalSessionId: 'local-restored' });
    expect(onOpenLocalSession).toHaveBeenCalledTimes(1);
    expect(onOpenLocalSession).toHaveBeenCalledWith('local-77');
    expect(onOpenRemoteSession).not.toHaveBeenCalled();
  });

  it('expires queued remote target after bounded timeout when AgentHub remains unconfigured', async () => {
    vi.useFakeTimers();
    const invoke = vi.fn(async (cmd: string) =>
      cmd === 'osmat_take_pending_notification_target'
        ? { runnerId: 'win-1', hubSessionId: 'hub-stale' }
        : null,
    );
    createFakeTauriWindow(invoke);

    const onOpenRemoteSession = vi.fn();
    const mounted = mountHook({
      enabled: true,
      bootstrapped: false,
      activeLocalSessionId: '',
      activeRemoteTarget: null,
      agentHubConfigured: false,
      agentHubFromCache: false,
      agentHubLastSyncedAt: null,
      pendingTimeoutMs: 5_000,
      onOpenRemoteSession,
      onOpenLocalSession: vi.fn(),
    });
    await flushMicrotasks();

    mounted.rerender({ bootstrapped: true, activeLocalSessionId: 'local-1' });
    vi.advanceTimersByTime(5_000);

    // Later AgentHub becomes configured & live-hydrated -> stale target must not fire
    mounted.rerender({
      agentHubConfigured: true,
      agentHubFromCache: false,
      agentHubLastSyncedAt: 9_000,
    });
    expect(onOpenRemoteSession).not.toHaveBeenCalled();
  });

  it('dispatches warm toast clicks immediately when already bootstrapped and live-hydrated', async () => {
    const invoke = vi.fn(async () => null);
    const fakeWin = createFakeTauriWindow(invoke);

    const onOpenRemoteSession = vi.fn();
    const onOpenLocalSession = vi.fn();
    mountHook({
      enabled: true,
      bootstrapped: true,
      activeLocalSessionId: 'local-1',
      activeRemoteTarget: null,
      agentHubConfigured: true,
      agentHubFromCache: false,
      agentHubLastSyncedAt: 5_000,
      agentHubSessions: [{ runnerId: 'win-live', hubSessionId: 'hub-live' }],
      onOpenRemoteSession,
      onOpenLocalSession,
    });
    await flushMicrotasks();

    fakeWin.emitClick({ runnerId: 'win-live', hubSessionId: 'hub-live' });
    expect(onOpenRemoteSession).toHaveBeenCalledTimes(1);
    expect(onOpenRemoteSession).toHaveBeenCalledWith('win-live', 'hub-live');

    fakeWin.emitClick({ sessionId: 'local-live' });
    expect(onOpenLocalSession).toHaveBeenCalledTimes(1);
    expect(onOpenLocalSession).toHaveBeenCalledWith('local-live');

    unmountHarness();
    expect(fakeWin.listenerCount()).toBe(0);
  });

  it('is a complete no-op when disabled (non-Tauri host)', async () => {
    const invoke = vi.fn(async () => ({ runnerId: 'win-1', hubSessionId: 'hub-1' }));
    const fakeWin = createFakeTauriWindow(invoke);
    const onOpenRemoteSession = vi.fn();
    const onOpenLocalSession = vi.fn();

    mountHook({
      enabled: false,
      bootstrapped: true,
      activeLocalSessionId: '',
      activeRemoteTarget: null,
      agentHubConfigured: true,
      agentHubFromCache: false,
      agentHubLastSyncedAt: 1_000,
      onOpenRemoteSession,
      onOpenLocalSession,
    });
    await flushMicrotasks();
    fakeWin.emitClick({ runnerId: 'win-1', hubSessionId: 'hub-1' });
    expect(invoke).not.toHaveBeenCalled();
    expect(fakeWin.listenerCount()).toBe(0);
    expect(onOpenRemoteSession).not.toHaveBeenCalled();
    expect(onOpenLocalSession).not.toHaveBeenCalled();
  });

  it('drops stale cross-account remote targets instead of opening phantom sessions, and refreshes once for newly created sessions', async () => {
    const invoke = vi.fn(async () => null);
    const fakeWin = createFakeTauriWindow(invoke);
    const onOpenRemoteSession = vi.fn();

    let resolveRefresh!: () => void;
    const onRefreshAgentHubSnapshot = vi.fn(
      () => new Promise<void>((resolve) => { resolveRefresh = resolve; }),
    );

    const mounted = mountHook({
      enabled: true,
      bootstrapped: true,
      activeLocalSessionId: 'local-1',
      activeRemoteTarget: null,
      agentHubConfigured: true,
      agentHubFromCache: false,
      agentHubLastSyncedAt: 1_000,
      agentHubSessions: [{ runnerId: 'win-1', hubSessionId: 'hub-existing' }],
      onRefreshAgentHubSnapshot,
      onOpenRemoteSession,
      onOpenLocalSession: vi.fn(),
    });
    await flushMicrotasks();

    // 1. Stale toast from deleted runner / other account -> refreshes once, still missing, dropped cleanly
    fakeWin.emitClick({ runnerId: 'win-stale', hubSessionId: 'hub-gone', approvalId: 'ap-stale' });
    expect(onOpenRemoteSession).not.toHaveBeenCalled();
    expect(onRefreshAgentHubSnapshot).toHaveBeenCalledTimes(1);

    resolveRefresh();
    await flushMicrotasks();
    expect(onOpenRemoteSession).not.toHaveBeenCalled();
    expect(onRefreshAgentHubSnapshot).toHaveBeenCalledTimes(1);

    // 2. Newly created session -> refreshes once, appears in hydrated sessions, then opens
    fakeWin.emitClick({ runnerId: 'win-1', hubSessionId: 'hub-brand-new' });
    expect(onRefreshAgentHubSnapshot).toHaveBeenCalledTimes(2);
    expect(onOpenRemoteSession).not.toHaveBeenCalled();

    mounted.rerender({
      agentHubSessions: [
        { runnerId: 'win-1', hubSessionId: 'hub-existing' },
        { runnerId: 'win-1', hubSessionId: 'hub-brand-new' },
      ],
    });
    resolveRefresh();
    await flushMicrotasks();
    expect(onOpenRemoteSession).toHaveBeenCalledTimes(1);
    expect(onOpenRemoteSession).toHaveBeenCalledWith('win-1', 'hub-brand-new');
  });

  it('clears pending desktop deep-link on workspaceOwnerId switch', async () => {
    const invoke = vi.fn(async (cmd: string) =>
      cmd === 'osmat_take_pending_notification_target'
        ? { runnerId: 'win-a', hubSessionId: 'hub-a', approvalId: 'ap-a' }
        : null,
    );
    createFakeTauriWindow(invoke);
    harness.contextOverrides.set(PlatformGatewayContext, {
      account: { workspace: { workspace_owner_id: 'owner-A' } },
    });

    const onOpenRemoteSession = vi.fn();
    const mounted = mountHook({
      enabled: true,
      bootstrapped: true,
      activeLocalSessionId: 'local-1',
      activeRemoteTarget: null,
      agentHubConfigured: true,
      agentHubFromCache: true,
      agentHubLastSyncedAt: 1_000,
      agentHubSessions: [],
      onOpenRemoteSession,
      onOpenLocalSession: vi.fn(),
    });
    await flushMicrotasks();

    // Switch account workspace before live hydration finishes
    harness.contextOverrides.set(PlatformGatewayContext, {
      account: { workspace: { workspace_owner_id: 'owner-B' } },
    });
    mounted.rerender({
      agentHubFromCache: false,
      agentHubLastSyncedAt: 2_000,
      agentHubSessions: [{ runnerId: 'win-a', hubSessionId: 'hub-a' }],
    });
    expect(onOpenRemoteSession).not.toHaveBeenCalled();
  });

  it('focuses exact remote approval/question cards and reviews local native approvals without auto-approving', async () => {
    const invoke = vi.fn(async () => null);
    const fakeWin = createFakeTauriWindow(invoke);
    const queriedSelectors: string[] = [];
    let exactCardMounted = true;
    const focusMock = vi.fn();
    const scrollIntoViewMock = vi.fn();
    const rafQueue: Array<FrameRequestCallback> = [];
    vi.stubGlobal('window', {
      ...(globalThis.window as unknown as Record<string, unknown>),
      requestAnimationFrame: (cb: FrameRequestCallback) => {
        rafQueue.push(cb);
        return rafQueue.length;
      },
    });
    vi.stubGlobal('document', {
      querySelector: (selector: string) => {
        queriedSelectors.push(selector);
        if (!exactCardMounted && selector.includes(INTERVENTION_KEY_ATTR)) return null;
        return { focus: focusMock, scrollIntoView: scrollIntoViewMock };
      },
    });

    const remoteApproval = {
      runnerId: 'win-1',
      hubSessionId: 'hub-1',
      approvalId: 'ap-42',
      hostGeneration: 'gen-1',
      turnId: 'turn-1',
      toolName: 'run_shell',
      description: 'npm test',
    } as GlobalRemoteApproval;
    const remoteQuestion = {
      runnerId: 'win-1',
      hubSessionId: 'hub-1',
      questionId: 'q-99',
      hostGeneration: 'gen-1',
      turnId: 'turn-2',
      header: 'Deploy?',
      prompt: 'Choose env',
      options: [],
      multiSelect: false,
    } as GlobalRemoteQuestion;
    const localApproval: PendingRuntimeApproval = {
      id: 'local-ap-7',
      approvalId: 'local-ap-7',
      runId: 'run-7',
      sessionId: 'local-7',
      toolName: 'write_file',
      title: 'write_file 需要你的确认',
      detail: 'Modify config.json',
      risk: 'medium',
    };

    const onOpenRemoteSession = vi.fn();
    const onOpenLocalSession = vi.fn();
    mountHook({
      enabled: true,
      bootstrapped: true,
      activeLocalSessionId: 'local-1',
      activeRemoteTarget: null,
      agentHubConfigured: true,
      agentHubFromCache: false,
      agentHubLastSyncedAt: 1_000,
      agentHubSessions: [{ runnerId: 'win-1', hubSessionId: 'hub-1' }],
      agentHubPendingApprovals: [remoteApproval],
      agentHubPendingQuestions: [remoteQuestion],
      localPendingApprovals: [localApproval],
      onOpenRemoteSession,
      onOpenLocalSession,
    });
    await flushMicrotasks();

    const drainRaf = () => {
      while (rafQueue.length > 0) rafQueue.shift()!(16);
    };

    // 1. Remote approval click -> opens session and focuses exact approval card
    fakeWin.emitClick({ runnerId: 'win-1', hubSessionId: 'hub-1', approvalId: 'ap-42' });
    drainRaf();
    expect(onOpenRemoteSession).toHaveBeenCalledWith('win-1', 'hub-1');
    expect(queriedSelectors.at(-1)).toContain(`${INTERVENTION_ATTR}="approval"`);
    expect(queriedSelectors.at(-1)).toContain(INTERVENTION_KEY_ATTR);
    expect(queriedSelectors.at(-1)).toContain(approvalAttemptKey('win-1', remoteApproval).replace(/["\\]/g, '\\$&'));

    // 2. Remote question click -> opens session and focuses exact question card
    fakeWin.emitClick({ runnerId: 'win-1', hubSessionId: 'hub-1', questionId: 'q-99' });
    drainRaf();
    expect(queriedSelectors.at(-1)).toContain(`${INTERVENTION_ATTR}="question"`);
    expect(queriedSelectors.at(-1)).toContain(questionAttemptKey('win-1', remoteQuestion).replace(/["\\]/g, '\\$&'));

    // 3. Local native approval click -> opens local session, marks reviewed key, focuses native-approval card
    fakeWin.emitClick({ sessionId: 'local-7', approvalId: 'local-ap-7' });
    drainRaf();
    expect(onOpenLocalSession).toHaveBeenCalledWith('local-7');
    const expectedNativeKey = nativeApprovalKey(localApproval);
    expect(useReviewedNativeApprovalKey()).toBe(expectedNativeKey);
    expect(queriedSelectors.at(-1)).toContain(`${INTERVENTION_ATTR}="native-approval"`);
    expect(focusMock).toHaveBeenCalledTimes(3);
    exactCardMounted = false;
    fakeWin.emitClick({ runnerId: 'win-1', hubSessionId: 'hub-1', approvalId: 'expired' });
    fakeWin.emitClick({ runnerId: 'win-1', hubSessionId: 'hub-1', questionId: 'expired' });
    fakeWin.emitClick({ runnerId: 'win-1', hubSessionId: 'hub-1', approvalId: 'ap-42' });
    fakeWin.emitClick({ runnerId: 'win-1', hubSessionId: 'hub-1', questionId: 'q-99' });
    drainRaf();
    expect(focusMock).toHaveBeenCalledTimes(3);
  });
});
