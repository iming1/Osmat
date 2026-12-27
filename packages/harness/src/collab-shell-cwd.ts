/**
 * Pure Isomorphic Shell CWD & Directory-Stack Tracker (`collab-shell-cwd.ts`).
 * - Tracks `cwdState`, `dirStack`, conditional-list flags, and subshell frames across shell segments
 * - Propagates or invalidates CWD state across in-process `eval`, `source`, and `.` executions fail-closed
 * - Zero `node:*` or DOM imports; runs identically on server, web, and mobile-bridge.
 * Author: Tanner
 */
import {
  applyCwdTarget,
  normalizeInitialCwd,
  type CwdState,
  type ParsedSegment,
} from './collab-shell-tokenizer.js';
import {
  extractWindowsCdTarget,
  isWindowsCdCommand,
  type ShellToken,
} from './collab-shell-windows.js';

export interface ShellCwdFrame {
  cwdState: CwdState;
  dirStack: CwdState[];
  cwdChangedInList: boolean;
  cwdConditional: boolean;
  cwdChanged: boolean;
}

export interface ShellCwdTracker {
  cwdState: CwdState;
  dirStack: CwdState[];
  cwdChangedInList: boolean;
  cwdConditional: boolean;
  cwdChanged: boolean;
  subshellStack: ShellCwdFrame[];
}

export function createCwdTracker(initialCwd?: string, initialDirStack: readonly CwdState[] = []): ShellCwdTracker {
  return {
    cwdState: normalizeInitialCwd(initialCwd),
    dirStack: initialDirStack.map((entry) => ({ ...entry })),
    cwdChangedInList: false,
    cwdConditional: false,
    cwdChanged: false,
    subshellStack: [],
  };
}

export function createChildCwdTracker(cwdState: CwdState, dirStack: readonly CwdState[] = []): ShellCwdTracker {
  return {
    cwdState: { ...cwdState },
    dirStack: dirStack.map((entry) => ({ ...entry })),
    cwdChangedInList: false,
    cwdConditional: false,
    cwdChanged: false,
    subshellStack: [],
  };
}

export function invalidateCwdTracker(tracker: ShellCwdTracker, markChanged = true): void {
  tracker.cwdState = { prefix: '', invalid: true };
  tracker.dirStack = [];
  if (markChanged) {
    tracker.cwdChanged = true;
  }
}

export function isPipedOrBackgrounded(seg: ParsedSegment): boolean {
  return seg.prevOp === '|' || seg.nextOp === '|' || seg.nextOp === '&';
}

export function advanceSegmentCwd(tracker: ShellCwdTracker, seg: ParsedSegment): void {
  for (let e = 0; e < seg.subshellExits; e += 1) {
    const parent = tracker.subshellStack.pop();
    if (parent) {
      tracker.cwdState = parent.cwdState;
      tracker.dirStack = parent.dirStack;
      tracker.cwdChangedInList = parent.cwdChangedInList;
      tracker.cwdConditional = parent.cwdConditional;
      tracker.cwdChanged = parent.cwdChanged;
    } else {
      invalidateCwdTracker(tracker);
      tracker.cwdChangedInList = false;
      tracker.cwdConditional = false;
    }
  }

  if (seg.prevOp === '||') {
    if (tracker.cwdChangedInList) {
      invalidateCwdTracker(tracker);
    }
  } else if (seg.prevOp === ';') {
    if (tracker.cwdConditional) {
      invalidateCwdTracker(tracker);
    }
    tracker.cwdChangedInList = false;
    tracker.cwdConditional = false;
  }

  for (let n = 0; n < seg.subshellEnters; n += 1) {
    tracker.subshellStack.push({
      cwdState: { ...tracker.cwdState },
      dirStack: tracker.dirStack.map((entry) => ({ ...entry })),
      cwdChangedInList: tracker.cwdChangedInList,
      cwdConditional: tracker.cwdConditional,
      cwdChanged: tracker.cwdChanged,
    });
    tracker.cwdChangedInList = false;
    tracker.cwdConditional = false;
  }
}

export function applyDirectCwdBuiltin(
  tracker: ShellCwdTracker,
  seg: ParsedSegment,
  cmd: string,
  args: ShellToken[],
): boolean {
  const isPopd = cmd === 'popd' || cmd === 'pop-location';
  const isPushd = cmd === 'pushd' || cmd === 'push-location';
  if (cmd !== 'cd' && !isWindowsCdCommand(cmd) && !isPopd) return false;

  if (isPipedOrBackgrounded(seg)) {
    invalidateCwdTracker(tracker);
    return true;
  }
  tracker.cwdChanged = true;
  tracker.cwdChangedInList = true;
  if (seg.prevOp === '&&' || seg.prevOp === '||') {
    tracker.cwdConditional = true;
  }
  if (isPopd) {
    if (args.length === 0 && tracker.dirStack.length > 0) {
      tracker.cwdState = tracker.dirStack.pop()!;
    } else {
      invalidateCwdTracker(tracker);
    }
    return true;
  }
  if (isPushd) {
    tracker.dirStack.push({ ...tracker.cwdState });
  }
  const target = extractWindowsCdTarget(cmd, args);
  tracker.cwdState = applyCwdTarget(tracker.cwdState, target);
  return true;
}

export function mergeInProcessCwdTracker(
  tracker: ShellCwdTracker,
  seg: ParsedSegment,
  child: ShellCwdTracker,
): void {
  if (!child.cwdChanged) return;
  if (isPipedOrBackgrounded(seg) || seg.prevOp === '||') {
    invalidateCwdTracker(tracker);
    tracker.cwdChangedInList = true;
    return;
  }
  tracker.cwdState = { ...child.cwdState };
  tracker.dirStack = child.dirStack.map((entry) => ({ ...entry }));
  tracker.cwdChanged = true;
  tracker.cwdChangedInList = true;
  if (seg.prevOp === '&&' || child.cwdConditional) {
    tracker.cwdConditional = true;
  }
}
