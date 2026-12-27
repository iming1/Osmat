import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArbiterWorkspaceOps } from '../src/arbiter-workspace-ops.js';
import { RepoArbiter, resolveCanonicalRepoIdentity } from '../src/repo-arbiter.js';
import { NodeWorkspaceOperations } from '../src/workspace-ops.js';

const tempDirs: string[] = [];
const arbiters: RepoArbiter[] = [];

function createTempGitWorkspace(): {
  workspaceDir: string;
  repoKey: string;
  arbiter: RepoArbiter;
  inner: NodeWorkspaceOperations;
} {
  const root = mkdtempSync(join(tmpdir(), 'osmat-shell-cas-'));
  tempDirs.push(root);
  const workspaceDir = join(root, 'repo');
  const dataDir = join(root, 'data');
  mkdirSync(join(workspaceDir, 'src'), { recursive: true });
  mkdirSync(join(workspaceDir, 'tmp'), { recursive: true });
  mkdirSync(join(workspaceDir, 'apps', 'web', 'src', 'draft'), { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  writeFileSync(join(workspaceDir, 'src', 'claimed.ts'), 'export const owner = "sibling";\n');
  writeFileSync(join(workspaceDir, 'src', 'shared.ts'), 'export const shared = "v1";\n');
  writeFileSync(join(workspaceDir, 'src', 'temp.ts'), 'export const temp = 1;\n');
  writeFileSync(join(workspaceDir, 'tmp', 'claimed.ts'), 'export const owner = "clobber";\n');
  writeFileSync(join(workspaceDir, 'apps', 'web', 'src', 'App.tsx'), 'export const app = "original";\n');
  writeFileSync(join(workspaceDir, 'apps', 'web', 'src', 'draft', 'App.tsx'), 'export const app = "clobber";\n');

  const git = (args: string[]) => execFileSync('git', args, { cwd: workspaceDir, windowsHide: true, stdio: 'pipe' });
  git(['init']);
  git(['config', 'user.email', 'test@osmat.dev']);
  git(['config', 'user.name', 'Osmat Test']);
  git(['add', '.']);
  git(['commit', '-m', 'init']);

  const arbiter = new RepoArbiter(dataDir);
  arbiters.push(arbiter);
  const repoKey = resolveCanonicalRepoIdentity(workspaceDir).repoKey;
  const inner = new NodeWorkspaceOperations(workspaceDir, { dataDir });
  return { workspaceDir, repoKey, arbiter, inner };
}

function makeOrdinaryOps(
  env: ReturnType<typeof createTempGitWorkspace>,
  runId: string,
  sessionId: string,
): ArbiterWorkspaceOps {
  const lease = env.arbiter.acquireLease({
    runId,
    sessionId,
    repoKey: env.repoKey,
    workspacePath: env.workspaceDir,
    mode: 'scoped_shared',
    implicit: true,
    agentLabel: runId,
    taskTitle: `Ordinary ${runId}`,
    intentSummary: `Ordinary session ${runId}`,
    writeScope: { allowGlobs: ['**'] },
  });
  expect(lease.ok).toBe(true);
  return new ArbiterWorkspaceOps(env.inner, {
    arbiter: env.arbiter,
    runId,
    sessionId,
    repoKey: env.repoKey,
    authorLabel: runId,
    taskTitle: `Ordinary ${runId}`,
    intentSummary: `Ordinary session ${runId}`,
  });
}

afterEach(() => {
  for (const arbiter of arbiters.splice(0)) arbiter.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('shell directory-target expansion and Intent-CAS enforcement', () => {
  it.each([
    ['case 1: cp into sibling-claimed dir', 'cp tmp/claimed.ts src/'],
    ['case 2: cp -t into sibling-claimed dir', 'cp -t src tmp/claimed.ts'],
    ['case 3: mv into sibling-claimed dir', 'mv tmp/claimed.ts src/'],
    ['case 4: git mv -f into sibling-claimed dir', 'git mv -f tmp/claimed.ts src/'],
    ['case 1b: cp into ambiguous sibling-claimed dir (no trailing slash)', 'cp tmp/claimed.ts src'],
  ] as const)('%s is blocked with LEASE_SCOPE_OVERLAP and exitCode 126', async (_label, command) => {
    const env = createTempGitWorkspace();
    const claim = env.arbiter.acquireLease({
      runId: 'run-sibling-claim',
      sessionId: 'sess-sibling',
      repoKey: env.repoKey,
      workspacePath: env.workspaceDir,
      mode: 'scoped_shared',
      agentLabel: 'worker-a',
      taskTitle: 'Own src/claimed.ts',
      intentSummary: 'Modify src/claimed.ts exclusively',
      writeScope: { allowGlobs: ['src/claimed.ts'] },
    });
    expect(claim.ok).toBe(true);

    const ordinary = makeOrdinaryOps(env, 'run-ordinary', 'sess-ordinary');
    const res = await ordinary.execShell({ command });

    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(126);
    expect(res.stderr).toContain('BLOCKED (LEASE_SCOPE_OVERLAP)');
    expect(readFileSync(join(env.workspaceDir, 'src', 'claimed.ts'), 'utf8')).toBe('export const owner = "sibling";\n');
  });

  it('case 5: cp into directory containing protected hotspot is blocked with HOTSPOT_PROTECTED and exitCode 126', async () => {
    const env = createTempGitWorkspace();
    const sibling = env.arbiter.acquireLease({
      runId: 'run-sibling-writer',
      sessionId: 'sess-sibling',
      repoKey: env.repoKey,
      workspacePath: env.workspaceDir,
      mode: 'scoped_shared',
      agentLabel: 'worker-a',
      taskTitle: 'Sibling writer',
      intentSummary: 'Active sibling writer in same tree',
      writeScope: { allowGlobs: ['src/claimed.ts'] },
    });
    expect(sibling.ok).toBe(true);

    const ordinary = makeOrdinaryOps(env, 'run-ordinary', 'sess-ordinary');
    const res = await ordinary.execShell({ command: 'cp apps/web/src/draft/App.tsx apps/web/src/' });

    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(126);
    expect(res.stderr).toContain('BLOCKED (HOTSPOT_PROTECTED)');
    expect(readFileSync(join(env.workspaceDir, 'apps', 'web', 'src', 'App.tsx'), 'utf8')).toBe(
      'export const app = "original";\n',
    );
  });

  it('case 6: shell redirection by stale session B after session A wrote src/shared.ts is blocked with STALE_READ_CONFLICT', async () => {
    const env = createTempGitWorkspace();
    const sessionA = makeOrdinaryOps(env, 'run-a', 'sess-a');
    const sessionB = makeOrdinaryOps(env, 'run-b', 'sess-b');

    const readB = await sessionB.readFile({ path: 'src/shared.ts' });
    expect(readB.ok).toBe(true);
    const readA = await sessionA.readFile({ path: 'src/shared.ts' });
    expect(readA.ok).toBe(true);

    const writeA = await sessionA.writeFile({
      path: 'src/shared.ts',
      content: 'export const shared = "from-session-a";\n',
      readToken: readA.readToken,
    });
    expect(writeA.ok).toBe(true);

    const staleShell = await sessionB.execShell({ command: 'echo "stale-b" > src/shared.ts' });
    expect(staleShell.ok).toBe(false);
    expect(staleShell.exitCode).toBe(126);
    expect(staleShell.stderr).toContain('BLOCKED (STALE_READ_CONFLICT)');
    expect(readFileSync(join(env.workspaceDir, 'src', 'shared.ts'), 'utf8')).toBe(
      'export const shared = "from-session-a";\n',
    );
  });

  it('case 7: sed -i over uncommitted local user Git edit without reading first is blocked with STALE_READ_CONFLICT', async () => {
    const env = createTempGitWorkspace();
    writeFileSync(join(env.workspaceDir, 'src', 'shared.ts'), 'export const shared = "local-user-edit";\n');

    const sessionB = makeOrdinaryOps(env, 'run-b', 'sess-b');
    const res = await sessionB.execShell({ command: 'sed -i "s/local-user-edit/clobbered/" src/shared.ts' });

    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(126);
    expect(res.stderr).toContain('BLOCKED (STALE_READ_CONFLICT)');
    expect(readFileSync(join(env.workspaceDir, 'src', 'shared.ts'), 'utf8')).toBe(
      'export const shared = "local-user-edit";\n',
    );
  });

  it('case 8: post-shell mutations and deletions record in file_change_ledger so sibling sessions detect STALE_READ_CONFLICT', async () => {
    const env = createTempGitWorkspace();
    const sessionA = makeOrdinaryOps(env, 'run-a', 'sess-a');
    const sessionB = makeOrdinaryOps(env, 'run-b', 'sess-b');

    expect((await sessionA.readFile({ path: 'src/shared.ts' })).ok).toBe(true);
    expect((await sessionA.readFile({ path: 'src/temp.ts' })).ok).toBe(true);
    const readB = await sessionB.readFile({ path: 'src/shared.ts' });
    expect(readB.ok).toBe(true);

    const shellWrite = await sessionA.execShell({ command: 'echo "shell-v2" > src/shared.ts' });
    expect(shellWrite.ok).toBe(true);
    expect(shellWrite.exitCode).toBe(0);

    const ledgerAfterWrite = env.arbiter.listRecentChanges(env.repoKey, 'src/shared.ts', 5, env.workspaceDir);
    expect(ledgerAfterWrite.length).toBeGreaterThanOrEqual(1);
    expect(ledgerAfterWrite[0]!.authorRunId).toBe('run-a');
    expect(ledgerAfterWrite[0]!.nextHash).not.toBe(ledgerAfterWrite[0]!.prevHash);

    const staleWriteB = await sessionB.writeFile({
      path: 'src/shared.ts',
      content: 'export const shared = "stale-b";\n',
      readToken: readB.readToken,
    });
    expect(staleWriteB.ok).toBe(false);
    expect(staleWriteB.error).toContain('STALE_READ_CONFLICT');

    const shellDelete = await sessionA.execShell({ command: 'rm src/temp.ts' });
    expect(shellDelete.ok).toBe(true);
    expect(shellDelete.exitCode).toBe(0);

    const ledgerAfterDelete = env.arbiter.listRecentChanges(env.repoKey, 'src/temp.ts', 5, env.workspaceDir);
    expect(ledgerAfterDelete.length).toBeGreaterThanOrEqual(1);
    expect(ledgerAfterDelete[0]!.nextHash).toBe('DELETED');
  });

  it('allows valid in-scope shell writes (including overwriting an existing file via cp) and skips extra checks for read-only commands', async () => {
    const env = createTempGitWorkspace();
    const sessionA = makeOrdinaryOps(env, 'run-a', 'sess-a');

    expect((await sessionA.readFile({ path: 'src/shared.ts' })).ok).toBe(true);
    const cpOverwrite = await sessionA.execShell({ command: 'cp tmp/claimed.ts src/shared.ts' });
    expect(cpOverwrite.ok).toBe(true);
    expect(cpOverwrite.exitCode).toBe(0);
    expect(readFileSync(join(env.workspaceDir, 'src', 'shared.ts'), 'utf8')).toBe('export const owner = "clobber";\n');

    const checkWriteSpy = vi.spyOn(env.arbiter, 'checkWriteAllowed');
    const recordSpy = vi.spyOn(env.arbiter, 'recordFileChange');
    const ro = await sessionA.execShell({ command: 'git status --short && cat src/shared.ts' });
    expect(ro.ok).toBe(true);
    expect(ro.exitCode).toBe(0);
    expect(checkWriteSpy).not.toHaveBeenCalled();
    expect(recordSpy).not.toHaveBeenCalled();
  });
});
