import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoteEventEnvelope } from '../src/lib/agenthubRemoteClient';
import { historyFetchWindow, stabilizeEvents } from '../src/state/agentHubDiff';
import { readRemoteHistory } from '../src/state/agentHubHistory';
import { clearCachedRemoteSessionEvents } from '../src/state/agentHubPreload';
import { detail, historySource, runner, session } from './helpers/remoteHistoryFixtures';

function makeSnapshotEnvelope(
  cursor: number,
  overrides: {
    bindingTs?: number;
    usage?: { input_tokens: number; output_tokens: number };
    promptSuggestion?: string;
    nativeCommands?: string[];
  } = {},
): RemoteEventEnvelope {
  return {
    cursor,
    runner_id: runner.id,
    payload: {
      type: 'event',
      event: {
        kind: 'history/snapshot',
        hub_session_id: 'live',
        ...(overrides.bindingTs !== undefined ? { binding: { ts: overrides.bindingTs } } : {}),
        raw: {
          params: {
            items: [
              { kind: 'message', role: 'user', id: 'u1', turn_id: 't1', text: 'Question 1' },
              { kind: 'message', role: 'assistant', id: 'a1', turn_id: 't1', text: 'Answer 1' },
            ],
            ...(overrides.usage ? { usage: overrides.usage } : {}),
            ...(overrides.promptSuggestion ? { prompt_suggestion: overrides.promptSuggestion } : {}),
            ...(overrides.nativeCommands ? { native_commands: overrides.nativeCommands } : {}),
          },
        },
      },
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  clearCachedRemoteSessionEvents();
});

describe('stabilizeEvents zero-cursor local shortcut vs positive-cursor gateway snapshots', () => {
  it('propagates positive-cursor gateway snapshot advance and metadata updates without tripping historyFetchWindow reset', async () => {
    const prev = [makeSnapshotEnvelope(100, {
      usage: { input_tokens: 100, output_tokens: 40 },
      promptSuggestion: 'old suggestion',
      nativeCommands: ['/help'],
    })];
    const next = [makeSnapshotEnvelope(150, {
      usage: { input_tokens: 240, output_tokens: 95 },
      promptSuggestion: 'next suggestion',
      nativeCommands: ['/help', '/compact'],
    })];

    const stabilized = stabilizeEvents(prev, next);
    expect(stabilized).toBe(next);
    expect(stabilized[0]?.cursor).toBe(150);

    const item = session('live');
    const detailAt150 = { ...detail(item, 150), cursor: 150 };
    const cached = {
      events: stabilized,
      cursor: 150,
      commands: [],
      fetchedAt: Date.now(),
      direct: false,
      cursorMeta: { cursor: 150, lastPolledGlobalCursor: 150, replayEpoch: detailAt150.replay_epoch },
    };

    const win = historyFetchWindow(cached, detailAt150);
    expect(win.existingEvents).toBe(stabilized);
    expect(win.httpCursor).toBe(150);
    expect(win.startCursor).toBe(150);

    let eventRequests = 0;
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (path.includes('/sessions/')) return Response.json(detailAt150);
      eventRequests += 1;
      return Response.json({ events: next, has_more: false });
    }));

    const polled = await readRemoteHistory(item, cached, new AbortController().signal, historySource([item]));
    expect(eventRequests).toBe(0);
    expect(polled?.events).toBe(stabilized);
    expect(polled?.cursorMeta.cursor).toBe(150);
  });

  it('keeps reference stability for identical positive-cursor snapshots while propagating same-cursor metadata updates', () => {
    const prev = [makeSnapshotEnvelope(100, {
      usage: { input_tokens: 100, output_tokens: 40 },
      promptSuggestion: 'same',
      nativeCommands: ['/help'],
    })];
    const identical = [structuredClone(prev[0]!)];
    expect(stabilizeEvents(prev, identical)).toBe(prev);

    const updatedMeta = [makeSnapshotEnvelope(100, {
      usage: { input_tokens: 180, output_tokens: 60 },
      promptSuggestion: 'updated',
      nativeCommands: ['/help', '/compact'],
    })];
    expect(stabilizeEvents(prev, updatedMeta)).toBe(updatedMeta);
  });

  it('retains item-only deduplication for local-direct zero-cursor snapshots', () => {
    const prev = [makeSnapshotEnvelope(0, { bindingTs: 100 })];
    const next = [makeSnapshotEnvelope(0, { bindingTs: 200 })];
    expect(stabilizeEvents(prev, next)).toBe(prev);
  });

  it('always propagates transitions between local-direct (cursor 0) and gateway (cursor > 0)', () => {
    const localZero = [makeSnapshotEnvelope(0)];
    const gatewayPositive = [makeSnapshotEnvelope(100)];
    expect(stabilizeEvents(localZero, gatewayPositive)).toBe(gatewayPositive);
    expect(stabilizeEvents(gatewayPositive, localZero)).toBe(localZero);
  });
});
