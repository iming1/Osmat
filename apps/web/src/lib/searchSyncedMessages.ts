import { peekRemoteSession } from '../state/agentHubPreload';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { SessionSearchRoleFilter } from '../state/sessionSearchClient';
import type { PaletteEntry } from '../components/commandPaletteItems';
import { buildAgentHubSidebarModel, getAgentBrandMeta } from './agenthubSessionTree';
import type { RemoteDiscoveryCandidate, RemoteRunnerInfo } from './agenthubRemoteFold';
import { foldRemoteEvents, splitThinkingContent, type RemoteSessionInfo } from './agenthubRemoteFold';

export interface SyncedMessageSearchOptions {
  role?: SessionSearchRoleFilter;
  updatedAfterMs?: number;
  hitsPerSession?: number;
}

export interface SyncedMessageMatch {
  itemId: string;
  role: 'user' | 'assistant' | 'tool';
  snippet: string;
}

export interface SyncedMessageSessionHit {
  session: RemoteSessionInfo;
  snippet: string;
  role?: 'user' | 'assistant' | 'tool';
  matchCount: number;
  matches: SyncedMessageMatch[];
}

export function discoverySearchEntries(
  hub: AgentHubGlobalStore, open: (runner: RemoteRunnerInfo, candidate: RemoteDiscoveryCandidate) => void,
) {
  if (!hub.runners?.some(runner => runner.candidates?.length)) return [];
  const { items } = buildAgentHubSidebarModel({
    runners: hub.runners, sessions: hub.sessions, selectedRunnerId: 'all', selectedAgentId: 'all',
    pendingCountForSession: hub.pendingCountForSession ?? (() => 0), searchQuery: '',
  });
  const entries: PaletteEntry[] = [];
  for (const item of items) {
    const runner = hub.runners.find(candidate => candidate.id === item.runnerId);
    if (!runner?.online) continue;
    for (const row of [item, ...item.childItems ?? []]) {
      const candidate = row.candidate;
      if (!row.canOpen || row.kind !== 'candidate' || !candidate) continue;
      entries.push({
        id: row.key, group: 'remote', capBucket: 'remoteSessions', label: row.title, updated: row.lastActivityAtMs,
        agent: candidate.provider,
        badge: getAgentBrandMeta(candidate.provider).label, keywords: `${runner.deviceName} ${candidate.provider} ${candidate.workspacePath}`,
        run: () => open(runner, { ...candidate, resumable: false }),
      });
    }
  }
  return entries;
}

function matchesSyncedRole(kind: string, role?: SessionSearchRoleFilter): kind is 'user' | 'assistant' | 'tool' {
  if (!role || role === 'all') return kind === 'user' || kind === 'assistant' || kind === 'tool';
  return kind === role;
}

function extractSyncedItemText(item: {
  kind: string;
  text: string;
  title?: string;
  command?: string;
  description?: string;
  output?: string;
}): string {
  if (item.kind === 'tool') {
    return [item.title, item.command, item.description, item.output, item.text]
      .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
      .join(' ')
      .replace(/\s+/g, ' ');
  }
  return splitThinkingContent(item.text, true).cleanText.replace(/\s+/g, ' ');
}

export async function searchSyncedMessages(
  hub: AgentHubGlobalStore,
  query: string,
  signal: AbortSignal,
  options?: SyncedMessageSearchOptions,
): Promise<SyncedMessageSessionHit[]> {
  const hits: SyncedMessageSessionHit[] = [];
  const needle = query.trim().toLowerCase();
  if (!needle) return hits;
  const role = options?.role;
  const updatedAfterMs = options?.updatedAfterMs;
  const hitsPerSession = Math.max(1, Math.min(20, Math.trunc(options?.hitsPerSession ?? 1)));
  let deadline = performance.now() + 6;
  const yieldToInput = async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
    deadline = performance.now() + 6;
  };
  for (const session of hub.sessions) {
    if (performance.now() >= deadline) await yieldToInput();
    if (signal.aborted) return [];
    if (updatedAfterMs !== undefined) {
      if (session.lastActivityAtMs === undefined || session.lastActivityAtMs < updatedAfterMs) continue;
    }
    const active = hub.activeSession?.runnerId === session.runnerId && hub.activeSession.hubSessionId === session.hubSessionId;
    const cached = active ? undefined : peekRemoteSession(session);
    const items = active ? hub.activeItems : cached?.prepared?.transcript.items ??
      (cached && foldRemoteEvents(cached.events, session.hubSessionId, cached.commands).items);
    if (!items) continue;
    let matchCount = 0;
    const matches: SyncedMessageMatch[] = [];
    for (let idx = items.length - 1; idx >= 0; idx -= 1) {
      const item = items[idx]!;
      if (!matchesSyncedRole(item.kind, role)) continue;
      if (performance.now() >= deadline) await yieldToInput();
      if (signal.aborted) return [];
      const text = extractSyncedItemText(item);
      const pos = text.toLowerCase().indexOf(needle);
      if (pos === -1) continue;
      matchCount += 1;
      if (matches.length < hitsPerSession) {
        matches.push({
          itemId: item.id,
          role: item.kind,
          snippet: text.slice(Math.max(0, pos - 32), pos + needle.length + 70),
        });
      }
    }
    if (matchCount > 0 && matches.length > 0) {
      const primary = matches[0]!;
      hits.push({
        session,
        snippet: primary.snippet,
        role: primary.role,
        matchCount,
        matches,
      });
    }
  }
  return hits;
}
