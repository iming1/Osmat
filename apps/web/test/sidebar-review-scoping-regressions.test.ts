/**
 * Sidebar review scoping, ARIA disclosure, and empty/headerless patch fallback regressions:
 * - Blank chat (`activeSession === null`) hides Review badge, shows empty Review panel, and issues zero `/v1/checkpoints` fetches
 * - All five diff disclosure buttons in `ContextFilesAndReview.tsx` expose `aria-expanded`
 * - Expanded Git and checkpoint cards with empty or headerless patches render localized fallback notices
 * Author: Tanner
 */
import type { FileCheckpointRecord, PersistentChatSession } from '@osmat/protocol';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { collectNodes, textOf, type AnyEl } from './reviewPanelTestHarness';
import { OsmatContextSidebar } from '../src/components/OsmatContextSidebar';
import { I18nProvider } from '../src/i18n/messages';
import type { ParsedDiffStats } from '../src/lib/universalDiffParser';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';

function makeCheckpoint(filePath: string, overrides: Partial<FileCheckpointRecord> = {}): FileCheckpointRecord {
  return {
    checkpointId: `cp-${filePath}`,
    sessionId: 'sess-prev-1',
    filePath,
    beforeHash: 'before',
    afterHash: 'after',
    additions: 1,
    deletions: 1,
    diffPatch: `--- a/${filePath}\n+++ b/${filePath}\n@@ -1 +1 @@\n-old\n+new\n`,
    createdAt: '2026-12-25T00:00:00.000Z',
    rolledBack: false,
    ...overrides,
  };
}

function makeMockStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    connectionMode: 'server-hub',
    selectedWorkspacePath: '/workspace/demo-repo',
    activeSession: null,
    checkpoints: [],
    rightSidebarOpen: true,
    rightSidebarTab: 'overview',
    rightSidebarWidth: 340,
    streamingRun: null,
    hostCapabilities: {
      platform: 'linux',
      workspaceRoot: '/workspace/fallback-root',
      hasGit: true,
      hasTermux: false,
      hasShizuku: false,
      hasAndroidLoopback: false,
      hasDesktopHost: false,
      localAgentHubSupported: true,
    },
    setRightSidebarOpen: vi.fn(),
    setRightSidebarTab: vi.fn(),
    setRightSidebarWidth: vi.fn(),
    rollbackCheckpoint: vi.fn(async () => undefined),
    refreshAgentHub: vi.fn(async () => undefined),
    refreshCompiledPrompt: vi.fn(async () => undefined),
    addQuote: vi.fn(),
    pushToast: vi.fn(),
    ...overrides,
  } as unknown as OsmatProductStore;
}

async function mountReviewPanelWithMocks(
  gitFetchMock: ReturnType<typeof vi.fn>,
  checkpointDiffsMock: ReturnType<typeof vi.fn>,
) {
  vi.resetModules();
  let locale: 'zh' | 'en' = 'zh';
  const refs: Array<{ current: unknown }> = [];
  const states: Array<{ value: unknown }> = [];
  const memos: Array<{ deps?: unknown[]; value: unknown }> = [];
  const effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }> = [];
  let pendingEffects: Array<() => void> = [];
  let rIdx = 0;
  let sIdx = 0;
  let mIdx = 0;
  let eIdx = 0;

  const depsChanged = (prev?: unknown[], next?: unknown[]) =>
    !prev || !next || prev.length !== next.length || next.some((v, i) => !Object.is(v, prev[i]));

  vi.doMock('react', async () => {
    const actual = await vi.importActual<typeof import('react')>('react');
    return {
      ...actual,
      useId: () => ':r-sidebar-review:',
      useRef: <T,>(init: T) => {
        const idx = rIdx++;
        if (!refs[idx]) refs[idx] = { current: init };
        return refs[idx]!;
      },
      useState: <T,>(init: T | (() => T)) => {
        const idx = sIdx++;
        if (!states[idx]) {
          states[idx] = { value: typeof init === 'function' ? (init as () => T)() : init };
        }
        return [
          states[idx]!.value as T,
          (next: T | ((prev: T) => T)) => {
            states[idx]!.value = typeof next === 'function'
              ? (next as (p: T) => T)(states[idx]!.value as T)
              : next;
          },
        ] as const;
      },
      useMemo: <T,>(fn: () => T, deps?: unknown[]) => {
        const idx = mIdx++;
        if (!memos[idx] || depsChanged(memos[idx]!.deps, deps)) {
          memos[idx] = { deps, value: fn() };
        }
        return memos[idx]!.value as T;
      },
      useCallback: <T,>(fn: T, deps?: unknown[]) => {
        const idx = mIdx++;
        if (!memos[idx] || depsChanged(memos[idx]!.deps, deps)) {
          memos[idx] = { deps, value: fn };
        }
        return memos[idx]!.value as T;
      },
      useEffect: (eff: () => (() => void) | void, deps?: unknown[]) => {
        const idx = eIdx++;
        const prev = effects[idx];
        if (!prev || depsChanged(prev.deps, deps)) {
          pendingEffects.push(() => {
            if (typeof prev?.cleanup === 'function') prev.cleanup();
            effects[idx] = { deps, cleanup: eff() };
          });
        }
      },
    };
  });
  vi.doMock('../src/i18n/messages', () => ({ useI18n: () => ({ locale }) }));
  vi.doMock('../src/lib/workspaceGitDiffClient', () => ({ fetchWorkspaceGitDiff: gitFetchMock }));
  vi.doMock('../src/state/productApiClient', async () => {
    const actual = await vi.importActual<typeof import('../src/state/productApiClient')>('../src/state/productApiClient');
    return {
      ...actual,
      fetchCheckpointDiffs: checkpointDiffsMock,
    };
  });

  const mod = await import('../src/components/ContextFilesAndReview');
  const RenderImpl = (
    mod.ContextReviewPanel as unknown as {
      type: (props: Parameters<typeof mod.ContextReviewPanel>[0]) => ReactNode;
    }
  ).type;

  return {
    setLocale: (next: 'zh' | 'en') => {
      locale = next;
    },
    render: (props: Parameters<typeof mod.ContextReviewPanel>[0]) => {
      rIdx = 0;
      sIdx = 0;
      mIdx = 0;
      eIdx = 0;
      pendingEffects = [];
      const tree = RenderImpl(props);
      for (const run of pendingEffects.splice(0)) run();
      return tree;
    },
    unmount: () => {
      for (const eff of effects) {
        if (typeof eff?.cleanup === 'function') eff.cleanup();
      }
    },
  };
}

afterEach(() => {
  vi.doUnmock('react');
  vi.doUnmock('../src/i18n/messages');
  vi.doUnmock('../src/lib/workspaceGitDiffClient');
  vi.doUnmock('../src/state/productApiClient');
  vi.resetModules();
  vi.restoreAllMocks();
});

describe('sidebar review scoping, disclosure ARIA, and empty-patch fallback regressions', () => {
  it('hides Review badge, shows empty Review panel, and makes zero /v1/checkpoints requests on blank chat', async () => {
    const historicalCheckpoints = [
      makeCheckpoint('src/leaked.ts', { checkpointId: 'cp-leaked', sessionId: 'sess-old', diffDeferred: true, diffPatch: '' }),
    ];
    const store = makeMockStore({
      activeSession: null,
      checkpoints: historicalCheckpoints,
      rightSidebarTab: 'overview',
    });

    // Overview sidebar Review tab must NOT show leaked count badge
    const sidebarHtml = renderToStaticMarkup(
      createElement(I18nProvider, null, createElement(OsmatContextSidebar, { store, isMobile: false })),
    );
    expect(sidebarHtml).not.toContain('sidebar-count-badge');

    // ContextReviewPanel must show empty state and issue zero /v1/checkpoints fetches
    const gitFetchMock = vi.fn();
    const checkpointDiffsMock = vi.fn(async () => new Map([['cp-leaked', '@@ -1 +1 @@\n-a\n+b']]));
    const panel = await mountReviewPanelWithMocks(gitFetchMock, checkpointDiffsMock);

    const tree = panel.render({ store });
    expect(textOf(tree)).toContain('暂无文件修改记录');
    expect(textOf(tree)).not.toContain('src/leaked.ts');
    expect(checkpointDiffsMock).not.toHaveBeenCalled();

    // Once activeSession is selected, only that session's checkpoints appear
    const activeSession = {
      sessionId: 'sess-current',
      title: 'Current',
      workspacePath: '/workspace/demo-repo',
      workspaceLabel: 'demo-repo',
      updatedAt: '2026-12-25T00:00:00.000Z',
      todos: [],
      entries: [],
    } as unknown as PersistentChatSession;
    const storeWithSession = makeMockStore({
      activeSession,
      checkpoints: [
        ...historicalCheckpoints,
        makeCheckpoint('src/current.ts', { checkpointId: 'cp-current', sessionId: 'sess-current' }),
      ],
    });
    const sessionTree = panel.render({ store: storeWithSession });
    expect(textOf(sessionTree)).toContain('src/current.ts');
    expect(textOf(sessionTree)).not.toContain('src/leaked.ts');
    panel.unmount();
  });

  it('exposes aria-expanded on all diff disclosure buttons and renders localized fallback for empty/headerless patches', async () => {
    const gitFetchMock = vi.fn(async () => ({
      ok: true,
      data: {
        ok: true,
        isGitRepo: true,
        branch: 'main',
        totalAdded: 0,
        totalRemoved: 0,
        files: [
          { filePath: 'assets/logo.png', status: 'modified', added: 0, removed: 0, patch: '' },
          { filePath: 'notes.txt', status: 'modified', added: 0, removed: 0, patch: 'Binary files differ' },
        ],
      },
    }));
    const checkpointDiffsMock = vi.fn(async () => null);
    const panel = await mountReviewPanelWithMocks(gitFetchMock, checkpointDiffsMock);

    const activeSession = {
      sessionId: 'sess-aria',
      title: 'Aria',
      workspacePath: '/workspace/demo-repo',
      workspaceLabel: 'demo-repo',
      updatedAt: '2026-12-25T00:00:00.000Z',
      todos: [],
      entries: [],
    } as unknown as PersistentChatSession;

    const cpEmpty = makeCheckpoint('src/empty.ts', {
      checkpointId: 'cp-empty',
      sessionId: 'sess-aria',
      diffPatch: '',
      diffDeferred: false,
    });
    const cpHeaderless = makeCheckpoint('src/headerless.ts', {
      checkpointId: 'cp-headerless',
      sessionId: 'sess-aria',
      diffPatch: 'plain text without diff headers',
      diffDeferred: false,
    });
    const fallbackDiff: ParsedDiffStats = {
      filePath: 'src/fallback.ts',
      status: 'modified',
      added: 1,
      removed: 0,
      patch: '@@ -1 +1 @@\n+hello',
      lines: [{ kind: 'add', text: '+hello', newLine: 1 }],
    };

    const nativeStore = makeMockStore({
      activeSession,
      checkpoints: [cpEmpty, cpHeaderless],
    });

    // 1. Native checkpoint title, checkpoint view-diff, and fallback tool diff buttons all have aria-expanded
    let tree = panel.render({ store: nativeStore, nativeFallbackToolDiffs: [fallbackDiff] });
    const cpTitleBtn = collectNodes(tree).find(
      (el) => el.type === 'button' && el.props.className === 'ctx-file-trigger' && textOf(el).includes('src/empty.ts'),
    ) as AnyEl;
    const cpViewBtn = collectNodes(tree).find(
      (el) => el.type === 'button' && el.props.className === 'remote-card-mini-copy' && textOf(el).includes('查看对比'),
    ) as AnyEl;
    const fallbackBtn = collectNodes(tree).find(
      (el) => el.type === 'button' && el.props.className === 'ctx-file-trigger' && textOf(el).includes('src/fallback.ts'),
    ) as AnyEl;
    expect(cpTitleBtn.props['aria-expanded']).toBe(false);
    expect(cpViewBtn.props['aria-expanded']).toBe(false);
    expect(fallbackBtn.props['aria-expanded']).toBe(false);

    // Expanding empty-patch checkpoint toggles aria-expanded=true and shows zh fallback notice
    (cpTitleBtn.props.onClick as () => void)();
    tree = panel.render({ store: nativeStore, nativeFallbackToolDiffs: [fallbackDiff] });
    const expandedTitleBtn = collectNodes(tree).find(
      (el) => el.type === 'button' && el.props.className === 'ctx-file-trigger' && textOf(el).includes('src/empty.ts'),
    ) as AnyEl;
    const expandedHideBtn = collectNodes(tree).find(
      (el) => el.type === 'button' && el.props.className === 'remote-card-mini-copy' && textOf(el).includes('收起对比'),
    ) as AnyEl;
    expect(expandedTitleBtn.props['aria-expanded']).toBe(true);
    expect(expandedHideBtn.props['aria-expanded']).toBe(true);
    expect(textOf(tree)).toContain('暂无可展示的差异内容。');

    // Expanding headerless-patch checkpoint in English shows localized en fallback notice
    panel.setLocale('en');
    const headerlessBtn = collectNodes(tree).find(
      (el) => el.type === 'button' && el.props.className === 'ctx-file-trigger' && textOf(el).includes('src/headerless.ts'),
    ) as AnyEl;
    (headerlessBtn.props.onClick as () => void)();
    tree = panel.render({ store: nativeStore, nativeFallbackToolDiffs: [fallbackDiff] });
    expect(textOf(tree)).toContain('No diff content available.');

    // Expanding fallback tool diff toggles aria-expanded=true
    (fallbackBtn.props.onClick as () => void)();
    tree = panel.render({ store: nativeStore, nativeFallbackToolDiffs: [fallbackDiff] });
    const expandedFallbackBtn = collectNodes(tree).find(
      (el) => el.type === 'button' && el.props.className === 'ctx-file-trigger' && textOf(el).includes('src/fallback.ts'),
    ) as AnyEl;
    expect(expandedFallbackBtn.props['aria-expanded']).toBe(true);

    // 2. Git diff card with empty/headerless patch renders localized fallback notice and aria-expanded
    const gitTab = collectNodes(tree).find((el) => el.type === 'button' && textOf(el).includes('Git Tree')) as AnyEl;
    (gitTab.props.onClick as () => void)();
    panel.render({ store: nativeStore, nativeFallbackToolDiffs: [fallbackDiff] });
    await Promise.resolve();
    tree = panel.render({ store: nativeStore, nativeFallbackToolDiffs: [fallbackDiff] });
    const gitFileBtn = collectNodes(tree).find(
      (el) => el.type === 'button' && el.props.className === 'ctx-file-trigger' && textOf(el).includes('assets/logo.png'),
    ) as AnyEl;
    expect(gitFileBtn.props['aria-expanded']).toBe(false);
    (gitFileBtn.props.onClick as () => void)();
    tree = panel.render({ store: nativeStore, nativeFallbackToolDiffs: [fallbackDiff] });
    const expandedGitFileBtn = collectNodes(tree).find(
      (el) => el.type === 'button' && el.props.className === 'ctx-file-trigger' && textOf(el).includes('assets/logo.png'),
    ) as AnyEl;
    expect(expandedGitFileBtn.props['aria-expanded']).toBe(true);
    expect(textOf(tree)).toContain('No diff content available.');

    // 3. Remote session diff button exposes aria-expanded toggling false -> true
    const sessionTab = collectNodes(tree).find((el) => el.type === 'button' && textOf(el).includes('Session')) as AnyEl;
    (sessionTab.props.onClick as () => void)();
    const remoteDiff: ParsedDiffStats = {
      filePath: 'src/remote.ts',
      status: 'modified',
      added: 2,
      removed: 1,
      patch: '@@ -1 +1 @@\n-old\n+new',
      lines: [
        { kind: 'del', text: '-old', oldLine: 1 },
        { kind: 'add', text: '+new', newLine: 1 },
      ],
    };
    const agentHub = {
      activeSession: { runnerId: 'r1', hubSessionId: 'hub-1', workspacePath: '/remote/repo' },
      activeRunner: { id: 'r1', localDirect: false },
      runners: [],
      activeItems: [],
    } as unknown as AgentHubGlobalStore;
    tree = panel.render({ store: nativeStore, agentHub, remoteSessionDiffs: [remoteDiff] });
    const remoteBtn = collectNodes(tree).find(
      (el) => el.type === 'button' && el.props.className === 'ctx-file-trigger' && textOf(el).includes('src/remote.ts'),
    ) as AnyEl;
    expect(remoteBtn.props['aria-expanded']).toBe(false);
    (remoteBtn.props.onClick as () => void)();
    tree = panel.render({ store: nativeStore, agentHub, remoteSessionDiffs: [remoteDiff] });
    const expandedRemoteBtn = collectNodes(tree).find(
      (el) => el.type === 'button' && el.props.className === 'ctx-file-trigger' && textOf(el).includes('src/remote.ts'),
    ) as AnyEl;
    expect(expandedRemoteBtn.props['aria-expanded']).toBe(true);
    panel.unmount();
  });
});
