/**
 * Session pagination & sibling-fork descriptor helpers (`session-page-helpers.ts`).
 * - Supports backward-compatible head-first (`offset`/`limit`) and tail-first (`tail=1`) slicing.
 * - Computes lightweight sibling-fork descriptors for loaded active-branch entries so web clients
 *   preserve branch switcher indicators without downloading inactive branches.
 * Author: Tanner
 */
import {
  indexSiblingBranches,
  projectActiveBranchEntries,
  resolveBranchTodos,
  type BranchSiblingInfo,
  type BranchSiblingTarget,
  type PersistentChatSession,
  type SessionTreeEntry,
} from '@osmat/protocol';
import { cloneEntry } from './product-store-helpers.js';

export const DEFAULT_SESSION_PAGE_LIMIT = 100;
export const MAX_SESSION_PAGE_LIMIT = 500;

export type SessionBranchSiblingTarget = BranchSiblingTarget;
export type SessionBranchSiblingInfo = BranchSiblingInfo;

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
 * Delegates to `@osmat/protocol` `indexSiblingBranches` so server and web share identical semantics.
 */
export function computeSiblingBranchDescriptors(
  fullEntries: readonly SessionTreeEntry[],
  loadedEntries: readonly SessionTreeEntry[],
): Record<string, SessionBranchSiblingInfo> {
  if (loadedEntries.length === 0) return {};
  const loadedIds = new Set(loadedEntries.map((entry) => entry.id));
  return Object.fromEntries(indexSiblingBranches(fullEntries, loadedIds));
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
