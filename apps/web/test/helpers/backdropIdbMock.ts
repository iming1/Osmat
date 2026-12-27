/**
 * In-memory IndexedDB test doubles for custom backdrop blob resilience & cancellation tests.
 * Author: Tanner
 */
import { vi } from 'vitest';

export interface MockOpenReq {
  result: MockDb;
  error: Error | null;
  onsuccess: (() => void) | null;
  onerror: (() => void) | null;
  onblocked: (() => void) | null;
  onupgradeneeded: (() => void) | null;
}

export interface MockDb {
  objectStoreNames: { contains: () => boolean };
  onversionchange: (() => void) | null;
  close: ReturnType<typeof vi.fn>;
  transaction: () => unknown;
}

export function createMemoryIndexedDb(options?: {
  initialBlob?: Blob;
  deferPut?: (
    blob: Blob,
    commit: () => void,
    controls: { beginCommit: () => void; fail: (err?: Error) => void },
  ) => void;
}) {
  let storedBlob: Blob | undefined = options?.initialBlob;
  let putCount = 0;
  let abortCount = 0;
  let abortThrowCount = 0;
  let deleteCount = 0;
  let closeCount = 0;

  const indexedDB = {
    open: () => {
      const db: MockDb = {
        objectStoreNames: { contains: () => true },
        onversionchange: null,
        close: vi.fn(() => { closeCount += 1; }),
        transaction: () => {
          let state: 'active' | 'committing' | 'finished' = 'active';
          const tx: {
            error: Error | null;
            oncomplete: (() => void) | null;
            onerror: (() => void) | null;
            onabort: (() => void) | null;
            abort: () => void;
            objectStore: () => Record<string, (...args: unknown[]) => Record<string, unknown>>;
          } = {
            error: null,
            oncomplete: null,
            onerror: null,
            onabort: null,
            abort: () => {
              if (state !== 'active') {
                abortThrowCount += 1;
                const err = new Error('Transaction is already committing or finished');
                err.name = 'InvalidStateError';
                throw err;
              }
              state = 'finished';
              abortCount += 1;
              queueMicrotask(() => tx.onabort?.());
            },
            objectStore: () => ({
              put: (value: unknown) => {
                putCount += 1;
                const beginCommit = () => {
                  if (state !== 'active') return;
                  state = 'committing';
                  storedBlob = value as Blob;
                };
                const commit = () => {
                  if (state === 'finished') return;
                  if (state === 'active') {
                    storedBlob = value as Blob;
                  }
                  state = 'finished';
                  queueMicrotask(() => tx.oncomplete?.());
                };
                const fail = (err?: Error) => {
                  if (state === 'finished') return;
                  state = 'finished';
                  tx.error = err ?? new Error('QuotaExceededError');
                  queueMicrotask(() => tx.onerror?.());
                };
                if (options?.deferPut) {
                  options.deferPut(value as Blob, commit, { beginCommit, fail });
                } else {
                  commit();
                }
                return {};
              },
              get: () => {
                const req: { result: Blob | undefined; onsuccess: (() => void) | null; onerror: (() => void) | null } = {
                  result: storedBlob,
                  onsuccess: null,
                  onerror: null,
                };
                queueMicrotask(() => req.onsuccess?.());
                return req;
              },
              delete: () => {
                deleteCount += 1;
                state = 'finished';
                storedBlob = undefined;
                queueMicrotask(() => tx.oncomplete?.());
                return {};
              },
            }),
          };
          return tx;
        },
      };
      const req: MockOpenReq = {
        result: db,
        error: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
        onupgradeneeded: null,
      };
      queueMicrotask(() => req.onsuccess?.());
      return req;
    },
  };

  return {
    indexedDB,
    getStoredBlob: () => storedBlob,
    getPutCount: () => putCount,
    getAbortCount: () => abortCount,
    getAbortThrowCount: () => abortThrowCount,
    getDeleteCount: () => deleteCount,
    getCloseCount: () => closeCount,
  };
}

export async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

export function createMockOpenReq(transaction: () => unknown): MockOpenReq {
  return {
    result: {
      objectStoreNames: { contains: () => true },
      onversionchange: null,
      close: vi.fn(),
      transaction,
    },
    error: null,
    onsuccess: null,
    onerror: null,
    onblocked: null,
    onupgradeneeded: null,
  };
}
