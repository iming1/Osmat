/**
 * Bounded Directory Expansion & Deadlock-Free Multi-Path Locking Helpers for `ArbiterWorkspaceOps.execShell`
 * (`arbiter-shell-helpers.ts`).
 * - Expands existing directory targets up to `MAX_SHELL_DIR_EXPANSION_FILES` (fail closed above cap or on escape)
 * - Skips `.git`, `node_modules`, forbidden path segments, and Osmat `dataDir`
 * - Acquires nested `RepoArbiter.withRepoPathLock` locks in deduplicated lexicographical order
 * Author: Tanner
 */
import { realpathSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { normalizeCollabRelPath } from '@osmat/harness';
import type { RepoArbiter } from './repo-arbiter.js';
import {
  isProtectedDataPath,
  resolveJailedWorkspacePath,
  type ProtectedDataDirContext,
} from './workspace-jail.js';
import { canonicalizeSegment, FORBIDDEN_PATH_SEGMENTS } from './workspace-path-guard.js';

export const MAX_SHELL_DIR_EXPANSION_FILES = 256;

type FailResult = { ok: false; code: string; reason: string };
type ShellDirExpansionResult =
  | { ok: true; files: string[] }
  | FailResult;
type ShellLockPathsResult =
  | { ok: true; lockPaths: string[] }
  | FailResult;

function fail(code: string, detail: string): FailResult {
  return { ok: false, code, reason: `BLOCKED (${code}): ${detail}` };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function getFsErrorCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}

function isSkippedDirEntry(name: string): boolean {
  const seg = canonicalizeSegment(name);
  return seg === 'node_modules' || FORBIDDEN_PATH_SEGMENTS.has(seg);
}

export async function expandShellDirectoryTarget(params: {
  rootDir: string;
  rawTarget: string;
  dataDirCtx: ProtectedDataDirContext;
  maxFiles?: number;
}): Promise<ShellDirExpansionResult> {
  const maxFiles = params.maxFiles ?? MAX_SHELL_DIR_EXPANSION_FILES;
  let realRoot: string;
  let absPath: string;
  let relPath: string;
  try {
    realRoot = realpathSync.native(params.rootDir);
    ({ absPath, relPath } = resolveJailedWorkspacePath(realRoot, params.rawTarget, params.dataDirCtx));
  } catch (err) {
    return fail('WORKSPACE_BOUNDARY_VIOLATION', errorMessage(err));
  }

  let targetStat;
  try {
    targetStat = await stat(absPath);
  } catch (err) {
    if (getFsErrorCode(err) === 'ENOENT') return { ok: true, files: [] };
    return fail('SHELL_DIR_INSPECTION_FAILED', `Cannot inspect shell target "${relPath}": ${errorMessage(err)}`);
  }

  if (targetStat.isFile()) return { ok: true, files: [relPath] };
  if (!targetStat.isDirectory()) {
    return fail('SHELL_TARGET_UNSUPPORTED', `Target "${relPath}" is neither a regular file nor a directory.`);
  }

  const visitedRealDirs = new Set<string>();
  const queue: Array<{ abs: string; rel: string }> = [];
  const enqueueDir = (abs: string, rel: string): FailResult | null => {
    try {
      const real = realpathSync.native(abs);
      if (!visitedRealDirs.has(real)) {
        visitedRealDirs.add(real);
        queue.push({ abs, rel });
      }
      return null;
    } catch (err) {
      return fail('SHELL_DIR_INSPECTION_FAILED', `Cannot resolve directory "${rel}": ${errorMessage(err)}`);
    }
  };

  const rootErr = enqueueDir(absPath, relPath);
  if (rootErr) return rootErr;

  const files: string[] = [];
  const pushFile = (fileRel: string): FailResult | null => {
    files.push(fileRel);
    if (files.length > maxFiles) {
      return fail(
        'SHELL_DIR_TARGET_TOO_LARGE',
        `Directory target "${relPath}" exceeds the ${maxFiles}-file safety cap for shell mutation checks.`,
      );
    }
    return null;
  };

  while (queue.length > 0) {
    const current = queue.shift()!;
    let entries;
    try {
      entries = await readdir(current.abs, { withFileTypes: true });
    } catch (err) {
      return fail('SHELL_DIR_INSPECTION_FAILED', `Failed to read directory "${current.rel}": ${errorMessage(err)}`);
    }

    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      if (isSkippedDirEntry(entry.name)) continue;
      const entryAbs = join(current.abs, entry.name);
      if (isProtectedDataPath(params.dataDirCtx, entryAbs)) continue;
      const entryRel = current.rel ? `${current.rel}/${entry.name}` : entry.name;

      if (entry.isSymbolicLink()) {
        let jailed;
        try {
          jailed = resolveJailedWorkspacePath(realRoot, entryRel, params.dataDirCtx);
        } catch (err) {
          return fail(
            'WORKSPACE_BOUNDARY_VIOLATION',
            `Symlink "${entryRel}" inside "${relPath}" failed boundary check: ${errorMessage(err)}`,
          );
        }
        let linkStat;
        try {
          linkStat = await stat(jailed.absPath);
        } catch (err) {
          return fail('SHELL_DIR_INSPECTION_FAILED', `Cannot inspect symlink "${entryRel}": ${errorMessage(err)}`);
        }
        if (linkStat.isFile()) {
          const capErr = pushFile(jailed.relPath);
          if (capErr) return capErr;
        } else if (linkStat.isDirectory()) {
          const dirErr = enqueueDir(jailed.absPath, jailed.relPath);
          if (dirErr) return dirErr;
        } else {
          return fail('SHELL_TARGET_UNSUPPORTED', `Entry "${entryRel}" inside "${relPath}" is not a regular file or directory.`);
        }
        continue;
      }

      if (entry.isDirectory()) {
        const dirErr = enqueueDir(entryAbs, entryRel);
        if (dirErr) return dirErr;
        continue;
      }

      if (entry.isFile()) {
        const capErr = pushFile(entryRel);
        if (capErr) return capErr;
        continue;
      }

      return fail('SHELL_TARGET_UNSUPPORTED', `Entry "${entryRel}" inside "${relPath}" is not a regular file or directory.`);
    }
  }

  return { ok: true, files };
}

function normalizeAndSortLockPaths(paths: readonly string[]): string[] {
  const byKey = new Map<string, string>();
  for (const raw of paths) {
    const norm = normalizeCollabRelPath(raw);
    if (!norm) continue;
    const key = process.platform === 'win32' ? norm.toLowerCase() : norm;
    if (!byKey.has(key)) byKey.set(key, norm);
  }
  return [...byKey.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, norm]) => norm);
}

export async function collectShellLockPaths(params: {
  rootDir: string;
  staticTargets: readonly string[];
  dataDirCtx: ProtectedDataDirContext;
  maxFiles?: number;
}): Promise<ShellLockPathsResult> {
  const lockPaths: string[] = [];
  let realRoot: string;
  try {
    realRoot = realpathSync.native(params.rootDir);
  } catch {
    realRoot = params.rootDir;
  }

  for (const rawTarget of params.staticTargets) {
    let jailed;
    try {
      jailed = resolveJailedWorkspacePath(realRoot, rawTarget, params.dataDirCtx);
    } catch {
      lockPaths.push(rawTarget);
      continue;
    }

    let info = null;
    try {
      info = await stat(jailed.absPath);
    } catch (err) {
      if (getFsErrorCode(err) !== 'ENOENT') {
        lockPaths.push(jailed.relPath);
        continue;
      }
    }

    if (info?.isDirectory()) {
      const expanded = await expandShellDirectoryTarget({
        rootDir: params.rootDir,
        rawTarget: jailed.relPath,
        dataDirCtx: params.dataDirCtx,
        maxFiles: params.maxFiles,
      });
      if (!expanded.ok) return expanded;
      lockPaths.push(jailed.relPath, ...expanded.files);
    } else {
      lockPaths.push(jailed.relPath);
    }
  }

  return { ok: true, lockPaths: normalizeAndSortLockPaths(lockPaths) };
}

export async function withSortedRepoPathLocks<T>(
  arbiter: RepoArbiter,
  repoKey: string,
  workspacePath: string,
  paths: readonly string[],
  fn: () => Promise<T>,
): Promise<T> {
  const sorted = normalizeAndSortLockPaths(paths);
  const acquire = (idx: number): Promise<T> => {
    if (idx >= sorted.length) return fn();
    return arbiter.withRepoPathLock(repoKey, sorted[idx]!, () => acquire(idx + 1), workspacePath);
  };
  return acquire(0);
}
