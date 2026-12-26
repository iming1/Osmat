import { useEffect, useMemo, useState } from 'react';
import type { RemoteDiscoveryCandidate, RemoteRunnerInfo, RemoteSessionInfo } from '../lib/agenthubRemoteFold';
import { isLiveRunningExecutionState, isLiveWaitingExecutionState } from '../lib/agenthubSessionTree';

const CODEX_ROLLOUT_LIFETIME_MS = 30 * 60_000;

export function resolveDesktopPreviews(runners: RemoteRunnerInfo[], sessions: RemoteSessionInfo[], now: number) {
  let nextExpiry = Infinity;
  function expired(item: RemoteDiscoveryCandidate | RemoteSessionInfo) {
    const provider = 'provider' in item ? item.provider : item.agent;
    if (provider !== 'codex' || !item.lastActivityAtMs || isLiveWaitingExecutionState(item.executionState) ||
        (!item.desktopActive && !isLiveRunningExecutionState(item.executionState))) return false;
    const expiry = item.lastActivityAtMs + CODEX_ROLLOUT_LIFETIME_MS;
    if (expiry <= now) return true;
    nextExpiry = Math.min(nextExpiry, expiry);
    return false;
  }

  const visibleRunners = runners.map(runner => {
    let candidates: RemoteDiscoveryCandidate[] | undefined;
    runner.candidates.forEach((candidate, index) => {
      if (!expired(candidate)) return;
      candidates ??= runner.candidates.slice();
      candidates[index] = { ...candidate, executionState: 'unknown', desktopActive: undefined };
    });
    return candidates ? { ...runner, candidates } : runner;
  });
  const visibleSessions = sessions.map(session => {
    if (session.controlConnected || session.currentTurnId || !session.desktopActive || !expired(session)) return session;
    return { ...session, executionState: 'unknown', desktopActive: false, desktopSessionId: undefined };
  });
  return { runners: visibleRunners, sessions: visibleSessions, nextExpiry };
}

export function useDesktopPreviews(runners: RemoteRunnerInfo[], sessions: RemoteSessionInfo[]) {
  const [revision, refresh] = useState(0);
  const view = useMemo(() => resolveDesktopPreviews(runners, sessions, Date.now()), [runners, sessions, revision]);
  useEffect(() => {
    if (!Number.isFinite(view.nextExpiry)) return;
    const delay = Math.min(CODEX_ROLLOUT_LIFETIME_MS, Math.max(0, view.nextExpiry - Date.now()));
    const timer = window.setTimeout(() => refresh(value => value + 1), delay);
    return () => window.clearTimeout(timer);
  }, [view.nextExpiry, revision]);
  return view;
}
