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
  /(?:"memoryTainted"\s*:\s*true\b|"memoryTargets"\s*:\s*\[[^\]]*"(?:memory|user)(?:\.md)?")/i;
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

function hasMemoryTaintInValue(value: unknown, depth: number): boolean {
  if (value === null || value === undefined || depth > MAX_SCAN_DEPTH) return false;
  if (Array.isArray(value)) {
    return value.some((item) => hasMemoryTaintInValue(item, depth + 1));
  }
  if (typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  if (rec.memoryTainted === true || hasKnownMemoryTargetsArray(rec.memoryTargets)) return true;
  if (depth === MAX_SCAN_DEPTH) return false;
  for (const child of Object.values(rec)) {
    if (hasMemoryTaintInValue(child, depth + 1)) return true;
  }
  return false;
}

function hasMemoryTaintMarkerInContent(content?: string): boolean {
  if (!content) return false;
  if (!content.includes('memoryTainted') && !content.includes('memoryTargets')) return false;
  const trimmed = content.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    return TRUNCATED_MEMORY_TAINT_RE.test(trimmed);
  }
  try {
    return hasMemoryTaintInValue(JSON.parse(trimmed), 0);
  } catch {
    return TRUNCATED_MEMORY_TAINT_RE.test(trimmed);
  }
}

function containsPrivateMemoryReference(value: unknown, depth: number): boolean {
  if (value === null || value === undefined || depth > MAX_SCAN_DEPTH) return false;
  if (typeof value === 'string') return PRIVATE_MEMORY_FILE_RE.test(value);
  if (Array.isArray(value)) {
    return value.some((item) => containsPrivateMemoryReference(item, depth + 1));
  }
  if (typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  if (rec.memoryTainted === true || hasKnownMemoryTargetsArray(rec.memoryTargets)) return true;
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
      if (isMemoryManageToolName(entry.toolName) || containsPrivateMemoryReference(entry.toolInput, 0)) {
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
          (typeof call.inputJson === 'string' && PRIVATE_MEMORY_FILE_RE.test(call.inputJson))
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
