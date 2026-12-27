/**
 * Behavioral Regression Suite for Remote Desktop Live Disambiguator Resolution (`remote-desktop-disambiguator.test.ts`):
 * - `RemoteDesktopOverlayHost` resolves `activeDesktopTarget` live via `resolveLiveDeviceDetailTarget`
 *   and passes updated `deviceName`/`disambiguator` to `RemoteDesktopStage` with a stable `deviceKey` key.
 * - `RemoteDesktopStage` & `RemoteDesktopTopbar` render disambiguators across EN/ZH locales,
 *   local-host disambiguators (`Local`/`本机`), and focused single-window titles without redundant labels.
 * Author: Tanner
 */
import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

const { localeRef } = vi.hoisted(() => ({ localeRef: { current: 'en' as 'en' | 'zh' } }));

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useMemo: <T,>(factory: () => T) => factory(),
  };
});

vi.mock('../src/i18n/messages', () => ({
  useI18n: () => ({ locale: localeRef.current }),
}));

vi.mock('../src/styles/device-remote.css', () => ({}));

import { DeviceDetailSheet } from '../src/components/DeviceDetailSheet';
import { RemoteDesktopOverlayHost, resolveLiveDeviceDetailTarget } from '../src/components/RemoteDesktopOverlayHost';
import { RemoteDesktopStage } from '../src/components/RemoteDesktopStage';
import { RemoteDesktopTopbar } from '../src/components/RemoteDesktopStageChrome';
import { formatDeviceTargetLabel } from '../src/lib/agenthubRunnerLabels';
import type { ActiveDeviceDetailTarget, RemoteDesktopStore } from '../src/state/useRemoteDesktopStore';

function findElementByKey(node: ReactNode, key: string): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findElementByKey(item, key);
      if (found) return found;
    }
    return null;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.key === key) return el;
  return findElementByKey(el.props?.children as ReactNode, key);
}

function findElementByProp(node: ReactNode, propName: string): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findElementByProp(item, propName);
      if (found) return found;
    }
    return null;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.props && propName in el.props) return el;
  return findElementByProp(el.props?.children as ReactNode, propName);
}

function makeStore(
  activeDesktopTarget: ActiveDeviceDetailTarget | null,
  overrides?: Partial<RemoteDesktopStore>,
): RemoteDesktopStore {
  return {
    detailTarget: null,
    activeDesktopTarget,
    openDeviceDetail: () => {},
    closeDeviceDetail: () => {},
    openRemoteDesktop: () => {},
    closeRemoteDesktop: () => {},
    dismissAllOverlays: () => {},
    ...overrides,
  };
}

describe('Remote desktop live disambiguator resolution and formatting', () => {
  it('resolves activeDesktopTarget live in RemoteDesktopOverlayHost with stable key when duplicate runners exist or join mid-session', () => {
    localeRef.current = 'en';
    const rawTarget: ActiveDeviceDetailTarget = {
      deviceKey: 'runner-bbb222',
      deviceName: 'Studio PC',
      runnerId: 'runner-bbb222',
      online: true,
      runningTaskCount: 0,
    };

    const soloTree = RemoteDesktopOverlayHost({
      remoteDesktop: makeStore(rawTarget),
      agentHub: {
        runners: [{ id: 'runner-bbb222', deviceName: 'Studio PC', online: true } as never],
        sessions: [],
        lastSyncedAt: 1000,
        loading: false,
      },
      isMobile: false,
      onToast: () => {},
      onViewTasks: () => {},
    });
    const soloStage = findElementByKey(soloTree, 'runner-bbb222');
    expect(soloStage).not.toBeNull();
    expect(soloStage!.key).toBe('runner-bbb222');
    expect((soloStage!.props.target as ActiveDeviceDetailTarget).disambiguator).toBeUndefined();

    // A second runner with the same name joins mid-session; key stays stable and disambiguator appears live
    const dupTree = RemoteDesktopOverlayHost({
      remoteDesktop: makeStore(rawTarget),
      agentHub: {
        runners: [
          { id: 'runner-aaa111', deviceName: 'Studio PC', online: true } as never,
          { id: 'runner-bbb222', deviceName: 'Studio PC', online: true } as never,
        ],
        sessions: [],
        lastSyncedAt: 2000,
        loading: false,
      },
      isMobile: false,
      onToast: () => {},
      onViewTasks: () => {},
    });
    const dupStage = findElementByKey(dupTree, 'runner-bbb222');
    expect(dupStage).not.toBeNull();
    expect(dupStage!.key).toBe('runner-bbb222');
    expect((dupStage!.props.target as ActiveDeviceDetailTarget)).toMatchObject({
      deviceKey: 'runner-bbb222',
      deviceName: 'Studio PC',
      disambiguator: 'bbb222',
    });

    // Local-host runner colliding with a remote runner of the same name gets Local / 本机
    const localTarget: ActiveDeviceDetailTarget = {
      deviceKey: 'local-host',
      deviceName: 'Studio PC',
      runnerId: 'runner-local1',
      isLocalHost: true,
      online: true,
      runningTaskCount: 0,
    };
    const localEnTree = RemoteDesktopOverlayHost({
      remoteDesktop: makeStore(localTarget),
      agentHub: {
        runners: [
          { id: 'runner-local1', deviceName: 'Studio PC', online: true, localDirect: true } as never,
          { id: 'runner-bbb222', deviceName: 'Studio PC', online: true } as never,
        ],
        sessions: [],
        lastSyncedAt: 3000,
        loading: false,
      },
      isMobile: false,
      onToast: () => {},
      onViewTasks: () => {},
    });
    const localEnStage = findElementByKey(localEnTree, 'local-host');
    expect((localEnStage!.props.target as ActiveDeviceDetailTarget).disambiguator).toBe('Local');

    localeRef.current = 'zh';
    const localZhTree = RemoteDesktopOverlayHost({
      remoteDesktop: makeStore(localTarget),
      agentHub: {
        runners: [
          { id: 'runner-local1', deviceName: 'Studio PC', online: true, localDirect: true } as never,
          { id: 'runner-bbb222', deviceName: 'Studio PC', online: true } as never,
        ],
        sessions: [],
        lastSyncedAt: 3000,
        loading: false,
      },
      isMobile: false,
      onToast: () => {},
      onViewTasks: () => {},
    });
    const localZhStage = findElementByKey(localZhTree, 'local-host');
    expect((localZhStage!.props.target as ActiveDeviceDetailTarget).disambiguator).toBe('本机');
  });

  it('formats device labels and preserves single-window disambiguator without redundant labels', () => {
    expect(formatDeviceTargetLabel({ deviceName: 'Studio PC', disambiguator: 'bbb222' })).toBe('Studio PC (bbb222)');
    expect(formatDeviceTargetLabel({ deviceName: 'Studio PC', disambiguator: 'Local' })).toBe('Studio PC (Local)');
    expect(formatDeviceTargetLabel({ deviceName: 'Studio PC', disambiguator: '本机' })).toBe('Studio PC (本机)');
    expect(formatDeviceTargetLabel({ deviceName: 'Studio PC', disambiguator: '  ' })).toBe('Studio PC');

    const baseTopbarProps = {
      linkBadgeText: 'Public · Runner Tunnel · HD',
      connected: true,
      isMobile: false,
      quality: 'hd' as const,
      isEn: true,
      onToggleWindows: () => {},
      onFullScreen: () => {},
      onToggleQuality: () => {},
      onSendShortcut: () => {},
      onSyncClipboard: () => {},
      onClose: () => {},
    };

    // Full desktop with disambiguator already in activeTitle: no duplicate badge
    const fullDesktopHtml = renderToStaticMarkup(
      createElement(RemoteDesktopTopbar, {
        ...baseTopbarProps,
        activeTitle: 'Studio PC (bbb222) · Full Desktop',
        hostLabel: 'Studio PC (bbb222)',
        disambiguator: 'bbb222',
      }),
    );
    expect(fullDesktopHtml).toContain('title="Studio PC (bbb222) · Full Desktop"');
    expect(fullDesktopHtml).not.toContain('>bbb222<');

    // Focused single window with disambiguator: preserves host identity in tooltip/aria-label and badge
    const singleWindowHtml = renderToStaticMarkup(
      createElement(RemoteDesktopTopbar, {
        ...baseTopbarProps,
        activeTitle: 'Visual Studio Code',
        hostLabel: 'Studio PC (Local)',
        disambiguator: 'Local',
      }),
    );
    expect(singleWindowHtml).toContain('title="Studio PC (Local) · Visual Studio Code"');
    expect(singleWindowHtml).toContain('aria-label="Studio PC (Local) · Visual Studio Code"');
    expect(singleWindowHtml).toContain('>Local<');

    // RemoteDesktopStage with no disambiguator renders clean bare deviceName
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
    try {
      const soloStageHtml = renderToStaticMarkup(
        createElement(RemoteDesktopStage, {
          target: {
            deviceKey: 'runner-solo',
            deviceName: 'Studio PC',
            runnerId: 'runner-solo',
            online: true,
            runningTaskCount: 0,
          },
          isMobile: false,
          isEn: true,
          onClose: () => {},
          onToast: () => {},
        }),
      );
      expect(soloStageHtml).toContain('aria-label="Studio PC Remote Control"');
      expect(soloStageHtml).toContain('Studio PC · Full Desktop');
      expect(soloStageHtml).toContain('Studio PC · Remote Control');
      expect(soloStageHtml).not.toContain('Studio PC (');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('preserves remote runner disambiguator when an unbound local host shares the same name', () => {
    const remoteTarget: ActiveDeviceDetailTarget = {
      deviceKey: 'runner-a-123456',
      deviceName: 'Studio PC',
      disambiguator: '123456',
      runnerId: 'runner-a-123456',
      online: true,
      runningTaskCount: 0,
    };
    const singleRemoteHub = {
      runners: [{ id: 'runner-a-123456', deviceName: 'Studio PC', online: true } as never],
      sessions: [],
      lastSyncedAt: 1000,
      loading: false,
    };

    // Unbound local host collides with remote runner in both EN and ZH locales
    const resolvedEn = resolveLiveDeviceDetailTarget(remoteTarget, singleRemoteHub, true, '  Studio PC  ');
    expect(resolvedEn?.disambiguator).toBe('123456');
    const resolvedZh = resolveLiveDeviceDetailTarget(remoteTarget, singleRemoteHub, false, 'Studio PC');
    expect(resolvedZh?.disambiguator).toBe('123456');

    // Remote workstation renames to a unique name mid-session: disambiguator clears automatically
    const renamed = resolveLiveDeviceDetailTarget(
      remoteTarget,
      {
        ...singleRemoteHub,
        runners: [{ id: 'runner-a-123456', deviceName: 'Lab PC', online: true } as never],
      },
      true,
      'Studio PC',
    );
    expect(renamed?.deviceName).toBe('Lab PC');
    expect(renamed?.disambiguator).toBeUndefined();

    // Absent or blank localHostname preserves existing solo-runner behavior
    expect(resolveLiveDeviceDetailTarget(remoteTarget, singleRemoteHub, true)?.disambiguator).toBeUndefined();
    expect(resolveLiveDeviceDetailTarget(remoteTarget, singleRemoteHub, true, '   ')?.disambiguator).toBeUndefined();

    // Bound localDirect runner present: do not inject a duplicate synthetic local-host entry
    const boundDifferentName = resolveLiveDeviceDetailTarget(
      remoteTarget,
      {
        ...singleRemoteHub,
        runners: [
          { id: 'runner-local-999999', deviceName: 'Workstation B', online: true, localDirect: true } as never,
          { id: 'runner-a-123456', deviceName: 'Studio PC', online: true } as never,
        ],
      },
      true,
      'Studio PC',
    );
    expect(boundDifferentName?.disambiguator).toBeUndefined();

    // detailTarget.isLocalHost === true matched in runners without localDirect flag: do not self-collide
    const localSelfTarget: ActiveDeviceDetailTarget = {
      deviceKey: 'runner-self-654321',
      deviceName: 'Studio PC',
      runnerId: 'runner-self-654321',
      isLocalHost: true,
      online: true,
      runningTaskCount: 0,
    };
    const resolvedLocalSelf = resolveLiveDeviceDetailTarget(
      localSelfTarget,
      {
        runners: [{ id: 'runner-self-654321', deviceName: 'Studio PC', online: true } as never],
        sessions: [],
        lastSyncedAt: 1000,
        loading: false,
      },
      true,
      'Studio PC',
    );
    expect(resolvedLocalSelf?.disambiguator).toBeUndefined();
  });

  it('propagates remoteDesktop.localHostname to both DeviceDetailSheet and RemoteDesktopStage in EN and ZH locales', () => {
    const remoteTarget: ActiveDeviceDetailTarget = {
      deviceKey: 'runner-a-123456',
      deviceName: 'Studio PC',
      disambiguator: '123456',
      runnerId: 'runner-a-123456',
      online: true,
      runningTaskCount: 0,
    };
    const agentHub = {
      runners: [{ id: 'runner-a-123456', deviceName: 'Studio PC', online: true } as never],
      sessions: [],
      lastSyncedAt: 1000,
      loading: false,
    };

    for (const locale of ['en', 'zh'] as const) {
      localeRef.current = locale;
      const store = makeStore(remoteTarget, {
        detailTarget: remoteTarget,
        localHostname: 'Studio PC',
      });
      const tree = RemoteDesktopOverlayHost({
        remoteDesktop: store,
        agentHub,
        isMobile: false,
        onToast: () => {},
        onViewTasks: () => {},
      });

      const detailSheetEl = findElementByProp(tree, 'onViewTasks');
      expect(detailSheetEl).not.toBeNull();
      const resolvedDetailTarget = detailSheetEl!.props.target as ActiveDeviceDetailTarget;
      expect(resolvedDetailTarget).toMatchObject({
        deviceKey: 'runner-a-123456',
        deviceName: 'Studio PC',
        disambiguator: '123456',
      });

      const stageEl = findElementByKey(tree, 'runner-a-123456');
      expect(stageEl).not.toBeNull();
      expect(stageEl!.key).toBe('runner-a-123456');
      const resolvedStageTarget = stageEl!.props.target as ActiveDeviceDetailTarget;
      expect(resolvedStageTarget).toMatchObject({
        deviceKey: 'runner-a-123456',
        deviceName: 'Studio PC',
        disambiguator: '123456',
      });

      const detailHtml = renderToStaticMarkup(
        createElement(DeviceDetailSheet, {
          target: resolvedDetailTarget,
          remoteDesktop: store,
          isEn: locale === 'en',
          onClose: () => {},
          onToast: () => {},
          onViewTasks: () => {},
        }),
      );
      expect(detailHtml).toContain('>Studio PC<');
      expect(detailHtml).toContain('>123456<');

      vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
      try {
        const stageHtml = renderToStaticMarkup(
          createElement(RemoteDesktopStage, {
            target: resolvedStageTarget,
            isMobile: false,
            isEn: locale === 'en',
            onClose: () => {},
            onToast: () => {},
          }),
        );
        expect(stageHtml).toContain('Studio PC (123456)');
      } finally {
        vi.unstubAllGlobals();
      }
    }
  });
});
