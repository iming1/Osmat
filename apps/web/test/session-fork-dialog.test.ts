/**
 * Web tests for SessionForkDialog helpers, multi-mode branching, prompt restoration,
 * and local-only entry point gating (Sidebar, Command Palette, /fork slash command).
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';
import { BUILTIN_SLASH_COMMAND_IDS } from '@osmat/harness';
import { I18nProvider } from '../src/i18n/messages';
import { CommandPaletteModal } from '../src/components/CommandPaletteAndCheckpoints';
import { SessionForkDialog } from '../src/components/SessionForkDialog';
import type { OsmatProductStore } from '../src/types/product';
import {
  buildSessionForkOptions,
  filterSessionForkOptions,
  normalizeForkTitle,
} from '../src/state/sessionForkHelpers';
import { branchProductSession } from '../src/state/productApiClient';
import {
  resetActiveConnectionInfo,
  setActiveConnectionInfo,
} from '../src/state/productBootstrapConn';
import { runGuardedSessionFork } from '../src/state/productBranchSwitcher';
import { getComposerText, setComposerTextValue } from '../src/state/ephemeralStores';
import { readSessionDraft } from '../src/utils/experienceContinuity';
import {
  LOCAL_MENTION_CAPABILITIES,
  REMOTE_MENTION_CAPABILITIES,
  resolveComposerAutocomplete,
} from '../src/lib/composerAutocompleteEngine';

function createStorageMock() {
  const store = new Map<string, string>();
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, String(value)); },
    removeItem: (key: string) => { store.delete(key); },
    clear: () => { store.clear(); },
    get length() { return store.size; },
    key: (i: number) => Array.from(store.keys())[i] ?? null,
  };
}

function makeToolSession(sessionId = 'sess_local_1'): PersistentChatSession {
  const entries: SessionTreeEntry[] = [
    { id: 'u1', parentId: null, timestamp: '2026-12-27T08:00:00.000Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'First prompt: inspect repository structure' },
    { id: 'tc1', parentId: 'u1', timestamp: '2026-12-27T08:00:02.000Z', kind: 'tool_call', harnessMode: 'pi-sovereign', toolCallId: 'c1', toolName: 'list_dir', toolInput: { path: '.' } },
    { id: 'tr1', parentId: 'tc1', timestamp: '2026-12-27T08:00:03.000Z', kind: 'tool_result', harnessMode: 'pi-sovereign', toolCallId: 'c1', toolName: 'list_dir', toolStatus: 'completed', content: 'apps/ packages/' },
    { id: 'a1', parentId: 'tr1', timestamp: '2026-12-27T08:00:05.000Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Found apps and packages.' },
    // Sibling branch off a1 that is NOT active
    { id: 'u2_alt', parentId: 'a1', timestamp: '2026-12-27T08:05:00.000Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Inactive sibling branch prompt' },
    // Active branch off a1
    { id: 'u2', parentId: 'a1', timestamp: '2026-12-27T08:10:00.000Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Second prompt: build session fork dialog' },
    { id: 'a2', parentId: 'u2', timestamp: '2026-12-27T08:10:10.000Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Implemented dialog.' },
  ];
  return {
    sessionId,
    title: 'Explore Fork Flow',
    pinned: false,
    archived: false,
    workspaceLabel: 'Osmat',
    workspacePath: '/workspace/osmat',
    agentId: 'osmat',
    strengthProfile: 'auto',
    effort: '',
    modelId: 'gpt-5',
    harnessMode: 'pi-sovereign',
    executionPlane: 'hybrid-auto',
    createdAt: '2026-12-27T08:00:00.000Z',
    updatedAt: '2026-12-27T08:10:10.000Z',
    entries,
    todos: [],
    activeLeafId: 'a2',
  };
}

describe('Session fork helpers & picker options', () => {
  it('normalizes fork titles in Chinese and English without stacking suffixes', () => {
    expect(normalizeForkTitle('Refactor auth', true)).toBe('Refactor auth (fork)');
    expect(normalizeForkTitle('Refactor auth', false)).toBe('Refactor auth (分支)');
    expect(normalizeForkTitle('Refactor auth (fork)', true)).toBe('Refactor auth (fork)');
    expect(normalizeForkTitle('Refactor auth (分支)', true)).toBe('Refactor auth (fork)');
    expect(normalizeForkTitle('Refactor auth (fork 2)', false)).toBe('Refactor auth (分支)');
    expect(normalizeForkTitle('   ', true)).toBe('New chat (fork)');
    expect(normalizeForkTitle('', false)).toBe('新建对话 (分支)');
  });

  it('lists Full session first followed by active-branch user turns in reverse chronological order', () => {
    const session = makeToolSession();
    const opts = buildSessionForkOptions(session, true);
    expect(opts).toHaveLength(3);
    expect(opts[0]!.kind).toBe('full');
    expect(opts[0]!.label).toBe('Full session');
    expect(opts[1]!.kind).toBe('before-turn');
    if (opts[1]!.kind === 'before-turn') {
      expect(opts[1]!.entryId).toBe('u2');
      expect(opts[1]!.turnNumber).toBe(2);
      expect(opts[1]!.promptText).toBe('Second prompt: build session fork dialog');
      expect(opts[1]!.timestampLabel.length).toBeGreaterThan(0);
    }
    expect(opts[2]!.kind).toBe('before-turn');
    if (opts[2]!.kind === 'before-turn') {
      expect(opts[2]!.entryId).toBe('u1');
      expect(opts[2]!.turnNumber).toBe(1);
    }
    // Inactive sibling turn u2_alt must not appear
    expect(opts.some((o) => o.kind === 'before-turn' && o.entryId === 'u2_alt')).toBe(false);

    const filtered = filterSessionForkOptions(opts, 'fork dialog');
    expect(filtered).toHaveLength(1);
    expect(filtered[0]!.id).toBe('fork:turn:u2');
  });
});

describe('branchProductSession across server-hub, android-standalone, and browser-local', () => {
  const originalFetch = globalThis.fetch;
  const originalLocalStorage = globalThis.localStorage;
  const originalWindow = (globalThis as { window?: unknown }).window;

  beforeEach(() => {
    const ls = createStorageMock();
    const ss = createStorageMock();
    Object.defineProperty(globalThis, 'localStorage', {
      value: ls,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'window', {
      value: {
        localStorage: ls,
        sessionStorage: ss,
        location: { hostname: '127.0.0.1', protocol: 'http:', origin: 'http://127.0.0.1:4390', port: '4390', pathname: '/', href: 'http://127.0.0.1:4390/' },
      },
      configurable: true,
      writable: true,
    });
    resetActiveConnectionInfo();
    setComposerTextValue('');
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    Object.defineProperty(globalThis, 'localStorage', {
      value: originalLocalStorage,
      configurable: true,
      writable: true,
    });
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      Object.defineProperty(globalThis, 'window', {
        value: originalWindow,
        configurable: true,
        writable: true,
      });
    }
    resetActiveConnectionInfo();
    vi.restoreAllMocks();
  });

  it('supports beforeEntryId, full-session fork, and custom newTitle in browser-local fallback', async () => {
    setActiveConnectionInfo({ mode: 'browser-local', label: 'Browser Local' });
    const src = makeToolSession('sess_browser_src');

    const beforeU2 = await branchProductSession('sess_browser_src', {
      beforeEntryId: 'u2',
      newTitle: 'Alt Direction (fork)',
    }, src);
    expect(beforeU2).not.toBeNull();
    expect(beforeU2!.title).toBe('Alt Direction (fork)');
    expect(beforeU2!.entries.map((e) => e.id)).toEqual(['u1', 'tc1', 'tr1', 'a1']);
    expect(beforeU2!.activeLeafId).toBe('a1');

    const beforeRoot = await branchProductSession('sess_browser_src', {
      beforeEntryId: 'u1',
      newTitle: 'From Scratch (fork)',
    }, src);
    expect(beforeRoot).not.toBeNull();
    expect(beforeRoot!.entries).toEqual([]);
    expect(beforeRoot!.activeLeafId).toBeNull();

    const full = await branchProductSession('sess_browser_src', {
      newTitle: 'Full Copy (分支)',
    }, src);
    expect(full).not.toBeNull();
    expect(full!.title).toBe('Full Copy (分支)');
    expect(full!.entries.map((e) => e.id)).toEqual(['u1', 'tc1', 'tr1', 'a1', 'u2', 'a2']);
    expect(full!.activeLeafId).toBe('a2');
  });

  it('posts beforeEntryId and newTitle to server-hub and android-standalone endpoints', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      calls.push({ url: String(input), body });
      return new Response(
        JSON.stringify({
          ok: true,
          session: {
            ...makeToolSession('sess_child_1'),
            id: 'sess_child_1',
            title: String(body.newTitle ?? 'Child'),
            messages: [],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    setActiveConnectionInfo({ mode: 'server-hub', label: 'Server Hub', apiBaseUrl: 'http://127.0.0.1:4390' });
    const hubFork = await branchProductSession('sess_src', { beforeEntryId: 'u2', newTitle: 'Hub Fork (fork)' });
    expect(hubFork?.sessionId).toBe('sess_child_1');
    expect(calls[0]?.url).toContain('/v1/sessions/sess_src/branch');
    expect(calls[0]?.body).toEqual({ beforeEntryId: 'u2', newTitle: 'Hub Fork (fork)' });

    const hubFull = await branchProductSession('sess_src', { newTitle: 'Hub Full (fork)' });
    expect(hubFull?.sessionId).toBe('sess_child_1');
    expect(calls[1]?.body).toEqual({ newTitle: 'Hub Full (fork)' });

    setActiveConnectionInfo({ mode: 'android-standalone', label: 'Android', apiBaseUrl: 'http://127.0.0.1:4391' });
    const androidFork = await branchProductSession('sess_android', { beforeEntryId: 'u2', newTitle: 'Android Fork (fork)' });
    expect(androidFork?.sessionId).toBe('sess_child_1');
    expect(calls[2]?.url).toContain('/v1/sessions/sess_android/branch');
    expect(calls[2]?.body).toEqual({ beforeEntryId: 'u2', newTitle: 'Android Fork (fork)' });
  });

  it('activates inactive forked session and restores prior turn prompt into composer & draft storage', async () => {
    setActiveConnectionInfo({ mode: 'browser-local', label: 'Browser Local' });
    const activeSession = makeToolSession('sess_currently_open');
    const inactiveSession = makeToolSession('sess_inactive_sidebar');
    let sessions: PersistentChatSession[] = [activeSession, inactiveSession];
    let activeId = activeSession.sessionId;
    let activePage = 'chat' as 'chat' | 'terminal' | 'prompts' | 'devices';
    const toasts: string[] = [];

    const branched = await runGuardedSessionFork({
      sessionId: inactiveSession.sessionId,
      beforeEntryId: 'u2',
      newTitle: 'Inactive Fork (fork)',
      restorePrompt: 'Second prompt: build session fork dialog',
      sourceSession: inactiveSession,
      allowInactiveActivation: true,
      sessionsRef: { current: sessions },
      activeSessionIdRef: { current: activeId },
      selectSessionSeqRef: { current: 1 },
      gatewayScopeSeqRef: { current: 1 },
      setSessions: (updater) => {
        sessions = typeof updater === 'function' ? updater(sessions) : updater;
      },
      setActiveSessionId: (id) => { activeId = id; },
      setActivePageState: (updater) => {
        activePage = typeof updater === 'function' ? updater(activePage) : updater;
      },
      pushToast: (msg) => { toasts.push(msg); },
    });

    expect(branched).not.toBeNull();
    expect(activeId).toBe(branched!.sessionId);
    expect(activePage).toBe('chat');
    expect(branched!.entries.map((e) => e.id)).toEqual(['u1', 'tc1', 'tr1', 'a1']);
    expect(getComposerText()).toBe('Second prompt: build session fork dialog');
    expect(readSessionDraft(`local:${branched!.sessionId}`)).toBe('Second prompt: build session fork dialog');
    expect(toasts.length).toBe(1);
  });
});

describe('Local-only /fork slash command gating', () => {
  it('exposes /fork for local Osmat sessions and hides it for remote AgentHub sessions', () => {
    expect(BUILTIN_SLASH_COMMAND_IDS.has('fork')).toBe(true);

    const localMatch = resolveComposerAutocomplete({
      text: '/fo',
      cursor: 3,
      skills: [],
      workspaceFiles: [],
      isEn: true,
      mentionCapabilities: LOCAL_MENTION_CAPABILITIES,
    });
    expect(localMatch?.mode).toBe('slash');
    const forkItem = localMatch?.items.find((item) => item.label === '/fork');
    expect(forkItem).toBeDefined();
    expect(forkItem?.action).toBe('open_fork');

    const remoteMatch = resolveComposerAutocomplete({
      text: '/fo',
      cursor: 3,
      skills: [],
      workspaceFiles: [],
      isEn: true,
      agentId: 'codex',
      mentionCapabilities: REMOTE_MENTION_CAPABILITIES,
      nativeCommands: [{ name: 'compact', description: 'Compact' }],
    });
    expect(remoteMatch?.items.some((item) => item.label === '/fork')).toBeFalsy();
  });

  it('shows Fork current session in CommandPaletteModal only for active local sessions and hides it for remote sessions', () => {
    const localSession = makeToolSession('sess_cmdk_local');
    const baseStore = {
      commandPaletteOpen: true,
      setCommandPaletteOpen: () => {},
      connectionMode: 'server-hub',
      hostCapabilities: { platform: 'linux' },
      skills: [],
      checkpoints: [],
      models: [],
      selectedModelId: 'gpt-5',
      sessions: [localSession],
      activeSession: localSession,
      settings: {},
      openContextSidebar: () => {},
      openWelcome: () => {},
      setStrengthProfile: () => {},
      setCheckpointsModalOpen: () => {},
      refreshBootstrap: async () => {},
      setSettingsOpen: () => {},
      setFindInChatOpen: () => {},
      exportSessionMarkdown: async () => {},
      setSelectedModelId: () => {},
      selectSession: () => {},
      setActivePage: () => {},
      toggleSkill: async () => {},
      pushToast: () => {},
    } as unknown as OsmatProductStore;

    const localHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(CommandPaletteModal, {
          store: baseStore,
          localChatId: localSession.sessionId,
          hasActiveChat: true,
          themeMode: 'light',
          onToggleQuickTheme: () => {},
          onOpenForkDialog: () => {},
        }),
      ),
    );
    expect(localHtml).toContain('Fork current session');

    const remoteHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(CommandPaletteModal, {
          store: baseStore,
          localChatId: localSession.sessionId,
          hasActiveChat: true,
          agentHub: {
            sessions: [],
            runners: [],
            activeSession: {
              runnerId: 'runner-1',
              hubSessionId: 'hub-1',
              title: 'Remote Session',
              agent: 'codex',
              workspacePath: '/remote',
              online: true,
            },
            streamState: 'connected',
            activeItems: [],
            activePlanSteps: [],
            activeTarget: { runnerId: 'runner-1', hubSessionId: 'hub-1' },
          } as unknown as Parameters<typeof CommandPaletteModal>[0]['agentHub'],
          themeMode: 'light',
          onToggleQuickTheme: () => {},
          onOpenForkDialog: () => {},
        }),
      ),
    );
    expect(remoteHtml).not.toContain('Fork current session');
  });

  it('renders SessionForkDialog with Full session first and prior user turns in reverse chronological order', () => {
    const localSession = makeToolSession('sess_dialog_1');
    const store = {
      sessions: [localSession],
      activeSession: localSession,
      forkSession: async () => null,
      pushToast: () => {},
    };
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(SessionForkDialog, {
          open: true,
          sessionId: localSession.sessionId,
          store,
          onClose: () => {},
        }),
      ),
    );
    expect(html).toContain('Fork session');
    expect(html).toContain('Full session');
    const fullIdx = html.indexOf('Full session');
    const secondIdx = html.indexOf('Second prompt: build session fork dialog');
    const firstIdx = html.indexOf('First prompt: inspect repository structure');
    expect(fullIdx).toBeGreaterThan(-1);
    expect(secondIdx).toBeGreaterThan(fullIdx);
    expect(firstIdx).toBeGreaterThan(secondIdx);
    expect(html).not.toContain('Inactive sibling branch prompt');
  });
});
