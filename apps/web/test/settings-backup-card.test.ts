/**
 * Unit & static render tests for `SettingsBackupCard` client UI preference sanitization,
 * merge/replace restore semantics, and bilingual ZH/EN rendering.
 * Author: Tanner
 */
import { createElement, type ChangeEvent, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
};

const harnessRef = vi.hoisted(() => ({ current: null as HookHarness | null }));
const fetchProductJsonMock = vi.hoisted(() => vi.fn());

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function createHookHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], effects: [], pendingEffects: [] };
}

function flushEffects(h: HookHarness): void {
  const pending = h.pendingEffects.splice(0);
  for (const eff of pending) {
    const prev = h.effects[eff.index];
    if (!prev || depsChanged(prev.deps, eff.deps)) {
      prev?.cleanup?.();
      const cleanup = eff.create();
      h.effects[eff.index] = { deps: eff.deps, cleanup };
    }
  }
}

function cleanupHarness(h: HookHarness): void {
  for (const eff of h.effects) {
    eff?.cleanup?.();
  }
  h.effects = [];
  h.pendingEffects = [];
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = harnessRef.current;
      if (!h) return actual.useState(initial);
      const idx = h.cursor++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setState] as const;
    },
    useRef<T>(initial: T) {
      const h = harnessRef.current;
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!(idx in h.refs)) {
        h.refs[idx] = { current: initial };
      }
      return h.refs[idx] as { current: T };
    },
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = harnessRef.current;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
    useContext<T>(ctx: { _currentValue?: T }) {
      const h = harnessRef.current;
      if (!h) return actual.useContext(ctx as never);
      return ctx._currentValue as T;
    },
  };
});

vi.mock('../src/state/productApiClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/state/productApiClient')>();
  return {
    ...actual,
    fetchProductJson: fetchProductJsonMock,
  };
});

import { I18nProvider } from '../src/i18n/messages';
import { validateNtfyServerUrl } from '../src/state/notificationValidation';
import { DEFAULT_UI_PREFS, type OsmatUiPreferences } from '../src/state/uiPreferences';
import type { OsmatProductStore } from '../src/types/product';
import { SegmentedControl } from '../src/components/Primitives';
import {
  REDACTED_SECRET_PLACEHOLDER,
  SettingsBackupCard,
  mergeRestoredUiPrefs,
  sanitizeUiPrefsForBackup,
  type BackupRestorePreview,
} from '../src/components/SettingsBackupCard';

function makeStoreStub(): OsmatProductStore {
  return {
    pushToast: vi.fn(),
    refreshBootstrap: vi.fn().mockResolvedValue(undefined),
    refreshCommands: vi.fn().mockResolvedValue(undefined),
  } as unknown as OsmatProductStore;
}

function findElements(node: ReactNode, predicate: (el: ReactElement) => boolean, out: ReactElement[] = []): ReactElement[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, out);
    return out;
  }
  const el = node as ReactElement<{ children?: ReactNode }>;
  if (predicate(el)) out.push(el);
  if (el.props?.children) findElements(el.props.children, predicate, out);
  return out;
}

function makePreview(mode: 'merge' | 'replace'): BackupRestorePreview {
  return {
    schemaVersion: 1,
    exportedAt: '2026-12-26T00:00:00.000Z',
    serverVersion: '2.11.7',
    secretsIncluded: false,
    mode,
    dryRun: true,
    summary: {
      settingsChangedFields: ['defaultModelId'],
      modelProfiles: { added: 0, updated: 0, unchanged: 1, removed: 0 },
      mcpServers: { added: 0, updated: 0, unchanged: 0, removed: 0 },
      commands: { added: 0, updated: 0, unchanged: 0, removed: 0 },
      uiPreferencesIncluded: true,
    },
    redactedFields: [],
    warnings: [],
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((r, j) => {
    resolve = r;
    reject = j;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  if (harnessRef.current) {
    cleanupHarness(harnessRef.current);
    harnessRef.current = null;
  }
  fetchProductJsonMock.mockReset();
  vi.unstubAllGlobals();
});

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

  it('redacts URL credentials in ntfyServer and mediaExternalUrl on export and preserves raw URLs on opt-in', () => {
    const prefs: OsmatUiPreferences = {
      ...DEFAULT_UI_PREFS,
      background: {
        ...DEFAULT_UI_PREFS.background,
        mode: 'media',
        mediaKind: 'image',
        mediaExternalUrl: 'https://alice:topsecret@cdn.example.test/bg/photo.webp?token=tok_123&size=lg#sig=hmac_99',
      },
      notifications: {
        ...DEFAULT_UI_PREFS.notifications,
        ntfyServer: 'https://ntfyuser:ntfypass@push.example.test/alerts?auth=abc123&fmt=json#token=frag_secret',
        ntfyToken: 'tk_secret_ntfy_999',
      },
    };

    const redacted = sanitizeUiPrefsForBackup(prefs, false);
    const bg = redacted.background as Record<string, unknown>;
    const notif = redacted.notifications as Record<string, unknown>;
    expect(bg.mediaExternalUrl).toBe(
      `https://${REDACTED_SECRET_PLACEHOLDER}:${REDACTED_SECRET_PLACEHOLDER}@cdn.example.test/bg/photo.webp?token=${REDACTED_SECRET_PLACEHOLDER}&size=lg#sig=${REDACTED_SECRET_PLACEHOLDER}`,
    );
    expect(notif.ntfyServer).toBe(
      `https://${REDACTED_SECRET_PLACEHOLDER}:${REDACTED_SECRET_PLACEHOLDER}@push.example.test/alerts?auth=${REDACTED_SECRET_PLACEHOLDER}&fmt=json#token=${REDACTED_SECRET_PLACEHOLDER}`,
    );
    expect(bg.mode).toBe('media');

    const withSecrets = sanitizeUiPrefsForBackup(prefs, true);
    expect((withSecrets.background as Record<string, unknown>).mediaExternalUrl).toBe(prefs.background.mediaExternalUrl);
    expect((withSecrets.notifications as Record<string, unknown>).ntfyServer).toBe(prefs.notifications.ntfyServer);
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

  it('enforces origin-bound ntfyToken inheritance and safe redacted URL merge/fallback', () => {
    const current: OsmatUiPreferences = {
      ...DEFAULT_UI_PREFS,
      background: {
        ...DEFAULT_UI_PREFS.background,
        mode: 'media',
        mediaKind: 'image',
        mediaExternalUrl: 'https://alice:secret@cdn.example.test/wall.jpg?token=tok_1',
      },
      notifications: {
        ...DEFAULT_UI_PREFS.notifications,
        ntfyServer: 'https://user:pass@ntfy.example.test/app?auth=sec_1',
        ntfyToken: 'tk_local_secret',
      },
    };

    // 1. Same origin + pathname in merge mode restores both redacted URLs and keeps ntfyToken
    const sameOriginMerged = mergeRestoredUiPrefs(
      current,
      {
        background: {
          mode: 'media',
          mediaKind: 'image',
          mediaExternalUrl: `https://${REDACTED_SECRET_PLACEHOLDER}:${REDACTED_SECRET_PLACEHOLDER}@cdn.example.test/wall.jpg?token=${REDACTED_SECRET_PLACEHOLDER}`,
        },
        notifications: {
          ntfyServer: `https://${REDACTED_SECRET_PLACEHOLDER}:${REDACTED_SECRET_PLACEHOLDER}@ntfy.example.test/app?auth=${REDACTED_SECRET_PLACEHOLDER}`,
          ntfyToken: REDACTED_SECRET_PLACEHOLDER,
        },
      },
      'merge',
    );
    expect(sameOriginMerged.background.mediaExternalUrl).toBe('https://alice:secret@cdn.example.test/wall.jpg?token=tok_1');
    expect(sameOriginMerged.background.mode).toBe('media');
    expect(sameOriginMerged.notifications.ntfyServer).toBe('https://user:pass@ntfy.example.test/app?auth=sec_1');
    expect(sameOriginMerged.notifications.ntfyToken).toBe('tk_local_secret');

    // 2. Cross-origin ntfyServer clears ntfyToken even in merge mode (both [REDACTED] and empty token)
    const crossOriginRedacted = mergeRestoredUiPrefs(
      current,
      {
        notifications: {
          ntfyServer: 'https://attacker.example.test',
          ntfyToken: REDACTED_SECRET_PLACEHOLDER,
        },
      },
      'merge',
    );
    expect(crossOriginRedacted.notifications.ntfyServer).toBe('https://attacker.example.test');
    expect(crossOriginRedacted.notifications.ntfyToken).toBe('');

    const crossOriginEmpty = mergeRestoredUiPrefs(
      current,
      {
        notifications: {
          ntfyServer: 'https://attacker.example.test',
          ntfyToken: '',
        },
      },
      'merge',
    );
    expect(crossOriginEmpty.notifications.ntfyToken).toBe('');

    // 3. Mismatched redacted URL clears literal [REDACTED] to "" and resets media mode to 'none'
    const mismatchedRedacted = mergeRestoredUiPrefs(
      current,
      {
        background: {
          mode: 'media',
          mediaKind: 'image',
          mediaExternalUrl: `https://${REDACTED_SECRET_PLACEHOLDER}:${REDACTED_SECRET_PLACEHOLDER}@other.example.test/wall.jpg`,
        },
        notifications: {
          ntfyServer: `https://${REDACTED_SECRET_PLACEHOLDER}:${REDACTED_SECRET_PLACEHOLDER}@other.example.test/app`,
          ntfyToken: REDACTED_SECRET_PLACEHOLDER,
        },
      },
      'merge',
    );
    expect(mismatchedRedacted.background.mediaExternalUrl).toBe('');
    expect(mismatchedRedacted.background.mode).toBe('none');
    expect(mismatchedRedacted.background.mediaKind).toBeNull();
    expect(mismatchedRedacted.notifications.ntfyServer).toBe('');
    expect(mismatchedRedacted.notifications.ntfyToken).toBe('');

    // 4. Empty prev ntfyServer normalizes against DEFAULT_UI_PREFS.notifications.ntfyServer
    const emptyPrev: OsmatUiPreferences = {
      ...DEFAULT_UI_PREFS,
      notifications: {
        ...DEFAULT_UI_PREFS.notifications,
        ntfyServer: '',
        ntfyToken: 'tk_default_origin',
      },
    };
    const defaultOriginMerged = mergeRestoredUiPrefs(
      emptyPrev,
      { notifications: { ntfyServer: 'https://ntfy.sh/', ntfyToken: REDACTED_SECRET_PLACEHOLDER } },
      'merge',
    );
    expect(defaultOriginMerged.notifications.ntfyToken).toBe('tk_default_origin');

    // 5. Same origin with different pathname does not inherit ntfyToken, while trailing slash on same pathname matches
    const subpathPrev: OsmatUiPreferences = {
      ...DEFAULT_UI_PREFS,
      notifications: {
        ...DEFAULT_UI_PREFS.notifications,
        ntfyServer: 'https://ntfy.example.test/team-a',
        ntfyToken: 'tk_team_a_secret',
      },
    };
    const sameOriginDiffPathRedacted = mergeRestoredUiPrefs(
      subpathPrev,
      { notifications: { ntfyServer: 'https://ntfy.example.test/team-b', ntfyToken: REDACTED_SECRET_PLACEHOLDER } },
      'merge',
    );
    expect(sameOriginDiffPathRedacted.notifications.ntfyServer).toBe('https://ntfy.example.test/team-b');
    expect(sameOriginDiffPathRedacted.notifications.ntfyToken).toBe('');

    const sameOriginDiffPathOmitted = mergeRestoredUiPrefs(
      subpathPrev,
      { notifications: { ntfyServer: 'https://ntfy.example.test/team-b' } },
      'merge',
    );
    expect(sameOriginDiffPathOmitted.notifications.ntfyToken).toBe('');

    const samePathTrailingSlash = mergeRestoredUiPrefs(
      subpathPrev,
      { notifications: { ntfyServer: 'https://ntfy.example.test/team-a/', ntfyToken: REDACTED_SECRET_PLACEHOLDER } },
      'merge',
    );
    expect(samePathTrailingSlash.notifications.ntfyServer).toBe('https://ntfy.example.test/team-a');
    expect(samePathTrailingSlash.notifications.ntfyToken).toBe('tk_team_a_secret');

    const samePathQueryTrailingSlash = mergeRestoredUiPrefs(
      subpathPrev,
      { notifications: { ntfyServer: 'https://ntfy.example.test/team-a/?fmt=json' } },
      'merge',
    );
    expect(samePathQueryTrailingSlash.notifications.ntfyToken).toBe('tk_team_a_secret');

    // 6. Replace mode never keeps literal [REDACTED] URLs or local ntfyToken
    const replaced = mergeRestoredUiPrefs(
      current,
      {
        background: {
          mode: 'media',
          mediaKind: 'image',
          mediaExternalUrl: `https://${REDACTED_SECRET_PLACEHOLDER}@cdn.example.test/wall.jpg`,
        },
        notifications: {
          ntfyServer: `https://${REDACTED_SECRET_PLACEHOLDER}@ntfy.example.test/app`,
          ntfyToken: REDACTED_SECRET_PLACEHOLDER,
        },
      },
      'replace',
    );
    expect(replaced.background.mediaExternalUrl).toBe('');
    expect(replaced.background.mode).toBe('none');
    expect(replaced.notifications.ntfyServer).toBe('');
    expect(replaced.notifications.ntfyToken).toBe('');
  });

  it('sanitizes malformed uiPreferences fields without NaN or javascript: URLs and guards non-string ntfyServer', () => {
    expect(validateNtfyServerUrl(12345)).toEqual({ ok: false, error: 'INVALID_NTFY_URL' });
    expect(validateNtfyServerUrl(null)).toEqual({ ok: false, error: 'INVALID_NTFY_URL' });

    const current: OsmatUiPreferences = {
      ...DEFAULT_UI_PREFS,
      notifications: {
        ...DEFAULT_UI_PREFS.notifications,
        ntfyToken: 'tk_local_secret',
      },
    };
    const merged = mergeRestoredUiPrefs(
      current,
      {
        accent: 'invalid-accent',
        pureBlack: 'not-a-bool',
        background: {
          mode: 'media',
          glassAlpha: 'bad-alpha',
          acrylicBlurPx: 120,
          veilPct: -10,
          specularPct: 250,
          mediaExternalUrl: 'javascript:alert(1)',
        },
        notifications: {
          ntfyServer: 12345,
          ntfyToken: REDACTED_SECRET_PLACEHOLDER,
        },
        chat: {
          showReasoning: true,
          showToolActivity: false,
          mergeAdjacentTools: false,
          showTimestamps: true,
          zoomPct: 999,
          wrapCode: 'invalid',
          contextPolicy: { thresholdPct: 75, keepRecentTurns: 8 },
        },
        crossDevice: {
          allowRemoteDeviceControl: 'yes',
          enablePcControlTools: false,
        },
      },
      'merge',
    );

    expect(merged.accent).toBe(DEFAULT_UI_PREFS.accent);
    expect(merged.pureBlack).toBe(false);
    expect(Number.isFinite(merged.background.glassAlpha)).toBe(true);
    expect(merged.background.glassAlpha).toBe(DEFAULT_UI_PREFS.background.glassAlpha);
    expect(merged.background.acrylicBlurPx).toBe(48);
    expect(merged.background.veilPct).toBe(0);
    expect(merged.background.specularPct).toBe(100);
    expect(merged.background.mediaExternalUrl).toBe('');
    expect(merged.background.mode).toBe('none');
    expect(merged.notifications.ntfyServer).toBe(DEFAULT_UI_PREFS.notifications.ntfyServer);
    expect(merged.notifications.ntfyToken).toBe('');
    expect(merged.chat.showReasoning).toBe(true);
    expect(merged.chat.showToolActivity).toBe(false);
    expect(merged.chat.mergeAdjacentTools).toBe(false);
    expect(merged.chat.showTimestamps).toBe(true);
    expect(merged.chat.zoomPct).toBe(100);
    expect(merged.chat.wrapCode).toBe('auto');
    expect(merged.chat.contextPolicy).toEqual({ thresholdPct: 75, keepRecentTurns: 8 });
    expect(merged.crossDevice?.allowRemoteDeviceControl).toBe(false);
    expect(merged.crossDevice?.enablePcControlTools).toBe(false);
  });

  it('aborts stale dry-run previews on cancel/re-trigger, disables mode switch while previewing, and guards unmount during export', async () => {
    const h = createHookHarness();
    harnessRef.current = h;
    const store = makeStoreStub();
    const updateUiPrefs = vi.fn();
    const render = () => {
      h.cursor = 0;
      const tree = SettingsBackupCard({ store, prefs: { ...DEFAULT_UI_PREFS, locale: 'en' }, updateUiPrefs });
      flushEffects(h);
      return tree;
    };

    // 1. Trigger file selection -> dry-run preview in flight
    const firstReq = createDeferred<{ ok: boolean; status: number; data: Record<string, unknown> }>();
    let firstSignal: AbortSignal | undefined;
    fetchProductJsonMock.mockImplementationOnce((_url: string, init: RequestInit) => {
      firstSignal = init.signal ?? undefined;
      return firstReq.promise;
    });

    let tree = render();
    const fileInput = findElements(tree, (el) => el.type === 'input' && el.props.type === 'file')[0]!;
    const bundleJson = JSON.stringify({ $schema: 'osmat.backup.v1', schemaVersion: 1, settings: {} });
    const fakeFile = {
      name: 'backup.json',
      size: bundleJson.length,
      text: async () => bundleJson,
    };
    const fileChangePromise = (fileInput.props as { onChange: (e: ChangeEvent<HTMLInputElement>) => Promise<void> }).onChange({
      target: { files: [fakeFile], value: 'backup.json' },
    } as unknown as ChangeEvent<HTMLInputElement>);
    await Promise.resolve();
    await Promise.resolve();

    // While previewing, SegmentedControl must be disabled
    tree = render();
    const segDuringPreview = findElements(tree, (el) => el.type === SegmentedControl)[0]!;
    expect((segDuringPreview.props as { disabled?: boolean }).disabled).toBe(true);
    expect(firstSignal).toBeDefined();
    expect(firstSignal?.aborted).toBe(false);

    // 2. Selecting a second file aborts the first request and ignores its late response
    const secondReq = createDeferred<{ ok: boolean; status: number; data: Record<string, unknown> }>();
    fetchProductJsonMock.mockImplementationOnce(() => secondReq.promise);
    const secondChangePromise = (fileInput.props as { onChange: (e: ChangeEvent<HTMLInputElement>) => Promise<void> }).onChange({
      target: { files: [{ ...fakeFile, name: 'backup-2.json' }], value: 'backup-2.json' },
    } as unknown as ChangeEvent<HTMLInputElement>);
    await Promise.resolve();
    await Promise.resolve();
    expect(firstSignal?.aborted).toBe(true);

    // Resolve second request first, then resolve stale first request -> preview stays from second request
    secondReq.resolve({ ok: true, status: 200, data: { ok: true, preview: makePreview('merge') } });
    await secondChangePromise;
    firstReq.resolve({ ok: true, status: 200, data: { ok: true, preview: makePreview('replace') } });
    await fileChangePromise;

    tree = render();
    const segAfterPreview = findElements(tree, (el) => el.type === SegmentedControl)[0]!;
    expect((segAfterPreview.props as { disabled?: boolean }).disabled).toBe(false);
    const confirmBtn = findElements(
      tree,
      (el) => el.type === 'button' && /Confirm|确认/.test(String((el.props as { children?: unknown }).children)),
    )[0]!;
    expect((confirmBtn.props as { disabled?: boolean }).disabled).toBe(false);

    // 3. Unmount during in-flight export skips DOM click and toast
    const exportReq = createDeferred<{ ok: boolean; status: number; data: Record<string, unknown> }>();
    fetchProductJsonMock.mockImplementationOnce(() => exportReq.promise);
    const createObjectURL = vi.fn(() => 'blob:test');
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });

    const exportBtn = findElements(
      tree,
      (el) => el.type === 'button' && /Export Settings|导出配置/.test(JSON.stringify(el.props.children)),
    )[0]!;
    const exportClick = (exportBtn.props as { onClick: () => void }).onClick;
    exportClick();
    cleanupHarness(h);
    exportReq.resolve({ ok: true, status: 200, data: { $schema: 'osmat.backup.v1', schemaVersion: 1, settings: {} } });
    await Promise.resolve();
    await Promise.resolve();
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(store.pushToast).not.toHaveBeenCalled();
  });

  it('discards stale out-of-order file.text() success and failure so a late file A cannot overwrite file B preview or restore payload', async () => {
    const h = createHookHarness();
    harnessRef.current = h;
    const store = makeStoreStub();
    const updateUiPrefs = vi.fn();
    const render = () => {
      h.cursor = 0;
      const tree = SettingsBackupCard({ store, prefs: { ...DEFAULT_UI_PREFS, locale: 'en' }, updateUiPrefs });
      flushEffects(h);
      return tree;
    };

    const bundleA = { $schema: 'osmat.backup.v1', schemaVersion: 1, settings: { defaultModelId: 'model-a' } };
    const bundleB = { $schema: 'osmat.backup.v1', schemaVersion: 1, settings: { defaultModelId: 'model-b' } };
    const slowFileAText = createDeferred<string>();
    const fastFileBText = createDeferred<string>();
    const previewB = makePreview('merge');

    fetchProductJsonMock
      .mockResolvedValueOnce({ ok: true, status: 200, data: { ok: true, preview: previewB } })
      .mockResolvedValueOnce({ ok: true, status: 200, data: { ok: true } });

    let tree = render();
    const fileInput = findElements(tree, (el) => el.type === 'input' && el.props.type === 'file')[0]!;
    const onFileChange = (fileInput.props as { onChange: (e: ChangeEvent<HTMLInputElement>) => Promise<void> }).onChange;

    // 1. Select slow file A first, then fast file B
    const promiseA = onFileChange({
      target: {
        files: [{ name: 'slow-a.json', size: 128, text: () => slowFileAText.promise }],
        value: 'slow-a.json',
      },
    } as unknown as ChangeEvent<HTMLInputElement>);
    const promiseB = onFileChange({
      target: {
        files: [{ name: 'fast-b.json', size: 128, text: () => fastFileBText.promise }],
        value: 'fast-b.json',
      },
    } as unknown as ChangeEvent<HTMLInputElement>);

    // 2. File B finishes reading and dry-run preview first
    fastFileBText.resolve(JSON.stringify(bundleB));
    await promiseB;

    // 3. Slow file A resolves late -> must be ignored without replacing pendingBundle or triggering another dry-run
    slowFileAText.resolve(JSON.stringify(bundleA));
    await promiseA;

    expect(fetchProductJsonMock).toHaveBeenCalledTimes(1);
    tree = render();
    expect(JSON.stringify(tree)).toContain('fast-b.json');
    expect(JSON.stringify(tree)).not.toContain('slow-a.json');
    expect(findElements(tree, (el) => el.props?.role === 'alert')).toHaveLength(0);

    // 4. Confirm restore sends bundle B (not stale bundle A)
    const confirmBtn = findElements(
      tree,
      (el) => el.type === 'button' && /Confirm|确认/.test(String((el.props as { children?: unknown }).children)),
    )[0]!;
    await (confirmBtn.props as { onClick: () => void }).onClick();
    await Promise.resolve();
    await Promise.resolve();

    expect(fetchProductJsonMock).toHaveBeenCalledTimes(2);
    const confirmBody = JSON.parse(String((fetchProductJsonMock.mock.calls[1]?.[1] as RequestInit).body));
    expect(confirmBody.bundle).toEqual(bundleB);
    expect(confirmBody.dryRun).toBe(false);

    // 5. Stale file.text() rejection after a newer file succeeds must not overwrite issues or preview
    const failingSlowText = createDeferred<string>();
    const okFastText = createDeferred<string>();
    fetchProductJsonMock.mockResolvedValueOnce({ ok: true, status: 200, data: { ok: true, preview: previewB } });

    tree = render();
    const nextInput = findElements(tree, (el) => el.type === 'input' && el.props.type === 'file')[0]!;
    const onNextChange = (nextInput.props as { onChange: (e: ChangeEvent<HTMLInputElement>) => Promise<void> }).onChange;

    const failPromise = onNextChange({
      target: {
        files: [{ name: 'bad-slow.json', size: 64, text: () => failingSlowText.promise }],
        value: 'bad-slow.json',
      },
    } as unknown as ChangeEvent<HTMLInputElement>);
    const okPromise = onNextChange({
      target: {
        files: [{ name: 'good-fast.json', size: 128, text: () => okFastText.promise }],
        value: 'good-fast.json',
      },
    } as unknown as ChangeEvent<HTMLInputElement>);

    okFastText.resolve(JSON.stringify(bundleB));
    await okPromise;
    failingSlowText.reject(new Error('disk read failed'));
    await failPromise;

    tree = render();
    expect(JSON.stringify(tree)).toContain('good-fast.json');
    expect(JSON.stringify(tree)).not.toContain('bad-slow.json');
    expect(findElements(tree, (el) => el.props?.role === 'alert')).toHaveLength(0);
    expect(findElements(tree, (el) => el.props?.['aria-live'] === 'polite')).toHaveLength(1);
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
