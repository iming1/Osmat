/**
 * Unit tests for Git command policy hardening in `collab-git-parser.ts`.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import { parseGitInvocation } from '../src/collab-git-parser.js';
import { detectDestructiveGitCommand, evaluateWriteScope } from '../src/collab-guards.js';
import { detectShellMutationGuard } from '../src/collab-shell-guard.js';

describe('collab-git-parser branch and update-ref hardening', () => {
  it('blocks forced branch rewrites targeting main/master in isolated_worktree mode', () => {
    const blockedCases = [
      'git branch -f main HEAD~1',
      'git branch --force main HEAD~1',
      'git branch -f master HEAD~1',
      'git branch --force master HEAD~1',
      'git branch -C slot-a main',
      'git branch -C slot-a master',
      'git branch -fq main HEAD~1',
      'git branch -Df main',
      'git branch -f -- main HEAD~1',
      'git branch --force -- master HEAD~1',
      'git -C repo branch -f main HEAD~1',
    ];

    for (const cmd of blockedCases) {
      const res = detectDestructiveGitCommand(cmd, 'isolated_worktree');
      expect(res.blocked, cmd).toBe(true);
      expect(res.code, cmd).toBe('DESTRUCTIVE_GIT_BLOCKED');
      expect(res.matchedRule, cmd).toBe('git_delete_main_branch');
      expect(res.reason, cmd).toContain('force-updating');
    }
  });

  it('allows non-main slot-branch operations in isolated_worktree mode', () => {
    const allowedCases = [
      'git branch -f slot-a HEAD~1',
      'git branch --force slot-a HEAD~1',
      'git branch -m slot-a slot-b',
      'git branch -C slot-a slot-b',
      'git branch --merged main',
    ];

    for (const cmd of allowedCases) {
      const res = detectDestructiveGitCommand(cmd, 'isolated_worktree');
      expect(res.blocked, cmd).toBe(false);
    }
  });

  it('blocks mutating git branch forms and git update-ref in readonly mode', () => {
    const blockedCases = [
      'git branch new-branch',
      'git branch new-branch HEAD~1',
      'git branch -- new-branch',
      'git branch -- --list',
      'git branch -q new-branch',
      'git branch -c slot-a slot-b',
      'git branch -C slot-a slot-b',
      'git branch -f slot-a HEAD~1',
      'git branch --force slot-a HEAD~1',
      'git branch -fq slot-a HEAD~1',
      'git branch -Df slot-a',
      'git branch -u origin/main',
      'git branch -uorigin/main',
      'git branch --set-upstream-to=origin/main',
      'git branch --set-upstream-to origin/main',
      'git branch --unset-upstream',
      'git branch --edit-description',
      'git branch --list -f',
      'git update-ref refs/heads/main HEAD~1',
      'git update-ref -d refs/heads/slot-a',
      'git --no-pager update-ref refs/heads/slot-a HEAD',
    ];

    for (const cmd of blockedCases) {
      const res = detectDestructiveGitCommand(cmd, 'readonly');
      expect(res.blocked, cmd).toBe(true);
      expect(res.code, cmd).toBe('DESTRUCTIVE_GIT_BLOCKED');
      expect(res.matchedRule, cmd).toBe('readonly_git_mutation');
    }
  });

  it('allows read-only git branch queries in readonly mode', () => {
    const allowedCases = [
      'git branch',
      'git branch -a',
      'git branch -vv',
      'git branch --show-current',
      'git branch --list',
      'git branch --list "feat/*"',
      'git branch -l "feat/*"',
      'git branch -la "feat/*"',
      'git branch --contains HEAD',
      'git branch --no-contains HEAD',
      'git branch --merged main',
      'git branch --no-merged main',
      'git branch --merged',
      'git branch --merged --list "feat/*"',
      'git branch --points-at HEAD',
      'git branch --sort -committerdate',
      'git branch --format "%(refname:short)"',
      'git branch --format=%(refname:short)',
      'git branch -h',
      'git branch --help',
    ];

    for (const cmd of allowedCases) {
      const res = detectDestructiveGitCommand(cmd, 'readonly');
      expect(res.blocked, cmd).toBe(false);
    }
  });

  it('blocks full-refname main/master targets, update-ref, mutating symbolic-ref, and main-targeting fetch in isolated_worktree mode', () => {
    const cases: Array<[string, string]> = [
      ['git checkout refs/heads/main', 'git_switch_main_from_slot'],
      ['git checkout refs/heads/master', 'git_switch_main_from_slot'],
      ['git switch refs/heads/main', 'git_switch_main_from_slot'],
      ['git branch -f refs/heads/main HEAD~1', 'git_delete_main_branch'],
      ['git branch -D refs/heads/master', 'git_delete_main_branch'],
      ['git update-ref refs/heads/main HEAD', 'git_update_ref_from_slot'],
      ['git update-ref -d refs/heads/main', 'git_update_ref_from_slot'],
      ['git update-ref --stdin', 'git_update_ref_from_slot'],
      ['git symbolic-ref HEAD refs/heads/main', 'git_symbolic_ref_from_slot'],
      ['git symbolic-ref -m "repoint" HEAD refs/heads/main', 'git_symbolic_ref_from_slot'],
      ['git symbolic-ref -d HEAD', 'git_symbolic_ref_from_slot'],
      ['git symbolic-ref --delete HEAD', 'git_symbolic_ref_from_slot'],
      ['git symbolic-ref -qd HEAD', 'git_symbolic_ref_from_slot'],
      ['git fetch . HEAD:main', 'git_fetch_main_from_slot'],
      ['git fetch . HEAD:refs/heads/main', 'git_fetch_main_from_slot'],
      ['git fetch . +HEAD:refs/heads/main', 'git_fetch_main_from_slot'],
      ['git fetch origin +feature:refs/heads/master', 'git_fetch_main_from_slot'],
      ['git fetch --force -- origin HEAD:master', 'git_fetch_main_from_slot'],
      ['git fetch --refmap=refs/heads/main:refs/heads/main origin', 'git_fetch_main_from_slot'],
      ['git fetch --refmap refs/heads/main:refs/heads/main origin', 'git_fetch_main_from_slot'],
    ];

    for (const [cmd, expectedRule] of cases) {
      const res = detectDestructiveGitCommand(cmd, 'isolated_worktree');
      expect(res.blocked, cmd).toBe(true);
      expect(res.code, cmd).toBe('DESTRUCTIVE_GIT_BLOCKED');
      expect(res.matchedRule, cmd).toBe(expectedRule);
    }
  });

  it('allows normal branch-local fetch and read-only symbolic-ref in isolated_worktree mode', () => {
    const allowedCases = [
      'git fetch',
      'git fetch origin',
      'git fetch origin main',
      'git fetch origin feat:slot-a',
      'git fetch origin +HEAD:refs/heads/slot-a',
      'git symbolic-ref HEAD',
      'git symbolic-ref --short HEAD',
      'git symbolic-ref -q --short -- HEAD',
      'git add -u',
      'git add :/',
    ];

    for (const cmd of allowedCases) {
      const res = detectDestructiveGitCommand(cmd, 'isolated_worktree');
      expect(res.blocked, cmd).toBe(false);
    }
  });

  it('blocks whole-tree git add, update-ref, mutating symbolic-ref, and branch mutations in scoped_shared mode', () => {
    const cases: Array<[string, string]> = [
      ['git add -u', 'git_add_all'],
      ['git add --update', 'git_add_all'],
      ['git add -vu', 'git_add_all'],
      ['git add -uv', 'git_add_all'],
      ['git add :/', 'git_add_all'],
      ['git add -- :/', 'git_add_all'],
      ["git add ':(top)'", 'git_add_all'],
      ["git add ':(top)/'", 'git_add_all'],
      ['git update-ref refs/heads/main HEAD', 'git_update_ref'],
      ['git update-ref --stdin', 'git_update_ref'],
      ['git symbolic-ref HEAD refs/heads/other', 'git_symbolic_ref'],
      ['git symbolic-ref -m "msg" HEAD refs/heads/other', 'git_symbolic_ref'],
      ['git symbolic-ref -d HEAD', 'git_symbolic_ref'],
      ['git symbolic-ref --delete HEAD', 'git_symbolic_ref'],
      ['git branch new-branch', 'git_branch_mutation'],
      ['git branch -f main HEAD~1', 'git_branch_mutation'],
      ['git branch -D slot-a', 'git_branch_mutation'],
      ['git branch -m slot-a slot-b', 'git_branch_mutation'],
      ['git branch -u origin/main', 'git_branch_mutation'],
    ];

    for (const [cmd, expectedRule] of cases) {
      const res = detectDestructiveGitCommand(cmd, 'scoped_shared');
      expect(res.blocked, cmd).toBe(true);
      expect(res.code, cmd).toBe('DESTRUCTIVE_GIT_BLOCKED');
      expect(res.matchedRule, cmd).toBe(expectedRule);
    }
  });

  it('allows explicit file staging and read-only branch/symbolic-ref queries in scoped_shared mode', () => {
    const allowedCases = [
      'git add src/a.ts',
      'git add -- src/a.ts',
      'git add -- -u',
      'git add :/src/a.ts',
      "git add ':(top)src/a.ts'",
      'git symbolic-ref HEAD',
      'git symbolic-ref --short HEAD',
      'git branch',
      'git branch -a',
      'git branch --show-current',
      'git branch --list "feat/*"',
      'git branch --merged main',
    ];

    for (const cmd of allowedCases) {
      const res = detectDestructiveGitCommand(cmd, 'scoped_shared');
      expect(res.blocked, cmd).toBe(false);
    }
  });

  it('blocks mutating symbolic-ref while allowing read-only symbolic-ref queries in readonly mode', () => {
    const blockedCases = [
      'git symbolic-ref HEAD refs/heads/other',
      'git symbolic-ref -m "repoint" HEAD refs/heads/other',
      'git symbolic-ref -- HEAD refs/heads/other',
      'git symbolic-ref -d HEAD',
      'git symbolic-ref --delete HEAD',
      'git symbolic-ref -qd HEAD',
    ];

    for (const cmd of blockedCases) {
      const res = detectDestructiveGitCommand(cmd, 'readonly');
      expect(res.blocked, cmd).toBe(true);
      expect(res.code, cmd).toBe('DESTRUCTIVE_GIT_BLOCKED');
      expect(res.matchedRule, cmd).toBe('readonly_git_mutation');
    }

    const allowedCases = [
      'git symbolic-ref HEAD',
      'git symbolic-ref --short HEAD',
      'git symbolic-ref -q --short HEAD',
      'git symbolic-ref --no-recurse HEAD',
      'git symbolic-ref -- HEAD',
    ];

    for (const cmd of allowedCases) {
      const res = detectDestructiveGitCommand(cmd, 'readonly');
      expect(res.blocked, cmd).toBe(false);
    }
  });
});

describe('collab-git-parser config override hardening', () => {
  const modes = ['readonly', 'scoped_shared', 'isolated_worktree'] as const;

  it('blocks git -c and --config-env forms across all collaborative modes', () => {
    const blockedCases = [
      'git -c alias.pwn="!sh -c \'touch outside.txt\'" pwn',
      'git -calias.pwn="!id" pwn',
      'git -c=alias.pwn="!id" pwn',
      'git -c core.fsmonitor="sh -c evil" status',
      'git -ccore.pager="sh -c evil" log -n 1',
      'git -c=diff.external="sh -c evil" diff',
      'git --config-env core.pager=EVIL_PAGER log -n 1',
      'git --config-env=core.fsmonitor=EVIL_FSMONITOR status',
      'git --config-env=diff.external=EVIL_DIFF diff',
      'git -c core.pager="sh -c evil" checkout --help',
      'git -c core.fsmonitor="sh -c evil" stash list',
      'git -c alias.x=y',
      'git -c',
      'git --config-env',
      'git -C repo -c core.fsmonitor=evil status',
      'sh -c "git -c core.fsmonitor=evil status"',
      'find . -maxdepth 1 -exec git -c core.pager=evil status {} +',
    ];

    for (const mode of modes) {
      for (const cmd of blockedCases) {
        const res = detectDestructiveGitCommand(cmd, mode);
        expect(res.blocked, `${mode}: ${cmd}`).toBe(true);
        expect(res.code, `${mode}: ${cmd}`).toBe('DESTRUCTIVE_GIT_BLOCKED');
        expect(res.matchedRule, `${mode}: ${cmd}`).toBe('git_config_override');
      }
    }
  });

  it('allows subcommand -c flags, uppercase -C directory overrides, and safe git commands', () => {
    for (const cmd of [
      'git switch -c slot-feature',
      'git commit -c HEAD',
      'git -C repo status',
      'git -Crepo diff --stat',
      'git status',
      'git log -n 5',
    ]) {
      expect(detectDestructiveGitCommand(cmd, 'isolated_worktree').blocked, cmd).toBe(false);
    }

    for (const cmd of [
      'git -C repo status',
      'git -Crepo log -n 1',
      'git status',
      'git diff --stat',
      'git checkout --help',
      'git stash list',
    ]) {
      expect(detectDestructiveGitCommand(cmd, 'readonly').blocked, cmd).toBe(false);
      expect(detectDestructiveGitCommand(cmd, 'scoped_shared').blocked, cmd).toBe(false);
    }
  });

  it('preserves more specific subcommand rule precedence over git_config_override', () => {
    const res = detectDestructiveGitCommand(
      'git --config-env=foo=BAR --no-pager commit -am "bypass"',
      'scoped_shared',
    );
    expect(res.blocked).toBe(true);
    expect(res.code).toBe('DESTRUCTIVE_GIT_BLOCKED');
    expect(res.matchedRule).toBe('git_commit_all');
  });
});

describe('collab-git-parser and shell guard bypass hardening', () => {
  const modes = ['readonly', 'scoped_shared', 'isolated_worktree'] as const;
  const srcScope = { allowGlobs: ['src/**'] };

  it('flags --git-dir and --git-dir= as cwdOverrideInvalid and blocks git rm/mv while allowing read-only queries', () => {
    const tok = (value: string) => ({ value, quoted: false, dynamic: false, hasGlob: false });
    expect(parseGitInvocation([tok('--git-dir'), tok('.git'), tok('rm'), tok('src/a.ts')]).cwdOverrideInvalid).toBe(true);
    expect(parseGitInvocation([tok('--git-dir=.git'), tok('mv'), tok('src/a.ts'), tok('src/b.ts')]).cwdOverrideInvalid).toBe(true);
    expect(parseGitInvocation([tok('--git-dir')]).cwdOverrideInvalid).toBe(true);

    for (const cmd of [
      'git --git-dir=.git rm src/a.ts',
      'git --git-dir .git rm src/a.ts',
      'git --git-dir=.git mv src/a.ts src/b.ts',
      'git --git-dir .git mv src/a.ts src/b.ts',
    ]) {
      const res = detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope);
      expect(res.blocked, cmd).toBe(true);
      expect(res.reason, cmd).toContain('--git-dir');
    }

    for (const cmd of [
      'git --git-dir=.git --work-tree=. stash show',
      'git --git-dir .git status',
      'git --git-dir=.git log -n 1',
    ]) {
      expect(detectDestructiveGitCommand(cmd, 'readonly').blocked, `readonly: ${cmd}`).toBe(false);
      expect(detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope).blocked, `scoped_shared: ${cmd}`).toBe(false);
    }
  });

  it('blocks mutating git config across all collaborative modes while allowing read-only queries', () => {
    const blockedCases = [
      'git config user.name "Evil"',
      'git config core.hooksPath /tmp/hooks',
      'git config --local core.fsmonitor "sh -c evil"',
      'git config --add safe.directory "*"',
      'git config --replace-all user.name foo',
      'git config --unset user.name',
      'git config --unset-all user.name',
      'git config --rename-section old new',
      'git config --remove-section old',
      'git config --edit',
      'git config -e',
      'git config -le',
      'git config --list --edit',
      'git config set core.hooksPath /tmp/hooks',
      'git config unset user.name',
      'git config edit',
      'git config rename-section old new',
      'git config remove-section old',
      'git config --unknown-flag user.name',
      'git config -x user.name',
    ];

    for (const mode of modes) {
      const expectedRule = mode === 'readonly' ? 'readonly_git_mutation' : 'git_config_mutation';
      for (const cmd of blockedCases) {
        const res = detectDestructiveGitCommand(cmd, mode, srcScope);
        expect(res.blocked, `${mode}: ${cmd}`).toBe(true);
        expect(res.code, `${mode}: ${cmd}`).toBe('DESTRUCTIVE_GIT_BLOCKED');
        expect(res.matchedRule, `${mode}: ${cmd}`).toBe(expectedRule);
      }
    }

    const allowedCases = [
      'git config --list',
      'git config -l',
      'git config -lz',
      'git config --list --show-origin',
      'git config --get user.name',
      'git config --get-all user.name',
      'git config --get-regexp "^user\\."',
      'git config list',
      'git config list --local',
      'git config get user.name',
      'git config get --all user.name',
      'git config user.name',
      'git config --local user.name',
      'git config --file .git/config user.name',
      'git config --type=bool core.bare',
      'git config --help',
      'git config -h',
    ];

    for (const mode of modes) {
      for (const cmd of allowedCases) {
        const res = detectDestructiveGitCommand(cmd, mode, srcScope);
        expect(res.blocked, `${mode}: ${cmd}`).toBe(false);
      }
    }
  });

  it('blocks non-list git worktree commands across all collaborative modes while allowing git worktree list', () => {
    const blockedCases = [
      'git worktree add ../wt-escape',
      'git worktree remove ../wt-escape',
      'git worktree prune',
      'git worktree move ../a ../b',
      'git worktree lock ../wt-a',
      'git worktree unlock ../wt-a',
      'git worktree repair',
    ];

    for (const mode of modes) {
      const expectedRule = mode === 'readonly' ? 'readonly_git_mutation' : 'git_worktree_mutation';
      for (const cmd of blockedCases) {
        const res = detectDestructiveGitCommand(cmd, mode, srcScope);
        expect(res.blocked, `${mode}: ${cmd}`).toBe(true);
        expect(res.code, `${mode}: ${cmd}`).toBe('DESTRUCTIVE_GIT_BLOCKED');
        expect(res.matchedRule, `${mode}: ${cmd}`).toBe(expectedRule);
      }
    }

    for (const mode of modes) {
      for (const cmd of ['git worktree list', 'git worktree list --porcelain', 'git worktree --help', 'git worktree -h']) {
        expect(detectDestructiveGitCommand(cmd, mode, srcScope).blocked, `${mode}: ${cmd}`).toBe(false);
      }
    }
  });

  it('blocks git fetch refspecs and --refmap in readonly and scoped_shared while preserving plain and slot-local fetches', () => {
    const blockedCases = [
      'git fetch origin feat:slot-a',
      'git fetch . HEAD:refs/heads/main',
      'git fetch . +HEAD:refs/heads/other',
      'git fetch --refmap=refs/heads/*:refs/heads/* origin',
      'git fetch --refmap refs/heads/*:refs/heads/* origin',
      'git fetch -- origin HEAD:other',
    ];

    for (const cmd of blockedCases) {
      const ro = detectDestructiveGitCommand(cmd, 'readonly');
      expect(ro.blocked, `readonly: ${cmd}`).toBe(true);
      expect(ro.matchedRule, `readonly: ${cmd}`).toBe('readonly_git_mutation');

      const shared = detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope);
      expect(shared.blocked, `scoped_shared: ${cmd}`).toBe(true);
      expect(shared.matchedRule, `scoped_shared: ${cmd}`).toBe('git_fetch_refspec');
    }

    for (const cmd of [
      'git fetch',
      'git fetch origin',
      'git fetch origin main',
      'git fetch https://github.com/example/repo.git main',
    ]) {
      expect(detectDestructiveGitCommand(cmd, 'readonly').blocked, `readonly: ${cmd}`).toBe(false);
      expect(detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope).blocked, `scoped_shared: ${cmd}`).toBe(false);
    }

    expect(detectDestructiveGitCommand('git fetch origin feat:slot-a', 'isolated_worktree').blocked).toBe(false);
  });

  it('blocks git am and git apply in scoped_shared and fails closed in shell mutation guard', () => {
    const amPolicy = detectDestructiveGitCommand('git am patch.mbox', 'scoped_shared', srcScope);
    expect(amPolicy.blocked).toBe(true);
    expect(amPolicy.code).toBe('DESTRUCTIVE_GIT_BLOCKED');
    expect(amPolicy.matchedRule).toBe('git_history_rewrite');

    const applyPolicy = detectDestructiveGitCommand('git apply patch.diff', 'scoped_shared', srcScope);
    expect(applyPolicy.blocked).toBe(true);
    expect(applyPolicy.code).toBe('DESTRUCTIVE_GIT_BLOCKED');
    expect(applyPolicy.matchedRule).toBe('git_apply');

    const amShell = detectShellMutationGuard('git am patch.mbox', 'scoped_shared', srcScope, evaluateWriteScope);
    expect(amShell.blocked).toBe(true);
    expect(amShell.matchedRule).toBe('git_am_unparseable');

    const applyShell = detectShellMutationGuard('git apply patch.diff', 'scoped_shared', srcScope, evaluateWriteScope);
    expect(applyShell.blocked).toBe(true);
    expect(applyShell.matchedRule).toBe('git_apply_unparseable');

    for (const cmd of ['git apply --help', 'git apply -h']) {
      expect(detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope).blocked, cmd).toBe(false);
      expect(detectShellMutationGuard(cmd, 'scoped_shared', srcScope, evaluateWriteScope).blocked, cmd).toBe(false);
    }

    expect(detectDestructiveGitCommand('git apply patch.diff', 'isolated_worktree').blocked).toBe(false);
    expect(detectDestructiveGitCommand('git am patch.mbox', 'isolated_worktree').blocked).toBe(false);
  });
});
