/**
 * Paginated AgentHub Remote v3 event fetching with local-direct zero-cursor snapshot
 * preservation and single-retry truncation stall guards (`agenthubRemoteEvents.ts`).
 * Author: Tanner
 */
import {
  fetchSessionEventsSince,
  type RemoteEventsBatchResponse,
} from '@xiaoran7/agenthub-remote-core/transport';
import { fetchRemoteJson, remoteRequestSignal } from './agenthubRemoteFetch';
import {
  formatRemoteErrorCode,
  toCoreRemoteEvent,
  trimSupersededEvents,
  type RemoteEvent,
  type RemoteEventEnvelope,
  type RemoteSessionDetail,
} from './agenthubRemoteFold';

const REMOTE_EVENTS_PAGE_LIMIT = 1000;

function isZeroCursorHistorySnapshot(event: RemoteEvent): boolean {
  return event.cursor === 0 && event.payload?.event?.kind === 'history/snapshot';
}

export async function fetchRemoteEventsPage(
  runnerId: string,
  hubSessionId: string,
  after = 0,
  epoch?: string,
  signal?: AbortSignal,
  localHints?: { provider?: string; providerSessionId?: string; snapshotOnly?: boolean },
  gateway = false,
  lowPriority = false,
) {
  const qs = new URLSearchParams({ runner: runnerId, hub: hubSessionId, limit: String(REMOTE_EVENTS_PAGE_LIMIT) });
  if (gateway) qs.set('osmat_gateway', '1');
  if (localHints?.snapshotOnly) qs.set('osmat_snapshot', '1');
  if (after > 0) qs.set('after', String(after));
  if (epoch) qs.set('epoch', epoch);
  if (after === 0 && localHints?.provider) qs.set('provider', localHints.provider);
  if (after === 0 && localHints?.providerSessionId) qs.set('native_id', localHints.providerSessionId);
  return fetchRemoteJson<RemoteEventsBatchResponse & { cursor?: number; local_direct?: boolean; snapshot_required?: boolean }>(
    `/v3/remote/events?${qs.toString()}`,
    { signal: remoteRequestSignal(signal), ...(lowPriority ? { priority: 'low' } as RequestInit : {}) },
  );
}

// The local journal can request a conversation snapshot instead of a gateway replay.
export async function fetchRemoteEvents(
  runnerId: string,
  hubSessionId: string,
  after = 0,
  options?: {
    existingEvents?: ReadonlyArray<RemoteEventEnvelope>;
    gateway?: boolean;
    lowPriority?: boolean;
    epoch?: string;
    resume?: RemoteSessionDetail['resume'];
    signal?: AbortSignal;
    provider?: string;
    providerSessionId?: string;
    onPage?: (events: RemoteEventEnvelope[], cursor: number) => void;
  },
): Promise<{
  ok: boolean;
  status: number;
  data: { events: RemoteEventEnvelope[]; cursor: number; serverCursor: number; truncatedReset: boolean; localSnapshotRequired?: boolean } | null;
  errorCode?: string;
  errorMessage?: string;
  retryAfterMs?: number;
}> {
  let accumulated: RemoteEvent[] = (options?.existingEvents ?? []).map(toCoreRemoteEvent);
  const zeroCursorSnapshots: RemoteEvent[] = [];
  let lastStatus = 200;
  let lastServerCursor = 0;
  let localSnapshotRequired = false;
  let truncatedRetryUsed = false;
  const errState: {
    failedRes: { status: number; errorCode?: string; errorMessage?: string; retryAfterMs?: number } | null;
  } = { failedRes: null };

  try {
    const result = await fetchSessionEventsSince({
      requestPage: async (pageAfter) => {
        if (pageAfter > after && !options?.signal?.aborted) {
          options?.onPage?.(accumulated as RemoteEventEnvelope[], pageAfter);
        }
        const res = await fetchRemoteEventsPage(
          runnerId,
          hubSessionId,
          pageAfter,
          options?.epoch,
          options?.signal,
          pageAfter === 0
            ? { provider: options?.provider, providerSessionId: options?.providerSessionId }
            : undefined,
          options?.gateway,
          options?.lowPriority,
        );
        lastStatus = res.status;
        if (!res.ok || !res.data) {
          errState.failedRes = { status: res.status, errorCode: res.errorCode, errorMessage: res.errorMessage, retryAfterMs: res.retryAfterMs };
          throw new Error(res.errorCode || `HTTP_${res.status}`);
        }
        if (res.data.local_direct && res.data.snapshot_required) {
          localSnapshotRequired = true;
          return { events: [] };
        }
        const rawEvents = Array.isArray(res.data.events) ? res.data.events : [];
        const events = rawEvents.map((e) => toCoreRemoteEvent(e as unknown as RemoteEventEnvelope));
        if (
          res.data.local_direct &&
          pageAfter === 0 &&
          !res.data.snapshot_required &&
          !res.data.has_more &&
          events.some(isZeroCursorHistorySnapshot)
        ) {
          zeroCursorSnapshots.push(...events.filter(isZeroCursorHistorySnapshot));
          if (typeof res.data.cursor === 'number' && res.data.cursor > lastServerCursor) {
            lastServerCursor = res.data.cursor;
          }
          return { events: [], has_more: false };
        }
        const isTruncated = res.data.truncated === true;
        if (isTruncated && !truncatedRetryUsed) {
          truncatedRetryUsed = true;
        } else if (
          (res.data.has_more || rawEvents.length >= REMOTE_EVENTS_PAGE_LIMIT) &&
          !rawEvents.some((event) => event.cursor > pageAfter)
        ) {
          throw new Error('history_cursor_stalled');
        }
        if (typeof res.data.cursor === 'number' && res.data.cursor > lastServerCursor) {
          lastServerCursor = res.data.cursor;
        }
        return {
          events,
          truncated: res.data.truncated,
          has_more: res.data.has_more,
        };
      },
      getAccumulated: () => accumulated,
      setAccumulated: (next) => {
        accumulated = next;
      },
      startCursor: after,
      pageLimit: REMOTE_EVENTS_PAGE_LIMIT,
      resume: options?.resume,
      isStopped: () => Boolean(options?.signal?.aborted),
    });

    // Only the HTTP-verified cursor can advance the session past an in-flight snapshot.
    const httpCursor = result.nextHttpCursor;
    const mergedEvents = zeroCursorSnapshots.length > 0
      ? [...accumulated, ...zeroCursorSnapshots]
      : accumulated;
    return {
      ok: true,
      status: lastStatus,
      data: {
        events: trimSupersededEvents(mergedEvents) as unknown as RemoteEventEnvelope[],
        cursor: httpCursor,
        serverCursor: Math.max(httpCursor, lastServerCursor),
        truncatedReset: result.truncatedReset,
        localSnapshotRequired,
      },
    };
  } catch (err) {
    if (errState.failedRes) {
      return {
        ok: false,
        status: errState.failedRes.status,
        data: null,
        errorCode: errState.failedRes.errorCode,
        errorMessage: errState.failedRes.errorMessage,
        ...(errState.failedRes.retryAfterMs !== undefined ? { retryAfterMs: errState.failedRes.retryAfterMs } : {}),
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      status: 502,
      data: null,
      errorCode: 'REMOTE_EVENTS_FAILED',
      errorMessage: formatRemoteErrorCode(msg, msg),
    };
  }
}
