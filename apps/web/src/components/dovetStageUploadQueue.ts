/**
 * Pure bounded per-room upload queue and failed-file reconciliation helpers for `DovetStage.tsx`.
 * Author: Tanner
 */
import { fileIntentFingerprint, type DovetUploadBatchResult } from '../state/dovetPluginLifecycle';

export const MAX_QUEUED_UPLOAD_FILES_PER_ROOM = 32;

export interface DovetQueuedUploadBatch {
  room: string;
  channelTitle: string;
  files: File[];
}

export interface DovetEnqueueResult {
  acceptedCount: number;
  droppedCount: number;
  pendingFilesCount: number;
}

export function enqueueDovetUploadBatch(
  queues: Map<string, DovetQueuedUploadBatch[]>,
  batch: DovetQueuedUploadBatch,
  maxFilesPerRoom = MAX_QUEUED_UPLOAD_FILES_PER_ROOM,
): DovetEnqueueResult {
  const existing = queues.get(batch.room) ?? [];
  const existingCount = existing.reduce((sum, item) => sum + item.files.length, 0);
  const remaining = Math.max(0, maxFilesPerRoom - existingCount);
  const acceptedFiles = remaining > 0 ? batch.files.slice(0, remaining) : [];
  const droppedCount = batch.files.length - acceptedFiles.length;
  if (acceptedFiles.length > 0) {
    existing.push({ ...batch, files: acceptedFiles });
    queues.set(batch.room, existing);
  }
  return {
    acceptedCount: acceptedFiles.length,
    droppedCount,
    pendingFilesCount: existingCount + acceptedFiles.length,
  };
}

export function shiftDovetUploadBatch(
  queues: Map<string, DovetQueuedUploadBatch[]>,
  room: string,
): DovetQueuedUploadBatch | undefined {
  const list = queues.get(room);
  if (!list || list.length === 0) return undefined;
  const next = list.shift();
  if (list.length === 0) queues.delete(room);
  return next;
}

export function mergeFailedFilesForRoom(
  existing: readonly File[],
  room: string,
  attempted: readonly File[],
  result: Pick<DovetUploadBatchResult, 'succeeded' | 'failed'>,
): File[] {
  const attemptedSet = new Set<File>(attempted);
  const succeededKeys = new Set<string>(
    result.succeeded.map((item) => fileIntentFingerprint(room, item.file)),
  );
  const next: File[] = [];
  const seenKeys = new Set<string>();

  for (const file of existing) {
    const key = fileIntentFingerprint(room, file);
    if (attemptedSet.has(file) || succeededKeys.has(key)) continue;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      next.push(file);
    }
  }
  for (const item of result.failed) {
    const key = fileIntentFingerprint(room, item.file);
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      next.push(item.file);
    }
  }
  return next;
}
