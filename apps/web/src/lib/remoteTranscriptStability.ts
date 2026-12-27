/**
 * Osmat — AgentHub Remote Transcript Item Structural Sharing (`remoteTranscriptStability.ts`).
 * Reconciles folded `RemoteTranscriptItem` instances against the prior per-scope cache by `id`
 * so unchanged tool/message references stay stable across streaming deltas, keeping `WeakMap`
 * `toolDiffCache` warm and preventing unnecessary memoized card re-renders.
 * Author: Tanner
 */
import type { RemoteTranscriptItem } from './agenthubRemoteFold';
import { sameTranscriptImages } from './remoteFollowUps';

export const MAX_CACHED_SESSIONS = 16;

const sessionItemCaches = new Map<string, Map<string, RemoteTranscriptItem>>();

function touchLru(scope: string, byId: Map<string, RemoteTranscriptItem>): void {
  sessionItemCaches.delete(scope);
  sessionItemCaches.set(scope, byId);
  while (sessionItemCaches.size > MAX_CACHED_SESSIONS) {
    const oldest = sessionItemCaches.keys().next().value;
    if (oldest === undefined) break;
    sessionItemCaches.delete(oldest);
  }
}

export function sameRemoteTranscriptItem(a: RemoteTranscriptItem, b: RemoteTranscriptItem): boolean {
  return (
    a === b ||
    (a.id === b.id &&
      a.kind === b.kind &&
      a.text === b.text &&
      a.title === b.title &&
      a.command === b.command &&
      a.output === b.output &&
      a.description === b.description &&
      a.diff === b.diff &&
      a.status === b.status &&
      a.background === b.background &&
      a.turnId === b.turnId &&
      a.phase === b.phase &&
      a.durationMs === b.durationMs &&
      a.timestamp === b.timestamp &&
      sameTranscriptImages(a.images, b.images))
  );
}

/**
 * Reconciles `items` against the cached prior items for `scope`.
 * Reuses each prior `RemoteTranscriptItem` object reference when all rendered and diff fields match.
 */
export function reconcileRemoteTranscriptItems(
  scope: string,
  items: RemoteTranscriptItem[],
): RemoteTranscriptItem[] {
  const prevById = sessionItemCaches.get(scope);
  const nextById = new Map<string, RemoteTranscriptItem>();
  for (let i = 0; i < items.length; i += 1) {
    const candidate = items[i]!;
    const prior = prevById?.get(candidate.id);
    const resolved = prior && sameRemoteTranscriptItem(prior, candidate) ? prior : candidate;
    items[i] = resolved;
    nextById.set(resolved.id, resolved);
  }
  touchLru(scope, nextById);
  return items;
}

export function clearRemoteTranscriptStabilityCache(): void {
  sessionItemCaches.clear();
}

export function getRemoteTranscriptStabilityCacheSize(): number {
  return sessionItemCaches.size;
}
