/**
 * Unit tests for Git command policy hardening in `collab-git-parser.ts`.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import { detectDestructiveGitCommand } from '../src/collab-guards.js';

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
