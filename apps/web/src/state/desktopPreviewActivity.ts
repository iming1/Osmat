import { useEffect, useMemo, useRef, useState } from 'react';
import type { RemoteDiscoveryCandidate, RemoteRunnerInfo, RemoteSessionInfo } from '../lib/agenthubRemoteFold';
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
      if (typeof candidate.lastActivityAtMs === 'number' && Number.isFinite(candidate.lastActivityAtMs) && candidate.lastActivityAtMs > latest) {
        latest = candidate.lastActivityAtMs;
      }
    }
    if (Number.isFinite(latest)) runnerLatestActivity.set(runner.id, latest);
  }

  const observations = new Map<string, DesktopPreviewObservation>();
  function expired(runnerId: string, sessionId: string, item: RemoteDiscoveryCandidate | RemoteSessionInfo) {
    const provider = 'provider' in item ? item.provider : item.agent;
    const activityAtMs = item.lastActivityAtMs;
    if (provider !== 'codex' || typeof activityAtMs !== 'number' || !Number.isFinite(activityAtMs) || activityAtMs <= 0 ||
        isLiveWaitingExecutionState(item.executionState) ||
        (!item.desktopActive && !isLiveRunningExecutionState(item.executionState))) return false;
    const key = previewKey(runnerId, sessionId);
    const prev = observations.get(key) ?? previousObservations?.get(key);
    const observation: DesktopPreviewObservation =
      prev && activityAtMs <= prev.lastActivityAtMs ? prev : { lastActivityAtMs: activityAtMs, observedAtMs: now };

    const runnerLatest = runnerLatestActivity.get(runnerId);
    const clientExpiry = observation.observedAtMs + CODEX_ROLLOUT_LIFETIME_MS;
    const isExpired =
      Boolean(observation.expired) ||
      (runnerLatest !== undefined && runnerLatest - activityAtMs >= CODEX_ROLLOUT_LIFETIME_MS) ||
      clientExpiry <= now;
    observations.set(key, isExpired && !observation.expired ? { ...observation, expired: true } : observation);
    if (isExpired) return true;
    nextExpiry = Math.min(nextExpiry, clientExpiry);
    return false;
  }

  const visibleRunners = runners.map(runner => {
    let candidates: RemoteDiscoveryCandidate[] | undefined;
    runner.candidates.forEach((candidate, index) => {
      if (!expired(runner.id, candidate.providerSessionId, candidate)) return;
      candidates ??= runner.candidates.slice();
      candidates[index] = { ...candidate, executionState: 'unknown', desktopActive: undefined };
    });
    return candidates ? { ...runner, candidates } : runner;
  });
  const visibleSessions = sessions.map(session => {
    const sessionId = session.providerSessionId || session.desktopSessionId || session.hubSessionId;
    if (session.controlConnected || session.currentTurnId || !session.desktopActive || !expired(session.runnerId, sessionId, session)) {
      return session;
    }
    return { ...session, executionState: 'unknown', desktopActive: false, desktopSessionId: undefined };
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
