/**
 * Regression tests for deriving local host telemetry online status from live snapshots
 * while keeping Remote Control strictly gated on runner `online` status (`local-host-telemetry-status.test.ts`).
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeviceSystemSnapshot } from '@osmat/protocol';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { ActiveDeviceDetailTarget, RemoteDesktopStore } from '../src/state/useRemoteDesktopStore';
import type { OsmatProductStore } from '../src/types/product';

const mockState = vi.hoisted(() => ({
  locale: 'zh' as 'zh' | 'en',
  snapshot: null as DeviceSystemSnapshot | null,
}));

vi.mock('../src/i18n/messages', () => ({
  useI18n: () => ({ locale: mockState.locale }),
}));

vi.mock('../src/state/useHostTelemetry', () => ({
  useHostTelemetry: () => ({
    snapshot: mockState.snapshot,
    receivedAtMs: mockState.snapshot ? Date.now() : null,
    loading: false,
    errorMsg: '',
    isStale: false,
    showStale: false,
    refresh: vi.fn(async () => {}),
  }),
}));

import { resolveHostTelemetryOnline } from '../src/components/contextHostTelemetryHelpers';
import { ContextHostTelemetryCard } from '../src/components/ContextHostTelemetryCard';
import { DeviceDetailSheet } from '../src/components/DeviceDetailSheet';

function makeSnapshot(overrides: Partial<DeviceSystemSnapshot> = {}): DeviceSystemSnapshot {
  return {
    ok: true,
    source: 'osmat-node',
    hostname: 'Local-Workstation',
    osName: 'Windows',
    osVersion: '11',
    arch: 'x64',
    activityState: 'active',
    idleSeconds: 0,
    power: { source: 'ac', batteryPct: null, charging: null },
    cpu: { model: 'Synthetic CPU 16-Core', logicalCores: 16, usagePct: 24 },
    memory: { totalBytes: 32 * 1024 ** 3, availableBytes: 16 * 1024 ** 3, usedBytes: 16 * 1024 ** 3, usedPct: 50 },
    disk: { mount: 'C:\\', totalBytes: 512 * 1024 ** 3, freeBytes: 256 * 1024 ** 3, usedBytes: 256 * 1024 ** 3, usedPct: 50 },
    version: { component: 'osmat-server', currentVersion: '2.11.7', latestVersion: '2.11.7', upToDate: true },
    sampledAt: '2026-12-28T12:00:00Z',
    ...overrides,
  };
}

function makeProductStore(connectionMode: OsmatProductStore['connectionMode'] = 'local-node'): OsmatProductStore {
  return {
    connectionMode,
    hostCapabilities: { platform: 'windows' },
    settings: { agentHubAuthFingerprint: '', agentHubBaseUrl: '' },
    pushToast: vi.fn(),
    openContextSidebar: vi.fn(),
  } as unknown as OsmatProductStore;
}

const stubRemoteDesktop = {
  detailTarget: null,
  activeDesktopTarget: null,
  openDeviceDetail: vi.fn(),
  closeDeviceDetail: vi.fn(),
  openRemoteDesktop: vi.fn(),
  closeRemoteDesktop: vi.fn(),
  dismissAllOverlays: vi.fn(),
  setLocalHostname: vi.fn(),
} as unknown as RemoteDesktopStore;

afterEach(() => {
  mockState.locale = 'zh';
  mockState.snapshot = null;
});

describe('resolveHostTelemetryOnline', () => {
  it('derives online status from live snapshot only for local hosts', () => {
    const snap = makeSnapshot();
    expect(resolveHostTelemetryOnline({ isLocalHost: true, online: false }, snap)).toBe(true);
    expect(resolveHostTelemetryOnline({ isLocalHost: true, online: false }, null)).toBe(false);
    expect(resolveHostTelemetryOnline({ isLocalHost: false, online: false }, snap)).toBe(false);
    expect(resolveHostTelemetryOnline({ isLocalHost: false, online: true }, null)).toBe(true);
    expect(resolveHostTelemetryOnline(null, snap)).toBe(false);
    expect(resolveHostTelemetryOnline(undefined, snap)).toBe(false);
  });
});

describe('ContextHostTelemetryCard local host telemetry status', () => {
  const agentHubWithOfflineLocal = {
    runners: [
      { id: 'runner-local-1', deviceName: 'Local-Workstation', online: false, localDirect: true },
      { id: 'runner-remote-2', deviceName: 'Remote-Box', online: false },
    ],
    sessions: [],
    activeRunner: null,
  } as unknown as AgentHubGlobalStore;

  it('shows live activity and online dots for local host with offline runner and active snapshot', () => {
    mockState.snapshot = makeSnapshot();

    mockState.locale = 'zh';
    const zhHtml = renderToStaticMarkup(
      createElement(ContextHostTelemetryCard, {
        store: makeProductStore('local-node'),
        agentHub: agentHubWithOfflineLocal,
        remoteDesktop: stubRemoteDesktop,
      }),
    );
    expect(zhHtml).toContain('24%');
    expect(zhHtml).toContain('<span class="ctx-host-badge">使用中</span>');
    expect(zhHtml).not.toContain('<span class="ctx-host-badge">离线</span>');
    expect(zhHtml.match(/class="remote-status-dot online"/g)).toHaveLength(2);

    mockState.locale = 'en';
    const enHtml = renderToStaticMarkup(
      createElement(ContextHostTelemetryCard, {
        store: makeProductStore('local-node'),
        agentHub: agentHubWithOfflineLocal,
        remoteDesktop: stubRemoteDesktop,
      }),
    );
    expect(enHtml).toContain('<span class="ctx-host-badge">Active</span>');
    expect(enHtml).not.toContain('<span class="ctx-host-badge">Offline</span>');
    expect(enHtml.match(/class="remote-status-dot online"/g)).toHaveLength(2);
  });

  it('does not show false online dot or remote-offline error when local host snapshot is null', () => {
    mockState.snapshot = null;

    mockState.locale = 'zh';
    const zhHtml = renderToStaticMarkup(
      createElement(ContextHostTelemetryCard, {
        store: makeProductStore('local-node'),
        agentHub: agentHubWithOfflineLocal,
        remoteDesktop: stubRemoteDesktop,
      }),
    );
    expect(zhHtml).toContain('<span class="ctx-host-badge">离线</span>');
    expect(zhHtml).not.toContain('remote-status-dot online');
    expect(zhHtml).toContain('点击重试即可读取电脑实时 CPU / 内存 / 磁盘信息。');
    expect(zhHtml).not.toContain('该工作站当前离线');
    expect(zhHtml).not.toContain('role="alert"');

    mockState.locale = 'en';
    const enHtml = renderToStaticMarkup(
      createElement(ContextHostTelemetryCard, {
        store: makeProductStore('local-node'),
        agentHub: agentHubWithOfflineLocal,
        remoteDesktop: stubRemoteDesktop,
      }),
    );
    expect(enHtml).toContain('<span class="ctx-host-badge">Offline</span>');
    expect(enHtml).not.toContain('remote-status-dot online');
    expect(enHtml).toContain('Click retry to read live hardware metrics.');
    expect(enHtml).not.toContain('Workstation is offline.');
  });

  it('keeps offline badge, dot, and disabled Remote Control for offline remote host', () => {
    mockState.snapshot = makeSnapshot({ source: 'agenthub-runner', hostname: 'Remote-Box' });
    const remoteOnlyHub = {
      runners: [{ id: 'runner-remote-2', deviceName: 'Remote-Box', online: false }],
      sessions: [],
      activeRunner: null,
    } as unknown as AgentHubGlobalStore;

    mockState.locale = 'zh';
    const zhHtml = renderToStaticMarkup(
      createElement(ContextHostTelemetryCard, {
        store: makeProductStore('platform-gateway'),
        agentHub: remoteOnlyHub,
        remoteDesktop: stubRemoteDesktop,
      }),
    );
    expect(zhHtml).toContain('<span class="ctx-host-badge">离线</span>');
    expect(zhHtml).not.toContain('remote-status-dot online');
    expect(zhHtml).toMatch(/<button[^>]*class="btn btn-compact btn-primary ctx-host-rd-btn"[^>]*disabled=""/);

    mockState.locale = 'en';
    const enHtml = renderToStaticMarkup(
      createElement(ContextHostTelemetryCard, {
        store: makeProductStore('platform-gateway'),
        agentHub: remoteOnlyHub,
        remoteDesktop: stubRemoteDesktop,
      }),
    );
    expect(enHtml).toContain('<span class="ctx-host-badge">Offline</span>');
    expect(enHtml).not.toContain('remote-status-dot online');
    expect(enHtml).toMatch(/<button[^>]*class="btn btn-compact btn-primary ctx-host-rd-btn"[^>]*disabled=""/);
  });
});

describe('DeviceDetailSheet local host telemetry status & Remote Control gating', () => {
  const localOfflineTarget: ActiveDeviceDetailTarget = {
    deviceKey: 'runner-local-1',
    deviceName: 'Local-Workstation',
    runnerId: 'runner-local-1',
    isLocalHost: true,
    online: false,
    runningTaskCount: 0,
  };

  const remoteOfflineTarget: ActiveDeviceDetailTarget = {
    deviceKey: 'runner-remote-2',
    deviceName: 'Remote-Box',
    runnerId: 'runner-remote-2',
    isLocalHost: false,
    online: false,
    runningTaskCount: 0,
  };

  it('renders live activity and online dot for local host with live snapshot while keeping Remote Control disabled with runner-offline copy', () => {
    mockState.snapshot = makeSnapshot();

    const zhHtml = renderToStaticMarkup(
      createElement(DeviceDetailSheet, {
        target: localOfflineTarget,
        remoteDesktop: stubRemoteDesktop,
        isEn: false,
        onClose: () => {},
        onViewTasks: () => {},
        onToast: () => {},
      }),
    );
    expect(zhHtml).toContain('dev-detail-avatar-dot is-online');
    expect(zhHtml).toContain('正在使用');
    expect(zhHtml).not.toContain('<span>离线</span>');
    expect(zhHtml).toMatch(/<button[^>]*class="dev-detail-cta is-secondary"[^>]*disabled=""/);
    expect(zhHtml).toContain('远端通道离线');
    expect(zhHtml).not.toContain('工作站当前离线');

    const enHtml = renderToStaticMarkup(
      createElement(DeviceDetailSheet, {
        target: localOfflineTarget,
        remoteDesktop: stubRemoteDesktop,
        isEn: true,
        onClose: () => {},
        onViewTasks: () => {},
        onToast: () => {},
      }),
    );
    expect(enHtml).toContain('dev-detail-avatar-dot is-online');
    expect(enHtml).toContain('In Use');
    expect(enHtml).not.toContain('<span>Offline</span>');
    expect(enHtml).toMatch(/<button[^>]*class="dev-detail-cta is-secondary"[^>]*disabled=""/);
    expect(enHtml).toContain('Runner Offline');
  });

  it('omits online dot for local host with online: false and null snapshot', () => {
    mockState.snapshot = null;

    const zhHtml = renderToStaticMarkup(
      createElement(DeviceDetailSheet, {
        target: localOfflineTarget,
        remoteDesktop: stubRemoteDesktop,
        isEn: false,
        onClose: () => {},
        onViewTasks: () => {},
        onToast: () => {},
      }),
    );
    expect(zhHtml).not.toContain('dev-detail-avatar-dot is-online');
    expect(zhHtml).toContain('<span>离线</span>');
    expect(zhHtml).toContain('远端通道离线');
    expect(zhHtml).toMatch(/<button[^>]*class="dev-detail-cta is-secondary"[^>]*disabled=""/);
  });

  it('keeps offline label, no online dot, and disabled Remote Control for remote host with online: false', () => {
    mockState.snapshot = makeSnapshot({ source: 'agenthub-runner', hostname: 'Remote-Box' });

    const zhHtml = renderToStaticMarkup(
      createElement(DeviceDetailSheet, {
        target: remoteOfflineTarget,
        remoteDesktop: stubRemoteDesktop,
        isEn: false,
        onClose: () => {},
        onViewTasks: () => {},
        onToast: () => {},
      }),
    );
    expect(zhHtml).not.toContain('dev-detail-avatar-dot is-online');
    expect(zhHtml).toContain('<span>离线</span>');
    expect(zhHtml).toContain('工作站当前离线');
    expect(zhHtml).toMatch(/<button[^>]*class="dev-detail-cta is-secondary"[^>]*disabled=""/);

    const enHtml = renderToStaticMarkup(
      createElement(DeviceDetailSheet, {
        target: remoteOfflineTarget,
        remoteDesktop: stubRemoteDesktop,
        isEn: true,
        onClose: () => {},
        onViewTasks: () => {},
        onToast: () => {},
      }),
    );
    expect(enHtml).not.toContain('dev-detail-avatar-dot is-online');
    expect(enHtml).toContain('<span>Offline</span>');
    expect(enHtml).toContain('Runner Offline');
    expect(enHtml).toMatch(/<button[^>]*class="dev-detail-cta is-secondary"[^>]*disabled=""/);
  });
});
