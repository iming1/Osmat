/**
 * Desktop Tauri notification deep-link hook with bootstrap & AgentHub hydration guards
 * (`useDesktopNotificationDeepLink.ts`).
 * Holds cold-start toast targets across React `<StrictMode>` remounts, startup
 * `resetConnection()` calls, and `fromCache` snapshots until live hydration finishes,
 * cancels queued targets on explicit user navigation, and expires stale remote targets
 * if AgentHub remains unconfigured after bootstrap.
 * Author: Tanner
 */
import { useEffect, useRef, useState } from 'react';
import {
  clearPendingDesktopNotificationTargetCache,
  subscribeDesktopNotificationClick,
  takePendingDesktopNotificationTarget,
  type DesktopNotificationTarget,
} from '../utils/tauriNotificationBridge';

export const DEFAULT_DESKTOP_NOTIFICATION_DEEP_LINK_TIMEOUT_MS = 8_000;

export interface DesktopNotificationRemoteTargetRef {
  runnerId: string;
  hubSessionId: string;
}

export interface UseDesktopNotificationDeepLinkParams {
  enabled: boolean;
  bootstrapped: boolean;
  activeLocalSessionId?: string | null;
  activeRemoteTarget?: DesktopNotificationRemoteTargetRef | null;
  agentHubConfigured: boolean;
  agentHubFromCache: boolean;
  agentHubLastSyncedAt: number | null;
  pendingTimeoutMs?: number;
  onOpenRemoteSession: (runnerId: string, hubSessionId: string) => void;
  onOpenLocalSession: (sessionId: string) => void;
}

type PendingDesktopDeepLink =
  | {
      kind: 'remote';
      runnerId: string;
      hubSessionId: string;
      baselineBootstrapped: boolean;
      baselineLocalSessionId: string;
      baselineRemoteTargetKey: string | null;
    }
  | {
      kind: 'local';
      sessionId: string;
      baselineBootstrapped: boolean;
      baselineLocalSessionId: string;
      baselineRemoteTargetKey: string | null;
    };

function normalizeLocalSessionId(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

function buildRemoteTargetKey(target: DesktopNotificationRemoteTargetRef | null | undefined): string | null {
  if (!target) return null;
  const runnerId = target.runnerId.trim();
  const hubSessionId = target.hubSessionId.trim();
  return runnerId && hubSessionId ? `${runnerId}::${hubSessionId}` : null;
}

function isAgentHubLiveHydrated(
  configured: boolean,
  fromCache: boolean,
  lastSyncedAt: number | null,
): boolean {
  return configured && !fromCache && lastSyncedAt !== null;
}

export function useDesktopNotificationDeepLink(params: UseDesktopNotificationDeepLinkParams): void {
  const {
    enabled,
    bootstrapped,
    activeLocalSessionId,
    activeRemoteTarget,
    agentHubConfigured,
    agentHubFromCache,
    agentHubLastSyncedAt,
    pendingTimeoutMs,
    onOpenRemoteSession,
    onOpenLocalSession,
  } = params;

  const localSessionId = normalizeLocalSessionId(activeLocalSessionId);
  const remoteTargetKey = buildRemoteTargetKey(activeRemoteTarget);
  const [pending, setPending] = useState<PendingDesktopDeepLink | null>(null);

  const latestRef = useRef({
    bootstrapped,
    localSessionId,
    remoteTargetKey,
    agentHubConfigured,
    agentHubFromCache,
    agentHubLastSyncedAt,
    onOpenRemoteSession,
    onOpenLocalSession,
  });
  latestRef.current = {
    bootstrapped,
    localSessionId,
    remoteTargetKey,
    agentHubConfigured,
    agentHubFromCache,
    agentHubLastSyncedAt,
    onOpenRemoteSession,
    onOpenLocalSession,
  };

  useEffect(() => {
    if (!enabled) {
      setPending(null);
      return;
    }
    let cancelled = false;
    let warmClickReceived = false;

    const handleTarget = (target: DesktopNotificationTarget) => {
      const cur = latestRef.current;
      if (target.runnerId && target.hubSessionId) {
        if (
          cur.bootstrapped &&
          isAgentHubLiveHydrated(
            cur.agentHubConfigured,
            cur.agentHubFromCache,
            cur.agentHubLastSyncedAt,
          )
        ) {
          setPending(null);
          cur.onOpenRemoteSession(target.runnerId, target.hubSessionId);
          return;
        }
        setPending({
          kind: 'remote',
          runnerId: target.runnerId,
          hubSessionId: target.hubSessionId,
          baselineBootstrapped: cur.bootstrapped,
          baselineLocalSessionId: cur.localSessionId,
          baselineRemoteTargetKey: cur.remoteTargetKey,
        });
        return;
      }
      if (target.sessionId) {
        if (cur.bootstrapped) {
          setPending(null);
          cur.onOpenLocalSession(target.sessionId);
          return;
        }
        setPending({
          kind: 'local',
          sessionId: target.sessionId,
          baselineBootstrapped: false,
          baselineLocalSessionId: cur.localSessionId,
          baselineRemoteTargetKey: cur.remoteTargetKey,
        });
      }
    };

    const unsubscribe = subscribeDesktopNotificationClick((target) => {
      warmClickReceived = true;
      handleTarget(target);
    });
    void takePendingDesktopNotificationTarget().then((startupTarget) => {
      if (cancelled || warmClickReceived || !startupTarget) return;
      clearPendingDesktopNotificationTargetCache();
      handleTarget(startupTarget);
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [enabled]);

  useEffect(() => {
    if (!enabled || !pending) return;

    // Startup `resetConnection()` clears `activeRemoteTarget` to `null`; do not treat that as user navigation.
    if (remoteTargetKey === null && pending.baselineRemoteTargetKey !== null) {
      pending.baselineRemoteTargetKey = null;
    }

    // Bootstrap may restore the last local session on the false -> true transition; anchor baseline once bootstrapped.
    if (!pending.baselineBootstrapped && bootstrapped) {
      pending.baselineBootstrapped = true;
      pending.baselineLocalSessionId = localSessionId;
    }

    if (pending.baselineBootstrapped) {
      const switchedLocal = localSessionId !== pending.baselineLocalSessionId;
      const switchedRemote =
        remoteTargetKey !== null && remoteTargetKey !== pending.baselineRemoteTargetKey;
      if (switchedLocal || switchedRemote) {
        setPending((prev) => (prev === pending ? null : prev));
        return;
      }
    }

    if (pending.kind === 'local') {
      if (!bootstrapped) return;
      setPending((prev) => (prev === pending ? null : prev));
      latestRef.current.onOpenLocalSession(pending.sessionId);
      return;
    }

    if (
      !bootstrapped ||
      !isAgentHubLiveHydrated(agentHubConfigured, agentHubFromCache, agentHubLastSyncedAt)
    ) {
      return;
    }
    setPending((prev) => (prev === pending ? null : prev));
    latestRef.current.onOpenRemoteSession(pending.runnerId, pending.hubSessionId);
  }, [
    enabled,
    pending,
    bootstrapped,
    localSessionId,
    remoteTargetKey,
    agentHubConfigured,
    agentHubFromCache,
    agentHubLastSyncedAt,
  ]);

  useEffect(() => {
    if (!enabled || !bootstrapped || !pending || pending.kind !== 'remote') return;
    if (isAgentHubLiveHydrated(agentHubConfigured, agentHubFromCache, agentHubLastSyncedAt)) return;
    const timeoutMs = Math.max(0, pendingTimeoutMs ?? DEFAULT_DESKTOP_NOTIFICATION_DEEP_LINK_TIMEOUT_MS);
    const timer = setTimeout(() => {
      setPending((prev) => (prev === pending ? null : prev));
    }, timeoutMs);
    return () => {
      clearTimeout(timer);
    };
  }, [
    enabled,
    bootstrapped,
    pending,
    agentHubConfigured,
    agentHubFromCache,
    agentHubLastSyncedAt,
    pendingTimeoutMs,
  ]);
}
