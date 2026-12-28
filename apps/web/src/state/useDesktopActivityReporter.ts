/**
 * Cross-Platform Desktop UI Activity Reporter (`useDesktopActivityReporter.ts`).
 * - Sends real, event-driven desktop UI focus/interaction signals from non-Android desktop clients
 *   to `POST /v1/desktop/presence` when connected to `server-hub`.
 * - Zero background polling timers -> zero idle network traffic.
 * Author: Tanner
 */
import { useEffect } from 'react';
import type { ConnectionRuntimeMode } from '../types/product';
import { registerPreReleaseFlushHandler } from '../utils/experienceContinuity';
import { isTauriDesktopHost } from '../utils/tauriHostBridge';
import { hasAndroidNotificationBridge } from './notificationsBridge';
import { fetchWithAndroidLoopbackAuth, resolveHubApiUrl } from './productApiClient';
import { getActiveConnectionInfo, subscribeActiveConnectionInfo } from './productBootstrapConn';

const ACTIVE_REPORT_THROTTLE_MS = 25_000;

export function isNonAndroidDesktopClient(): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false;
  if (hasAndroidNotificationBridge()) return false;
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(ua)) return false;
  return true;
}

export async function reportDesktopActivitySignal(params: {
  active: boolean;
  clientId: string;
  focused: boolean;
  visible: boolean;
  seq?: number;
  keepalive?: boolean;
  signal?: AbortSignal;
  url?: string;
}): Promise<boolean> {
  if (!isNonAndroidDesktopClient()) return false;
  try {
    const url = params.url ?? resolveHubApiUrl('/v1/desktop/presence');
    const res = await fetchWithAndroidLoopbackAuth(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        active: params.active,
        clientId: params.clientId,
        platform: isTauriDesktopHost() ? 'tauri-desktop' : 'desktop-web',
        focused: params.focused,
        visible: params.visible,
        ...(typeof params.seq === 'number' ? { seq: params.seq } : {}),
      }),
      ...(params.keepalive ? { keepalive: true } : {}),
      ...(params.signal ? { signal: params.signal } : {}),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export function useDesktopActivityReporter(connectionMode: ConnectionRuntimeMode): void {
  useEffect(() => {
    if (connectionMode !== 'server-hub' || !isNonAndroidDesktopClient()) return;

    const clientId = `desktop-${Math.random().toString(36).slice(2, 10)}`;
    let lastActiveSentAt = 0;
    let reportedActive = false;
    let activeGen = 0;
    let seq = 0;
    let activeController: AbortController | null = null;
    let inFlightInactive: Promise<boolean> | null = null;
    let activeOrigin = getActiveConnectionInfo().hubOrigin;
    let activePresenceUrl = resolveHubApiUrl('/v1/desktop/presence');

    const isFocusedVisible = (): boolean => !document.hidden && document.hasFocus();

    const abortInFlightActive = (): void => {
      if (!activeController) return;
      activeController.abort();
      activeController = null;
    };

    const sendActive = (force = false): void => {
      if (!isFocusedVisible()) return;
      const now = Date.now();
      if (!force && reportedActive && now - lastActiveSentAt < ACTIVE_REPORT_THROTTLE_MS) return;
      abortInFlightActive();
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      activeController = controller;
      lastActiveSentAt = now;
      activeGen += 1;
      reportedActive = true;
      inFlightInactive = null;
      seq += 1;
      const reqSeq = seq;
      const targetUrl = activePresenceUrl;
      void reportDesktopActivitySignal({
        active: true,
        clientId,
        focused: true,
        visible: true,
        seq: reqSeq,
        signal: controller?.signal,
        url: targetUrl,
      }).finally(() => {
        if (activeController === controller) activeController = null;
      });
    };

    const sendInactive = async (keepalive = false): Promise<void> => {
      abortInFlightActive();
      if (inFlightInactive) {
        const waitingGen = activeGen;
        const ok = await inFlightInactive;
        if (ok || !keepalive || waitingGen !== activeGen) return;
        if (inFlightInactive) {
          await inFlightInactive;
          return;
        }
      }
      if (!reportedActive) return;
      const reqGen = activeGen;
      seq += 1;
      const reqSeq = seq;
      const targetUrl = activePresenceUrl;
      const req = reportDesktopActivitySignal({
        active: false,
        clientId,
        focused: false,
        visible: !document.hidden,
        seq: reqSeq,
        keepalive,
        url: targetUrl,
      }).then((ok) => {
        if (inFlightInactive === req) inFlightInactive = null;
        if (ok && activeGen === reqGen) reportedActive = false;
        return ok;
      });
      inFlightInactive = req;
      await req;
    };

    const unsubscribeConnection = subscribeActiveConnectionInfo((next) => {
      if (next.mode !== 'server-hub' || next.hubOrigin === activeOrigin) return;
      const nextPresenceUrl = resolveHubApiUrl('/v1/desktop/presence');
      activeOrigin = next.hubOrigin;
      if (nextPresenceUrl === activePresenceUrl) return;
      const prevUrl = activePresenceUrl;
      const wasReportedActive = reportedActive;
      abortInFlightActive();
      activePresenceUrl = nextPresenceUrl;
      activeGen += 1;
      reportedActive = false;
      lastActiveSentAt = 0;
      inFlightInactive = null;
      if (wasReportedActive) {
        seq += 1;
        void reportDesktopActivitySignal({
          active: false,
          clientId,
          focused: false,
          visible: !document.hidden,
          seq,
          keepalive: true,
          url: prevUrl,
        });
      }
      if (isFocusedVisible()) {
        sendActive(true);
      }
    });

    const onFocus = (): void => sendActive(true);
    const onBlur = (): void => {
      void sendInactive(false);
    };
    const onVisibilityChange = (): void => {
      if (isFocusedVisible()) sendActive(true);
      else void sendInactive(false);
    };
    const onInteraction = (): void => sendActive(false);
    const onPageHide = (): void => {
      void sendInactive(true);
    };

    if (isFocusedVisible()) sendActive(true);

    const unregisterPreRelease = registerPreReleaseFlushHandler(() => sendInactive(true));
    window.addEventListener('focus', onFocus);
    window.addEventListener('blur', onBlur);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pointerdown', onInteraction, { passive: true });
    window.addEventListener('keydown', onInteraction, { passive: true });
    window.addEventListener('wheel', onInteraction, { passive: true });
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      unsubscribeConnection();
      unregisterPreRelease();
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pointerdown', onInteraction);
      window.removeEventListener('keydown', onInteraction);
      window.removeEventListener('wheel', onInteraction);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      void sendInactive(true);
    };
  }, [connectionMode]);
}
