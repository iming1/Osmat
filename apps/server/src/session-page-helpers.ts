/**
 * Session pagination & sibling-fork descriptor helpers (`session-page-helpers.ts`).
 * - Supports backward-compatible head-first (`offset`/`limit`) and tail-first (`tail=1`) slicing.
 * - Computes lightweight sibling-fork descriptors for loaded active-branch entries so web clients
 *   preserve branch switcher indicators without downloading inactive branches.
 * Author: Tanner
 */
import {
  projectActiveBranchEntries,
  resolveBranchTodos,
  type PersistentChatSession,
  type SessionTreeEntry,
} from '@osmat/protocol';
import { cloneEntry } from './product-store-helpers.js';

export const DEFAULT_SESSION_PAGE_LIMIT = 100;
export const MAX_SESSION_PAGE_LIMIT = 500;

export interface SessionBranchSiblingTarget {
  entryId: string;
  leafId: string;
}

export interface SessionBranchSiblingInfo {
  index: number;
  total: number;
  prevLeafId: string | null;
  nextLeafId: string | null;
  siblings: SessionBranchSiblingTarget[];
}

export interface SessionPageOptions {
  offset?: number;
  limit?: number;
  activeBranchOnly?: boolean;
  tail?: boolean;
}

export interface SessionPageResult {
  session: PersistentChatSession & { entryCount: number };
  totalEntries: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  siblingBranches?: Record<string, SessionBranchSiblingInfo>;
}

export function clampSessionPageLimit(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_SESSION_PAGE_LIMIT;
  return Math.max(1, Math.min(MAX_SESSION_PAGE_LIMIT, Math.trunc(raw)));
}

export function clampSessionPageOffset(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return 0;
  return Math.max(0, Math.trunc(raw));
}

export function computeSessionPageSlice(
  sourceEntries: readonly SessionTreeEntry[],
  opts?: { offset?: number; limit?: number; tail?: boolean },
): { slice: SessionTreeEntry[]; totalEntries: number; offset: number; limit: number; hasMore: boolean } {
  const totalEntries = sourceEntries.length;
  const reqOffset = clampSessionPageOffset(opts?.offset);
  const hasExplicitLimit = opts?.limit !== undefined;
  const limit = hasExplicitLimit ? clampSessionPageLimit(opts?.limit) : (opts?.tail ? DEFAULT_SESSION_PAGE_LIMIT : totalEntries);

  if (opts?.tail) {
    const end = Math.max(0, totalEntries - reqOffset);
    const start = Math.max(0, end - limit);
    return {
      slice: sourceEntries.slice(start, end),
      totalEntries,
      offset: start,
      limit,
      hasMore: start > 0,
    };
  }

  if (!hasExplicitLimit) {
    return {
      slice: sourceEntries.slice(),
      totalEntries,
      offset: 0,
      limit: totalEntries,
      hasMore: false,
    };
  }

  const slice = sourceEntries.slice(reqOffset, reqOffset + limit);
  return {
    slice,
    totalEntries,
    offset: reqOffset,
    limit,
    hasMore: reqOffset + slice.length < totalEntries,
  };
}

/**
 * Computes lightweight sibling-fork descriptors for `loadedEntries` from the full session tree.
 * Matches the web `buildSiblingBranchIndex` grouping and deepest-leaf resolution semantics.
 */
export function computeSiblingBranchDescriptors(
  fullEntries: readonly SessionTreeEntry[],
  loadedEntries: readonly SessionTreeEntry[],
): Record<string, SessionBranchSiblingInfo> {
  const result: Record<string, SessionBranchSiblingInfo> = {};
  if (
    loadedEntries.length === 0 ||
    fullEntries.length < 2 ||
    (!fullEntries.some((entry) => entry.parentId) && fullEntries.some((entry) => entry.kind !== 'user'))
  ) {
    return result;
  }

  const loadedIds = new Set(loadedEntries.map((entry) => entry.id));
  const lastChild = new Map<string, string>();
  const groups = new Map<string, string[]>();

  for (const entry of fullEntries) {
    if (entry.parentId) lastChild.set(entry.parentId, entry.id);
    if (entry.kind !== 'user' && entry.kind !== 'assistant') continue;
    const key = `${entry.kind}:${entry.parentId ?? ''}`;
    const group = groups.get(key);
    if (group) group.push(entry.id);
    else groups.set(key, [entry.id]);
  }

  const leaves = new Map<string, string>();
  const resolveDeepestLeafId = (startId: string): string => {
    let current = startId;
    const seen = new Set<string>();
    while (!leaves.has(current) && lastChild.has(current)) {
      seen.add(current);
      const next = lastChild.get(current)!;
      if (seen.has(next)) return current;
      current = next;
    }
    const leaf = leaves.get(current) ?? current;
    for (const ancestor of seen) leaves.set(ancestor, leaf);
    return leaf;
  };

  for (const group of groups.values()) {
    if (group.length < 2) continue;
    if (!group.some((entryId) => loadedIds.has(entryId))) continue;
    const siblings = group.map((entryId) => ({ entryId, leafId: resolveDeepestLeafId(entryId) }));
    for (let position = 0; position < siblings.length; position += 1) {
      const entryId = siblings[position]!.entryId;
      if (!loadedIds.has(entryId)) continue;
      result[entryId] = {
        index: position,
        total: siblings.length,
        prevLeafId: siblings[position - 1]?.leafId ?? null,
        nextLeafId: siblings[position + 1]?.leafId ?? null,
        siblings,
      };
    }
  }

  return result;
}

export function buildSessionPageFromFull(
  full: PersistentChatSession,
  opts?: SessionPageOptions,
): SessionPageResult {
  const sourceEntries = opts?.activeBranchOnly
    ? projectActiveBranchEntries(full.entries, full.activeLeafId)
    : full.entries;
  const page = computeSessionPageSlice(sourceEntries, opts);
  const siblingBranches = opts?.activeBranchOnly
    ? computeSiblingBranchDescriptors(full.entries, page.slice)
    : undefined;
  return {
    session: {
      ...full,
      entryCount: full.entries.length,
      entries: page.slice.map(cloneEntry),
      todos: resolveBranchTodos(full.entries, full.activeLeafId, full.todos),
    },
    totalEntries: page.totalEntries,
    offset: page.offset,
    limit: page.limit,
    hasMore: page.hasMore,
    ...(siblingBranches ? { siblingBranches } : {}),
  };
}
