/**
 * Pure Isomorphic Git Global-Flag Parser & Policy Evaluator (`collab-git-parser.ts`).
 * - Parses tokenized `git` invocations while skipping standard global flags before the subcommand
 * - Captures `-C` directory overrides for `git mv` / `git rm` writeScope resolution
 * - Evaluates `readonly`, `scoped_shared`, and `isolated_worktree` git safety rules
 * - Zero `node:*` or DOM imports; runs identically on server, web, and mobile-bridge.
 * Author: Tanner
 */
import type { ArbiterConflictCode, CollabDispatchMode } from '@osmat/protocol';
import type { ShellToken } from './collab-shell-windows.js';

export interface GitGuardResult {
  blocked: boolean;
  code?: ArbiterConflictCode;
  matchedRule?: string;
  reason?: string;
}

export interface ParsedGitInvocation {
  subcommand?: string;
  subcommandArgs: ShellToken[];
  cwdOverrides: ShellToken[];
  cwdOverrideInvalid: boolean;
  hasConfigOverride: boolean;
}

const GIT_VALUELESS_GLOBAL_FLAGS = new Set([
  '-p',
  '--paginate',
  '-P',
  '--no-pager',
  '--bare',
  '--no-optional-locks',
  '--no-replace-objects',
  '--literal-pathspecs',
  '--glob-pathspecs',
  '--noglob-pathspecs',
  '--icase-pathspecs',
  '--no-lazy-fetch',
  '--no-advice',
  '--exec-path',
  '--html-path',
  '--man-path',
  '--info-path',
  '-v',
  '--version',
  '-h',
  '--help',
]);

const GIT_VALUE_GLOBAL_FLAGS = new Set([
  '--namespace',
  '--super-prefix',
  '--attr-source',
]);

const READONLY_MUTATING_SUBCOMMANDS = new Set([
  'add',
  'commit',
  'push',
  'reset',
  'checkout',
  'switch',
  'restore',
  'clean',
  'stash',
  'merge',
  'rebase',
  'cherry-pick',
  'revert',
  'rm',
  'mv',
  'apply',
  'am',
  'pull',
  'tag',
  'update-ref',
]);

const SHARED_HISTORY_REWRITE_SUBCOMMANDS = new Set(['rebase', 'merge', 'pull', 'cherry-pick', 'am']);

const GIT_CONFIG_READONLY_ACTION_FLAGS = new Set([
  '--list',
  '-l',
  '--get',
  '--get-all',
  '--get-regexp',
  '--get-urlmatch',
  '--get-color',
  '--get-colorbool',
  '--help',
  '-h',
]);

const GIT_CONFIG_READONLY_VALUELESS_FLAGS = new Set([
  '--local',
  '--global',
  '--system',
  '--worktree',
  '--includes',
  '--no-includes',
  '--show-origin',
  '--show-scope',
  '--name-only',
  '--null',
  '-z',
  '--bool',
  '--int',
  '--bool-or-int',
  '--bool-or-str',
  '--path',
  '--expiry-date',
  '--no-type',
  '--all',
  '--regexp',
  '--fixed-value',
  '--quiet',
  '-q',
]);

const GIT_CONFIG_READONLY_VALUE_FLAGS = new Set([
  '-f',
  '--file',
  '--blob',
  '--type',
  '--default',
  '--value',
  '--url',
]);

const GIT_CONFIG_MUTATING_SUBCOMMANDS = new Set([
  'set',
  'unset',
  'edit',
  'rename-section',
  'remove-section',
]);

// `git commit` options that require a value (separate next token or attached via `=` / trailing short chars)
const COMMIT_REQUIRED_VALUE_LONG_FLAGS = new Set([
  '--message',
  '--file',
  '--reuse-message',
  '--reedit-message',
  '--fixup',
  '--squash',
  '--author',
  '--date',
  '--template',
  '--cleanup',
  '--trailer',
  '--unified',
  '--inter-hunk-context',
  '--pathspec-from-file',
]);

const COMMIT_REQUIRED_VALUE_SHORT_FLAGS = new Set(['m', 'F', 'C', 'c', 't', 'U']);

// `git commit` options whose value is optional and MUST be attached (`--opt=val` / `-Xval`), never a separate token
const COMMIT_OPTIONAL_ATTACHED_LONG_FLAGS = new Set(['--gpg-sign', '--untracked-files']);
const COMMIT_OPTIONAL_ATTACHED_SHORT_FLAGS = new Set(['S', 'u']);

// `git commit` known valueless short flags (excluding `-a`, which is blocked directly)
const COMMIT_VALUELESS_SHORT_FLAGS = new Set(['q', 'v', 's', 'e', 'i', 'p', 'o', 'n', 'z', 'h']);

// `git checkout` / `git switch` non-branch options that require a separate value (excludes optional `-t`/`--track`)
const CHECKOUT_REQUIRED_VALUE_FLAGS = new Set([
  '--conflict',
  '-U',
  '--unified',
  '--inter-hunk-context',
  '--pathspec-from-file',
]);

// `git branch` read-only query flags that consume a separate value token
const BRANCH_REQUIRED_VALUE_QUERY_FLAGS = new Set(['--sort', '--format']);
const BRANCH_OPTIONAL_VALUE_QUERY_FLAGS = new Set([
  '--contains',
  '--no-contains',
  '--merged',
  '--no-merged',
  '--points-at',
]);

function sliceAttachedToken(tok: ShellToken, start: number): ShellToken {
  const value = tok.value.slice(start);
  return {
    value,
    quoted: tok.quoted,
    dynamic: tok.dynamic || value.includes('$'),
    hasGlob: tok.hasGlob,
  };
}

function blockedGit(matchedRule: string, reason: string): GitGuardResult {
  return { blocked: true, code: 'DESTRUCTIVE_GIT_BLOCKED', matchedRule, reason };
}

export function parseGitInvocation(args: readonly ShellToken[]): ParsedGitInvocation {
  const cwdOverrides: ShellToken[] = [];
  let cwdOverrideInvalid = false;
  let hasConfigOverride = false;
  let i = 0;

  while (i < args.length) {
    const tok = args[i]!;
    const v = tok.value;
    if (!v.startsWith('-') || v === '-') break;
    if (v === '--') {
      i += 1;
      break;
    }
    if (v === '-C') {
      if (i + 1 < args.length) {
        cwdOverrides.push(args[i + 1]!);
        i += 2;
      } else {
        cwdOverrideInvalid = true;
        i += 1;
      }
      continue;
    }
    if (v.startsWith('-C') && v.length > 2) {
      cwdOverrides.push(sliceAttachedToken(tok, 2));
      i += 1;
      continue;
    }
    if (v === '--work-tree' || v === '--git-dir') {
      cwdOverrideInvalid = true;
      i += i + 1 < args.length ? 2 : 1;
      continue;
    }
    if (v.startsWith('--work-tree=') || v.startsWith('--git-dir=')) {
      cwdOverrideInvalid = true;
      i += 1;
      continue;
    }
    if (v === '-c' || v === '--config-env') {
      hasConfigOverride = true;
      i += i + 1 < args.length ? 2 : 1;
      continue;
    }
    if ((v.startsWith('-c') && v.length > 2) || v.startsWith('--config-env=')) {
      hasConfigOverride = true;
      i += 1;
      continue;
    }
    if (GIT_VALUE_GLOBAL_FLAGS.has(v)) {
      i += i + 1 < args.length ? 2 : 1;
      continue;
    }
    if (v.startsWith('--') && v.includes('=')) {
      i += 1;
      continue;
    }
    if (GIT_VALUELESS_GLOBAL_FLAGS.has(v)) {
      i += 1;
      continue;
    }
    // Skip any other single-token global option before the subcommand
    i += 1;
  }

  const subcommand = args[i]?.value.toLowerCase();
  return {
    ...(subcommand ? { subcommand } : {}),
    subcommandArgs: subcommand ? args.slice(i + 1) : [],
    cwdOverrides,
    cwdOverrideInvalid,
    hasConfigOverride,
  };
}

function hasBranchMutationFlag(args: readonly ShellToken[], mode: 'worktree_main' | 'readonly'): boolean {
  const isReadonly = mode === 'readonly';
  const shortRe = isReadonly ? /^-[a-zA-Z]*[dDmMcCfu][a-zA-Z]*$/ : /^-[a-zA-Z]*[dDmMCf][a-zA-Z]*$/;
  for (let i = 0; i < args.length; i += 1) {
    const v = args[i]!.value;
    if (v === '--') break;
    if (BRANCH_REQUIRED_VALUE_QUERY_FLAGS.has(v)) {
      if (i + 1 < args.length) i += 1;
      continue;
    }
    if (v === '--delete' || v === '--move' || v === '--force' || shortRe.test(v)) {
      return true;
    }
    if (
      isReadonly &&
      (v === '--copy' ||
        v === '--set-upstream-to' ||
        v.startsWith('--set-upstream-to=') ||
        v === '--unset-upstream' ||
        v === '--edit-description' ||
        v.startsWith('-u'))
    ) {
      return true;
    }
  }
  return false;
}

function hasPositionalBranchCreation(args: readonly ShellToken[]): boolean {
  let endOpts = false;
  let isListOrHelp = false;
  let hasPositional = false;
  for (let i = 0; i < args.length; i += 1) {
    const v = args[i]!.value;
    if (!endOpts && v === '--') {
      endOpts = true;
      continue;
    }
    if (!endOpts && v.startsWith('-') && v.length > 1) {
      if (v === '--list' || v === '--help' || /^-[a-zA-Z]*[lh][a-zA-Z]*$/.test(v)) {
        isListOrHelp = true;
      } else if (BRANCH_REQUIRED_VALUE_QUERY_FLAGS.has(v)) {
        if (i + 1 < args.length) i += 1;
      } else if (BRANCH_OPTIONAL_VALUE_QUERY_FLAGS.has(v)) {
        if (i + 1 < args.length && !args[i + 1]!.value.startsWith('-')) i += 1;
      }
      continue;
    }
    hasPositional = true;
  }
  return hasPositional && !isListOrHelp;
}

function isMainBranchRef(raw: string): boolean {
  const low = raw.toLowerCase();
  const normalized = low.startsWith('refs/heads/') ? low.slice('refs/heads/'.length) : low;
  return normalized === 'main' || normalized === 'master';
}

function hasMainRefspecDestination(token: string): boolean {
  const colonIdx = token.indexOf(':');
  if (colonIdx === -1) return false;
  return isMainBranchRef(token.slice(colonIdx + 1));
}

function hasRefspecDestination(token: string): boolean {
  const colonIdx = token.indexOf(':');
  if (colonIdx === -1) return false;
  const dst = token.slice(colonIdx + 1);
  return dst.length > 0 && !dst.startsWith('//');
}

function hasFetchRefspecTarget(args: readonly ShellToken[]): boolean {
  let endOpts = false;
  for (const tok of args) {
    const v = tok.value;
    if (!endOpts && v === '--') {
      endOpts = true;
      continue;
    }
    if (!endOpts && v.startsWith('-') && v.length > 1) {
      if (v === '--refmap' || v.startsWith('--refmap=')) return true;
      continue;
    }
    if (hasRefspecDestination(v)) return true;
  }
  return false;
}

function hasGitConfigMutation(args: readonly ShellToken[]): boolean {
  if (args.length === 0) return false;
  let hasReadOnlyAction = false;
  let endOpts = false;
  let positionalCount = 0;

  for (let i = 0; i < args.length; i += 1) {
    const v = args[i]!.value;
    if (!endOpts && v === '--') {
      endOpts = true;
      continue;
    }
    if (!endOpts && v.startsWith('-') && v.length > 1) {
      if (GIT_CONFIG_READONLY_ACTION_FLAGS.has(v)) {
        hasReadOnlyAction = true;
        continue;
      }
      if (GIT_CONFIG_READONLY_VALUELESS_FLAGS.has(v)) {
        continue;
      }
      if (GIT_CONFIG_READONLY_VALUE_FLAGS.has(v)) {
        if (i + 1 < args.length) i += 1;
        continue;
      }
      if (v.startsWith('--')) {
        const eqIdx = v.indexOf('=');
        if (eqIdx !== -1 && GIT_CONFIG_READONLY_VALUE_FLAGS.has(v.slice(0, eqIdx))) {
          continue;
        }
        return true;
      }
      if (v.startsWith('-f') && v.length > 2) {
        continue;
      }
      for (let j = 1; j < v.length; j += 1) {
        const ch = v[j]!;
        if (ch === 'l' || ch === 'h') {
          hasReadOnlyAction = true;
          continue;
        }
        if (ch === 'z' || ch === 'q') continue;
        return true;
      }
      continue;
    }

    if (positionalCount === 0 && !endOpts && !hasReadOnlyAction) {
      const firstPos = v.toLowerCase();
      if (firstPos === 'list' || firstPos === 'get') {
        hasReadOnlyAction = true;
        continue;
      }
      if (GIT_CONFIG_MUTATING_SUBCOMMANDS.has(firstPos)) {
        return true;
      }
    }
    positionalCount += 1;
  }

  if (hasReadOnlyAction) return false;
  return positionalCount !== 1;
}

function hasFetchMainRefspecTarget(args: readonly ShellToken[]): boolean {
  let endOpts = false;
  for (const tok of args) {
    const v = tok.value;
    if (!endOpts && v === '--') {
      endOpts = true;
      continue;
    }
    if (!endOpts && v.startsWith('-') && v.length > 1) {
      if (v.startsWith('--refmap=') && hasMainRefspecDestination(v.slice('--refmap='.length))) {
        return true;
      }
      continue;
    }
    if (hasMainRefspecDestination(v)) return true;
  }
  return false;
}

function hasSymbolicRefMutation(args: readonly ShellToken[]): boolean {
  let endOpts = false;
  let positionalCount = 0;
  for (let i = 0; i < args.length; i += 1) {
    const v = args[i]!.value;
    if (!endOpts && v === '--') {
      endOpts = true;
      continue;
    }
    if (!endOpts && v.startsWith('-') && v.length > 1) {
      if (v === '-d' || v === '--delete' || /^-[a-zA-Z]*d[a-zA-Z]*$/.test(v)) {
        return true;
      }
      if (v === '-m' && i + 1 < args.length) {
        i += 1;
      }
      continue;
    }
    positionalCount += 1;
    if (positionalCount >= 2) return true;
  }
  return false;
}

function hasMainBranchTarget(
  args: readonly ShellToken[],
  valueFlags: ReadonlySet<string>,
  stopAtDoubleDash = false,
): boolean {
  let endOpts = false;
  for (let i = 0; i < args.length; i += 1) {
    const v = args[i]!.value;
    if (!endOpts && v === '--') {
      if (stopAtDoubleDash) break;
      endOpts = true;
      continue;
    }
    if (!endOpts && v.startsWith('-') && v.length > 1) {
      if (valueFlags.has(v) && i + 1 < args.length) i += 1;
      continue;
    }
    if (isMainBranchRef(v)) return true;
  }
  return false;
}

function hasGitAddAll(args: readonly ShellToken[]): boolean {
  let endOpts = false;
  for (const tok of args) {
    const v = tok.value;
    if (!endOpts && v === '--') {
      endOpts = true;
      continue;
    }
    if (
      !endOpts &&
      (v === '-A' || v === '--all' || v === '-u' || v === '--update' || /^-[a-zA-Z]*[Au][a-zA-Z]*$/.test(v))
    ) {
      return true;
    }
    if (v === '.' || v === './' || v === ':/' || v === ':(top)' || v === ':(top)/') return true;
  }
  return false;
}

function hasGitCommitAll(args: readonly ShellToken[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const v = args[i]!.value;
    if (v === '--') break;
    if (!v.startsWith('-') || v === '-') continue;

    if (v.startsWith('--')) {
      if (v === '--all') return true;
      // Attached values (`--opt=val`), optional attached-only flags (`--gpg-sign`, `--untracked-files`),
      // and unknown long flags never consume the next token (fail-closed).
      if (v.includes('=') || COMMIT_OPTIONAL_ATTACHED_LONG_FLAGS.has(v)) continue;
      if (COMMIT_REQUIRED_VALUE_LONG_FLAGS.has(v)) {
        i += 1;
      }
      continue;
    }

    // Short option or combined short-option cluster (`-a`, `-am`, `-vS`, `-mfix`, `-Skey`, `-Xa`, etc.)
    let consumesNext = false;
    let sawUnknownShort = false;
    for (let j = 1; j < v.length; j += 1) {
      const ch = v[j]!;
      if (ch === 'a') return true;
      if (COMMIT_VALUELESS_SHORT_FLAGS.has(ch)) continue;
      if (COMMIT_REQUIRED_VALUE_SHORT_FLAGS.has(ch)) {
        // Consume the next token only when this required-value flag ends the cluster and no unknown flag preceded it.
        if (!sawUnknownShort && j === v.length - 1) {
          consumesNext = true;
        }
        if (!sawUnknownShort) break;
        continue;
      }
      if (COMMIT_OPTIONAL_ATTACHED_SHORT_FLAGS.has(ch)) {
        // Optional attached-only value (e.g. `-Skey`, `-uno`): never consumes the next token.
        if (!sawUnknownShort) break;
        continue;
      }
      // Unknown short flag: fail-closed (never swallow remaining chars or the next token as its value).
      sawUnknownShort = true;
    }
    if (consumesNext) {
      i += 1;
    }
  }
  return false;
}

function evaluateGitSubcommandPolicy(parsed: ParsedGitInvocation, mode: CollabDispatchMode): GitGuardResult {
  const sub = parsed.subcommand;
  if (!sub) return { blocked: false };
  const args = parsed.subcommandArgs;
  const firstArg = args[0]?.value.toLowerCase();

  if (mode === 'readonly') {
    if (sub === 'checkout' && firstArg === '--help') return { blocked: false };
    if (sub === 'stash' && (firstArg === 'list' || firstArg === 'show')) return { blocked: false };
    if (
      READONLY_MUTATING_SUBCOMMANDS.has(sub) ||
      (sub === 'config' && hasGitConfigMutation(args)) ||
      (sub === 'worktree' && firstArg !== 'list' && firstArg !== '--help' && firstArg !== '-h') ||
      (sub === 'fetch' && hasFetchRefspecTarget(args)) ||
      (sub === 'branch' && (hasBranchMutationFlag(args, 'readonly') || hasPositionalBranchCreation(args))) ||
      (sub === 'symbolic-ref' && hasSymbolicRefMutation(args))
    ) {
      return blockedGit('readonly_git_mutation', 'This agent is running in readonly mode; mutating git commands are blocked.');
    }
    return { blocked: false };
  }

  if (sub === 'config' && hasGitConfigMutation(args)) {
    return blockedGit(
      'git_config_mutation',
      'Mutating git config is forbidden in collaborative modes because it can persist hooks, aliases, or repository settings across agents.',
    );
  }
  if (sub === 'worktree' && firstArg !== 'list' && firstArg !== '--help' && firstArg !== '-h') {
    return blockedGit(
      'git_worktree_mutation',
      'Mutating git worktree commands are forbidden in collaborative modes; use Osmat-managed worktree slots instead.',
    );
  }

  if (mode === 'scoped_shared') {
    if (sub === 'reset') {
      return blockedGit(
        'git_reset',
        'git reset is forbidden in shared working-tree mode because it rewinds or discards sibling agents\' edits.',
      );
    }
    if (sub === 'checkout' && firstArg !== '--help') {
      return blockedGit(
        'git_checkout_discard_or_switch',
        'git checkout is forbidden in shared working-tree mode because it overwrites files or switches branches under active agents.',
      );
    }
    if (sub === 'switch') {
      return blockedGit('git_switch', 'git switch is forbidden in shared working-tree mode; use an isolated worktree slot instead.');
    }
    if (sub === 'restore') {
      return blockedGit(
        'git_restore',
        'git restore is forbidden in shared working-tree mode because it can revert sibling agents\' uncommitted changes.',
      );
    }
    if (sub === 'stash' && firstArg !== 'list' && firstArg !== 'show') {
      return blockedGit('git_stash', 'git stash mutates the entire working tree and would wipe other parallel agents\' changes.');
    }
    if (sub === 'clean') {
      return blockedGit('git_clean', 'git clean deletes untracked files created by concurrent agents.');
    }
    if (sub === 'add' && hasGitAddAll(args)) {
      return blockedGit(
        'git_add_all',
        'git add -A / -u / . / :/ stages unrelated edits from other agents; stage only your own modified file paths.',
      );
    }
    if (sub === 'commit' && hasGitCommitAll(args)) {
      return blockedGit(
        'git_commit_all',
        'git commit -a/--all commits sibling agents\' uncommitted changes; stage only owned paths.',
      );
    }
    if (SHARED_HISTORY_REWRITE_SUBCOMMANDS.has(sub)) {
      return blockedGit(
        'git_history_rewrite',
        'git rebase/merge/pull/cherry-pick/am is forbidden while multiple agents share one working tree; use Osmat Merge Queue.',
      );
    }
    if (sub === 'apply' && firstArg !== '--help' && firstArg !== '-h') {
      return blockedGit(
        'git_apply',
        'git apply is forbidden in shared working-tree mode because it can modify arbitrary files outside your write scope.',
      );
    }
    if (sub === 'fetch' && hasFetchRefspecTarget(args)) {
      return blockedGit(
        'git_fetch_refspec',
        'Updating local refs via git fetch refspecs or --refmap is forbidden in shared working-tree mode.',
      );
    }
    if (sub === 'update-ref') {
      return blockedGit(
        'git_update_ref',
        'git update-ref is forbidden in shared working-tree mode because it can rewrite refs or HEAD under active agents.',
      );
    }
    if (sub === 'symbolic-ref' && hasSymbolicRefMutation(args)) {
      return blockedGit(
        'git_symbolic_ref',
        'Mutating git symbolic-ref is forbidden in shared working-tree mode because it can repoint or delete HEAD/refs under active agents.',
      );
    }
    if (sub === 'branch' && (hasBranchMutationFlag(args, 'readonly') || hasPositionalBranchCreation(args))) {
      return blockedGit(
        'git_branch_mutation',
        'Mutating or creating branches via git branch is forbidden in shared working-tree mode; use an isolated worktree slot instead.',
      );
    }
    return { blocked: false };
  }

  // isolated_worktree mode
  if (sub === 'push') {
    return blockedGit(
      'git_push_from_slot',
      'Worktree slot workers may not push directly; finish changes and submit via Osmat sequential Merge Queue.',
    );
  }
  if ((sub === 'checkout' || sub === 'switch') && hasMainBranchTarget(args, CHECKOUT_REQUIRED_VALUE_FLAGS, sub === 'checkout')) {
    return blockedGit(
      'git_switch_main_from_slot',
      'Worktree slot workers must remain on their isolated slot branch instead of switching to main/master.',
    );
  }
  if (sub === 'branch' && hasBranchMutationFlag(args, 'worktree_main') && hasMainBranchTarget(args, new Set(), false)) {
    return blockedGit(
      'git_delete_main_branch',
      'Deleting, renaming, or force-updating main/master from a worktree slot is forbidden.',
    );
  }
  if (sub === 'update-ref') {
    return blockedGit(
      'git_update_ref_from_slot',
      'git update-ref is forbidden from a worktree slot because it can rewrite refs/heads/main or shared refs directly.',
    );
  }
  if (sub === 'symbolic-ref' && hasSymbolicRefMutation(args)) {
    return blockedGit(
      'git_symbolic_ref_from_slot',
      'Mutating git symbolic-ref is forbidden from a worktree slot because it can repoint HEAD or shared refs.',
    );
  }
  if (sub === 'fetch' && hasFetchMainRefspecTarget(args)) {
    return blockedGit(
      'git_fetch_main_from_slot',
      'Updating main/master via git fetch refspecs from a worktree slot is forbidden.',
    );
  }
  return { blocked: false };
}

export function evaluateGitCommandPolicy(parsed: ParsedGitInvocation, mode: CollabDispatchMode): GitGuardResult {
  const subcommandResult = evaluateGitSubcommandPolicy(parsed, mode);
  if (subcommandResult.blocked) return subcommandResult;
  if (parsed.hasConfigOverride) {
    return blockedGit(
      'git_config_override',
      'git -c and --config-env config overrides are blocked in collaborative modes because they can execute arbitrary commands via aliases, hooks, or external helpers.',
    );
  }
  return { blocked: false };
}
