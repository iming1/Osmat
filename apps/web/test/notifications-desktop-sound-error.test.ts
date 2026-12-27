/**
 * Behavioral unit tests for desktop/web alert sound chimes, quiet-hours windows,
 * local and AgentHub error alerts (`notifyErrors`), Android bridge non-regression,
 * and `SettingsNotificationsPanel` desktop/mobile controls.
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  effects: [] as Array<{ deps?: unknown[]; cleanup?: () => void }>,
  refs: [] as Array<{ current: unknown }>,
  states: [] as unknown[],
  refIdx: 0,
  effIdx: 0,
  stateIdx: 0,
}));

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    createContext: <T,>(defaultValue: T) => ({ _currentValue: defaultValue }),
    useContext: <T,>(ctx: { _currentValue?: T }) => ctx?._currentValue,
    useSyncExternalStore: <T,>(_sub: unknown, getSnap: () => T) => getSnap(),
    useId: () => 'notif-test',
    useState: <T,>(init: T | (() => T)) => {
      const idx = harness.stateIdx++;
      if (!(idx in harness.states)) {
        harness.states[idx] = typeof init === 'function' ? (init as () => T)() : init;
      }
      const setter = (next: T | ((prev: T) => T)) => {
        harness.states[idx] = typeof next === 'function'
          ? (next as (prev: T) => T)(harness.states[idx] as T)
          : next;
      };
      return [harness.states[idx] as T, setter] as const;
    },
    useRef: <T,>(init: T) => {
      if (!harness.refs[harness.refIdx]) harness.refs[harness.refIdx] = { current: init };
      return harness.refs[harness.refIdx++] as { current: T };
    },
    useMemo: <T,>(fn: () => T) => fn(),
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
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

import { SettingsDesktopSoundRows } from '../src/components/SettingsDesktopSoundRows';
import { SettingsNotificationsPanel } from '../src/components/SettingsNotificationsPanel';
import { SettingsSwitchRow } from '../src/components/Primitives';
import {
  isWithinQuietHours,
  playDesktopAlertSound,
  resetDesktopAlertSoundForTest,
} from '../src/state/desktopAlertSound';
import { dispatchOsmatNotification } from '../src/state/notificationsBridge';
import { DEFAULT_UI_PREFS, type OsmatUiPreferences } from '../src/state/uiPreferences';
import { useAppNotifications } from '../src/state/useAppNotifications';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';

function resetHookHarness() {
  for (const eff of harness.effects) eff?.cleanup?.();
  harness.effects = [];
  harness.refs = [];
  harness.states = [];
  harness.refIdx = 0;
  harness.effIdx = 0;
  harness.stateIdx = 0;
}

function renderHookPass<T>(fn: () => T): T {
  harness.refIdx = 0;
  harness.effIdx = 0;
  harness.stateIdx = 0;
  return fn();
}

interface RecordedOscillator {
  type: OscillatorType;
  frequencies: number[];
  started: boolean;
  stopped: boolean;
}

function installFakeAudioContext(opts: {
  initialState?: AudioContextState;
  resumeResult?: 'resolve-running' | 'reject' | 'pending';
} = {}) {
  const { initialState = 'running', resumeResult = 'resolve-running' } = opts;
  const oscillators: RecordedOscillator[] = [];
  const listeners = new Map<string, Set<() => void>>();
  const pendingResolvers: Array<() => void> = [];
  let resumeCalls = 0;
  let ctorCalls = 0;

  class FakeAudioContext {
    state: AudioContextState = initialState;
    currentTime = 1;
    destination = {};
    constructor() {
      ctorCalls += 1;
    }
    resume = vi.fn(() => {
      resumeCalls += 1;
      if (resumeResult === 'reject') {
        return Promise.reject(new Error('NotAllowedError'));
      }
      if (resumeResult === 'pending') {
        return new Promise<void>((resolve) => {
          pendingResolvers.push(() => {
            this.state = 'running';
            resolve();
          });
        });
      }
      this.state = 'running';
      return Promise.resolve();
    });
    createOscillator = vi.fn(() => {
      const rec: RecordedOscillator = { type: 'sine', frequencies: [], started: false, stopped: false };
      oscillators.push(rec);
      return {
        get type() { return rec.type; },
        set type(v: OscillatorType) { rec.type = v; },
        frequency: {
          setValueAtTime: vi.fn((hz: number) => { rec.frequencies.push(hz); }),
        },
        connect: vi.fn(),
        start: vi.fn(() => { rec.started = true; }),
        stop: vi.fn(() => { rec.stopped = true; }),
      };
    });
    createGain = vi.fn(() => ({
      gain: {
        setValueAtTime: vi.fn(),
        linearRampToValueAtTime: vi.fn(),
        exponentialRampToValueAtTime: vi.fn(),
      },
      connect: vi.fn(),
    }));
  }

  return {
    FakeAudioContext,
    oscillators,
    listeners,
    getResumeCalls: () => resumeCalls,
    getCtorCalls: () => ctorCalls,
    addEventListener: (type: string, fn: () => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: () => void) => {
      listeners.get(type)?.delete(fn);
    },
    fireGesture: (type: 'pointerdown' | 'keydown') => {
      for (const fn of Array.from(listeners.get(type) ?? [])) fn();
    },
    resolvePendingResume: async () => {
      for (const resolve of pendingResolvers.splice(0)) resolve();
      await Promise.resolve();
    },
  };
}

function createFakeStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    connectionMode: 'browser-local',
    hostCapabilities: { platform: 'win32' },
    settings: { notificationsEnabled: true, fcmEnabled: false, smartPcActiveMute: true },
    pendingApproval: null,
    pendingApprovals: [],
    streamingRun: null,
    lastRunAborted: false,
    pushToast: vi.fn(),
    updateSettings: vi.fn(async () => {}),
    sessions: [
      {
        sessionId: 'local-1',
        title: 'Build Pipeline',
        createdAt: '2026-12-26T00:00:00Z',
        updatedAt: '2026-12-26T00:00:00Z',
        pinned: false,
        archived: false,
        workspaceLabel: 'demo',
        workspacePath: '/workspace/demo',
        modelId: 'demo-model',
        harnessMode: 'standard',
        executionPlane: 'host',
        entries: [],
        todos: [],
      },
    ],
    ...overrides,
  } as unknown as OsmatProductStore;
}

function createFakeAgentHub(overrides: Partial<AgentHubGlobalStore> = {}): AgentHubGlobalStore {
  return {
    configured: true,
    fromCache: false,
    sessions: [],
    activeSession: null,
    activeItems: [],
    activePlanSteps: [],
    runners: [],
    activeRetry: null,
    allPendingApprovals: [],
    allPendingQuestions: [],
    ...overrides,
  } as unknown as AgentHubGlobalStore;
}

function collectElements(node: ReactNode, predicate: (el: ReactElement<Record<string, unknown>>) => boolean): Array<ReactElement<Record<string, unknown>>> {
  const out: Array<ReactElement<Record<string, unknown>>> = [];
  const visit = (n: ReactNode) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) {
      for (const item of n) visit(item);
      return;
    }
    const el = n as ReactElement<Record<string, unknown>>;
    if (predicate(el)) out.push(el);
    if (el.props && 'children' in el.props) {
      visit(el.props.children as ReactNode);
    }
  };
  visit(node);
  return out;
}

describe('desktopAlertSound & quiet hours', () => {
  afterEach(() => {
    resetDesktopAlertSoundForTest();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('evaluates same-day and midnight-crossing quiet hours accurately', () => {
    const midnightPrefs = { quietHoursEnabled: true, quietHoursStart: '22:00', quietHoursEnd: '08:00' };
    expect(isWithinQuietHours(midnightPrefs, new Date(2026, 11, 26, 22, 0))).toBe(true);
    expect(isWithinQuietHours(midnightPrefs, new Date(2026, 11, 26, 23, 45))).toBe(true);
    expect(isWithinQuietHours(midnightPrefs, new Date(2026, 11, 26, 3, 15))).toBe(true);
    expect(isWithinQuietHours(midnightPrefs, new Date(2026, 11, 26, 7, 59))).toBe(true);
    expect(isWithinQuietHours(midnightPrefs, new Date(2026, 11, 26, 8, 0))).toBe(false);
    expect(isWithinQuietHours(midnightPrefs, new Date(2026, 11, 26, 14, 0))).toBe(false);

    const daytimePrefs = { quietHoursEnabled: true, quietHoursStart: '13:00', quietHoursEnd: '15:00' };
    expect(isWithinQuietHours(daytimePrefs, new Date(2026, 11, 26, 12, 59))).toBe(false);
    expect(isWithinQuietHours(daytimePrefs, new Date(2026, 11, 26, 13, 0))).toBe(true);
    expect(isWithinQuietHours(daytimePrefs, new Date(2026, 11, 26, 14, 59))).toBe(true);
    expect(isWithinQuietHours(daytimePrefs, new Date(2026, 11, 26, 15, 0))).toBe(false);

    expect(isWithinQuietHours({ quietHoursEnabled: false, quietHoursStart: '22:00', quietHoursEnd: '08:00' }, new Date(2026, 11, 26, 23, 0))).toBe(false);
  });

  it('synthesizes distinct chimes for reply, approval, and error, and suppresses during quiet hours or soundEnabled=false', () => {
    const audio = installFakeAudioContext({ initialState: 'running' });
    vi.stubGlobal('window', {
      AudioContext: audio.FakeAudioContext,
      addEventListener: audio.addEventListener,
      removeEventListener: audio.removeEventListener,
    });

    const daytime = new Date(2026, 11, 26, 12, 0);
    expect(playDesktopAlertSound('reply', { soundEnabled: true, quietHoursEnabled: false }, daytime)).toBe(true);
    const replyFreqs = audio.oscillators.map((o) => o.frequencies[0]);
    audio.oscillators.length = 0;

    expect(playDesktopAlertSound('approval', { soundEnabled: true, quietHoursEnabled: false }, daytime)).toBe(true);
    const approvalFreqs = audio.oscillators.map((o) => o.frequencies[0]);
    audio.oscillators.length = 0;

    expect(playDesktopAlertSound('error', { soundEnabled: true, quietHoursEnabled: false }, daytime)).toBe(true);
    const errorFreqs = audio.oscillators.map((o) => o.frequencies[0]);
    audio.oscillators.length = 0;

    expect(replyFreqs).not.toEqual(approvalFreqs);
    expect(approvalFreqs).not.toEqual(errorFreqs);
    expect(replyFreqs).not.toEqual(errorFreqs);
    expect(audio.getCtorCalls()).toBe(1);

    // Suppressed during quiet hours
    const night = new Date(2026, 11, 26, 23, 30);
    expect(playDesktopAlertSound('reply', { soundEnabled: true, quietHoursEnabled: true, quietHoursStart: '22:00', quietHoursEnd: '08:00' }, night)).toBe(false);
    expect(audio.oscillators).toHaveLength(0);

    // Suppressed when soundEnabled is false
    expect(playDesktopAlertSound('reply', { soundEnabled: false }, daytime)).toBe(false);
    expect(audio.oscillators).toHaveLength(0);
  });

  it('handles locked AudioContext as a silent no-op and unlocks on first pointer/keydown gesture', async () => {
    const audio = installFakeAudioContext({ initialState: 'suspended', resumeResult: 'reject' });
    vi.stubGlobal('window', {
      AudioContext: audio.FakeAudioContext,
      addEventListener: audio.addEventListener,
      removeEventListener: audio.removeEventListener,
    });

    expect(playDesktopAlertSound('reply', { soundEnabled: true })).toBe(false);
    await Promise.resolve();
    expect(audio.oscillators).toHaveLength(0);
    expect(audio.getResumeCalls()).toBe(0);

    // Pointer gesture triggers unlock resume attempt and detaches listeners
    audio.fireGesture('pointerdown');
    await Promise.resolve();
    expect(audio.getResumeCalls()).toBe(1);
    expect(audio.oscillators).toHaveLength(0);
    expect(audio.listeners.get('pointerdown')?.size ?? 0).toBe(0);
    expect(audio.listeners.get('keydown')?.size ?? 0).toBe(0);
  });

  it('drops stale alerts while suspended so pending -> mute -> unlock never replays old chimes, and plays once after re-enabling', async () => {
    const audio = installFakeAudioContext({ initialState: 'suspended', resumeResult: 'pending' });
    vi.stubGlobal('window', {
      AudioContext: audio.FakeAudioContext,
      addEventListener: audio.addEventListener,
      removeEventListener: audio.removeEventListener,
    });

    const daytime = new Date(2026, 11, 26, 12, 0);
    expect(playDesktopAlertSound('error', { soundEnabled: true, quietHoursEnabled: false }, daytime)).toBe(false);
    expect(playDesktopAlertSound('reply', { soundEnabled: true, quietHoursEnabled: false }, daytime)).toBe(false);
    expect(playDesktopAlertSound('approval', { soundEnabled: true, quietHoursEnabled: false }, daytime)).toBe(false);
    expect(audio.oscillators).toHaveLength(0);

    // User mutes alerts, then interacts with the page so gesture unlock resolves AudioContext
    audio.fireGesture('pointerdown');
    await audio.resolvePendingResume();
    expect(audio.getResumeCalls()).toBe(1);
    expect(audio.oscillators).toHaveLength(0);
    expect(playDesktopAlertSound('reply', { soundEnabled: false, quietHoursEnabled: false }, daytime)).toBe(false);
    expect(audio.oscillators).toHaveLength(0);

    // Re-enabling sound plays only the new alert once (2 tone steps for 'reply')
    expect(playDesktopAlertSound('reply', { soundEnabled: true, quietHoursEnabled: false }, daytime)).toBe(true);
    expect(audio.oscillators).toHaveLength(2);
    expect(audio.oscillators.map((o) => o.frequencies[0])).toEqual([523.25, 659.25]);
  });
});

describe('dispatchOsmatNotification desktop sound & Android non-regression', () => {
  afterEach(() => {
    resetDesktopAlertSoundForTest();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('plays Web Audio chime on desktop/web even when window is focused, and also when unfocused', async () => {
    const audio = installFakeAudioContext({ initialState: 'running' });
    const createdNotifs: string[] = [];
    class FakeNotification {
      static permission = 'granted';
      close = vi.fn();
      constructor(title: string) { createdNotifs.push(title); }
    }
    vi.stubGlobal('window', {
      AudioContext: audio.FakeAudioContext,
      Notification: FakeNotification,
      addEventListener: audio.addEventListener,
      removeEventListener: audio.removeEventListener,
      focus: vi.fn(),
      setTimeout: vi.fn(() => 1),
      clearTimeout: vi.fn(),
    });
    vi.stubGlobal('Notification', FakeNotification);

    const prefs = {
      ...DEFAULT_UI_PREFS.notifications,
      enabled: true,
      soundEnabled: true,
      quietHoursEnabled: false,
      fcmEnabled: false,
      ntfyEnabled: false,
    };

    // Focused window: OS popup suppressed, desktop chime still plays
    vi.stubGlobal('document', { hidden: false, hasFocus: () => true });
    const focusedRes = await dispatchOsmatNotification('Reply', 'Done', prefs, false, undefined, false, { type: 'reply' });
    expect(focusedRes.localShown).toBe(false);
    expect(createdNotifs).toHaveLength(0);
    expect(audio.oscillators.length).toBeGreaterThan(0);

    // Unfocused window: OS popup shown AND desktop chime plays
    audio.oscillators.length = 0;
    vi.stubGlobal('document', { hidden: true, hasFocus: () => false });
    const unfocusedRes = await dispatchOsmatNotification('Error', 'Boom', prefs, false, undefined, false, { type: 'error' });
    expect(unfocusedRes.localShown).toBe(true);
    expect(createdNotifs).toEqual(['Error']);
    expect(audio.oscillators.length).toBeGreaterThan(0);
  });

  it('preserves Android bridge alert path and does not play desktop Web Audio chime on Android', async () => {
    expect(DEFAULT_UI_PREFS.notifications.notifyReplies).toBe(true);
    expect(DEFAULT_UI_PREFS.notifications.notifyErrors).toBe(true);
    expect(DEFAULT_UI_PREFS.notifications.soundEnabled).toBe(true);
    expect(DEFAULT_UI_PREFS.notifications.quietHoursEnabled).toBe(false);

    const audio = installFakeAudioContext({ initialState: 'running' });
    const postAlertNotification = vi.fn(() => true);
    const playAlertSound = vi.fn(() => true);
    vi.stubGlobal('window', {
      AudioContext: audio.FakeAudioContext,
      OsmatAndroidBridge: {
        postAlertNotification,
        playAlertSound,
        isAppInForeground: () => true,
      },
      addEventListener: audio.addEventListener,
      removeEventListener: audio.removeEventListener,
    });
    vi.stubGlobal('document', { hidden: false, hasFocus: () => true });

    const prefs = {
      ...DEFAULT_UI_PREFS.notifications,
      enabled: true,
      soundEnabled: true,
      fcmEnabled: false,
      ntfyEnabled: false,
    };
    await dispatchOsmatNotification('Android Alert', 'Body', prefs, false, undefined, false, { type: 'reply' });
    expect(playAlertSound).toHaveBeenCalledTimes(1);
    expect(audio.oscillators).toHaveLength(0);
  });
});

describe('useAppNotifications local & AgentHub error alerts', () => {
  afterEach(() => {
    resetHookHarness();
    resetDesktopAlertSoundForTest();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('dispatches local error alert when run ends with isError=true, respects notifyErrors and lastRunAborted', () => {
    const createdNotifs: Array<{ title: string; body: string; onclick?: () => void }> = [];
    class FakeNotification {
      static permission = 'granted';
      onclick?: () => void;
      close = vi.fn();
      constructor(public title: string, opts?: { body?: string }) {
        createdNotifs.push({ title, body: opts?.body ?? '', get onclick() { return self.onclick; } });
        const self = this;
        createdNotifs[createdNotifs.length - 1] = self as unknown as typeof createdNotifs[number];
      }
    }
    vi.stubGlobal('window', {
      Notification: FakeNotification,
      focus: vi.fn(),
      setTimeout: vi.fn(() => 1),
      clearTimeout: vi.fn(),
    });
    vi.stubGlobal('document', { hidden: true, hasFocus: () => false });
    vi.stubGlobal('Notification', FakeNotification);

    const onOpenLocalSession = vi.fn();
    const basePrefs = {
      ...DEFAULT_UI_PREFS.notifications,
      enabled: true,
      notifyReplies: true,
      notifyErrors: true,
      soundEnabled: false,
      fcmEnabled: false,
      ntfyEnabled: false,
    };

    // Pass 1: active run
    renderHookPass(() => {
      useAppNotifications({
        store: createFakeStore({
          streamingRun: { runId: 'run-err', sessionId: 'local-1' } as unknown as OsmatProductStore['streamingRun'],
        }),
        agentHub: createFakeAgentHub(),
        locale: 'en',
        notifications: basePrefs,
        showToolActivity: true,
        onOpenRemoteSession: vi.fn(),
        onOpenLocalSession,
      });
    });

    // Pass 2: run finishes with isError=true assistant entry
    renderHookPass(() => {
      useAppNotifications({
        store: createFakeStore({
          streamingRun: null,
          lastRunAborted: false,
          sessions: [
            {
              ...createFakeStore().sessions[0]!,
              entries: [{ id: 'run-err_assistant', kind: 'assistant', isError: true, content: 'Upstream 502', timestamp: '2026-12-26T00:00:01Z' }] as never,
            },
          ],
        }),
        agentHub: createFakeAgentHub(),
        locale: 'en',
        notifications: basePrefs,
        showToolActivity: true,
        onOpenRemoteSession: vi.fn(),
        onOpenLocalSession,
      });
    });

    expect(createdNotifs).toHaveLength(1);
    expect(createdNotifs[0]!.title).toContain('Error: Build Pipeline');
    createdNotifs[0]!.onclick?.();
    expect(onOpenLocalSession).toHaveBeenCalledWith('local-1');

    // Aborted run with isError=true must NOT dispatch error alert
    createdNotifs.length = 0;
    renderHookPass(() => {
      useAppNotifications({
        store: createFakeStore({
          streamingRun: { runId: 'run-abort', sessionId: 'local-1' } as unknown as OsmatProductStore['streamingRun'],
        }),
        agentHub: createFakeAgentHub(),
        locale: 'en',
        notifications: basePrefs,
        showToolActivity: true,
        onOpenRemoteSession: vi.fn(),
        onOpenLocalSession,
      });
    });
    renderHookPass(() => {
      useAppNotifications({
        store: createFakeStore({
          streamingRun: null,
          lastRunAborted: true,
          sessions: [
            {
              ...createFakeStore().sessions[0]!,
              entries: [{ id: 'run-abort_assistant', kind: 'assistant', isError: true, content: 'Aborted', timestamp: '2026-12-26T00:00:02Z' }] as never,
            },
          ],
        }),
        agentHub: createFakeAgentHub(),
        locale: 'en',
        notifications: basePrefs,
        showToolActivity: true,
        onOpenRemoteSession: vi.fn(),
        onOpenLocalSession,
      });
    });
    expect(createdNotifs).toHaveLength(0);

    // notifyErrors=false suppresses error alert even when notifyReplies=true
    renderHookPass(() => {
      useAppNotifications({
        store: createFakeStore({
          streamingRun: { runId: 'run-muted', sessionId: 'local-1' } as unknown as OsmatProductStore['streamingRun'],
        }),
        agentHub: createFakeAgentHub(),
        locale: 'en',
        notifications: { ...basePrefs, notifyErrors: false },
        showToolActivity: true,
        onOpenRemoteSession: vi.fn(),
        onOpenLocalSession,
      });
    });
    renderHookPass(() => {
      useAppNotifications({
        store: createFakeStore({
          streamingRun: null,
          lastRunAborted: false,
          sessions: [
            {
              ...createFakeStore().sessions[0]!,
              entries: [{ id: 'run-muted_assistant', kind: 'assistant', isError: true, content: 'Failed', timestamp: '2026-12-26T00:00:03Z' }] as never,
            },
          ],
        }),
        agentHub: createFakeAgentHub(),
        locale: 'en',
        notifications: { ...basePrefs, notifyErrors: false },
        showToolActivity: true,
        onOpenRemoteSession: vi.fn(),
        onOpenLocalSession,
      });
    });
    expect(createdNotifs).toHaveLength(0);
  });

  it('dispatches AgentHub error alert when a live session transitions to failed/error and ignores cache snapshots', () => {
    const createdNotifs: Array<{ title: string; onclick?: () => void }> = [];
    class FakeNotification {
      static permission = 'granted';
      onclick?: () => void;
      close = vi.fn();
      constructor(public title: string) {
        createdNotifs.push(this);
      }
    }
    vi.stubGlobal('window', {
      Notification: FakeNotification,
      focus: vi.fn(),
      setTimeout: vi.fn(() => 1),
      clearTimeout: vi.fn(),
    });
    vi.stubGlobal('document', { hidden: true, hasFocus: () => false });
    vi.stubGlobal('Notification', FakeNotification);

    const onOpenRemoteSession = vi.fn();
    const prefs = {
      ...DEFAULT_UI_PREFS.notifications,
      enabled: true,
      notifyErrors: true,
      soundEnabled: false,
      fcmEnabled: false,
      ntfyEnabled: false,
    };

    const historicalFailed = {
      runnerId: 'r-1',
      hubSessionId: 'hub-old',
      title: 'Old Failed Job',
      agent: 'codex',
      workspacePath: '.',
      online: true,
      controlConnected: true,
      executionState: 'failed',
    };
    const liveSession = {
      runnerId: 'r-1',
      hubSessionId: 'hub-live',
      title: 'Deploy Service',
      agent: 'codex',
      workspacePath: '.',
      online: true,
      controlConnected: true,
      executionState: 'running',
    };

    // Pass 1: initial live snapshot (historicalFailed should NOT fire)
    renderHookPass(() => {
      useAppNotifications({
        store: createFakeStore(),
        agentHub: createFakeAgentHub({ fromCache: false, sessions: [historicalFailed, liveSession] as never }),
        locale: 'en',
        notifications: prefs,
        showToolActivity: true,
        onOpenRemoteSession,
        onOpenLocalSession: vi.fn(),
      });
    });
    expect(createdNotifs).toHaveLength(0);

    // Pass 2: cached snapshot showing failed must be ignored
    renderHookPass(() => {
      useAppNotifications({
        store: createFakeStore(),
        agentHub: createFakeAgentHub({
          fromCache: true,
          sessions: [historicalFailed, { ...liveSession, executionState: 'failed' }] as never,
        }),
        locale: 'en',
        notifications: prefs,
        showToolActivity: true,
        onOpenRemoteSession,
        onOpenLocalSession: vi.fn(),
      });
    });
    expect(createdNotifs).toHaveLength(0);

    // Pass 3: live snapshot transitions hub-live to failed -> dispatches error alert & opens remote session on click
    renderHookPass(() => {
      useAppNotifications({
        store: createFakeStore(),
        agentHub: createFakeAgentHub({
          fromCache: false,
          sessions: [historicalFailed, { ...liveSession, executionState: 'failed' }] as never,
        }),
        locale: 'en',
        notifications: prefs,
        showToolActivity: true,
        onOpenRemoteSession,
        onOpenLocalSession: vi.fn(),
      });
    });
    expect(createdNotifs).toHaveLength(1);
    expect(createdNotifs[0]!.title).toBe('Run Failed · Deploy Service');
    createdNotifs[0]!.onclick?.();
    expect(onOpenRemoteSession).toHaveBeenCalledWith('r-1', 'hub-live');
  });
});

describe('SettingsNotificationsPanel desktop sound, quiet hours, and error toggles', () => {
  afterEach(() => {
    resetHookHarness();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('renders notifyErrors and desktop sound/quiet-hours toggles on desktop, and omits desktop sound controls on mobile', () => {
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: { invoke: vi.fn(async () => true) },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal('document', {
      hidden: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    let prefs: OsmatUiPreferences = {
      ...DEFAULT_UI_PREFS,
      locale: 'zh',
      notifications: {
        ...DEFAULT_UI_PREFS.notifications,
        enabled: true,
        notifyErrors: true,
        soundEnabled: true,
        quietHoursEnabled: false,
      },
    };
    const updateUiPrefs = (fn: (prev: OsmatUiPreferences) => OsmatUiPreferences) => {
      prefs = fn(prefs);
    };

    // Desktop view
    const desktopTree = renderHookPass(() =>
      SettingsNotificationsPanel({
        store: createFakeStore(),
        prefs,
        updateUiPrefs,
        settingsOpen: true,
        isMobile: false,
      }),
    );
    const desktopSwitches = collectElements(desktopTree, (el) => el.type === SettingsSwitchRow);
    const errorSwitch = desktopSwitches.find((el) => el.props.title === '任务失败提醒');
    expect(errorSwitch).toBeTruthy();
    expect(errorSwitch!.props.checked).toBe(true);
    (errorSwitch!.props.onChange as (on: boolean) => void)(false);
    expect(prefs.notifications.notifyErrors).toBe(false);

    const desktopSoundEl = collectElements(desktopTree, (el) => el.type === SettingsDesktopSoundRows)[0];
    expect(desktopSoundEl).toBeTruthy();
    const soundTree = SettingsDesktopSoundRows({
      baseId: 'test',
      prefs,
      updateUiPrefs,
      isEn: false,
    });
    const soundSwitches = collectElements(soundTree, (el) => el.type === SettingsSwitchRow);
    expect(soundSwitches.map((s) => s.props.title)).toEqual(['提醒提示音', '免打扰时段']);

    // Enable quiet hours and verify time inputs render
    (soundSwitches[1]!.props.onChange as (on: boolean) => void)(true);
    expect(prefs.notifications.quietHoursEnabled).toBe(true);
    const quietTree = SettingsDesktopSoundRows({
      baseId: 'test',
      prefs,
      updateUiPrefs,
      isEn: false,
    });
    const timeInputs = collectElements(quietTree, (el) => el.type === 'input' && el.props.type === 'time');
    expect(timeInputs).toHaveLength(2);

    // Mobile view: renders notifyErrors, omits SettingsDesktopSoundRows
    resetHookHarness();
    const mobileTree = renderHookPass(() =>
      SettingsNotificationsPanel({
        store: createFakeStore({ hostCapabilities: { platform: 'android' }, connectionMode: 'android-standalone' }),
        prefs,
        updateUiPrefs,
        settingsOpen: true,
        isMobile: true,
      }),
    );
    const mobileSwitches = collectElements(mobileTree, (el) => el.type === SettingsSwitchRow);
    expect(mobileSwitches.some((el) => el.props.title === '任务失败提醒')).toBe(true);
    expect(collectElements(mobileTree, (el) => el.type === SettingsDesktopSoundRows)).toHaveLength(0);
  });
});
