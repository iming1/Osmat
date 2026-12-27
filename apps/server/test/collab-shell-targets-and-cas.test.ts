import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_SHELL_DIR_EXPANSION_FILES } from '../src/arbiter-shell-helpers.js';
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

  it.each([
    ['mv directory with sibling lease', 'mv src src_renamed'],
    ['git mv directory with sibling lease', 'git mv src src_renamed'],
    ['rm -rf directory with sibling lease', 'rm -rf src'],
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
    expect(existsSync(join(env.workspaceDir, 'src', 'claimed.ts'))).toBe(true);
    expect(existsSync(join(env.workspaceDir, 'src_renamed'))).toBe(false);
  });

  it.each([
    ['mv directory with sibling Intent-CAS', 'mv src src_renamed'],
    ['git mv directory with sibling Intent-CAS', 'git mv src src_renamed'],
    ['rm -rf directory with sibling Intent-CAS', 'rm -rf src'],
  ] as const)('%s is blocked with STALE_READ_CONFLICT and exitCode 126', async (_label, command) => {
    const env = createTempGitWorkspace();
    const sessionA = makeOrdinaryOps(env, 'run-a', 'sess-a');
    const sessionB = makeOrdinaryOps(env, 'run-b', 'sess-b');

    expect((await sessionB.readFile({ path: 'src/shared.ts' })).ok).toBe(true);
    const readA = await sessionA.readFile({ path: 'src/shared.ts' });
    expect(readA.ok).toBe(true);
    const writeA = await sessionA.writeFile({
      path: 'src/shared.ts',
      content: 'export const shared = "from-session-a";\n',
      readToken: readA.readToken,
    });
    expect(writeA.ok).toBe(true);

    const res = await sessionB.execShell({ command });
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(126);
    expect(res.stderr).toContain('BLOCKED (STALE_READ_CONFLICT)');
    expect(readFileSync(join(env.workspaceDir, 'src', 'shared.ts'), 'utf8')).toBe(
      'export const shared = "from-session-a";\n',
    );
  });

  it.each([
    ['mv directory over uncommitted local Git edit', 'mv src src_renamed'],
    ['git mv directory over uncommitted local Git edit', 'git mv src src_renamed'],
    ['rm -rf directory over uncommitted local Git edit', 'rm -rf src'],
  ] as const)('%s is blocked with STALE_READ_CONFLICT and exitCode 126', async (_label, command) => {
    const env = createTempGitWorkspace();
    writeFileSync(join(env.workspaceDir, 'src', 'shared.ts'), 'export const shared = "local-user-edit";\n');

    const ordinary = makeOrdinaryOps(env, 'run-b', 'sess-b');
    const res = await ordinary.execShell({ command });

    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(126);
    expect(res.stderr).toContain('BLOCKED (STALE_READ_CONFLICT)');
    expect(readFileSync(join(env.workspaceDir, 'src', 'shared.ts'), 'utf8')).toBe(
      'export const shared = "local-user-edit";\n',
    );
  });

  it('fails closed when a shell directory target exceeds the bounded file cap', async () => {
    const env = createTempGitWorkspace();
    const bulkDir = join(env.workspaceDir, 'bulk');
    mkdirSync(bulkDir, { recursive: true });
    for (let i = 0; i <= MAX_SHELL_DIR_EXPANSION_FILES; i += 1) {
      writeFileSync(join(bulkDir, `f-${i}.txt`), `file-${i}\n`);
    }

    const ordinary = makeOrdinaryOps(env, 'run-bulk', 'sess-bulk');
    const res = await ordinary.execShell({ command: 'rm -rf bulk' });

    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(126);
    expect(res.stderr).toContain('BLOCKED (SHELL_DIR_TARGET_TOO_LARGE)');
    expect(existsSync(join(bulkDir, 'f-0.txt'))).toBe(true);
  });

  it('fails closed when a shell directory target contains a symlink escaping the workspace', async () => {
    const env = createTempGitWorkspace();
    const outsideDir = mkdtempSync(join(tmpdir(), 'osmat-outside-'));
    tempDirs.push(outsideDir);
    writeFileSync(join(outsideDir, 'secret.txt'), 'outside\n');
    symlinkSync(join(outsideDir, 'secret.txt'), join(env.workspaceDir, 'src', 'escape-link.txt'));

    const ordinary = makeOrdinaryOps(env, 'run-symlink', 'sess-symlink');
    const res = await ordinary.execShell({ command: 'rm -rf src' });

    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(126);
    expect(res.stderr).toContain('BLOCKED (WORKSPACE_BOUNDARY_VIOLATION)');
    expect(existsSync(join(env.workspaceDir, 'src', 'shared.ts'))).toBe(true);
  });

  it('records DELETED ledger entries for expanded descendants after allowed directory rm -rf and mv', async () => {
    const env = createTempGitWorkspace();
    const sessionA = makeOrdinaryOps(env, 'run-a', 'sess-a');

    expect((await sessionA.readFile({ path: 'src/claimed.ts' })).ok).toBe(true);
    expect((await sessionA.readFile({ path: 'src/shared.ts' })).ok).toBe(true);
    expect((await sessionA.readFile({ path: 'src/temp.ts' })).ok).toBe(true);

    const mvRes = await sessionA.execShell({ command: 'mv src src_renamed' });
    expect(mvRes.ok).toBe(true);
    expect(mvRes.exitCode).toBe(0);
    expect(existsSync(join(env.workspaceDir, 'src_renamed', 'shared.ts'))).toBe(true);

    for (const rel of ['src/claimed.ts', 'src/shared.ts', 'src/temp.ts']) {
      const entries = env.arbiter.listRecentChanges(env.repoKey, rel, 5, env.workspaceDir);
      expect(entries[0]?.nextHash).toBe('DELETED');
    }

    expect((await sessionA.readFile({ path: 'src_renamed/shared.ts' })).ok).toBe(true);
    const rmRes = await sessionA.execShell({ command: 'rm -rf src_renamed' });
    expect(rmRes.ok).toBe(true);
    expect(rmRes.exitCode).toBe(0);

    const rmEntries = env.arbiter.listRecentChanges(env.repoKey, 'src_renamed/shared.ts', 5, env.workspaceDir);
    expect(rmEntries[0]?.nextHash).toBe('DELETED');
  });

  it('serializes concurrent writeFile + execShell and execShell + execShell on the same file with zero silent overwrites', async () => {
    const env = createTempGitWorkspace();
    const sessionA = makeOrdinaryOps(env, 'run-a', 'sess-a');
    const sessionB = makeOrdinaryOps(env, 'run-b', 'sess-b');

    const readA = await sessionA.readFile({ path: 'src/shared.ts' });
    expect(readA.ok).toBe(true);
    expect((await sessionB.readFile({ path: 'src/shared.ts' })).ok).toBe(true);

    const [wfRes, shRes] = await Promise.all([
      sessionA.writeFile({
        path: 'src/shared.ts',
        content: 'export const shared = "from-writeFile";\n',
        readToken: readA.readToken,
      }),
      sessionB.execShell({
        command: 'sleep 0.02 && printf \'export const shared = "from-shell";\\n\' > src/shared.ts',
      }),
    ]);

    expect(wfRes.ok !== shRes.ok).toBe(true);
    if (!wfRes.ok) {
      expect(wfRes.error).toContain('STALE_READ_CONFLICT');
    } else {
      expect(shRes.exitCode).toBe(126);
      expect(shRes.stderr).toContain('BLOCKED (STALE_READ_CONFLICT)');
    }

    const sessionC = makeOrdinaryOps(env, 'run-c', 'sess-c');
    const sessionD = makeOrdinaryOps(env, 'run-d', 'sess-d');
    expect((await sessionC.readFile({ path: 'src/temp.ts' })).ok).toBe(true);
    expect((await sessionD.readFile({ path: 'src/temp.ts' })).ok).toBe(true);

    const [shC, shD] = await Promise.all([
      sessionC.execShell({ command: 'sleep 0.02 && echo "c" > src/temp.ts' }),
      sessionD.execShell({ command: 'sleep 0.02 && echo "d" > src/temp.ts' }),
    ]);

    expect(shC.ok !== shD.ok).toBe(true);
    const failed = shC.ok ? shD : shC;
    expect(failed.exitCode).toBe(126);
    expect(failed.stderr).toContain('BLOCKED (STALE_READ_CONFLICT)');
  });

  it('allows concurrent non-overlapping shell writes in parallel without cross-path blocking or deadlock', async () => {
    const env = createTempGitWorkspace();
    const sessionA = makeOrdinaryOps(env, 'run-a', 'sess-a');
    const sessionB = makeOrdinaryOps(env, 'run-b', 'sess-b');

    expect((await sessionA.readFile({ path: 'src/shared.ts' })).ok).toBe(true);
    expect((await sessionB.readFile({ path: 'src/temp.ts' })).ok).toBe(true);

    let active = 0;
    let maxActive = 0;
    const origExec = env.inner.execShell.bind(env.inner);
    vi.spyOn(env.inner, 'execShell').mockImplementation(async (p) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        await new Promise((r) => setTimeout(r, 40));
        return await origExec(p);
      } finally {
        active -= 1;
      }
    });

    const [resA, resB] = await Promise.all([
      sessionA.execShell({ command: 'echo "a" > src/shared.ts' }),
      sessionB.execShell({ command: 'echo "b" > src/temp.ts' }),
    ]);

    expect(resA.ok).toBe(true);
    expect(resB.ok).toBe(true);
    expect(maxActive).toBe(2);
  });

  it('preserves legitimate cp file existing_dir/ and mkdir -p workflows', async () => {
    const env = createTempGitWorkspace();
    const sibling = env.arbiter.acquireLease({
      runId: 'run-sibling',
      sessionId: 'sess-sibling',
      repoKey: env.repoKey,
      workspacePath: env.workspaceDir,
      mode: 'scoped_shared',
      agentLabel: 'worker-a',
      taskTitle: 'Own src/claimed.ts',
      intentSummary: 'Own src/claimed.ts',
      writeScope: { allowGlobs: ['src/claimed.ts'] },
    });
    expect(sibling.ok).toBe(true);

    writeFileSync(join(env.workspaceDir, 'tmp', 'fresh.ts'), 'export const fresh = true;\n');
    const ordinary = makeOrdinaryOps(env, 'run-ordinary', 'sess-ordinary');

    const cpRes = await ordinary.execShell({ command: 'cp tmp/fresh.ts src/' });
    expect(cpRes.ok).toBe(true);
    expect(cpRes.exitCode).toBe(0);
    expect(readFileSync(join(env.workspaceDir, 'src', 'fresh.ts'), 'utf8')).toBe('export const fresh = true;\n');

    const mkdirRes = await ordinary.execShell({ command: 'mkdir -p src/nested/newdir' });
    expect(mkdirRes.ok).toBe(true);
    expect(mkdirRes.exitCode).toBe(0);
    expect(existsSync(join(env.workspaceDir, 'src', 'nested', 'newdir'))).toBe(true);
  });
});
