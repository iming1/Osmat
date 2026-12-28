/**
 * Regression tests for `handleExportRemote` ref stabilization in `SidebarAgentHubPanel`:
 * - Confirms `SidebarSessionRow` re-render count stays O(1) changed rows (instead of all N mounted rows)
 *   on active session switch and single-session SSE updates.
 * - Confirms invoking `onExportRemote` after `hub`, `product.pushToast`, and `isEn` updates reads the
 *   latest ref values without stale closures.
 * Author: Tanner
 */
import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  states: unknown[];
  setters: Array<(next: unknown) => void>;
  refIdx: number;
  memoIdx: number;
  stateIdx: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));
const runRemoteSessionExportMock = vi.hoisted(() => vi.fn(async () => true));

function depsEqual(a?: unknown[], b?: unknown[]): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return a.every((v, i) => Object.is(v, b[i]));
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useRef(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useMemo<T>(factory: () => T, deps?: unknown[]): T {
      const h = harnessBox.current;
      if (!h) return actual.useMemo(factory, deps);
      const idx = h.memoIdx++;
      const prev = h.memos[idx];
      if (prev && deps && prev.deps && depsEqual(prev.deps, deps)) {
        return prev.value as T;
      }
      const value = factory();
      h.memos[idx] = { value, deps };
      return value;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]): T {
      const h = harnessBox.current;
      if (!h) return actual.useCallback(fn, deps ?? []);
      const idx = h.memoIdx++;
      const prev = h.memos[idx];
      if (prev && deps && prev.deps && depsEqual(prev.deps, deps)) {
        return prev.value as T;
      }
      h.memos[idx] = { value: fn, deps };
      return fn;
    },
    useState<T>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof init === 'function' ? (init as () => T)() : init;
        h.setters[idx] = (next: unknown) => {
          h.states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(h.states[idx]) : next;
        };
      }
      return [h.states[idx] as T, h.setters[idx] as (next: T | ((prev: T) => T)) => void];
    },
    useEffect(effect: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(effect, deps);
      const idx = h.memoIdx++;
      const prev = h.memos[idx];
      if (!prev || !deps || !prev.deps || !depsEqual(prev.deps, deps)) {
        effect();
        h.memos[idx] = { value: null, deps };
      }
    },
    useDeferredValue<T>(value: T): T {
      const h = harnessBox.current;
      if (!h) return actual.useDeferredValue(value);
      return value;
    },
  };
});

vi.mock('../src/lib/sessionExport', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/sessionExport')>();
  return {
    ...actual,
    runRemoteSessionExport: runRemoteSessionExportMock,
  };
});

import { I18nProvider } from '../src/i18n/messages';
import { SidebarAgentHubPanel } from '../src/components/SidebarAgentHubPanel';
import { SidebarSessionRow, type SidebarSessionRowProps } from '../src/components/SidebarSessionRow';
import { SidebarVirtualList } from '../src/components/SidebarVirtualList';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import type { AgentHubSidebarItem } from '../src/lib/agenthubSessionTree';
import { useSidebarStoreSlice } from '../src/state/sidebarStoreSlice';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';

function createHarness(): HookHarness {
  return { refs: [], memos: [], states: [], setters: [], refIdx: 0, memoIdx: 0, stateIdx: 0 };
}

function runWithHarness<T>(h: HookHarness, fn: () => T): T {
  h.refIdx = 0;
  h.memoIdx = 0;
  h.stateIdx = 0;
  harnessBox.current = h;
  try {
    return fn();
  } finally {
    harnessBox.current = null;
  }
}

function shallowEqualProps(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || !Object.is(a[key], b[key])) {
      return false;
    }
  }
  return true;
}

function makeRunner(id: string): RemoteRunnerInfo {
  return {
    id,
    deviceName: `Workstation ${id}`,
    online: true,
    hostGeneration: `gen-${id}`,
    workspaces: ['/repo'],
    workspaceLabels: { '/repo': 'repo' },
    remoteFsSupported: true,
    candidates: [],
  };
}

function makeRemoteSessions(count: number, runnerId = 'ws-1'): RemoteSessionInfo[] {
  return Array.from({ length: count }, (_, idx) => ({
    runnerId,
    hubSessionId: `hub-${idx}`,
    providerSessionId: `prov-${idx}`,
    title: `Session ${idx}`,
    agent: 'codex',
    workspacePath: '/repo',
    executionState: 'idle',
    controlConnected: false,
    hostGeneration: `gen-${runnerId}`,
    online: true,
    lastActivityAtMs: 1_000_000 - idx * 1_000,
  }));
}

function makeStores(sessions: RemoteSessionInfo[], runners: RemoteRunnerInfo[]) {
  const pushToast = vi.fn();
  const store = {
    sessions: [],
    sessionsUnavailable: false,
    activeSessionId: '',
    sessionFilter: 'all',
    sessionSearchQuery: '',
    streamingSessionId: null,
    pendingApproval: null,
    pendingApprovals: [],
    connectionMode: 'server-hub',
    gatewayBaseUrl: 'https://hub.example.test',
    searchJumpEntryId: null,
    hasJumpToSessionEntry: false,
    setSessionSearchQuery: vi.fn(),
    setSessionFilter: vi.fn(),
    selectSession: vi.fn(),
    setDrawerOpen: vi.fn(),
    pushToast,
    archiveSession: vi.fn(async () => true),
    renameSession: vi.fn(async () => {}),
    togglePinSession: vi.fn(async () => {}),
    exportSessionMarkdown: vi.fn(async () => {}),
    exportSession: vi.fn(async () => {}),
    deleteSession: vi.fn(async () => {}),
    refreshBootstrap: vi.fn(async () => {}),
    jumpToSessionEntry: vi.fn(async () => {}),
  } as unknown as OsmatProductStore;

  const agentHub = {
    configured: true,
    loading: false,
    error: '',
    gatewayPhase: 'connected',
    endpointKey: 'ep-1',
    runners,
    onlineRunners: runners,
    sessions,
    activeTarget: { runnerId: 'ws-1', hubSessionId: 'hub-0' },
    activeSession: sessions[0] ?? null,
    activeSessionProviderId: sessions[0]?.providerSessionId ?? null,
    activeSessionAgent: sessions[0]?.agent ?? null,
    verifiedLocalRunnerId: null,
    streamState: 'connected',
    activeItems: [{ id: 'item-initial', kind: 'assistant', content: 'Initial' }],
    activePlanSteps: [],
    hasActiveRetry: false,
    hydratingRunnerIds: new Set<string>(),
    allPendingApprovals: [],
    allPendingQuestions: [],
    pendingCountForSession: () => 0,
    selectRemoteSession: vi.fn(),
    clearRemoteTarget: vi.fn(),
    resumeCandidate: vi.fn(async () => {}),
    warmRemoteSession: vi.fn(),
  } as unknown as AgentHubGlobalStore;

  return { store, agentHub, pushToast };
}

type RowPropsMap = Map<string, SidebarSessionRowProps>;

function extractMountedRows(tree: ReactNode): { order: string[]; rows: RowPropsMap } {
  const order: string[] = [];
  const rows: RowPropsMap = new Map();

  const walk = (node: ReactNode) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    const el = node as ReactElement<Record<string, unknown>>;
    if (el.type === SidebarSessionRow) {
      const key = String(el.key ?? '');
      order.push(key);
      rows.set(key, el.props as unknown as SidebarSessionRowProps);
      return;
    }
    if (el.type === SidebarVirtualList) {
      const items = el.props.items as unknown[];
      const getKey = el.props.getKey as (item: unknown) => string;
      const renderItem = el.props.renderItem as (item: unknown, key: string) => ReactNode;
      for (const item of items) {
        walk(renderItem(item, getKey(item)));
      }
      return;
    }
    walk(el.props?.children as ReactNode);
  };

  walk(tree);
  return { order, rows };
}

function countMemoRerenders(prev: RowPropsMap, next: RowPropsMap): string[] {
  const rerendered: string[] = [];
  for (const [key, nextProps] of next) {
    const prevProps = prev.get(key);
    if (!prevProps || !shallowEqualProps(prevProps as unknown as Record<string, unknown>, nextProps as unknown as Record<string, unknown>)) {
      rerendered.push(key);
    }
  }
  return rerendered;
}

describe('SidebarAgentHubPanel handleExportRemote ref stabilization', () => {
  afterEach(() => {
    runRemoteSessionExportMock.mockClear();
  });

  it('keeps SidebarSessionRow re-renders O(1) on active session switch and single-session SSE updates', () => {
    expect((SidebarSessionRow as unknown as { $$typeof?: symbol }).$$typeof).toBe(Symbol.for('react.memo'));

    const runners = [makeRunner('ws-1')];
    const sessions = makeRemoteSessions(24, 'ws-1');
    const { store, agentHub } = makeStores(sessions, runners);

    const sliceHarness = createHarness();
    const panelHarness = createHarness();
    const PanelInner = (SidebarAgentHubPanel as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;

    const renderWith = (nextStore: OsmatProductStore, nextHub: AgentHubGlobalStore, locale: 'en' | 'zh' = 'en') => {
      const slices = runWithHarness(sliceHarness, () => useSidebarStoreSlice(nextStore, nextHub));
      let tree: ReactNode = null;
      function Capture() {
        tree = runWithHarness(panelHarness, () =>
          PanelInner({ productSlice: slices.productSlice, agentHubSlice: slices.agentHubSlice }),
        );
        return null;
      }
      renderToStaticMarkup(createElement(I18nProvider, { locale, setLocale: () => {}, children: createElement(Capture) }));
      return extractMountedRows(tree);
    };

    const initial = renderWith(store, agentHub);
    expect(initial.rows.size).toBe(24);
    expect(new Set(initial.order).size).toBe(24);

    // 1. Active session switch: hub-0 -> hub-5 (creates a new hub slice object)
    const switchedHub = {
      ...agentHub,
      activeTarget: { runnerId: 'ws-1', hubSessionId: 'hub-5' },
      activeSession: sessions[5]!,
      activeSessionProviderId: sessions[5]!.providerSessionId ?? null,
      activeSessionAgent: sessions[5]!.agent,
    } as AgentHubGlobalStore;

    const afterSwitch = renderWith(store, switchedHub);
    const switchRerendered = countMemoRerenders(initial.rows, afterSwitch.rows);
    expect(afterSwitch.order).toEqual(initial.order);
    expect(switchRerendered).toEqual(['ws-1/prov-0', 'ws-1/prov-5']);
    expect(afterSwitch.rows.get('ws-1/prov-0')?.isSelected).toBe(false);
    expect(afterSwitch.rows.get('ws-1/prov-5')?.isSelected).toBe(true);
    expect(Object.is(initial.rows.get('ws-1/prov-1')?.onExportRemote, afterSwitch.rows.get('ws-1/prov-1')?.onExportRemote)).toBe(true);

    // 2. Single-session SSE update: mutate only hub-10 title while keeping timestamp/order intact
    const updatedSessions = sessions.map((s, idx) =>
      idx === 10 ? { ...s, title: 'Session 10 (SSE updated)' } : s,
    );
    const sseHub = {
      ...switchedHub,
      sessions: updatedSessions,
    } as AgentHubGlobalStore;

    const afterSse = renderWith(store, sseHub);
    const sseRerendered = countMemoRerenders(afterSwitch.rows, afterSse.rows);
    expect(afterSse.order).toEqual(afterSwitch.order);
    expect(sseRerendered).toEqual(['ws-1/prov-10']);
    expect(Object.is(afterSwitch.rows.get('ws-1/prov-2')?.onExportRemote, afterSse.rows.get('ws-1/prov-2')?.onExportRemote)).toBe(true);
  });

  it('reads latest hub, product.pushToast, and isEn inside handleExportRemote without stale closures', async () => {
    const runners = [makeRunner('ws-1')];
    const sessions = makeRemoteSessions(4, 'ws-1');
    const { store, agentHub } = makeStores(sessions, runners);

    const sliceHarness = createHarness();
    const panelHarness = createHarness();
    const PanelInner = (SidebarAgentHubPanel as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;

    const renderWith = (
      nextStore: OsmatProductStore,
      nextHub: AgentHubGlobalStore,
      locale: 'en' | 'zh',
      overridePushToast?: (msg: string) => void,
    ) => {
      const slices = runWithHarness(sliceHarness, () => useSidebarStoreSlice(nextStore, nextHub));
      const productSlice = overridePushToast
        ? { ...slices.productSlice, pushToast: overridePushToast }
        : slices.productSlice;
      let tree: ReactNode = null;
      function Capture() {
        tree = runWithHarness(panelHarness, () =>
          PanelInner({ productSlice, agentHubSlice: slices.agentHubSlice }),
        );
        return null;
      }
      renderToStaticMarkup(createElement(I18nProvider, { locale, setLocale: () => {}, children: createElement(Capture) }));
      return extractMountedRows(tree);
    };

    // Initial render in Chinese with initial pushToast and initial hub state
    const first = renderWith(store, agentHub, 'zh');
    const initialExportCb = first.rows.get('ws-1/prov-1')?.onExportRemote;
    expect(typeof initialExportCb).toBe('function');

    // Update hub (sessions, activeTarget, verifiedLocalRunnerId, streamState, activeItems/activePlanSteps),
    // replace product.pushToast directly, and switch locale to English ('en')
    const latestPushToast = vi.fn();
    const updatedSessions = sessions.map((s, idx) =>
      idx === 1 ? { ...s, title: 'Fresh Session 1' } : s,
    );
    const latestActiveItems = [{ id: 'item-latest', kind: 'assistant', content: 'Latest transcript' }];
    const latestActivePlanSteps = [{ step: 'Verify ref', status: 'completed' }];
    const nextHub = {
      ...agentHub,
      sessions: updatedSessions,
      activeTarget: { runnerId: 'ws-1', hubSessionId: 'hub-1' },
      activeSession: updatedSessions[1]!,
      verifiedLocalRunnerId: 'ws-1',
      streamState: 'disconnected',
      activeItems: latestActiveItems,
      activePlanSteps: latestActivePlanSteps,
    } as unknown as AgentHubGlobalStore;

    const second = renderWith(store, nextHub, 'en', latestPushToast);
    const latestRow = second.rows.get('ws-1/prov-1')!;
    // Callback identity stays identical across hub, pushToast, and locale updates
    expect(Object.is(latestRow.onExportRemote, initialExportCb)).toBe(true);

    // Trigger export via the stabilized callback (even using the original captured reference)
    await initialExportCb!(latestRow.item as AgentHubSidebarItem, 'markdown');

    expect(runRemoteSessionExportMock).toHaveBeenCalledTimes(1);
    const [action, params] = runRemoteSessionExportMock.mock.calls[0] as unknown as [
      string,
      Record<string, unknown>,
    ];
    expect(action).toBe('markdown');
    expect(params.session).toBe(updatedSessions[1]);
    expect(params.sessions).toBe(updatedSessions);
    expect(params.verifiedLocalRunnerId).toBe('ws-1');
    expect(params.activeTarget).toEqual({ runnerId: 'ws-1', hubSessionId: 'hub-1' });
    expect(params.activeItems).toBe(latestActiveItems);
    expect(params.activePlanSteps).toBe(latestActivePlanSteps);
    expect(params.streamConnected).toBe(false);
    expect(params.pushToast).toBe(latestPushToast);
    expect(params.isEn).toBe(true);
  });
});
