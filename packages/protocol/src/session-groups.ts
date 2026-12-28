/**
 * Lightweight flat session groups contract & pure helpers (`session-groups.ts`).
 * Zero-dependency `@osmat/protocol` module shared by server and web clients.
 * Author: Tanner
 */

export const SESSION_GROUP_NAME_MAX_LENGTH = 64;
export const SESSION_GROUPS_MAX_COUNT = 64;

export interface SessionGroup {
  id: string;
  name: string;
  order: number;
  createdAt: string;
  updatedAt: string;
}

export type SessionGroupValidationErrorCode = 'empty' | 'too_long' | 'duplicate' | 'limit_reached';

export type SessionGroupValidationResult =
  | { ok: true; name: string }
  | { ok: false; code: SessionGroupValidationErrorCode };

export function normalizeSessionGroupName(raw: string): string {
  return raw.replace(/[\r\n\t]+/g, ' ').trim();
}

export function validateSessionGroupName(
  raw: string,
  existingGroups: readonly SessionGroup[],
  excludeGroupId?: string,
): SessionGroupValidationResult {
  const name = normalizeSessionGroupName(raw);
  if (!name) return { ok: false, code: 'empty' };
  if (name.length > SESSION_GROUP_NAME_MAX_LENGTH) return { ok: false, code: 'too_long' };
  const lower = name.toLowerCase();
  const isDuplicate = existingGroups.some(
    (g) => g.id !== excludeGroupId && normalizeSessionGroupName(g.name).toLowerCase() === lower,
  );
  if (isDuplicate) return { ok: false, code: 'duplicate' };
  return { ok: true, name };
}

export function normalizeSessionGroups(raw: unknown): SessionGroup[] {
  if (!Array.isArray(raw)) return [];
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  const valid: SessionGroup[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    const name = typeof rec.name === 'string' ? normalizeSessionGroupName(rec.name) : '';
    if (!id || !name || name.length > SESSION_GROUP_NAME_MAX_LENGTH) continue;
    const lowerName = name.toLowerCase();
    if (seenIds.has(id) || seenNames.has(lowerName)) continue;
    seenIds.add(id);
    seenNames.add(lowerName);
    const order = typeof rec.order === 'number' && Number.isFinite(rec.order) ? rec.order : valid.length;
    const createdAt = typeof rec.createdAt === 'string' && rec.createdAt.trim() ? rec.createdAt.trim() : '';
    const updatedAt = typeof rec.updatedAt === 'string' && rec.updatedAt.trim() ? rec.updatedAt.trim() : createdAt;
    valid.push({ id, name, order, createdAt, updatedAt });
    if (valid.length >= SESSION_GROUPS_MAX_COUNT) break;
  }
  valid.sort((a, b) => a.order - b.order || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  return valid.map((g, index) => ({ ...g, order: index }));
}

export function createSessionGroup(
  existingGroups: readonly SessionGroup[],
  rawName: string,
  opts?: { id?: string; nowIso?: string },
): { ok: true; group: SessionGroup; groups: SessionGroup[] } | { ok: false; code: SessionGroupValidationErrorCode } {
  const normalizedExisting = normalizeSessionGroups(existingGroups);
  if (normalizedExisting.length >= SESSION_GROUPS_MAX_COUNT) {
    return { ok: false, code: 'limit_reached' };
  }
  const check = validateSessionGroupName(rawName, normalizedExisting);
  if (!check.ok) return check;
  const nowIso = opts?.nowIso ?? new Date().toISOString();
  const id = opts?.id?.trim() || `grp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const group: SessionGroup = {
    id,
    name: check.name,
    order: normalizedExisting.length,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  return { ok: true, group, groups: [...normalizedExisting, group] };
}

export function renameSessionGroup(
  existingGroups: readonly SessionGroup[],
  groupId: string,
  rawName: string,
  nowIso = new Date().toISOString(),
): { ok: true; groups: SessionGroup[] } | { ok: false; code: SessionGroupValidationErrorCode | 'not_found' } {
  const normalizedExisting = normalizeSessionGroups(existingGroups);
  const target = normalizedExisting.find((g) => g.id === groupId);
  if (!target) return { ok: false, code: 'not_found' };
  const check = validateSessionGroupName(rawName, normalizedExisting, groupId);
  if (!check.ok) return check;
  return {
    ok: true,
    groups: normalizedExisting.map((g) =>
      g.id === groupId ? { ...g, name: check.name, updatedAt: nowIso } : g,
    ),
  };
}

export function reorderSessionGroup(
  existingGroups: readonly SessionGroup[],
  groupId: string,
  direction: 'up' | 'down',
  nowIso = new Date().toISOString(),
): SessionGroup[] {
  const list = normalizeSessionGroups(existingGroups);
  const idx = list.findIndex((g) => g.id === groupId);
  if (idx === -1) return list;
  const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
  if (targetIdx < 0 || targetIdx >= list.length) return list;
  const next = [...list];
  const [moved] = next.splice(idx, 1);
  next.splice(targetIdx, 0, { ...moved!, updatedAt: nowIso });
  return next.map((g, order) => ({ ...g, order }));
}

export function deleteSessionGroup(
  existingGroups: readonly SessionGroup[],
  groupId: string,
): SessionGroup[] {
  return normalizeSessionGroups(existingGroups)
    .filter((g) => g.id !== groupId)
    .map((g, order) => ({ ...g, order }));
}
