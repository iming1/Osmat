/**
 * Regression test for `DeviceDetailSheet` version row label localization (`device-detail-version-i18n.test.ts`).
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeviceSystemSnapshot } from '@osmat/protocol';
import type { ActiveDeviceDetailTarget, RemoteDesktopStore } from '../src/state/useRemoteDesktopStore';

const mockTelemetryState = vi.hoisted(() => ({
  snapshot: null as DeviceSystemSnapshot | null,
}));

vi.mock('../src/state/useHostTelemetry', () => ({
  useHostTelemetry: () => ({
    snapshot: mockTelemetryState.snapshot,
    receivedAtMs: mockTelemetryState.snapshot ? Date.now() : null,
    loading: false,
    errorMsg: '',
    isStale: false,
    showStale: false,
    refresh: vi.fn(async () => {}),
  }),
}));

import { DeviceDetailSheet } from '../src/components/DeviceDetailSheet';

function makeSnapshot(component: 'agenthub-runner' | 'osmat-server'): DeviceSystemSnapshot {
  return {
    ok: true,
    source: component === 'agenthub-runner' ? 'agenthub-runner' : 'osmat-node',
    hostname: 'Workstation-A',
    osName: 'Windows',
    osVersion: '11',
    arch: 'x64',
    activityState: 'active',
    idleSeconds: 0,
    power: { source: 'ac', batteryPct: null, charging: null },
    cpu: { model: 'Ryzen 9', logicalCores: 16, usagePct: 24 },
    memory: { totalBytes: 32 * 1024 ** 3, availableBytes: 16 * 1024 ** 3, usedBytes: 16 * 1024 ** 3, usedPct: 50 },
    disk: { mount: 'C:\\', totalBytes: 512 * 1024 ** 3, freeBytes: 256 * 1024 ** 3, usedBytes: 256 * 1024 ** 3, usedPct: 50 },
    version: { component, currentVersion: '2.11.7', latestVersion: '2.11.7', upToDate: true },
    sampledAt: '2026-12-26T12:00:00Z',
  };
}

const target: ActiveDeviceDetailTarget = {
  deviceKey: 'r-1',
  deviceName: 'Workstation-A',
  runnerId: 'r-1',
  online: true,
  isLocalHost: false,
  runningTaskCount: 0,
};

const remoteDesktop = {
  openRemoteDesktop: vi.fn(),
  openDeviceDetail: vi.fn(),
} as unknown as RemoteDesktopStore;

afterEach(() => {
  mockTelemetryState.snapshot = null;
});

describe('DeviceDetailSheet version row label i18n', () => {
  it('renders English version labels when isEn is true', () => {
    mockTelemetryState.snapshot = makeSnapshot('agenthub-runner');
    const runnerEn = renderToStaticMarkup(
      createElement(DeviceDetailSheet, {
        target,
        remoteDesktop,
        isEn: true,
        onClose: () => {},
        onViewTasks: () => {},
        onToast: () => {},
      }),
    );
    expect(runnerEn).toContain('osmat-runner version');
    expect(runnerEn).not.toContain('osmat-runner 版本');

    mockTelemetryState.snapshot = makeSnapshot('osmat-server');
    const osmatEn = renderToStaticMarkup(
      createElement(DeviceDetailSheet, {
        target: { ...target, isLocalHost: true },
        remoteDesktop,
        isEn: true,
        onClose: () => {},
        onViewTasks: () => {},
        onToast: () => {},
      }),
    );
    expect(osmatEn).toContain('Osmat version');
    expect(osmatEn).not.toContain('Osmat 版本');
  });

  it('keeps Chinese version labels when isEn is false', () => {
    mockTelemetryState.snapshot = makeSnapshot('agenthub-runner');
    const runnerZh = renderToStaticMarkup(
      createElement(DeviceDetailSheet, {
        target,
        remoteDesktop,
        isEn: false,
        onClose: () => {},
        onViewTasks: () => {},
        onToast: () => {},
      }),
    );
    expect(runnerZh).toContain('osmat-runner 版本');

    mockTelemetryState.snapshot = makeSnapshot('osmat-server');
    const osmatZh = renderToStaticMarkup(
      createElement(DeviceDetailSheet, {
        target: { ...target, isLocalHost: true },
        remoteDesktop,
        isEn: false,
        onClose: () => {},
        onViewTasks: () => {},
        onToast: () => {},
      }),
    );
    expect(osmatZh).toContain('Osmat 版本');
  });
});
