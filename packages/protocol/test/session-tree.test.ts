/**
 * Unit regressions for `@osmat/protocol` session-tree helpers:
 * - `resolveBranchParentIdForEntry`
 * - `normalizeLegacyFlatEntryParents`
 * - `projectActiveBranchEntries` (legacy flat forks, pure-flat, continued-flat, root siblings)
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import {
  normalizeLegacyFlatEntryParents,
  projectActiveBranchEntries,
  resolveBranchParentIdForEntry,
  resolveBranchTodos,
  truncateSessionTreeEntries,
  type SessionTreeEntry,
} from '../src/index.js';

const NOW = '2026-12-26T00:00:00.000Z';

function mk(
  id: string,
  parentId: string | null,
  kind: SessionTreeEntry['kind'],
  content: string,
): SessionTreeEntry {
  return { id, parentId, timestamp: NOW, kind, harnessMode: 'pi-sovereign', content };
}

describe('session-tree legacy flat branch helpers', () => {
  const legacyFlat: SessionTreeEntry[] = [
    mk('u1', null, 'user', 'Remember secret ALPHA-42'),
    mk('a1', null, 'assistant', 'Saved ALPHA-42'),
    mk('u2', null, 'user', 'Turn 2 original'),
    mk('a2', null, 'assistant', 'Turn 2 original reply'),
  ];

  it('resolveBranchParentIdForEntry resolves explicit parentId and derives flat predecessors', () => {
    expect(resolveBranchParentIdForEntry(legacyFlat, 'u2', undefined)).toBe('a1');
    expect(resolveBranchParentIdForEntry(legacyFlat, 'u2', 'a2')).toBe('a1');
    expect(resolveBranchParentIdForEntry(legacyFlat, 'a2', undefined)).toBe('u2');
    expect(resolveBranchParentIdForEntry(legacyFlat, 'u1', undefined)).toBeNull();
    expect(resolveBranchParentIdForEntry(legacyFlat, 'missing', undefined)).toBeNull();
    expect(resolveBranchParentIdForEntry([], 'u1', undefined)).toBeNull();

    const continuedFlat: SessionTreeEntry[] = [
      ...legacyFlat,
      mk('u3', 'a2', 'user', 'Turn 3 tree-linked'),
      mk('a3', 'u3', 'assistant', 'Turn 3 reply'),
    ];
    expect(resolveBranchParentIdForEntry(continuedFlat, 'u3', 'a3')).toBe('a2');
    expect(resolveBranchParentIdForEntry(continuedFlat, 'u2', 'a3')).toBe('a1');

    const rootSiblings: SessionTreeEntry[] = [
      mk('ru1', null, 'user', 'Root v1'),
      mk('ru2', null, 'user', 'Root v2'),
    ];
    expect(resolveBranchParentIdForEntry(rootSiblings, 'ru2', 'ru2')).toBeNull();
    expect(resolveBranchParentIdForEntry(rootSiblings, 'ru1', 'ru2')).toBeNull();
  });

  it('normalizeLegacyFlatEntryParents links leading flat runs and returns same reference otherwise', () => {
    const normalized = normalizeLegacyFlatEntryParents(legacyFlat);
    expect(normalized).not.toBe(legacyFlat);
    expect(normalized.map((e) => [e.id, e.parentId])).toEqual([
      ['u1', null],
      ['a1', 'u1'],
      ['u2', 'a1'],
      ['a2', 'u2'],
    ]);
    // Idempotent: already-linked session returns exact same reference
    expect(normalizeLegacyFlatEntryParents(normalized)).toBe(normalized);

    const continuedFlat: SessionTreeEntry[] = [
      ...legacyFlat,
      mk('u3', 'a2', 'user', 'Turn 3'),
      mk('a3', 'u3', 'assistant', 'Reply 3'),
    ];
    const normalizedContinued = normalizeLegacyFlatEntryParents(continuedFlat);
    expect(normalizedContinued.map((e) => [e.id, e.parentId])).toEqual([
      ['u1', null],
      ['a1', 'u1'],
      ['u2', 'a1'],
      ['a2', 'u2'],
      ['u3', 'a2'],
      ['a3', 'u3'],
    ]);
    expect(normalizedContinued[4]).toBe(continuedFlat[4]);
    expect(normalizedContinued[5]).toBe(continuedFlat[5]);

    const modernTree: SessionTreeEntry[] = [
      mk('m1', null, 'user', 'Root'),
      mk('m2', 'm1', 'assistant', 'Reply'),
    ];
    expect(normalizeLegacyFlatEntryParents(modernTree)).toBe(modernTree);

    const rootSiblings: SessionTreeEntry[] = [
      mk('ru1', null, 'user', 'Root v1'),
      mk('ru2', null, 'user', 'Root v2'),
    ];
    expect(normalizeLegacyFlatEntryParents(rootSiblings)).toBe(rootSiblings);

    const empty: SessionTreeEntry[] = [];
    expect(normalizeLegacyFlatEntryParents(empty)).toBe(empty);
    const single: SessionTreeEntry[] = [mk('only', null, 'user', 'Only')];
    expect(normalizeLegacyFlatEntryParents(single)).toBe(single);
  });

  it('projectActiveBranchEntries isolates root user subtrees while preserving flat and root-sibling invariants', () => {
    // Unnormalized legacy flat prefix + newly appended root user subtree must NOT prepend old flat prefix
    const unnormalizedRootFork: SessionTreeEntry[] = [
      ...legacyFlat,
      mk('u1_new', null, 'user', 'Fresh Turn 1'),
      mk('a1_new', 'u1_new', 'assistant', 'Fresh Reply 1'),
    ];
    expect(projectActiveBranchEntries(unnormalizedRootFork, 'a1_new').map((e) => e.id)).toEqual([
      'u1_new',
      'a1_new',
    ]);

    // Materialized legacy flat session forked at Turn 2 isolates both sibling branches cleanly
    const turn2Fork: SessionTreeEntry[] = [
      ...normalizeLegacyFlatEntryParents(legacyFlat),
      mk('u2_new', 'a1', 'user', 'Edited Turn 2'),
      mk('a2_new', 'u2_new', 'assistant', 'Edited Reply 2'),
    ];
    expect(projectActiveBranchEntries(turn2Fork, 'a2_new').map((e) => e.id)).toEqual([
      'u1',
      'a1',
      'u2_new',
      'a2_new',
    ]);
    expect(projectActiveBranchEntries(turn2Fork, 'a2').map((e) => e.id)).toEqual([
      'u1',
      'a1',
      'u2',
      'a2',
    ]);

    // Pure-flat and continued-flat projection remain intact
    expect(projectActiveBranchEntries(legacyFlat, undefined).map((e) => e.id)).toEqual(['u1', 'a1', 'u2', 'a2']);
    expect(projectActiveBranchEntries(legacyFlat, 'u2').map((e) => e.id)).toEqual(['u1', 'a1', 'u2']);
    const continued: SessionTreeEntry[] = [
      ...legacyFlat,
      mk('u3', 'a2', 'user', 'Turn 3'),
      mk('a3', 'u3', 'assistant', 'Reply 3'),
    ];
    expect(projectActiveBranchEntries(continued, 'a3').map((e) => e.id)).toEqual([
      'u1',
      'a1',
      'u2',
      'a2',
      'u3',
      'a3',
    ]);

    // Root-branched user siblings remain isolated
    const rootSiblings: SessionTreeEntry[] = [
      mk('ru1', null, 'user', 'Root v1'),
      mk('ru2', null, 'user', 'Root v2'),
    ];
    expect(projectActiveBranchEntries(rootSiblings, 'ru2').map((e) => e.id)).toEqual(['ru2']);
  });

  it('preserves existing independent root branches during materialization and keeps projection/todos invariant across roundtrip', () => {
    const oldTodo: SessionTreeEntry = {
      id: 't_old',
      parentId: null,
      timestamp: NOW,
      kind: 'tool_result',
      harnessMode: 'pi-sovereign',
      toolName: 'todo_write',
      toolStatus: 'completed',
      content: JSON.stringify({
        ok: true,
        todos: [{ id: 'old-1', title: 'Old flat task', status: 'in_progress' }],
      }),
    };
    const unnormalizedRootFork: SessionTreeEntry[] = [
      mk('u1', null, 'user', 'Remember secret ALPHA-42'),
      oldTodo,
      mk('a1', null, 'assistant', 'Saved ALPHA-42'),
      mk('u2', null, 'user', 'Turn 2 original'),
      mk('a2', null, 'assistant', 'Turn 2 original reply'),
      mk('u1_new', null, 'user', 'Fresh Turn 1'),
      mk('a1_new', 'u1_new', 'assistant', 'Fresh Reply 1'),
    ];

    const normalized = normalizeLegacyFlatEntryParents(unnormalizedRootFork);
    expect(normalized.map((e) => [e.id, e.parentId])).toEqual([
      ['u1', null],
      ['t_old', 'u1'],
      ['a1', 't_old'],
      ['u2', 'a1'],
      ['a2', 'u2'],
      ['u1_new', null],
      ['a1_new', 'u1_new'],
    ]);
    // Existing independent root branch entries keep exact object references (not rewritten/persisted)
    expect(normalized[5]).toBe(unnormalizedRootFork[5]);
    expect(normalized[6]).toBe(unnormalizedRootFork[6]);

    // Single user followed by independent root branch has no legacy flat prefix to materialize
    const singleUserWithRootFork: SessionTreeEntry[] = [
      mk('u1', null, 'user', 'Single root v1'),
      mk('u2', null, 'user', 'Single root v2'),
      mk('a2', 'u2', 'assistant', 'Reply v2'),
    ];
    expect(normalizeLegacyFlatEntryParents(singleUserWithRootFork)).toBe(singleUserWithRootFork);

    // Roundtrip parity: projection and branch todos match before and after materialization for every leaf
    const fixtures: readonly SessionTreeEntry[][] = [
      legacyFlat,
      [...legacyFlat, mk('u3', 'a2', 'user', 'Turn 3'), mk('a3', 'u3', 'assistant', 'Reply 3')],
      unnormalizedRootFork,
      [mk('ru1', null, 'user', 'Root v1'), mk('ru2', null, 'user', 'Root v2')],
      singleUserWithRootFork,
    ];

    for (const fixture of fixtures) {
      const materialized = normalizeLegacyFlatEntryParents(fixture);
      const leafIds: Array<string | null | undefined> = [
        undefined,
        null,
        'missing-id',
        ...fixture.map((e) => e.id),
      ];
      for (const leafId of leafIds) {
        expect(projectActiveBranchEntries(materialized, leafId).map((e) => e.id)).toEqual(
          projectActiveBranchEntries(fixture, leafId).map((e) => e.id),
        );
        expect(resolveBranchTodos(materialized, leafId)).toEqual(resolveBranchTodos(fixture, leafId));
      }
    }

    // Independent root branch does not inherit old flat todos either before or after materialization
    expect(resolveBranchTodos(unnormalizedRootFork, 'a1_new')).toEqual([]);
    expect(resolveBranchTodos(normalized, 'a1_new')).toEqual([]);
    expect(resolveBranchTodos(normalized, 'a2')).toEqual([
      { id: 'old-1', title: 'Old flat task', status: 'in_progress' },
    ]);
  });

  it('truncateSessionTreeEntries normalizes leading legacy flat prefixes for beforeEntryId and afterEntryId', () => {
    const mixed: SessionTreeEntry[] = [
      mk('e0', null, 'user', 'Legacy turn 1'),
      mk('e1', null, 'assistant', 'Legacy reply 1'),
      mk('e2', 'e1', 'user', 'Tree-linked turn 2'),
      mk('e3', 'e2', 'assistant', 'Tree-linked reply 2'),
    ];

    // beforeEntryId at flat-prefix root removes the entire chain cleanly
    const beforeRoot = truncateSessionTreeEntries(mixed, { beforeEntryId: 'e0' });
    expect(beforeRoot).toEqual({ entries: [], activeLeafId: null });

    // afterEntryId at flat-prefix root removes all flat + tree-linked descendants
    const afterRoot = truncateSessionTreeEntries(mixed, { afterEntryId: 'e0' });
    expect(afterRoot?.entries.map((e) => e.id)).toEqual(['e0']);
    expect(afterRoot?.activeLeafId).toBe('e0');

    // beforeEntryId inside flat prefix keeps predecessor and sets activeLeafId to e0
    const beforeE1 = truncateSessionTreeEntries(mixed, { beforeEntryId: 'e1' });
    expect(beforeE1?.entries.map((e) => e.id)).toEqual(['e0']);
    expect(beforeE1?.activeLeafId).toBe('e0');
    expect(projectActiveBranchEntries(beforeE1!.entries, beforeE1!.activeLeafId).map((e) => e.id)).toEqual(['e0']);

    // Mid-session fork preserves unrelated sibling branch when truncating inside legacy flat prefix
    const mixedFork: SessionTreeEntry[] = [
      mk('u1', null, 'user', 'Turn 1'),
      mk('a1', null, 'assistant', 'Reply 1'),
      mk('u2', null, 'user', 'Turn 2 original'),
      mk('a2', null, 'assistant', 'Reply 2 original'),
      mk('u2b', 'a1', 'user', 'Turn 2 edited'),
      mk('a2b', 'u2b', 'assistant', 'Reply 2 edited'),
    ];
    const beforeU2 = truncateSessionTreeEntries(mixedFork, { beforeEntryId: 'u2' });
    expect(beforeU2?.entries.map((e) => e.id)).toEqual(['u1', 'a1', 'u2b', 'a2b']);
    expect(beforeU2?.activeLeafId).toBe('a1');

    const afterU2 = truncateSessionTreeEntries(mixedFork, { afterEntryId: 'u2' });
    expect(afterU2?.entries.map((e) => e.id)).toEqual(['u1', 'a1', 'u2', 'u2b', 'a2b']);
    expect(afterU2?.activeLeafId).toBe('u2');

    // Pure flat sessions and numeric keepCount remain backward compatible
    const pureFlatBefore = truncateSessionTreeEntries(legacyFlat, { beforeEntryId: 'u2' });
    expect(pureFlatBefore?.entries.map((e) => e.id)).toEqual(['u1', 'a1']);
    expect(pureFlatBefore?.activeLeafId).toBe('a1');

    const keepTwo = truncateSessionTreeEntries(mixed, { keepCount: 2 });
    expect(keepTwo?.entries.map((e) => e.id)).toEqual(['e0', 'e1']);
    expect(keepTwo?.activeLeafId).toBe('e1');
  });
});
