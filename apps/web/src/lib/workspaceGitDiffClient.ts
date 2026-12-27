/**
 * Workspace Git Diff Client (`workspaceGitDiffClient.ts`).
 * Extracted from `productApiClient.ts` so review-panel Git diff fetching stays focused
 * and keeps `productApiClient.ts` well below the 800-line limit.
 * Author: Tanner
 */
import { resolveHubApiUrl, withAndroidLoopbackAuth } from '../state/productApiClient';

export interface WorkspaceGitFileDiff {
  filePath: string;
  oldPath?: string;
  status: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked';
  added: number;
  removed: number;
  patch: string;
  truncated?: boolean;
}

export interface WorkspaceGitDiffPayload {
  ok?: boolean;
  error?: string;
  message?: string;
  workspacePath?: string;
  isGitRepo?: boolean;
  branch?: string;
  totalAdded?: number;
  totalRemoved?: number;
  files?: WorkspaceGitFileDiff[];
  truncatedFiles?: number;
}

function formatWorkspaceGitDiffError(
  status: number,
  data: WorkspaceGitDiffPayload | null,
  isEn: boolean,
): string {
  const msg = typeof data?.message === 'string' && data.message.trim() ? data.message.trim() : '';
  if (msg) return msg;
  switch (data?.error) {
    case 'git_status_truncated':
      return isEn
        ? 'Git status output was too large to load. Narrow the workspace or reduce untracked files and retry.'
        : 'Git 状态输出过大，无法完整读取，请缩小工作区范围或清理未跟踪文件后重试';
    case 'git_status_failed':
      return isEn
        ? 'Failed to read Git repository status. Check the repository state and retry.'
        : '读取 Git 仓库状态失败，请检查仓库状态后重试';
    case 'workspace_missing':
      return isEn
        ? 'The workspace directory does not exist.'
        : '工作区目录不存在，可能已被移动或删除';
    case 'workspace_not_registered':
      return isEn
        ? 'The workspace is not registered. Please select it again.'
        : '当前工作区未注册或已失效，请重新选择';
    default:
      return data?.error || (status > 0
        ? (isEn ? `Failed to load Git diff (HTTP ${status})` : `读取 Git 变更失败（HTTP ${status}）`)
        : (isEn ? 'Invalid Git diff response' : 'Git 变更返回格式异常'));
  }
}

export async function fetchWorkspaceGitDiff(
  workspacePath: string,
  signal: AbortSignal,
  isEn: boolean,
): Promise<{ ok: true; data: WorkspaceGitDiffPayload } | { ok: false; error: string; aborted?: boolean }> {
  try {
    const url = resolveHubApiUrl(`/v1/workspaces/diff?workspacePath=${encodeURIComponent(workspacePath)}`);
    const res = await fetch(url, withAndroidLoopbackAuth(url, { signal }));
    if (signal.aborted) return { ok: false, error: '', aborted: true };
    const data = (await res.json().catch(() => null)) as WorkspaceGitDiffPayload | null;
    if (signal.aborted) return { ok: false, error: '', aborted: true };
    if (!res.ok) {
      return {
        ok: false,
        error: formatWorkspaceGitDiffError(res.status, data, isEn),
      };
    }
    if (!data || !data.ok) {
      return {
        ok: false,
        error: formatWorkspaceGitDiffError(0, data, isEn),
      };
    }
    return { ok: true, data };
  } catch (err) {
    if (signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
      return { ok: false, error: '', aborted: true };
    }
    return {
      ok: false,
      error: err instanceof Error && err.message ? err.message : (isEn ? 'Failed to load Git diff' : '无法读取工作区 Git 变更'),
    };
  }
}
