import { useEffect, useMemo, useState } from 'react';
import type { RemoteDiscoveryCandidate, RemoteRunnerInfo, RemoteSessionInfo, RemoteSubagentInfo } from '../lib/agenthubRemoteFold';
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

  function expireSubagents(
    provider: string,
    subagents: RemoteSubagentInfo[] | undefined,
    parentLastActivityAtMs: number | undefined,
  ): RemoteSubagentInfo[] | undefined {
    if (provider !== 'codex' || !subagents?.length) return subagents;
    let next: RemoteSubagentInfo[] | undefined;
    subagents.forEach((sub, index) => {
      if (!isLiveRunningExecutionState(sub.executionState) || isLiveWaitingExecutionState(sub.executionState)) return;
      const lastActivityAtMs = typeof sub.lastActivityAtMs === 'number' && Number.isFinite(sub.lastActivityAtMs)
        ? sub.lastActivityAtMs
        : parentLastActivityAtMs;
      if (typeof lastActivityAtMs !== 'number' || !Number.isFinite(lastActivityAtMs)) return;
      const expiry = lastActivityAtMs + CODEX_ROLLOUT_LIFETIME_MS;
      if (expiry <= now) {
        next ??= subagents.slice();
        next[index] = { ...sub, executionState: 'unknown' };
        return;
      }
      nextExpiry = Math.min(nextExpiry, expiry);
    });
    return next ?? subagents;
  }

  const visibleRunners = runners.map(runner => {
    let candidates: RemoteDiscoveryCandidate[] | undefined;
    runner.candidates.forEach((candidate, index) => {
      const parentExpired = expired(candidate);
      const subagents = expireSubagents(candidate.provider, candidate.subagents, candidate.lastActivityAtMs);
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
    const parentExpired = Boolean(session.desktopActive) && expired(session);
    const subagents = expireSubagents(session.agent, session.subagents, session.lastActivityAtMs);
    if (!parentExpired && subagents === session.subagents) return session;
    return {
      ...session,
      ...(parentExpired ? { executionState: 'unknown', desktopActive: false, desktopSessionId: undefined } : {}),
      ...(subagents !== session.subagents ? { subagents } : {}),
    };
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
