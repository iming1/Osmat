/**
 * Cursor-Anchored Paginated Receipt Reconciliation (`local-runner-receipt-reconcile.ts`).
 * - Extracted as a cohesive helper module to keep `local-runner-direct.ts` and
 *   `local-runner-readback.ts` strictly `<= 800` lines.
 * - Reconciles pending `indeterminate` local runner receipts via bounded forward
 *   `GET /api/events` pagination with `snapshot_required` tail-window recovery.
 * Author: Tanner
 */
import { asObj, unwrapDaemonResult } from './local-runner-merge.js';
import type { LocalApiRequester, LocalCommandReceiptBuffer } from './local-runner-readback.js';

const RECONCILE_EVENTS_PAGE_LIMIT = 200;
const RECONCILE_MAX_PAGES = 8;
const RECONCILE_ANCHOR_LOOKBACK = 20;
const RECONCILE_FALLBACK_LOOKBACK = 400;
const RECONCILE_TAIL_LOOKBACK_INITIAL = 200;
const RECONCILE_TAIL_LOOKBACK_SHRUNK = 50;

function readNonNegativeSafeInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function computeInitialCursor(anchorCursor: number | null, lightCursor: number): number {
  const safeLight = readNonNegativeSafeInt(lightCursor) ?? 0;
  if (anchorCursor !== null) {
    const clampedAnchor = safeLight > 0 ? Math.min(anchorCursor, safeLight) : anchorCursor;
    return Math.max(0, clampedAnchor - RECONCILE_ANCHOR_LOOKBACK);
  }
  return Math.max(0, safeLight - RECONCILE_FALLBACK_LOOKBACK);
}

function resolveNextEventCursor(unwrapped: Record<string, unknown>, rawEvents: unknown[], currentCursor: number): number {
  let nextCursor = readNonNegativeSafeInt(unwrapped.cursor) ?? currentCursor;
  for (const raw of rawEvents) {
    const eventCursor = readNonNegativeSafeInt(asObj(raw)?.cursor);
    if (eventCursor !== null && eventCursor > nextCursor) {
      nextCursor = eventCursor;
    }
  }
  return nextCursor;
}

export async function reconcilePendingLocalReceipts(params: {
  requestLocalApi: LocalApiRequester;
  receiptBuffer: LocalCommandReceiptBuffer;
  port: number;
  runnerId: string;
  hubSessionId: string;
  lightCursor: number;
  maxPages?: number;
  pageLimit?: number;
  signal?: AbortSignal;
  onObservedCursor?: (cursor: number) => void;
}): Promise<void> {
  const {
    requestLocalApi,
    receiptBuffer,
    port,
    runnerId,
    hubSessionId,
    lightCursor,
    signal,
    onObservedCursor,
  } = params;
  if (!receiptBuffer.hasPendingIndeterminate(runnerId, hubSessionId)) return;

  const maxPages = Math.max(1, Math.trunc(params.maxPages ?? RECONCILE_MAX_PAGES));
  const pageLimit = Math.max(1, Math.min(256, Math.trunc(params.pageLimit ?? RECONCILE_EVENTS_PAGE_LIMIT)));
  const anchorCursor = receiptBuffer.getEarliestPendingAnchorCursor(runnerId, hubSessionId);
  let cursor = computeInitialCursor(anchorCursor, lightCursor);
  let snapshotRequiredRetries = 0;

  for (let page = 0; page < maxPages; page += 1) {
    if (signal?.aborted || !receiptBuffer.hasPendingIndeterminate(runnerId, hubSessionId)) {
      return;
    }
    const eventsRes = await requestLocalApi(
      port,
      'GET',
      `/api/events?after=${cursor}&limit=${pageLimit}`,
      undefined,
      3_000,
      signal,
    );
    if (!eventsRes.ok || !eventsRes.json) return;

    const unwrapped = unwrapDaemonResult(eventsRes.json);
    if (!unwrapped) return;

    if (unwrapped.status === 'snapshot_required') {
      const snapObj = asObj(unwrapped.snapshot);
      const tailBaseCursor =
        readNonNegativeSafeInt(snapObj?.cursor) ??
        readNonNegativeSafeInt(unwrapped.cursor) ??
        (readNonNegativeSafeInt(lightCursor) ?? 0);
      if (tailBaseCursor > 0) onObservedCursor?.(tailBaseCursor);
      if (snapshotRequiredRetries >= 2) return;

      let lookback =
        snapshotRequiredRetries === 0 ? RECONCILE_TAIL_LOOKBACK_INITIAL : RECONCILE_TAIL_LOOKBACK_SHRUNK;
      let nextCursor = Math.max(0, tailBaseCursor - lookback);
      if (nextCursor <= cursor && snapshotRequiredRetries === 0) {
        snapshotRequiredRetries = 1;
        lookback = RECONCILE_TAIL_LOOKBACK_SHRUNK;
        nextCursor = Math.max(0, tailBaseCursor - lookback);
      }
      if (nextCursor <= cursor) return;

      cursor = nextCursor;
      snapshotRequiredRetries += 1;
      continue;
    }

    const rawEvents = Array.isArray(unwrapped.events) ? unwrapped.events : [];
    if (rawEvents.length > 0) {
      receiptBuffer.ingestRawEventReceipts(runnerId, rawEvents, hubSessionId);
    }

    const nextCursor = resolveNextEventCursor(unwrapped, rawEvents, cursor);
    if (nextCursor > 0) onObservedCursor?.(nextCursor);

    if (!receiptBuffer.hasPendingIndeterminate(runnerId, hubSessionId)) return;
    if (rawEvents.length === 0 || nextCursor <= cursor) return;
    if (unwrapped.has_more === false) return;
    if (typeof unwrapped.has_more !== 'boolean' && rawEvents.length < pageLimit) return;

    cursor = nextCursor;
  }
}
