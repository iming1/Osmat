/**
 * Osmat Client-Synced Prompt Snippets Store & Pure Helpers (`promptSnippetsStore.ts`).
 * - Pure CRUD, search, active-agent scoping, reordering, and cursor-position text insertion
 * - Lightweight pub-sub hook (`usePromptSnippets`) so AgentHub remote composers stay synced
 *   without threading extra props through `App.tsx` or `AgentHubMainStage.tsx`.
 * Author: Tanner
 */
import { useEffect, useState } from 'react';
import { normalizePromptSnippets, type PromptSnippet } from '@osmat/protocol';
import { LS_PRODUCT_KEYS, readLocalJson } from './productAndroidBridge';

type SnippetsListener = (snippets: PromptSnippet[]) => void;

const listeners = new Set<SnippetsListener>();
let latestSnippetsCache: PromptSnippet[] | null = null;

function readSnippetsFromStorage(): PromptSnippet[] {
  const saved = readLocalJson<{ promptSnippets?: unknown }>(LS_PRODUCT_KEYS.settings, {});
  return normalizePromptSnippets(saved.promptSnippets);
}

export function notifyPromptSnippetsChanged(snippets?: readonly PromptSnippet[]): void {
  const next = normalizePromptSnippets(snippets ?? readSnippetsFromStorage());
  latestSnippetsCache = next;
  for (const listener of listeners) {
    listener(next);
  }
}

export function usePromptSnippets(override?: readonly PromptSnippet[]): PromptSnippet[] {
  const [snippets, setSnippets] = useState<PromptSnippet[]>(() =>
    override ? normalizePromptSnippets(override) : (latestSnippetsCache ?? readSnippetsFromStorage()),
  );

  useEffect(() => {
    if (override) {
      setSnippets(normalizePromptSnippets(override));
      return;
    }
    setSnippets(latestSnippetsCache ?? readSnippetsFromStorage());
    const onUpdate: SnippetsListener = (next) => setSnippets(next);
    listeners.add(onUpdate);
    const onStorage = (ev: StorageEvent) => {
      if (ev.key === LS_PRODUCT_KEYS.settings) {
        const next = readSnippetsFromStorage();
        latestSnippetsCache = next;
        setSnippets(next);
      }
    };
    window.addEventListener('storage', onStorage);
    return () => {
      listeners.delete(onUpdate);
      window.removeEventListener('storage', onStorage);
    };
  }, [override]);

  return snippets;
}

export function isSnippetVisibleForAgent(snippet: Pick<PromptSnippet, 'agentIds'>, activeAgentId?: string): boolean {
  if (!snippet.agentIds || snippet.agentIds.length === 0) return true;
  const cleanAgent = (activeAgentId ?? '').trim().toLowerCase();
  if (!cleanAgent) return true;
  return snippet.agentIds.some((id) => id.trim().toLowerCase() === cleanAgent);
}

export function filterPromptSnippets(
  snippets: readonly PromptSnippet[],
  opts: { query?: string; activeAgentId?: string; includeOtherAgents?: boolean },
): PromptSnippet[] {
  const q = (opts.query ?? '').trim().toLowerCase();
  return normalizePromptSnippets(snippets).filter((item) => {
    if (!opts.includeOtherAgents && !isSnippetVisibleForAgent(item, opts.activeAgentId)) return false;
    if (!q) return true;
    return (
      item.title.toLowerCase().includes(q) ||
      item.description.toLowerCase().includes(q) ||
      item.body.toLowerCase().includes(q)
    );
  });
}

export function createPromptSnippetItem(
  existing: readonly PromptSnippet[],
  input: { title: string; description?: string; body: string; agentIds?: string[] },
): PromptSnippet[] {
  const base = normalizePromptSnippets(existing);
  const now = new Date().toISOString();
  const id = `ps_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  const nextItem: PromptSnippet = {
    id,
    title: input.title.trim(),
    description: (input.description ?? '').trim(),
    body: input.body.trim(),
    agentIds: Array.from(new Set((input.agentIds ?? []).map((a) => a.trim()).filter(Boolean))),
    order: base.length,
    updatedAt: now,
  };
  return normalizePromptSnippets([...base, nextItem]);
}

export function updatePromptSnippetItem(
  existing: readonly PromptSnippet[],
  id: string,
  patch: { title?: string; description?: string; body?: string; agentIds?: string[] },
): PromptSnippet[] {
  const now = new Date().toISOString();
  const next = normalizePromptSnippets(existing).map((item) => {
    if (item.id !== id) return item;
    return {
      ...item,
      ...(patch.title !== undefined ? { title: patch.title.trim() } : {}),
      ...(patch.description !== undefined ? { description: patch.description.trim() } : {}),
      ...(patch.body !== undefined ? { body: patch.body.trim() } : {}),
      ...(patch.agentIds !== undefined
        ? { agentIds: Array.from(new Set(patch.agentIds.map((a) => a.trim()).filter(Boolean))) }
        : {}),
      updatedAt: now,
    };
  });
  return normalizePromptSnippets(next);
}

export function deletePromptSnippetItem(existing: readonly PromptSnippet[], id: string): PromptSnippet[] {
  return normalizePromptSnippets(existing.filter((item) => item.id !== id));
}

export function movePromptSnippetItem(
  existing: readonly PromptSnippet[],
  id: string,
  direction: 'up' | 'down',
): PromptSnippet[] {
  const list = normalizePromptSnippets(existing);
  const idx = list.findIndex((item) => item.id === id);
  if (idx === -1) return list;
  const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
  if (targetIdx < 0 || targetIdx >= list.length) return list;
  const next = [...list];
  const [moved] = next.splice(idx, 1);
  next.splice(targetIdx, 0, moved!);
  return next.map((item, i) => ({ ...item, order: i }));
}

/**
 * Insert text at the current textarea selection range without clearing surrounding draft text.
 */
export function insertTextAtCursor(
  currentText: string,
  insertText: string,
  selectionStart?: number | null,
  selectionEnd?: number | null,
): { nextText: string; nextCursor: number } {
  const safeEnd =
    typeof selectionEnd === 'number' && Number.isFinite(selectionEnd)
      ? Math.max(0, Math.min(currentText.length, selectionEnd))
      : currentText.length;
  const safeStart =
    typeof selectionStart === 'number' && Number.isFinite(selectionStart)
      ? Math.max(0, Math.min(safeEnd, selectionStart))
      : safeEnd;
  const before = currentText.slice(0, safeStart);
  const after = currentText.slice(safeEnd);
  const nextText = `${before}${insertText}${after}`;
  return {
    nextText,
    nextCursor: before.length + insertText.length,
  };
}
