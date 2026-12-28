import { afterEach, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  effects: [] as Array<{ deps?: unknown[]; cleanup?: () => void }>,
  refs: [] as Array<{ current: unknown }>,
  refIdx: 0,
  effIdx: 0,
}));

vi.mock('react', () => ({
  createContext: (def: unknown) => ({ _def: def }),
  useContext: (ctx: { _def?: unknown }) => ctx._def,
  useId: () => 'test-id',
  useSyncExternalStore: (_sub: unknown, getSnap: () => unknown) => getSnap(),
  useCallback: (fn: unknown) => fn,
  useState: (init: unknown) => [typeof init === 'function' ? (init as () => unknown)() : init, vi.fn()],
  useRef: (init: unknown) => {
    if (!harness.refs[harness.refIdx]) harness.refs[harness.refIdx] = { current: init };
    return harness.refs[harness.refIdx++];
  },
  useMemo: (fn: () => unknown) => fn(),
  useLayoutEffect: (fn: () => void) => fn(),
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
}));

vi.mock('../src/state/useDesktopActivityReporter', () => ({
  useDesktopActivityReporter: () => undefined,
}));

vi.mock('../src/utils/interactionPhysics', () => ({
  triggerTactileFeedback: () => undefined,
}));

import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import { resetAndroidPushSyncCacheForTest } from '../src/state/androidPushSync';
import { resetActiveConnectionInfo } from '../src/state/productBootstrapConn';
import { useAppNotifications } from '../src/state/useAppNotifications';
import type { LastRunOutcome } from '../src/types/product';

export function resetHookState(): void {
  for (const eff of harness.effects) eff.cleanup?.();
  harness.effects.length = 0;
  harness.refs.length = 0;
  harness.refIdx = 0;
  harness.effIdx = 0;
}

export function makeBaseParams(overrides: {
  connectionMode?: 'server-hub' | 'android-standalone' | 'browser-local' | 'platform-gateway';
  settings?: { fcmEnabled?: boolean };
  notifications?: Partial<typeof DEFAULT_UI_PREFS.notifications>;
  pendingApprovals?: Array<Record<string, unknown>>;
  streamingRun?: { runId: string; sessionId: string } | null;
  lastRunAborted?: boolean;
  lastRunOutcome?: LastRunOutcome;
  sessions?: Array<{ sessionId: string; title: string }>;
  agentHubSessions?: Array<Record<string, unknown>>;
  agentHubActiveSession?: Record<string, unknown> | null;
  agentHubRunners?: Array<Record<string, unknown>>;
  allPendingApprovals?: Array<Record<string, unknown>>;
  allPendingQuestions?: Array<Record<string, unknown>>;
}) {
  return {
    store: {
      connectionMode: overrides.connectionMode ?? 'server-hub',
      settings: overrides.settings ?? { fcmEnabled: true },
      pendingApprovals: overrides.pendingApprovals ?? [],
      streamingRun: overrides.streamingRun ?? null,
      lastRunAborted: overrides.lastRunAborted ?? false,
      ...(overrides.lastRunOutcome !== undefined ? { lastRunOutcome: overrides.lastRunOutcome } : {}),
      sessions: overrides.sessions ?? [{ sessionId: 'sess_1', title: 'Server Hub Chat' }],
    } as never,
    agentHub: {
      configured: true,
      fromCache: false,
      sessions: overrides.agentHubSessions ?? [],
      activeSession: overrides.agentHubActiveSession ?? null,
      activeItems: [],
      activePlanSteps: [],
      activeRetry: null,
      runners: overrides.agentHubRunners ?? [],
      allPendingApprovals: overrides.allPendingApprovals ?? [],
      allPendingQuestions: overrides.allPendingQuestions ?? [],
    } as never,
    locale: 'zh' as const,
    notifications: {
      ...DEFAULT_UI_PREFS.notifications,
      enabled: true,
      notifyReplies: true,
      notifyApprovals: true,
      ntfyEnabled: false,
      ...overrides.notifications,
    },
    showToolActivity: true,
    onOpenRemoteSession: vi.fn(),
    onOpenLocalSession: vi.fn(),
  };
}

export function renderNotificationsHook(params: Parameters<typeof useAppNotifications>[0]): void {
  harness.refIdx = 0;
  harness.effIdx = 0;
  useAppNotifications(params);
}

afterEach(() => {
  resetHookState();
  resetAndroidPushSyncCacheForTest();
  resetActiveConnectionInfo();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
