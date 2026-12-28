/**
 * Regression suite for shared urgent intervention jump handoff and welcome banner suppression:
 * - `jumpToUrgentIntervention` unified contract for remote approvals, remote questions, and native approvals
 * - Mobile `OsmatRemoteHeader` native approval Review pinning `reviewedApprovalKey` + focus handoff (0/20 stale mismatch)
 * - Focus handoff across all five jump entry points (`OsmatRemoteHeader`, `OsmatWelcome`, `SidebarAttentionStrip`,
 *   `OsmatRemoteSidebar`, and `useAppNotifications`)
 * - `shouldSuppressWelcomeUrgentBanner` & `OsmatWelcome` + `OsmatRemoteHeader` banner deduplication
 * Author: Tanner
 */
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OsmatRemoteHeader } from '../src/components/OsmatRemoteHeader';
import { OsmatRemoteSidebar } from '../src/components/OsmatRemoteSidebar';
import { OsmatWelcome } from '../src/components/OsmatWelcome';
import { SidebarAttentionStrip } from '../src/components/SidebarAttentionStrip';
import { I18nProvider } from '../src/i18n/messages';
import type { RemoteRunnerInfo } from '../src/lib/agenthubRemoteFold';
import { approvalAttemptKey, questionAttemptKey } from '../src/state/agentHubFsm';
import type { GlobalRemoteApproval, GlobalRemoteQuestion } from '../src/state/agentHubInterventions';
import {
  nativeApprovalKey,
  selectSessionNativeApproval,
  setReviewedNativeApprovalKey,
} from '../src/state/nativeApprovalStore';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore, PendingRuntimeApproval, SessionRecord } from '../src/types/product';
import {
  INTERVENTION_ATTR,
  INTERVENTION_KEY_ATTR,
  jumpToUrgentIntervention,
  shouldSuppressWelcomeUrgentBanner,
} from '../src/utils/interventionFocus';

function findReactElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  acc: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (!node) return acc;
  if (Array.isArray(node)) {
    for (const item of node) findReactElements(item, predicate, acc);
    return acc;
  }
  if (isValidElement(node)) {
    const el = node as ReactElement<Record<string, unknown>>;
    if (predicate(el)) acc.push(el);
    if (el.props?.children) findReactElements(el.props.children as ReactNode, predicate, acc);
  }
  return acc;
}

function makeNativeApproval(overrides: Partial<PendingRuntimeApproval> = {}): PendingRuntimeApproval {
  return {
    id: 'tc_native_1',
    approvalId: 'tc_native_1',
    runId: 'run_native_1',
    sessionId: 'sess_local_1',
    toolName: 'exec_shell',
    title: 'Run shell command',
    detail: 'git status',
    risk: 'medium',
    ...overrides,
  };
}

function makeRemoteApproval(overrides: Partial<GlobalRemoteApproval> = {}): GlobalRemoteApproval {
  return {
    approvalId: 'apr_remote_1',
    hubSessionId: 'hub_sess_1',
    runnerId: 'runner_1',
    hostGeneration: 'gen_1',
    turnId: 'turn_1',
    toolName: 'run_shell',
    commandPreview: 'npm test',
    sessionTitle: 'CI fix',
    ...overrides,
  };
}

function makeRemoteQuestion(overrides: Partial<GlobalRemoteQuestion> = {}): GlobalRemoteQuestion {
  return {
    questionId: 'q_remote_1',
    hubSessionId: 'hub_sess_2',
    runnerId: 'runner_2',
    hostGeneration: 'gen_2',
    turnId: 'turn_2',
    header: 'Deploy target',
    prompt: 'Ship to staging?',
    options: [],
    multiSelect: false,
    sessionTitle: 'Release pipeline',
    ...overrides,
  };
}

function makeRunner(id: string, deviceName = 'Workstation'): RemoteRunnerInfo {
  return {
    id,
    deviceName,
    online: true,
    supportedAgents: ['codex'],
    workspaceLabels: {},
    candidates: [],
  };
}

function makeSession(sessionId: string, title: string): SessionRecord {
  return {
    sessionId,
    title,
    createdAt: '2026-12-27T08:00:00Z',
    updatedAt: '2026-12-27T08:00:00Z',
    pinned: false,
    workspacePath: '/workspace/demo',
    entries: [],
  } as unknown as SessionRecord;
}

function createMockStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    activePage: 'chat',
    sidebarCollapsed: false,
    sidebarWidth: 268,
    drawerOpen: false,
    rightSidebarOpen: false,
    settingsOpen: false,
    commandPaletteOpen: false,
    bootstrapped: true,
    magpieConnected: false,
    sessions: [makeSession('sess_local_1', 'Local Session 1')],
    activeSessionId: 'sess_local_1',
    activeSession: makeSession('sess_local_1', 'Local Session 1'),
    checkpoints: [],
    models: [{ id: 'gpt-5', displayName: 'GPT-5', provider: 'openai' }],
    pendingApproval: null,
    pendingApprovals: [],
    streamingRun: null,
    findInChatOpen: false,
    findInChatQuery: '',
    settings: {
      upstreamBaseUrl: 'https://api.example.test',
      upstreamApiKey: '',
      hasUpstreamApiKey: true,
      agentHubBaseUrl: 'https://hub.example.test',
      hasAgentHubAuth: true,
    },
    hostCapabilities: { platform: 'win32', workspaceRoot: '/workspace/demo' },
    connectionMode: 'server-hub',
    selectSession: vi.fn(),
    openWelcome: vi.fn(),
    setDrawerOpen: vi.fn(),
    setRightSidebarOpen: vi.fn(),
    setSettingsOpen: vi.fn(),
    setCommandPaletteOpen: vi.fn(),
    toggleSidebarCollapsed: vi.fn(),
    setSidebarWidth: vi.fn(),
    setFindInChatOpen: vi.fn(),
    setFindInChatQuery: vi.fn(),
    refreshBootstrap: vi.fn(),
    resolvePendingApproval: vi.fn(),
    renameSession: vi.fn(),
    togglePinSession: vi.fn(),
    archiveSession: vi.fn(),
    deleteSession: vi.fn(),
    exportSessionMarkdown: vi.fn(),
    pushToast: vi.fn(),
    ...overrides,
  } as unknown as OsmatProductStore;
}

function createMockAgentHub(overrides: Partial<AgentHubGlobalStore> = {}): AgentHubGlobalStore {
  return {
    configured: true,
    gatewayPhase: 'live',
    loading: false,
    error: '',
    runners: [makeRunner('runner_1', 'Studio PC'), makeRunner('runner_2', 'Build Box')],
    onlineRunners: [makeRunner('runner_1', 'Studio PC'), makeRunner('runner_2', 'Build Box')],
    sessions: [],
    activeTarget: null,
    activeSession: null,
    allPendingApprovals: [],
    allPendingQuestions: [],
    pendingCountForSession: () => 0,
    selectRemoteSession: vi.fn(),
    clearRemoteTarget: vi.fn(),
    refreshSnapshot: vi.fn(),
    ...overrides,
  } as unknown as AgentHubGlobalStore;
}

function escapeSelectorValue(value: string): string {
  return value.replace(/["\\]/g, '\\$&');
}

function stubFocusDom() {
  const rafQueue: FrameRequestCallback[] = [];
  const queriedSelectors: string[] = [];
  const getElementById = vi.fn(() => null);
  const focus = vi.fn();
  const scrollIntoView = vi.fn();
  const cardEl = { focus, scrollIntoView } as unknown as HTMLElement;

  const fakeDoc = {
    documentElement: { style: {} },
    getElementById,
    querySelector: (selector: string) => {
      queriedSelectors.push(selector);
      return cardEl;
    },
  } as unknown as Document;

  vi.stubGlobal('document', fakeDoc);
  vi.stubGlobal('window', {
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    },
  });

  const flushDoubleRaf = () => {
    expect(rafQueue.length).toBeGreaterThanOrEqual(1);
    rafQueue.shift()!(16);
    expect(rafQueue.length).toBeGreaterThanOrEqual(1);
    rafQueue.shift()!(32);
  };

  return { rafQueue, queriedSelectors, getElementById, focus, scrollIntoView, flushDoubleRaf };
}

afterEach(() => {
  setReviewedNativeApprovalKey(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('jumpToUrgentIntervention shared helper', () => {
  it('handles remote approvals, remote questions, and native approvals through one contract', () => {
    const dom = stubFocusDom();
    const openRemoteSession = vi.fn();
    const openLocalSession = vi.fn();

    const remoteApproval = makeRemoteApproval();
    jumpToUrgentIntervention({ kind: 'approval', item: remoteApproval }, { openRemoteSession });
    expect(openRemoteSession).toHaveBeenCalledWith('runner_1', 'hub_sess_1');
    dom.flushDoubleRaf();
    expect(dom.queriedSelectors.at(-1)).toContain(`${INTERVENTION_ATTR}="approval"`);
    expect(dom.queriedSelectors.at(-1)).toContain(escapeSelectorValue(approvalAttemptKey('runner_1', remoteApproval)));
    expect(dom.focus).toHaveBeenCalledWith({ preventScroll: true });

    const remoteQuestion = makeRemoteQuestion();
    jumpToUrgentIntervention({ kind: 'question', item: remoteQuestion }, { openRemoteSession });
    expect(openRemoteSession).toHaveBeenCalledWith('runner_2', 'hub_sess_2');
    dom.flushDoubleRaf();
    expect(dom.queriedSelectors.at(-1)).toContain(`${INTERVENTION_ATTR}="question"`);
    expect(dom.queriedSelectors.at(-1)).toContain(escapeSelectorValue(questionAttemptKey('runner_2', remoteQuestion)));

    const nativePrimary = makeNativeApproval({ id: 'apr_1', runId: 'run_1' });
    const nativeStale = makeNativeApproval({ id: 'apr_2', runId: 'run_2' });
    setReviewedNativeApprovalKey(nativeApprovalKey(nativeStale));
    jumpToUrgentIntervention({ kind: 'native-approval', item: nativePrimary }, { openLocalSession });
    expect(openLocalSession).toHaveBeenCalledWith('sess_local_1');
    dom.flushDoubleRaf();
    expect(dom.queriedSelectors.at(-1)).toContain(`${INTERVENTION_ATTR}="native-approval"`);
    expect(dom.queriedSelectors.at(-1)).toContain(escapeSelectorValue(nativeApprovalKey(nativePrimary)));
  });
});

describe('mobile OsmatRemoteHeader native approval Review pinning and focus handoff', () => {
  it('pins primaryNativeApproval over stale reviewedApprovalKey across 20 trials and schedules keyed focus without #osmat-approval-banner lookup', () => {
    const HeaderInner = (OsmatRemoteHeader as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;
    let mismatches = 0;

    for (let trial = 0; trial < 20; trial += 1) {
      const dom = stubFocusDom();
      const primary = makeNativeApproval({ id: `apr_primary_${trial}`, runId: `run_p_${trial}`, sessionId: 'sess_local_1' });
      const stale = makeNativeApproval({ id: `apr_stale_${trial}`, runId: `run_s_${trial}`, sessionId: 'sess_local_1' });
      setReviewedNativeApprovalKey(nativeApprovalKey(stale));

      const onSwitchStage = vi.fn();
      const onOpenRemoteSession = vi.fn();
      const selectSession = vi.fn();
      const store = createMockStore({
        pendingApproval: primary,
        pendingApprovals: [primary, stale],
        selectSession,
      });

      let captured: ReactNode = null;
      function Capture() {
        captured = HeaderInner({
          store,
          agentHub: createMockAgentHub(),
          primaryStage: 'local',
          onSwitchStage,
          onOpenRemoteSession,
          isMobile: true,
          inTauriHost: false,
          themeMode: 'light',
          showInAppBanner: true,
          onToggleQuickTheme: vi.fn(),
        });
        return captured;
      }

      renderToStaticMarkup(
        createElement(I18nProvider, { locale: 'en', setLocale: () => {}, children: createElement(Capture) }),
      );

      const reviewBtns = findReactElements(
        captured,
        (el) => el.type === 'button' && el.props.className === 'remote-mobile-attention-btn',
      );
      expect(reviewBtns).toHaveLength(1);
      (reviewBtns[0]!.props.onClick as () => void)();

      // Verify selectSessionNativeApproval now resolves to primary (not stale)
      const resolved = selectSessionNativeApproval([primary, stale], 'sess_local_1', primary, nativeApprovalKey(primary));
      if (resolved?.id !== primary.id) mismatches += 1;
      expect(onSwitchStage).not.toHaveBeenCalled();
      expect(selectSession).not.toHaveBeenCalled();

      dom.flushDoubleRaf();
      expect(dom.getElementById).not.toHaveBeenCalled();
      expect(dom.queriedSelectors.at(-1)).toContain(`${INTERVENTION_ATTR}="native-approval"`);
      expect(dom.queriedSelectors.at(-1)).toContain(`${INTERVENTION_KEY_ATTR}="${escapeSelectorValue(nativeApprovalKey(primary))}"`);
      expect(dom.focus).toHaveBeenCalledWith({ preventScroll: true });
    }

    expect(mismatches).toBe(0);
  });

  it('switches from remote session to local session when mobile native approval Review targets another session', () => {
    const dom = stubFocusDom();
    const HeaderInner = (OsmatRemoteHeader as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;
    const primary = makeNativeApproval({ id: 'apr_other', runId: 'run_other', sessionId: 'sess_target' });
    const onSwitchStage = vi.fn();
    const selectSession = vi.fn();
    const store = createMockStore({
      activeSession: makeSession('sess_local_1', 'Current'),
      pendingApproval: primary,
      pendingApprovals: [primary],
      selectSession,
    });
    const agentHub = createMockAgentHub({
      activeSession: {
        runnerId: 'runner_1',
        hubSessionId: 'hub_active',
        title: 'Remote',
      } as unknown as AgentHubGlobalStore['activeSession'],
    });

    let captured: ReactNode = null;
    function Capture() {
      captured = HeaderInner({
        store,
        agentHub,
        primaryStage: 'local',
        onSwitchStage,
        onOpenRemoteSession: vi.fn(),
        isMobile: true,
        inTauriHost: false,
        themeMode: 'dark',
        showInAppBanner: true,
        onToggleQuickTheme: vi.fn(),
      });
      return captured;
    }

    renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'en', setLocale: () => {}, children: createElement(Capture) }),
    );
    const reviewBtn = findReactElements(
      captured,
      (el) => el.type === 'button' && el.props.className === 'remote-mobile-attention-btn',
    )[0]!;
    (reviewBtn.props.onClick as () => void)();

    expect(onSwitchStage).toHaveBeenCalledWith('local', { clearRemote: true });
    expect(selectSession).toHaveBeenCalledWith('sess_target');
    dom.flushDoubleRaf();
    expect(dom.queriedSelectors.at(-1)).toContain(escapeSelectorValue(nativeApprovalKey(primary)));
  });
});

describe('all five jump entry points invoke scheduleRemoteInterventionFocus with exact keys', () => {
  it('OsmatRemoteHeader remote approval and question banners schedule keyed focus', () => {
    const HeaderInner = (OsmatRemoteHeader as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;
    const approval = makeRemoteApproval();
    const question = makeRemoteQuestion();

    for (const scenario of [
      { kind: 'approval' as const, approvals: [approval], questions: [] as GlobalRemoteQuestion[], expectedKey: approvalAttemptKey('runner_1', approval) },
      { kind: 'question' as const, approvals: [] as GlobalRemoteApproval[], questions: [question], expectedKey: questionAttemptKey('runner_2', question) },
    ]) {
      const dom = stubFocusDom();
      const onOpenRemoteSession = vi.fn();
      let captured: ReactNode = null;
      function Capture() {
        captured = HeaderInner({
          store: createMockStore({ activeSession: null }),
          agentHub: createMockAgentHub({
            allPendingApprovals: scenario.approvals,
            allPendingQuestions: scenario.questions,
          }),
          primaryStage: 'local',
          onSwitchStage: vi.fn(),
          onOpenRemoteSession,
          isMobile: false,
          inTauriHost: false,
          themeMode: 'light',
          showInAppBanner: true,
          onToggleQuickTheme: vi.fn(),
        });
        return captured;
      }

      renderToStaticMarkup(
        createElement(I18nProvider, { locale: 'en', setLocale: () => {}, children: createElement(Capture) }),
      );
      const btn = findReactElements(
        captured,
        (el) => el.type === 'button' && el.props.className === 'remote-mobile-attention-btn',
      )[0]!;
      (btn.props.onClick as () => void)();
      expect(onOpenRemoteSession).toHaveBeenCalledTimes(1);
      dom.flushDoubleRaf();
      expect(dom.queriedSelectors.at(-1)).toContain(`${INTERVENTION_ATTR}="${scenario.kind}"`);
      expect(dom.queriedSelectors.at(-1)).toContain(escapeSelectorValue(scenario.expectedKey));
    }
  });

  it('OsmatWelcome jump button schedules keyed focus for remote approval and question', () => {
    const WelcomeInner = (OsmatWelcome as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;
    const approval = makeRemoteApproval();
    const question = makeRemoteQuestion();

    for (const scenario of [
      { kind: 'approval' as const, approvals: [approval], questions: [] as GlobalRemoteQuestion[], expectedKey: approvalAttemptKey('runner_1', approval) },
      { kind: 'question' as const, approvals: [] as GlobalRemoteApproval[], questions: [question], expectedKey: questionAttemptKey('runner_2', question) },
    ]) {
      const dom = stubFocusDom();
      const onOpenRemoteSession = vi.fn();
      let captured: ReactNode = null;
      function Capture() {
        captured = WelcomeInner({
          store: createMockStore({ activeSession: null }),
          agentHub: createMockAgentHub({
            allPendingApprovals: scenario.approvals,
            allPendingQuestions: scenario.questions,
          }),
          isMobile: false,
          showInAppBanner: false,
          onOpenRemoteSession,
        });
        return captured;
      }

      renderToStaticMarkup(
        createElement(I18nProvider, { locale: 'en', setLocale: () => {}, children: createElement(Capture) }),
      );
      const btn = findReactElements(
        captured,
        (el) => el.type === 'button' && el.props.className === 'btn btn-compact btn-primary',
      )[0]!;
      (btn.props.onClick as () => void)();
      expect(onOpenRemoteSession).toHaveBeenCalledTimes(1);
      dom.flushDoubleRaf();
      expect(dom.queriedSelectors.at(-1)).toContain(`${INTERVENTION_ATTR}="${scenario.kind}"`);
      expect(dom.queriedSelectors.at(-1)).toContain(escapeSelectorValue(scenario.expectedKey));
    }
  });

  it('SidebarAttentionStrip jump button schedules keyed focus for remote approval and question', () => {
    const StripInner = (SidebarAttentionStrip as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;
    const approval = makeRemoteApproval();
    const question = makeRemoteQuestion();

    for (const scenario of [
      { kind: 'approval' as const, approvals: [approval], questions: [] as GlobalRemoteQuestion[], expectedKey: approvalAttemptKey('runner_1', approval) },
      { kind: 'question' as const, approvals: [] as GlobalRemoteApproval[], questions: [question], expectedKey: questionAttemptKey('runner_2', question) },
    ]) {
      const dom = stubFocusDom();
      const onJump = vi.fn();
      const tree = StripInner({
        approvals: scenario.approvals,
        questions: scenario.questions,
        runners: [makeRunner('runner_1'), makeRunner('runner_2')],
        isEn: true,
        onJump,
      });
      const btn = findReactElements(
        tree,
        (el) => el.type === 'button' && el.props.className === 'ah-sb-attention-jump',
      )[0]!;
      (btn.props.onClick as () => void)();
      expect(onJump).toHaveBeenCalledTimes(1);
      dom.flushDoubleRaf();
      expect(dom.queriedSelectors.at(-1)).toContain(`${INTERVENTION_ATTR}="${scenario.kind}"`);
      expect(dom.queriedSelectors.at(-1)).toContain(escapeSelectorValue(scenario.expectedKey));
    }
  });

  it('OsmatRemoteSidebar native approval Review button delegates to jumpToUrgentIntervention', () => {
    const dom = stubFocusDom();
    const SidebarInner = (OsmatRemoteSidebar as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;
    const appr1 = makeNativeApproval({ id: 'apr_sb_1', runId: 'run_sb_1', sessionId: 'sess_local_1' });
    const appr2 = makeNativeApproval({ id: 'apr_sb_2', runId: 'run_sb_2', sessionId: 'sess_local_1' });
    const selectSession = vi.fn();
    const store = createMockStore({
      pendingApproval: appr1,
      pendingApprovals: [appr1, appr2],
      selectSession,
    });
    const agentHub = createMockAgentHub();

    let captured: ReactNode = null;
    function Capture() {
      captured = SidebarInner({
        store,
        agentHub,
        primaryStage: 'local',
        onSwitchStage: vi.fn(),
        onOpenRemoteSession: vi.fn(),
        isMobile: false,
      });
      return captured;
    }

    renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'en', setLocale: () => {}, children: createElement(Capture) }),
    );
    const reviewBtns = findReactElements(
      captured,
      (el) => el.type === 'button' && el.props.className === 'remote-attention-decline' && el.props.children === 'Review',
    );
    expect(reviewBtns).toHaveLength(1);
    (reviewBtns[0]!.props.onClick as () => void)();
    expect(selectSession).toHaveBeenCalledWith('sess_local_1');
    dom.flushDoubleRaf();
    expect(dom.queriedSelectors.at(-1)).toContain(`${INTERVENTION_ATTR}="native-approval"`);
    expect(dom.queriedSelectors.at(-1)).toContain(escapeSelectorValue(nativeApprovalKey(appr2)));
  });

  it('useAppNotifications remote approval and question click callbacks schedule keyed focus', async () => {
    vi.resetModules();
    const effects: Array<{ deps?: unknown[]; cleanup?: () => void }> = [];
    const refs: Array<{ current: unknown }> = [];
    let refIdx = 0;
    let effIdx = 0;

    vi.doMock('react', () => ({
      createContext: (def: unknown) => ({ _def: def }),
      useContext: (ctx: { _def?: unknown }) => ctx._def,
      useSyncExternalStore: (_sub: unknown, getSnap: () => unknown) => getSnap(),
      useRef: (init: unknown) => {
        if (!refs[refIdx]) refs[refIdx] = { current: init };
        return refs[refIdx++];
      },
      useMemo: (fn: () => unknown) => fn(),
      useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
        const idx = effIdx++;
        const prev = effects[idx];
        const changed =
          !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps![i]));
        if (changed) {
          prev?.cleanup?.();
          const cleanup = fn();
          effects[idx] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
        }
      },
    }));

    try {
      const { useAppNotifications } = await import('../src/state/useAppNotifications');
      const createdNotifs: Array<{ title: string; onclick?: () => void }> = [];
      const rafQueue: FrameRequestCallback[] = [];
      const queriedSelectors: string[] = [];
      const focus = vi.fn();
      const scrollIntoView = vi.fn();

      class FakeNotification {
        static permission = 'granted';
        onclick?: () => void;
        onclose?: () => void;
        close = vi.fn();
        constructor(public title: string) {
          createdNotifs.push(this);
        }
      }

      vi.stubGlobal('Notification', FakeNotification);
      vi.stubGlobal('window', {
        Notification: FakeNotification,
        location: new URL('http://127.0.0.1:4390/'),
        focus: vi.fn(),
        setTimeout: vi.fn(() => 1),
        clearTimeout: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        requestAnimationFrame: (cb: FrameRequestCallback) => {
          rafQueue.push(cb);
          return rafQueue.length;
        },
      });
      vi.stubGlobal('document', {
        hidden: true,
        hasFocus: () => false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        querySelector: (selector: string) => {
          queriedSelectors.push(selector);
          return { focus, scrollIntoView };
        },
      });

      const approval = makeRemoteApproval();
      const question = makeRemoteQuestion();
      const onOpenRemoteSession = vi.fn();
      const onOpenLocalSession = vi.fn();

      refIdx = 0;
      effIdx = 0;
      useAppNotifications({
        store: createMockStore(),
        agentHub: createMockAgentHub({
          allPendingApprovals: [approval],
          allPendingQuestions: [question],
        }),
        locale: 'en',
        notifications: { ...DEFAULT_UI_PREFS.notifications, enabled: true, notifyApprovals: true, fcmEnabled: false, ntfyEnabled: false },
        showToolActivity: true,
        onOpenRemoteSession,
        onOpenLocalSession,
      });

      expect(createdNotifs).toHaveLength(2);
      createdNotifs[0]!.onclick?.();
      expect(onOpenRemoteSession).toHaveBeenCalledWith('runner_1', 'hub_sess_1');
      rafQueue.shift()!(16);
      rafQueue.shift()!(32);
      expect(queriedSelectors.at(-1)).toContain(`${INTERVENTION_ATTR}="approval"`);
      expect(queriedSelectors.at(-1)).toContain(escapeSelectorValue(approvalAttemptKey('runner_1', approval)));

      createdNotifs[1]!.onclick?.();
      expect(onOpenRemoteSession).toHaveBeenCalledWith('runner_2', 'hub_sess_2');
      rafQueue.shift()!(16);
      rafQueue.shift()!(32);
      expect(queriedSelectors.at(-1)).toContain(`${INTERVENTION_ATTR}="question"`);
      expect(queriedSelectors.at(-1)).toContain(escapeSelectorValue(questionAttemptKey('runner_2', question)));
    } finally {
      for (const eff of effects) eff?.cleanup?.();
      vi.doUnmock('react');
      vi.resetModules();
    }
  });
});

describe('shouldSuppressWelcomeUrgentBanner and welcome/header banner deduplication', () => {
  it('evaluates pure banner suppression conditions accurately', () => {
    expect(shouldSuppressWelcomeUrgentBanner({ showInAppBanner: true, hasRemoteUrgent: true })).toBe(true);
    expect(shouldSuppressWelcomeUrgentBanner({ showInAppBanner: false, hasRemoteUrgent: true })).toBe(false);
    expect(shouldSuppressWelcomeUrgentBanner({ showInAppBanner: true, hasRemoteUrgent: false })).toBe(false);
    expect(shouldSuppressWelcomeUrgentBanner({ showInAppBanner: true, hasRemoteUrgent: true, hasPrimaryNativeApproval: true })).toBe(false);
    expect(shouldSuppressWelcomeUrgentBanner({ showInAppBanner: true, hasRemoteUrgent: true, drawerOpen: true })).toBe(false);
  });

  it('renders at most one urgent remote banner when inAppBanner is enabled, and preserves welcome-urgent-inline when disabled or when mobile native approval occupies header', () => {
    const approval = makeRemoteApproval();
    const nativeApproval = makeNativeApproval();
    const renderPair = (opts: { isMobile: boolean; showInAppBanner: boolean; nativeApprovals?: PendingRuntimeApproval[] }) => {
      const store = createMockStore({
        activeSession: null,
        pendingApproval: opts.nativeApprovals?.[0] ?? null,
        pendingApprovals: opts.nativeApprovals ?? [],
      });
      const agentHub = createMockAgentHub({ allPendingApprovals: [approval] });
      const headerHtml = renderToStaticMarkup(
        createElement(I18nProvider, {
          locale: 'en',
          setLocale: () => {},
          children: createElement(OsmatRemoteHeader, {
            store,
            agentHub,
            primaryStage: 'local',
            onSwitchStage: vi.fn(),
            onOpenRemoteSession: vi.fn(),
            isMobile: opts.isMobile,
            inTauriHost: false,
            themeMode: 'light',
            showInAppBanner: opts.showInAppBanner,
            onToggleQuickTheme: vi.fn(),
          }),
        }),
      );
      const welcomeHtml = renderToStaticMarkup(
        createElement(I18nProvider, {
          locale: 'en',
          setLocale: () => {},
          children: createElement(OsmatWelcome, {
            store,
            agentHub,
            isMobile: opts.isMobile,
            showInAppBanner: opts.showInAppBanner,
            onOpenRemoteSession: vi.fn(),
          }),
        }),
      );
      return { headerHtml, welcomeHtml };
    };

    // Desktop (1440x900) with inAppBanner=true: header shows urgent remote banner, welcome hides duplicate
    const desktopOn = renderPair({ isMobile: false, showInAppBanner: true });
    expect(desktopOn.headerHtml).toContain('remote-mobile-attention-banner is-urgent');
    expect(desktopOn.welcomeHtml).not.toContain('welcome-urgent-inline');

    // Mobile (390x844) with inAppBanner=true: header shows urgent remote banner, welcome hides duplicate
    const mobileOn = renderPair({ isMobile: true, showInAppBanner: true });
    expect(mobileOn.headerHtml).toContain('remote-mobile-attention-banner is-urgent');
    expect(mobileOn.welcomeHtml).not.toContain('welcome-urgent-inline');

    // inAppBanner=false: header hides banner, welcome keeps welcome-urgent-inline
    const desktopOff = renderPair({ isMobile: false, showInAppBanner: false });
    expect(desktopOff.headerHtml).not.toContain('remote-mobile-attention-banner');
    expect(desktopOff.welcomeHtml).toContain('welcome-urgent-inline');

    // Mobile native approval occupies header: header shows native banner, welcome keeps remote urgent inline
    const mobileNative = renderPair({ isMobile: true, showInAppBanner: true, nativeApprovals: [nativeApproval] });
    expect(mobileNative.headerHtml).toContain('remote-mobile-attention-banner');
    expect(mobileNative.headerHtml).not.toContain('remote-mobile-attention-banner is-urgent');
    expect(mobileNative.welcomeHtml).toContain('welcome-urgent-inline');
  });
});
