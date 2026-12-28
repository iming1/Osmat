/**
 * Behavioral regressions for legacy flat prefix normalization in web branch helpers:
 * - `buildSiblingBranchIndex` (root forks & mid-session forks on legacy flat sessions)
 * - `resolveLeafIdContainingEntry` (deepest leaf descent on inactive legacy flat prefixes)
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import type { SessionTreeEntry } from '@osmat/protocol';
import {
  buildSiblingBranchIndex,
  resolveLeafIdContainingEntry,
} from '../src/state/productSessionTree';

const NOW = '2026-12-26T00:00:00.000Z';

function mk(
  id: string,
  parentId: string | null,
  kind: SessionTreeEntry['kind'],
  content: string,
): SessionTreeEntry {
  return { id, parentId, timestamp: NOW, kind, harnessMode: 'pi-sovereign', content };
}

describe('legacy flat prefix normalization in web branch helpers', () => {
  it('resolves root-fork branch 1 leaf to the deepest assistant reply on legacy flat sessions', () => {
    const entries: SessionTreeEntry[] = [
      mk('u1', null, 'user', 'Turn 1 original'),
      mk('a1', null, 'assistant', 'Reply 1 original'),
      mk('u1_new', null, 'user', 'Turn 1 edited'),
      mk('a1_new', 'u1_new', 'assistant', 'Reply 1 edited'),
    ];

    const index = buildSiblingBranchIndex(entries);
    expect(index.get('u1')).toEqual({
      index: 0,
      total: 2,
      prevLeafId: null,
      nextLeafId: 'a1_new',
      siblings: [
        { entryId: 'u1', leafId: 'a1' },
        { entryId: 'u1_new', leafId: 'a1_new' },
      ],
    });
    expect(index.get('u1_new')).toEqual({
      index: 1,
      total: 2,
      prevLeafId: 'a1',
      nextLeafId: null,
      siblings: [
        { entryId: 'u1', leafId: 'a1' },
        { entryId: 'u1_new', leafId: 'a1_new' },
      ],
    });
  });

  it('pairs mid-session forks on legacy flat sessions without falsely pairing u1 and u2', () => {
    const entries: SessionTreeEntry[] = [
      mk('u1', null, 'user', 'Turn 1'),
      mk('a1', null, 'assistant', 'Reply 1'),
      mk('u2', null, 'user', 'Turn 2 original'),
      mk('a2', null, 'assistant', 'Reply 2 original'),
      mk('u2b', 'a1', 'user', 'Turn 2 edited'),
      mk('a2b', 'u2b', 'assistant', 'Reply 2 edited'),
    ];

    const index = buildSiblingBranchIndex(entries);
    expect(index.has('u1')).toBe(false);
    expect(index.get('u2')).toEqual({
      index: 0,
      total: 2,
      prevLeafId: null,
      nextLeafId: 'a2b',
      siblings: [
        { entryId: 'u2', leafId: 'a2' },
        { entryId: 'u2b', leafId: 'a2b' },
      ],
    });
    expect(index.get('u2b')).toEqual({
      index: 1,
      total: 2,
      prevLeafId: 'a2',
      nextLeafId: null,
      siblings: [
        { entryId: 'u2', leafId: 'a2' },
        { entryId: 'u2b', leafId: 'a2b' },
      ],
    });
  });

  it('descends to the deepest leaf inside an inactive legacy flat prefix in resolveLeafIdContainingEntry', () => {
    const rootForkEntries: SessionTreeEntry[] = [
      mk('u1', null, 'user', 'Turn 1 original'),
      mk('a1', null, 'assistant', 'Reply 1 original'),
      mk('u2', null, 'user', 'Turn 2 original'),
      mk('a2', null, 'assistant', 'Reply 2 original'),
      mk('u1_new', null, 'user', 'Turn 1 edited'),
      mk('a1_new', 'u1_new', 'assistant', 'Reply 1 edited'),
    ];
    expect(resolveLeafIdContainingEntry(rootForkEntries, 'u1', 'a1_new')).toEqual({
      found: true,
      onActiveBranch: false,
      targetLeafId: 'a2',
    });
    expect(resolveLeafIdContainingEntry(rootForkEntries, 'a1', 'a1_new')).toEqual({
      found: true,
      onActiveBranch: false,
      targetLeafId: 'a2',
    });
    expect(resolveLeafIdContainingEntry(rootForkEntries, 'u1_new', 'a1_new')).toEqual({
      found: true,
      onActiveBranch: true,
      targetLeafId: null,
    });

    const midForkEntries: SessionTreeEntry[] = [
      mk('u1', null, 'user', 'Turn 1'),
      mk('a1', null, 'assistant', 'Reply 1'),
      mk('u2', null, 'user', 'Turn 2 original'),
      mk('a2', null, 'assistant', 'Reply 2 original'),
      mk('u2b', 'a1', 'user', 'Turn 2 edited'),
      mk('a2b', 'u2b', 'assistant', 'Reply 2 edited'),
    ];
    expect(resolveLeafIdContainingEntry(midForkEntries, 'u2', 'a2b')).toEqual({
      found: true,
      onActiveBranch: false,
      targetLeafId: 'a2',
    });
    expect(resolveLeafIdContainingEntry(midForkEntries, 'u1', 'a2b')).toEqual({
      found: true,
      onActiveBranch: true,
      targetLeafId: null,
    });
  });
});
