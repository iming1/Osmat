import { describe, expect, it } from 'vitest';
import {
  foldRemoteEvents,
  type RemoteEventEnvelope,
} from '../src/lib/agenthubRemoteClient';
import {
  mergeHistoryWithLiveEvents,
  mergeStreamFrames,
  type readRemoteHistory,
} from '../src/state/agentHubHistory';
import {
  confirmedMessageIndex,
  missingStreamContent,
} from '../src/state/agentHubSnapshotGuard';
import type { CachedRemoteSessionEntry } from '../src/state/agentHubPreload';

type HistoryReadResult = NonNullable<Awaited<ReturnType<typeof readRemoteHistory>>>;

const RUNNER_ID = 'desk-1';
const HUB_SESSION_ID = 'hub-stream-tail';

function makeSnapshot(
  cursor: number,
  items: Array<Record<string, unknown>>,
): RemoteEventEnvelope {
  return {
    cursor,
    runner_id: RUNNER_ID,
    payload: {
      type: 'event',
      event: {
        kind: 'history/snapshot',
        hub_session_id: HUB_SESSION_ID,
        raw: { params: { items } },
      },
    },
  };
}

function makeEvent(
  cursor: number,
  kind: string,
  params: Record<string, unknown>,
): RemoteEventEnvelope {
  return {
    cursor,
    runner_id: RUNNER_ID,
    payload: {
      type: 'event',
      event: {
        kind,
        hub_session_id: HUB_SESSION_ID,
        raw: { params },
      },
    },
  };
}

function makeCached(
  events: RemoteEventEnvelope[],
  cursor: number,
  direct = false,
): CachedRemoteSessionEntry {
  return {
    events,
    direct,
    cursor,
    commands: [],
    fetchedAt: 1_000,
    cursorMeta: {
      cursor,
      lastPolledGlobalCursor: cursor,
      replayEpoch: 'epoch-1',
    },
  };
}

function makeHistoryResult(
  events: RemoteEventEnvelope[],
  cursor: number,
  direct = false,
): HistoryReadResult {
  return {
    detail: {
      provider: 'claude',
      cursor,
      replay_epoch: 'epoch-1',
      commands: [],
      resume: { transcript: cursor, approvals: null },
      binding: null,
    },
    events,
    truncatedReset: false,
    direct,
    commands: [],
    cursorMeta: {
      cursor,
      lastPolledGlobalCursor: cursor,
      replayEpoch: 'epoch-1',
    },
  };
}

function percentile(values: readonly number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[idx]!;
}

describe('agentHubSnapshotGuard streaming-tail and itemless delta guards', () => {
  it('R3a: rejects turnless lagging snapshots that add only a user or tool item during active agentMessage deltas', () => {
    const baseItems = [
      { kind: 'message', role: 'user', text: 'u1' },
      { kind: 'message', role: 'assistant', text: 'a1' },
    ];
    const base = makeSnapshot(10, baseItems);
    const completedUser = makeEvent(11, 'item/completed', {
      item: { type: 'userMessage', text: 'u2' },
    });
    const completedTool = makeEvent(11, 'item/completed', {
      item: { type: 'commandExecution', command: 'ls' },
    });
    const deltaNoId = makeEvent(12, 'item/agentMessage/delta', {
      delta: 'Live streaming reply',
    });
    const deltaWithId = makeEvent(12, 'item/agentMessage/delta', {
      itemId: 'a2',
      delta: 'Live streaming reply',
    });

    const laggingUserSnap = makeSnapshot(13, [
      ...baseItems,
      { kind: 'message', role: 'user', text: 'u2' },
    ]);
    const laggingToolSnap = makeSnapshot(13, [
      ...baseItems,
      { kind: 'message', role: 'user', text: 'u2' },
      { kind: 'tool', label: 'bash', command: 'ls', status: 'completed', output: 'file.ts' },
    ]);

    // Turnless snapshot adding only user message must not erase active assistant delta
    expect(missingStreamContent([base, completedUser, deltaNoId], laggingUserSnap)).toBe(true);
    expect(missingStreamContent([base, completedUser, deltaWithId], laggingUserSnap)).toBe(true);

    // Turnless snapshot adding only tool item must not erase active assistant delta
    expect(missingStreamContent([base, completedTool, deltaNoId], laggingToolSnap)).toBe(true);
    expect(missingStreamContent([base, completedTool, deltaWithId], laggingToolSnap)).toBe(true);
    expect(missingStreamContent([base, deltaNoId], laggingToolSnap)).toBe(true);

    // HTTP refresh and SSE replay paths must both preserve live streaming reply
    const live = [base, completedUser, deltaNoId];
    const cached = makeCached([base], 10);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([laggingUserSnap], 13), cached, live)).toBeNull();
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([laggingToolSnap], 13), cached, live)).toBeNull();

    const sseMerged = mergeStreamFrames(cached, live, [laggingUserSnap, laggingToolSnap]);
    expect(sseMerged).toEqual(live);
    const sseMergedWithId = mergeStreamFrames(cached, [base, completedUser, deltaWithId], [laggingUserSnap, laggingToolSnap]);
    expect(sseMergedWithId).toEqual([base, completedUser, deltaWithId]);
    const folded = foldRemoteEvents(sseMergedWithId, HUB_SESSION_ID).items;
    expect(folded.some((item) => item.kind === 'assistant' && item.text.includes('Live streaming reply'))).toBe(true);

    // Positive: snapshot confirming the new assistant reply is accepted
    const confirmedSnap = makeSnapshot(14, [
      ...baseItems,
      { kind: 'message', role: 'user', text: 'u2' },
      { kind: 'message', role: 'assistant', id: 'a2', text: 'Live streaming reply complete' },
    ]);
    expect(missingStreamContent([base, completedUser, deltaNoId], confirmedSnap)).toBe(false);
    expect(missingStreamContent([base, completedUser, deltaWithId], confirmedSnap)).toBe(false);
  });

  it('R3b: prevents a later confirmed tool completion from confirming or slicing past an earlier itemless agentMessage delta', () => {
    const baseItems = [
      { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'Question 1' },
      { kind: 'message', role: 'assistant', id: 'a1', turn_id: 't1', text: 'Answer 1', phase: 'final_answer' },
    ];
    const base = makeSnapshot(10, baseItems);
    const itemlessDelta = makeEvent(11, 'item/agentMessage/delta', {
      turnId: 't2',
      delta: 'Checking files before answering...',
    });
    const toolCompleted = makeEvent(12, 'item/completed', {
      turnId: 't2',
      item: { type: 'commandExecution', id: 'tool-1', command: 'ls', status: 'completed' },
    });

    const toolOnlyItems = [
      ...baseItems,
      { kind: 'tool', id: 'tool-1', turn_id: 't2', command: 'ls', status: 'completed', output: 'index.ts' },
    ];
    const toolOnlySnap = makeSnapshot(0, toolOnlyItems);

    // Warm guard: tool-only snapshot must NOT confirm the earlier itemless assistant delta
    expect(missingStreamContent([base, itemlessDelta, toolCompleted], toolOnlySnap)).toBe(true);

    // Cold local-direct slice: confirmedMessageIndex must stop before the unconfirmed itemless delta
    const coldLive = [itemlessDelta, toolCompleted];
    expect(confirmedMessageIndex(coldLive, toolOnlyItems)).toBe(-1);

    const coldMerged = mergeHistoryWithLiveEvents(
      makeHistoryResult([toolOnlySnap], 0, true),
      null,
      coldLive,
    );
    expect(coldMerged).toEqual([toolOnlySnap, itemlessDelta, toolCompleted]);

    // Positive 1: same-turn assistant text progression confirms the itemless delta
    const assistantConfirmedItems = [
      ...toolOnlyItems,
      { kind: 'message', role: 'assistant', id: 'a2', turn_id: 't2', text: 'Checking files before answering... Done.' },
    ];
    expect(missingStreamContent([base, itemlessDelta, toolCompleted], makeSnapshot(13, assistantConfirmedItems))).toBe(false);

    // Positive 2: same-turn confirmed assistant item/completed confirms the earlier itemless delta in confirmedMessageIndex
    const assistantCompleted = makeEvent(13, 'item/completed', {
      turnId: 't2',
      item: { type: 'agentMessage', id: 'a2', text: 'Checking files before answering... Done.' },
    });
    expect(confirmedMessageIndex([itemlessDelta, toolCompleted, assistantCompleted], assistantConfirmedItems)).toBe(2);

    // Positive 3: snapshot advancing to a strictly newer turn t3 confirms t2 itemless delta
    const newerTurnItems = [
      ...toolOnlyItems,
      { kind: 'message', role: 'user', id: 'u3', turn_id: 't3', text: 'Question 3' },
      { kind: 'message', role: 'assistant', id: 'a3', turn_id: 't3', text: 'Answer 3' },
    ];
    expect(missingStreamContent([base, itemlessDelta, toolCompleted], makeSnapshot(14, newerTurnItems))).toBe(false);
    const newerTurnCompleted = makeEvent(14, 'item/completed', {
      turnId: 't3',
      item: { type: 'agentMessage', id: 'a3', text: 'Answer 3' },
    });
    expect(confirmedMessageIndex([itemlessDelta, toolCompleted, newerTurnCompleted], newerTurnItems)).toBe(2);
  });

  it('preserves non-transcript frame skipping, itemless tool delta confirmation, and gateway-trimmed tool handling', () => {
    const baseItems = [
      { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'Q1' },
      { kind: 'message', role: 'assistant', id: 'a1', turn_id: 't1', text: 'A1' },
    ];
    const base = makeSnapshot(10, baseItems);

    // 1. Non-transcript frames (turn/started, status) never stall prefix confirmation
    const turnStarted = makeEvent(11, 'turn/started', { turn: { id: 't2' } });
    const toolDone = makeEvent(12, 'item/completed', {
      turnId: 't2',
      item: { type: 'commandExecution', id: 'tool-1', command: 'pwd', status: 'completed' },
    });
    const afterTool = [
      ...baseItems,
      { kind: 'tool', id: 'tool-1', turn_id: 't2', command: 'pwd', status: 'completed', output: '/work' },
    ];
    expect(confirmedMessageIndex([turnStarted, toolDone], afterTool)).toBe(1);
    expect(missingStreamContent([base, turnStarted, toolDone], makeSnapshot(13, afterTool))).toBe(false);

    // 2. Itemless tool delta IS confirmed by a same-turn tool completion
    const itemlessToolDelta = makeEvent(11, 'item/commandExecution/outputDelta', {
      turnId: 't2',
      delta: '/work\n',
    });
    expect(confirmedMessageIndex([itemlessToolDelta, toolDone], afterTool)).toBe(1);
    expect(missingStreamContent([base, itemlessToolDelta, toolDone], makeSnapshot(13, afterTool))).toBe(false);

    // 3. Gateway-trimmed tool (output: "") still accepts same-turn progression when no itemless assistant delta is missing
    const trimmedBefore = [
      ...baseItems,
      { kind: 'tool', id: 'tool-1', turn_id: 't2', command: 'pwd', status: 'running', output: '' },
    ];
    const trimmedAfter = [
      ...baseItems,
      { kind: 'tool', id: 'tool-1', turn_id: 't2', command: 'pwd', status: 'completed', output: '' },
    ];
    const trimmedToolDelta = makeEvent(11, 'item/commandExecution/outputDelta', {
      turnId: 't2',
      itemId: 'tool-1',
      delta: 'line 1',
    });
    expect(missingStreamContent([makeSnapshot(10, trimmedBefore), trimmedToolDelta], makeSnapshot(12, trimmedAfter))).toBe(false);

    // 4. Gateway-trimmed tool paired with an itemless assistant delta still requires assistant text progression
    const itemlessAssistantDelta = makeEvent(12, 'item/agentMessage/delta', {
      turnId: 't2',
      delta: 'Still streaming answer',
    });
    expect(
      missingStreamContent(
        [makeSnapshot(10, trimmedBefore), trimmedToolDelta, itemlessAssistantDelta],
        makeSnapshot(13, trimmedAfter),
      ),
    ).toBe(true);
    expect(
      missingStreamContent(
        [makeSnapshot(10, trimmedBefore), trimmedToolDelta, itemlessAssistantDelta],
        makeSnapshot(14, [
          ...trimmedAfter,
          { kind: 'message', role: 'assistant', id: 'a2', turn_id: 't2', text: 'Still streaming answer done' },
        ]),
      ),
    ).toBe(false);
  });

  it('maintains 0/50 R3a erased replies, 0/50 R3b falsely confirmed itemless deltas, and 0/50 dropped cold-slice deltas across N=50 runs', () => {
    const N = 50;
    let r3aErased = 0;
    let r3bFalselyConfirmed = 0;
    let r3bColdDropped = 0;
    const r3aLatenciesMs: number[] = [];
    const r3bLatenciesMs: number[] = [];

    for (let i = 0; i < N; i++) {
      // R3a: turnless lagging snapshot with new user or tool item during active agentMessage delta
      const baseItems = [
        { kind: 'message', role: 'user', text: `u1-${i}` },
        { kind: 'message', role: 'assistant', text: `a1-${i}` },
      ];
      const base = makeSnapshot(10, baseItems);
      const liveR3a = i % 2 === 0
        ? [
          base,
          makeEvent(11, 'item/completed', { item: { type: 'userMessage', text: `u2-${i}` } }),
          makeEvent(12, 'item/agentMessage/delta', { delta: `Streaming reply ${i}` }),
        ]
        : [
          base,
          makeEvent(11, 'item/completed', { item: { type: 'commandExecution', command: `cmd-${i}` } }),
          makeEvent(12, 'item/agentMessage/delta', { delta: `Streaming reply ${i}` }),
        ];
      const laggingSnapR3a = i % 2 === 0
        ? makeSnapshot(13, [...baseItems, { kind: 'message', role: 'user', text: `u2-${i}` }])
        : makeSnapshot(13, [...baseItems, { kind: 'tool', label: 'bash', command: `cmd-${i}`, status: 'completed', output: 'ok' }]);

      const t0 = performance.now();
      const rejectedR3a = missingStreamContent(liveR3a, laggingSnapR3a);
      r3aLatenciesMs.push(performance.now() - t0);
      if (!rejectedR3a) r3aErased++;

      // R3b: itemless agentMessage delta followed by confirmed tool item/completed in same turn
      const baseTurnItems = [
        { kind: 'message', role: 'user', id: `u1-${i}`, turn_id: `t1-${i}`, text: `Q1-${i}` },
        { kind: 'message', role: 'assistant', id: `a1-${i}`, turn_id: `t1-${i}`, text: `A1-${i}` },
      ];
      const baseTurnSnap = makeSnapshot(10, baseTurnItems);
      const itemlessDelta = makeEvent(11, 'item/agentMessage/delta', {
        turnId: `t2-${i}`,
        delta: `Turn 2 live delta ${i}`,
      });
      const toolDone = makeEvent(12, 'item/completed', {
        turnId: `t2-${i}`,
        item: { type: 'commandExecution', id: `tool-${i}`, command: 'ls', status: 'completed' },
      });
      const toolOnlyItems = [
        ...baseTurnItems,
        { kind: 'tool', id: `tool-${i}`, turn_id: `t2-${i}`, command: 'ls', status: 'completed', output: 'out' },
      ];
      const toolOnlySnap = makeSnapshot(0, toolOnlyItems);

      const t1 = performance.now();
      const rejectedR3b = missingStreamContent([baseTurnSnap, itemlessDelta, toolDone], toolOnlySnap);
      const through = confirmedMessageIndex([itemlessDelta, toolDone], toolOnlyItems);
      r3bLatenciesMs.push(performance.now() - t1);
      if (!rejectedR3b) r3bFalselyConfirmed++;
      if (through >= 0) r3bColdDropped++;
    }

    expect(r3aErased).toBe(0);
    expect(r3bFalselyConfirmed).toBe(0);
    expect(r3bColdDropped).toBe(0);
    expect(percentile(r3aLatenciesMs, 0.5)).toBeLessThan(1);
    expect(percentile(r3aLatenciesMs, 0.95)).toBeLessThan(5);
    expect(percentile(r3bLatenciesMs, 0.5)).toBeLessThan(1);
    expect(percentile(r3bLatenciesMs, 0.95)).toBeLessThan(5);
  });

  it('guards both empty-output running tool snapshots (#1039) and itemless assistant deltas (#1081) together on turn-id and turnless baselines', () => {
    // 1. Turn-id baseline: running tool with live outputDelta + itemless assistant delta in same turn
    const baseTurnItems = [
      { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'Run build' },
      { kind: 'message', role: 'assistant', id: 'a1', turn_id: 't1', text: 'Starting' },
    ];
    const baseTurn = makeSnapshot(30, baseTurnItems);
    const liveTurn = [
      baseTurn,
      makeEvent(31, 'item/commandExecution/outputDelta', {
        turnId: 't2',
        itemId: 'tool-run',
        delta: 'compiling packages...\n',
      }),
      makeEvent(32, 'item/agentMessage/delta', {
        turnId: 't2',
        delta: 'Build is running...',
      }),
    ];

    // Snapshot with assistant text but empty running tool must be rejected (#1039 preserved)
    const emptyToolWithAssistant = makeSnapshot(33, [
      ...baseTurnItems,
      { kind: 'tool', id: 'tool-run', turn_id: 't2', label: 'Bash', command: 'npm run build', status: 'running', output: '' },
      { kind: 'message', role: 'assistant', id: 'a2', turn_id: 't2', text: 'Build is running...' },
    ]);
    expect(missingStreamContent(liveTurn, emptyToolWithAssistant)).toBe(true);

    // Snapshot with non-empty running tool output but missing itemless assistant text must be rejected (#1081 preserved)
    const toolOutputWithoutAssistant = makeSnapshot(34, [
      ...baseTurnItems,
      { kind: 'tool', id: 'tool-run', turn_id: 't2', label: 'Bash', command: 'npm run build', status: 'running', output: 'compiling packages...\n' },
    ]);
    expect(missingStreamContent(liveTurn, toolOutputWithoutAssistant)).toBe(true);

    // Snapshot confirming both non-empty running tool output and assistant text is accepted
    const bothConfirmed = makeSnapshot(35, [
      ...baseTurnItems,
      { kind: 'tool', id: 'tool-run', turn_id: 't2', label: 'Bash', command: 'npm run build', status: 'running', output: 'compiling packages...\n' },
      { kind: 'message', role: 'assistant', id: 'a2', turn_id: 't2', text: 'Build is running...' },
    ]);
    expect(missingStreamContent(liveTurn, bothConfirmed)).toBe(false);

    // 2. Turnless baseline: running tool outputDelta + itemless assistant delta without turnId
    const baseTurnlessItems = [
      { kind: 'message', role: 'user', text: 'Run build' },
      { kind: 'message', role: 'assistant', text: 'Starting' },
    ];
    const baseTurnless = makeSnapshot(40, baseTurnlessItems);
    const liveTurnless = [
      baseTurnless,
      makeEvent(41, 'item/commandExecution/outputDelta', {
        itemId: 'tool-run',
        delta: 'compiling packages...\n',
      }),
      makeEvent(42, 'item/agentMessage/delta', {
        delta: 'Build is running...',
      }),
    ];

    expect(
      missingStreamContent(
        liveTurnless,
        makeSnapshot(43, [
          ...baseTurnlessItems,
          { kind: 'tool', id: 'tool-run', label: 'Bash', status: 'running', output: '' },
          { kind: 'message', role: 'assistant', text: 'Build is running...' },
        ]),
      ),
    ).toBe(true);
    expect(
      missingStreamContent(
        liveTurnless,
        makeSnapshot(44, [
          ...baseTurnlessItems,
          { kind: 'tool', id: 'tool-run', label: 'Bash', status: 'running', output: 'compiling packages...\n' },
        ]),
      ),
    ).toBe(true);
    expect(
      missingStreamContent(
        liveTurnless,
        makeSnapshot(45, [
          ...baseTurnlessItems,
          { kind: 'tool', id: 'tool-run', label: 'Bash', status: 'running', output: 'compiling packages...\n' },
          { kind: 'message', role: 'assistant', text: 'Build is running...' },
        ]),
      ),
    ).toBe(false);
  });
});
