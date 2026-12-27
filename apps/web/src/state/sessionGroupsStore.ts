/**
 * Account-scoped client mirror for remote AgentHub session group assignments
 * and per-device collapsed sidebar folder state (`sessionGroupsStore.ts`).
 * Modeled on `archivedSessionsStore.ts`: never alters remote workstation files,
 * never treats business 404 (`session_not_found`/`device_not_found`/`runner_not_found`)
 * as an unsupported gateway, and clears cached tenant state on account/workspace switch or logout.
 * Author: Tanner
 */
import { useCallback, useEffect, useState } from 'react';
import { computeDeterministicPrefixHash } from '@osmat/harness/prefix-hash';
import { registerPlatformTenantCacheResetHook } from '../lib/platformCacheReset';
import {
  buildRemoteArchiveKeys,
  type RemoteArchivableRef,
} from './archivedSessionsStore';
import { readLocalJson, writeLocalJson } from './productAndroidBridge';

const LEGACY_KEY = 'osmat.remoteSessionGroups.v1';
const LAST_SCOPE_KEY = `${LEGACY_KEY}.scope`;
const COLLAPSED_GROUPS_KEY = 'osmat.collapsedSessionGroups.v1';
const MAX_STORED_ASSIGNMENTS = 4000;

const BUSINESS_NOT_FOUND_RE = /(?:^|_)(?:session|device|runner)_not_found$/i;
const UNSUPPORTED_CODE_RE = /^(?:HTTP_(?:404|405|501)|not_found|route_not_found|method_not_allowed|not_implemented|unsupported|unsupported_endpoint|capability_unsupported)$/i;

export type RemoteGroupAssignments = Readonly<Record<string, string>>;

function readScopedKey(): string {
  const scope = readLocalJson<string>(LAST_SCOPE_KEY, '');
  return scope ? `${LEGACY_KEY}.${scope}` : LEGACY_KEY;
}

function normalizeGatewayOrigin(origin?: string): string {
  return origin?.trim().replace(/\/+$/, '').toLowerCase() ?? '';
}

function deriveScopedSuffix(origin: string, account: string): string {
  return `scope-${computeDeterministicPrefixHash(JSON.stringify([origin, account]))}`;
}

function extractErrorCodes(error: unknown): { status?: number; codes: string[] } {
  if (!error || typeof error !== 'object') return { codes: [] };
  const err = error as { status?: unknown; code?: unknown; message?: unknown; payload?: unknown };
  const status = typeof err.status === 'number' ? err.status : undefined;
  const codes: string[] = [];
  const push = (value: unknown) => {
    if (typeof value === 'string' && value.trim()) codes.push(value.trim());
  };
  push(err.code);
  push(err.message);
  if (err.payload && typeof err.payload === 'object') {
    const payload = err.payload as { code?: unknown; error?: unknown };
    push(payload.code);
    push(payload.error);
  }
  return { status, codes };
}

/**
 * Business 404s (`session_not_found`, `device_not_found`, `runner_not_found`) are
 * resource-level misses and must NEVER be treated as an unsupported gateway endpoint.
 */
export function isUnsupportedGroupGatewayError(error: unknown): boolean {
  const { status, codes } = extractErrorCodes(error);
  if (codes.some((code) => BUSINESS_NOT_FOUND_RE.test(code))) return false;
  if (status === 404 || status === 405 || status === 501) return true;
  return codes.some((code) => UNSUPPORTED_CODE_RE.test(code));
}

let storageKey = readScopedKey();
let activeGatewayOrigin = '';
let activeScopeKey = '';
let memoryAssignments: Record<string, string> | null = null;
const assignmentListeners = new Set<() => void>();

let memoryCollapsed: Set<string> | null = null;
const collapsedListeners = new Set<() => void>();

function notifyAssignments(): void {
  for (const fn of assignmentListeners) {
    try {
      fn();
    } catch {
      /* ignore listener errors */
    }
  }
}

function notifyCollapsed(): void {
  for (const fn of collapsedListeners) {
    try {
      fn();
    } catch {
      /* ignore listener errors */
    }
  }
}

function sanitizeAssignmentsMap(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entries = Object.entries(raw as Record<string, unknown>)
    .filter((entry): entry is [string, string] =>
      typeof entry[0] === 'string' && entry[0].trim().length > 0 &&
      typeof entry[1] === 'string' && entry[1].trim().length > 0,
    )
    .slice(-MAX_STORED_ASSIGNMENTS);
  const out: Record<string, string> = {};
  for (const [k, v] of entries) out[k] = v.trim();
  return out;
}

export function getActiveRemoteGroupScope(): string {
  return storageKey;
}

export function readRemoteSessionGroupAssignments(): Record<string, string> {
  if (memoryAssignments) return { ...memoryAssignments };
  const raw = readLocalJson<Record<string, unknown>>(storageKey, {});
  memoryAssignments = sanitizeAssignmentsMap(raw);
  return { ...memoryAssignments };
}

export function writeRemoteSessionGroupAssignments(next: Readonly<Record<string, string>>): void {
  const clean = sanitizeAssignmentsMap(next);
  memoryAssignments = clean;
  writeLocalJson(storageKey, clean);
  notifyAssignments();
}

export function getRemoteSessionGroupId(
  ref: RemoteArchivableRef,
  assignments: RemoteGroupAssignments,
): string | null {
  const keys = buildRemoteArchiveKeys(ref);
  for (const key of keys) {
    const groupId = assignments[key];
    if (groupId) return groupId;
  }
  return null;
}

export function assignRemoteSessionsToGroup(
  refs: ReadonlyArray<RemoteArchivableRef>,
  groupId: string | null,
): number {
  if (refs.length === 0) return 0;
  const targetGroupId = typeof groupId === 'string' && groupId.trim() ? groupId.trim() : null;
  const next = readRemoteSessionGroupAssignments();
  let changed = 0;
  for (const ref of refs) {
    const keys = buildRemoteArchiveKeys(ref);
    if (keys.length === 0) continue;
    let itemChanged = false;
    for (const key of keys) {
      if (targetGroupId) {
        if (next[key] !== targetGroupId) {
          next[key] = targetGroupId;
          itemChanged = true;
        }
      } else if (key in next) {
        delete next[key];
        itemChanged = true;
      }
    }
    if (itemChanged) changed += 1;
  }
  if (changed > 0) writeRemoteSessionGroupAssignments(next);
  return changed;
}

export function clearRemoteGroupAssignmentsForGroup(groupId: string): number {
  const cleanId = groupId.trim();
  if (!cleanId) return 0;
  const next = readRemoteSessionGroupAssignments();
  let removed = 0;
  for (const [key, value] of Object.entries(next)) {
    if (value === cleanId) {
      delete next[key];
      removed += 1;
    }
  }
  if (removed > 0) writeRemoteSessionGroupAssignments(next);
  return removed;
}

export function syncRemoteGroupScope(
  explicitScope: string | null | undefined,
  gatewayOrigin?: string,
  accountScope?: string,
): void {
  const nextOrigin = normalizeGatewayOrigin(gatewayOrigin);
  const nextAccount = accountScope?.trim() ?? '';
  const trimmedScope = explicitScope?.trim() ?? '';
  const resolvedScope = trimmedScope || (nextOrigin || nextAccount ? deriveScopedSuffix(nextOrigin, nextAccount) : '');
  if (!resolvedScope) {
    disconnectRemoteGroupScope();
    return;
  }
  const nextStorageKey = `${LEGACY_KEY}.${resolvedScope}`;
  const changed = nextStorageKey !== storageKey || nextOrigin !== activeGatewayOrigin || resolvedScope !== activeScopeKey;
  activeGatewayOrigin = nextOrigin;
  activeScopeKey = resolvedScope;
  if (!changed) return;
  writeLocalJson(LAST_SCOPE_KEY, resolvedScope);
  storageKey = nextStorageKey;
  memoryAssignments = null;
  notifyAssignments();
}

export function disconnectRemoteGroupScope(): void {
  activeGatewayOrigin = '';
  activeScopeKey = '';
  if (storageKey === LEGACY_KEY) {
    const hadCache = Boolean(memoryAssignments && Object.keys(memoryAssignments).length > 0);
    memoryAssignments = null;
    if (hadCache) notifyAssignments();
    return;
  }
  writeLocalJson(LAST_SCOPE_KEY, '');
  storageKey = LEGACY_KEY;
  memoryAssignments = null;
  notifyAssignments();
}

export function readCollapsedSessionGroups(): Set<string> {
  if (memoryCollapsed) return new Set(memoryCollapsed);
  const raw = readLocalJson<unknown>(COLLAPSED_GROUPS_KEY, []);
  const ids = Array.isArray(raw) ? raw.filter((id): id is string => typeof id === 'string' && id.trim().length > 0) : [];
  memoryCollapsed = new Set(ids);
  return new Set(memoryCollapsed);
}

export function writeCollapsedSessionGroups(next: ReadonlySet<string>): void {
  const list = Array.from(next).filter((id) => id.trim().length > 0);
  memoryCollapsed = new Set(list);
  writeLocalJson(COLLAPSED_GROUPS_KEY, list);
  notifyCollapsed();
}

export function toggleCollapsedSessionGroup(groupId: string): boolean {
  const cleanId = groupId.trim();
  if (!cleanId) return false;
  const next = readCollapsedSessionGroups();
  const collapsed = !next.has(cleanId);
  if (collapsed) next.add(cleanId);
  else next.delete(cleanId);
  writeCollapsedSessionGroups(next);
  return collapsed;
}

export function removeCollapsedSessionGroup(groupId: string): void {
  const cleanId = groupId.trim();
  if (!cleanId) return;
  const next = readCollapsedSessionGroups();
  if (next.delete(cleanId)) writeCollapsedSessionGroups(next);
}

export function resetSessionGroupsStoreForTests(): void {
  activeGatewayOrigin = '';
  activeScopeKey = '';
  storageKey = readScopedKey();
  memoryAssignments = null;
  memoryCollapsed = null;
}

export function useRemoteSessionGroups() {
  const [assignments, setAssignments] = useState<RemoteGroupAssignments>(() => readRemoteSessionGroupAssignments());

  useEffect(() => {
    const sync = () => setAssignments(readRemoteSessionGroupAssignments());
    assignmentListeners.add(sync);
    const onStorage = (evt: StorageEvent) => {
      if (evt.key === storageKey || evt.key === LAST_SCOPE_KEY) {
        memoryAssignments = null;
        sync();
      }
    };
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('storage', onStorage);
    }
    return () => {
      assignmentListeners.delete(sync);
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('storage', onStorage);
      }
    };
  }, []);

  const getGroupId = useCallback(
    (ref: RemoteArchivableRef) => getRemoteSessionGroupId(ref, assignments),
    [assignments],
  );

  const assignOne = useCallback(
    (ref: RemoteArchivableRef, groupId: string | null) => assignRemoteSessionsToGroup([ref], groupId) > 0,
    [],
  );

  const assignMany = useCallback(
    (refs: ReadonlyArray<RemoteArchivableRef>, groupId: string | null) => assignRemoteSessionsToGroup(refs, groupId),
    [],
  );

  const clearGroup = useCallback(
    (groupId: string) => clearRemoteGroupAssignmentsForGroup(groupId),
    [],
  );

  return {
    assignments,
    scope: storageKey,
    getGroupId,
    assignOne,
    assignMany,
    clearGroup,
  };
}

export function useCollapsedSessionGroups() {
  const [collapsedIds, setCollapsedIds] = useState<ReadonlySet<string>>(() => readCollapsedSessionGroups());

  useEffect(() => {
    const sync = () => setCollapsedIds(readCollapsedSessionGroups());
    collapsedListeners.add(sync);
    const onStorage = (evt: StorageEvent) => {
      if (evt.key === COLLAPSED_GROUPS_KEY) {
        memoryCollapsed = null;
        sync();
      }
    };
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('storage', onStorage);
    }
    return () => {
      collapsedListeners.delete(sync);
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('storage', onStorage);
      }
    };
  }, []);

  const toggleGroup = useCallback((groupId: string) => toggleCollapsedSessionGroup(groupId), []);
  const removeGroup = useCallback((groupId: string) => removeCollapsedSessionGroup(groupId), []);

  return { collapsedIds, toggleGroup, removeGroup };
}

registerPlatformTenantCacheResetHook(() => {
  disconnectRemoteGroupScope();
});
