/**
 * Resilient AgentHub SSE stream subscription and guard registry (`agenthubRemoteStream.ts`).
 * Extracted from `agenthubRemoteClient.ts` to keep modules cohesive and under the 800-line ceiling,
 * and propagates SSE HTTP 401/403 auth status back to the store's `AuthPauseGuard`.
 * Author: Tanner
 */
import {
  extractReadyRunnerIds,
  extractSnapshotBindingUpdates,
  followContentStream,
  reviveContentStreams,
  type SnapshotBindingUpdate as CoreSnapshotBindingUpdate,
  type StreamChangeMeta,
  type StreamFrame,
} from '@xiaoran7/agenthub-remote-core/transport';
import {
  resolveHubApiUrl,
  resolveLoopbackStreamAuthHeaders,
} from '../state/productApiClient';
import type { RemoteEventEnvelope } from './agenthubRemoteFold';
import { createGuardedStreamFetch, type GuardedStreamFetch } from './remoteStreamGuard';

export type SnapshotBindingUpdate = CoreSnapshotBindingUpdate & {
  cursor?: number;
};

const activeStreamGuards = new Set<GuardedStreamFetch>();

export function resetRemoteStreamAuthBlocks(): void {
  for (const guard of activeStreamGuards) guard.resetAuthBlock();
}

export function reviveRemoteStreams(staleThresholdMs = 20_000): boolean {
  return reviveContentStreams({ staleThresholdMs });
}

export function resolvePositiveFrameCursor(parsedCursor: unknown, frameId?: string): number {
  if (typeof parsedCursor === 'number' && Number.isSafeInteger(parsedCursor) && parsedCursor > 0) {
    return parsedCursor;
  }
  if (frameId) {
    const idNum = Number(frameId);
    if (Number.isSafeInteger(idNum) && idNum > 0) return idNum;
  }
  return 0;
}

function extractFrameCursorNum(frame: StreamFrame): number {
  const idCursor = resolvePositiveFrameCursor(undefined, frame.id);
  if (idCursor > 0) return idCursor;
  if (!frame.data) return 0;
  try {
    const parsed = JSON.parse(frame.data) as { cursor?: unknown };
    return resolvePositiveFrameCursor(parsed.cursor);
  } catch {
    return 0;
  }
}

export function extractCursorBindingUpdates(frames?: readonly StreamFrame[]): SnapshotBindingUpdate[] {
  if (!frames || frames.length === 0) return [];
  const updates: SnapshotBindingUpdate[] = [];
  for (const frame of frames) {
    const extracted = extractSnapshotBindingUpdates([frame]);
    if (extracted.length === 0) continue;
    const cursor = extractFrameCursorNum(frame);
    for (const upd of extracted) {
      updates.push(cursor > 0 ? { ...upd, cursor } : upd);
    }
  }
  return updates;
}

/**
 * Opens a resilient shared SSE stream via `@xiaoran7/agenthub-remote-core/transport` (`followContentStream`).
 */
export function subscribeRemoteStream(
  afterCursor: number,
  onEvent: (env: RemoteEventEnvelope) => void,
  onStatus?: (state: 'connected' | 'disconnected') => void,
  onResync?: (meta?: StreamChangeMeta) => void,
  onBindingUpdates?: (updates: SnapshotBindingUpdate[]) => void,
  onReadyRunners?: (runnerIds: string[]) => void,
  onFrames?: (frames: readonly StreamFrame[]) => void,
  getFloorCursor?: () => number,
  onAuthStatus?: (paused: boolean) => void,
  onRateLimited?: (retryAfterMs?: number) => void,
  isAuthPaused?: () => boolean,
  getRateLimitRemainingMs?: () => number,
): () => void {
  const fullStreamUrl = resolveHubApiUrl('/v3/remote/stream');
  const streamSuffix = '/v3/remote/stream';
  const gatewayBase = fullStreamUrl.endsWith(streamSuffix)
    ? fullStreamUrl.slice(0, -streamSuffix.length)
    : '';
  const streamGuardOpts = onAuthStatus || onRateLimited || isAuthPaused || getRateLimitRemainingMs
    ? { onAuthStatus, onRateLimited, isAuthPaused, getRateLimitRemainingMs }
    : undefined;
  const guardedFetch = createGuardedStreamFetch(undefined, streamGuardOpts);
  activeStreamGuards.add(guardedFetch);
  const unsub = followContentStream({
    gatewayBase,
    streamPath: streamSuffix,
    event: '*',
    initialAfter: afterCursor > 0 ? afterCursor : undefined,
    headers: (): Record<string, string> => resolveLoopbackStreamAuthHeaders(fullStreamUrl),
    fetchImpl: guardedFetch,
    onConnected(connected) {
      onStatus?.(connected ? 'connected' : 'disconnected');
    },
    onChange(frames, meta) {
      if (!frames || frames.length === 0) {
        onResync?.(meta);
        return;
      }
      onFrames?.(frames);
      if (onReadyRunners && frames.some(f => f.data && f.data.includes('"ready"'))) {
        const readyIds = extractReadyRunnerIds(frames);
        if (readyIds.length > 0) onReadyRunners(readyIds);
      }
      if (onBindingUpdates && frames.some(f => f.data && f.data.includes('"binding"'))) {
        const floorCursor = getFloorCursor?.() ?? 0;
        const freshFrames = floorCursor > 0 ? frames.filter(frame => {
          const cursor = extractFrameCursorNum(frame);
          return cursor === 0 || cursor > floorCursor;
        }) : frames;
        const updates = extractCursorBindingUpdates(freshFrames);
        if (updates.length > 0) onBindingUpdates(updates);
      }
      for (const frame of frames) {
        if (!frame.data) continue;
        try {
          const parsed = JSON.parse(frame.data) as Record<string, unknown>;
          const cursor = resolvePositiveFrameCursor(parsed.cursor, frame.id);
          if (cursor > 0 || (parsed.payload && typeof parsed.payload === 'object')) {
            onEvent({
              cursor,
              runner_id: String(parsed.runner_id ?? ''),
              payload: (
                parsed.payload && typeof parsed.payload === 'object' ? parsed.payload : parsed
              ) as Record<string, unknown>,
            });
          }
        } catch {
          // Ignore heartbeat / non-JSON comment payloads
        }
      }
    },
  });
  const cleanup = () => {
    activeStreamGuards.delete(guardedFetch);
    unsub();
  };
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    const onTokenReady = () => {
      guardedFetch.resetAuthBlock();
      reviveRemoteStreams(0);
    };
    window.addEventListener('osmat:hub-token-ready', onTokenReady);
    return () => {
      window.removeEventListener('osmat:hub-token-ready', onTokenReady);
      cleanup();
    };
  }
  return cleanup;
}
