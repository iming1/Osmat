import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchWorkspaceGitDiff } from '../src/lib/workspaceGitDiffClient';
import { fetchProductBootstrap, fetchProductWorkspaceFiles } from '../src/state/productApiClient';
import type { OsmatProductStore } from '../src/types/product';

afterEach(() => {
  vi.doUnmock('react');
  vi.doUnmock('../src/i18n/messages');
  vi.resetModules();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function connectServerHub(
  handler: (url: string, init?: RequestInit) => Promise<Response | Record<string, unknown>>,
) {
  const headers = new Headers({ 'content-type': 'application/json' });
  const fetchSpy = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes('/v1/product/bootstrap')) {
      return {
        ok: true,
        status: 200,
        headers,
        json: async () => ({
          ok: true,
          serverVersion: '2.11.7',
          sessions: [],
          checkpoints: [],
          workspaces: [],
        }),
      };
    }
    return handler(url, init);
  });
  vi.stubGlobal('fetch', fetchSpy);
  await fetchProductBootstrap();
  fetchSpy.mockClear();
  return fetchSpy;
}

describe('structured workspace file and Git diff error handling', () => {
  it('maps structured workspace file error codes to localized Chinese messages across 404/400/403/500 responses', async () => {
    const headers = new Headers({ 'content-type': 'application/json' });
    const cases: Array<{ key: string; status: number; error: string; expected: string }> = [
      { key: 'ws-missing', status: 404, error: 'workspace_missing', expected: '工作区目录不存在，可能已被移动或删除' },
      { key: 'path-missing', status: 404, error: 'path_not_found', expected: '目标目录不存在，可能已被移动或删除' },
      { key: 'not-dir', status: 400, error: 'not_a_directory', expected: '目标路径不是目录，无法按文件夹浏览' },
      { key: 'perm-denied', status: 403, error: 'permission_denied', expected: '没有权限读取该目录' },
      { key: 'read-fail', status: 500, error: 'read_failed', expected: '读取目录失败，请重试' },
    ];

    await connectServerHub(async (url) => {
      const hit = cases.find((c) => url.includes(c.key));
      return {
        ok: false,
        status: hit?.status ?? 500,
        headers,
        json: async () => ({ ok: false, error: hit?.error ?? 'read_failed', files: [] }),
      };
    });

    for (const c of cases) {
      let truncated = true;
      await expect(
        fetchProductWorkspaceFiles(`/tmp/${c.key}`, undefined, false, (t) => { truncated = t; }),
      ).rejects.toThrow(c.expected);
      expect(truncated).toBe(false);
    }
  });

  it('maps git_status_failed, git_status_truncated, and workspace_missing in Chinese and English when message is absent', async () => {
    const headers = new Headers({ 'content-type': 'application/json' });
    const cases: Array<{
      key: string;
      status: number;
      payload: Record<string, unknown>;
      expectedZh: string;
      expectedEn: string;
    }> = [
      {
        key: 'status-failed',
        status: 500,
        payload: { ok: false, error: 'git_status_failed', isGitRepo: true, files: [] },
        expectedZh: '读取 Git 仓库状态失败',
        expectedEn: 'Failed to read Git repository status',
      },
      {
        key: 'status-truncated',
        status: 500,
        payload: { ok: false, error: 'git_status_truncated', isGitRepo: true, files: [] },
        expectedZh: 'Git 状态输出过大',
        expectedEn: 'Git status output was too large',
      },
      {
        key: 'ws-missing',
        status: 404,
        payload: { ok: false, error: 'workspace_missing', isGitRepo: false, files: [] },
        expectedZh: '工作区目录不存在',
        expectedEn: 'The workspace directory does not exist.',
      },
      {
        key: 'with-message',
        status: 500,
        payload: { ok: false, error: 'git_status_failed', message: 'fatal: index file corrupt', isGitRepo: true, files: [] },
        expectedZh: 'fatal: index file corrupt',
        expectedEn: 'fatal: index file corrupt',
      },
    ];

    await connectServerHub(async (url) => {
      const hit = cases.find((c) => url.includes(c.key));
      return {
        ok: false,
        status: hit?.status ?? 500,
        headers,
        json: async () => hit?.payload ?? { ok: false, error: 'git_status_failed', files: [] },
      };
    });

    const ctrl = new AbortController();
    for (const c of cases) {
      const zh = await fetchWorkspaceGitDiff(`/tmp/${c.key}`, ctrl.signal, false);
      expect(zh.ok).toBe(false);
      if (!zh.ok) expect(zh.error).toContain(c.expectedZh);

      const en = await fetchWorkspaceGitDiff(`/tmp/${c.key}`, ctrl.signal, true);
      expect(en.ok).toBe(false);
      if (!en.ok) expect(en.error).toContain(c.expectedEn);
    }
  });

  it('renders localized role=alert error cards with Retry buttons in ContextWorkspaceFilesPanel and ContextReviewPanel', async () => {
    let filesRetryHandler: (() => void) | undefined;
    let filesRetryState = 0;

    vi.resetModules();
    vi.doMock('react', async () => {
      const actual = await vi.importActual<typeof import('react')>('react');
      let stateIdx = 0;
      return {
        ...actual,
        useState: (initial: unknown) => {
          const idx = stateIdx++;
          if (idx === 0) return ['', vi.fn()]; // subPath
          if (idx === 1) return [[], vi.fn()]; // files
          if (idx === 2) return ['没有权限读取该目录', vi.fn()]; // error
          if (idx === 3) return [false, vi.fn()]; // truncated
          if (idx === 4) return [false, vi.fn()]; // loading
          if (idx === 5) return [null, vi.fn()]; // preview
          if (idx === 6) return [null, vi.fn()]; // previewLoadingPath
          if (idx === 7) {
            const setRetry = (updater: number | ((c: number) => number)) => {
              filesRetryState = typeof updater === 'function' ? updater(filesRetryState) : updater;
            };
            filesRetryHandler = () => setRetry((c) => c + 1);
            return [filesRetryState, setRetry];
          }
          return [typeof initial === 'function' ? (initial as () => unknown)() : initial, vi.fn()];
        },
        useEffect: () => {},
      };
    });

    const { ContextWorkspaceFilesPanel } = await import('../src/components/ContextWorkspaceFilesPanel');
    const store = {
      connectionMode: 'server-hub',
      hostCapabilities: { platform: 'linux', workspaceRoot: '/tmp/ws' },
      selectedWorkspacePath: '/tmp/ws',
      workspaces: [],
      activeSession: { sessionId: 's1', workspacePath: '/tmp/ws', entries: [], todos: [] },
      checkpoints: [],
      listWorkspaceTree: vi.fn(async () => []),
      readWorkspaceFile: vi.fn(async () => ({ ok: false, path: '', content: '', truncated: false })),
      addQuote: vi.fn(),
      pushToast: vi.fn(),
    } as unknown as OsmatProductStore;

    const filesHtml = renderToStaticMarkup(createElement(ContextWorkspaceFilesPanel, { store }));
    expect(filesHtml).toContain('role="alert"');
    expect(filesHtml).toContain('无法读取目录');
    expect(filesHtml).toContain('没有权限读取该目录');
    expect(filesHtml).toContain('重试');
    filesRetryHandler?.();
    expect(filesRetryState).toBe(1);

    vi.doUnmock('react');
    vi.resetModules();
    vi.doMock('react', async () => {
      const actual = await vi.importActual<typeof import('react')>('react');
      let stateIdx = 0;
      return {
        ...actual,
        useState: (initial: unknown) => {
          const idx = stateIdx++;
          if (idx === 0) return ['git', vi.fn()]; // sourceTab
          if (idx === 1) return [null, vi.fn()]; // expandedId
          if (idx === 2) return [false, vi.fn()]; // gitLoading
          if (idx === 3) return [null, vi.fn()]; // gitDiff
          if (idx === 4) return ['读取 Git 仓库状态失败，请检查仓库状态后重试', vi.fn()]; // gitError
          return [typeof initial === 'function' ? (initial as () => unknown)() : initial, vi.fn()];
        },
        useEffect: () => {},
      };
    });

    const { I18nProvider } = await import('../src/i18n/messages');
    const { ContextReviewPanel } = await import('../src/components/ContextFilesAndReview');
    const reviewHtml = renderToStaticMarkup(
      createElement(I18nProvider, null, createElement(ContextReviewPanel, { store })),
    );
    expect(reviewHtml).toContain('role="alert"');
    expect(reviewHtml).toContain('无法读取 Git 变更');
    expect(reviewHtml).toContain('读取 Git 仓库状态失败，请检查仓库状态后重试');
    expect(reviewHtml).toContain('重试');
  });
});
