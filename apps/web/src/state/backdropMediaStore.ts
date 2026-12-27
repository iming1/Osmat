/**
 * IndexedDB Media Blob Storage for Custom Image / Video Wallpapers (`backdropMediaStore.ts`).
 * Extracted from `uiPreferences.ts` to keep IndexedDB open timeouts, connection lifecycle,
 * and AbortSignal-based transaction cancellation cohesive and well below the 800-line ceiling.
 * Author: Tanner
 */

const IDB_NAME = 'osmat_media_store_v1';
const IDB_STORE = 'wallpapers';
const IDB_KEY = 'custom_backdrop_blob';
const IDB_OPEN_TIMEOUT_MS = 4000;

let nextBackdropMutationSeq = 0;
let lastCommittedBackdropMutationSeq = 0;

/** Returns the monotonic sequence number of the latest committed backdrop blob store mutation. */
export function getBackdropBlobGeneration(): number {
  return lastCommittedBackdropMutationSeq;
}

export interface SaveBackdropBlobOptions {
  /** Aborts a pending open or active write transaction so a cancelled upload never overwrites committed media. */
  signal?: AbortSignal;
  /** Invoked when the write transaction commits; receives the committed mutation sequence number. */
  onCommit?: (committedSeq: number) => void;
}

function createAbortError(message = 'IndexedDB save aborted'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function openMediaDb(signal?: AbortSignal): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }
    if (typeof indexedDB === 'undefined' || typeof indexedDB?.open !== 'function') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    let settled = false;
    let req: IDBOpenDBRequest;
    const onAbort = () => finish(undefined, createAbortError());
    const finish = (db?: IDBDatabase, err?: unknown) => {
      if (settled) {
        if (db && typeof db.close === 'function') db.close();
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (err !== undefined || !db) {
        reject(err ?? new Error('IndexedDB open failed'));
        return;
      }
      db.onversionchange = () => {
        if (typeof db.close === 'function') db.close();
      };
      resolve(db);
    };
    const timer = setTimeout(() => {
      finish(undefined, new Error('IndexedDB open timed out'));
    }, IDB_OPEN_TIMEOUT_MS);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      req = indexedDB.open(IDB_NAME, 1);
    } catch (err) {
      finish(undefined, err);
      return;
    }
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(IDB_STORE)) {
        req.result.createObjectStore(IDB_STORE);
      }
    };
    req.onblocked = () => finish(undefined, new Error('IndexedDB open blocked'));
    req.onsuccess = () => finish(req.result);
    req.onerror = () => finish(undefined, req.error ?? new Error('IndexedDB open failed'));
  });
}

export async function saveCustomBackdropBlob(
  blob: Blob,
  options?: SaveBackdropBlobOptions,
): Promise<void> {
  const signal = options?.signal;
  if (signal?.aborted) {
    throw createAbortError();
  }
  const db = await openMediaDb(signal);
  if (signal?.aborted) {
    if (typeof db.close === 'function') db.close();
    throw createAbortError();
  }
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let tx: IDBTransaction | null = null;
    const onAbort = () => {
      if (settled) return;
      if (!tx) {
        finish(createAbortError());
        return;
      }
      if (typeof tx.abort !== 'function') {
        return;
      }
      try {
        tx.abort();
      } catch {
        // IndexedDB throws InvalidStateError when the transaction is already committing/finished;
        // let oncomplete / onabort / onerror report whether the write actually committed or rolled back.
        return;
      }
      finish(createAbortError());
    };
    const finish = (err?: unknown) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      if (typeof db.close === 'function') db.close();
      if (err !== undefined) reject(err);
      else resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      tx = db.transaction(IDB_STORE, 'readwrite');
      const mutationSeq = ++nextBackdropMutationSeq;
      tx.oncomplete = () => {
        if (mutationSeq > lastCommittedBackdropMutationSeq) {
          lastCommittedBackdropMutationSeq = mutationSeq;
        }
        options?.onCommit?.(mutationSeq);
        finish();
      };
      tx.onerror = () => finish(tx?.error ?? new Error('IDB transaction error'));
      tx.onabort = () =>
        finish(signal?.aborted ? createAbortError() : (tx?.error ?? new Error('IDB transaction aborted')));
      tx.objectStore(IDB_STORE).put(blob, IDB_KEY);
    } catch (err) {
      finish(err);
    }
  });
}

export async function loadCustomBackdropBlob(): Promise<Blob | null> {
  try {
    const db = await openMediaDb();
    return await new Promise<Blob | null>((resolve) => {
      let settled = false;
      const finish = (val: Blob | null) => {
        if (settled) return;
        settled = true;
        if (typeof db.close === 'function') db.close();
        resolve(val);
      };
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(IDB_KEY);
      req.onsuccess = () => finish((req.result as Blob | undefined) ?? null);
      req.onerror = () => finish(null);
      tx.onerror = () => finish(null);
      tx.onabort = () => finish(null);
    });
  } catch {
    return null;
  }
}

export async function clearCustomBackdropBlob(): Promise<void> {
  lastCommittedBackdropMutationSeq = ++nextBackdropMutationSeq;
  try {
    const db = await openMediaDb();
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (typeof db.close === 'function') db.close();
        resolve();
      };
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.oncomplete = finish;
      tx.onerror = finish;
      tx.onabort = finish;
      tx.objectStore(IDB_STORE).delete(IDB_KEY);
    });
  } catch { /* ignore */ }
}
