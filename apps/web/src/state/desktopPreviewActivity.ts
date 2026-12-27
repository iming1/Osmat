import { useEffect, useMemo, useRef, useState } from 'react';
import type { RemoteDiscoveryCandidate, RemoteRunnerInfo, RemoteSessionInfo, RemoteSubagentInfo } from '../lib/agenthubRemoteFold';
import { isLiveRunningExecutionState, isLiveWaitingExecutionState } from '../lib/agenthubSessionTree';

const CODEX_ROLLOUT_LIFETIME_MS = 30 * 60_000;

export interface DesktopPreviewObservation {
  lastActivityAtMs: number;
  observedAtMs: number;
  expired?: boolean;
}

function previewKey(runnerId: string, sessionId: string) {
  return `${runnerId}::${sessionId}`;
}

function subagentKey(runnerId: string, parentSessionId: string, sub: RemoteSubagentInfo, index: number) {
  return `${runnerId}::${parentSessionId}::sub::${sub.providerSessionId || sub.id || index}`;
}

function isPositiveTimestamp(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

export function resolveDesktopPreviews(
  runners: RemoteRunnerInfo[],
  sessions: RemoteSessionInfo[],
  now: number,
  previousObservations?: ReadonlyMap<string, DesktopPreviewObservation>,
) {
  let nextExpiry = Infinity;
  const runnerLatestActivity = new Map<string, number>();
  for (const runner of runners) {
    let latest = -Infinity;
    for (const candidate of runner.candidates) {
      if (isPositiveTimestamp(candidate.lastActivityAtMs) && candidate.lastActivityAtMs > latest) {
        latest = candidate.lastActivityAtMs;
      }
      for (const sub of candidate.subagents ?? []) {
        if (isPositiveTimestamp(sub.lastActivityAtMs) && sub.lastActivityAtMs > latest) {
          latest = sub.lastActivityAtMs;
        }
      }
    }
    if (Number.isFinite(latest)) runnerLatestActivity.set(runner.id, latest);
  }

  const observations = new Map<string, DesktopPreviewObservation>();
  function isActivityExpired(runnerId: string, key: string, activityAtMs: number) {
    const prev = observations.get(key) ?? previousObservations?.get(key);
    const unchanged = Boolean(prev && activityAtMs <= prev.lastActivityAtMs);
    const lastActivityAtMs = unchanged ? prev!.lastActivityAtMs : activityAtMs;
    const observedAtMs = unchanged ? prev!.observedAtMs : now;
    const wasExpired = unchanged && Boolean(prev!.expired);

    const runnerLatest = runnerLatestActivity.get(runnerId);
    const expiredByRunner = runnerLatest !== undefined && runnerLatest - activityAtMs >= CODEX_ROLLOUT_LIFETIME_MS;
    const clientExpiry = observedAtMs + CODEX_ROLLOUT_LIFETIME_MS;
    const expiredNow = wasExpired || expiredByRunner || clientExpiry <= now;

    observations.set(key, expiredNow ? { lastActivityAtMs, observedAtMs, expired: true } : { lastActivityAtMs, observedAtMs });
    if (expiredNow) return true;
    nextExpiry = Math.min(nextExpiry, clientExpiry);
    return false;
  }

  function expired(runnerId: string, sessionId: string, item: RemoteDiscoveryCandidate | RemoteSessionInfo) {
    const provider = 'provider' in item ? item.provider : item.agent;
    const activityAtMs = item.lastActivityAtMs;
    if (provider !== 'codex' || !isPositiveTimestamp(activityAtMs) || isLiveWaitingExecutionState(item.executionState) ||
        (!item.desktopActive && !isLiveRunningExecutionState(item.executionState))) return false;
    return isActivityExpired(runnerId, previewKey(runnerId, sessionId), activityAtMs);
  }

  function expireSubagents(
    runnerId: string,
    parentSessionId: string,
    provider: string,
    subagents: RemoteSubagentInfo[] | undefined,
    parentLastActivityAtMs: number | undefined,
  ): RemoteSubagentInfo[] | undefined {
    if (provider !== 'codex' || !subagents?.length) return subagents;
    let next: RemoteSubagentInfo[] | undefined;
    subagents.forEach((sub, index) => {
      if (!isLiveRunningExecutionState(sub.executionState) || isLiveWaitingExecutionState(sub.executionState)) return;
      const activityAtMs = isPositiveTimestamp(sub.lastActivityAtMs) ? sub.lastActivityAtMs : parentLastActivityAtMs;
      if (!isPositiveTimestamp(activityAtMs)) return;
      if (!isActivityExpired(runnerId, subagentKey(runnerId, parentSessionId, sub, index), activityAtMs)) return;
      next ??= subagents.slice();
      next[index] = { ...sub, executionState: 'unknown' };
    });
    return next ?? subagents;
  }

  const visibleRunners = runners.map(runner => {
    let candidates: RemoteDiscoveryCandidate[] | undefined;
    runner.candidates.forEach((candidate, index) => {
      const parentExpired = expired(runner.id, candidate.providerSessionId, candidate);
      const subagents = expireSubagents(
        runner.id,
        candidate.providerSessionId,
        candidate.provider,
        candidate.subagents,
        candidate.lastActivityAtMs,
      );
      if (!parentExpired && subagents === candidate.subagents) return;
      candidates ??= runner.candidates.slice();
      candidates[index] = {
        ...candidate,
        ...(parentExpired ? { executionState: 'unknown', desktopActive: undefined } : {}),
        ...(subagents !== candidate.subagents ? { subagents } : {}),
      };
    });
    return candidates ? { ...runner, candidates } : runner;
  });
  const visibleSessions = sessions.map(session => {
    if (session.controlConnected || session.currentTurnId) return session;
    const sessionId = session.providerSessionId || session.desktopSessionId || session.hubSessionId;
    const parentExpired = Boolean(session.desktopActive) && expired(session.runnerId, sessionId, session);
    const subagents = expireSubagents(session.runnerId, sessionId, session.agent, session.subagents, session.lastActivityAtMs);
    if (!parentExpired && subagents === session.subagents) return session;
    return {
      ...session,
      ...(parentExpired ? { executionState: 'unknown', desktopActive: false, desktopSessionId: undefined } : {}),
      ...(subagents !== session.subagents ? { subagents } : {}),
    };
  });
  return { runners: visibleRunners, sessions: visibleSessions, nextExpiry, observations };
}

export function useDesktopPreviews(runners: RemoteRunnerInfo[], sessions: RemoteSessionInfo[]) {
  const [revision, refresh] = useState(0);
  const observationsRef = useRef<Map<string, DesktopPreviewObservation>>(new Map());
  const view = useMemo(
    () => resolveDesktopPreviews(runners, sessions, Date.now(), observationsRef.current),
    [runners, sessions, revision],
  );
  useEffect(() => {
    observationsRef.current = view.observations;
  }, [view.observations]);
  useEffect(() => {
    if (!Number.isFinite(view.nextExpiry)) return;
    const delay = Math.min(CODEX_ROLLOUT_LIFETIME_MS, Math.max(0, view.nextExpiry - Date.now()));
    const timer = window.setTimeout(() => refresh(value => value + 1), delay);
    return () => window.clearTimeout(timer);
  }, [view.nextExpiry, revision]);
  return view;
}
