/**
 * Regression tests for session `allowedTools` sync across streaming/idle bootstrap merges
 * and confirmed PATCH updates (`session-allowed-tools-merge.test.ts`).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import type { PersistentChatEntry, PersistentChatSession } from '@osmat/protocol';
import {
  applyConfirmedSessionPatch,
  mergeBootstrapSessionsPreservingEntries,
} from '../src/state/sessionPatchMerge';

function makeSession(overrides: Partial<PersistentChatSession> = {}): PersistentChatSession {
  return {
    sessionId: 'sess_1',
    title: 'Test Session',
    pinned: false,
    archived: false,
    workspaceLabel: 'workspace',
    agentId: 'osmat',
    strengthProfile: 'auto',
    modelId: 'model-a',
    harnessMode: 'auto',
    executionPlane: 'desktop',
    createdAt: '2026-12-26T10:00:00.000Z',
    updatedAt: '2026-12-26T10:00:10.000Z',
    entries: [],
    todos: [],
    ...overrides,
  };
}

function makeEntry(id: string, content: string): PersistentChatEntry {
  return {
    id,
    kind: 'assistant',
    content,
    timestamp: '2026-12-26T10:00:10.000Z',
  };
}

describe('mergeBootstrapSessionsPreservingEntries allowedTools sync', () => {
  it('merges server-confirmed allowedTools revocation during streaming while preserving live entries', () => {
    const liveEntries = [makeEntry('e1', 'streaming chunk 1'), makeEntry('e2', 'streaming chunk 2')];
    const existing = makeSession({
      entries: liveEntries,
      allowedTools: ['bash', 'write_file'],
      updatedAt: '2026-12-26T10:00:10.000Z',
    });
    const incomingRevokeOne = makeSession({
      entries: [],
      allowedTools: ['write_file'],
      updatedAt: '2026-12-26T10:00:12.000Z',
    });

    const mergedOne = mergeBootstrapSessionsPreservingEntries([existing], [incomingRevokeOne], {
      streamingSessionId: 'sess_1',
      preserveEntriesSessionId: 'sess_1',
    });
    expect(mergedOne[0]?.entries).toBe(liveEntries);
    expect(mergedOne[0]?.allowedTools).toEqual(['write_file']);
    expect(mergedOne[0]?.updatedAt).toBe('2026-12-26T10:00:12.000Z');

    const incomingClearAll = makeSession({
      entries: [],
      updatedAt: '2026-12-26T10:00:15.000Z',
    });
    const mergedCleared = mergeBootstrapSessionsPreservingEntries(mergedOne, [incomingClearAll], {
      streamingSessionId: 'sess_1',
      preserveEntriesSessionId: 'sess_1',
    });
    expect(mergedCleared[0]?.entries).toBe(liveEntries);
    expect(mergedCleared[0]?.allowedTools).toBeUndefined();
    expect(mergedCleared[0]?.updatedAt).toBe('2026-12-26T10:00:15.000Z');
  });

  it('guards against stale out-of-order bootstrap response overwriting a newer local revocation during streaming', () => {
    const liveEntries = [makeEntry('e1', 'live output')];
    const initial = makeSession({
      entries: liveEntries,
      allowedTools: ['bash', 'write_file'],
      updatedAt: '2026-12-26T10:00:10.000Z',
    });
    const confirmedRevoke = makeSession({
      entries: [],
      allowedTools: ['write_file'],
      updatedAt: '2026-12-26T10:00:20.000Z',
    });

    const afterLocalPatch = applyConfirmedSessionPatch([initial], 'sess_1', confirmedRevoke, {
      fields: { allowedTools: confirmedRevoke.allowedTools },
    });
    expect(afterLocalPatch[0]?.entries).toBe(liveEntries);
    expect(afterLocalPatch[0]?.allowedTools).toEqual(['write_file']);
    expect(afterLocalPatch[0]?.updatedAt).toBe('2026-12-26T10:00:20.000Z');

    const staleBootstrap = makeSession({
      entries: [],
      allowedTools: ['bash', 'write_file'],
      updatedAt: '2026-12-26T10:00:15.000Z',
    });
    const merged = mergeBootstrapSessionsPreservingEntries(afterLocalPatch, [staleBootstrap], {
      streamingSessionId: 'sess_1',
      preserveEntriesSessionId: 'sess_1',
    });
    expect(merged).toBe(afterLocalPatch);
    expect(merged[0]?.allowedTools).toEqual(['write_file']);
    expect(merged[0]?.entries).toBe(liveEntries);
  });

  it('merges idle session allowedTools grant even when updatedAt is unchanged and treats undefined vs [] identically', () => {
    const hydratedEntries = [makeEntry('e1', 'hello')];
    const existing = makeSession({
      entries: hydratedEntries,
      activeLeafId: 'e1',
      allowedTools: [],
      updatedAt: '2026-12-26T10:00:10.000Z',
    });

    // undefined vs [] with same metadata should keep referential identity
    const incomingUndefinedEmpty = makeSession({
      entries: [],
      activeLeafId: 'e1',
      updatedAt: '2026-12-26T10:00:10.000Z',
    });
    const unchanged = mergeBootstrapSessionsPreservingEntries([existing], [incomingUndefinedEmpty], {
      preserveEntriesSessionId: 'sess_1',
    });
    expect(unchanged).toEqual([existing]);
    expect(unchanged[0]).toBe(existing);

    // Idle grant with unchanged updatedAt must propagate allowedTools while preserving entries
    const incomingGranted = makeSession({
      entries: [],
      activeLeafId: 'e1',
      allowedTools: ['exec_shell'],
      updatedAt: '2026-12-26T10:00:10.000Z',
    });
    const granted = mergeBootstrapSessionsPreservingEntries([existing], [incomingGranted], {
      preserveEntriesSessionId: 'sess_1',
    });
    expect(granted[0]?.allowedTools).toEqual(['exec_shell']);
    expect(granted[0]?.entries).toBe(hydratedEntries);
  });
});
