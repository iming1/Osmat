/**
 * Pure helpers for Osmat session forking (`sessionForkHelpers.ts`).
 * - Normalizes fork targets (`entryId`, `beforeEntryId`, `newTitle`) and browser-local branch slicing.
 * - Derives normalized `(分支)` / `(fork)` titles and builds reverse-chronological turn picker options.
 * Author: Tanner
 */
import {
  projectActiveBranchEntries,
  resolveEffectiveSessionLeafId,
  type PersistentChatSession,
  type SessionTreeEntry,
} from '@osmat/protocol';

export type BranchSessionTarget =
  | string
  | {
      entryId?: string;
      beforeEntryId?: string;
      newTitle?: string;
    };

export interface NormalizedBranchTarget {
  entryId?: string;
  beforeEntryId?: string;
  newTitle?: string;
}

export interface LocalBranchSliceResult {
  sliced: SessionTreeEntry[];
  resolvedEntryId?: string;
  activeLeafId: string | null | undefined;
  copyFallbackTodos: boolean;
}

export type SessionForkOption =
  | {
      id: 'fork:full';
      kind: 'full';
      label: string;
      description: string;
      badge: string;
      keywords: string;
    }
  | {
      id: string;
      kind: 'before-turn';
      entryId: string;
      turnNumber: number;
      label: string;
      promptText: string;
      timestampLabel: string;
      keywords: string;
    };

export function normalizeBranchSessionTarget(target?: BranchSessionTarget): NormalizedBranchTarget {
  if (typeof target === 'string') {
    const entryId = target.trim() || undefined;
    return entryId ? { entryId } : {};
  }
  if (!target) return {};
  const beforeEntryId = target.beforeEntryId?.trim() || undefined;
  const entryId = beforeEntryId ? undefined : (target.entryId?.trim() || undefined);
  const newTitle = target.newTitle?.trim() || undefined;
  return {
    ...(entryId ? { entryId } : {}),
    ...(beforeEntryId ? { beforeEntryId } : {}),
    ...(newTitle ? { newTitle } : {}),
  };
}

export function buildBranchRequestBody(target: NormalizedBranchTarget): Record<string, string> {
  const body: Record<string, string> = {};
  if (target.beforeEntryId) body.beforeEntryId = target.beforeEntryId;
  else if (target.entryId) body.entryId = target.entryId;
  if (target.newTitle) body.newTitle = target.newTitle;
  return body;
}

function sliceUpToEntry(entries: SessionTreeEntry[], entryId: string): SessionTreeEntry[] | null {
  if (!entries.some((e) => e.id === entryId)) return null;
  return projectActiveBranchEntries(entries, entryId).map((e) => ({ ...e }));
}

export function sliceEntriesForBranchTarget(
  entries: SessionTreeEntry[],
  activeLeafId: string | null | undefined,
  target: NormalizedBranchTarget,
): LocalBranchSliceResult | null {
  const effectiveLeafId = resolveEffectiveSessionLeafId(entries, activeLeafId);
  if (target.beforeEntryId) {
    const upToTarget = sliceUpToEntry(entries, target.beforeEntryId);
    if (!upToTarget) return null;
    const sliced = upToTarget.slice(0, -1);
    const resolvedEntryId = sliced.at(-1)?.id;
    return {
      sliced,
      resolvedEntryId,
      activeLeafId: resolvedEntryId ?? null,
      copyFallbackTodos: sliced.length > 0,
    };
  }
  if (target.entryId) {
    const sliced = sliceUpToEntry(entries, target.entryId);
    if (!sliced) return null;
    return {
      sliced,
      resolvedEntryId: target.entryId,
      activeLeafId: target.entryId,
      copyFallbackTodos: true,
    };
  }
  if (activeLeafId === null) {
    return {
      sliced: [],
      resolvedEntryId: undefined,
      activeLeafId: null,
      copyFallbackTodos: false,
    };
  }
  const sliced = effectiveLeafId ? (sliceUpToEntry(entries, effectiveLeafId) ?? []) : [];
  const resolvedEntryId = effectiveLeafId ?? undefined;
  return {
    sliced,
    resolvedEntryId,
    activeLeafId: resolvedEntryId,
    copyFallbackTodos: true,
  };
}

const TRAILING_FORK_SUFFIX_RE = /\s*(?:\((?:fork|分支)(?:\s+\d+)?\)|（(?:fork|分支)(?:\s+\d+)?）)\s*$/iu;

export function normalizeForkTitle(sourceTitle: string | undefined, isEn: boolean): string {
  const trimmed = (sourceTitle ?? '').trim();
  const fallback = isEn ? 'New chat' : '新建对话';
  if (!trimmed) return isEn ? `${fallback} (fork)` : `${fallback} (分支)`;
  const base = trimmed.replace(TRAILING_FORK_SUFFIX_RE, '').trim() || trimmed;
  return isEn ? `${base} (fork)` : `${base} (分支)`;
}

export function truncateForkTurnPreview(content: string | undefined, isEn: boolean, maxLen = 120): string {
  const collapsed = (content ?? '').replace(/\s+/g, ' ').trim();
  if (!collapsed) return isEn ? '(Empty message)' : '（空消息）';
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function formatForkTurnTimestamp(iso: string | undefined, isEn: boolean): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  try {
    return new Intl.DateTimeFormat(isEn ? 'en-US' : 'zh-CN', sameDay
      ? { hour: '2-digit', minute: '2-digit', hour12: false }
      : { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false },
    ).format(d);
  } catch {
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
  }
}

export function buildSessionForkOptions(session: PersistentChatSession, isEn: boolean): SessionForkOption[] {
  const activeEntries = projectActiveBranchEntries(session.entries, session.activeLeafId);
  const userTurns = activeEntries.filter((entry) => entry.kind === 'user');
  const fullOption: SessionForkOption = {
    id: 'fork:full',
    kind: 'full',
    label: isEn ? 'Full session' : '完整会话',
    description: isEn
      ? 'Clone the entire active branch into a new child session'
      : '复制当前活跃分支的全部历史到新会话',
    badge: isEn
      ? `${userTurns.length} ${userTurns.length === 1 ? 'turn' : 'turns'}`
      : `${userTurns.length} 轮对话`,
    keywords: 'full session all clone duplicate 完整 会话 全部 复制 分支',
  };

  const turnOptions: SessionForkOption[] = [];
  for (let i = userTurns.length - 1; i >= 0; i -= 1) {
    const entry = userTurns[i]!;
    const turnNumber = i + 1;
    const promptText = entry.content ?? '';
    const preview = truncateForkTurnPreview(promptText, isEn);
    const timestampLabel = formatForkTurnTimestamp(entry.timestamp, isEn);
    turnOptions.push({
      id: `fork:turn:${entry.id}`,
      kind: 'before-turn',
      entryId: entry.id,
      turnNumber,
      label: preview,
      promptText,
      timestampLabel,
      keywords: `#${turnNumber} turn ${turnNumber} ${promptText} ${timestampLabel}`,
    });
  }

  return [fullOption, ...turnOptions];
}

export function filterSessionForkOptions(
  options: readonly SessionForkOption[],
  query: string,
): SessionForkOption[] {
  const clean = query.trim().toLowerCase();
  if (!clean) return [...options];
  return options.filter((opt) =>
    `${opt.label} ${opt.keywords}`.toLowerCase().includes(clean),
  );
}
