/**
 * Unit, static render, and behavioral regression tests for `SettingsBackupCard`:
 * - Client UI preference sanitization and merge/replace restore semantics
 * - Bilingual ZH/EN rendering
 * - Dry-run preview sequencing, AbortController cancellation, and mode-aligned confirmation guards
 * Author: Tanner
 */
import { createElement, isValidElement, type ChangeEvent, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  active: boolean;
  locale: 'zh' | 'en';
  states: unknown[];
  refs: Array<{ current: unknown }>;
  effects: Array<{ deps?: unknown[]; cleanup?: () => void }>;
  pendingEffects: Array<{ idx: number; fn: () => void | (() => void); deps?: unknown[] }>;
  stateCursor: number;
  refCursor: number;
  effectCursor: number;
  idCounter: number;
}

const harness = vi.hoisted((): HookHarness => ({
  active: false,
  locale: 'en',
  states: [],
  refs: [],
  effects: [],
  pendingEffects: [],
  stateCursor: 0,
  refCursor: 0,
  effectCursor: 0,
  idCounter: 0,
}));

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      if (!harness.active) return actual.useState(initial);
      const idx = harness.stateCursor++;
      if (!(idx in harness.states)) {
        harness.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setter = (next: T | ((prev: T) => T)) => {
        harness.states[idx] = typeof next === 'function'
          ? (next as (prev: T) => T)(harness.states[idx] as T)
          : next;
      };
      return [harness.states[idx] as T, setter] as const;
    },
    useRef<T>(initial: T) {
      if (!harness.active) return actual.useRef(initial);
      const idx = harness.refCursor++;
      if (!(idx in harness.refs)) harness.refs[idx] = { current: initial };
      return harness.refs[idx] as { current: T };
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      if (!harness.active) return actual.useEffect(fn, deps);
      const idx = harness.effectCursor++;
      const prev = harness.effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        harness.pendingEffects.push({ idx, fn, deps });
      }
    },
    useId() {
      if (!harness.active) return actual.useId();
      return `:backup-card-${++harness.idCounter}:`;
    },
    useContext<T>(ctx: React.Context<T>) {
      if (!harness.active) return actual.useContext(ctx);
      return (ctx as unknown as { _currentValue: T })._currentValue;
    },
  };
});

vi.mock('../src/i18n/messages', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/i18n/messages')>();
  return {
    ...actual,
    useI18n: () => {
      if (!harness.active) return actual.useI18n();
      const catalog = actual.getMessages(harness.locale);
      return { locale: harness.locale, t: catalog, m: catalog, setLocale: () => {} };
    },
  };
});

import { I18nProvider } from '../src/i18n/messages';
import { DEFAULT_UI_PREFS, type OsmatUiPreferences } from '../src/state/uiPreferences';
import type { OsmatProductStore } from '../src/types/product';
import { SegmentedControl } from '../src/components/Primitives';
import {
  REDACTED_SECRET_PLACEHOLDER,
  type ConfigRestorePreview as BackupRestorePreview,
  type ConfigRestoreMode as RestoreMode,
} from '@osmat/protocol';
import { SettingsBackupCard } from '../src/components/SettingsBackupCard';
import { mergeRestoredUiPrefs, sanitizeUiPrefsForBackup } from '../src/components/settingsBackupUiPrefs';

function makeStoreStub(): OsmatProductStore {
  return {
    pushToast: vi.fn(),
    refreshBootstrap: vi.fn().mockResolvedValue(undefined),
    refreshCommands: vi.fn().mockResolvedValue(undefined),
  } as unknown as OsmatProductStore;
}

describe('SettingsBackupCard helpers & bilingual UI', () => {
  it('excludes IndexedDB wallpaper blobs and redacts ntfyToken by default, including raw token only on opt-in', () => {
    const prefs: OsmatUiPreferences = {
      ...DEFAULT_UI_PREFS,
      locale: 'en',
      accent: 'teal',
      background: {
        ...DEFAULT_UI_PREFS.background,
        mode: 'media',
        mediaKind: 'image',
        mediaExternalUrl: '',
        hasStoredBlob: true,
        mediaRevision: 'rev-123',
      },
      notifications: {
        ...DEFAULT_UI_PREFS.notifications,
        ntfyEnabled: true,
        ntfyTopic: 'osmat-alerts',
        ntfyToken: 'tk_secret_ntfy_999',
      },
    };

    const redacted = sanitizeUiPrefsForBackup(prefs, false);
    const bgRedacted = redacted.background as Record<string, unknown>;
    const notifRedacted = redacted.notifications as Record<string, unknown>;
    expect(bgRedacted.hasStoredBlob).toBe(false);
    expect(bgRedacted.mediaRevision).toBe('');
    expect(bgRedacted.mode).toBe('none');
    expect(notifRedacted.ntfyToken).toBe(REDACTED_SECRET_PLACEHOLDER);

    const withSecrets = sanitizeUiPrefsForBackup(prefs, true);
    const notifFull = withSecrets.notifications as Record<string, unknown>;
    expect(notifFull.ntfyToken).toBe('tk_secret_ntfy_999');
  });

  it('preserves local ntfyToken in merge mode when incoming bundle is redacted and clears it in replace mode', () => {
    const current: OsmatUiPreferences = {
      ...DEFAULT_UI_PREFS,
      accent: 'osmanthus',
      notifications: {
        ...DEFAULT_UI_PREFS.notifications,
        ntfyToken: 'tk_local_existing_token',
      },
    };
    const incoming = {
      accent: 'blue',
      notifications: {
        ntfyEnabled: true,
        ntfyToken: REDACTED_SECRET_PLACEHOLDER,
      },
      background: {
        mode: 'media',
        hasStoredBlob: true,
        mediaExternalUrl: '',
      },
    };

    const merged = mergeRestoredUiPrefs(current, incoming, 'merge');
    expect(merged.accent).toBe('blue');
    expect(merged.notifications.ntfyToken).toBe('tk_local_existing_token');
    expect(merged.background.hasStoredBlob).toBe(false);
    expect(merged.background.mode).toBe('none');

    const replaced = mergeRestoredUiPrefs(current, incoming, 'replace');
    expect(replaced.accent).toBe('blue');
    expect(replaced.notifications.ntfyToken).toBe('');
    expect(replaced.background.hasStoredBlob).toBe(false);
  });

  it('renders clean bilingual EN and ZH UI with zero Chinese leakage in EN and zero color emojis', () => {
    const store = makeStoreStub();
    const updateUiPrefs = vi.fn();

    const enHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en' },
        createElement(SettingsBackupCard, { store, prefs: { ...DEFAULT_UI_PREFS, locale: 'en' }, updateUiPrefs }),
      ),
    );
    expect(enHtml).toContain('Backup &amp; Restore');
    expect(enHtml).toContain('Export Settings');
    expect(enHtml).toContain('Choose JSON File');
    expect(enHtml).toContain('Merge');
    expect(enHtml).toContain('Replace');
    expect(/[\u4e00-\u9fff]/.test(enHtml)).toBe(false);
    expect(/\p{Extended_Pictographic}/u.test(enHtml)).toBe(false);

    const zhHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh' },
        createElement(SettingsBackupCard, { store, prefs: { ...DEFAULT_UI_PREFS, locale: 'zh' }, updateUiPrefs }),
      ),
    );
    expect(zhHtml).toContain('配置备份与恢复');
    expect(zhHtml).toContain('导出配置');
    expect(zhHtml).toContain('选择备份文件');
    expect(zhHtml).toContain('合并');
    expect(zhHtml).toContain('替换');
    expect(/\p{Extended_Pictographic}/u.test(zhHtml)).toBe(false);
  });
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makePreview(mode: RestoreMode, overrides: Partial<BackupRestorePreview['summary']> = {}): BackupRestorePreview {
  return {
    schemaVersion: 1,
    exportedAt: '2026-12-26T00:00:00.000Z',
    serverVersion: '2.11.7',
    secretsIncluded: false,
    mode,
    dryRun: true,
    summary: {
      settingsChangedFields: mode === 'replace' ? ['theme', 'locale'] : ['theme'],
      modelProfiles: { added: 1, updated: 0, unchanged: 0, removed: mode === 'replace' ? 2 : 0 },
      mcpServers: { added: 0, updated: 0, unchanged: 1, removed: 0 },
      commands: { added: 0, updated: 0, unchanged: 0, removed: 0 },
      uiPreferencesIncluded: false,
      ...overrides,
    },
    redactedFields: [],
    warnings: [],
  };
}

function makeFileChangeEvent(file: { name: string; size: number; text: () => Promise<string> }): ChangeEvent<HTMLInputElement> {
  return {
    target: { files: [file], value: file.name },
  } as unknown as ChangeEvent<HTMLInputElement>;
}

function collectElements(node: ReactNode, out: ReactElement[] = []): ReactElement[] {
  if (Array.isArray(node)) {
    for (const item of node) collectElements(item, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  out.push(node);
  const props = node.props as { children?: ReactNode };
  if (props.children !== undefined) collectElements(props.children, out);
  return out;
}

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (!isValidElement(node)) return '';
  return extractText((node.props as { children?: ReactNode }).children);
}

function resetHarness(): void {
  for (const eff of harness.effects) eff.cleanup?.();
  harness.states = [];
  harness.refs = [];
  harness.effects = [];
  harness.pendingEffects = [];
  harness.stateCursor = 0;
  harness.refCursor = 0;
  harness.effectCursor = 0;
  harness.idCounter = 0;
  harness.locale = 'en';
}

function unmountHarness(): void {
  for (const eff of harness.effects) eff.cleanup?.();
  harness.effects = [];
  harness.pendingEffects = [];
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

describe('SettingsBackupCard dry-run sequencing, abort, and confirmation guards', () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    resetHarness();
    harness.active = true;
  });

  afterEach(() => {
    unmountHarness();
    harness.active = false;
    globalThis.fetch = origFetch;
    vi.unstubAllGlobals();
  });

  function renderCard(store = makeStoreStub(), updateUiPrefs = vi.fn()) {
    harness.stateCursor = 0;
    harness.refCursor = 0;
    harness.effectCursor = 0;
    const tree = SettingsBackupCard({
      store,
      prefs: { ...DEFAULT_UI_PREFS, locale: 'en' },
      updateUiPrefs,
    });
    const pending = harness.pendingEffects.splice(0);
    for (const eff of pending) {
      harness.effects[eff.idx]?.cleanup?.();
      const cleanup = eff.fn();
      harness.effects[eff.idx] = { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
    }
    const elements = collectElements(tree);
    const fileInput = elements.find((el) => el.type === 'input' && (el.props as { type?: string }).type === 'file');
    const segmented = elements.find((el) => el.type === SegmentedControl);
    const buttons = elements.filter((el) => el.type === 'button');
    const alert = elements.find((el) => (el.props as { role?: string }).role === 'alert');
    const previewPanel = elements.find((el) => (el.props as { className?: string }).className === 'settings-backup-preview');
    const cancelBtn = buttons.find((el) => extractText(el).trim() === 'Cancel');
    const confirmBtn = buttons.find((el) => /Confirm .* Restore|Restoring…/.test(extractText(el).trim()));
    const chooseBtn = buttons.find((el) => /Choose JSON File|Validating…/.test(extractText(el).trim()));
    const exportBtn = buttons.find((el) => /Export Settings|Exporting…/.test(extractText(el).trim()));
    return {
      tree,
      fileInput: fileInput as ReactElement<{ onChange: (e: ChangeEvent<HTMLInputElement>) => void }>,
      segmented: segmented as ReactElement<{ disabled?: boolean; value: RestoreMode; onChange: (next: RestoreMode) => void }>,
      alert,
      previewPanel,
      cancelBtn: cancelBtn as ReactElement<{ disabled?: boolean; onClick: () => void }> | undefined,
      confirmBtn: confirmBtn as ReactElement<{ disabled?: boolean; onClick: () => void }> | undefined,
      chooseBtn: chooseBtn as ReactElement<{ disabled?: boolean }> | undefined,
      exportBtn: exportBtn as ReactElement<{ disabled?: boolean; onClick: () => void }> | undefined,
    };
  }

  it('aborts stale merge dry-run on mode switch, ignores late out-of-order response, and avoids error banner flash', async () => {
    const calls: Array<{ body: Record<string, unknown>; signal?: AbortSignal; deferred: Deferred<Response> }> = [];
    globalThis.fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      const deferred = createDeferred<Response>();
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      calls.push({ body, signal: init?.signal ?? undefined, deferred });
      return deferred.promise;
    }) as typeof fetch;

    const store = makeStoreStub();
    let view = renderCard(store);
    const bundleJson = JSON.stringify({ $schema: 'osmat.backup.v1', settings: {} });

    const filePromise = view.fileInput.props.onChange(makeFileChangeEvent({
      name: 'backup.json',
      size: bundleJson.length,
      text: async () => bundleJson,
    }));
    await flushMicrotasks();

    expect(calls).toHaveLength(1);
    expect(calls[0]!.body.mode).toBe('merge');
    expect(calls[0]!.body.dryRun).toBe(true);
    expect(calls[0]!.signal?.aborted).toBe(false);

    view = renderCard(store);
    expect(view.chooseBtn?.props.disabled).toBe(true);
    // SegmentedControl stays enabled while previewing so users can switch modes and abort a slow dry-run.
    expect(view.segmented.props.disabled).toBe(false);

    // Switch to replace while merge dry-run is still in flight.
    view.segmented.props.onChange('replace');
    await flushMicrotasks();

    expect(calls).toHaveLength(2);
    expect(calls[0]!.signal?.aborted).toBe(true);
    expect(calls[1]!.body.mode).toBe('replace');
    expect(calls[1]!.signal?.aborted).toBe(false);

    // Resolve the newer replace preview first.
    calls[1]!.deferred.resolve(jsonResponse({ ok: true, preview: makePreview('replace') }));
    await flushMicrotasks();

    view = renderCard(store);
    expect(view.alert).toBeUndefined();
    expect(view.previewPanel).toBeDefined();
    expect(extractText(view.previewPanel)).toContain('-2 removed');
    expect(view.confirmBtn?.props.disabled).toBe(false);
    expect(extractText(view.confirmBtn)).toContain('Confirm Replace Restore');

    // Now settle the stale merge request late (simulating a late response arriving after abort).
    calls[0]!.deferred.resolve(jsonResponse({ ok: true, preview: makePreview('merge') }));
    await filePromise;
    await flushMicrotasks();

    view = renderCard(store);
    expect(view.alert).toBeUndefined();
    expect(extractText(view.previewPanel)).toContain('-2 removed');
    expect(view.confirmBtn?.props.disabled).toBe(false);

    // Confirming restore posts dryRun: false with mode: 'replace'.
    view.confirmBtn!.props.onClick();
    await flushMicrotasks();
    expect(calls).toHaveLength(3);
    expect(calls[2]!.body.dryRun).toBe(false);
    expect(calls[2]!.body.mode).toBe('replace');
    calls[2]!.deferred.resolve(jsonResponse({ ok: true }));
    await flushMicrotasks();
  });

  it('aborts in-flight dry-run on cancel and never resurrects preview or flashes error banner when late response settles', async () => {
    const calls: Array<{ body: Record<string, unknown>; signal?: AbortSignal; deferred: Deferred<Response> }> = [];
    globalThis.fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      const deferred = createDeferred<Response>();
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      const signal = init?.signal ?? undefined;
      signal?.addEventListener('abort', () => {
        deferred.reject(new DOMException('Aborted', 'AbortError'));
      });
      calls.push({ body, signal, deferred });
      return deferred.promise;
    }) as typeof fetch;

    const store = makeStoreStub();
    let view = renderCard(store);
    const bundleJson = JSON.stringify({ $schema: 'osmat.backup.v1' });

    const firstSelect = view.fileInput.props.onChange(makeFileChangeEvent({
      name: 'backup.json',
      size: bundleJson.length,
      text: async () => bundleJson,
    }));
    await flushMicrotasks();
    calls[0]!.deferred.resolve(jsonResponse({ ok: true, preview: makePreview('merge') }));
    await firstSelect;
    await flushMicrotasks();

    view = renderCard(store);
    const cancelHandler = view.cancelBtn!.props.onClick;

    // Trigger a second dry-run by switching to replace, then cancel while it is still in flight.
    view.segmented.props.onChange('replace');
    await flushMicrotasks();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.signal?.aborted).toBe(false);

    cancelHandler();
    await flushMicrotasks();

    expect(calls[1]!.signal?.aborted).toBe(true);
    view = renderCard(store);
    expect(view.previewPanel).toBeUndefined();
    expect(view.alert).toBeUndefined();
    expect(view.chooseBtn?.props.disabled).toBe(false);
  });

  it('aborts in-flight dry-run when selecting an invalid file and ignores stale file.text() resolution', async () => {
    const calls: Array<{ signal?: AbortSignal; deferred: Deferred<Response> }> = [];
    globalThis.fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      const deferred = createDeferred<Response>();
      calls.push({ signal: init?.signal ?? undefined, deferred });
      return deferred.promise;
    }) as typeof fetch;

    const store = makeStoreStub();
    let view = renderCard(store);
    const validJson = JSON.stringify({ $schema: 'osmat.backup.v1' });

    // Start dry-run #1 for a valid file.
    const validPromise = view.fileInput.props.onChange(makeFileChangeEvent({
      name: 'valid.json',
      size: validJson.length,
      text: async () => validJson,
    }));
    await flushMicrotasks();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.signal?.aborted).toBe(false);

    // Select an invalid JSON file while dry-run #1 is still in flight.
    view = renderCard(store);
    await view.fileInput.props.onChange(makeFileChangeEvent({
      name: 'broken.json',
      size: 12,
      text: async () => '{not-json',
    }));
    await flushMicrotasks();

    expect(calls[0]!.signal?.aborted).toBe(true);

    // Late resolution of dry-run #1 must not overwrite the INVALID_JSON banner or resurrect preview.
    calls[0]!.deferred.resolve(jsonResponse({ ok: true, preview: makePreview('merge') }));
    await validPromise;
    await flushMicrotasks();

    view = renderCard(store);
    expect(view.previewPanel).toBeUndefined();
    expect(view.alert).toBeDefined();
    expect(extractText(view.alert)).toContain('Selected file is not valid JSON.');

    // Verify stale slow file.text() resolution is ignored when another file is picked before it resolves.
    const slowText = createDeferred<string>();
    const slowFilePromise = view.fileInput.props.onChange(makeFileChangeEvent({
      name: 'slow.json',
      size: 32,
      text: () => slowText.promise,
    }));
    await flushMicrotasks();

    view = renderCard(store);
    await view.fileInput.props.onChange(makeFileChangeEvent({
      name: 'too-big.json',
      size: 1_048_577,
      text: async () => validJson,
    }));
    await flushMicrotasks();

    slowText.resolve(validJson);
    await slowFilePromise;
    await flushMicrotasks();

    // No extra dry-run fetch should have fired for the superseded slow file.
    expect(calls).toHaveLength(1);
    view = renderCard(store);
    expect(extractText(view.alert)).toContain('Backup file exceeds the 1 MiB size limit.');
  });

  it('disables mode switching during apply, ignores same-mode changes, blocks mismatched preview confirm, and aborts on unmount', async () => {
    const calls: Array<{ body: Record<string, unknown>; signal?: AbortSignal; deferred: Deferred<Response> }> = [];
    globalThis.fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      const deferred = createDeferred<Response>();
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      calls.push({ body, signal: init?.signal ?? undefined, deferred });
      return deferred.promise;
    }) as typeof fetch;

    const store = makeStoreStub();
    let view = renderCard(store);
    const bundleJson = JSON.stringify({ $schema: 'osmat.backup.v1' });

    // 1. Mismatched preview.mode vs restoreMode disables Confirm and blocks handleConfirmRestore.
    const load1 = view.fileInput.props.onChange(makeFileChangeEvent({
      name: 'backup.json',
      size: bundleJson.length,
      text: async () => bundleJson,
    }));
    await flushMicrotasks();
    // Server unexpectedly returns 'replace' preview while restoreMode is 'merge'.
    calls[0]!.deferred.resolve(jsonResponse({ ok: true, preview: makePreview('replace') }));
    await load1;
    await flushMicrotasks();

    view = renderCard(store);
    expect(view.confirmBtn?.props.disabled).toBe(true);
    view.confirmBtn!.props.onClick();
    await flushMicrotasks();
    expect(calls).toHaveLength(1);

    // Same-mode selection is a no-op (does not fire a duplicate dry-run).
    view.segmented.props.onChange('merge');
    await flushMicrotasks();
    expect(calls).toHaveLength(1);

    // 2. Switch to replace so preview aligns, then start apply and verify SegmentedControl is disabled during apply.
    view.segmented.props.onChange('replace');
    await flushMicrotasks();
    expect(calls).toHaveLength(2);
    calls[1]!.deferred.resolve(jsonResponse({ ok: true, preview: makePreview('replace') }));
    await flushMicrotasks();

    view = renderCard(store);
    expect(view.confirmBtn?.props.disabled).toBe(false);
    view.confirmBtn!.props.onClick();
    await flushMicrotasks();

    expect(calls).toHaveLength(3);
    expect(calls[2]!.body.dryRun).toBe(false);

    view = renderCard(store);
    expect(view.segmented.props.disabled).toBe(true);
    expect(view.confirmBtn?.props.disabled).toBe(true);

    // Attempting to switch mode while applying is ignored and fires no dry-run.
    view.segmented.props.onChange('merge');
    await flushMicrotasks();
    expect(calls).toHaveLength(3);

    calls[2]!.deferred.resolve(jsonResponse({ ok: true }));
    await flushMicrotasks();

    // 3. Unmount aborts any active dry-run controller.
    view = renderCard(store);
    const load2 = view.fileInput.props.onChange(makeFileChangeEvent({
      name: 'backup2.json',
      size: bundleJson.length,
      text: async () => bundleJson,
    }));
    await flushMicrotasks();
    expect(calls).toHaveLength(4);
    expect(calls[3]!.signal?.aborted).toBe(false);

    unmountHarness();
    expect(calls[3]!.signal?.aborted).toBe(true);
    calls[3]!.deferred.resolve(jsonResponse({ ok: true, preview: makePreview('replace') }));
    await load2;
  });

  it('uses the latest restore mode when switching modes while file.text() is pending and allows confirm', async () => {
    const calls: Array<{ body: Record<string, unknown>; signal?: AbortSignal; deferred: Deferred<Response> }> = [];
    globalThis.fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      const deferred = createDeferred<Response>();
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      calls.push({ body, signal: init?.signal ?? undefined, deferred });
      return deferred.promise;
    }) as typeof fetch;

    const store = makeStoreStub();
    let view = renderCard(store);
    const bundleJson = JSON.stringify({ $schema: 'osmat.backup.v1', settings: {} });
    const delayedText = createDeferred<string>();

    const filePromise = view.fileInput.props.onChange(makeFileChangeEvent({
      name: 'delayed.json',
      size: bundleJson.length,
      text: () => delayedText.promise,
    }));
    await flushMicrotasks();

    // Still reading file.text(): no dry-run request has fired yet.
    expect(calls).toHaveLength(0);

    // Switch from merge to replace before file.text() resolves.
    view = renderCard(store);
    view.segmented.props.onChange('replace');
    await flushMicrotasks();
    expect(calls).toHaveLength(0);

    // Now let file.text() succeed: it must issue a single dry-run for 'replace', never 'merge'.
    delayedText.resolve(bundleJson);
    await flushMicrotasks();

    expect(calls).toHaveLength(1);
    expect(calls[0]!.body.dryRun).toBe(true);
    expect(calls[0]!.body.mode).toBe('replace');

    calls[0]!.deferred.resolve(jsonResponse({ ok: true, preview: makePreview('replace') }));
    await filePromise;
    await flushMicrotasks();

    view = renderCard(store);
    expect(view.segmented.props.value).toBe('replace');
    expect(view.alert).toBeUndefined();
    expect(view.previewPanel).toBeDefined();
    expect(extractText(view.previewPanel)).toContain('-2 removed');
    expect(view.confirmBtn?.props.disabled).toBe(false);
    expect(extractText(view.confirmBtn)).toContain('Confirm Replace Restore');

    // Confirming restore posts dryRun: false with mode: 'replace'.
    view.confirmBtn!.props.onClick();
    await flushMicrotasks();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.body.dryRun).toBe(false);
    expect(calls[1]!.body.mode).toBe('replace');

    calls[1]!.deferred.resolve(jsonResponse({ ok: true }));
    await flushMicrotasks();
  });

  it('skips DOM download click and toast when unmounted during an in-flight export', async () => {
    const exportReq = createDeferred<Response>();
    globalThis.fetch = vi.fn(() => exportReq.promise) as typeof fetch;
    const createObjectURL = vi.fn(() => 'blob:test');
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });

    const store = makeStoreStub();
    const view = renderCard(store);
    view.exportBtn!.props.onClick();
    await flushMicrotasks();

    unmountHarness();
    exportReq.resolve(jsonResponse({ $schema: 'osmat.backup.v1', schemaVersion: 1, settings: {} }));
    await flushMicrotasks();

    expect(createObjectURL).not.toHaveBeenCalled();
    expect(store.pushToast).not.toHaveBeenCalled();
  });
});
