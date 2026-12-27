/**
 * Local-Direct `/api/events` Pagination & Tail Receipt Reconciliation (`local-runner-events-pagination.ts`).
 * - Aligns local `/api/events` page cap with Runner `RemoteJournal::events_after` (256 events max).
 * - Skips empty session-filtered pages server-side (bounded to 8 raw pages / 2048 raw events) so
 *   web `agenthubRemoteClient` never stalls on `history_cursor_stalled` and `fetchSessionEventsSince`
 *   never loops forever on cross-session traffic.
 * - Anchors pending indeterminate receipt lookups to `Math.max(0, snapshotCursor - 256)` with up to
 *   2 extra forward pages while preserving zero `/api/events` requests for clean sessions.
 * Author: Tanner
 */
import { unwrapDaemonResult } from './local-runner-merge.js';
import {
  LOCAL_RUNNER_MAX_EVENTS_LIMIT,
  translateLocalEventsResponse,
  type LocalDirectHttpResult,
} from './local-runner-protocol.js';
import {
  clientAbortedHttpResult,
  type LocalApiRequester,
  type LocalCommandReceiptBuffer,
} from './local-runner-readback.js';

const MAX_EMPTY_FILTERED_EVENT_PAGES = 8;
const MAX_TAIL_RECEIPT_EXTRA_PAGES = 2;

export interface FetchLocalEventsPaginatedOptions {
  requestLocalApi: LocalApiRequester;
  receiptBuffer: LocalCommandReceiptBuffer;
  port: number;
  localId: string;
  afterCursor: number;
  limit: number;
  hubSessionId?: string;
  signal?: AbortSignal;
  onSnapshotRequired?: () => void;
}

export interface ReconcilePendingLocalReceiptsOptions {
  requestLocalApi: LocalApiRequester;
  receiptBuffer: LocalCommandReceiptBuffer;
  port: number;
  runnerId: string;
  hubSessionId: string;
  snapshotCursor: number;
}

export async function fetchLocalEventsPaginated(
  options: FetchLocalEventsPaginatedOptions,
): Promise<LocalDirectHttpResult> {
  const {
    requestLocalApi,
    receiptBuffer,
    port,
    localId,
    afterCursor,
    limit,
    hubSessionId,
    signal,
    onSnapshotRequired,
  } = options;
  const clampedLimit = Math.max(
    1,
    Math.min(
      LOCAL_RUNNER_MAX_EVENTS_LIMIT,
      Number.isFinite(limit) ? Math.trunc(limit) : LOCAL_RUNNER_MAX_EVENTS_LIMIT,
    ),
  );
  const cleanHub = hubSessionId?.trim() || undefined;
  let pageAfter = Math.max(0, Number.isFinite(afterCursor) ? Math.trunc(afterCursor) : 0);

  for (let page = 0; ; page += 1) {
    if (signal?.aborted) return clientAbortedHttpResult(page === 0);
    const res = await requestLocalApi(
      port,
      'GET',
      `/api/events?after=${pageAfter}&limit=${clampedLimit}`,
      undefined,
      3_000,
      signal,
    );
    if (res.status === 499 || signal?.aborted) return clientAbortedHttpResult(false);
    if (!res.ok || !res.json) return { handled: false, status: res.status || 502, body: {} };

    const unwrapped = unwrapDaemonResult(res.json);
    if (Array.isArray(unwrapped?.events)) {
      receiptBuffer.ingestRawEventReceipts(localId, unwrapped.events, cleanHub);
    }

    const translated = translateLocalEventsResponse(res.json, localId, pageAfter, clampedLimit, cleanHub);
    if (translated.body.snapshot_required === true) {
      onSnapshotRequired?.();
      return translated;
    }

    const events = Array.isArray(translated.body.events) ? translated.body.events : [];
    const hasMore = translated.body.has_more === true;
    const nextCursor =
      typeof translated.body.cursor === 'number' && Number.isFinite(translated.body.cursor)
        ? translated.body.cursor
        : pageAfter;

    if (!cleanHub || events.length > 0 || !hasMore) {
      return translated;
    }
    if (nextCursor <= pageAfter || page + 1 >= MAX_EMPTY_FILTERED_EVENT_PAGES) {
      return {
        ...translated,
        body: {
          ...translated.body,
          has_more: false,
        },
      };
    }
    pageAfter = nextCursor;
  }
}

export async function reconcilePendingLocalReceipts(
  options: ReconcilePendingLocalReceiptsOptions,
): Promise<void> {
  const { requestLocalApi, receiptBuffer, port, runnerId, hubSessionId, snapshotCursor } = options;
  if (!receiptBuffer.hasPendingIndeterminate(runnerId, hubSessionId)) return;

  const safeCursor = Number.isFinite(snapshotCursor) ? Math.max(0, Math.trunc(snapshotCursor)) : 0;
  let pageAfter = Math.max(0, safeCursor - LOCAL_RUNNER_MAX_EVENTS_LIMIT);

  for (let page = 0; page <= MAX_TAIL_RECEIPT_EXTRA_PAGES; page += 1) {
    const eventsRes = await requestLocalApi(
      port,
      'GET',
      `/api/events?after=${pageAfter}&limit=${LOCAL_RUNNER_MAX_EVENTS_LIMIT}`,
      undefined,
      3_000,
    );
    if (!eventsRes.ok || !eventsRes.json) break;

    const unwrapped = unwrapDaemonResult(eventsRes.json);
    if (unwrapped?.status === 'snapshot_required') break;

    const rawEvents = Array.isArray(unwrapped?.events) ? unwrapped.events : [];
    if (rawEvents.length > 0) {
      receiptBuffer.ingestRawEventReceipts(runnerId, rawEvents, hubSessionId);
    }
    if (!receiptBuffer.hasPendingIndeterminate(runnerId, hubSessionId)) break;

    const hasMore =
      typeof unwrapped?.has_more === 'boolean'
        ? unwrapped.has_more
        : rawEvents.length >= LOCAL_RUNNER_MAX_EVENTS_LIMIT;
    const nextCursor =
      typeof unwrapped?.cursor === 'number' && Number.isFinite(unwrapped.cursor)
        ? unwrapped.cursor
        : pageAfter;
    if (!hasMore || nextCursor <= pageAfter) break;
    pageAfter = nextCursor;
  }
}
