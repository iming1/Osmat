/**
 * Behavioral regression tests for completed userMessage item.content extraction
 * in agentHubSnapshotGuard (single-part/multi-part arrays, normalized rollout IDs,
 * image-only content arrays, interrupt context suppression, and direct-mode merge).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import type { RemoteEventEnvelope, RemoteSessionDetail } from '../src/lib/agenthubRemoteClient';
import { mergeHistoryWithLiveEvents } from '../src/state/agentHubHistory';
import type { CachedRemoteSessionEntry } from '../src/state/agentHubPreload';
import {
  confirmedMessageIndex,
  hasLoadedSnapshot,
  hasTranscriptContent,
  missingStreamContent,
} from '../src/state/agentHubSnapshotGuard';

const RUNNER_ID = 'desk-codex';
const HUB_ID = 'hub-codex-usermessage';

function makeSnapshot(cursor: number, items: Array<Record<string, unknown>>): RemoteEventEnvelope {
  return {
    cursor,
    runner_id: RUNNER_ID,
    payload: {
      type: 'event',
      event: {
        kind: 'history/snapshot',
        hub_session_id: HUB_ID,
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
        hub_session_id: HUB_ID,
        raw: { params },
      },
    },
  };
}

function makeCached(events: RemoteEventEnvelope[], cursor: number, direct = true): CachedRemoteSessionEntry {
  return {
    events,
    cursor,
    commands: [],
    fetchedAt: 1,
    direct,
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
  options: { direct?: boolean; detail?: RemoteSessionDetail | null } = {},
) {
  return {
    detail: options.detail ?? null,
    events,
    truncatedReset: false,
    direct: options.direct ?? true,
    commands: [],
    cursorMeta: {
      cursor,
      lastPolledGlobalCursor: cursor,
      replayEpoch: 'epoch-1',
    },
  };
}

describe('Snapshot guard userMessage item.content extraction', () => {
  it('confirms single-part userMessage content array when rollout snapshot normalizes item ID', () => {
    const baseItems = [
      { kind: 'message', role: 'user', id: 'user:t1', turn_id: 't1', text: 'First prompt' },
      { kind: 'message', role: 'assistant', id: 'asst:t1', turn_id: 't1', text: 'First reply', phase: 'final_answer' },
    ];
    const baseSnapshot = makeSnapshot(0, baseItems);
    const liveTail = [
      makeEvent(1, 'turn/started', { turn: { id: 't2' } }),
      makeEvent(2, 'item/completed', {
        turnId: 't2',
        item: {
          type: 'userMessage',
          id: 'native-u2',
          content: [{ type: 'input_text', text: 'Run targeted tests' }],
        },
      }),
      makeEvent(3, 'item/completed', {
        turnId: 't2',
        item: { type: 'agentMessage', id: 'native-a2', text: 'All tests passed.', phase: 'final_answer' },
      }),
      makeEvent(4, 'turn/completed', { turn: { id: 't2' } }),
    ];
    const live = [baseSnapshot, ...liveTail];
    const cached = makeCached(live, 4, true);

    const rolloutItems = [
      ...baseItems,
      { kind: 'message', role: 'user', id: 'user:t2', turn_id: 't2', text: 'Run targeted tests' },
      { kind: 'message', role: 'assistant', id: 'asst:t2', turn_id: 't2', text: 'All tests passed.', phase: 'final_answer' },
    ];
    const rolloutSnapshot = makeSnapshot(0, rolloutItems);

    expect(confirmedMessageIndex(liveTail, rolloutItems, baseItems)).toBe(2);
    expect(missingStreamContent(live, rolloutSnapshot)).toBe(false);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([rolloutSnapshot], 0, { direct: true }), cached, live))
      .toEqual([rolloutSnapshot]);
  });

  it('joins multi-part userMessage content arrays with newline and ignores empty item.text', () => {
    const baseItems = [
      { kind: 'message', role: 'user', id: 'user:t1', turn_id: 't1', text: 'Init' },
    ];
    const baseSnapshot = makeSnapshot(0, baseItems);
    const liveTail = [
      makeEvent(1, 'turn/started', { turn: { id: 't2' } }),
      makeEvent(2, 'item/completed', {
        turnId: 't2',
        item: {
          type: 'userMessage',
          id: 'native-u2',
          text: '',
          content: [
            { type: 'input_text', text: 'Line one' },
            { type: 'input_image', image_url: 'data:image/png;base64,AAAA' },
            { type: 'input_text', text: 'Line two' },
          ],
        },
      }),
    ];
    const live = [baseSnapshot, ...liveTail];
    const cached = makeCached(live, 2, true);

    const rolloutItems = [
      ...baseItems,
      { kind: 'message', role: 'user', id: 'user:t2', turn_id: 't2', text: 'Line one\nLine two' },
    ];
    const rolloutSnapshot = makeSnapshot(0, rolloutItems);

    expect(confirmedMessageIndex(liveTail, rolloutItems, baseItems)).toBe(1);
    expect(missingStreamContent(live, rolloutSnapshot)).toBe(false);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([rolloutSnapshot], 0, { direct: true }), cached, live))
      .toEqual([rolloutSnapshot]);

    // Still rejects when rollout snapshot text genuinely does not match
    const staleSnapshot = makeSnapshot(0, baseItems);
    expect(missingStreamContent(live, staleSnapshot)).toBe(true);
    expect(mergeHistoryWithLiveEvents(makeHistoryResult([staleSnapshot], 0, { direct: true }), cached, live))
      .toBeNull();
  });

  it('preserves image-only content arrays as transcript content without false text matching', () => {
    const imageOnlyItem = {
      type: 'userMessage',
      id: 'native-img-u2',
      content: [{ type: 'input_image', image_url: 'data:image/png;base64,AAAA' }],
    };
    const imageOnlyEvent = makeEvent(1, 'item/completed', { turnId: 't2', item: imageOnlyItem });
    const imageOnlySnapshot = makeSnapshot(0, [
      { role: 'user', id: 'user:t2', turn_id: 't2', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AAAA' }] },
    ]);

    expect(hasTranscriptContent([imageOnlyEvent])).toBe(true);
    expect(hasLoadedSnapshot([imageOnlySnapshot])).toBe(true);

    // Different ID with empty text must not falsely confirm against an unrelated empty-text entry
    const unrelatedEmptyItems = [
      { kind: 'message', role: 'user', id: 'user:t2', turn_id: 't2', text: '' },
    ];
    expect(confirmedMessageIndex([imageOnlyEvent], unrelatedEmptyItems)).toBe(-1);
  });

  it('suppresses Codex interrupt context markers across text and content shapes', () => {
    const interrupt = '<turn_aborted>The user interrupted the previous turn on purpose.</turn_aborted>';
    const cases: Array<Record<string, unknown>> = [
      { type: 'userMessage', text: interrupt },
      { type: 'userMessage', text: '', content: interrupt },
      { type: 'userMessage', content: [{ type: 'input_text', text: interrupt }] },
      { type: 'userMessage', text: '', content: [{ type: 'input_text', text: '' }, { type: 'input_text', text: interrupt }] },
    ];

    for (const item of cases) {
      const event = makeEvent(1, 'item/completed', { turnId: 't2', item });
      expect(hasTranscriptContent([event])).toBe(false);
    }
  });
});
