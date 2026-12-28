/**
 * Behavioral Regression Suite for Host Telemetry Local Selection Pinning & Manual Retry Error Surfacing
 * (`host-telemetry-selection-and-errors.test.ts`).
 * Author: Tanner
 */
import { isValidElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeviceSystemSnapshot } from '@osmat/protocol';

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  callbacks: Array<{ fn: unknown; deps: unknown[] }>;
  memos: Array<{ value: unknown; deps: unknown[] }>;
  effects: Array<{ fn: () => void | (() => void); deps?: unknown[]; cleanup?: () => void }>;
  stateIdx: number;
  refIdx: number;
  cbIdx: number;
  memoIdx: number;
  effIdx: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));
const tauriMock = vi.hoisted(() => ({
  isTauri: false,
  getRunnerStatus: vi.fn<() => Promise<{ running?: boolean; deviceId?: string | null; boundGateway?: string | null; remoteConnected?: boolean | null } | null>>(),
}));

function depsEqual(a?: unknown[], b?: unknown[]): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return a.every((v, i) => Object.is(v, b[i]));
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useId: () => 'test-id',
    useContext(ctx: { _currentValue?: unknown }) {
      return harnessBox.current ? ctx._currentValue : actual.useContext(ctx as never);
    },
    useState(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      const setter = (next: unknown) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(h.states[idx]) : next;
      };
      return [h.states[idx], setter];
    },
    useRef(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useCallback(fn: unknown, deps: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useCallback(fn as never, deps);
      const idx = h.cbIdx++;
      const prev = h.callbacks[idx];
      if (prev && depsEqual(prev.deps, deps)) return prev.fn;
      h.callbacks[idx] = { fn, deps };
      return fn;
    },
    useMemo(fn: () => unknown, deps: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useMemo(fn, deps);
      const idx = h.memoIdx++;
      const prev = h.memos[idx];
      if (prev && depsEqual(prev.deps, deps)) return prev.value;
      const value = fn();
      h.memos[idx] = { value, deps };
      return value;
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(fn, deps);
      const idx = h.effIdx++;
      const prev = h.effects[idx];
      if (prev && deps && prev.deps && depsEqual(prev.deps, deps)) return;
      prev?.cleanup?.();
      const cleanup = fn();
      h.effects[idx] = { fn, deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
    },
  };
});

vi.mock('../src/utils/tauriHostBridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/tauriHostBridge')>();
  return {
    ...actual,
    isTauriDesktopHost: () => tauriMock.isTauri,
    getDesktopOsmatRunnerStatus: () => tauriMock.getRunnerStatus(),
  };
});

import { ContextHostTelemetryCard } from '../src/components/ContextHostTelemetryCard';
import {
  buildHostTelemetryTargets,
  resolveEffectiveHostTelemetryTarget,
} from '../src/components/contextHostTelemetryHelpers';
import { formatTelemetryError, type FetchDeviceTelemetryResult } from '../src/lib/remoteDesktopClient';
import { useHostTelemetry, type UseHostTelemetryOptions } from '../src/state/useHostTelemetry';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { RemoteDesktopStore } from '../src/state/useRemoteDesktopStore';
import type { OsmatProductStore } from '../src/types/product';

function createHarness(): HookHarness {
  return { states: [], refs: [], callbacks: [], memos: [], effects: [], stateIdx: 0, refIdx: 0, cbIdx: 0, memoIdx: 0, effIdx: 0 };
}

function resetCursors(h: HookHarness) {
  h.stateIdx = 0; h.refIdx = 0; h.cbIdx = 0; h.memoIdx = 0; h.effIdx = 0;
}

function unmountHarness(h: HookHarness | null) {
  if (!h) return;
  for (const eff of h.effects) eff?.cleanup?.();
}

function collectText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join('');
  if (isValidElement(node)) return collectText((node.props as { children?: ReactNode }).children);
  return '';
}

function findButtonByText(node: ReactNode, label: string): { onClick?: () => void; 'aria-pressed'?: boolean } | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findButtonByText(child, label);
      if (hit) return hit;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const props = node.props as { children?: ReactNode; onClick?: () => void; 'aria-pressed'?: boolean };
  if (node.type === 'button' && collectText(props.children).includes(label)) return props;
  return findButtonByText(props.children, label);
}

function makeSnap(overrides: Partial<DeviceSystemSnapshot> = {}): DeviceSystemSnapshot {
  return {
    ok: true,
    source: 'osmat-node',
    hostname: 'Local-Dev-PC',
    osName: 'Windows 11',
    osVersion: '24H2',
    arch: 'x64',
    activityState: 'active',
    idleSeconds: 0,
    power: { source: 'ac', batteryPct: null, charging: null },
    cpu: { model: 'AMD Ryzen 9', logicalCores: 16, usagePct: 24 },
    memory: { totalBytes: 32 * 1024 ** 3, availableBytes: 16 * 1024 ** 3, usedBytes: 16 * 1024 ** 3, usedPct: 50 },
    disk: { mount: 'C:', totalBytes: 512 * 1024 ** 3, freeBytes: 256 * 1024 ** 3, usedBytes: 256 * 1024 ** 3, usedPct: 50 },
    version: { component: 'osmat-server', currentVersion: '0.1.0' },
    sampledAt: new Date().toISOString(),
    ...overrides,
  };
}

function stubBrowserEnv() {
  const fakeDoc = { visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {} };
  const fakeWin = { setTimeout, clearTimeout, location: new URL('http://localhost/'), addEventListener: () => {}, removeEventListener: () => {} };
  vi.stubGlobal('document', fakeDoc);
  vi.stubGlobal('window', fakeWin);
}

const flush = () => new Promise((r) => setTimeout(r, 0));

const hasCjk = (text: string) => /[\u4e00-\u9fff]/.test(text);

const stubProductStore = {
  connectionMode: 'local-hub',
  hostCapabilities: { platform: 'windows' },
  pushToast: () => {},
  setSettingsOpen: () => {},
  openContextSidebar: () => {},
} as unknown as OsmatProductStore;

const stubRemoteDesktop: RemoteDesktopStore = {
  detailTarget: null,
  activeDesktopTarget: null,
  openDeviceDetail: () => {},
  closeDeviceDetail: () => {},
  openRemoteDesktop: () => {},
  closeRemoteDesktop: () => {},
  dismissAllOverlays: () => {},
};

const activeHarnesses: HookHarness[] = [];

afterEach(() => {
  while (activeHarnesses.length) unmountHarness(activeHarnesses.pop()!);
  harnessBox.current = null;
  tauriMock.isTauri = false;
  tauriMock.getRunnerStatus.mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('resolveEffectiveHostTelemetryTarget', () => {
  it('maps local-host alias to the local target across bind/unbind transitions and matches remote targets by deviceKey or runnerId', () => {
    const runners = [
      { id: 'r-local', deviceName: 'Local-Dev-PC', online: true },
      { id: 'r-remote', deviceName: 'Remote-Box', online: true },
    ];

    const unboundTargets = buildHostTelemetryTargets({
      canQueryLocalHost: true,
      isEn: true,
      localHostname: 'Local-Dev-PC',
      localRunnerId: '',
      runners,
      sessions: [],
    });
    expect(unboundTargets[0]?.deviceKey).toBe('local-host');
    expect(unboundTargets[0]?.isLocalHost).toBe(true);

    const boundTargets = buildHostTelemetryTargets({
      canQueryLocalHost: true,
      isEn: true,
      localHostname: 'Local-Dev-PC',
      localRunnerId: 'r-local',
      runners,
      sessions: [],
    });
    expect(boundTargets[0]?.deviceKey).toBe('r-local');
    expect(boundTargets[0]?.isLocalHost).toBe(true);

    const pinnedUnbound = resolveEffectiveHostTelemetryTarget({
      targets: unboundTargets,
      selectedKey: 'local-host',
      activeRunnerId: 'r-remote',
      canQueryLocalHost: true,
    });
    expect(pinnedUnbound?.isLocalHost).toBe(true);

    const pinnedBound = resolveEffectiveHostTelemetryTarget({
      targets: boundTargets,
      selectedKey: 'local-host',
      activeRunnerId: 'r-remote',
      canQueryLocalHost: true,
    });
    expect(pinnedBound?.isLocalHost).toBe(true);
    expect(pinnedBound?.deviceKey).toBe('r-local');

    const remoteMatch = resolveEffectiveHostTelemetryTarget({
      targets: boundTargets,
      selectedKey: 'r-remote',
      activeRunnerId: 'r-local',
      canQueryLocalHost: true,
    });
    expect(remoteMatch?.runnerId).toBe('r-remote');
  });
});

describe('ContextHostTelemetryCard local PC selection pinning', () => {
  it('keeps local PC pinned after /v1/desktop/osmat-runner/status resolves localRunnerId and after local runner unbinds while a remote runner is active', async () => {
    stubBrowserEnv();
    let resolveRunnerProbe: ((res: Response) => void) | null = null;
    const localSnap = makeSnap({ source: 'osmat-node', hostname: 'Local-Dev-PC', cpu: { model: 'Ryzen 9', logicalCores: 16, usagePct: 24 } });
    const remoteSnap = makeSnap({ source: 'agenthub-runner', hostname: 'Remote-Box', cpu: { model: 'Core i9', logicalCores: 24, usagePct: 77 } });
    let localFetches = 0;
    let remoteFetches = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/v1/desktop/osmat-runner/status')) {
          return await new Promise<Response>((resolve) => {
            resolveRunnerProbe = resolve;
          });
        }
        if (url.includes('/v1/desktop/system-status')) {
          localFetches += 1;
          return Response.json(localSnap);
        }
        if (url.includes('/v3/remote/runners/r-remote/system')) {
          remoteFetches += 1;
          return Response.json({ system: remoteSnap });
        }
        return Response.json({ ok: false }, { status: 404 });
      }),
    );

    const h = createHarness();
    activeHarnesses.push(h);
    harnessBox.current = h;

    let runners = [
      { id: 'r-local', deviceName: 'Local-Dev-PC', online: true },
      { id: 'r-remote', deviceName: 'Remote-Box', online: true },
    ];
    const activeRunner = { id: 'r-remote', deviceName: 'Remote-Box', online: true };
    const renderCard = () => {
      resetCursors(h);
      return ContextHostTelemetryCard({
        store: stubProductStore,
        agentHub: { runners, sessions: [], activeRunner } as unknown as AgentHubGlobalStore,
        remoteDesktop: stubRemoteDesktop,
      });
    };

    // Initial mount selects active remote runner.
    renderCard();
    await flush();
    const initialTree = renderCard();
    expect(remoteFetches).toBe(1);
    expect(collectText(initialTree)).toContain('77%');

    // User clicks local PC chip before probeLocalRunner resolves.
    const localChip = findButtonByText(initialTree, '本机电脑');
    expect(localChip?.onClick).toBeTypeOf('function');
    localChip?.onClick?.();
    renderCard();
    await flush();
    const localSelectedTree = renderCard();
    expect(localFetches).toBe(1);
    expect(collectText(localSelectedTree)).toContain('24%');
    expect(collectText(localSelectedTree)).toContain('osmat-node');

    // probeLocalRunner resolves localRunnerId = 'r-local'; local PC must stay selected without snapping back to r-remote.
    resolveRunnerProbe!(
      Response.json({
        runner: { running: true, deviceId: 'r-local', boundGateway: 'https://hub.example.test', remoteConnected: true },
      }),
    );
    await flush();
    const afterProbeTree = renderCard();
    expect(localFetches).toBe(1);
    expect(remoteFetches).toBe(1);
    expect(collectText(afterProbeTree)).toContain('24%');
    expect(collectText(afterProbeTree)).toContain('osmat-node');
    expect(findButtonByText(afterProbeTree, 'Local-Dev-PC')?.['aria-pressed']).toBe(true);
    expect(findButtonByText(afterProbeTree, 'Remote-Box')?.['aria-pressed']).toBe(false);

    // Clicking the now-bound local chip stores 'local-host'; if local runner later unbinds, selection stays on local PC.
    findButtonByText(afterProbeTree, 'Local-Dev-PC')?.onClick?.();
    runners = [{ id: 'r-remote', deviceName: 'Remote-Box', online: true }];
    renderCard();
    await flush();
    const afterUnbindTree = renderCard();
    expect(remoteFetches).toBe(1);
    expect(collectText(afterUnbindTree)).toContain('24%');
    expect(collectText(afterUnbindTree)).toContain('osmat-node');
    expect(findButtonByText(afterUnbindTree, 'Remote-Box')?.['aria-pressed']).toBe(false);

    // Unmounting stops further requests.
    const fetchesBeforeUnmount = localFetches + remoteFetches;
    unmountHarness(activeHarnesses.pop()!);
    await flush();
    expect(localFetches + remoteFetches).toBe(fetchesBeforeUnmount);
  });

  it('keeps local PC pinned when Tauri getDesktopOsmatRunnerStatus resolves localRunnerId while a remote runner is active', async () => {
    stubBrowserEnv();
    tauriMock.isTauri = true;
    let resolveTauriProbe: ((status: { running: boolean; deviceId: string; boundGateway: string; remoteConnected: boolean }) => void) | null = null;
    tauriMock.getRunnerStatus.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveTauriProbe = resolve;
        }),
    );

    const localSnap = makeSnap({ source: 'osmat-win-driver', hostname: 'Tauri-PC', cpu: { model: 'Ryzen 9', logicalCores: 16, usagePct: 19 } });
    const remoteSnap = makeSnap({ source: 'agenthub-runner', hostname: 'Remote-Box', cpu: { model: 'Core i9', logicalCores: 24, usagePct: 68 } });
    let remoteFetches = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/v1/desktop/system-status')) return Response.json(localSnap);
        if (url.includes('/v3/remote/runners/r-remote/system')) {
          remoteFetches += 1;
          return Response.json({ system: remoteSnap });
        }
        return Response.json({ ok: false }, { status: 404 });
      }),
    );

    const h = createHarness();
    activeHarnesses.push(h);
    harnessBox.current = h;

    const runners = [
      { id: 'r-local', deviceName: 'Tauri-PC', online: true },
      { id: 'r-remote', deviceName: 'Remote-Box', online: true },
    ];
    const renderCard = () => {
      resetCursors(h);
      return ContextHostTelemetryCard({
        store: stubProductStore,
        agentHub: { runners, sessions: [], activeRunner: runners[1] } as unknown as AgentHubGlobalStore,
        remoteDesktop: stubRemoteDesktop,
      });
    };

    renderCard();
    await flush();
    const initialTree = renderCard();
    expect(remoteFetches).toBe(1);

    findButtonByText(initialTree, '本机电脑')?.onClick?.();
    renderCard();
    await flush();

    resolveTauriProbe!({
      running: true,
      deviceId: 'r-local',
      boundGateway: 'https://hub.example.test',
      remoteConnected: true,
    });
    await flush();
    const afterTauriTree = renderCard();
    expect(remoteFetches).toBe(1);
    expect(collectText(afterTauriTree)).toContain('19%');
    expect(collectText(afterTauriTree)).toContain('osmat-win-driver');
    expect(findButtonByText(afterTauriTree, 'Tauri-PC')?.['aria-pressed']).toBe(true);
  });
});

describe('formatTelemetryError and useHostTelemetry manual retry on offline-cached workstations', () => {
  it('surfaces HTTP 401, 403, 429, 502, 500, 504, and non-offline 503 errors on manual retry in EN and ZH', async () => {
    stubBrowserEnv();

    const cases: Array<{
      name: string;
      response: () => Response;
      enExpected: string;
      zhExpected: string;
    }> = [
      {
        name: '401 with serverMessage',
        response: () => Response.json({ ok: false, error: 'unauthorized', message: 'Session expired' }, { status: 401 }),
        enExpected: 'Session expired',
        zhExpected: 'Session expired',
      },
      {
        name: '401 empty body',
        response: () => new Response('', { status: 401 }),
        enExpected: 'Telemetry request failed (HTTP 401)',
        zhExpected: '查询失败 (HTTP 401)',
      },
      {
        name: '403 with errorCode',
        response: () => Response.json({ ok: false, error: 'forbidden_workspace' }, { status: 403 }),
        enExpected: 'forbidden_workspace',
        zhExpected: 'forbidden_workspace',
      },
      {
        name: '429 with serverMessage',
        response: () => Response.json({ ok: false, error: 'rate_limited', message: 'Too many requests' }, { status: 429 }),
        enExpected: 'Too many requests',
        zhExpected: 'Too many requests',
      },
      {
        name: '502 empty body',
        response: () => new Response('', { status: 502 }),
        enExpected: 'Telemetry request failed (HTTP 502)',
        zhExpected: '查询失败 (HTTP 502)',
      },
      {
        name: '500 empty body',
        response: () => new Response('', { status: 500 }),
        enExpected: 'Telemetry request failed (HTTP 500)',
        zhExpected: '查询失败 (HTTP 500)',
      },
      {
        name: '504 empty body',
        response: () => new Response('', { status: 504 }),
        enExpected: 'Telemetry request failed (HTTP 504)',
        zhExpected: '查询失败 (HTTP 504)',
      },
      {
        name: '503 non-offline serverMessage',
        response: () => Response.json({ ok: false, error: 'gateway_overloaded', message: 'Gateway overloaded' }, { status: 503 }),
        enExpected: 'Gateway overloaded',
        zhExpected: 'Gateway overloaded',
      },
      {
        name: '503 non-offline errorCode',
        response: () => Response.json({ ok: false, error: 'upstream_maintenance' }, { status: 503 }),
        enExpected: 'upstream_maintenance',
        zhExpected: 'upstream_maintenance',
      },
    ];

    const runHook = (h: HookHarness, opts: UseHostTelemetryOptions) => {
      harnessBox.current = h;
      resetCursors(h);
      return useHostTelemetry(opts);
    };

    for (const tc of cases) {
      vi.stubGlobal('fetch', vi.fn(async () => tc.response()));

      const hEn = createHarness();
      activeHarnesses.push(hEn);
      const enOpts: UseHostTelemetryOptions = {
        enabled: true,
        deviceKey: `r-en-${tc.name}`,
        runnerId: `r-en-${tc.name}`,
        isLocalHost: false,
        online: false,
        isEn: true,
      };
      const enPaused = runHook(hEn, enOpts);
      await flush();
      await enPaused.refresh(true);
      const enAfter = runHook(hEn, enOpts);
      expect(enAfter.errorMsg, `${tc.name} (en)`).toBe(tc.enExpected);
      expect(hasCjk(enAfter.errorMsg), `${tc.name} (en) must not contain CJK`).toBe(false);

      const hZh = createHarness();
      activeHarnesses.push(hZh);
      const zhOpts: UseHostTelemetryOptions = {
        enabled: true,
        deviceKey: `r-zh-${tc.name}`,
        runnerId: `r-zh-${tc.name}`,
        isLocalHost: false,
        online: false,
        isEn: false,
      };
      const zhPaused = runHook(hZh, zhOpts);
      await flush();
      await zhPaused.refresh(true);
      const zhAfter = runHook(hZh, zhOpts);
      expect(zhAfter.errorMsg, `${tc.name} (zh)`).toBe(tc.zhExpected);
    }
  });

  it('preserves offline guidance for network errors, runner_offline (case-insensitive), missing errorKind, and empty-body 503', () => {
    const offlineCases: Array<{ name: string; res: FetchDeviceTelemetryResult }> = [
      {
        name: 'network error',
        res: { ok: false, snapshot: null, errorKind: 'network', error: 'Failed to fetch' },
      },
      {
        name: 'missing errorKind',
        res: { ok: false, snapshot: null },
      },
      {
        name: 'runner_offline lowercase',
        res: { ok: false, snapshot: null, errorKind: 'http', httpStatus: 503, errorCode: 'runner_offline' },
      },
      {
        name: 'RUNNER_OFFLINE uppercase with serverMessage',
        res: { ok: false, snapshot: null, errorKind: 'http', httpStatus: 503, errorCode: 'RUNNER_OFFLINE', serverMessage: 'Runner disconnected' },
      },
      {
        name: 'empty-body 503',
        res: { ok: false, snapshot: null, errorKind: 'http', httpStatus: 503 },
      },
    ];

    for (const tc of offlineCases) {
      const enDefault = formatTelemetryError(tc.res, { isLocalHost: false, isEn: true, online: false });
      expect(enDefault, `${tc.name} (en)`).toContain('Workstation is offline');
      expect(hasCjk(enDefault), `${tc.name} (en) must not contain CJK`).toBe(false);

      const zhDefault = formatTelemetryError(tc.res, { isLocalHost: false, isEn: false, online: false });
      expect(zhDefault, `${tc.name} (zh)`).toContain('该工作站当前离线');

      const custom = formatTelemetryError(tc.res, {
        isLocalHost: false,
        isEn: true,
        online: false,
        offlineMessage: 'Custom offline guidance',
      });
      expect(custom, `${tc.name} (custom)`).toBe('Custom offline guidance');
    }
  });
});
