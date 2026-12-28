/**
 * Clean-shutdown gating for SQLite startup `PRAGMA quick_check(1)` (`sqlite-quick-check.ts`).
 * Skips the synchronous full-database scan only when a large (> 2 MiB) database was cleanly
 * WAL-truncated and closed, has no pending WAL bytes, and still matches its post-close stat.
 * Author: Tanner
 */
import { lstatSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import type { SqliteDatabaseLike } from './product-sqlite-schema.js';

export const QUICK_CHECK_SKIP_MIN_BYTES = 2 * 1024 * 1024;

function getCleanMarkerPath(dbPath: string): string {
  return `${dbPath}.clean`;
}

function hasNonEmptyWal(dbPath: string): boolean {
  try {
    return statSync(`${dbPath}-wal`).size > 0;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== 'ENOENT';
  }
}

export function clearCleanSqliteClose(dbPath: string): boolean {
  if (!dbPath || dbPath === ':memory:') return false;
  try {
    unlinkSync(getCleanMarkerPath(dbPath));
    return true;
  } catch {
    return false;
  }
}

export function markCleanSqliteClose(dbPath: string): void {
  if (!dbPath || dbPath === ':memory:') return;
  if (hasNonEmptyWal(dbPath)) {
    clearCleanSqliteClose(dbPath);
    return;
  }
  try {
    const st = statSync(dbPath);
    if (!st.isFile()) {
      clearCleanSqliteClose(dbPath);
      return;
    }
    writeFileSync(
      getCleanMarkerPath(dbPath),
      JSON.stringify({ size: st.size, mtimeMs: st.mtimeMs }),
      { encoding: 'utf8', mode: 0o600, flag: 'wx' },
    );
  } catch {
    clearCleanSqliteClose(dbPath);
  }
}

function hasMatchingCleanMarker(dbPath: string): boolean {
  if (hasNonEmptyWal(dbPath)) return false;
  try {
    const st = statSync(dbPath);
    if (!st.isFile() || st.size <= QUICK_CHECK_SKIP_MIN_BYTES) return false;
    const marker = getCleanMarkerPath(dbPath);
    const info = lstatSync(marker);
    if (!info.isFile() || info.size > 256) return false;
    const raw = readFileSync(marker, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const { size, mtimeMs } = parsed as { size?: unknown; mtimeMs?: unknown };
    return (
      typeof size === 'number' &&
      Number.isFinite(size) &&
      typeof mtimeMs === 'number' &&
      Number.isFinite(mtimeMs) &&
      size === st.size &&
      mtimeMs === st.mtimeMs
    );
  } catch {
    return false;
  }
}

export function runStartupQuickCheckIfNeeded(
  db: SqliteDatabaseLike,
  dbPath: string,
  options?: { recoveryPending?: boolean },
): boolean {
  if (!dbPath || dbPath === ':memory:') return false;
  const canSkip = !options?.recoveryPending && hasMatchingCleanMarker(dbPath);
  if (clearCleanSqliteClose(dbPath) && canSkip) return false;
  const checkRow = db.prepare('PRAGMA quick_check(1)').get();
  if (checkRow && typeof checkRow === 'object') {
    const result = Object.values(checkRow)[0];
    if (result !== 'ok') {
      throw Object.assign(
        new Error(`SQLITE_CORRUPT: PRAGMA quick_check(1) returned ${String(result)}`),
        { errcode: 11 },
      );
    }
  }
  return true;
}

export function closeSqliteWithWalTruncate(db: SqliteDatabaseLike, dbPath?: string): void {
  let clean = true;
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } catch {
    clean = false;
  }
  try {
    db.close();
  } catch {
    clean = false;
  }
  if (!dbPath || dbPath === ':memory:') return;
  if (clean) {
    markCleanSqliteClose(dbPath);
  } else {
    clearCleanSqliteClose(dbPath);
  }
}
