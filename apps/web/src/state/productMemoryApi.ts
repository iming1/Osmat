/**
 * Osmat — Declarative Memory API helper (`productMemoryApi.ts`).
 * Extracted from `productApiClient.ts` to keep `productApiClient.ts` under the 800-line cap.
 * Author: Tanner
 */
import type { MemoryMutationResult, MemoryTargetFile } from '@osmat/protocol';
import { fetchProductJson, jsonPost, resolveHubApiUrl } from './productApiClient';
import { getActiveConnectionInfo } from './productBootstrapConn';
import { mutateStandaloneMemory, previewStandaloneMemoryMutation } from './productSseClient';

const FALLBACK_ANDROID_MEMORY_ERROR = '保存记忆失败，请检查手机服务连接';

function extractServerError(data: Record<string, unknown> | null): string | undefined {
  if (typeof data?.message === 'string' && data.message.trim()) return data.message.trim();
  if (typeof data?.error === 'string' && data.error.trim()) return data.error.trim();
  return undefined;
}

export async function mutateProductMemory(params: {
  action: 'add' | 'patch' | 'remove';
  target: MemoryTargetFile;
  content?: string;
  oldText?: string;
}): Promise<MemoryMutationResult> {
  const mode = getActiveConnectionInfo().mode;
  if (mode === 'server-hub') {
    const res = await fetchProductJson(resolveHubApiUrl('/v1/memory'), jsonPost('POST', params));
    if (res.data && typeof res.data.ok === 'boolean' && res.data.state) {
      return res.data as unknown as MemoryMutationResult;
    }
  }
  if (mode === 'android-standalone') {
    const { result, previousState, memoryMd, userMd, commit } = await previewStandaloneMemoryMutation(params);
    if (!result.ok) return result;
    const res = await fetchProductJson(
      resolveHubApiUrl('/v1/memory'),
      jsonPost('POST', params.target === 'USER.md' ? { userMd } : { memoryMd }),
    );
    if (res.ok && res.data?.ok === true) {
      commit();
      return result;
    }
    const prevEntries = params.target === 'USER.md' ? previousState.userEntries : previousState.memoryEntries;
    const prevChars = params.target === 'USER.md' ? previousState.userChars : previousState.memoryChars;
    return {
      ...result,
      ok: false,
      entries: [...prevEntries],
      charsUsed: prevChars,
      error: extractServerError(res.data) ?? FALLBACK_ANDROID_MEMORY_ERROR,
      state: previousState,
    };
  }
  const { result } = await mutateStandaloneMemory(params, mode);
  return result;
}
