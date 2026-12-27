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
import { BottomSheet, SegmentedControl } from '../src/components/Primitives';
import { SettingsBackgroundSheet } from '../src/components/SettingsBackgroundSheet';
import {
  DEFAULT_UI_PREFS,
  clearCustomBackdropBlob,
  loadCustomBackdropBlob,
  saveCustomBackdropBlob,
  type OsmatUiPreferences,
} from '../src/state/uiPreferences';
import {
  createMemoryIndexedDb,
  createMockOpenReq,
  flushMicrotasks,
  type MockDb,
  type MockOpenReq,
} from './helpers/backdropIdbMock';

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
        const req = createMockOpenReq(() => {
          throw new Error('should not start transaction on blocked open');
        });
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
        const req = createMockOpenReq(() => {
          throw new Error('should not start transaction on timed-out open');
        });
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
        const req = createMockOpenReq(() => {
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
        });
        openedDb = req.result;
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

  it('aborts pending open immediately when signal fires and closes any late connection', async () => {
    const requests: MockOpenReq[] = [];
    const transactionSpy = vi.fn(() => {
      throw new Error('should not start transaction on aborted open');
    });
    vi.stubGlobal('indexedDB', {
      open: () => {
        const req = createMockOpenReq(transactionSpy);
        requests.push(req);
        return req;
      },
    });

    const controller = new AbortController();
    const savePromise = saveCustomBackdropBlob(new Blob(['cancelled']), { signal: controller.signal });
    controller.abort();

    await expect(savePromise).rejects.toMatchObject({ name: 'AbortError' });
    requests[0]!.onsuccess?.();
    expect(requests[0]!.result.close).toHaveBeenCalledTimes(1);
    expect(transactionSpy).not.toHaveBeenCalled();
  });

  it('resolves when abort fires after transaction entered committing state and oncomplete arrives late', async () => {
    let fireComplete: (() => void) | null = null;
    const memIdb = createMemoryIndexedDb({
      deferPut: (_blob, commit, { beginCommit }) => {
        beginCommit();
        fireComplete = commit;
      },
    });
    vi.stubGlobal('indexedDB', memIdb.indexedDB);

    const controller = new AbortController();
    let outcome: 'pending' | 'resolved' | 'rejected' = 'pending';
    const savePromise = saveCustomBackdropBlob(new Blob(['committed.mp4'], { type: 'video/mp4' }), {
      signal: controller.signal,
    }).then(
      () => { outcome = 'resolved'; },
      () => { outcome = 'rejected'; },
    );
    await flushMicrotasks();
    expect(fireComplete).not.toBeNull();

    // Abort arrives after commit started (tx.abort throws InvalidStateError)
    controller.abort();
    await flushMicrotasks();
    expect(memIdb.getAbortThrowCount()).toBe(1);
    expect(outcome).toBe('pending');

    // Late oncomplete confirms the write actually committed
    fireComplete!();
    await savePromise;
    expect(outcome).toBe('resolved');
    expect(memIdb.getCloseCount()).toBe(1);
    expect(await (await loadCustomBackdropBlob())?.text()).toBe('committed.mp4');
  });
});

describe('SettingsBackgroundSheet blocked-open recovery and stale-save cancellation', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function mountSheetHandlers(options?: {
    inline?: boolean;
    initialPrefs?: OsmatUiPreferences;
    prefsStore?: { current: OsmatUiPreferences };
    initialUrlDraft?: string;
    revokedUrls?: string[];
    skipGlobalStubs?: boolean;
  }) {
    const revokedUrls = options?.revokedUrls ?? [];
    if (!options?.skipGlobalStubs) {
      class InstantImage {
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        set src(v: string) {
          if (!v) return;
          queueMicrotask(() => this.onload?.());
        }
      }
      vi.stubGlobal('Image', InstantImage);
      vi.stubGlobal('document', {
        createElement: (tag: string) => {
          if (tag !== 'video') return {};
          const video = {
            preload: '',
            muted: false,
            playsInline: false,
            onloadedmetadata: null as (() => void) | null,
            onloadeddata: null as (() => void) | null,
            oncanplay: null as (() => void) | null,
            onerror: null as (() => void) | null,
            _src: '',
            get src() { return this._src; },
            set src(v: string) {
              this._src = v;
              if (v) queueMicrotask(() => this.onloadedmetadata?.());
            },
            removeAttribute: () => { video._src = ''; },
            load: () => {},
          };
          return video;
        },
      });

      let urlSeq = 0;
      vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:test-${++urlSeq}`);
      vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url: string) => {
        revokedUrls.push(url);
      });
    }

    const toasts: string[] = [];
    const appliedObjectUrls: string[] = [];
    const prefsStore = options?.prefsStore ?? { current: options?.initialPrefs ?? makeMediaPrefs() };
    const renderPrefs: OsmatUiPreferences = options?.initialUrlDraft !== undefined
      ? {
          ...prefsStore.current,
          background: { ...prefsStore.current.background, mediaExternalUrl: options.initialUrlDraft },
        }
      : prefsStore.current;
    const updateUiPrefs = vi.fn((updater: (prev: OsmatUiPreferences) => OsmatUiPreferences) => {
      prefsStore.current = updater(prefsStore.current);
    });
    const onClose = vi.fn();

    let sheetTree: ReactNode = null;
    function Inspector() {
      sheetTree = SettingsBackgroundSheet({
        open: true,
        inline: options?.inline ?? true,
        resolvedTheme: 'dark',
        onClose,
        prefs: renderPrefs,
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
    const applyUrlButton = collectElements(
      sheetTree,
      (el) => el.type === 'button' && el.props.className === 'btn btn-compact btn-subtle',
    )[0]!;
    const modeControl = collectElements(
      sheetTree,
      (el) => el.type === SegmentedControl && el.props.value === renderPrefs.background.mode,
    )[0]!;
    const bottomSheet = collectElements(sheetTree, (el) => el.type === BottomSheet)[0];

    expect(fileInput).toBeDefined();
    expect(clearButton).toBeDefined();
    expect(applyUrlButton).toBeDefined();
    expect(modeControl).toBeDefined();

    const triggerFileUpload = (name: string, mimeType = 'image/png') => {
      const file = new Blob([name], { type: mimeType }) as unknown as File;
      Object.defineProperty(file, 'name', { value: name });
      const target = { files: [file], value: name };
      return (fileInput.props.onChange as (e: { target: typeof target }) => void)({ target });
    };

    const triggerClear = () => (clearButton.props.onClick as () => void)();
    const triggerApplyUrl = () => (applyUrlButton.props.onClick as () => void)();
    const triggerModeChange = (mode: OsmatUiPreferences['background']['mode']) =>
      (modeControl.props.onChange as (nextMode: OsmatUiPreferences['background']['mode']) => void)(mode);
    const triggerClose = () => {
      expect(bottomSheet).toBeDefined();
      (bottomSheet!.props.onClose as () => void)();
    };

    return {
      triggerFileUpload,
      triggerClear,
      triggerApplyUrl,
      triggerModeChange,
      triggerClose,
      getPrefs: () => prefsStore.current,
      onClose,
      toasts,
      revokedUrls,
      appliedObjectUrls,
      updateUiPrefs,
    };
  }

  it('settles and toasts on blocked IndexedDB open without applying prefs', async () => {
    vi.stubGlobal('indexedDB', {
      open: () => {
        const req = createMockOpenReq(() => {
          throw new Error('unused');
        });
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

  it('aborts in-flight IndexedDB save when handleClearMedia runs without leaving an orphan blob', async () => {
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
    expect(memIdb.getAbortCount()).toBe(1);
    expect(memIdb.getDeleteCount()).toBe(1);

    // Late callback from the aborted first transaction must not write an orphan blob
    commitFirstSave!();
    await flushMicrotasks(16);

    expect(revokedUrls).toEqual(['blob:test-1']);
    expect(appliedObjectUrls).toEqual(['']);
    expect(updateUiPrefs).toHaveBeenCalledTimes(1); // Only handleClearMedia
    expect(memIdb.getDeleteCount()).toBe(1);
    expect(await loadCustomBackdropBlob()).toBeNull();
  });

  it('preserves the newer upload blob and reloaded content when an earlier superseded save settles late', async () => {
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

    // User clears media (aborting upload #1) and immediately starts upload #2
    triggerClear();
    await flushMicrotasks(12);
    expect(memIdb.getAbortCount()).toBe(1);
    expect(memIdb.getDeleteCount()).toBe(1);

    triggerFileUpload('second.png');
    await flushMicrotasks(16);
    expect(toasts).toEqual(['Custom background applied']);
    expect(appliedObjectUrls).toEqual(['', 'blob:test-2']);

    // Late callback for aborted upload #1 must neither delete nor overwrite upload #2
    commitFirstSave!();
    await flushMicrotasks(16);

    expect(revokedUrls).toEqual(['blob:test-1']);
    expect(memIdb.getDeleteCount()).toBe(1);
    expect(await memIdb.getStoredBlob()?.text()).toBe('second.png');
    expect(await (await loadCustomBackdropBlob())?.text()).toBe('second.png');
  });

  it('preserves an existing committed wallpaper when switching mode cancels an in-flight replacement', async () => {
    let commitReplacement: (() => void) | null = null;
    const memIdb = createMemoryIndexedDb({
      initialBlob: new Blob(['old-wallpaper.png'], { type: 'image/png' }),
      deferPut: (_blob, commit) => {
        commitReplacement = commit;
      },
    });
    vi.stubGlobal('indexedDB', memIdb.indexedDB);

    const { triggerFileUpload, triggerModeChange, getPrefs, revokedUrls, toasts } = mountSheetHandlers();

    // Start uploading replacement A while committed wallpaper O is already stored
    triggerFileUpload('replacement.png');
    await flushMicrotasks(12);
    expect(commitReplacement).not.toBeNull();

    // User switches to preset mode before replacement A commits
    triggerModeChange('preset');
    await flushMicrotasks(12);
    expect(memIdb.getAbortCount()).toBe(1);
    expect(memIdb.getDeleteCount()).toBe(0);

    // Late callback must neither clear nor overwrite the committed wallpaper O
    commitReplacement!();
    await flushMicrotasks(16);

    expect(revokedUrls).toEqual(['blob:test-1']);
    expect(toasts).toEqual([]);
    expect(getPrefs().background.mode).toBe('preset');
    expect(getPrefs().background.hasStoredBlob).toBe(true);
    expect(memIdb.getDeleteCount()).toBe(0);
    expect(await memIdb.getStoredBlob()?.text()).toBe('old-wallpaper.png');
    expect(await (await loadCustomBackdropBlob())?.text()).toBe('old-wallpaper.png');
  });

  it('preserves an existing committed wallpaper when closing the sheet cancels an in-flight replacement', async () => {
    let commitReplacement: (() => void) | null = null;
    const memIdb = createMemoryIndexedDb({
      initialBlob: new Blob(['old-wallpaper.png'], { type: 'image/png' }),
      deferPut: (_blob, commit) => {
        commitReplacement = commit;
      },
    });
    vi.stubGlobal('indexedDB', memIdb.indexedDB);

    const { triggerFileUpload, triggerClose, onClose, getPrefs, revokedUrls, toasts } = mountSheetHandlers({
      inline: false,
    });

    triggerFileUpload('replacement.png');
    await flushMicrotasks(12);
    expect(commitReplacement).not.toBeNull();

    // User closes the sheet before replacement A commits
    triggerClose();
    await flushMicrotasks(12);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(memIdb.getAbortCount()).toBe(1);
    expect(memIdb.getDeleteCount()).toBe(0);

    // Late callback must preserve the previously committed wallpaper O
    commitReplacement!();
    await flushMicrotasks(16);

    expect(revokedUrls).toEqual(['blob:test-1']);
    expect(toasts).toEqual([]);
    expect(getPrefs().background.hasStoredBlob).toBe(true);
    expect(memIdb.getDeleteCount()).toBe(0);
    expect(await memIdb.getStoredBlob()?.text()).toBe('old-wallpaper.png');
    expect(await (await loadCustomBackdropBlob())?.text()).toBe('old-wallpaper.png');
  });

  it('syncs mediaKind and revision when mode switches after replacement video already started committing', async () => {
    let fireComplete: (() => void) | null = null;
    const memIdb = createMemoryIndexedDb({
      initialBlob: new Blob(['old-image.png'], { type: 'image/png' }),
      deferPut: (_blob, commit, { beginCommit }) => {
        beginCommit();
        fireComplete = commit;
      },
    });
    vi.stubGlobal('indexedDB', memIdb.indexedDB);

    const initialPrefs = {
      ...makeMediaPrefs(),
      background: {
        ...makeMediaPrefs().background,
        mediaKind: 'image' as const,
        mediaRevision: 'rev-old',
      },
    };
    const { triggerFileUpload, triggerModeChange, getPrefs, revokedUrls, toasts } = mountSheetHandlers({
      initialPrefs,
    });

    // Replace existing image with a video; DB write commits before oncomplete fires
    triggerFileUpload('replacement.mp4', 'video/mp4');
    await flushMicrotasks(12);
    expect(fireComplete).not.toBeNull();

    // User switches to preset mode during the commit->oncomplete gap
    triggerModeChange('preset');
    await flushMicrotasks(12);
    expect(memIdb.getAbortThrowCount()).toBe(1);
    expect(getPrefs().background.mode).toBe('preset');

    // Late oncomplete confirms the video blob was committed; prefs metadata must match the new video
    fireComplete!();
    await flushMicrotasks(16);

    expect(revokedUrls).toEqual(['blob:test-1']);
    expect(toasts).toEqual([]);
    expect(getPrefs().background.mode).toBe('preset');
    expect(getPrefs().background.mediaKind).toBe('video');
    expect(getPrefs().background.hasStoredBlob).toBe(true);
    expect(getPrefs().background.mediaExternalUrl).toBe('');
    expect(getPrefs().background.mediaRevision).toBeTruthy();
    expect(getPrefs().background.mediaRevision).not.toBe('rev-old');
    expect(await (await loadCustomBackdropBlob())?.text()).toBe('replacement.mp4');
  });

  it('does not re-enable hasStoredBlob when handleClearMedia supersedes a committing upload', async () => {
    let fireComplete: (() => void) | null = null;
    const memIdb = createMemoryIndexedDb({
      initialBlob: new Blob(['old-image.png'], { type: 'image/png' }),
      deferPut: (_blob, commit, { beginCommit }) => {
        beginCommit();
        fireComplete = commit;
      },
    });
    vi.stubGlobal('indexedDB', memIdb.indexedDB);

    const { triggerFileUpload, triggerClear, getPrefs, revokedUrls, toasts } = mountSheetHandlers();

    triggerFileUpload('committing.mp4', 'video/mp4');
    await flushMicrotasks(12);
    expect(fireComplete).not.toBeNull();

    // User clears media while upload #1 is already committing; clear queues delete after commit
    triggerClear();
    await flushMicrotasks(12);
    expect(memIdb.getAbortThrowCount()).toBe(1);
    expect(memIdb.getDeleteCount()).toBe(1);

    // Late oncomplete from superseded upload #1 must not clobber the cleared prefs
    fireComplete!();
    await flushMicrotasks(16);

    expect(revokedUrls).toEqual(['blob:test-1']);
    expect(toasts).toEqual([]);
    expect(getPrefs().background.mode).toBe('none');
    expect(getPrefs().background.mediaKind).toBeNull();
    expect(getPrefs().background.hasStoredBlob).toBe(false);
    expect(await loadCustomBackdropBlob()).toBeNull();
  });

  it('does not overwrite external URL applied in a reopened sheet when an old unmounted committing upload settles late', async () => {
    let fireOldComplete: (() => void) | null = null;
    const memIdb = createMemoryIndexedDb({
      deferPut: (_blob, commit, { beginCommit }) => {
        beginCommit();
        fireOldComplete = commit;
      },
    });
    vi.stubGlobal('indexedDB', memIdb.indexedDB);

    const sharedPrefs = { current: makeMediaPrefs() };
    const revokedUrls: string[] = [];
    const instanceA = mountSheetHandlers({ inline: false, prefsStore: sharedPrefs, revokedUrls });

    // Instance A uploads a video that enters committing state before the sheet is closed/unmounted
    instanceA.triggerFileUpload('stale-video.mp4', 'video/mp4');
    await flushMicrotasks(12);
    expect(fireOldComplete).not.toBeNull();

    instanceA.triggerClose();
    await flushMicrotasks(12);
    expect(memIdb.getAbortThrowCount()).toBe(1);

    // Reopen as an independent instance B sharing the same preferences & IDB store, then apply an external image URL
    const externalUrl = 'https://example.com/fresh-wallpaper.png';
    const instanceB = mountSheetHandlers({
      inline: false,
      prefsStore: sharedPrefs,
      initialUrlDraft: externalUrl,
      revokedUrls,
      skipGlobalStubs: true,
    });
    instanceB.triggerApplyUrl();
    await flushMicrotasks(16);
    expect(memIdb.getDeleteCount()).toBe(1);
    expect(sharedPrefs.current.background.mediaExternalUrl).toBe(externalUrl);
    expect(sharedPrefs.current.background.hasStoredBlob).toBe(false);

    // Late oncomplete from unmounted instance A must NOT clobber instance B's external URL or re-enable hasStoredBlob
    fireOldComplete!();
    await flushMicrotasks(16);

    expect(revokedUrls).toEqual(['blob:test-1']);
    expect(sharedPrefs.current.background.mode).toBe('media');
    expect(sharedPrefs.current.background.mediaKind).toBe('image');
    expect(sharedPrefs.current.background.hasStoredBlob).toBe(false);
    expect(sharedPrefs.current.background.mediaExternalUrl).toBe(externalUrl);
    expect(await loadCustomBackdropBlob()).toBeNull();
  });

  it('syncs prefs to an earlier committed video when a reopened sheet upload fails', async () => {
    let fireOldComplete: (() => void) | null = null;
    let putIndex = 0;
    const memIdb = createMemoryIndexedDb({
      initialBlob: new Blob(['old-image.png'], { type: 'image/png' }),
      deferPut: (_blob, commit, { beginCommit, fail }) => {
        putIndex += 1;
        if (putIndex === 1) {
          beginCommit();
          fireOldComplete = commit;
        } else {
          fail(new Error('QuotaExceededError'));
        }
      },
    });
    vi.stubGlobal('indexedDB', memIdb.indexedDB);

    const sharedPrefs = {
      current: {
        ...makeMediaPrefs(),
        background: {
          ...makeMediaPrefs().background,
          mediaKind: 'image' as const,
          mediaRevision: 'rev-old',
        },
      },
    };
    const revokedUrls: string[] = [];
    const instanceA = mountSheetHandlers({ inline: false, prefsStore: sharedPrefs, revokedUrls });

    // Instance A uploads a video that enters committing state before closing
    instanceA.triggerFileUpload('committed-video.mp4', 'video/mp4');
    await flushMicrotasks(12);
    expect(fireOldComplete).not.toBeNull();

    instanceA.triggerClose();
    await flushMicrotasks(12);
    expect(memIdb.getAbortThrowCount()).toBe(1);

    // Reopen as instance B and attempt a new image save that fails (e.g. QuotaExceededError)
    const instanceB = mountSheetHandlers({
      inline: false,
      prefsStore: sharedPrefs,
      revokedUrls,
      skipGlobalStubs: true,
    });
    instanceB.triggerFileUpload('failed-image.png', 'image/png');
    await flushMicrotasks(16);
    expect(instanceB.toasts).toEqual(['Failed to save local media (browser storage quota or private mode)']);
    expect(sharedPrefs.current.background.mediaKind).toBe('image');
    expect(sharedPrefs.current.background.mediaRevision).toBe('rev-old');

    // Late oncomplete from instance A confirms the video is the latest committed blob; prefs must sync to A
    fireOldComplete!();
    await flushMicrotasks(16);

    expect(revokedUrls).toEqual(['blob:test-2', 'blob:test-1']);
    expect(sharedPrefs.current.background.mode).toBe('media');
    expect(sharedPrefs.current.background.mediaKind).toBe('video');
    expect(sharedPrefs.current.background.hasStoredBlob).toBe(true);
    expect(sharedPrefs.current.background.mediaExternalUrl).toBe('');
    expect(sharedPrefs.current.background.mediaRevision).toBeTruthy();
    expect(sharedPrefs.current.background.mediaRevision).not.toBe('rev-old');
    expect(await (await loadCustomBackdropBlob())?.text()).toBe('committed-video.mp4');
  });
});
