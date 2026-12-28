/**
 * Behavioral regression tests for Command Palette custom & disabled keybinding badges (`command-palette-keybindings.test.ts`).
 * Covers:
 * - Default shortcut badges when `keybindings` is omitted (macOS vs Windows/Linux)
 * - Remapped shortcut badges for `ah-sidebar`, `nav-overview`, `act-shortcuts`, and `act-find`
 * - Disabled shortcuts (`enabled: false`) omitting the badge pill completely (`badge === undefined`)
 * - Mixed custom, disabled, and default overrides rendered through `CommandPaletteModal`
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CommandPaletteModal } from '../src/components/CommandPaletteAndCheckpoints';
import {
  buildCommandPaletteItems,
  resolveCommandPaletteShortcutBadge,
} from '../src/components/commandPaletteItems';
import { I18nProvider, MESSAGES } from '../src/i18n/messages';
import '../src/i18n/registerModalMessages';
import type { OsmatProductStore } from '../src/types/product';
import type { ShortcutKeybindingsMap } from '../src/utils/shortcutKeybindings';

const origNavDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

function setMockPlatform(platform: string): void {
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { platform, userAgent: platform },
  });
}

function restoreMockPlatform(): void {
  if (origNavDescriptor) {
    Object.defineProperty(globalThis, 'navigator', origNavDescriptor);
  } else {
    delete (globalThis as Record<string, unknown>).navigator;
  }
}

function makeFakeStore(): OsmatProductStore {
  return {
    commandPaletteOpen: true,
    setCommandPaletteOpen: vi.fn(),
    connectionMode: 'server-hub',
    hostCapabilities: { platform: 'desktop' },
    skills: [],
    checkpoints: [],
    sessions: [],
    models: [],
    selectedModelId: '',
    openContextSidebar: vi.fn(),
    openWelcome: vi.fn(),
    setStrengthProfile: vi.fn(),
    setCheckpointsModalOpen: vi.fn(),
    refreshBootstrap: vi.fn(),
    setSettingsOpen: vi.fn(),
    setFindInChatOpen: vi.fn(),
    exportSessionMarkdown: vi.fn(),
    selectSession: vi.fn(),
    setActivePage: vi.fn(),
    toggleSkill: vi.fn(),
  } as unknown as OsmatProductStore;
}

function renderPaletteHtml(keybindings?: ShortcutKeybindingsMap): string {
  return renderToStaticMarkup(
    createElement(
      I18nProvider,
      { locale: 'en', setLocale: () => {} },
      createElement(CommandPaletteModal, {
        store: makeFakeStore(),
        localChatId: 'sess-1',
        hasActiveChat: true,
        themeMode: 'dark',
        keybindings,
        onOpenAgentHubSidebar: vi.fn(),
        onToggleQuickTheme: vi.fn(),
        onOpenShortcuts: vi.fn(),
      }),
    ),
  );
}

function decodeHtmlEntities(text: string): string {
  return text
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#x27;', "'");
}

function extractOptionBadgesByLabel(html: string): Map<string, string | undefined> {
  const map = new Map<string, string | undefined>();
  const buttonRe = /<button[^>]*role="option"[^>]*>([\s\S]*?)<\/button>/g;
  for (const match of html.matchAll(buttonRe)) {
    const inner = match[1] ?? '';
    const labelMatch = inner.match(/<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">([^<]*)<\/span>/);
    const pillMatch = inner.match(/<span class="pill tabular">([^<]*)<\/span>/);
    if (labelMatch) {
      map.set(decodeHtmlEntities(labelMatch[1]!), pillMatch ? decodeHtmlEntities(pillMatch[1]!) : undefined);
    }
  }
  return map;
}

describe('Command Palette custom & disabled keybinding resolution', () => {
  afterEach(() => {
    restoreMockPlatform();
  });

  it('resolves default platform-aware badges when keybindings are omitted', () => {
    setMockPlatform('Win32');
    expect(resolveCommandPaletteShortcutBadge('nav-sidebar-search')).toBe('Alt+1');
    expect(resolveCommandPaletteShortcutBadge('panel-right-sidebar')).toBe('Ctrl+I');
    expect(resolveCommandPaletteShortcutBadge('shortcuts-toggle')).toBe('Ctrl+/');
    expect(resolveCommandPaletteShortcutBadge('chat-find')).toBe('Ctrl+F');

    setMockPlatform('MacIntel');
    expect(resolveCommandPaletteShortcutBadge('nav-sidebar-search')).toBe('Option+1');
    expect(resolveCommandPaletteShortcutBadge('panel-right-sidebar')).toBe('Cmd+I');
    expect(resolveCommandPaletteShortcutBadge('shortcuts-toggle')).toBe('Cmd+/');
    expect(resolveCommandPaletteShortcutBadge('chat-find')).toBe('Cmd+F');
  });

  it('returns undefined when a shortcut is disabled or unknown', () => {
    setMockPlatform('Win32');
    const disabled: ShortcutKeybindingsMap = {
      'nav-sidebar-search': { enabled: false },
      'panel-right-sidebar': { enabled: false },
      'shortcuts-toggle': { enabled: false },
      'chat-find': { enabled: false },
    };
    expect(resolveCommandPaletteShortcutBadge('nav-sidebar-search', disabled)).toBeUndefined();
    expect(resolveCommandPaletteShortcutBadge('panel-right-sidebar', disabled)).toBeUndefined();
    expect(resolveCommandPaletteShortcutBadge('shortcuts-toggle', disabled)).toBeUndefined();
    expect(resolveCommandPaletteShortcutBadge('chat-find', disabled)).toBeUndefined();
    expect(resolveCommandPaletteShortcutBadge('non-existent-shortcut', disabled)).toBeUndefined();
  });

  it('maps remapped and disabled keybindings onto the four Command Palette items', () => {
    const custom: ShortcutKeybindingsMap = {
      'nav-sidebar-search': { binding: ['Alt', '9'] },
      'panel-right-sidebar': { binding: ['Mod', 'Shift', 'O'] },
      'shortcuts-toggle': { enabled: false },
      'chat-find': { binding: ['Mod', 'Shift', 'F'] },
    };

    const getBadges = (platform: string) => {
      setMockPlatform(platform);
      const items = buildCommandPaletteItems({
        store: makeFakeStore(),
        localChatId: 'sess-1',
        hasActiveChat: true,
        resolvedTheme: 'dark',
        isPlatformGateway: false,
        showMobileOnly: false,
        isEn: true,
        t: MESSAGES.en,
        keybindings: custom,
        onClose: vi.fn(),
        onOpenAgentHubSidebar: vi.fn(),
        onToggleQuickTheme: vi.fn(),
        onOpenShortcuts: vi.fn(),
      });
      const byId = new Map(items.map((item) => [item.id, item.badge]));
      return {
        sidebar: byId.get('ah-sidebar'),
        overview: byId.get('nav-overview'),
        shortcuts: byId.get('act-shortcuts'),
        find: byId.get('act-find'),
      };
    };

    expect(getBadges('Win32')).toEqual({
      sidebar: 'Alt+9',
      overview: 'Ctrl+Shift+O',
      shortcuts: undefined,
      find: 'Ctrl+Shift+F',
    });

    expect(getBadges('MacIntel')).toEqual({
      sidebar: 'Option+9',
      overview: 'Cmd+Shift+O',
      shortcuts: undefined,
      find: 'Cmd+Shift+F',
    });
  });

  it('renders custom, default, and omitted disabled badges in CommandPaletteModal on Windows/Linux and macOS', () => {
    const custom: ShortcutKeybindingsMap = {
      'nav-sidebar-search': { binding: ['Alt', '8'] },
      'panel-right-sidebar': { enabled: false },
      'shortcuts-toggle': { binding: ['Mod', 'Shift', '/'] },
      'chat-find': { enabled: false },
    };

    setMockPlatform('Win32');
    const winDefaultBadges = extractOptionBadgesByLabel(renderPaletteHtml());
    expect(winDefaultBadges.get(MESSAGES.en.cmdkOpenAllChats)).toBe('Alt+1');
    expect(winDefaultBadges.get(MESSAGES.en.cmdkOverviewDesktop)).toBe('Ctrl+I');
    expect(winDefaultBadges.get(MESSAGES.en.cmdkKeyboardShortcuts)).toBe('Ctrl+/');
    expect(winDefaultBadges.get(MESSAGES.en.cmdkFindInChat)).toBe('Ctrl+F');

    const winCustomBadges = extractOptionBadgesByLabel(renderPaletteHtml(custom));
    expect(winCustomBadges.get(MESSAGES.en.cmdkOpenAllChats)).toBe('Alt+8');
    expect(winCustomBadges.get(MESSAGES.en.cmdkOverviewDesktop)).toBeUndefined();
    expect(winCustomBadges.get(MESSAGES.en.cmdkKeyboardShortcuts)).toBe('Ctrl+Shift+/');
    expect(winCustomBadges.get(MESSAGES.en.cmdkFindInChat)).toBeUndefined();

    setMockPlatform('MacIntel');
    const macCustomBadges = extractOptionBadgesByLabel(renderPaletteHtml(custom));
    expect(macCustomBadges.get(MESSAGES.en.cmdkOpenAllChats)).toBe('Option+8');
    expect(macCustomBadges.get(MESSAGES.en.cmdkOverviewDesktop)).toBeUndefined();
    expect(macCustomBadges.get(MESSAGES.en.cmdkKeyboardShortcuts)).toBe('Cmd+Shift+/');
    expect(macCustomBadges.get(MESSAGES.en.cmdkFindInChat)).toBeUndefined();
  });
});
