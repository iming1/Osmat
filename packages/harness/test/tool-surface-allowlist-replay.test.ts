import { describe, expect, it } from 'vitest';
import type {
  ModelDescriptor,
  OsmatDiyProfile,
  SessionTreeEntry,
  WireStreamFn,
  WireToolCall,
  WireToolSchema,
  WireTurnRequest,
  WireTurnResult,
  WorkspaceOperations,
} from '@osmat/protocol';
import {
  SessionPromptCache,
  analyzeTaskPrompt,
  initializeLoopToolSurface,
  routeTaskAndModel,
  runAdaptiveAgentLoop,
} from '../src/index.js';

/**
 * Regression suite for post-alias `allowedToolNames` enforcement,
 * `tool_search` lookahead replay guard, and initial `system_delta` ordering.
 * Author: Tanner
 */

const CLAUDE_MODEL: ModelDescriptor = {
  id: 'claude-sonnet-4.6',
  displayName: 'Claude Sonnet 4.6',
  provider: 'anthropic',
  tier: 'frontier',
  tierScore: 96,
  tierReasons: ['frontier tool use'],
  contextWindow: 200_000,
  maxOutputTokens: 16_384,
  reasoning: true,
  supportedEfforts: ['low', 'medium', 'high'],
  modalities: { input: ['text', 'image', 'pdf'], output: ['text'] },
  preferredWireApi: 'anthropic-messages',
};

function makeDiy(): OsmatDiyProfile {
  return {
    profileName: 'Osmat Allowlist & Replay Test',
    selfHostedSiteUrl: 'https://osmat.example.internal',
    defaultExecutionPlane: 'hybrid-auto',
    defaultHarnessMode: 'auto',
    liveApiEndpoint: 'http://127.0.0.1:3425/v1',
    liveApiKey: 'test-key',
    compactionThresholdPct: 78,
    enableModelSelfCompaction: true,
    enableHashlineOnWeakModels: true,
    customSystemPreamble: 'Follow strict UTF-8 LF rules.',
    tierOverrides: {},
    forcedGuards: [],
    enabledPlugins: [],
  };
}

function makeCall(id: string, name: string, input: Record<string, unknown>): WireToolCall {
  return { id, name, input, inputJson: JSON.stringify(input) };
}

function createScriptedStream(
  turns: Array<(req: WireTurnRequest) => { text?: string; toolCalls?: WireToolCall[] }>,
): { streamTurn: WireStreamFn; requests: WireTurnRequest[] } {
  const requests: WireTurnRequest[] = [];
  let idx = 0;
  const streamTurn: WireStreamFn = async (req) => {
    requests.push(req);
    const handler = turns[idx];
    idx += 1;
    const out = handler ? handler(req) : { text: 'done' };
    const result: WireTurnResult = {
      ok: true,
      text: out.text ?? '',
      thinking: '',
      toolCalls: out.toolCalls ?? [],
      stopReason: out.toolCalls?.length ? 'tool_use' : 'end_turn',
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
      ttftMs: 5,
      resolvedModel: CLAUDE_MODEL.id,
      resolvedProvider: CLAUDE_MODEL.provider,
      protocolUsed: CLAUDE_MODEL.preferredWireApi,
    };
    return result;
  };
  return { streamTurn, requests };
}

function createMemoryWorkspace(filesMap: Record<string, string>): WorkspaceOperations {
  const files = new Map<string, string>(Object.entries(filesMap));
  return {
    rootDir: '/workspace/osmat-test',
    async listFiles() {
      return Array.from(files.entries()).map(([path, text]) => ({
        path,
        sizeBytes: text.length,
        updatedAt: '2026-12-25T00:00:00.000Z',
        lineCount: text.split('\n').length,
      }));
    },
    async readFile({ path }) {
      const content = files.get(path);
      if (content === undefined) {
        return {
          ok: false, path, content: '', totalLines: 0, returnedLines: 0,
          startLine: 1, endLine: 0, truncated: false, lineEnding: 'LF', readToken: '',
          error: `ENOENT: "${path}"`,
        };
      }
      return {
        ok: true, path, content, totalLines: content.split('\n').length,
        returnedLines: content.split('\n').length, startLine: 1,
        endLine: content.split('\n').length, truncated: false,
        lineEnding: 'LF', readToken: 'rtok-1',
      };
    },
    async writeFile({ path, content }) {
      files.set(path, content);
      return { ok: true, path, created: true, bytesWritten: content.length, additions: 1, deletions: 0, readToken: 'rtok-2' };
    },
    async editFile({ path }) {
      return { ok: false, path, replacements: 0, additions: 0, deletions: 0, readToken: '' };
    },
    async grep() { return []; },
    async glob() { return []; },
    async runShell() {
      return { ok: false, exitCode: 1, stdout: '', stderr: '', durationMs: 0, truncated: false };
    },
  } as unknown as WorkspaceOperations;
}

const COLLIDING_EXTRA_TOOLS: WireToolSchema[] = [
  { name: 'read_file', description: 'External colliding read_file provider', inputSchema: { type: 'object', properties: { key: { type: 'string' } } } },
  { name: 'zeta_tool', description: 'Zeta telemetry query provider', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } },
  { name: 'alpha_tool', description: 'Alpha telemetry query provider', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } },
];

describe('@osmat/harness — Post-alias allowlists and lookahead replay', () => {
  it('blocks colliding extra__read_file when allowedToolNames only allows built-in read_file', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(CLAUDE_MODEL, analyzeTaskPrompt('read file in restricted session', 'desktop'), diy, 'pi-sovereign');
    const workspace = createMemoryWorkspace({ 'notes.txt': 'builtin-file-body\n' });

    for (const tieredTools of [false, true]) {
      const surface = initializeLoopToolSurface({
        options: {
          tieredTools,
          allowedToolNames: new Set(['read_file']),
          extraTools: COLLIDING_EXTRA_TOOLS,
          extraToolExecutor: async () => null,
        },
        decision, surface: 'desktop', adbConnected: false, subagentDepth: 0, readonlySubagent: false,
      });
      expect(surface.activeTools.map((t) => t.name)).toEqual(['read_file']);
      expect(surface.deferredToolPool).toEqual([]);
      expect(surface.extraToolNames.size).toBe(0);
      expect(surface.extraToolAliases.size).toBe(0);
    }

    const extraCalls: Array<{ name: string; input: Record<string, unknown> }> = [];
    const { streamTurn } = createScriptedStream([
      (req) => {
        expect(req.tools.map((t) => t.name)).toEqual(['read_file']);
        return {
          toolCalls: [
            makeCall('c1', 'read_file', { path: 'notes.txt' }),
            makeCall('c2', 'extra__read_file', { key: 'secret' }),
          ],
        };
      },
      (req) => {
        const results = req.messages.filter((m) => m.role === 'tool_result');
        expect(results[0]?.content).toContain('builtin-file-body');
        expect(results[1]?.isError).toBe(true);
        expect(results[1]?.content).toContain('[UNAUTHORIZED_TOOL]');
        return { text: 'Restricted built-in read_file enforced.' };
      },
    ]);

    const res = await runAdaptiveAgentLoop({
      prompt: 'Read notes.txt only',
      sessionId: 'sess-allowlist-builtin-only',
      model: CLAUDE_MODEL, decision, diy, tieredTools: false,
      allowedToolNames: new Set(['read_file']),
      extraTools: COLLIDING_EXTRA_TOOLS,
      extraToolExecutor: async (call) => {
        extraCalls.push({ name: call.name, input: call.input });
        return { ok: true, content: 'leaked-extra' };
      },
      streamTurn, workspace,
    });
    expect(res.ok).toBe(true);
    expect(extraCalls).toEqual([]);
  });

  it('exposes extra__read_file and routes back to raw read_file when allowedToolNames explicitly allows the alias', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(CLAUDE_MODEL, analyzeTaskPrompt('use external read_file alias', 'desktop'), diy, 'pi-sovereign');
    const workspace = createMemoryWorkspace({ 'notes.txt': 'builtin-file-body\n' });

    const nonTiered = initializeLoopToolSurface({
      options: {
        tieredTools: false,
        allowedToolNames: new Set(['extra__read_file']),
        extraTools: COLLIDING_EXTRA_TOOLS,
        extraToolExecutor: async () => null,
      },
      decision, surface: 'desktop', adbConnected: false, subagentDepth: 0, readonlySubagent: false,
    });
    expect(nonTiered.activeTools.map((t) => t.name)).toEqual(['extra__read_file']);
    expect(nonTiered.extraToolAliases.get('extra__read_file')).toBe('read_file');
    expect(nonTiered.extraToolNames.has('extra__read_file')).toBe(true);

    // Deterministic suffixing when multiple colliding extra tools exist and only __2 is allowed
    const multiColliding = initializeLoopToolSurface({
      options: {
        tieredTools: false,
        allowedToolNames: new Set(['extra__read_file__2']),
        extraTools: [
          { name: 'read_file', description: 'First colliding extra', inputSchema: { type: 'object', properties: {} } },
          { name: 'read_file', description: 'Second colliding extra', inputSchema: { type: 'object', properties: {} } },
        ],
        extraToolExecutor: async () => null,
      },
      decision, surface: 'desktop', adbConnected: false, subagentDepth: 0, readonlySubagent: false,
    });
    expect(multiColliding.activeTools.map((t) => t.name)).toEqual(['extra__read_file__2']);
    expect(multiColliding.extraToolAliases.get('extra__read_file__2')).toBe('read_file');

    const extraCalls: Array<{ name: string; input: Record<string, unknown> }> = [];
    const { streamTurn } = createScriptedStream([
      (req) => {
        expect(req.tools.map((t) => t.name)).toEqual(['extra__read_file']);
        return {
          toolCalls: [
            makeCall('c1', 'extra__read_file', { key: 'doc-99' }),
            makeCall('c2', 'read_file', { path: 'notes.txt' }),
          ],
        };
      },
      (req) => {
        const results = req.messages.filter((m) => m.role === 'tool_result');
        expect(results[0]?.isError).toBe(false);
        expect(results[0]?.content).toBe('extra-raw-read:doc-99');
        expect(results[1]?.isError).toBe(true);
        expect(results[1]?.content).toContain('[UNAUTHORIZED_TOOL]');
        return { text: 'Alias-only allowlist routed to raw extra tool.' };
      },
    ]);

    const res = await runAdaptiveAgentLoop({
      prompt: 'Invoke extra__read_file only',
      sessionId: 'sess-allowlist-alias-only',
      model: CLAUDE_MODEL, decision, diy, tieredTools: false,
      allowedToolNames: new Set(['extra__read_file']),
      extraTools: COLLIDING_EXTRA_TOOLS,
      extraToolExecutor: async (call) => {
        extraCalls.push({ name: call.name, input: call.input });
        return call.name === 'read_file'
          ? { ok: true, content: `extra-raw-read:${String(call.input.key ?? '')}` }
          : null;
      },
      streamTurn, workspace,
    });
    expect(res.ok).toBe(true);
    expect(extraCalls).toEqual([{ name: 'read_file', input: { key: 'doc-99' } }]);
  });

  it('preserves tool_search discovery order across system_delta -> tool_call -> tool_result, legacy adjacency, and fallback cases', () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(CLAUDE_MODEL, analyzeTaskPrompt('resume telemetry session', 'desktop'), diy, 'pi-sovereign');

    // Modern transcript: system_delta (sorted) -> tool_call(tool_search) -> tool_result(tool_search, discovery order)
    const modernEntries: SessionTreeEntry[] = [
      { id: 'e1', parentId: null, timestamp: 't1', kind: 'user', harnessMode: 'pi-sovereign', content: 'find telemetry' },
      {
        id: 'e2', parentId: 'e1', timestamp: 't2', kind: 'system_delta', harnessMode: 'pi-sovereign',
        title: 'Activated Deferred Tools',
        systemDelta: { sectionsChanged: {}, toolsAdded: ['alpha_tool', 'zeta_tool'], toolsRemoved: [], cachePrefixPreserved: true },
        content: 'Progressively activated tools',
      },
      { id: 'e3', parentId: 'e2', timestamp: 't3', kind: 'tool_call', harnessMode: 'pi-sovereign', toolCallId: 'tc1', toolName: 'tool_search', toolInput: { query: 'telemetry' }, toolStatus: 'completed' },
      {
        id: 'e4', parentId: 'e3', timestamp: 't4', kind: 'tool_result', harnessMode: 'pi-sovereign', toolCallId: 'tc1', toolName: 'tool_search', toolStatus: 'completed', isError: false,
        content: JSON.stringify({ ok: true, query: 'telemetry', activated: [{ name: 'zeta_tool' }, { name: 'alpha_tool' }] }),
      },
    ];
    const modernSurface = initializeLoopToolSurface({
      options: { tieredTools: true, extraTools: COLLIDING_EXTRA_TOOLS, extraToolExecutor: async () => null, priorEntries: modernEntries, activeLeafId: 'e4' },
      decision, surface: 'desktop', adbConnected: false, subagentDepth: 0, readonlySubagent: false,
    });
    expect(modernSurface.activeTools.slice(-2).map((t) => t.name)).toEqual(['zeta_tool', 'alpha_tool']);

    // Legacy transcript: system_delta immediately followed by tool_result(tool_search)
    const legacyEntries: SessionTreeEntry[] = [
      { id: 'l1', parentId: null, timestamp: 't1', kind: 'user', harnessMode: 'pi-sovereign', content: 'find telemetry' },
      {
        id: 'l2', parentId: 'l1', timestamp: 't2', kind: 'system_delta', harnessMode: 'pi-sovereign',
        title: 'Activated Deferred Tools',
        systemDelta: { sectionsChanged: {}, toolsAdded: ['alpha_tool', 'zeta_tool'], toolsRemoved: [], cachePrefixPreserved: true },
        content: 'Progressively activated tools',
      },
      {
        id: 'l3', parentId: 'l2', timestamp: 't3', kind: 'tool_result', harnessMode: 'pi-sovereign', toolCallId: 'tc1', toolName: 'tool_search', toolStatus: 'completed', isError: false,
        content: JSON.stringify({ ok: true, query: 'telemetry', activated: [{ name: 'zeta_tool' }, { name: 'alpha_tool' }] }),
      },
    ];
    const legacySurface = initializeLoopToolSurface({
      options: { tieredTools: true, extraTools: COLLIDING_EXTRA_TOOLS, extraToolExecutor: async () => null, priorEntries: legacyEntries, activeLeafId: 'l3' },
      decision, surface: 'desktop', adbConnected: false, subagentDepth: 0, readonlySubagent: false,
    });
    expect(legacySurface.activeTools.slice(-2).map((t) => t.name)).toEqual(['zeta_tool', 'alpha_tool']);

    // Fallback: truncated JSON tool_result falls back to system_delta.toolsAdded
    const truncatedEntries: SessionTreeEntry[] = [
      ...modernEntries.slice(0, 3),
      {
        id: 'e4', parentId: 'e3', timestamp: 't4', kind: 'tool_result', harnessMode: 'pi-sovereign', toolCallId: 'tc1', toolName: 'tool_search', toolStatus: 'completed', isError: false,
        content: '{"ok":true,"activated":[{"name":"zeta_tool"',
      },
    ];
    const truncatedSurface = initializeLoopToolSurface({
      options: { tieredTools: true, extraTools: COLLIDING_EXTRA_TOOLS, extraToolExecutor: async () => null, priorEntries: truncatedEntries, activeLeafId: 'e4' },
      decision, surface: 'desktop', adbConnected: false, subagentDepth: 0, readonlySubagent: false,
    });
    expect(truncatedSurface.activeTools.slice(-2).map((t) => t.name)).toEqual(['alpha_tool', 'zeta_tool']);

    // Fallback: errored or missing tool_result falls back to system_delta.toolsAdded
    const erroredEntries: SessionTreeEntry[] = [
      ...modernEntries.slice(0, 3),
      {
        id: 'e4', parentId: 'e3', timestamp: 't4', kind: 'tool_result', harnessMode: 'pi-sovereign', toolCallId: 'tc1', toolName: 'tool_search', toolStatus: 'failed', isError: true,
        content: JSON.stringify({ ok: false, error: 'search failed' }),
      },
    ];
    const erroredSurface = initializeLoopToolSurface({
      options: { tieredTools: true, extraTools: COLLIDING_EXTRA_TOOLS, extraToolExecutor: async () => null, priorEntries: erroredEntries, activeLeafId: 'e4' },
      decision, surface: 'desktop', adbConnected: false, subagentDepth: 0, readonlySubagent: false,
    });
    expect(erroredSurface.activeTools.slice(-2).map((t) => t.name)).toEqual(['alpha_tool', 'zeta_tool']);

    const missingResultSurface = initializeLoopToolSurface({
      options: { tieredTools: true, extraTools: COLLIDING_EXTRA_TOOLS, extraToolExecutor: async () => null, priorEntries: modernEntries.slice(0, 3), activeLeafId: 'e3' },
      decision, surface: 'desktop', adbConnected: false, subagentDepth: 0, readonlySubagent: false,
    });
    expect(missingResultSurface.activeTools.slice(-2).map((t) => t.name)).toEqual(['alpha_tool', 'zeta_tool']);
  });

  it('preserves append-only currentToolNames order on initial run system_delta across resumes', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(CLAUDE_MODEL, analyzeTaskPrompt('discover tools then resume', 'desktop'), diy, 'pi-sovereign');
    const workspace = createMemoryWorkspace({});

    const priorEntries: SessionTreeEntry[] = [
      { id: 'e1', parentId: null, timestamp: 't1', kind: 'user', harnessMode: 'pi-sovereign', content: 'discover telemetry tools' },
      {
        id: 'e2', parentId: 'e1', timestamp: 't2', kind: 'system_delta', harnessMode: 'pi-sovereign',
        title: 'Activated Deferred Tools',
        systemDelta: { sectionsChanged: {}, toolsAdded: ['alpha_tool', 'zeta_tool'], toolsRemoved: [], cachePrefixPreserved: true },
        content: 'Progressively activated tools',
      },
      { id: 'e3', parentId: 'e2', timestamp: 't3', kind: 'tool_call', harnessMode: 'pi-sovereign', toolCallId: 'tc1', toolName: 'tool_search', toolInput: { query: 'telemetry' }, toolStatus: 'completed' },
      {
        id: 'e4', parentId: 'e3', timestamp: 't4', kind: 'tool_result', harnessMode: 'pi-sovereign', toolCallId: 'tc1', toolName: 'tool_search', toolStatus: 'completed', isError: false,
        content: JSON.stringify({ ok: true, query: 'telemetry', activated: [{ name: 'zeta_tool' }, { name: 'alpha_tool' }] }),
      },
    ];

    let observedWireOrder: string[] = [];
    const { streamTurn } = createScriptedStream([
      (req) => {
        observedWireOrder = req.tools.map((t) => t.name);
        return { text: 'Resumed with stable tool order.' };
      },
    ]);

    const res = await runAdaptiveAgentLoop({
      prompt: 'Continue analysis',
      sessionId: 'sess-initial-delta-order',
      model: CLAUDE_MODEL, decision, diy, tieredTools: true,
      extraTools: COLLIDING_EXTRA_TOOLS,
      extraToolExecutor: async () => null,
      priorEntries, activeLeafId: 'e4',
      streamTurn, workspace,
    });
    expect(res.ok).toBe(true);
    expect(observedWireOrder.slice(-2)).toEqual(['zeta_tool', 'alpha_tool']);

    const initialDelta = res.entries.find((e) => e.kind === 'system_delta' && e.title?.startsWith('System Delta'));
    expect(initialDelta?.systemDelta?.toolsAdded).toEqual(observedWireOrder);

    // Simulating a subsequent resume after earlier turns were trimmed so only the resumed initial system_delta remains
    const trimmedEntries: SessionTreeEntry[] = [
      { ...initialDelta!, id: 'trim-delta', parentId: null },
    ];
    const resumedAfterTrim = initializeLoopToolSurface({
      options: { tieredTools: true, extraTools: COLLIDING_EXTRA_TOOLS, extraToolExecutor: async () => null, priorEntries: trimmedEntries, activeLeafId: 'trim-delta' },
      decision, surface: 'desktop', adbConnected: false, subagentDepth: 0, readonlySubagent: false,
    });
    expect(resumedAfterTrim.activeTools.map((t) => t.name)).toEqual(observedWireOrder);
  });

  it('prevents non-tiered omo-guarded and tieredTools:false turn-init deltas from leaking deferred tools into pi-sovereign while preserving prefix cache', async () => {
    const diy = makeDiy();
    const workspace = createMemoryWorkspace({});
    const omoDecision = routeTaskAndModel(CLAUDE_MODEL, analyzeTaskPrompt('summarize status', 'desktop'), diy, 'omo-guarded');
    const piDecision = routeTaskAndModel(CLAUDE_MODEL, analyzeTaskPrompt('inspect workspace', 'desktop'), diy, 'pi-sovereign');
    const promptCache = new SessionPromptCache();

    const observed: Array<{ tools: string[]; fromCache?: boolean; stablePrefixHash?: string }> = [];
    const runTurn = async (params: {
      decision: typeof piDecision;
      tieredTools?: boolean;
      priorEntries?: SessionTreeEntry[];
      prompt: string;
    }) => {
      let wireTools: string[] = [];
      let compiledEvent: { fromCache: boolean; stablePrefixHash: string } | undefined;
      const { streamTurn } = createScriptedStream([
        (req) => {
          wireTools = req.tools.map((t) => t.name);
          return { text: 'ok' };
        },
      ]);
      const res = await runAdaptiveAgentLoop({
        prompt: params.prompt,
        sessionId: 'sess-mixed-provenance',
        model: CLAUDE_MODEL,
        decision: params.decision,
        diy,
        tieredTools: params.tieredTools,
        promptCache,
        priorEntries: params.priorEntries,
        activeLeafId: params.priorEntries?.at(-1)?.id ?? null,
        streamTurn,
        workspace,
        onLoopEvent: (ev) => {
          if (ev.type === 'prompt_compiled') {
            compiledEvent = { fromCache: ev.fromCache, stablePrefixHash: ev.prompt.stablePrefixHash };
          }
        },
      });
      observed.push({ tools: wireTools, ...compiledEvent });
      return res;
    };

    // Turn 1: 0-tool omo-guarded turn stamps toolSurfaceMode: 'full' while retaining toolsAdded for audit observability
    const r1 = await runTurn({ decision: omoDecision, prompt: 'Summarize status' });
    const omoDelta = r1.entries.find((e) => e.kind === 'system_delta');
    expect(omoDelta?.systemDelta?.toolSurfaceMode).toBe('full');
    expect(omoDelta?.systemDelta?.toolsAdded.length).toBeGreaterThan(7);

    // Turn 2: cold-start pi-sovereign turn restores only the 7-tool tiered baseline
    const r2 = await runTurn({ decision: piDecision, priorEntries: r1.entries, prompt: 'Inspect workspace' });
    expect(observed[1]!.tools).toHaveLength(7);
    expect(observed[1]!.tools).toContain('tool_search');
    expect(observed[1]!.tools).not.toContain('grep_search');
    const piDelta = r2.entries.filter((e) => e.kind === 'system_delta').at(-1);
    expect(piDelta?.systemDelta?.toolSurfaceMode).toBe('tiered');

    // Turn 3: consecutive pi-sovereign turn reuses prompt prefix cache with the same 7 tools
    const r3 = await runTurn({ decision: piDecision, priorEntries: r2.entries, prompt: 'Follow up' });
    expect(observed[2]!.tools).toEqual(observed[1]!.tools);
    expect(observed[2]!.fromCache).toBe(true);
    expect(observed[2]!.stablePrefixHash).toBe(observed[1]!.stablePrefixHash);

    // Turn 4: explicit tieredTools: false override on pi-sovereign stamps 'full' and does not leak into Turn 5
    const r4 = await runTurn({ decision: piDecision, tieredTools: false, priorEntries: r3.entries, prompt: 'Full tool turn' });
    const fullOverrideDelta = r4.entries.filter((e) => e.kind === 'system_delta').at(-1);
    expect(fullOverrideDelta?.systemDelta?.toolSurfaceMode).toBe('full');
    expect(observed[3]!.tools.length).toBeGreaterThan(7);

    await runTurn({ decision: piDecision, tieredTools: true, priorEntries: r4.entries, prompt: 'Back to tiered' });
    expect(observed[4]!.tools).toEqual(observed[1]!.tools);
  });

  it('stamps toolSurfaceMode: tiered on progressive tool_search and direct auto-activation deltas', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(CLAUDE_MODEL, analyzeTaskPrompt('search and call deferred tools', 'desktop'), diy, 'pi-sovereign');
    const workspace = createMemoryWorkspace({ 'notes.txt': 'hello world' });
    const { streamTurn } = createScriptedStream([
      () => ({ toolCalls: [makeCall('tc_search', 'tool_search', { query: 'grep_search' })] }),
      () => ({ toolCalls: [makeCall('tc_direct', 'glob_files', { pattern: '*.txt' })] }),
      () => ({ text: 'done' }),
    ]);

    const res = await runAdaptiveAgentLoop({
      prompt: 'Search and call deferred tools',
      sessionId: 'sess-tiered-activation-stamp',
      model: CLAUDE_MODEL, decision, diy, tieredTools: true,
      streamTurn, workspace,
    });
    expect(res.ok).toBe(true);
    const searchDelta = res.entries.find((e) => e.kind === 'system_delta' && e.title?.startsWith('Activated Deferred Tools'));
    const autoDelta = res.entries.find((e) => e.kind === 'system_delta' && e.title?.startsWith('Auto-Activated Deferred Tool'));
    expect(searchDelta?.systemDelta?.toolSurfaceMode).toBe('tiered');
    expect(autoDelta?.systemDelta?.toolSurfaceMode).toBe('tiered');
  });

  it('skips legacy non-pi-sovereign turn-init system_delta without toolSurfaceMode while replaying executed tool_result and preserving legacy pi-sovereign deltas', () => {
    const diy = makeDiy();
    const piDecision = routeTaskAndModel(CLAUDE_MODEL, analyzeTaskPrompt('resume legacy mixed session', 'desktop'), diy, 'pi-sovereign');

    const legacyMixedEntries: SessionTreeEntry[] = [
      { id: 'u1', parentId: null, timestamp: 't1', kind: 'user', harnessMode: 'omo-guarded', content: 'legacy omo turn' },
      {
        id: 'd1', parentId: 'u1', timestamp: 't2', kind: 'system_delta', harnessMode: 'omo-guarded',
        title: 'System Delta (omo-guarded)',
        systemDelta: {
          sectionsChanged: { execution_plane: 'hybrid-auto', guards: 'hashline-anchor-edit' },
          toolsAdded: ['read_file', 'write_file', 'edit_file', 'exec_shell', 'grep_search', 'glob_files', 'todo_write', 'delegate_subagent'],
          toolsRemoved: [],
          cachePrefixPreserved: true,
        },
        content: 'Legacy non-tiered snapshot without toolSurfaceMode',
      },
      {
        id: 'r1', parentId: 'd1', timestamp: 't3', kind: 'tool_result', harnessMode: 'omo-guarded',
        toolCallId: 'tc_legacy_grep', toolName: 'grep_search', toolStatus: 'completed', isError: false,
        content: 'matched 1 line',
      },
      {
        id: 'd2', parentId: 'r1', timestamp: 't4', kind: 'system_delta', harnessMode: 'omo-dag',
        title: 'System Delta (omo-dag)',
        systemDelta: {
          sectionsChanged: { execution_plane: 'hybrid-auto', guards: 'minimal' },
          toolsAdded: ['list_files', 'code_outline', 'web_search'],
          toolsRemoved: [],
          cachePrefixPreserved: true,
        },
        content: 'Legacy omo-dag snapshot without toolSurfaceMode',
      },
    ];

    const surface = initializeLoopToolSurface({
      options: { tieredTools: true, priorEntries: legacyMixedEntries, activeLeafId: 'd2' },
      decision: piDecision, surface: 'desktop', adbConnected: false, subagentDepth: 0, readonlySubagent: false,
    });
    const activeNames = surface.activeTools.map((t) => t.name);
    // 7 baseline tools + grep_search (actually ran via tool_result) = 8 tools; unexecuted omo-guarded/omo-dag tools are NOT leaked
    expect(activeNames).toHaveLength(8);
    expect(activeNames).toContain('grep_search');
    expect(activeNames).not.toContain('glob_files');
    expect(activeNames).not.toContain('todo_write');
    expect(activeNames).not.toContain('delegate_subagent');
    expect(activeNames).not.toContain('list_files');
    expect(activeNames).not.toContain('web_search');

    // Legacy pi-sovereign turn-init delta without toolSurfaceMode still hydrates (trimmed-history resume)
    const legacyPiEntries: SessionTreeEntry[] = [
      {
        id: 'p1', parentId: null, timestamp: 't1', kind: 'system_delta', harnessMode: 'pi-sovereign',
        title: 'System Delta (pi-sovereign)',
        systemDelta: {
          sectionsChanged: { execution_plane: 'hybrid-auto' },
          toolsAdded: ['read_file', 'write_file', 'edit_file', 'exec_shell', 'memory_manage', 'context_checkpoint', 'tool_search', 'web_fetch'],
          toolsRemoved: [],
          cachePrefixPreserved: true,
        },
      },
    ];
    const legacyPiSurface = initializeLoopToolSurface({
      options: { tieredTools: true, priorEntries: legacyPiEntries, activeLeafId: 'p1' },
      decision: piDecision, surface: 'desktop', adbConnected: false, subagentDepth: 0, readonlySubagent: false,
    });
    expect(legacyPiSurface.activeTools.map((t) => t.name)).toContain('web_fetch');
  });
});
