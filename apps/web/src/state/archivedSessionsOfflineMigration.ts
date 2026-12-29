/**
 * Idempotent offline pending & legacy archive key migration helpers for `archivedSessionsStore`.
 * Records per-scope imported offline entry tokens when `OFFLINE_PENDING_KEY` cleanup fails so
 * repeated reconnect migrations cannot replay a stale offline delta over newer user actions.
 * Author: Tanner
 */
import { readLocalJson, writeLocalJson } from './productAndroidBridge';

export const ARCHIVE_LEGACY_KEY = 'osmat.archivedRemoteSessions.v1';
export const ARCHIVE_OFFLINE_PENDING_KEY = ARCHIVE_LEGACY_KEY + '.offlinePending';
export const ARCHIVE_MAX_STORED_KEYS = 4000;

export interface ArchivePendingEntry {
  archived: boolean;
  seq: number;
}

export type ArchivePendingMap = Record<string, ArchivePendingEntry>;

const importedOfflineByScope = new Map<string, Record<string, string>>();

function importedOfflineKey(storageKey: string): string {
  return storageKey + '.offlineImported';
}

function offlineEntryToken(entry: ArchivePendingEntry): string {
  return `${entry.archived ? 1 : 0}:${entry.seq}`;
}

export function resetImportedOfflineCache(): void {
  importedOfflineByScope.clear();
}

export function matchesRunnerKey(key: string, runners: readonly { id: string }[]): boolean {
  return runners.some((r) => key.startsWith('h:' + r.id + ':') || key.startsWith('p:' + r.id + ':'));
}

function readImportedOffline(storageKey: string): Record<string, string> {
  const cached = importedOfflineByScope.get(storageKey);
  if (cached) return { ...cached };
  const raw = readLocalJson<Record<string, unknown>>(importedOfflineKey(storageKey), {});
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string') result[k] = v;
  }
  if (Object.keys(result).length) importedOfflineByScope.set(storageKey, result);
  return { ...result };
}

function saveImportedOffline(storageKey: string, next: Record<string, string>): void {
  if (Object.keys(next).length) {
    importedOfflineByScope.set(storageKey, next);
    writeLocalJson(importedOfflineKey(storageKey), next);
    return;
  }
  importedOfflineByScope.delete(storageKey);
  try {
    if (typeof window !== 'undefined') window.localStorage.removeItem(importedOfflineKey(storageKey));
  } catch {
    /* ignore storage restrictions */
  }
}

function finalizeOfflineCleanup(
  storageKey: string,
  offline: ArchivePendingMap,
  matched: ReadonlyArray<[string, ArchivePendingEntry]>,
  imported: Record<string, string>,
  newlyApplied: ReadonlyArray<[string, string]>,
): void {
  if (writeLocalJson(ARCHIVE_OFFLINE_PENDING_KEY, offline).ok) {
    let pruned = false;
    for (const [key] of matched) {
      if (key in imported) {
        delete imported[key];
        pruned = true;
      }
    }
    if (pruned) saveImportedOffline(storageKey, imported);
    return;
  }
  if (!newlyApplied.length) return;
  for (const [key, token] of newlyApplied) imported[key] = token;
  saveImportedOffline(storageKey, imported);
}

export function mergeOfflinePendingIntoScope(params: {
  storageKey: string;
  pendingKey: string;
  runners: readonly { id: string }[];
  readPendingMap: (key?: string) => ArchivePendingMap;
  allocateSeq: (existing?: ArchivePendingMap) => number;
}): void {
  const { storageKey, pendingKey, runners, readPendingMap, allocateSeq } = params;
  const offline = readPendingMap(ARCHIVE_OFFLINE_PENDING_KEY);
  const matched = Object.entries(offline).filter(([key]) => matchesRunnerKey(key, runners));
  if (!matched.length) return;
  const imported = readImportedOffline(storageKey);
  const scoped = readPendingMap();
  const newlyApplied: Array<[string, string]> = [];
  for (const [key, entry] of matched) {
    const token = offlineEntryToken(entry);
    if (imported[key] !== token) {
      scoped[key] = { archived: entry.archived, seq: allocateSeq(scoped) };
      newlyApplied.push([key, token]);
    }
    delete offline[key];
  }
  if (newlyApplied.length && !writeLocalJson(pendingKey, scoped).ok) return;
  finalizeOfflineCleanup(storageKey, offline, matched, imported, newlyApplied);
}

export function migrateOfflinePendingToLegacyScope(params: {
  storageKey: string;
  runners: readonly { id: string }[];
  readPendingMap: (key?: string) => ArchivePendingMap;
  readArchivedKeys: () => Set<string>;
  onUpdatedCache: (trimmed: string[]) => void;
}): boolean {
  const { storageKey, runners, readPendingMap, readArchivedKeys, onUpdatedCache } = params;
  const offline = readPendingMap(ARCHIVE_OFFLINE_PENDING_KEY);
  const matched = Object.entries(offline).filter(([key]) => matchesRunnerKey(key, runners));
  if (!matched.length) return false;
  const imported = readImportedOffline(storageKey);
  const keys = readArchivedKeys();
  const newlyApplied: Array<[string, string]> = [];
  for (const [key, entry] of matched) {
    const token = offlineEntryToken(entry);
    if (imported[key] !== token) {
      if (entry.archived) keys.add(key);
      else keys.delete(key);
      newlyApplied.push([key, token]);
    }
    delete offline[key];
  }
  if (newlyApplied.length) {
    const trimmed = Array.from(keys).slice(-ARCHIVE_MAX_STORED_KEYS);
    if (!writeLocalJson(storageKey, trimmed).ok) return false;
    onUpdatedCache(trimmed);
  }
  const legacy = readLocalJson<string[]>(ARCHIVE_LEGACY_KEY, []);
  if (Array.isArray(legacy) && legacy.length) {
    const matchedKeys = new Set(matched.map(([key]) => key));
    const remaining = legacy.filter((key) => !matchedKeys.has(key));
    if (remaining.length !== legacy.length) writeLocalJson(ARCHIVE_LEGACY_KEY, remaining);
  }
  finalizeOfflineCleanup(storageKey, offline, matched, imported, newlyApplied);
  return newlyApplied.length > 0;
}

export function importLegacyKeysFrom(params: {
  sourceKey: string;
  storageKey: string;
  pendingKey: string;
  runners: readonly { id: string }[];
  enqueue: boolean;
  readPendingMap: (key?: string) => ArchivePendingMap;
  allocateSeq: (existing?: ArchivePendingMap) => number;
}): void {
  const { sourceKey, storageKey, pendingKey, runners, enqueue, readPendingMap, allocateSeq } = params;
  if (!sourceKey || sourceKey === storageKey) return;
  const legacy = readLocalJson<string[]>(sourceKey, []);
  if (!Array.isArray(legacy) || !legacy.length) return;
  const matched = legacy.filter((key) => typeof key === 'string' && matchesRunnerKey(key, runners));
  if (!matched.length) return;
  const matchedSet = new Set(matched);
  if (enqueue) {
    const changes = readPendingMap();
    for (const key of matched) {
      if (!changes[key]) changes[key] = { archived: true, seq: allocateSeq(changes) };
    }
    writeLocalJson(pendingKey, changes);
  }
  writeLocalJson(sourceKey, legacy.filter((key) => !matchedSet.has(key)));
}
