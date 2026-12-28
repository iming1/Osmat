/**
 * Unit tests for filtered multi-hit search across web client, remote AgentHub synced messages,
 * SidebarSearchHits expandable multi-hit cards, and CommandPaletteModal jump-to-entry navigation.
 * Author: Tanner
 */
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';

interface EffectRecord {
  fn: () => void | (() => void);
  deps?: unknown[];
  cleanup?: () => void;
  pending: boolean;
}

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  effects: EffectRecord[];
  stateIdx: number;
  refIdx: number;
  effectIdx: number;
}

const box = vi.hoisted(() => ({ current: null as HookHarness | null }));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const scheduleEffect = (fn: () => void | (() => void), deps?: unknown[]) => {
    const h = box.current;
    if (!h) return actual.useEffect(fn, deps);
    const idx = h.effectIdx++;
    const prev = h.effects[idx];
    const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length
      || deps.some((d, i) => !Object.is(d, prev.deps![i]));
    if (changed) h.effects[idx] = { fn, deps, cleanup: prev?.cleanup, pending: true };
  };
  return {
    ...actual,
    useId: () => 'filtered-search-test-id',
    useContext: () => new Set<string>(),
    useState(init: unknown) {
      const h = box.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      const setState = (next: unknown) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(h.states[idx]) : next;
      };
      return [h.states[idx], setState];
    },
    useRef(init: unknown) {
      const h = box.current;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useCallback: (fn: unknown) => fn,
    useMemo: (fn: () => unknown) => fn(),
    useEffect: scheduleEffect,
    useLayoutEffect: scheduleEffect,
  };
});

import { searchProductSessions, type SessionSearchHit } from '../src/state/sessionSearchClient';
import { searchSyncedMessages } from '../src/lib/searchSyncedMessages';
import { SidebarSearchHits, type SidebarSearchHitsProps } from '../src/components/SidebarSearchHits';
import { useSessionSearchJump } from '../src/state/useSessionSearchJump';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { ConversationItem, RemoteSessionInfo } from '../src/lib/agenthubRemoteFold';

const HitsFn = (SidebarSearchHits as unknown as { type: (p: SidebarSearchHitsProps) => ReactNode }).type;
const originalFetch = globalThis.fetch;

function createHarness(): HookHarness {
  return { states: [], refs: [], effects: [], stateIdx: 0, refIdx: 0, effectIdx: 0 };
}

function flushEffects(h: HookHarness): void {
  for (const eff of h.effects) {
    if (!eff.pending) continue;
    eff.pending = false;
    eff.cleanup?.();
    const cleanup = eff.fn();
    eff.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
  }
}

function findButtons(node: ReactNode, pred: (props: Record<string, unknown>) => boolean, out: ReactElement[] = []): ReactElement[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findButtons(child, pred, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  const props = node.props as Record<string, unknown>;
  if (node.type === 'button' && pred(props)) out.push(node);
  findButtons(props.children as ReactNode, pred, out);
  return out;
}

afterEach(() => {
  box.current = null;
  globalThis.fetch = originalFetch;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('sessionSearchClient filter forwarding and multi-hit parsing', () => {
  it('forwards role, updatedAfter, workspacePath, groupId, modelId, includeArchived, and hitsPerSession', async () => {
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      query: 'config',
      hits: [
        {
          sessionId: 's1',
          title: 'Config Thread',
          updatedAt: '2026-12-20T10:00:00.000Z',
          entryId: 'e3',
          role: 'assistant',
          snippet: 'latest config snippet',
          matchCount: 3,
          matches: [
            { entryId: 'e3', role: 'assistant', snippet: 'latest config snippet' },
            { entryId: 'e1', role: 'assistant', snippet: 'earlier config snippet' },
          ],
        },
      ],
      count: 1,
      offset: 0,
      limit: 20,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const res = await searchProductSessions({
      query: 'config',
      connectionMode: 'server-hub',
      role: 'assistant',
      updatedAfter: '2026-12-01T00:00:00.000Z',
      workspacePath: '/ws/osmat',
      groupId: 'grp-1',
      modelId: 'gpt-5',
      includeArchived: false,
      hitsPerSession: 5,
    });

    const url = new URL(String(fetchSpy.mock.calls[0]?.[0]), 'http://127.0.0.1:4391');
    expect(url.searchParams.get('role')).toBe('assistant');
    expect(url.searchParams.get('updatedAfter')).toBe('2026-12-01T00:00:00.000Z');
    expect(url.searchParams.get('workspacePath')).toBe('/ws/osmat');
    expect(url.searchParams.get('groupId')).toBe('grp-1');
    expect(url.searchParams.get('modelId')).toBe('gpt-5');
    expect(url.searchParams.get('includeArchived')).toBe('false');
    expect(url.searchParams.get('hitsPerSession')).toBe('5');
    expect(res.ok).toBe(true);
    expect(res.hits[0]?.matchCount).toBe(3);
    expect(res.hits[0]?.matches?.map((m) => m.entryId)).toEqual(['e3', 'e1']);
  });
});

describe('searchSyncedMessages dual-track role/time filtering and multi-hit grouping', () => {
  it('filters remote AgentHub sessions by updatedAfterMs and role, returning multiple ordered hits', async () => {
    const now = Date.parse('2026-12-28T12:00:00.000Z');
    const recentSession: RemoteSessionInfo = {
      runnerId: 'r1',
      hubSessionId: 'hub-recent',
      title: 'Recent Remote Session',
      agent: 'codex',
      workspacePath: '/repo',
      executionState: 'idle',
      controlConnected: false,
      hostGeneration: 'gen-1',
      online: true,
      lastActivityAtMs: now - 3_600_000,
    };
    const oldSession: RemoteSessionInfo = {
      ...recentSession,
      hubSessionId: 'hub-old',
      title: 'Old Remote Session',
      lastActivityAtMs: now - 40 * 86_400_000,
    };
    const activeItems: ConversationItem[] = [
      { id: 'i1', kind: 'user', text: 'First deploy config check' },
      { id: 'i2', kind: 'assistant', text: 'First deploy config answer' },
      { id: 'i3', kind: 'tool', text: 'deploy config command output', command: 'cat deploy.conf' },
      { id: 'i4', kind: 'assistant', text: 'Second deploy config answer' },
    ];
    const hub = {
      sessions: [recentSession, oldSession],
      activeSession: recentSession,
      activeItems,
    } as unknown as AgentHubGlobalStore;

    const ctrl = new AbortController();
    const assistantHits = await searchSyncedMessages(hub, 'deploy config', ctrl.signal, {
      role: 'assistant',
      updatedAfterMs: now - 7 * 86_400_000,
      hitsPerSession: 5,
    });
    expect(assistantHits).toHaveLength(1);
    expect(assistantHits[0]!.session.hubSessionId).toBe('hub-recent');
    expect(assistantHits[0]!.matchCount).toBe(2);
    expect(assistantHits[0]!.matches.map((m) => m.itemId)).toEqual(['i4', 'i2']);

    const toolHits = await searchSyncedMessages(hub, 'deploy config', ctrl.signal, {
      role: 'tool',
      hitsPerSession: 5,
    });
    expect(toolHits).toHaveLength(1);
    expect(toolHits[0]!.matches[0]?.itemId).toBe('i3');
  });
});

describe('SidebarSearchHits expandable multi-hit cards & jump-to-entry', () => {
  it('forwards server-side workspacePath/includeArchived, expands earlier hits, and jumps to selected entryId', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('window', {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      location: new URL('http://127.0.0.1:4391/'),
    });

    const multiHit: SessionSearchHit = {
      sessionId: 'sess-ws',
      title: 'Workspace Config',
      updatedAt: '2026-12-28T10:00:00.000Z',
      entryId: 'e-latest',
      role: 'assistant',
      snippet: 'Latest config snippet',
      matchCount: 3,
      matches: [
        { entryId: 'e-latest', role: 'assistant', snippet: 'Latest config snippet' },
        { entryId: 'e-earlier', role: 'assistant', snippet: 'Earlier config snippet on inactive branch' },
      ],
    };

    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      query: 'config',
      hits: [multiHit],
      count: 1,
      offset: 0,
      limit: 20,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const selectedHits: SessionSearchHit[] = [];
    const h = createHarness();
    box.current = h;

    const renderHits = () => {
      h.stateIdx = 0;
      h.refIdx = 0;
      h.effectIdx = 0;
      return HitsFn({
        query: 'config',
        connectionMode: 'server-hub',
        activeSessionId: '',
        hasMetadataMatches: false,
        workspacePath: '/ws/target',
        includeArchived: false,
        isEn: true,
        onSelectHit: (hit) => selectedHits.push(hit),
      });
    };

    renderHits();
    flushEffects(h);
    await vi.advanceTimersByTimeAsync(220);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const reqUrl = String(fetchSpy.mock.calls[0]?.[0]);
    expect(reqUrl).toContain('workspacePath=%2Fws%2Ftarget');
    expect(reqUrl).toContain('includeArchived=false');
    expect(reqUrl).toContain('hitsPerSession=5');

    // Before expanding: earlier snippet is hidden, expand button is visible
    const collapsedTree = renderHits();
    const collapsedHtml = renderToStaticMarkup(collapsedTree);
    expect(collapsedHtml.replace(/<[^>]+>/g, '')).toContain('Latest config snippet');
    expect(collapsedHtml.replace(/<[^>]+>/g, '')).not.toContain('Earlier config snippet on inactive branch');

    const expandBtns = findButtons(collapsedTree, (p) => String(p.className ?? '').includes('ah-sb-hit-expand'));
    expect(expandBtns).toHaveLength(1);
    (expandBtns[0]!.props as { onClick: () => void }).onClick();

    // After expanding: earlier hit is rendered and clicking it selects e-earlier
    const expandedTree = renderHits();
    const expandedHtml = renderToStaticMarkup(expandedTree);
    expect(expandedHtml.replace(/<[^>]+>/g, '')).toContain('Earlier config snippet on inactive branch');

    const subBtns = findButtons(expandedTree, (p) => String(p.className ?? '').includes('ah-sb-hit-subcard'));
    expect(subBtns).toHaveLength(1);
    (subBtns[0]!.props as { onClick: () => void }).onClick();

    expect(selectedHits).toHaveLength(1);
    expect(selectedHits[0]!.sessionId).toBe('sess-ws');
    expect(selectedHits[0]!.entryId).toBe('e-earlier');

    // Verify useSessionSearchJump switches to inactive branch when jumping to e-earlier
    const mk = (id: string, parentId: string | null): SessionTreeEntry => ({
      id,
      parentId,
      timestamp: '2026-12-28T10:00:00.000Z',
      kind: 'assistant',
      harnessMode: 'pi-sovereign',
      content: `content-${id}`,
    });
    const branchedSession: PersistentChatSession = {
      sessionId: 'sess-ws',
      title: 'Workspace Config',
      createdAt: '2026-12-28T09:00:00.000Z',
      updatedAt: '2026-12-28T10:00:00.000Z',
      pinned: false,
      archived: false,
      workspaceLabel: 'target',
      modelId: 'gpt-5',
      harnessMode: 'pi-sovereign',
      executionPlane: 'cloud-hub',
      activeLeafId: 'e-latest',
      entries: [mk('u1', null), mk('e-earlier', 'u1'), mk('e-latest', 'u1')],
      todos: [],
    };
    const jumpHarness = createHarness();
    box.current = jumpHarness;
    const activeIdRef = { current: 'sess-ws' };
    const switchBranch = vi.fn(async () => true);
    const renderJump = () => {
      jumpHarness.stateIdx = 0;
      jumpHarness.refIdx = 0;
      return useSessionSearchJump({
        applySessionSelection: (sid) => { activeIdRef.current = sid; },
        loadHistory: async () => branchedSession,
        switchSessionBranchLeaf: switchBranch,
        sessionsRef: { current: [branchedSession] },
        activeSessionIdRef: activeIdRef,
        streamingRunRef: { current: null },
      });
    };

    const { jumpToSessionEntry } = renderJump();
    await jumpToSessionEntry(selectedHits[0]!.sessionId, selectedHits[0]!.entryId, 'config');
    expect(switchBranch).toHaveBeenCalledWith('sess-ws', 'e-earlier');
    expect(renderJump().searchJumpTarget).toEqual({
      sessionId: 'sess-ws',
      entryId: 'e-earlier',
      query: 'config',
    });
  });
});
