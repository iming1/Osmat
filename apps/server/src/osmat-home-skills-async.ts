/**
 * Bounded-concurrency async disk skill scanner and loader (`osmat-home-skills-async.ts`).
 * - Scans `<skillsDir>/<name>.md` and `<skillsDir>/<name>/SKILL.md` with bounded concurrency (16).
 * - Preserves deterministic sorted ordering, symlink containment, 256 KiB cap, and duplicate-ID precedence.
 * - Supports passing a pre-scanned snapshot from signature checks into skill loading to avoid redundant FS passes.
 * Author: Tanner
 */
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { SkillDocument } from '@osmat/protocol';
import { parseSkillMarkdownFile } from './osmat-home.js';

const DISK_SKILL_SCAN_CONCURRENCY = 16;
const MAX_SKILL_FILE_BYTES = 256 * 1024;

interface RawDiskSkillCandidate {
  filePath: string;
  fallbackId: string;
  isNested: boolean;
}

export interface DiskSkillScanEntry {
  filePath: string;
  fallbackId: string;
  isNested: boolean;
  size: number;
  mtimeMs: number;
  mtimeIso: string;
}

export interface DiskSkillScanSnapshot {
  skillsDir: string;
  entries: DiskSkillScanEntry[];
}

export interface ComputeDiskSkillsSignatureOptions {
  onSnapshot?: (snapshot: DiskSkillScanSnapshot) => void;
}

export interface LoadDiskSkillsAsyncOptions {
  snapshot?: DiskSkillScanSnapshot | null;
}

export function isRelativeSubpath(skillsRootReal: string, targetReal: string): boolean {
  const rel = relative(skillsRootReal, targetReal);
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel));
}

async function isWithinSkillsRootAsync(skillsRootReal: string, targetPath: string): Promise<boolean> {
  try {
    return isRelativeSubpath(skillsRootReal, await realpath(targetPath));
  } catch {
    return false;
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  let nextIndex = 0;
  const runWorker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const idx = nextIndex;
      nextIndex += 1;
      results[idx] = await worker(items[idx]!, idx);
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

async function scanDiskSkillEntriesAsync(skillsDir: string): Promise<DiskSkillScanEntry[]> {
  if (!skillsDir) return [];
  let rootReal: string;
  try {
    rootReal = await realpath(skillsDir);
  } catch {
    return [];
  }

  let dirEntries;
  try {
    dirEntries = (await readdir(skillsDir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }

  const rawCandidates: RawDiskSkillCandidate[] = [];
  for (const ent of dirEntries) {
    if (ent.name.startsWith('.') || ent.isSymbolicLink()) continue;
    if (ent.isFile() && ent.name.toLowerCase().endsWith('.md') && ent.name.toLowerCase() !== 'readme.md') {
      rawCandidates.push({ filePath: join(skillsDir, ent.name), fallbackId: basename(ent.name, '.md'), isNested: false });
    } else if (ent.isDirectory()) {
      rawCandidates.push({ filePath: join(skillsDir, ent.name, 'SKILL.md'), fallbackId: ent.name, isNested: true });
    }
  }
  if (rawCandidates.length === 0) return [];

  const scanned = await mapWithConcurrency(
    rawCandidates,
    DISK_SKILL_SCAN_CONCURRENCY,
    async (cand): Promise<DiskSkillScanEntry | null> => {
      if (!(await isWithinSkillsRootAsync(rootReal, cand.filePath))) return null;
      try {
        const st = await stat(cand.filePath);
        if (!st.isFile() || st.size === 0 || st.size > MAX_SKILL_FILE_BYTES) return null;
        return {
          filePath: cand.filePath,
          fallbackId: cand.fallbackId,
          isNested: cand.isNested,
          size: st.size,
          mtimeMs: st.mtimeMs,
          mtimeIso: st.mtime.toISOString(),
        };
      } catch {
        return null;
      }
    },
  );

  const verified: DiskSkillScanEntry[] = [];
  for (const entry of scanned) {
    if (entry) verified.push(entry);
  }
  return verified;
}

/** Async stat-only signature for detecting disk skill additions, edits, and deletions without blocking the event loop. */
export async function computeDiskSkillsSignatureAsync(
  skillsDir: string,
  options?: ComputeDiskSkillsSignatureOptions,
): Promise<string> {
  const entries = await scanDiskSkillEntriesAsync(skillsDir);
  options?.onSnapshot?.({ skillsDir, entries });
  if (entries.length === 0) return 'empty';
  return entries.map((entry) => `${entry.filePath}|${entry.size}|${entry.mtimeMs}`).join('\n');
}

/** Async loader for custom Markdown playbooks from `<skillsDir>/<name>.md` and `<skillsDir>/<name>/SKILL.md`. */
export async function loadDiskSkillsFromOsmatHomeAsync(
  skillsDir: string,
  source: 'global' | 'project' = 'global',
  options?: LoadDiskSkillsAsyncOptions,
): Promise<SkillDocument[]> {
  const entries = options?.snapshot && options.snapshot.skillsDir === skillsDir
    ? options.snapshot.entries
    : await scanDiskSkillEntriesAsync(skillsDir);
  if (entries.length === 0) return [];

  const loaded = await mapWithConcurrency(
    entries,
    DISK_SKILL_SCAN_CONCURRENCY,
    async (entry) => {
      try {
        const raw = await readFile(entry.filePath, 'utf8');
        return { entry, parsed: parseSkillMarkdownFile(raw, entry.fallbackId, entry.mtimeIso, source) };
      } catch {
        return null;
      }
    },
  );

  const out: SkillDocument[] = [];
  const seen = new Set<string>();
  for (const item of loaded) {
    if (!item?.parsed || seen.has(item.parsed.id)) continue;
    seen.add(item.parsed.id);
    out.push(item.entry.isNested ? { ...item.parsed, directory: resolve(dirname(item.entry.filePath)) } : item.parsed);
  }
  return out;
}
