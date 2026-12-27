import { describe, expect, it } from 'vitest';
import type {
  AgentWorkspaceOperations,
  DagNodeState,
  ModelDescriptor,
  OsmatDiyProfile,
  WireConversationMessage,
  WireStreamTurnResult,
} from '@osmat/protocol';
import {
  analyzeTaskPrompt,
  routeTaskAndModel,
  runAdaptiveAgentLoop,
  seedPriorMessages,
} from '../src/index.js';

const FAST_MODEL: ModelDescriptor = {
  id: 'haiku-4.5-fast',
  displayName: 'Haiku 4.5 Fast',
  provider: 'anthropic',
  tier: 'fast_weak',
  tierScore: 55,
  tierReasons: ['fast'],
  contextWindow: 128_000,
  maxOutputTokens: 8_192,
  reasoning: false,
  supportedEfforts: ['none', 'low'],
  modalities: { input: ['text'], output: ['text'] },
  preferredWireApi: 'anthropic-messages',
};

const WORKHORSE_MODEL: ModelDescriptor = {
  id: 'sonnet-4.6-workhorse',
  displayName: 'Sonnet 4.6',
  provider: 'anthropic',
  tier: 'workhorse',
  tierScore: 84,
  tierReasons: ['workhorse'],
  contextWindow: 200_000,
  maxOutputTokens: 16_384,
  reasoning: true,
  supportedEfforts: ['low', 'medium', 'high'],
  modalities: { input: ['text', 'image'], output: ['text'] },
  preferredWireApi: 'anthropic-messages',
};

const FRONTIER_MODEL: ModelDescriptor = {
  id: 'opus-4.6-frontier',
  displayName: 'Opus 4.6 Frontier',
  provider: 'anthropic',
  tier: 'frontier',
  tierScore: 95,
  tierReasons: ['frontier'],
  contextWindow: 200_000,
  maxOutputTokens: 16_384,
  reasoning: true,
  supportedEfforts: ['medium', 'high'],
  modalities: { input: ['text', 'image'], output: ['text'] },
  preferredWireApi: 'anthropic-messages',
};

const DIY: OsmatDiyProfile = {
  profileName: 'OMO DAG Compaction & Abort Test',
  selfHostedSiteUrl: 'https://osmat.example.internal',
  defaultExecutionPlane: 'hybrid-auto',
  defaultHarnessMode: 'omo-dag',
  liveApiEndpoint: 'https://mock.local/v1',
  liveApiKey: 'test-key',
  compactionThresholdPct: 80,
  enableModelSelfCompaction: true,
  enableHashlineOnWeakModels: false,
  customSystemPreamble: '',
  tierOverrides: {},
  forcedGuards: [],
  enabledPlugins: ['magpie'],
};

function createMemWorkspace(): AgentWorkspaceOperations {
  const verboseLog = `LOG_LINE ${'x'.repeat(240)}\n`.repeat(30);
  const files = new Map<string, string>([
    ['src/index.ts', 'export const ok = true;\n'],
    ['src/verbose-a.log', verboseLog],
    ['src/verbose-b.log', verboseLog],
  ]);
  return {
    rootDir: '/tmp/osmat-dag-compaction-test',
    listFiles: async () => [...files.keys()].map((path) => ({ path, bytes: files.get(path)?.length ?? 0 })),
    readFile: async (req) => {
      const content = files.get(req.path);
      if (content === undefined) return { ok: false, path: req.path, content: '', totalLines: 0, truncated: false, error: `Not found: ${req.path}` };
      return { ok: true, path: req.path, content, totalLines: content.split('\n').length, truncated: false, readToken: `tok-${req.path}` };
    },
    writeFile: async (req) => {
      files.set(req.path, req.content);
      return { ok: true, path: req.path, bytesWritten: req.content.length };
    },
    execShell: async () => ({ ok: true, exitCode: 0, stdout: 'ok', stderr: '' }),
  };
}

function makeTurn(
  model: ModelDescriptor,
  text: string,
  toolCalls: WireStreamTurnResult['toolCalls'] = [],
  usage: WireStreamTurnResult['usage'] = { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
): WireStreamTurnResult {
  return {
    ok: true,
    protocolUsed: model.preferredWireApi,
    stopReason: toolCalls.length > 0 ? 'tool_use' : 'end_turn',
    thinking: '',
    text,
    toolCalls,
    resolvedModel: model.id,
    resolvedProvider: model.provider,
    ttftMs: 1,
    usage,
  };
}

function messagesContain(messages: readonly WireConversationMessage[], needle: string): boolean {
  return messages.some((m) => m.content.includes(needle));
}

function assertAllTerminalPersisted(nodes: DagNodeState[] | undefined): void {
  expect(nodes && nodes.length > 0).toBe(true);
  for (const node of nodes!) {
    expect(['completed', 'escalated', 'failed', 'skipped']).toContain(node.status);
    expect(node.residency).toBe('persisted_only');
  }
}

describe('@osmat/harness — OMO DAG Wave 1 brief retention across compaction and abort usage accounting', () => {
  it('retains Wave 1 discovery brief after context_checkpoint(action="fold_outputs")', async () => {
    const prompt = 'Refactor multi-module architecture and verify all invariants';
    const decision = routeTaskAndModel(WORKHORSE_MODEL, analyzeTaskPrompt(prompt, 'desktop'), DIY, 'omo-dag');
    const findingToken = 'WAVE1_EXPLORE_FINDING_ALPHA_9173';
    const longDiscoveryReport = `${'Architecture notes: module graph inspection. '.repeat(14)}Key finding: ${findingToken} in src/index.ts.`;
    const seenByMainTurn: WireConversationMessage[][] = [];
    let mainTurn = 0;

    const res = await runAdaptiveAgentLoop({
      prompt,
      sessionId: 's_dag_fold_outputs',
      model: WORKHORSE_MODEL,
      availableModels: [FAST_MODEL, WORKHORSE_MODEL],
      decision,
      diy: DIY,
      workspace: createMemWorkspace(),
      contextPolicy: { keepRecentTurns: 1, thresholdPct: 95 },
      streamTurn: async (req) => {
        if (req.sessionId.includes('-sub-')) {
          return makeTurn(req.model, longDiscoveryReport);
        }
        mainTurn += 1;
        seenByMainTurn.push(req.messages.map((m) => ({ ...m })));
        if (mainTurn === 1) {
          return makeTurn(req.model, 'Reading verbose log.', [
            { id: 'tc_read', name: 'read_file', input: { path: 'src/verbose-a.log' }, inputJson: '{"path":"src/verbose-a.log"}' },
          ]);
        }
        if (mainTurn === 2) {
          return makeTurn(req.model, 'Folding verbose tool outputs.', [
            {
              id: 'tc_fold',
              name: 'context_checkpoint',
              input: { action: 'fold_outputs', summary: 'Folded verbose log output', keepRecentTurns: 1 },
              inputJson: JSON.stringify({ action: 'fold_outputs', summary: 'Folded verbose log output', keepRecentTurns: 1 }),
            },
          ]);
        }
        return makeTurn(req.model, 'Completed refactor using Wave 1 findings.');
      },
    });

    expect(res.ok).toBe(true);
    expect(res.compactionsTriggered).toBe(1);
    expect(seenByMainTurn).toHaveLength(3);
    expect(messagesContain(seenByMainTurn[0]!, '[OMO DAG Wave 1 Parallel Discovery Summary]')).toBe(true);
    expect(messagesContain(seenByMainTurn[0]!, findingToken)).toBe(true);
    expect(messagesContain(seenByMainTurn[2]!, '[OMO DAG Wave 1 Parallel Discovery Summary]')).toBe(true);
    expect(messagesContain(seenByMainTurn[2]!, findingToken)).toBe(true);
  });

  it('preserves Wave 1 findings across full compaction and cold-start seedPriorMessages replay (standard & escalated)', async () => {
    for (const escalated of [false, true]) {
      const prompt = 'Refactor multi-module architecture across core services';
      const decision = routeTaskAndModel(WORKHORSE_MODEL, analyzeTaskPrompt(prompt, 'desktop'), DIY, 'omo-dag');
      const findingToken = escalated ? 'WAVE1_ESC_BETA_4421' : 'WAVE1_STD_GAMMA_8832';
      const seenByMainTurn: WireConversationMessage[][] = [];
      let mainTurn = 0;

      const res = await runAdaptiveAgentLoop({
        prompt,
        sessionId: escalated ? 's_dag_full_compact_esc' : 's_dag_full_compact_std',
        model: WORKHORSE_MODEL,
        availableModels: [FAST_MODEL, WORKHORSE_MODEL, FRONTIER_MODEL],
        decision,
        diy: DIY,
        workspace: createMemWorkspace(),
        contextPolicy: { keepRecentTurns: 1, thresholdPct: 95 },
        streamTurn: async (req) => {
          if (req.sessionId.includes('-sub-')) {
            const report = escalated
              ? `${findingToken} controls state sync.\nESCALATE: deep-high — lock race`
              : `${findingToken} controls state sync.`;
            return makeTurn(req.model, report);
          }
          mainTurn += 1;
          seenByMainTurn.push(req.messages.map((m) => ({ ...m })));
          if (mainTurn === 1) {
            return makeTurn(req.model, 'Inspecting verbose log A.', [
              { id: 'tc_read_1', name: 'read_file', input: { path: 'src/verbose-a.log' }, inputJson: '{"path":"src/verbose-a.log"}' },
            ]);
          }
          if (mainTurn === 2) {
            return makeTurn(req.model, 'Inspecting verbose log B.', [
              { id: 'tc_read_2', name: 'read_file', input: { path: 'src/verbose-b.log' }, inputJson: '{"path":"src/verbose-b.log"}' },
            ]);
          }
          if (mainTurn === 3) {
            return makeTurn(req.model, 'Triggering full compaction.', [
              {
                id: 'tc_compact',
                name: 'context_checkpoint',
                input: { action: 'handoff_phase', summary: 'Compacted earlier reads', keepRecentTurns: 1 },
                inputJson: JSON.stringify({ action: 'handoff_phase', summary: 'Compacted earlier reads', keepRecentTurns: 1 }),
              },
            ]);
          }
          return makeTurn(req.model, 'Done after full compaction.');
        },
      });

      expect(res.ok).toBe(true);
      expect(res.compactionsTriggered).toBe(1);
      if (escalated) {
        expect(res.resolvedModel).toBe(FRONTIER_MODEL.id);
      }

      // Persisted mode_handoff entry must include bounded Wave 1 report snippet
      const handoff = res.entries.find((e) => e.kind === 'mode_handoff');
      expect(handoff?.content).toContain(findingToken);

      // Post-compaction live turn retains Wave 1 finding
      expect(messagesContain(seenByMainTurn[3]!, findingToken)).toBe(true);

      // Cold-start replay via seedPriorMessages retains Wave 1 finding
      const replayed = seedPriorMessages(res.entries, res.entries.at(-1)?.id ?? null, true);
      expect(messagesContain(replayed, findingToken)).toBe(true);
    }
  });

  it('preserves exact Wave 1 subagent token usage and emits 3 terminal DAG snapshots on Wave 1 abort', async () => {
    const prompt = 'Refactor multi-module architecture and orchestrate parallel DAG';
    const decision = routeTaskAndModel(WORKHORSE_MODEL, analyzeTaskPrompt(prompt, 'desktop'), DIY, 'omo-dag');
    const controller = new AbortController();
    const dagSnapshots: DagNodeState[][] = [];
    let subCalls = 0;

    const usage1 = { inputTokens: 1500, outputTokens: 400, cacheReadTokens: 200, cacheWriteTokens: 50 };
    const usage2 = { inputTokens: 1200, outputTokens: 300, cacheReadTokens: 100, cacheWriteTokens: 25 };

    const res = await runAdaptiveAgentLoop({
      prompt,
      sessionId: 's_dag_wave1_abort_usage',
      model: WORKHORSE_MODEL,
      availableModels: [FAST_MODEL, WORKHORSE_MODEL],
      decision,
      diy: DIY,
      workspace: createMemWorkspace(),
      signal: controller.signal,
      onLoopEvent: (ev) => {
        if (ev.type === 'dag_update') dagSnapshots.push(ev.nodes);
      },
      streamTurn: async (req) => {
        subCalls += 1;
        const usage = subCalls === 1 ? usage1 : usage2;
        if (subCalls === 2) controller.abort();
        return makeTurn(req.model, `Wave 1 worker ${subCalls} partial report`, [], usage);
      },
    });

    expect(res.ok).toBe(false);
    expect(subCalls).toBe(2);
    expect(res.totalUsage.inputTokens).toBe(usage1.inputTokens + usage2.inputTokens);
    expect(res.totalUsage.outputTokens).toBe(usage1.outputTokens + usage2.outputTokens);
    expect(res.totalUsage.cacheReadTokens).toBe(usage1.cacheReadTokens + usage2.cacheReadTokens);
    expect(res.totalUsage.cacheWriteTokens).toBe(usage1.cacheWriteTokens + usage2.cacheWriteTokens);

    // Exactly 3 snapshots: initial planned, Wave 1 running, Wave 1 aborted finalized (no duplicate from finishAborted)
    expect(dagSnapshots).toHaveLength(3);
    assertAllTerminalPersisted(dagSnapshots.at(-1));
  });
});
