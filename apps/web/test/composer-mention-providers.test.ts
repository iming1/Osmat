/**
 * Osmat — Unified `@` Mention Providers & Dual-Track Composer Autocomplete Tests.
 * Covers provider registry, capability gating (local vs remote), typed arguments (`@url:`, `@terminal:`, `@file:`, `@dir:`),
 * SVG icon rendering (zero native emoji), and workspace tree load gating.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { WorkspaceTreeFileItem } from '@osmat/protocol';
import {
  COMPOSER_MENTION_PROVIDERS,
  LOCAL_MENTION_CAPABILITIES,
  NO_MENTION_CAPABILITIES,
  REMOTE_MENTION_CAPABILITIES,
  getEnabledMentionProviders,
  hasAnyMentionCapability,
  resolveMentionCapabilities,
} from '../src/lib/composerMentionProviders';
import {
  applyAutocompleteSelectionWithCursor,
  hasAvailableSlashCommands,
  resolveComposerAutocomplete,
} from '../src/lib/composerAutocompleteEngine';
import { ComposerSlashAndFileMenu } from '../src/components/ComposerSlashAndFileMenu';

const SAMPLE_FILES: WorkspaceTreeFileItem[] = [
  { path: 'src', name: 'src', isDir: true, sizeBytes: 0, updatedAt: '' },
  { path: 'src/index.ts', name: 'index.ts', isDir: false, sizeBytes: 120, updatedAt: '' },
  { path: 'src/utils/format.ts', name: 'format.ts', isDir: false, sizeBytes: 90, updatedAt: '' },
  { path: 'My Docs', name: 'My Docs', isDir: true, sizeBytes: 0, updatedAt: '' },
  { path: 'My Docs/spec.md', name: 'spec.md', isDir: false, sizeBytes: 64, updatedAt: '' },
];

describe('Unified @ mention providers & dual-track composer autocomplete', () => {
  it('filters providers by local vs remote capability flags', () => {
    expect(COMPOSER_MENTION_PROVIDERS.map((p) => p.id)).toEqual(['git', 'url', 'terminal', 'file', 'dir', 'model']);
    expect(getEnabledMentionProviders(LOCAL_MENTION_CAPABILITIES).map((p) => p.id)).toEqual([
      'git', 'url', 'terminal', 'file', 'dir', 'model',
    ]);
    expect(getEnabledMentionProviders(REMOTE_MENTION_CAPABILITIES)).toEqual([]);
    expect(hasAnyMentionCapability(REMOTE_MENTION_CAPABILITIES)).toBe(false);
    expect(getEnabledMentionProviders(NO_MENTION_CAPABILITIES)).toEqual([]);
    expect(resolveMentionCapabilities({ disableFileMention: true })).toEqual(REMOTE_MENTION_CAPABILITIES);
    expect(resolveMentionCapabilities({ disableFileMention: false })).toEqual(LOCAL_MENTION_CAPABILITIES);
  });

  it('shows top-level providers and workspace files on bare @ in local mode', () => {
    const match = resolveComposerAutocomplete({
      text: 'Check @',
      cursorIndex: 7,
      skills: [],
      workspaceFiles: SAMPLE_FILES,
      isEn: true,
      mentionCapabilities: LOCAL_MENTION_CAPABILITIES,
    });
    expect(match?.mode).toBe('mention');
    expect(match?.items.slice(0, 5).map((item) => item.id)).toEqual([
      'mention:git',
      'mention:url',
      'mention:terminal',
      'mention:file',
      'mention:dir',
    ]);
    expect(match?.items.some((item) => item.id.startsWith('file:'))).toBe(true);
  });

  it('suppresses @ mention autocomplete including @url: in remote composers (OsmatRemoteComposer activeRemoteLaunch / AgentHubComposer)', () => {
    expect(
      resolveComposerAutocomplete({
        text: 'Read @',
        cursorIndex: 6,
        skills: [],
        workspaceFiles: SAMPLE_FILES,
        isEn: true,
        agentId: 'codex',
        mentionCapabilities: REMOTE_MENTION_CAPABILITIES,
      }),
    ).toBeNull();
    expect(
      resolveComposerAutocomplete({
        text: 'Read @url:',
        cursorIndex: 10,
        skills: [],
        workspaceFiles: SAMPLE_FILES,
        isEn: true,
        agentId: 'codex',
        mentionCapabilities: REMOTE_MENTION_CAPABILITIES,
      }),
    ).toBeNull();
    const remoteUrlDraft = 'Summarize @url:https://example.com/docs';
    expect(
      resolveComposerAutocomplete({
        text: remoteUrlDraft,
        cursorIndex: remoteUrlDraft.length,
        skills: [],
        workspaceFiles: SAMPLE_FILES,
        isEn: true,
        agentId: 'codex',
        mentionCapabilities: REMOTE_MENTION_CAPABILITIES,
      }),
    ).toBeNull();

    // Local-only providers are suppressed in remote mode
    expect(
      resolveComposerAutocomplete({
        text: 'Check @git',
        cursorIndex: 10,
        skills: [],
        workspaceFiles: SAMPLE_FILES,
        isEn: true,
        agentId: 'codex',
        mentionCapabilities: REMOTE_MENTION_CAPABILITIES,
      }),
    ).toBeNull();
    expect(
      resolveComposerAutocomplete({
        text: 'Check @terminal',
        cursorIndex: 15,
        skills: [],
        workspaceFiles: SAMPLE_FILES,
        isEn: true,
        agentId: 'codex',
        mentionCapabilities: REMOTE_MENTION_CAPABILITIES,
      }),
    ).toBeNull();
    expect(
      resolveComposerAutocomplete({
        text: 'Check @file:src/index.ts',
        cursorIndex: 24,
        skills: [],
        workspaceFiles: SAMPLE_FILES,
        isEn: true,
        agentId: 'codex',
        mentionCapabilities: REMOTE_MENTION_CAPABILITIES,
      }),
    ).toBeNull();

    // Slash command gating still treats remote sessions as non-local Osmat
    expect(
      hasAvailableSlashCommands({
        agentId: 'claude',
        codexGoal: false,
        nativeCommands: [],
        mentionCapabilities: REMOTE_MENTION_CAPABILITIES,
      }),
    ).toBe(false);
  });

  it('drills into files on @file: and directories on @dir:, including spaced paths', () => {
    const fileMatch = resolveComposerAutocomplete({
      text: 'Inspect @file:index',
      cursorIndex: 19,
      skills: [],
      workspaceFiles: SAMPLE_FILES,
      isEn: true,
      mentionCapabilities: LOCAL_MENTION_CAPABILITIES,
    });
    expect(fileMatch?.mode).toBe('mention');
    expect(fileMatch?.items.map((item) => item.label)).toEqual(['@file:src/index.ts']);
    const appliedFile = applyAutocompleteSelectionWithCursor('Inspect @file:index', fileMatch!, fileMatch!.items[0]!);
    expect(appliedFile.nextText).toBe('Inspect @file:src/index.ts ');

    const spacedFile = resolveComposerAutocomplete({
      text: 'Read @file:spec',
      cursorIndex: 15,
      skills: [],
      workspaceFiles: SAMPLE_FILES,
      isEn: true,
      mentionCapabilities: LOCAL_MENTION_CAPABILITIES,
    });
    expect(spacedFile?.items[0]?.insertText).toBe('@file:"My Docs/spec.md" ');

    const dirMatch = resolveComposerAutocomplete({
      text: 'List @dir:',
      cursorIndex: 10,
      skills: [],
      workspaceFiles: SAMPLE_FILES,
      isEn: true,
      mentionCapabilities: LOCAL_MENTION_CAPABILITIES,
    });
    expect(dirMatch?.mode).toBe('mention');
    expect(dirMatch?.items.every((item) => item.id.startsWith('dir:'))).toBe(true);
    expect(dirMatch?.items.map((item) => item.label)).toEqual(['@dir:src', '@dir:My Docs']);
  });

  it('accepts typed arguments for @url: and @terminal: in local track and suppresses @url: in remote track', () => {
    const urlDraft = 'Summarize @url:https://example.com/docs';
    const urlMatch = resolveComposerAutocomplete({
      text: urlDraft,
      cursorIndex: urlDraft.length,
      skills: [],
      workspaceFiles: [],
      isEn: true,
      mentionCapabilities: LOCAL_MENTION_CAPABILITIES,
    });
    expect(urlMatch?.mode).toBe('mention');
    expect(urlMatch?.items).toHaveLength(1);
    expect(urlMatch?.items[0]?.label).toBe('@url:https://example.com/docs');
    expect(applyAutocompleteSelectionWithCursor(urlDraft, urlMatch!, urlMatch!.items[0]!).nextText).toBe(
      'Summarize @url:https://example.com/docs ',
    );
    expect(
      resolveComposerAutocomplete({
        text: urlDraft,
        cursorIndex: urlDraft.length,
        skills: [],
        workspaceFiles: [],
        isEn: true,
        mentionCapabilities: REMOTE_MENTION_CAPABILITIES,
      }),
    ).toBeNull();

    const termDraft = 'Debug @terminal:bg-42';
    const termMatch = resolveComposerAutocomplete({
      text: termDraft,
      cursorIndex: termDraft.length,
      skills: [],
      workspaceFiles: [],
      isEn: false,
      mentionCapabilities: LOCAL_MENTION_CAPABILITIES,
    });
    expect(termMatch?.mode).toBe('mention');
    expect(termMatch?.items[0]?.label).toBe('@terminal:bg-42');
    expect(applyAutocompleteSelectionWithCursor(termDraft, termMatch!, termMatch!.items[0]!).nextText).toBe(
      'Debug @terminal:bg-42 ',
    );
  });

  it('renders Context Mentions menu with SVG icons and zero native colorful emoji', () => {
    const match = resolveComposerAutocomplete({
      text: '@',
      cursorIndex: 1,
      skills: [],
      workspaceFiles: SAMPLE_FILES,
      isEn: true,
      mentionCapabilities: LOCAL_MENTION_CAPABILITIES,
    });
    const htmlEn = renderToStaticMarkup(
      createElement(ComposerSlashAndFileMenu, {
        match,
        activeIndex: 0,
        onHoverIndex: () => undefined,
        onSelect: () => undefined,
        isEn: true,
      }),
    );
    expect(htmlEn).toContain('Context Mentions');
    expect(htmlEn).toContain('@git');
    expect(htmlEn).toContain('@url:');
    expect(htmlEn).toContain('@terminal');
    expect(htmlEn).toContain('<svg');
    // Ensure zero native colorful emoji code points
    expect(/[\u{1F300}-\u{1FAFF}]/u.test(htmlEn)).toBe(false);

    const htmlZh = renderToStaticMarkup(
      createElement(ComposerSlashAndFileMenu, {
        match,
        activeIndex: 0,
        onHoverIndex: () => undefined,
        onSelect: () => undefined,
        isEn: false,
      }),
    );
    expect(htmlZh).toContain('上下文引用 (@)');
  });
});
