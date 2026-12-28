import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createSessionGroup,
  deleteSessionGroup,
  normalizeSessionGroups,
  renameSessionGroup,
  reorderSessionGroup,
  SESSION_GROUP_NAME_MAX_LENGTH,
  validateSessionGroupName,
} from '@osmat/protocol';
import { ProductStore } from '../src/product-store.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'osmat-session-groups-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup errors */
    }
  }
});

describe('SessionGroup protocol helpers', () => {
  it('validates trimmed non-empty names up to 64 chars and rejects case-insensitive duplicates', () => {
    expect(validateSessionGroupName('   ', [])).toEqual({ ok: false, code: 'empty' });
    expect(validateSessionGroupName('a'.repeat(SESSION_GROUP_NAME_MAX_LENGTH + 1), [])).toEqual({
      ok: false,
      code: 'too_long',
    });
    const created = createSessionGroup([], '  Backend API  ', { id: 'g1', nowIso: '2026-12-26T00:00:00.000Z' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.group.name).toBe('Backend API');
    expect(validateSessionGroupName('backend api', created.groups)).toEqual({ ok: false, code: 'duplicate' });
    expect(validateSessionGroupName('BACKEND API', created.groups, 'g1')).toEqual({ ok: true, name: 'BACKEND API' });
  });

  it('supports create, rename, reorder up/down, and delete with contiguous order indices', () => {
    const c1 = createSessionGroup([], 'Alpha', { id: 'g1', nowIso: '2026-12-26T00:00:01.000Z' });
    expect(c1.ok).toBe(true);
    if (!c1.ok) return;
    const c2 = createSessionGroup(c1.groups, 'Beta', { id: 'g2', nowIso: '2026-12-26T00:00:02.000Z' });
    expect(c2.ok).toBe(true);
    if (!c2.ok) return;
    const c3 = createSessionGroup(c2.groups, 'Gamma', { id: 'g3', nowIso: '2026-12-26T00:00:03.000Z' });
    expect(c3.ok).toBe(true);
    if (!c3.ok) return;

    const movedUp = reorderSessionGroup(c3.groups, 'g3', 'up');
    expect(movedUp.map((g) => [g.id, g.order])).toEqual([
      ['g1', 0],
      ['g3', 1],
      ['g2', 2],
    ]);

    const renamed = renameSessionGroup(movedUp, 'g3', 'Core Services');
    expect(renamed.ok).toBe(true);
    if (!renamed.ok) return;
    expect(renamed.groups.find((g) => g.id === 'g3')?.name).toBe('Core Services');

    const afterDelete = deleteSessionGroup(renamed.groups, 'g3');
    expect(afterDelete.map((g) => [g.id, g.order])).toEqual([
      ['g1', 0],
      ['g2', 1],
    ]);
  });

  it('deduplicates invalid, duplicate-id, and case-insensitive duplicate-name entries during normalization', () => {
    const normalized = normalizeSessionGroups([
      { id: 'g1', name: 'Work', order: 2, createdAt: '2026-12-26T00:00:00Z', updatedAt: '2026-12-26T00:00:00Z' },
      { id: 'g2', name: 'work', order: 0, createdAt: '2026-12-26T00:00:01Z', updatedAt: '2026-12-26T00:00:01Z' },
      { id: 'g3', name: 'Personal', order: 1, createdAt: '2026-12-26T00:00:02Z', updatedAt: '2026-12-26T00:00:02Z' },
      { id: '', name: 'MissingId', order: 3 },
      { id: 'g4', name: '   ', order: 4 },
    ]);
    expect(normalized.map((g) => [g.id, g.name, g.order])).toEqual([
      ['g3', 'Personal', 0],
      ['g1', 'Work', 1],
    ]);
  });
});

describe('ProductStore session groups & session.groupId persistence', () => {
  it('persists ProductSettings.sessionGroups and PersistentChatSession.groupId across restarts', () => {
    const dataDir = createTempDir();
    const store1 = new ProductStore({ dataDir });
    const created = createSessionGroup([], 'Release 2.12', { id: 'grp_rel', nowIso: '2026-12-26T01:00:00.000Z' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    store1.updateSettings({ sessionGroups: created.groups });
    const sess = store1.createSession({ title: 'Cut release' });
    const patched = store1.updateSession(sess.sessionId, { groupId: 'grp_rel' });
    expect(patched?.groupId).toBe('grp_rel');
    store1.close();

    const store2 = new ProductStore({ dataDir });
    expect(store2.getPublicSettings().sessionGroups?.map((g) => g.id)).toEqual(['grp_rel']);
    const reloaded = store2.getSession(sess.sessionId);
    expect(reloaded?.groupId).toBe('grp_rel');

    const cleared = store2.updateSession(sess.sessionId, { groupId: null });
    expect(cleared?.groupId).toBeUndefined();
    store2.close();

    const store3 = new ProductStore({ dataDir });
    expect(store3.getSession(sess.sessionId)?.groupId).toBeUndefined();
    store3.close();
  });
});
