/**
 * Unit & Behavioral Tests for Customizable Keyboard Shortcuts (`custom-keyboard-shortcuts.test.ts`).
 * Covers sanitization, cross-platform event.code recording, conflict detection, dynamic global guard,
 * localStorage persistence, and KeyboardShortcutsModal interactive recording/toggle/reset flows.
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  KEYBOARD_SHORTCUTS,
  filterShortcutGroups,
  type ShortcutPlatform,
} from '../src/constants/keyboardShortcuts';
import { MESSAGES, type OsmatLocale } from '../src/i18n/messages';
import {
  CURRENT_CHAT_SCHEMA_VER,
  DEFAULT_UI_PREFS,
  readStoredUiPrefs,
} from '../src/state/uiPreferences';
import { UI_PREFS_STORAGE_KEY } from '../src/utils/useDocumentMetadata';
import {
  RECORDING_SHORTCUT_SELECTOR,
  resolveGlobalShortcutAction,
  type GlobalShortcutContext,
  type GlobalShortcutKeyEventLike,
  type ModalShortcutDocLike,
} from '../src/utils/globalShortcutGuard';
import {
  CUSTOMIZABLE_SHORTCUT_IDS,
  eventToShortcutCombo,
  findShortcutConflict,
  getShortcutKeybindingsSnapshot,
  matchesShortcutCombo,
  resetShortcutEntry,
  resolveShortcutEntries,
  resolveShortcutEntry,
  sanitizeShortcutKeybindings,
  setShortcutEnabled,
  type ShortcutKeybindingsMap,
} from '../src/utils/shortcutKeybindings';

function collectElements(
  node: ReactNode,
  out: ReactElement<Record<string, unknown>>[] = [],
): ReactElement<Record<string, unknown>>[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.props) {
    out.push(el);
    collectElements(el.props.children as ReactNode, out);
  }
  return out;
}

function collectText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (!node || typeof node !== 'object') return '';
  if (Array.isArray(node)) return node.map(collectText).join(' ');
  const el = node as ReactElement<{ children?: ReactNode }>;
  return collectText(el.props?.children);
}

function makeKeyEvent(overrides: Partial<GlobalShortcutKeyEventLike>): GlobalShortcutKeyEventLike {
  return {
    key: '',
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    ...overrides,
  };
}

function makeContext(overrides: Partial<GlobalShortcutContext> = {}): GlobalShortcutContext {
  return {
    settingsOpen: false,
    commandPaletteOpen: false,
    checkpointsModalOpen: false,
    shortcutsModalOpen: false,
    dovetEnabled: true,
    hasActiveChat: true,
    ...overrides,
  };
}

describe('shortcutKeybindings pure logic', () => {
  it('marks exactly the 8 customizable actions and keeps structural keys read-only', () => {
    expect([...CUSTOMIZABLE_SHORTCUT_IDS].sort()).toEqual([
      'chat-find',
      'cmdk-toggle',
      'composer-model-effort',
      'nav-open-dovet',
      'nav-sidebar-search',
      'panel-left-sidebar',
      'panel-right-sidebar',
      'shortcuts-toggle',
    ]);
    const readonlyIds = KEYBOARD_SHORTCUTS.filter((e) => !e.customizable).map((e) => e.id).sort();
    expect(readonlyIds).toEqual([
      'cmdk-navigate',
      'cmdk-run',
      'composer-autocomplete',
      'composer-newline',
      'composer-send',
      'panel-dismiss',
    ]);
  });

  it('sanitizes keybindings by stripping unknown, structural, invalid, and default-matching entries', () => {
    const cleaned = sanitizeShortcutKeybindings({
      'cmdk-toggle': { binding: ['Shift', 'Mod', 'P'] },
      'panel-left-sidebar': { enabled: false },
      'panel-right-sidebar': { binding: ['Mod', 'I'] }, // matches default, omitted
      'composer-send': { binding: ['Mod', 'Enter'] }, // structural, ignored
      'unknown-action': { binding: ['Mod', 'Z'] },
      'chat-find': { binding: ['A'] }, // bare letter without modifier, ignored
      'nav-open-dovet': { binding: ['F8'] }, // function key allowed standalone
      'shortcuts-toggle': { binding: ['Mod'] }, // lone modifier, ignored
    });

    expect(cleaned).toEqual({
      'cmdk-toggle': { binding: ['Mod', 'Shift', 'P'] },
      'panel-left-sidebar': { enabled: false },
      'nav-open-dovet': { binding: ['F8'] },
    });
  });

  it('normalizes event.code across macOS Option/Shift layouts and rejects lone modifiers or IME', () => {
    // macOS Option+1 produces '¡' in event.key, but event.code is 'Digit1'
    expect(
      eventToShortcutCombo(makeKeyEvent({ key: '¡', code: 'Digit1', altKey: true }), 'mac'),
    ).toEqual(['Alt', '1']);
    // macOS Cmd+Shift+/ produces '?' in event.key, event.code is 'Slash'
    expect(
      eventToShortcutCombo(makeKeyEvent({ key: '?', code: 'Slash', metaKey: true, shiftKey: true }), 'mac'),
    ).toEqual(['Mod', 'Shift', '/']);
    // Windows/Linux Ctrl+Shift+P records as Mod+Shift+P
    expect(
      eventToShortcutCombo(makeKeyEvent({ key: 'P', code: 'KeyP', ctrlKey: true, shiftKey: true }), 'other'),
    ).toEqual(['Mod', 'Shift', 'P']);
    // Reject lone modifiers, IME composition, and bare keys
    expect(eventToShortcutCombo(makeKeyEvent({ key: 'Control', ctrlKey: true }), 'other')).toBeNull();
    expect(eventToShortcutCombo(makeKeyEvent({ key: 'k', code: 'KeyK', ctrlKey: true, isComposing: true }), 'other')).toBeNull();
    expect(eventToShortcutCombo(makeKeyEvent({ key: 'k', code: 'KeyK' }), 'other')).toBeNull();
  });

  it('matches Mod, literal Ctrl, Alt, and Shift combos accurately across mac and non-mac platforms', () => {
    expect(matchesShortcutCombo(makeKeyEvent({ key: 'M', code: 'KeyM', ctrlKey: true, shiftKey: true }), ['Ctrl', 'Shift', 'M'], 'other')).toBe(true);
    expect(matchesShortcutCombo(makeKeyEvent({ key: 'M', code: 'KeyM', metaKey: true, shiftKey: true }), ['Ctrl', 'Shift', 'M'], 'other')).toBe(false);
    expect(matchesShortcutCombo(makeKeyEvent({ key: 'p', code: 'KeyP', metaKey: true, shiftKey: true }), ['Mod', 'Shift', 'P'], 'other')).toBe(true);
    expect(matchesShortcutCombo(makeKeyEvent({ key: 'p', code: 'KeyP', ctrlKey: true, shiftKey: true }), ['Mod', 'Shift', 'P'], 'other')).toBe(true);

    // On macOS, Mod is strictly Meta (Cmd), Ctrl is strictly Control, and Mod+Ctrl requires both
    expect(matchesShortcutCombo(makeKeyEvent({ key: 'k', code: 'KeyK', metaKey: true }), ['Mod', 'K'], 'mac')).toBe(true);
    expect(matchesShortcutCombo(makeKeyEvent({ key: 'k', code: 'KeyK', ctrlKey: true }), ['Mod', 'K'], 'mac')).toBe(false);
    expect(matchesShortcutCombo(makeKeyEvent({ key: 'k', code: 'KeyK', ctrlKey: true, metaKey: true }), ['Mod', 'K'], 'mac')).toBe(false);
    expect(matchesShortcutCombo(makeKeyEvent({ key: 'k', code: 'KeyK', ctrlKey: true }), ['Ctrl', 'K'], 'mac')).toBe(true);
    expect(matchesShortcutCombo(makeKeyEvent({ key: 'k', code: 'KeyK', metaKey: true }), ['Ctrl', 'K'], 'mac')).toBe(false);
    expect(matchesShortcutCombo(makeKeyEvent({ key: 'k', code: 'KeyK', ctrlKey: true, metaKey: true }), ['Ctrl', 'K'], 'mac')).toBe(false);
    expect(matchesShortcutCombo(makeKeyEvent({ key: 'k', code: 'KeyK', ctrlKey: true, metaKey: true }), ['Mod', 'Ctrl', 'K'], 'mac')).toBe(true);
    expect(matchesShortcutCombo(makeKeyEvent({ key: 'k', code: 'KeyK', metaKey: true }), ['Mod', 'Ctrl', 'K'], 'mac')).toBe(false);
    expect(matchesShortcutCombo(makeKeyEvent({ key: 'k', code: 'KeyK', ctrlKey: true }), ['Mod', 'Ctrl', 'K'], 'mac')).toBe(false);
  });

  it('detects conflicts against enabled shortcuts, ignores self and disabled entries, and respects platform modifiers', () => {
    // Mod+K conflicts with cmdk-toggle when assigning to panel-left-sidebar
    const conflict = findShortcutConflict('panel-left-sidebar', ['Mod', 'K'], {}, 'other');
    expect(conflict?.entryId).toBe('cmdk-toggle');

    // No self-conflict
    expect(findShortcutConflict('cmdk-toggle', ['Mod', 'K'], {}, 'other')).toBeNull();

    // Disabled entry does not conflict
    expect(
      findShortcutConflict('panel-left-sidebar', ['Mod', 'K'], { 'cmdk-toggle': { enabled: false } }, 'other'),
    ).toBeNull();

    // Ctrl+K conflicts with Mod+K on Windows/Linux, but is distinct from Cmd+K on macOS
    expect(findShortcutConflict('panel-left-sidebar', ['Ctrl', 'K'], {}, 'other')?.entryId).toBe('cmdk-toggle');
    expect(findShortcutConflict('panel-left-sidebar', ['Ctrl', 'K'], {}, 'mac')).toBeNull();
  });

  it('searches effective resolved bindings in filterShortcutGroups', () => {
    const resolved = resolveShortcutEntries({ 'cmdk-toggle': { binding: ['Mod', 'Shift', 'P'] } });
    const groups = filterShortcutGroups('Ctrl+Shift+P', { entries: resolved });
    const ids = groups.flatMap((g) => g.entries.map((e) => e.id));
    expect(ids).toContain('cmdk-toggle');
  });

  it('blocks re-enabling or per-item resetting a shortcut when another enabled entry holds the same combo', () => {
    // Transition 1: disable left sidebar (Mod+B) -> assign Mod+B to right sidebar -> re-enable left sidebar
    const disabledLeft = setShortcutEnabled('panel-left-sidebar', false, {}, 'other');
    expect(disabledLeft.ok).toBe(true);
    expect(findShortcutConflict('panel-right-sidebar', ['Mod', 'B'], disabledLeft.keybindings, 'other')).toBeNull();

    const rightTakesModB = sanitizeShortcutKeybindings({
      ...disabledLeft.keybindings,
      'panel-right-sidebar': { binding: ['Mod', 'B'], enabled: true },
    });
    const reenableLeft = setShortcutEnabled('panel-left-sidebar', true, rightTakesModB, 'other');
    expect(reenableLeft.ok).toBe(false);
    expect(reenableLeft.conflict?.entryId).toBe('panel-right-sidebar');
    expect(reenableLeft.combo).toEqual(['Mod', 'B']);
    expect(reenableLeft.keybindings).toEqual(rightTakesModB);
    expect(resolveShortcutEntry('panel-left-sidebar', reenableLeft.keybindings)?.enabled).toBe(false);

    // Transition 2: remap left sidebar -> assign default Mod+B to right sidebar -> reset left sidebar
    const leftRemapped = sanitizeShortcutKeybindings({
      'panel-left-sidebar': { binding: ['Mod', 'Shift', 'L'] },
      'panel-right-sidebar': { binding: ['Mod', 'B'] },
    });
    const resetLeft = resetShortcutEntry('panel-left-sidebar', leftRemapped, 'other');
    expect(resetLeft.ok).toBe(false);
    expect(resetLeft.conflict?.entryId).toBe('panel-right-sidebar');
    expect(resetLeft.combo).toEqual(['Mod', 'B']);
    expect(resetLeft.keybindings).toEqual(leftRemapped);

    // Once the conflicting right-sidebar entry is disabled, both re-enable and reset succeed
    const rightDisabled = setShortcutEnabled('panel-right-sidebar', false, leftRemapped, 'other');
    expect(rightDisabled.ok).toBe(true);
    const resetAfterResolve = resetShortcutEntry('panel-left-sidebar', rightDisabled.keybindings, 'other');
    expect(resetAfterResolve.ok).toBe(true);
    expect(resetAfterResolve.keybindings).toEqual({
      'panel-right-sidebar': { binding: ['Mod', 'B'], enabled: false },
    });

    // macOS modifier parity: Ctrl+B on right sidebar does not block re-enabling Cmd+B (Mod+B) on left sidebar
    const macDisabledLeft: ShortcutKeybindingsMap = {
      'panel-left-sidebar': { enabled: false },
      'panel-right-sidebar': { binding: ['Ctrl', 'B'] },
    };
    expect(setShortcutEnabled('panel-left-sidebar', true, macDisabledLeft, 'mac').ok).toBe(true);
    expect(setShortcutEnabled('panel-left-sidebar', true, macDisabledLeft, 'other').ok).toBe(false);
  });
});

describe('dynamic globalShortcutGuard resolution', () => {
  it('resolves remapped shortcuts and ignores old default or disabled bindings', () => {
    const keybindings: ShortcutKeybindingsMap = {
      'cmdk-toggle': { binding: ['Mod', 'Shift', 'P'] },
      'panel-left-sidebar': { enabled: false },
    };

    expect(
      resolveGlobalShortcutAction(makeKeyEvent({ key: 'k', code: 'KeyK', ctrlKey: true }), makeContext({ keybindings }), null),
    ).toBeNull();
    expect(
      resolveGlobalShortcutAction(makeKeyEvent({ key: 'P', code: 'KeyP', ctrlKey: true, shiftKey: true }), makeContext({ keybindings }), null),
    ).toBe('toggle-command-palette');
    expect(
      resolveGlobalShortcutAction(makeKeyEvent({ key: 'b', code: 'KeyB', ctrlKey: true }), makeContext({ keybindings }), null),
    ).toBeNull();
  });

  it('pauses all global shortcuts while recording is active via context or DOM attribute', () => {
    const recordingDoc: ModalShortcutDocLike = {
      querySelector: (selector) => (selector === RECORDING_SHORTCUT_SELECTOR ? ({} as Element) : null),
    };
    expect(
      resolveGlobalShortcutAction(
        makeKeyEvent({ key: '/', code: 'Slash', ctrlKey: true }),
        makeContext({ shortcutsModalOpen: true, shortcutRecording: true }),
        null,
      ),
    ).toBeNull();
    expect(
      resolveGlobalShortcutAction(
        makeKeyEvent({ key: '/', code: 'Slash', ctrlKey: true }),
        makeContext({ shortcutsModalOpen: true }),
        recordingDoc,
      ),
    ).toBeNull();
  });
});

describe('uiPreferences keybindings persistence', () => {
  const origWindow = globalThis.window;

  afterEach(() => {
    vi.unstubAllGlobals();
    (globalThis as Record<string, unknown>).window = origWindow;
  });

  it('sanitizes stored keybindings on readStoredUiPrefs', () => {
    const storage = new Map<string, string>([
      [
        UI_PREFS_STORAGE_KEY,
        JSON.stringify({
          locale: 'en',
          keybindings: {
            'cmdk-toggle': { binding: ['Mod', 'Shift', 'P'] },
            'composer-send': { binding: ['Mod', 'Enter'] },
            'panel-right-sidebar': { enabled: false },
          },
        }),
      ],
    ]);
    (globalThis as Record<string, unknown>).window = {
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => storage.set(k, v),
        removeItem: (k: string) => storage.delete(k),
      },
    };

    const prefs = readStoredUiPrefs();
    expect(prefs.keybindings).toEqual({
      'cmdk-toggle': { binding: ['Mod', 'Shift', 'P'] },
      'panel-right-sidebar': { enabled: false },
    });
    expect(resolveShortcutEntry('cmdk-toggle', prefs.keybindings)?.bindings).toEqual([['Mod', 'Shift', 'P']]);
  });

  it('keeps recording, conflict detection, persistence, and resolveGlobalShortcutAction aligned on simulated MacIntel and non-mac defaults', () => {
    const storage = new Map<string, string>();
    (globalThis as Record<string, unknown>).window = {
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => storage.set(k, v),
        removeItem: (k: string) => storage.delete(k),
      },
    };

    // 1. Simulated MacIntel: Ctrl+K for panel-left-sidebar, default Cmd+K for cmdk-toggle, Ctrl+Cmd+K for panel-right-sidebar
    vi.stubGlobal('navigator', { platform: 'MacIntel', userAgent: 'Macintosh; Intel Mac OS X' });

    const recordedCtrlK = eventToShortcutCombo(makeKeyEvent({ key: 'k', code: 'KeyK', ctrlKey: true }));
    expect(recordedCtrlK).toEqual(['Ctrl', 'K']);
    expect(findShortcutConflict('panel-left-sidebar', recordedCtrlK!, {})).toBeNull();

    const savedMac = sanitizeShortcutKeybindings({
      'panel-left-sidebar': { binding: recordedCtrlK!, enabled: true },
    });
    storage.set(UI_PREFS_STORAGE_KEY, JSON.stringify({ locale: 'en', keybindings: savedMac }));
    const loadedMac = readStoredUiPrefs();
    expect(loadedMac.keybindings).toEqual({ 'panel-left-sidebar': { binding: ['Ctrl', 'K'] } });

    const macCtx = makeContext({ keybindings: loadedMac.keybindings });
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: 'k', code: 'KeyK', ctrlKey: true }), macCtx, null)).toBe('toggle-left-sidebar');
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: 'k', code: 'KeyK', metaKey: true }), macCtx, null)).toBe('toggle-command-palette');
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: 'k', code: 'KeyK', ctrlKey: true, metaKey: true }), macCtx, null)).toBeNull();

    // Binding Ctrl+Cmd+K to panel-right-sidebar is also distinct on macOS
    const recordedCtrlCmdK = eventToShortcutCombo(makeKeyEvent({ key: 'k', code: 'KeyK', ctrlKey: true, metaKey: true }));
    expect(recordedCtrlCmdK).toEqual(['Mod', 'Ctrl', 'K']);
    expect(findShortcutConflict('panel-right-sidebar', recordedCtrlCmdK!, loadedMac.keybindings)).toBeNull();

    const savedMacBoth = sanitizeShortcutKeybindings({
      ...loadedMac.keybindings,
      'panel-right-sidebar': { binding: recordedCtrlCmdK!, enabled: true },
    });
    storage.set(UI_PREFS_STORAGE_KEY, JSON.stringify({ locale: 'en', keybindings: savedMacBoth }));
    const loadedMacBoth = readStoredUiPrefs();
    const macBothCtx = makeContext({ keybindings: loadedMacBoth.keybindings });
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: 'k', code: 'KeyK', ctrlKey: true }), macBothCtx, null)).toBe('toggle-left-sidebar');
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: 'k', code: 'KeyK', metaKey: true }), macBothCtx, null)).toBe('toggle-command-palette');
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: 'k', code: 'KeyK', ctrlKey: true, metaKey: true }), macBothCtx, null)).toBe('toggle-right-sidebar');

    // 2. Non-mac default: Ctrl+K conflicts with Mod+K (cmdk-toggle), and default Mod+K accepts both Ctrl+K and Meta+K
    vi.stubGlobal('navigator', { platform: 'Win32', userAgent: 'Windows NT 10.0' });
    expect(eventToShortcutCombo(makeKeyEvent({ key: 'k', code: 'KeyK', ctrlKey: true }))).toEqual(['Mod', 'K']);
    expect(findShortcutConflict('panel-left-sidebar', ['Ctrl', 'K'], {})?.entryId).toBe('cmdk-toggle');

    const nonMacCtx = makeContext();
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: 'k', code: 'KeyK', ctrlKey: true }), nonMacCtx, null)).toBe('toggle-command-palette');
    expect(resolveGlobalShortcutAction(makeKeyEvent({ key: 'k', code: 'KeyK', metaKey: true }), nonMacCtx, null)).toBe('toggle-command-palette');
  });

  it('hydrates keybindings alongside #1211 leaf sanitization, resolves stored same-key conflicts, and resets defaults on corruption or reset', () => {
    const storage = new Map<string, string>();
    (globalThis as Record<string, unknown>).window = {
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => storage.set(k, v),
        removeItem: (k: string) => storage.delete(k),
      },
    };
    vi.stubGlobal('navigator', { platform: 'Win32', userAgent: 'Windows NT 10.0' });

    // 1. Corrupted chat/notification leaves + mixed valid/corrupted keybindings + same-key conflicts
    storage.set(
      UI_PREFS_STORAGE_KEY,
      JSON.stringify({
        chat: {
          chatSchemaVer: CURRENT_CHAT_SCHEMA_VER,
          runningSend: 'steer',
          showToolActivity: 'corrupt-bool',
          zoomPct: 'bad-zoom',
          extraChatKey: 'drop-me',
        },
        notifications: {
          notifyReplies: 'yes',
          ntfyServer: 12345,
          haptics: false,
        },
        keybindings: {
          'cmdk-toggle': { binding: ['Mod', 'Shift', 'P'] },
          'panel-left-sidebar': { binding: ['Mod', 'Shift', 'P'] }, // collides with cmdk-toggle -> falls back to default Mod+B
          'panel-right-sidebar': { binding: ['Mod', 'B'] }, // collides with panel-left-sidebar's default -> falls back to default Mod+I
          'chat-find': { binding: ['A'], enabled: 'nope' }, // invalid bare key + bad enabled -> dropped
          'nav-open-dovet': 'corrupt-entry',
        },
      }),
    );

    const hydrated = readStoredUiPrefs();
    // #1211 leaf sanitization preserved
    expect(hydrated.chat.runningSend).toBe('steer');
    expect(hydrated.chat.showToolActivity).toBe(DEFAULT_UI_PREFS.chat.showToolActivity);
    expect(hydrated.chat.zoomPct).toBe(DEFAULT_UI_PREFS.chat.zoomPct);
    expect('extraChatKey' in hydrated.chat).toBe(false);
    expect(hydrated.notifications.ntfyServer).toBe(DEFAULT_UI_PREFS.notifications.ntfyServer);
    expect(hydrated.notifications.haptics).toBe(false);
    // Conflicting and corrupted keybindings cleaned deterministically
    expect(hydrated.keybindings).toEqual({
      'cmdk-toggle': { binding: ['Mod', 'Shift', 'P'] },
    });
    expect(getShortcutKeybindingsSnapshot()).toEqual({
      'cmdk-toggle': { binding: ['Mod', 'Shift', 'P'] },
    });

    // 2. Chain conflict where colliding entry's own default is already taken -> disabled so zero duplicate active bindings exist
    const chainSanitized = sanitizeShortcutKeybindings(
      {
        'nav-sidebar-search': { binding: ['Mod', 'B'] },
        'panel-left-sidebar': { binding: ['Mod', 'K'] }, // collides with cmdk-toggle default Mod+K; own default Mod+B is taken by nav-sidebar-search
      },
      'other',
    );
    expect(chainSanitized).toEqual({
      'nav-sidebar-search': { binding: ['Mod', 'B'] },
      'panel-left-sidebar': { enabled: false },
    });

    // 3. Valid swap and disabled-owner reassignment are preserved intact on hydration
    storage.set(
      UI_PREFS_STORAGE_KEY,
      JSON.stringify({
        keybindings: {
          'panel-left-sidebar': { binding: ['Mod', 'Shift', 'L'] },
          'panel-right-sidebar': { binding: ['Mod', 'B'] },
        },
      }),
    );
    const swapped = readStoredUiPrefs();
    expect(swapped.keybindings).toEqual({
      'panel-left-sidebar': { binding: ['Mod', 'Shift', 'L'] },
      'panel-right-sidebar': { binding: ['Mod', 'B'] },
    });

    // 4. Resetting to defaults (empty keybindings) or corrupted root JSON restores defaults & clears snapshot
    storage.set(UI_PREFS_STORAGE_KEY, JSON.stringify({ keybindings: {} }));
    const resetPrefs = readStoredUiPrefs();
    expect(resetPrefs.keybindings).toEqual({});
    expect(getShortcutKeybindingsSnapshot()).toEqual({});
    expect(resolveShortcutEntry('cmdk-toggle', resetPrefs.keybindings)?.bindings).toEqual([['Mod', 'K']]);

    // Populate snapshot again, then corrupt root storage JSON -> readFallbackUiPrefs resets snapshot to {}
    storage.set(UI_PREFS_STORAGE_KEY, JSON.stringify({ keybindings: { 'cmdk-toggle': { binding: ['Mod', 'Shift', 'P'] } } }));
    expect(readStoredUiPrefs().keybindings).toEqual({ 'cmdk-toggle': { binding: ['Mod', 'Shift', 'P'] } });
    storage.set(UI_PREFS_STORAGE_KEY, '{not-valid-json');
    const fallback = readStoredUiPrefs();
    expect(fallback.keybindings).toEqual({});
    expect(getShortcutKeybindingsSnapshot()).toEqual({});
  });
});

describe('KeyboardShortcutsModal interactive recording, conflict, toggle & reset', () => {
  const origWindow = globalThis.window;
  const origDocument = globalThis.document;

  afterEach(() => {
    vi.restoreAllMocks();
    (globalThis as Record<string, unknown>).window = origWindow;
    (globalThis as Record<string, unknown>).document = origDocument;
  });

  async function mountModalHarness(locale: OsmatLocale = 'en') {
    vi.resetModules();
    const refs: Array<{ current: unknown }> = [];
    const states: Array<{ value: unknown }> = [];
    const memos: Array<{ deps?: unknown[]; value: unknown }> = [];
    const effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }> = [];
    let pendingEffects: Array<() => void> = [];
    let refIdx = 0;
    let stateIdx = 0;
    let memoIdx = 0;
    let effectIdx = 0;

    const windowListeners = new Map<string, Set<EventListener>>();
    const dialogListeners = new Map<string, Set<EventListener>>();
    const fakeDialog = {
      open: false,
      returnValue: '',
      showModal: () => { fakeDialog.open = true; },
      close: () => { fakeDialog.open = false; },
      addEventListener: (type: string, fn: EventListener) => {
        if (!dialogListeners.has(type)) dialogListeners.set(type, new Set());
        dialogListeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        dialogListeners.get(type)?.delete(fn);
      },
    };

    (globalThis as Record<string, unknown>).window = {
      requestAnimationFrame: (cb: () => void) => { cb(); return 1; },
      cancelAnimationFrame: () => {},
      addEventListener: (type: string, fn: EventListener) => {
        if (!windowListeners.has(type)) windowListeners.set(type, new Set());
        windowListeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        windowListeners.get(type)?.delete(fn);
      },
    };
    (globalThis as Record<string, unknown>).document = {};

    const depsChanged = (prev?: unknown[], next?: unknown[]) =>
      !prev || !next || prev.length !== next.length || next.some((v, i) => !Object.is(v, prev[i]));

    vi.doMock('react', async () => {
      const actual = await vi.importActual<typeof import('react')>('react');
      return {
        ...actual,
        useRef: <T,>(initial: T) => {
          const i = refIdx++;
          if (!refs[i]) refs[i] = { current: i === 0 ? fakeDialog : initial };
          return refs[i];
        },
        useState: <T,>(initial: T | (() => T)) => {
          const i = stateIdx++;
          if (!states[i]) states[i] = { value: typeof initial === 'function' ? (initial as () => T)() : initial };
          const setter = (next: T | ((prev: T) => T)) => {
            states[i]!.value = typeof next === 'function' ? (next as (prev: T) => T)(states[i]!.value as T) : next;
          };
          return [states[i]!.value as T, setter] as const;
        },
        useMemo: <T,>(factory: () => T, deps?: unknown[]) => {
          const i = memoIdx++;
          if (!memos[i] || depsChanged(memos[i]!.deps, deps)) {
            memos[i] = { deps, value: factory() };
          }
          return memos[i]!.value as T;
        },
        useEffect: (effect: () => void | (() => void), deps?: unknown[]) => {
          const i = effectIdx++;
          const prev = effects[i];
          if (!prev || depsChanged(prev.deps, deps)) {
            pendingEffects.push(() => {
              prev?.cleanup?.();
              effects[i] = { deps, cleanup: effect() };
            });
          }
        },
      };
    });

    await import('../src/i18n/registerModalMessages');
    vi.doMock('../src/i18n/messages', () => ({
      useI18n: () => ({ locale, t: MESSAGES[locale] }),
      MESSAGES,
    }));

    const { KeyboardShortcutsModal } = await import('../src/components/KeyboardShortcutsModal');

    let currentKeybindings: ShortcutKeybindingsMap = {};
    const onClose = vi.fn();
    const onChangeKeybindings = vi.fn((next: ShortcutKeybindingsMap) => {
      currentKeybindings = next;
    });

    const render = (platform: ShortcutPlatform = 'other') => {
      refIdx = 0;
      stateIdx = 0;
      memoIdx = 0;
      effectIdx = 0;
      pendingEffects = [];
      const tree = KeyboardShortcutsModal({
        open: true,
        onClose,
        platform,
        keybindings: currentKeybindings,
        onChangeKeybindings,
      });
      for (const run of pendingEffects) run();
      return tree;
    };

    const dispatchWindowKeyDown = (event: Partial<KeyboardEvent>) => {
      const evt = {
        key: '',
        code: '',
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        isComposing: false,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
        ...event,
      } as unknown as KeyboardEvent;
      for (const fn of [...(windowListeners.get('keydown') ?? [])]) fn(evt);
      return evt;
    };

    return {
      render,
      dispatchWindowKeyDown,
      onClose,
      onChangeKeybindings,
      getKeybindings: () => currentKeybindings,
      setKeybindings: (next: ShortcutKeybindingsMap) => { currentKeybindings = next; },
    };
  }

  it('records valid combos, rejects conflicts inline, cancels on Escape without closing modal, and resets', async () => {
    const h = await mountModalHarness('en');
    let tree = h.render('other');
    let elements = collectElements(tree);

    // 8 customizable shortcuts have record buttons & switches; structural keys do not
    const recordButtons = elements.filter((el) => el.type === 'button' && String(el.props.className ?? '').includes('shortcuts-record-btn'));
    const switches = elements.filter((el) => el.type === 'input' && el.props.role === 'switch');
    expect(recordButtons).toHaveLength(8);
    expect(switches).toHaveLength(8);

    // Click to record Command Palette shortcut (cmdk-toggle)
    const cmdkBtn = recordButtons.find((b) => String(b.props['aria-label'] ?? '').includes('Command Palette'))!;
    (cmdkBtn.props.onClick as () => void)();
    tree = h.render('other');
    expect((tree as ReactElement<Record<string, unknown>>).props['data-shortcut-recording']).toBe('true');

    // Escape cancels recording without closing the modal
    const escEvt = h.dispatchWindowKeyDown({ key: 'Escape', code: 'Escape' });
    expect(escEvt.preventDefault).toHaveBeenCalled();
    expect(h.onClose).not.toHaveBeenCalled();
    tree = h.render('other');
    expect((tree as ReactElement<Record<string, unknown>>).props['data-shortcut-recording']).toBeUndefined();

    // Start recording again and press conflicting Ctrl+B (panel-left-sidebar)
    elements = collectElements(tree);
    const cmdkBtn2 = elements.find((el) => el.type === 'button' && String(el.props['aria-label'] ?? '').includes('Command Palette'))!;
    (cmdkBtn2.props.onClick as () => void)();
    h.render('other');
    h.dispatchWindowKeyDown({ key: 'b', code: 'KeyB', ctrlKey: true });
    tree = h.render('other');
    elements = collectElements(tree);
    const alert = elements.find((el) => el.props.role === 'alert');
    expect(alert).toBeDefined();
    expect(collectText(alert)).toContain('Ctrl+B');
    expect(h.onChangeKeybindings).not.toHaveBeenCalled();

    // Press valid non-conflicting Ctrl+Shift+P -> updates keybindings and exits recording
    h.dispatchWindowKeyDown({ key: 'P', code: 'KeyP', ctrlKey: true, shiftKey: true });
    expect(h.getKeybindings()).toEqual({ 'cmdk-toggle': { binding: ['Mod', 'Shift', 'P'] } });
    tree = h.render('other');
    expect((tree as ReactElement<Record<string, unknown>>).props['data-shortcut-recording']).toBeUndefined();

    // Toggle switch disables a customizable shortcut
    elements = collectElements(tree);
    const leftSwitch = elements.find(
      (el) => el.type === 'input' && el.props.role === 'switch' && String(el.props['aria-label'] ?? '').includes('left conversations sidebar'),
    )!;
    (leftSwitch.props.onChange as (e: { currentTarget: { checked: boolean } }) => void)({ currentTarget: { checked: false } });
    expect(h.getKeybindings()['panel-left-sidebar']).toEqual({ enabled: false });

    // Per-row reset restores only that shortcut while keeping others
    tree = h.render('other');
    elements = collectElements(tree);
    const cmdkResetBtn = elements.find(
      (el) => el.type === 'button' && el.props.className === 'shortcuts-reset-btn' && String(el.props['aria-label'] ?? '').includes('Command Palette'),
    )!;
    expect(cmdkResetBtn).toBeDefined();
    (cmdkResetBtn.props.onClick as () => void)();
    expect(h.getKeybindings()).toEqual({ 'panel-left-sidebar': { enabled: false } });

    // Reset all restores default empty map
    tree = h.render('other');
    elements = collectElements(tree);
    const resetAllBtn = elements.find((el) => el.type === 'button' && el.props.className === 'shortcuts-reset-all-btn')!;
    expect(resetAllBtn).toBeDefined();
    (resetAllBtn.props.onClick as () => void)();
    expect(h.getKeybindings()).toEqual({});
  });

  it('rejects conflicting re-enable and per-row reset with inline alerts in KeyboardShortcutsModal', async () => {
    const h = await mountModalHarness('en');

    // Scenario 1: Disable left sidebar (Mod+B), assign Mod+B to right sidebar, then try re-enabling left sidebar
    h.setKeybindings({
      'panel-left-sidebar': { enabled: false },
      'panel-right-sidebar': { binding: ['Mod', 'B'] },
    });
    let tree = h.render('other');
    let elements = collectElements(tree);
    const leftSwitch = elements.find(
      (el) => el.type === 'input' && el.props.role === 'switch' && String(el.props['aria-label'] ?? '').includes('left conversations sidebar'),
    )!;
    h.onChangeKeybindings.mockClear();
    (leftSwitch.props.onChange as (e: { currentTarget: { checked: boolean } }) => void)({ currentTarget: { checked: true } });
    expect(h.onChangeKeybindings).not.toHaveBeenCalled();
    expect(h.getKeybindings()).toEqual({
      'panel-left-sidebar': { enabled: false },
      'panel-right-sidebar': { binding: ['Mod', 'B'] },
    });
    tree = h.render('other');
    elements = collectElements(tree);
    const enableAlert = elements.find((el) => el.props.role === 'alert');
    expect(enableAlert).toBeDefined();
    expect(collectText(enableAlert)).toContain('Ctrl+B');

    // Scenario 2: Remap left sidebar, assign Mod+B to right sidebar, then try per-row reset on left sidebar
    h.setKeybindings({
      'panel-left-sidebar': { binding: ['Mod', 'Shift', 'L'] },
      'panel-right-sidebar': { binding: ['Mod', 'B'] },
    });
    tree = h.render('other');
    elements = collectElements(tree);
    const leftResetBtn = elements.find(
      (el) => el.type === 'button' && el.props.className === 'shortcuts-reset-btn' && String(el.props['aria-label'] ?? '').includes('left conversations sidebar'),
    )!;
    expect(leftResetBtn).toBeDefined();
    h.onChangeKeybindings.mockClear();
    (leftResetBtn.props.onClick as () => void)();
    expect(h.onChangeKeybindings).not.toHaveBeenCalled();
    expect(h.getKeybindings()).toEqual({
      'panel-left-sidebar': { binding: ['Mod', 'Shift', 'L'] },
      'panel-right-sidebar': { binding: ['Mod', 'B'] },
    });
    tree = h.render('other');
    elements = collectElements(tree);
    const resetAlert = elements.find((el) => el.props.role === 'alert');
    expect(resetAlert).toBeDefined();
    expect(collectText(resetAlert)).toContain('Ctrl+B');
  });
});
