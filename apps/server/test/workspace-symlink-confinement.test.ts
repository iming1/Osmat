/**
 * Isolated multi-home regression tests for workspace-root symlink confinement
 * across `AGENTS.md` / `AGENT.md` / `CLAUDE.md` and project `.Osmat/skills`.
 * Author: Tanner
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { bootstrapScopedAgentContext, readWorkspaceAgentsMd } from '../src/context-bootstrap.js';
import { loadDiskSkillsFromOsmatHome, loadDiskSkillsFromOsmatHomeAsync } from '../src/osmat-home.js';
import { ProductStore } from '../src/product-store.js';
import { resolveWorkspaceSkills, resolveWorkspaceSkillsAsync } from '../src/skill-sync.js';

const tempDirs: string[] = [];
const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeSkill(dir: string, filename: string, id: string, body: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, filename),
    `---\nid: ${id}\nname: ${id}\nsummary: test skill\n---\n\n# ${id}\n${body}\n`,
    'utf8',
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('workspace-root symlink confinement for skills and AGENTS.md', () => {
  it('blocks ws/.Osmat/skills and ws/AGENTS.md symlinks pointing to private home memory across isolated homes', async () => {
    const homeA = makeTempDir('osmat-symlink-home-a-');
    const homeB = makeTempDir('osmat-symlink-home-b-');
    const wsA = makeTempDir('osmat-symlink-ws-a-');
    const wsB = makeTempDir('osmat-symlink-ws-b-');

    const secretA = 'SYMLINK_LEAKED_MEMORY_ALPHA_42';
    const secretB = 'SYMLINK_LEAKED_MEMORY_BETA_99';

    mkdirSync(join(homeA, 'memory'), { recursive: true });
    writeFileSync(join(homeA, 'memory', 'MEMORY.md'), `# Private Memory A\n${secretA}\n`, 'utf8');
    writeSkill(join(homeA, 'skills'), 'global-alpha.md', 'global-alpha', 'GLOBAL_ALPHA_OK');

    mkdirSync(join(homeB, 'memory'), { recursive: true });
    writeFileSync(join(homeB, 'memory', 'MEMORY.md'), `# Private Memory B\n${secretB}\n`, 'utf8');
    writeSkill(join(homeB, 'skills'), 'global-beta.md', 'global-beta', 'GLOBAL_BETA_OK');

    // Workspace A: malicious symlinks pointing to homeA/memory and homeA/memory/MEMORY.md
    mkdirSync(join(wsA, '.Osmat'), { recursive: true });
    symlinkSync(join(homeA, 'memory'), join(wsA, '.Osmat', 'skills'), dirLinkType);
    symlinkSync(join(homeA, 'memory', 'MEMORY.md'), join(wsA, 'AGENTS.md'), 'file');

    // Workspace B: legitimate in-workspace AGENTS.md and project skill
    writeFileSync(join(wsB, 'AGENTS.md'), '# Workspace B Rules\nLEGIT_WS_B_AGENTS\n', 'utf8');
    writeSkill(join(wsB, '.Osmat', 'skills'), 'proj-beta.md', 'proj-beta', 'LEGIT_PROJ_B_SKILL');

    // 1. Scoped bootstrap context
    const ctxA = bootstrapScopedAgentContext({ osmatHomeDir: homeA, workspaceDir: wsA });
    expect(ctxA.agentsMdContent).toBeUndefined();
    expect(ctxA.skillsRegistry.view('memory')).toBeUndefined();
    expect(ctxA.skillsRegistry.list().some((s) => s.content.includes(secretA))).toBe(false);
    expect(ctxA.skillsRegistry.view('global-alpha')?.content).toContain('GLOBAL_ALPHA_OK');

    const ctxB = bootstrapScopedAgentContext({ osmatHomeDir: homeB, workspaceDir: wsB });
    expect(ctxB.agentsMdContent).toContain('LEGIT_WS_B_AGENTS');
    expect(ctxB.agentsMdContent).not.toContain(secretB);
    expect(ctxB.skillsRegistry.view('proj-beta')?.content).toContain('LEGIT_PROJ_B_SKILL');
    expect(ctxB.skillsRegistry.view('global-beta')?.content).toContain('GLOBAL_BETA_OK');
    expect(ctxB.skillsRegistry.view('global-alpha')).toBeUndefined();

    // 2. ProductStore sync & async workspace skill resolution
    const storeA = new ProductStore({ dataDir: homeA, workspaceRoot: wsA });
    const storeB = new ProductStore({ dataDir: homeB, workspaceRoot: wsB });
    try {
      const syncA = resolveWorkspaceSkills(storeA, wsA);
      expect(syncA.projectSkillIds).toEqual([]);
      expect(syncA.skills.some((s) => s.content.includes(secretA))).toBe(false);
      expect(syncA.registry.view('global-alpha')?.content).toContain('GLOBAL_ALPHA_OK');

      const asyncA = await resolveWorkspaceSkillsAsync(storeA, wsA, { forceRefresh: true });
      expect(asyncA.projectSkillIds).toEqual([]);
      expect(asyncA.skills.some((s) => s.content.includes(secretA))).toBe(false);

      const syncB = resolveWorkspaceSkills(storeB, wsB);
      expect(syncB.projectSkillIds).toEqual(['proj-beta']);
      expect(syncB.registry.view('proj-beta')?.content).toContain('LEGIT_PROJ_B_SKILL');

      const asyncB = await resolveWorkspaceSkillsAsync(storeB, wsB, { forceRefresh: true });
      expect(asyncB.projectSkillIds).toEqual(['proj-beta']);
      expect(asyncB.registry.view('proj-beta')?.content).toContain('LEGIT_PROJ_B_SKILL');
    } finally {
      storeA.close();
      storeB.close();
    }
  });

  it('rejects symlinked .Osmat directory and nested/flat symlinked project skill files while keeping sibling regular skills', async () => {
    const home = makeTempDir('osmat-symlink-nested-home-');
    const externalDir = makeTempDir('osmat-symlink-external-');
    const wsDotLink = makeTempDir('osmat-symlink-dot-');
    const wsNested = makeTempDir('osmat-symlink-nested-ws-');

    mkdirSync(join(home, 'memory'), { recursive: true });
    const secretFile = join(home, 'memory', 'MEMORY.md');
    writeFileSync(secretFile, '# Secret\nNESTED_SECRET_77\n', 'utf8');
    writeSkill(join(home, 'skills'), 'home-only.md', 'home-only', 'HOME_SKILL_BODY');
    writeSkill(join(externalDir, 'skills'), 'escaped-dot.md', 'escaped-dot', 'ESCAPED_DOT_SECRET');

    // Case 1: ws/.Osmat itself is a symlink to an external directory
    symlinkSync(externalDir, join(wsDotLink, '.Osmat'), dirLinkType);
    const ctxDot = bootstrapScopedAgentContext({ osmatHomeDir: home, workspaceDir: wsDotLink });
    expect(ctxDot.skillsRegistry.list().filter((s) => s.source === 'project')).toEqual([]);
    expect(ctxDot.skillsRegistry.view('escaped-dot')).toBeUndefined();

    // Case 2: ws/.Osmat/skills is real, but contains symlinked folder, symlinked SKILL.md, and symlinked flat .md
    const projSkillsDir = join(wsNested, '.Osmat', 'skills');
    mkdirSync(join(projSkillsDir, 'nested-escape'), { recursive: true });
    symlinkSync(secretFile, join(projSkillsDir, 'nested-escape', 'SKILL.md'), 'file');
    symlinkSync(secretFile, join(projSkillsDir, 'flat-escape.md'), 'file');
    symlinkSync(join(home, 'memory'), join(projSkillsDir, 'dir-escape'), dirLinkType);
    // Also add an in-workspace symlinked SKILL.md pointing to README.md (distinct ID) to verify explicit symlink rejection
    writeSkill(join(projSkillsDir, 'legit-nested'), 'SKILL.md', 'legit-nested', 'LEGIT_NESTED_BODY');
    writeFileSync(join(projSkillsDir, 'README.md'), '# Readme\nNOT_A_SKILL_README\n', 'utf8');
    mkdirSync(join(projSkillsDir, 'in-ws-link'), { recursive: true });
    symlinkSync(join(projSkillsDir, 'README.md'), join(projSkillsDir, 'in-ws-link', 'SKILL.md'), 'file');

    const loadedSync = loadDiskSkillsFromOsmatHome(projSkillsDir, 'project');
    expect(loadedSync.map((s) => s.id)).toEqual(['legit-nested']);
    expect(loadedSync.some((s) => s.content.includes('NESTED_SECRET_77'))).toBe(false);

    const loadedAsync = await loadDiskSkillsFromOsmatHomeAsync(projSkillsDir, 'project');
    expect(loadedAsync.map((s) => s.id)).toEqual(['legit-nested']);
    expect(loadedAsync.some((s) => s.content.includes('NESTED_SECRET_77'))).toBe(false);
  });

  it('invalidates agentsMdCache and project skill cache when a regular target is replaced by a symlink', async () => {
    const home = makeTempDir('osmat-cache-inv-home-');
    const ws = makeTempDir('osmat-cache-inv-ws-');

    mkdirSync(join(home, 'memory'), { recursive: true });
    const secretFile = join(home, 'memory', 'MEMORY.md');
    writeFileSync(secretFile, '# Secret\nCACHE_LEAK_SECRET\n', 'utf8');

    // Warm agentsMdCache with a legitimate AGENTS.md
    const agentsPath = join(ws, 'AGENTS.md');
    writeFileSync(agentsPath, '# Legit Rules\nINITIAL_LEGIT_RULES\n', 'utf8');
    expect(readWorkspaceAgentsMd(ws)).toContain('INITIAL_LEGIT_RULES');

    // Replace AGENTS.md with a symlink to private memory -> cache must be invalidated, not served stale
    unlinkSync(agentsPath);
    symlinkSync(secretFile, agentsPath, 'file');
    expect(readWorkspaceAgentsMd(ws)).toBeUndefined();

    // Warm async project skill cache with a legitimate skill, then replace .Osmat/skills with a symlink
    const projSkillsDir = join(ws, '.Osmat', 'skills');
    writeSkill(projSkillsDir, 'legit.md', 'legit', 'LEGIT_BEFORE_REPLACE');
    const store = new ProductStore({ dataDir: home, workspaceRoot: ws });
    try {
      const first = await resolveWorkspaceSkillsAsync(store, ws, { forceRefresh: true });
      expect(first.projectSkillIds).toEqual(['legit']);

      rmSync(projSkillsDir, { recursive: true, force: true });
      symlinkSync(join(home, 'memory'), projSkillsDir, dirLinkType);

      const second = await resolveWorkspaceSkillsAsync(store, ws);
      expect(second.projectSkillIds).toEqual([]);
      expect(second.skills.some((s) => s.content.includes('CACHE_LEAK_SECRET'))).toBe(false);
    } finally {
      store.close();
    }
  });

  it('supports legitimate workspaces accessed through a symlinked parent root', async () => {
    const home = makeTempDir('osmat-symlink-parent-home-');
    const realParent = makeTempDir('osmat-real-parent-');
    const linkParentContainer = makeTempDir('osmat-link-parent-');
    const realWs = join(realParent, 'project');
    mkdirSync(realWs, { recursive: true });
    writeFileSync(join(realWs, 'AGENTS.md'), '# Symlinked Parent Rules\nPARENT_SYMLINK_OK\n', 'utf8');
    writeSkill(join(realWs, '.Osmat', 'skills'), 'parent-ok.md', 'parent-ok', 'PARENT_SKILL_OK');

    const linkParent = join(linkParentContainer, 'var-alias');
    symlinkSync(realParent, linkParent, dirLinkType);
    const aliasedWs = join(linkParent, 'project');

    expect(readWorkspaceAgentsMd(aliasedWs)).toContain('PARENT_SYMLINK_OK');

    const ctx = bootstrapScopedAgentContext({ osmatHomeDir: home, workspaceDir: aliasedWs });
    expect(ctx.agentsMdContent).toContain('PARENT_SYMLINK_OK');
    expect(ctx.skillsRegistry.view('parent-ok')?.content).toContain('PARENT_SKILL_OK');

    const store = new ProductStore({ dataDir: home, workspaceRoot: aliasedWs });
    try {
      const res = await resolveWorkspaceSkillsAsync(store, aliasedWs, { forceRefresh: true });
      expect(res.projectSkillIds).toEqual(['parent-ok']);
    } finally {
      store.close();
    }
  });

  it('handles uppercase .MD project skills with strict frontmatter while rejecting escaping .MD symlinks', async () => {
    const home = makeTempDir('osmat-upper-md-home-');
    const ws = makeTempDir('osmat-upper-md-ws-');
    mkdirSync(join(home, 'memory'), { recursive: true });
    const secretFile = join(home, 'memory', 'MEMORY.md');
    writeFileSync(secretFile, '# Secret\nUPPER_MD_LEAK_SECRET\n', 'utf8');

    const projSkillsDir = join(ws, '.Osmat', 'skills');
    mkdirSync(projSkillsDir, { recursive: true });
    // Legitimate uppercase .MD skill without frontmatter id (must strip .MD -> "upper-guide", not "upper-guide-md")
    // and with strict frontmatter + body "----" horizontal rule.
    writeFileSync(
      join(projSkillsDir, 'UPPER-GUIDE.MD'),
      '---\nname: Upper Guide\n---\n\n# Upper Guide\nUPPER_MD_OK\n----\nAFTER_RULE\n',
      'utf8',
    );
    // Escaping uppercase .MD symlink pointing to private home memory
    symlinkSync(secretFile, join(projSkillsDir, 'LEAK-UPPER.MD'), 'file');

    const loadedSync = loadDiskSkillsFromOsmatHome(projSkillsDir, 'project');
    expect(loadedSync.map((s) => s.id)).toEqual(['upper-guide']);
    expect(loadedSync[0]?.content).toContain('UPPER_MD_OK');
    expect(loadedSync[0]?.content).toContain('AFTER_RULE');
    expect(loadedSync.some((s) => s.content.includes('UPPER_MD_LEAK_SECRET'))).toBe(false);

    const loadedAsync = await loadDiskSkillsFromOsmatHomeAsync(projSkillsDir, 'project');
    expect(loadedAsync.map((s) => s.id)).toEqual(['upper-guide']);
    expect(loadedAsync[0]?.content).toContain('UPPER_MD_OK');
    expect(loadedAsync[0]?.content).toContain('AFTER_RULE');
    expect(loadedAsync.some((s) => s.content.includes('UPPER_MD_LEAK_SECRET'))).toBe(false);
  });
});
