/**
 * Behavioral tests for early desktop audio gesture unlock and silent OS banner coordination.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  effects: [] as Array<{ deps?: unknown[]; cleanup?: () => void }>,
  refs: [] as Array<{ current: unknown }>,
  refIdx: 0,
  effIdx: 0,
}));

vi.mock('react', () => ({
  createContext: (def: unknown) => ({ _def: def }),
  useContext: (ctx: { _def?: unknown }) => ctx._def,
  useSyncExternalStore: (_sub: unknown, getSnap: () => unknown) => getSnap(),
  useRef: (init: unknown) => {
    if (!harness.refs[harness.refIdx]) harness.refs[harness.refIdx] = { current: init };
    return harness.refs[harness.refIdx++];
  },
  useMemo: (fn: () => unknown) => fn(),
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

import {
  ensureDesktopAudioGestureUnlock,
  playDesktopAlertSound,
  resetDesktopAlertSoundForTest,
} from '../src/state/desktopAlertSound';
import { dispatchOsmatNotification } from '../src/state/notificationsBridge';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import { useAppNotifications } from '../src/state/useAppNotifications';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';
import { notifyDesktopNative } from '../src/utils/tauriNotificationBridge';

interface FakeAudioSetup {
  FakeAudioContext: new () => AudioContext;
  oscillators: Array<{ frequencies: number[] }>;
  listeners: Map<string, Set<() => void>>;
  addEventListener: (type: string, fn: () => void) => void;
  removeEventListener: (type: string, fn: () => void) => void;
  fireGesture: (type: 'pointerdown' | 'keydown') => void;
  resolvePendingResume: () => Promise<void>;
  getResumeCalls: () => number;
}

function installFakeAudioContext(options: {
  initialState?: AudioContextState;
  resumeResult?: 'resolve' | 'reject' | 'pending';
} = {}): FakeAudioSetup {
  let state: AudioContextState = options.initialState ?? 'running';
  const resumeResult = options.resumeResult ?? 'resolve';
  let resumeCalls = 0;
  let pendingResolve: (() => void) | null = null;
  const oscillators: Array<{ frequencies: number[] }> = [];
  const listeners = new Map<string, Set<() => void>>();

  class FakeAudioContext {
    currentTime = 1.0;
    destination = {};
    get state(): AudioContextState {
      return state;
    }
    resume(): Promise<void> {
      resumeCalls += 1;
      if (resumeResult === 'reject') return Promise.reject(new Error('NotAllowedError'));
      if (resumeResult === 'pending') {
        return new Promise<void>((resolve) => {
          pendingResolve = () => {
            state = 'running';
            resolve();
          };
        });
      }
      state = 'running';
      return Promise.resolve();
    }
    createOscillator() {
      const rec = { frequencies: [] as number[] };
      oscillators.push(rec);
      return {
        type: 'sine' as OscillatorType,
        frequency: { setValueAtTime: (freq: number) => { rec.frequencies.push(freq); } },
        connect: () => {},
        start: () => {},
        stop: () => {},
      };
    }
    createGain() {
      return {
        gain: {
          setValueAtTime: () => {},
          linearRampToValueAtTime: () => {},
          exponentialRampToValueAtTime: () => {},
        },
        connect: () => {},
      };
    }
  }

  return {
    FakeAudioContext: FakeAudioContext as unknown as new () => AudioContext,
    oscillators,
    listeners,
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener: (type, fn) => {
      listeners.get(type)?.delete(fn);
    },
    fireGesture: (type) => {
      for (const fn of Array.from(listeners.get(type) ?? [])) fn();
    },
    resolvePendingResume: async () => {
      pendingResolve?.();
      pendingResolve = null;
      await Promise.resolve();
    },
    getResumeCalls: () => resumeCalls,
  };
}

function resetHookHarness() {
  for (const eff of harness.effects) eff?.cleanup?.();
  harness.effects = [];
  harness.refs = [];
  harness.refIdx = 0;
  harness.effIdx = 0;
}

function renderUseAppNotifications() {
  harness.refIdx = 0;
  harness.effIdx = 0;
  useAppNotifications({
    store: {
      connectionMode: 'browser-local',
      pendingApproval: null,
      pendingApprovals: [],
      streamingRun: null,
      lastRunAborted: false,
      sessions: [],
    } as unknown as OsmatProductStore,
    agentHub: {
      configured: false,
      fromCache: false,
      sessions: [],
      activeSession: null,
      activeItems: [],
      activePlanSteps: [],
      runners: [],
      activeRetry: null,
      allPendingApprovals: [],
      allPendingQuestions: [],
    } as unknown as AgentHubGlobalStore,
    locale: 'zh',
    notifications: { ...DEFAULT_UI_PREFS.notifications, fcmEnabled: false, ntfyEnabled: false },
    showToolActivity: true,
    onOpenRemoteSession: () => {},
  });
}

describe('Early desktop audio gesture unlock', () => {
  afterEach(() => {
    resetHookHarness();
    resetDesktopAlertSoundForTest();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each(['pointerdown', 'keydown'] as const)(
    'unlocks AudioContext on startup %s gesture so the very first alert chime plays',
    async (gesture) => {
      const audio = installFakeAudioContext({ initialState: 'suspended', resumeResult: 'resolve' });
      vi.stubGlobal('window', {
        AudioContext: audio.FakeAudioContext,
        addEventListener: audio.addEventListener,
        removeEventListener: audio.removeEventListener,
      });

      renderUseAppNotifications();
      expect(audio.listeners.get('pointerdown')?.size).toBe(1);
      expect(audio.listeners.get('keydown')?.size).toBe(1);

      audio.fireGesture(gesture);
      await Promise.resolve();
      expect(audio.getResumeCalls()).toBe(1);
      expect(audio.listeners.get('pointerdown')?.size ?? 0).toBe(0);
      expect(audio.listeners.get('keydown')?.size ?? 0).toBe(0);

      const daytime = new Date(2026, 11, 26, 12, 0);
      expect(playDesktopAlertSound('reply', { soundEnabled: true, quietHoursEnabled: false }, daytime)).toBe(true);
      expect(audio.oscillators).toHaveLength(2);
    },
  );

  it('does not bind desktop gesture unlock when Android notification bridge is present', () => {
    const audio = installFakeAudioContext({ initialState: 'suspended' });
    vi.stubGlobal('window', {
      AudioContext: audio.FakeAudioContext,
      addEventListener: audio.addEventListener,
      removeEventListener: audio.removeEventListener,
      OsmatAndroidBridge: {
        requestNotificationPermission: () => true,
        openNotificationSettings: () => true,
      },
    });

    renderUseAppNotifications();
    expect(audio.listeners.get('pointerdown')?.size ?? 0).toBe(0);
    expect(audio.listeners.get('keydown')?.size ?? 0).toBe(0);
  });

  it('drops stale alerts while suspended so mute + unlock never replays old chimes', async () => {
    const audio = installFakeAudioContext({ initialState: 'suspended', resumeResult: 'pending' });
    vi.stubGlobal('window', {
      AudioContext: audio.FakeAudioContext,
      addEventListener: audio.addEventListener,
      removeEventListener: audio.removeEventListener,
    });

    ensureDesktopAudioGestureUnlock();
    const daytime = new Date(2026, 11, 26, 12, 0);
    expect(playDesktopAlertSound('approval', { soundEnabled: true, quietHoursEnabled: false }, daytime)).toBe(false);
    expect(audio.oscillators).toHaveLength(0);

    audio.fireGesture('pointerdown');
    await audio.resolvePendingResume();
    expect(audio.oscillators).toHaveLength(0);
    expect(playDesktopAlertSound('approval', { soundEnabled: false, quietHoursEnabled: false }, daytime)).toBe(false);
    expect(audio.oscillators).toHaveLength(0);
  });
});

describe('Silent OS notification coordination for browser and Tauri', () => {
  afterEach(() => {
    resetDesktopAlertSoundForTest();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('sets browser Notification silent=true for mute, quiet hours, and played Web Audio; silent=false only on unmuted fallback', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 26, 23, 30));

    const notifCalls: Array<{ title: string; options?: NotificationOptions }> = [];
    class FakeNotification {
      static permission = 'granted';
      close = vi.fn();
      constructor(title: string, options?: NotificationOptions) {
        notifCalls.push({ title, options });
      }
    }

    const basePrefs = {
      ...DEFAULT_UI_PREFS.notifications,
      enabled: true,
      fcmEnabled: false,
      ntfyEnabled: false,
    };

    const audio = installFakeAudioContext({ initialState: 'running' });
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
    vi.stubGlobal('document', { hidden: true, hasFocus: () => false });

    // 1. Muted (soundEnabled: false) -> silent: true, no Web Audio
    await dispatchOsmatNotification('Muted', 'Body', { ...basePrefs, soundEnabled: false, quietHoursEnabled: false });
    expect(notifCalls.at(-1)?.options?.silent).toBe(true);
    expect(audio.oscillators).toHaveLength(0);

    // 2. Quiet hours active (23:30 in 22:00..08:00) -> silent: true, no Web Audio
    await dispatchOsmatNotification('Quiet', 'Body', {
      ...basePrefs,
      soundEnabled: true,
      quietHoursEnabled: true,
      quietHoursStart: '22:00',
      quietHoursEnd: '08:00',
    });
    expect(notifCalls.at(-1)?.options?.silent).toBe(true);
    expect(audio.oscillators).toHaveLength(0);

    // 3. Unmuted outside quiet hours + Web Audio plays -> Web Audio plays once, browser banner silent: true
    await dispatchOsmatNotification('ChimePlayed', 'Body', { ...basePrefs, soundEnabled: true, quietHoursEnabled: false });
    expect(audio.oscillators.length).toBeGreaterThan(0);
    expect(notifCalls.at(-1)?.options?.silent).toBe(true);

    // 4. Unmuted outside quiet hours + Web Audio fails (suspended AudioContext) -> browser banner silent: false
    resetDesktopAlertSoundForTest();
    const suspendedAudio = installFakeAudioContext({ initialState: 'suspended' });
    vi.stubGlobal('window', {
      AudioContext: suspendedAudio.FakeAudioContext,
      Notification: FakeNotification,
      addEventListener: suspendedAudio.addEventListener,
      removeEventListener: suspendedAudio.removeEventListener,
      focus: vi.fn(),
      setTimeout: vi.fn(() => 1),
      clearTimeout: vi.fn(),
    });
    await dispatchOsmatNotification('Fallback', 'Body', { ...basePrefs, soundEnabled: true, quietHoursEnabled: false });
    expect(suspendedAudio.oscillators).toHaveLength(0);
    expect(notifCalls.at(-1)?.options?.silent).toBe(false);
  });

  it('forwards silent=true to osmat_notify_desktop on mute, quiet hours, or played Web Audio, and omits silent when false', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 26, 23, 30));

    const invoke = vi.fn(async () => true);
    const audio = installFakeAudioContext({ initialState: 'running' });
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: { invoke },
      AudioContext: audio.FakeAudioContext,
      addEventListener: audio.addEventListener,
      removeEventListener: audio.removeEventListener,
      focus: vi.fn(),
    });
    vi.stubGlobal('document', { hidden: true, hasFocus: () => false });

    const basePrefs = {
      ...DEFAULT_UI_PREFS.notifications,
      enabled: true,
      fcmEnabled: false,
      ntfyEnabled: false,
    };

    // 1. Muted
    await dispatchOsmatNotification('Muted', 'Body', { ...basePrefs, soundEnabled: false, quietHoursEnabled: false });
    expect(invoke).toHaveBeenLastCalledWith('osmat_notify_desktop', {
      title: 'Muted',
      body: 'Body',
      silent: true,
    });
    expect(audio.oscillators).toHaveLength(0);

    // 2. Quiet hours active
    await dispatchOsmatNotification('Quiet', 'Body', {
      ...basePrefs,
      soundEnabled: true,
      quietHoursEnabled: true,
      quietHoursStart: '22:00',
      quietHoursEnd: '08:00',
    });
    expect(invoke).toHaveBeenLastCalledWith('osmat_notify_desktop', {
      title: 'Quiet',
      body: 'Body',
      silent: true,
    });
    expect(audio.oscillators).toHaveLength(0);

    // 3. Unmuted + Web Audio played -> silent: true to avoid double-chime
    await dispatchOsmatNotification('Played', 'Body', { ...basePrefs, soundEnabled: true, quietHoursEnabled: false });
    expect(audio.oscillators.length).toBeGreaterThan(0);
    expect(invoke).toHaveBeenLastCalledWith('osmat_notify_desktop', {
      title: 'Played',
      body: 'Body',
      silent: true,
    });

    // 4. Unmuted + Web Audio unavailable/suspended -> omits silent key
    resetDesktopAlertSoundForTest();
    const suspendedAudio = installFakeAudioContext({ initialState: 'suspended' });
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: { invoke },
      AudioContext: suspendedAudio.FakeAudioContext,
      addEventListener: suspendedAudio.addEventListener,
      removeEventListener: suspendedAudio.removeEventListener,
      focus: vi.fn(),
    });
    await dispatchOsmatNotification('Fallback', 'Body', { ...basePrefs, soundEnabled: true, quietHoursEnabled: false });
    expect(invoke).toHaveBeenLastCalledWith('osmat_notify_desktop', {
      title: 'Fallback',
      body: 'Body',
    });

    // 5. Direct notifyDesktopNative compact payload contract
    await notifyDesktopNative('DirectSilent', 'Body', { sessionId: 's-1' }, true);
    expect(invoke).toHaveBeenLastCalledWith('osmat_notify_desktop', {
      title: 'DirectSilent',
      body: 'Body',
      target: { sessionId: 's-1' },
      silent: true,
    });
    await notifyDesktopNative('DirectAudible', 'Body', { sessionId: 's-1' }, false);
    expect(invoke).toHaveBeenLastCalledWith('osmat_notify_desktop', {
      title: 'DirectAudible',
      body: 'Body',
      target: { sessionId: 's-1' },
    });
  });
});
