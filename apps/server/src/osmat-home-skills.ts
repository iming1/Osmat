/**
 * Osmat disk skill parsing, enumeration, confinement, and sync helpers (`osmat-home-skills.ts`).
 * Re-exported from `osmat-home.ts` to keep each module focused and well within the 800-line ceiling.
 * Author: Tanner
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { SkillCategory, SkillDocument } from '@osmat/protocol';
import { scanSkillContent } from '@osmat/harness';
import { writeAtomicUtf8Sync } from './product-store-io.js';
import { isPathInsideRoot } from './workspace-path-guard.js';

/** Written into the folder of a skill installed from a Git repository. */
export const SKILL_ORIGIN_FILE = '.osmat-origin.json';

const VALID_SKILL_CATS = new Set<SkillCategory>(['mobile', 'code', 'desktop', 'devops', 'custom']);
const FRONTMATTER_DELIMITER_RE = /^---[ \t]*$/;

export function sanitizeSkillSlug(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'custom-skill';
}

/** Lines with the indentation of the first one removed; what is still indented belongs to the key above it. */
function frontmatterLines(lines: string[]): string[] {
  const indent = /^[ \t]*/.exec(lines[0] ?? '')![0];
  return lines.map((line) => (line.startsWith(indent) ? line.slice(indent.length) : line));
}

function parseSkillFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const lf = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const meta: Record<string, string> = {};
  const allLines = lf.split('\n');
  if (allLines.length >= 2 && FRONTMATTER_DELIMITER_RE.test(allLines[0]!)) {
    const closeIdx = allLines.findIndex((line, i) => i > 0 && FRONTMATTER_DELIMITER_RE.test(line));
    if (closeIdx !== -1) {
      const fmLines = allLines.slice(1, closeIdx);
      const body = allLines.slice(closeIdx + 1).join('\n').trim();
      const lines = fmLines.length > 0 ? frontmatterLines(fmLines) : [];
      for (const [index, line] of lines.entries()) {
        if (/^\s/.test(line)) continue;
        const colon = line.indexOf(':');
        if (colon <= 0) continue;
        const k = line.slice(0, colon).trim().toLowerCase();
        let v = line.slice(colon + 1).trim().replace(/^["']|["']$/g, '');
        if (/^[>|][-+]?$/.test(v)) {
          const rest = lines.slice(index + 1);
          const end = rest.findIndex((next) => /^\S/.test(next));
          v = rest.slice(0, end === -1 ? undefined : end).map((next) => next.trim()).filter(Boolean).join(' ');
        }
        if (k && v) meta[k] = v;
      }
      return { meta, body };
    }
  }
  return { meta, body: lf.trim() };
}

export function extractFrontmatterSkillId(raw: string, fallbackId: string): string {
  const { meta } = parseSkillFrontmatter(raw);
  return sanitizeSkillSlug(meta.id || fallbackId);
}

export function parseSkillMarkdownFile(
  raw: string,
  fallbackId: string,
  updatedAt: string,
  source: 'global' | 'project' = 'global',
): SkillDocument | null {
  const { meta, body } = parseSkillFrontmatter(raw);
  if (!body) return null;
  const headingMatch = /^#\s+(.+)$/m.exec(body);
  const id = sanitizeSkillSlug(meta.id || fallbackId);
  const name = meta.name || headingMatch?.[1]?.trim() || id;
  const summary = meta.summary || meta.description || body.replace(/^#.*$/gm, '').replace(/\s+/g, ' ').trim().slice(0, 140) || name;
  const catRaw = (meta.category || 'custom').toLowerCase() as SkillCategory;
  const category: SkillCategory = VALID_SKILL_CATS.has(catRaw) ? catRaw : 'custom';
  const autoLoad = meta.autoload === 'true' || meta.autoload === '1';
  const enabled = meta.enabled !== 'false' && meta.enabled !== '0';
  const requiresTools = meta.requirestools ? meta.requirestools.split(',').map((s) => s.trim()).filter(Boolean) : [];
  const scan = scanSkillContent(`${name}\n${summary}\n${body}`);
  return {
    id, name, category, summary, enabled: scan.status === 'blocked' ? false : enabled,
    autoLoad, builtin: false, source, requiresTools, content: body,
    scanStatus: scan.status, scanFindings: scan.findings, updatedAt,
  };
}

function resolveWithinSkillsRoot(skillsRootReal: string, targetPath: string, rejectSymlink = false): string | null {
  try {
    if (rejectSymlink) {
      const st = lstatSync(targetPath, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink() || !st.isFile()) return null;
    }
    const targetReal = realpathSync.native(targetPath);
    return isPathInsideRoot(skillsRootReal, targetReal) ? targetReal : null;
  } catch {
    return null;
  }
}

async function resolveWithinSkillsRootAsync(skillsRootReal: string, targetPath: string, rejectSymlink = false): Promise<string | null> {
  try {
    if (rejectSymlink) {
      const st = await lstat(targetPath);
      if (st.isSymbolicLink() || !st.isFile()) return null;
    }
    const targetReal = await realpath(targetPath);
    return isPathInsideRoot(skillsRootReal, targetReal) ? targetReal : null;
  } catch {
    return null;
  }
}

interface DiskSkillCandidate {
  filePath: string;
  fallbackId: string;
  isNested: boolean;
}

function collectDiskSkillCandidates(skillsDir: string, source: 'global' | 'project' = 'global'): { rootReal: string; candidates: DiskSkillCandidate[] } | null {
  if (!skillsDir || !existsSync(skillsDir)) return null;
  let rootReal: string;
  try {
    rootReal = realpathSync.native(skillsDir);
  } catch {
    return null;
  }
  const strictProject = source === 'project';
  const candidates: DiskSkillCandidate[] = [];
  try {
    const entries = readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.name.startsWith('.') || ent.isSymbolicLink()) continue;
      if (ent.isFile() && ent.name.toLowerCase().endsWith('.md') && ent.name.toLowerCase() !== 'readme.md') {
        const filePath = join(skillsDir, ent.name);
        if (resolveWithinSkillsRoot(rootReal, filePath, strictProject)) {
          candidates.push({ filePath, fallbackId: ent.name.replace(/\.md$/i, ''), isNested: false });
        }
      } else if (ent.isDirectory()) {
        const nested = join(skillsDir, ent.name, 'SKILL.md');
        if (existsSync(nested) && resolveWithinSkillsRoot(rootReal, nested, strictProject)) {
          candidates.push({ filePath: nested, fallbackId: ent.name, isNested: true });
        }
      }
    }
  } catch { /* ignore */ }
  return { rootReal, candidates };
}

/** Fast stat-only signature for detecting disk skill additions, edits, and deletions without reading file bodies. */
export function computeDiskSkillsSignature(skillsDir: string, source: 'global' | 'project' = 'global'): string {
  const collected = collectDiskSkillCandidates(skillsDir, source);
  if (!collected || collected.candidates.length === 0) return 'empty';
  const strictProject = source === 'project';
  const parts: string[] = [];
  for (const cand of collected.candidates) {
    try {
      const safePath = resolveWithinSkillsRoot(collected.rootReal, cand.filePath, strictProject);
      if (!safePath) continue;
      const st = statSync(safePath);
      if (!st.isFile() || st.size === 0 || st.size > 256 * 1024) continue;
      parts.push(`${cand.filePath}|${st.size}|${st.mtimeMs}`);
    } catch { /* ignore */ }
  }
  return parts.length > 0 ? parts.join('\n') : 'empty';
}

async function collectDiskSkillCandidatesAsync(
  skillsDir: string,
  source: 'global' | 'project' = 'global',
): Promise<{ rootReal: string; candidates: DiskSkillCandidate[] } | null> {
  if (!skillsDir) return null;
  let rootReal: string;
  try {
    rootReal = await realpath(skillsDir);
  } catch {
    return null;
  }
  const strictProject = source === 'project';
  const candidates: DiskSkillCandidate[] = [];
  try {
    const entries = (await readdir(skillsDir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.name.startsWith('.') || ent.isSymbolicLink()) continue;
      if (ent.isFile() && ent.name.toLowerCase().endsWith('.md') && ent.name.toLowerCase() !== 'readme.md') {
        const filePath = join(skillsDir, ent.name);
        if (await resolveWithinSkillsRootAsync(rootReal, filePath, strictProject)) {
          candidates.push({ filePath, fallbackId: ent.name.replace(/\.md$/i, ''), isNested: false });
        }
      } else if (ent.isDirectory()) {
        const nested = join(skillsDir, ent.name, 'SKILL.md');
        if (await resolveWithinSkillsRootAsync(rootReal, nested, strictProject)) {
          candidates.push({ filePath: nested, fallbackId: ent.name, isNested: true });
        }
      }
    }
  } catch { /* ignore */ }
  return { rootReal, candidates };
}

/** Async stat-only signature for detecting disk skill additions, edits, and deletions without blocking the event loop. */
export async function computeDiskSkillsSignatureAsync(skillsDir: string, source: 'global' | 'project' = 'global'): Promise<string> {
  const collected = await collectDiskSkillCandidatesAsync(skillsDir, source);
  if (!collected || collected.candidates.length === 0) return 'empty';
  const strictProject = source === 'project';
  const parts: string[] = [];
  for (const cand of collected.candidates) {
    try {
      const safePath = await resolveWithinSkillsRootAsync(collected.rootReal, cand.filePath, strictProject);
      if (!safePath) continue;
      const st = await stat(safePath);
      if (!st.isFile() || st.size === 0 || st.size > 256 * 1024) continue;
      parts.push(`${cand.filePath}|${st.size}|${st.mtimeMs}`);
    } catch { /* ignore */ }
  }
  return parts.length > 0 ? parts.join('\n') : 'empty';
}

function matchesSkillFileId(filePath: string, fallbackId: string, slug: string): boolean {
  try {
    return extractFrontmatterSkillId(readFileSync(filePath, 'utf8'), fallbackId) === slug;
  } catch {
    return false;
  }
}

function allocateSkillFilePath(skillsDir: string, slug: string): string {
  const directFlat = join(skillsDir, `${slug}.md`);
  if (!existsSync(directFlat)) return directFlat;
  for (let i = 2; i < 10_000; i += 1) {
    const candidate = join(skillsDir, `${slug}-${i}.md`);
    if (!existsSync(candidate)) return candidate;
  }
  return join(skillsDir, `${slug}-${Date.now()}.md`);
}

function resolveExistingSkillFilePath(skillsDir: string, skillId: string): string | null {
  if (!skillsDir || !existsSync(skillsDir)) return null;
  let rootReal: string;
  try {
    rootReal = realpathSync(skillsDir);
  } catch {
    return null;
  }
  const slug = sanitizeSkillSlug(skillId);
  const directNested = join(skillsDir, slug, 'SKILL.md');
  if (existsSync(directNested) && resolveWithinSkillsRoot(rootReal, directNested) && matchesSkillFileId(directNested, slug, slug)) {
    return directNested;
  }
  const directFlat = join(skillsDir, `${slug}.md`);
  if (existsSync(directFlat) && resolveWithinSkillsRoot(rootReal, directFlat) && matchesSkillFileId(directFlat, slug, slug)) {
    return directFlat;
  }

  const collected = collectDiskSkillCandidates(skillsDir);
  if (!collected) return null;
  let flatFallback: string | null = null;
  for (const cand of collected.candidates) {
    if (!matchesSkillFileId(cand.filePath, cand.fallbackId, slug)) continue;
    if (cand.isNested) return cand.filePath;
    if (!flatFallback) flatFallback = cand.filePath;
  }
  return flatFallback;
}

/** Loads custom Markdown playbooks from `<skillsDir>/<name>.md` (excluding README.md) and `<skillsDir>/<name>/SKILL.md`. */
export function loadDiskSkillsFromOsmatHome(
  skillsDir: string,
  source: 'global' | 'project' = 'global',
): SkillDocument[] {
  const collected = collectDiskSkillCandidates(skillsDir, source);
  if (!collected) return [];
  const strictProject = source === 'project';
  const out: SkillDocument[] = [];
  const seen = new Set<string>();
  for (const cand of collected.candidates) {
    try {
      const safePath = resolveWithinSkillsRoot(collected.rootReal, cand.filePath, strictProject);
      if (!safePath) continue;
      const st = statSync(safePath);
      if (!st.isFile() || st.size === 0 || st.size > 256 * 1024) continue;
      const parsed = parseSkillMarkdownFile(readFileSync(safePath, 'utf8'), cand.fallbackId, st.mtime.toISOString(), source);
      if (parsed && !seen.has(parsed.id)) {
        seen.add(parsed.id);
        out.push(cand.isNested ? { ...parsed, directory: resolve(dirname(safePath)) } : parsed);
      }
    } catch { /* ignore unreadable skill file */ }
  }
  return out;
}

/** Async loader for custom Markdown playbooks from `<skillsDir>/<name>.md` and `<skillsDir>/<name>/SKILL.md`. */
export async function loadDiskSkillsFromOsmatHomeAsync(
  skillsDir: string,
  source: 'global' | 'project' = 'global',
): Promise<SkillDocument[]> {
  const collected = await collectDiskSkillCandidatesAsync(skillsDir, source);
  if (!collected) return [];
  const strictProject = source === 'project';
  const out: SkillDocument[] = [];
  const seen = new Set<string>();
  for (const cand of collected.candidates) {
    try {
      const safePath = await resolveWithinSkillsRootAsync(collected.rootReal, cand.filePath, strictProject);
      if (!safePath) continue;
      const st = await stat(safePath);
      if (!st.isFile() || st.size === 0 || st.size > 256 * 1024) continue;
      const raw = await readFile(safePath, 'utf8');
      const parsed = parseSkillMarkdownFile(raw, cand.fallbackId, st.mtime.toISOString(), source);
      if (parsed && !seen.has(parsed.id)) {
        seen.add(parsed.id);
        out.push(cand.isNested ? { ...parsed, directory: resolve(dirname(safePath)) } : parsed);
      }
    } catch { /* ignore unreadable skill file */ }
  }
  return out;
}

export function formatSkillMarkdown(skill: SkillDocument): string {
  const slug = sanitizeSkillSlug(skill.id);
  return [
    '---',
    `id: ${slug}`,
    `name: ${skill.name.replace(/\r?\n/g, ' ')}`,
    `category: ${skill.category}`,
    `summary: ${skill.summary.replace(/\r?\n/g, ' ')}`,
    `autoLoad: ${skill.autoLoad ? 'true' : 'false'}`,
    `enabled: ${skill.enabled ? 'true' : 'false'}`,
    ...(skill.requiresTools.length > 0 ? [`requiresTools: ${skill.requiresTools.join(',')}`] : []),
    '---',
    '',
    skill.content.replace(/\r\n/g, '\n').trimEnd(),
    '',
  ].join('\n');
}

export function writeCustomSkillToOsmatHome(skillsDir: string, skill: SkillDocument): void {
  if (!skillsDir || skill.builtin || skill.source === 'project') return;
  try {
    mkdirSync(skillsDir, { recursive: true });
    const slug = sanitizeSkillSlug(skill.id);
    const existingTarget = resolveExistingSkillFilePath(skillsDir, skill.id);
    writeAtomicUtf8Sync(existingTarget ?? allocateSkillFilePath(skillsDir, slug), formatSkillMarkdown(skill), false);
  } catch { /* non-fatal disk mirror */ }
}

export function removeCustomSkillFromOsmatHome(skillsDir: string, skillId: string): void {
  const collected = collectDiskSkillCandidates(skillsDir);
  if (!collected) return;
  const slug = sanitizeSkillSlug(skillId);
  const bundledDir = join(skillsDir, slug);
  const bundledSkill = join(bundledDir, 'SKILL.md');
  if (
    existsSync(join(bundledDir, SKILL_ORIGIN_FILE)) &&
    existsSync(bundledSkill) &&
    resolveWithinSkillsRoot(collected.rootReal, bundledSkill) &&
    matchesSkillFileId(bundledSkill, slug, slug)
  ) {
    try {
      rmSync(bundledDir, { recursive: true, force: true });
      return;
    } catch { /* non-fatal; continue scanning other matches */ }
  }
  for (const cand of collected.candidates) {
    if (!matchesSkillFileId(cand.filePath, cand.fallbackId, slug)) continue;
    try {
      rmSync(cand.filePath, { force: true });
    } catch { /* isolate per-entry delete failure */ }
    if (cand.isNested) {
      const parentDir = dirname(cand.filePath);
      try {
        if (readdirSync(parentDir).length === 0) {
          rmSync(parentDir, { recursive: true, force: true });
        }
      } catch { /* keep non-empty user folder */ }
    }
  }
}

export function syncCustomSkillsWithOsmatHome(skillsDir: string, skills: readonly SkillDocument[]): void {
  if (!skillsDir) return;
  const customSkills = skills.filter((s) => !s.builtin && s.source !== 'project');
  const keepIds = new Set(customSkills.map((s) => sanitizeSkillSlug(s.id)));
  for (const skill of customSkills) {
    writeCustomSkillToOsmatHome(skillsDir, skill);
  }
  for (const onDisk of loadDiskSkillsFromOsmatHome(skillsDir)) {
    if (!keepIds.has(sanitizeSkillSlug(onDisk.id))) {
      removeCustomSkillFromOsmatHome(skillsDir, onDisk.id);
    }
  }
}
