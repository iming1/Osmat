import type { SessionTreeEntry } from '@osmat/protocol';

/**
 * Shared isomorphic private-memory boundary guard for harness compaction, folding, and recall
 * (`memory-privacy-guard.ts`).
 * Browser & Node isomorphic TypeScript ESM (zero `node:*` or DOM imports).
 * Author: Tanner
 */

const MEMORY_MANAGE_TOOL_RE = /^(?:extra__)?memory_manage(?:__[a-z0-9_-]+)?$/i;
const PRIVATE_MEMORY_FILE_RE =
  /(?:^|[\s"'`(\[/\\=:,;])(?:USER|MEMORY)\.md(?=$|[\s"'`)\]/\\,:;?!.])/i;
const TRUNCATED_MEMORY_TAINT_RE =
  /(?:\\*"memoryTainted\\*"\s*:\s*true\b|\\*"memoryTargets\\*"\s*:\s*\[[^\]]*\\*"(?:memory|user)(?:\.md)?\\*"|\\*"target\\*"\s*:\s*\\*"(?:memory|user)\.md\\*"|\\*"(?:memoryMd|userMd|memories|memoryEntries|userEntries|memoryName|memoryBody)\\*"\s*:)/i;
const TRUNCATED_BARE_TARGET_RE = /\\*"target\\*"\s*:\s*\\*"(?:memory|user)\\*"/i;
const TRUNCATED_MEMORY_FIELD_RE = /\\*"(?:entries|content|oldText|markdown)\\*"\s*:/;
const MAX_SCAN_DEPTH = 4;

type MemoryEntryRecord = SessionTreeEntry & {
  memoryTainted?: unknown;
  memoryTargets?: unknown;
};

function isKnownMemoryTarget(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const lower = value.trim().toLowerCase();
  return lower === 'memory.md' || lower === 'user.md' || lower === 'memory' || lower === 'user';
}

function hasKnownMemoryTargetsArray(value: unknown): boolean {
  return Array.isArray(value) && value.some(isKnownMemoryTarget);
}

function hasMemoryTargetField(rec: Record<string, unknown>): boolean {
  if (!isKnownMemoryTarget(rec.target)) return false;
  if (typeof rec.target === 'string' && rec.target.trim().toLowerCase().endsWith('.md')) return true;
  return (
    Array.isArray(rec.entries) ||
    typeof rec.content === 'string' ||
    typeof rec.oldText === 'string' ||
    typeof rec.markdown === 'string'
  );
}

function hasPrivateMemoryPayloadFields(rec: Record<string, unknown>): boolean {
  if (rec.memoryTainted === true || hasKnownMemoryTargetsArray(rec.memoryTargets)) return true;
  if (hasMemoryTargetField(rec)) return true;
  if (typeof rec.memoryMd === 'string' || typeof rec.userMd === 'string') return true;
  if (Array.isArray(rec.memories) || Array.isArray(rec.memoryEntries) || Array.isArray(rec.userEntries)) return true;
  if (typeof rec.memoryName === 'string' || typeof rec.memoryBody === 'string') return true;
  return false;
}

function hasTruncatedMemoryTaintMarker(raw: string): boolean {
  if (TRUNCATED_MEMORY_TAINT_RE.test(raw)) return true;
  return TRUNCATED_BARE_TARGET_RE.test(raw) && TRUNCATED_MEMORY_FIELD_RE.test(raw);
}

function hasMemoryTaintInValue(value: unknown, depth: number): boolean {
  if (value === null || value === undefined || depth > MAX_SCAN_DEPTH) return false;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return false;
    if ((trimmed.startsWith('{') || trimmed.startsWith('[')) && depth < MAX_SCAN_DEPTH) {
      try {
        return hasMemoryTaintInValue(JSON.parse(trimmed), depth + 1);
      } catch {
        return hasTruncatedMemoryTaintMarker(trimmed);
      }
    }
    return hasTruncatedMemoryTaintMarker(trimmed);
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasMemoryTaintInValue(item, depth + 1));
  }
  if (typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  if (hasPrivateMemoryPayloadFields(rec)) return true;
  if (depth === MAX_SCAN_DEPTH) return false;
  for (const child of Object.values(rec)) {
    if (hasMemoryTaintInValue(child, depth + 1)) return true;
  }
  return false;
}

function hasMemoryTaintMarkerInContent(content?: string): boolean {
  if (!content) return false;
  const trimmed = content.trim();
  if (!trimmed) return false;
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    return hasTruncatedMemoryTaintMarker(trimmed);
  }
  try {
    return hasMemoryTaintInValue(JSON.parse(trimmed), 0);
  } catch {
    return hasTruncatedMemoryTaintMarker(trimmed);
  }
}

function containsPrivateMemoryReference(value: unknown, depth: number): boolean {
  if (value === null || value === undefined || depth > MAX_SCAN_DEPTH) return false;
  if (typeof value === 'string') {
    return PRIVATE_MEMORY_FILE_RE.test(value) || hasMemoryTaintMarkerInContent(value);
  }
  if (Array.isArray(value)) {
    return value.some((item) => containsPrivateMemoryReference(item, depth + 1));
  }
  if (typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  if (hasPrivateMemoryPayloadFields(rec)) return true;
  if (depth === MAX_SCAN_DEPTH) return false;
  for (const child of Object.values(rec)) {
    if (containsPrivateMemoryReference(child, depth + 1)) return true;
  }
  return false;
}

export function isMemoryManageToolName(toolName?: string): boolean {
  const clean = toolName?.trim();
  return Boolean(clean && MEMORY_MANAGE_TOOL_RE.test(clean));
}

export function collectMemoryTaintedToolCallIds(entries: readonly SessionTreeEntry[]): Set<string> {
  const tainted = new Set<string>();
  for (const entry of entries) {
    if (entry.kind === 'tool_call' && entry.toolCallId) {
      if (
        isMemoryManageToolName(entry.toolName) ||
        containsPrivateMemoryReference(entry.toolInput, 0) ||
        containsPrivateMemoryReference(entry.content, 0)
      ) {
        tainted.add(entry.toolCallId);
      }
      continue;
    }
    if (entry.kind === 'assistant' && entry.toolCalls?.length) {
      for (const call of entry.toolCalls) {
        if (!call.id) continue;
        if (
          isMemoryManageToolName(call.name) ||
          containsPrivateMemoryReference(call.input, 0) ||
          (typeof call.inputJson === 'string' &&
            (PRIVATE_MEMORY_FILE_RE.test(call.inputJson) || hasMemoryTaintMarkerInContent(call.inputJson)))
        ) {
          tainted.add(call.id);
        }
      }
    }
  }
  return tainted;
}

export function isPrivateMemoryToolEntry(
  entry: SessionTreeEntry,
  taintedToolCallIds?: ReadonlySet<string>,
): boolean {
  if (entry.kind !== 'tool_result' && entry.kind !== 'tool_call') return false;
  if (isMemoryManageToolName(entry.toolName)) return true;
  if (entry.toolCallId && taintedToolCallIds?.has(entry.toolCallId)) return true;
  const tagged = entry as MemoryEntryRecord;
  if (tagged.memoryTainted === true || hasKnownMemoryTargetsArray(tagged.memoryTargets)) return true;
  if (entry.toolInput && containsPrivateMemoryReference(entry.toolInput, 0)) return true;
  return hasMemoryTaintMarkerInContent(entry.content);
}
