/**
 * Pure helpers for PlatformDevicesPanel binding deadlines, local clock formatting,
 * and post-revoke workstation target/overlay cleanup (`platformDeviceHelpers.ts`).
 * Author: Tanner
 */
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { RemoteDesktopStore } from '../state/useRemoteDesktopStore';

export interface BindingExpiryState {
  expired: boolean;
  remainingMs: number | null;
}

export function evaluateBindingExpiry(expiresAt: string, nowMs = Date.now()): BindingExpiryState {
  const expiresMs = Date.parse(expiresAt);
  if (!Number.isFinite(expiresMs)) {
    return { expired: false, remainingMs: null };
  }
  const remainingMs = Math.max(0, expiresMs - nowMs);
  return { expired: remainingMs <= 0, remainingMs };
}

export function evaluateBindingDeadline(
  deadlineMonoMs: number | null,
  nowMonoMs = performance.now(),
): BindingExpiryState {
  if (deadlineMonoMs === null || !Number.isFinite(deadlineMonoMs) || !Number.isFinite(nowMonoMs)) {
    return { expired: false, remainingMs: null };
  }
  const remainingMs = Math.max(0, deadlineMonoMs - nowMonoMs);
  return { expired: remainingMs <= 0, remainingMs };
}

export function formatLocalClockTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function clearRevokedWorkstationState(
  revokedDeviceId: string,
  agentHub?: AgentHubGlobalStore,
  remoteDesktop?: RemoteDesktopStore,
): void {
  if (agentHub?.activeTarget?.runnerId === revokedDeviceId) {
    agentHub.clearRemoteTarget();
  }
  const matchesRevoked = (overlayTarget: { runnerId?: string; deviceKey: string } | null | undefined) =>
    Boolean(overlayTarget && (overlayTarget.runnerId === revokedDeviceId || overlayTarget.deviceKey === revokedDeviceId));
  if (matchesRevoked(remoteDesktop?.detailTarget)) {
    remoteDesktop?.closeDeviceDetail();
  }
  if (matchesRevoked(remoteDesktop?.activeDesktopTarget)) {
    remoteDesktop?.closeRemoteDesktop();
  }
}
