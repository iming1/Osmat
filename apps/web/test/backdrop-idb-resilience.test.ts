/**
 * Custom Backdrop IndexedDB Resilience & Stale-Save Cleanup Tests
 * (`backdrop-idb-resilience.test.ts`).
 * Covers:
 * 1. `openMediaDb` fail-fast on unavailable IndexedDB, synchronous open throw, `onblocked`, and 4000ms timeout.
 * 2. Closing late-arriving `IDBDatabase` connections after timeout/`onblocked` and on `onversionchange`.
 * 3. `SettingsBackgroundSheet` unlocking controls & toasting on blocked/timed-out save.
 * 4. Stale-save orphan blob cleanup after `handleClearMedia` without clobbering a newer local upload.
 * Author: Tanner
 */
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/messages';
import { SettingsBackgroundSheet } from '../src/components/SettingsBackgroundSheet';
import {
  DEFAULT_UI_PREFS,
  clearCustomBackdropBlob,
  loadCustomBackdropBlob,
  saveCustomBackdropBlob,
  type OsmatUiPreferences,
} from '../src/state/uiPreferences';

type AnyEl = ReactElement<Record<string, unknown>>;

function collectElements(node: ReactNode, predicate: (el: AnyEl) => boolean, acc: AnyEl[] = []): AnyEl[] {
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, acc);
    return acc;
  }
  if (!isValidElement(node)) return acc;
  const el = node as AnyEl;
  if (predicate(el)) acc.push(el);
  if (el.props && 'children' in el.props) {
    collectElements(el.props.children as ReactNode, predicate, acc);
  }
  return acc;
}

function makeMediaPrefs(): OsmatUiPreferences {
  return {
    ...DEFAULT_UI_PREFS,
    background: {
      ...DEFAULT_UI_PREFS.background,
      mode: 'media',
      mediaKind: 'image',
      hasStoredBlob: true,
      mediaExternalUrl: '',
    },
  };
}

interface MockOpenReq {
  result: MockDb;
  error: Error | null;
  onsuccess: (() => void) | null;
  onerror: (() => void) | null;
  onblocked: (() => void) | null;
  onupgradeneeded: (() => void) | null;
}

interface MockDb {
  objectStoreNames: { contains: () => boolean };
  onversionchange: (() => void) | null;
  close: ReturnType<typeof vi.fn>;
  transaction: () => unknown;
}

function createMemoryIndexedDb(options?: {
  deferPut?: (blob: Blob, commit: () => void) => void;
}) {
  let storedBlob: Blob | undefined;
  let putCount = 0;
  let deleteCount = 0;
  let closeCount = 0;

  const indexedDB = {
    open: () => {
      const db: MockDb = {
        objectStoreNames: { contains: () => true },
        onversionchange: null,
        close: vi.fn(() => { closeCount += 1; }),
        transaction: () => {
          const tx: {
            error: Error | null;
            oncomplete: (() => void) | null;
            onerror: (() => void) | null;
            onabort: (() => void) | null;
            objectStore: () => Record<string, (...args: unknown[]) => Record<string, unknown>>;
          } = {
            error: null,
            oncomplete: null,
            onerror: null,
            onabort: null,
            objectStore: () => ({
              put: (value: unknown) => {
                putCount += 1;
                const commit = () => {
                  storedBlob = value as Blob;
                  queueMicrotask(() => tx.oncomplete?.());
                };
                if (options?.deferPut) {
                  options.deferPut(value as Blob, commit);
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
    getDeleteCount: () => deleteCount,
    getCloseCount: () => closeCount,
  };
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

describe('openMediaDb IndexedDB open resilience', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('fails fast when indexedDB is unavailable or open throws synchronously', async () => {
    vi.stubGlobal('indexedDB', undefined);

    await expect(saveCustomBackdropBlob(new Blob(['a']))).rejects.toThrow('IndexedDB unavailable');
    await expect(loadCustomBackdropBlob()).resolves.toBeNull();
    await expect(clearCustomBackdropBlob()).resolves.toBeUndefined();

    vi.stubGlobal('indexedDB', {
      open: () => {
        throw new Error('SecurityError');
      },
    });

    await expect(saveCustomBackdropBlob(new Blob(['b']))).rejects.toThrow('SecurityError');
    await expect(loadCustomBackdropBlob()).resolves.toBeNull();
    await expect(clearCustomBackdropBlob()).resolves.toBeUndefined();
  });

  it('rejects on onblocked and closes a late-settling DB connection', async () => {
    const requests: MockOpenReq[] = [];
    vi.stubGlobal('indexedDB', {
      open: () => {
        const db: MockDb = {
          objectStoreNames: { contains: () => true },
          onversionchange: null,
          close: vi.fn(),
          transaction: () => {
            throw new Error('should not start transaction on blocked open');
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
        requests.push(req);
        queueMicrotask(() => req.onblocked?.());
        return req;
      },
    });

    await expect(saveCustomBackdropBlob(new Blob(['x']))).rejects.toThrow('IndexedDB open blocked');
    await expect(loadCustomBackdropBlob()).resolves.toBeNull();
    await expect(clearCustomBackdropBlob()).resolves.toBeUndefined();

    // Late onsuccess after rejection must close the leaked connection immediately
    requests[0]!.onsuccess?.();
    expect(requests[0]!.result.close).toHaveBeenCalledTimes(1);
  });

  it('times out stalled opens after 4000ms and closes late connections', async () => {
    vi.useFakeTimers();
    const requests: MockOpenReq[] = [];
    vi.stubGlobal('indexedDB', {
      open: () => {
        const db: MockDb = {
          objectStoreNames: { contains: () => true },
          onversionchange: null,
          close: vi.fn(),
          transaction: () => {
            throw new Error('should not start transaction on timed-out open');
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
        requests.push(req);
        return req;
      },
    });

    const savePromise = saveCustomBackdropBlob(new Blob(['slow']));
    const loadPromise = loadCustomBackdropBlob();
    const clearPromise = clearCustomBackdropBlob();

    const saveRejection = expect(savePromise).rejects.toThrow('IndexedDB open timed out');
    await vi.advanceTimersByTimeAsync(4000);

    await saveRejection;
    await expect(loadPromise).resolves.toBeNull();
    await expect(clearPromise).resolves.toBeUndefined();

    // Late onsuccess after timeout must close the connection
    requests[0]!.onsuccess?.();
    expect(requests[0]!.result.close).toHaveBeenCalledTimes(1);
  });

  it('attaches onversionchange to close open connections on schema upgrade from another tab', async () => {
    let openedDb: MockDb | null = null;
    let completeTx: (() => void) | null = null;
    vi.stubGlobal('indexedDB', {
      open: () => {
        const db: MockDb = {
          objectStoreNames: { contains: () => true },
          onversionchange: null,
          close: vi.fn(),
          transaction: () => {
            const tx: {
              oncomplete: (() => void) | null;
              onerror: (() => void) | null;
              onabort: (() => void) | null;
              objectStore: () => { put: () => Record<string, unknown> };
            } = {
              oncomplete: null,
              onerror: null,
              onabort: null,
              objectStore: () => ({
                put: () => {
                  completeTx = () => tx.oncomplete?.();
                  return {};
                },
              }),
            };
            return tx;
          },
        };
        openedDb = db;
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
    });

    const savePromise = saveCustomBackdropBlob(new Blob(['img']));
    await flushMicrotasks();

    expect(openedDb).not.toBeNull();
    expect(typeof openedDb!.onversionchange).toBe('function');
    openedDb!.onversionchange!();
    expect(openedDb!.close).toHaveBeenCalledTimes(1);

    completeTx!();
    await expect(savePromise).resolves.toBeUndefined();
  });
});

describe('SettingsBackgroundSheet blocked-open recovery and stale-save blob cleanup', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function mountSheetHandlers() {
    class InstantImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(v: string) {
        if (!v) return;
        queueMicrotask(() => this.onload?.());
      }
    }
    vi.stubGlobal('Image', InstantImage);

    let urlSeq = 0;
    const revokedUrls: string[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:test-${++urlSeq}`);
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url: string) => {
      revokedUrls.push(url);
    });

    const toasts: string[] = [];
    const appliedObjectUrls: string[] = [];
    const updateUiPrefs = vi.fn();

    let sheetTree: ReactNode = null;
    function Inspector() {
      sheetTree = SettingsBackgroundSheet({
        open: true,
        inline: true,
        resolvedTheme: 'dark',
        onClose: () => {},
        prefs: makeMediaPrefs(),
        updateUiPrefs,
        customMediaObjectUrl: 'blob:existing',
        setCustomMediaObjectUrl: (url) => { appliedObjectUrls.push(url); },
        onToast: (msg) => { toasts.push(msg); },
      });
      return null;
    }

    renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'en', setLocale: () => {} }, createElement(Inspector)),
    );

    const fileInput = collectElements(sheetTree, (el) => el.type === 'input' && el.props.type === 'file')[0]!;
    const clearButton = collectElements(
      sheetTree,
      (el) => el.type === 'button' && el.props.className === 'btn btn-subtle btn-compact',
    )[0]!;

    expect(fileInput).toBeDefined();
    expect(clearButton).toBeDefined();

    const triggerFileUpload = (name: string) => {
      const file = new Blob([name], { type: 'image/png' }) as unknown as File;
      Object.defineProperty(file, 'name', { value: name });
      const target = { files: [file], value: name };
      return (fileInput.props.onChange as (e: { target: typeof target }) => void)({ target });
    };

    const triggerClear = () => (clearButton.props.onClick as () => void)();

    return {
      triggerFileUpload,
      triggerClear,
      toasts,
      revokedUrls,
      appliedObjectUrls,
      updateUiPrefs,
    };
  }

  it('settles and toasts on blocked IndexedDB open without applying prefs', async () => {
    vi.stubGlobal('indexedDB', {
      open: () => {
        const req: MockOpenReq = {
          result: {
            objectStoreNames: { contains: () => true },
            onversionchange: null,
            close: vi.fn(),
            transaction: () => {
              throw new Error('unused');
            },
          },
          error: null,
          onsuccess: null,
          onerror: null,
          onblocked: null,
          onupgradeneeded: null,
        };
        queueMicrotask(() => req.onblocked?.());
        return req;
      },
    });

    const { triggerFileUpload, toasts, revokedUrls, appliedObjectUrls, updateUiPrefs } = mountSheetHandlers();
    triggerFileUpload('blocked.png');
    await flushMicrotasks(12);

    expect(revokedUrls).toEqual(['blob:test-1']);
    expect(updateUiPrefs).not.toHaveBeenCalled();
    expect(appliedObjectUrls).toEqual([]);
    expect(toasts).toEqual(['Failed to save local media (browser storage quota or private mode)']);
  });

  it('cleans up orphaned IndexedDB blob when handleClearMedia runs during an in-flight save', async () => {
    let commitFirstSave: (() => void) | null = null;
    const memIdb = createMemoryIndexedDb({
      deferPut: (_blob, commit) => {
        commitFirstSave = commit;
      },
    });
    vi.stubGlobal('indexedDB', memIdb.indexedDB);

    const { triggerFileUpload, triggerClear, revokedUrls, appliedObjectUrls, updateUiPrefs } = mountSheetHandlers();

    triggerFileUpload('orphan.png');
    await flushMicrotasks(12);
    expect(commitFirstSave).not.toBeNull();

    // User clears media before the first save completes
    triggerClear();
    await flushMicrotasks(12);
    expect(memIdb.getDeleteCount()).toBe(1);

    // Stale first save now completes and writes into IDB
    commitFirstSave!();
    await flushMicrotasks(16);

    expect(revokedUrls).toEqual(['blob:test-1']);
    expect(appliedObjectUrls).toEqual(['']);
    expect(updateUiPrefs).toHaveBeenCalledTimes(1); // Only handleClearMedia
    expect(memIdb.getDeleteCount()).toBe(2); // Orphan blob cleaned up
    expect(await loadCustomBackdropBlob()).toBeNull();
  });

  it('does not clobber a newer upload blob when an earlier superseded save resolves late', async () => {
    let commitFirstSave: (() => void) | null = null;
    let putIndex = 0;
    const memIdb = createMemoryIndexedDb({
      deferPut: (_blob, commit) => {
        putIndex += 1;
        if (putIndex === 1) {
          commitFirstSave = commit;
        } else {
          commit();
        }
      },
    });
    vi.stubGlobal('indexedDB', memIdb.indexedDB);

    const { triggerFileUpload, triggerClear, revokedUrls, appliedObjectUrls, toasts } = mountSheetHandlers();

    // Start upload #1 (held in flight)
    triggerFileUpload('first.png');
    await flushMicrotasks(12);
    expect(commitFirstSave).not.toBeNull();

    // User clears media and immediately starts upload #2
    triggerClear();
    await flushMicrotasks(12);
    expect(memIdb.getDeleteCount()).toBe(1);

    triggerFileUpload('second.png');
    await flushMicrotasks(16);
    expect(toasts).toEqual(['Custom background applied']);
    expect(appliedObjectUrls).toEqual(['', 'blob:test-2']);

    // Now upload #1 resolves late; latestBlobSaveSeqRef belongs to upload #2 so it must NOT clear IDB
    commitFirstSave!();
    await flushMicrotasks(16);

    expect(revokedUrls).toEqual(['blob:test-1']);
    expect(memIdb.getDeleteCount()).toBe(1); // No extra clearCustomBackdropBlob call
    expect(memIdb.getStoredBlob()).toBeDefined();
  });
});
