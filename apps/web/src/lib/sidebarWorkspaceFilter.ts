/**
 * Osmat — Pure canonical workspace normalization & sidebar filter option builders (`sidebarWorkspaceFilter.ts`).
 * Unifies Osmat native (`kind: 'local'`) and AgentHub remote session workspace paths into
 * deduplicated canonical keys while excluding opaque internal `ws-*` IDs.
 * Author: Tanner
 */
import {
  extractWorkspaceBasename,
  isOpaqueWorkspaceId,
  normalizeReadableWorkspacePath,
} from './agenthubWorkspaceFormat';

export interface WorkspaceFilterOption {
  id: string;
  label: string;
  count: number;
  displayPath?: string;
  duplicateLabel?: boolean;
}

export interface WorkspacePathCarrier {
  workspacePath?: string;
  workspaceLeaf?: string;
}

/**
 * Returns a canonical workspace key for filtering and deduplication across local and remote sessions.
 * - Normalizes slashes, drive syntax (`D: Workspace/...` -> `D:/Workspace/...`), and trailing slashes.
 * - Lowercases Windows drive paths (`C:/...`) and `~/...` paths so identical folders merge cleanly.
 * - Excludes empty paths, `.`, and opaque internal `ws-*` IDs lacking readable paths.
 */
export function canonicalWorkspaceKey(rawPath: string | undefined): string {
  const normalized = normalizeReadableWorkspacePath(rawPath);
  if (!normalized || normalized === '.' || isOpaqueWorkspaceId(normalized)) return '';
  const basename = extractWorkspaceBasename(normalized);
  if (!basename || isOpaqueWorkspaceId(basename)) return '';
  if (/^[A-Za-z]:\//.test(normalized) || normalized.startsWith('~/')) {
    return normalized.toLowerCase();
  }
  return normalized;
}

function prefersReadableCasing(candidate: string, existing: string): boolean {
  return /[A-Z]/.test(candidate.slice(2)) && !/[A-Z]/.test(existing.slice(2));
}

export function buildWorkspaceFilterOptions(
  items: readonly WorkspacePathCarrier[],
  selectedWorkspaceKey: string,
  isEn: boolean,
): WorkspaceFilterOption[] {
  const groups = new Map<string, { displayPath: string; count: number }>();

  for (const item of items) {
    const normalized = normalizeReadableWorkspacePath(item.workspacePath);
    const key = canonicalWorkspaceKey(normalized);
    if (!key) continue;
    const prev = groups.get(key);
    if (prev) {
      prev.count += 1;
      if (prefersReadableCasing(normalized, prev.displayPath)) {
        prev.displayPath = normalized;
      }
    } else {
      groups.set(key, { displayPath: normalized, count: 1 });
    }
  }

  const targetKey = selectedWorkspaceKey === 'all'
    ? 'all'
    : (canonicalWorkspaceKey(selectedWorkspaceKey) || selectedWorkspaceKey);

  if (targetKey !== 'all' && !groups.has(targetKey)) {
    const normalizedTarget = normalizeReadableWorkspacePath(selectedWorkspaceKey) || selectedWorkspaceKey;
    groups.set(targetKey, { displayPath: normalizedTarget, count: 0 });
  }

  const rawEntries = Array.from(groups.entries()).map(([id, entry]) => ({
    id,
    label: extractWorkspaceBasename(entry.displayPath) || entry.displayPath,
    count: entry.count,
    displayPath: entry.displayPath,
  }));

  rawEntries.sort((left, right) =>
    right.count - left.count
    || left.label.localeCompare(right.label)
    || left.id.localeCompare(right.id),
  );

  const labelCounts = new Map<string, number>();
  for (const entry of rawEntries) {
    const lower = entry.label.toLowerCase();
    labelCounts.set(lower, (labelCounts.get(lower) ?? 0) + 1);
  }

  const workspaceEntries: WorkspaceFilterOption[] = rawEntries.map((entry) => ({
    ...entry,
    duplicateLabel: (labelCounts.get(entry.label.toLowerCase()) ?? 0) > 1,
  }));

  return [
    { id: 'all', label: isEn ? 'All workspaces' : '全部工作区', count: items.length },
    ...workspaceEntries,
  ];
}
