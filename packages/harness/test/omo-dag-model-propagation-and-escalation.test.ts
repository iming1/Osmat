import { describe, expect, it } from 'vitest';
import type {
  AgentWorkspaceOperations,
  DagNodeState,
  ModelDescriptor,
  OsmatDiyProfile,
  WireStreamTurnResult,
} from '@osmat/protocol';
import {
  analyzeTaskPrompt,
  parseEscalationSignal,
  routeTaskAndModel,
  runAdaptiveAgentLoop,
} from '../src/index.js';

const FAST_MODEL: ModelDescriptor = {
  id: 'openai/gpt-4.1-mini',
  displayName: 'GPT-4.1 Mini',
  provider: 'openai',
  tier: 'fast_weak',
  tierScore: 45,
  tierReasons: ['fast'],
  contextWindow: 128_000,
  maxOutputTokens: 8_192,
  reasoning: false,
  supportedEfforts: ['none', 'low'],
  modalities: { input: ['text'], output: ['text'] },
  preferredWireApi: 'openai-completions',
};

const WORKHORSE_MODEL: ModelDescriptor = {
  id: 'openai/gpt-4o',
  displayName: 'GPT-4o',
  provider: 'openai',
  tier: 'workhorse',
  tierScore: 80,
  tierReasons: ['workhorse'],
  contextWindow: 128_000,
  maxOutputTokens: 16_384,
  reasoning: false,
  supportedEfforts: ['low', 'medium'],
  modalities: { input: ['text', 'image'], output: ['text'] },
  preferredWireApi: 'openai-completions',
};

const FRONTIER_MODEL: ModelDescriptor = {
  id: 'openai/o3',
  displayName: 'o3 Frontier',
  provider: 'openai',
  tier: 'frontier',
  tierScore: 96,
  tierReasons: ['frontier'],
  contextWindow: 200_000,
  maxOutputTokens: 32_768,
  reasoning: true,
  supportedEfforts: ['medium', 'high'],
  modalities: { input: ['text', 'image'], output: ['text'] },
  preferredWireApi: 'openai-responses',
};

const DIY: OsmatDiyProfile = {
  profileName: 'OMO DAG Model Propagation & Escalation Guards Test',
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
  enabledPlugins: [],
};

function createMemWorkspace(): AgentWorkspaceOperations {
  const files = new Map<string, string>([
    ['src/a.ts', 'export const a = 1;\n'],
    ['src/b.ts', 'export const b = 2;\n'],
  ]);
  return {
    rootDir: '/tmp/osmat-dag-guards-test',
    listFiles: async () => [...files.keys()].map((path) => ({ path, bytes: files.get(path)?.length ?? 0 })),
    readFile: async (req) => {
      const content = files.get(req.path);
      if (content === undefined) {
        return { ok: false, path: req.path, content: '', totalLines: 0, truncated: false, error: 'Not found' };
      }
      return { ok: true, path: req.path, content, totalLines: 1, truncated: false, readToken: `tok-${req.path}` };
    },
    writeFile: async (req) => {
      files.set(req.path, req.content);
      return { ok: true, path: req.path, bytesWritten: req.content.length };
    },
    execShell: async () => ({ ok: true, exitCode: 0, stdout: 'ok', stderr: '' }),
  };
}

function makeOkTurn(
  model: ModelDescriptor,
  text: string,
  toolCalls: WireStreamTurnResult['toolCalls'] = [],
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
    usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
  };
}

function makeErrTurn(model: ModelDescriptor, errorMessage: string): WireStreamTurnResult {
  return {
    ok: false,
    protocolUsed: model.preferredWireApi,
    stopReason: 'error',
    thinking: '',
    text: '',
    toolCalls: [],
    resolvedModel: model.id,
    resolvedProvider: model.provider,
    ttftMs: 1,
    errorMessage,
    usage: { inputTokens: 5, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  };
}

describe('@osmat/harness — OMO DAG model propagation and escalation guards', () => {
  it('propagates escalated activeModel to both single sequential and concurrent readonly delegate_subagent calls', async () => {
    const prompt = 'Refactor multi-module architecture and delegate specialist checks';
    const decision = routeTaskAndModel(WORKHORSE_MODEL, analyzeTaskPrompt(prompt, 'desktop'), DIY, 'omo-dag');
    const delegatedModelsByRole = new Map<string, string>();
    const mainTurnModels: string[] = [];
    let mainTurn = 0;

    const res = await runAdaptiveAgentLoop({
      prompt,
      sessionId: 's_dag_escalated_subagent_prop',
      model: WORKHORSE_MODEL,
      availableModels: [FAST_MODEL, WORKHORSE_MODEL, FRONTIER_MODEL],
      decision,
      diy: DIY,
      workspace: createMemWorkspace(),
      streamTurn: async (req) => {
        if (req.sessionId.includes('-sub-')) {
          const sys = req.systemBlocks.join('\n');
          if (sys.includes('explore:')) {
            return makeOkTurn(req.model, 'Detected circular cross-package state.\nESCALATE: deep-high — circular architecture');
          }
          if (sys.includes('quick:')) {
            return makeOkTurn(req.model, 'Baseline checks extracted.');
          }
          const roleMatch = sys.match(/delegated child specialist \(([^,]+),/);
          if (roleMatch?.[1]) {
            delegatedModelsByRole.set(roleMatch[1], req.model.id);
          }
          return makeOkTurn(req.model, 'Subagent report complete.');
        }

        mainTurn += 1;
        mainTurnModels.push(req.model.id);
        if (mainTurn === 1) {
          // Single sequential delegate_subagent call (uses executeDelegatedSubagentForLoop directly)
          const singleInput = { role: 'SingleAuditor', task: 'Inspect src/a.ts', readonly: true };
          return makeOkTurn(req.model, '', [
            { id: 'tc_sub_single', name: 'delegate_subagent', input: singleInput, inputJson: JSON.stringify(singleInput) },
          ]);
        }
        if (mainTurn === 2) {
          // Two contiguous readonly delegate_subagent calls (uses planConcurrentReadonlySubagents prefetch)
          const batchA = { role: 'BatchAuditorA', task: 'Inspect src/a.ts', readonly: true };
          const batchB = { role: 'BatchAuditorB', task: 'Inspect src/b.ts', readonly: true };
          return makeOkTurn(req.model, '', [
            { id: 'tc_sub_batch_a', name: 'delegate_subagent', input: batchA, inputJson: JSON.stringify(batchA) },
            { id: 'tc_sub_batch_b', name: 'delegate_subagent', input: batchB, inputJson: JSON.stringify(batchB) },
          ]);
        }
        return makeOkTurn(req.model, 'All escalated checks finished.');
      },
    });

    expect(res.ok).toBe(true);
    expect(res.resolvedModel).toBe(FRONTIER_MODEL.id);
    expect(mainTurnModels).toEqual([FRONTIER_MODEL.id, FRONTIER_MODEL.id, FRONTIER_MODEL.id]);
    expect(delegatedModelsByRole.get('SingleAuditor')).toBe(FRONTIER_MODEL.id);
    expect(delegatedModelsByRole.get('BatchAuditorA')).toBe(FRONTIER_MODEL.id);
    expect(delegatedModelsByRole.get('BatchAuditorB')).toBe(FRONTIER_MODEL.id);
  });

  it('preserves user-selected frontier options.model and syncs dag-deep-low.assignedModel when all Wave 1 workers fail', async () => {
    const prompt = 'Refactor multi-module architecture under rate limits';
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt(prompt, 'desktop'), DIY, 'omo-dag');
    const dagSnapshots: DagNodeState[][] = [];
    const mainTurnModels: string[] = [];

    const res = await runAdaptiveAgentLoop({
      prompt,
      sessionId: 's_dag_all_wave1_fail',
      model: FRONTIER_MODEL,
      availableModels: [FAST_MODEL, WORKHORSE_MODEL, FRONTIER_MODEL],
      decision,
      diy: DIY,
      workspace: createMemWorkspace(),
      onLoopEvent: (ev) => {
        if (ev.type === 'dag_update') dagSnapshots.push(ev.nodes);
      },
      streamTurn: async (req) => {
        if (req.sessionId.includes('-sub-')) {
          return makeErrTurn(req.model, 'HTTP 429: fast discovery rate limited');
        }
        mainTurnModels.push(req.model.id);
        return makeOkTurn(req.model, 'Completed on user-selected frontier model.');
      },
    });

    expect(res.ok).toBe(true);
    expect(mainTurnModels).toEqual([FRONTIER_MODEL.id]);
    expect(res.resolvedModel).toBe(FRONTIER_MODEL.id);
    // Snapshot 2 is emitted right after Wave 1 completes and dag-deep-low transitions to running
    const postWave1 = dagSnapshots[2];
    expect(postWave1?.find((n) => n.id === 'dag-explore')?.status).toBe('failed');
    expect(postWave1?.find((n) => n.id === 'dag-quick')?.status).toBe('failed');
    expect(postWave1?.find((n) => n.id === 'dag-deep-low')).toMatchObject({
      status: 'running',
      residency: 'resident',
      assignedModel: FRONTIER_MODEL.id,
    });
  });

  it('still resolves deep-low workhorse model when at least one Wave 1 worker succeeds', async () => {
    const prompt = 'Refactor multi-module architecture with partial Wave 1 recovery';
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt(prompt, 'desktop'), DIY, 'omo-dag');
    const mainTurnModels: string[] = [];
    let wave1Calls = 0;

    const res = await runAdaptiveAgentLoop({
      prompt,
      sessionId: 's_dag_partial_wave1_ok',
      model: FRONTIER_MODEL,
      availableModels: [FAST_MODEL, WORKHORSE_MODEL, FRONTIER_MODEL],
      decision,
      diy: DIY,
      workspace: createMemWorkspace(),
      streamTurn: async (req) => {
        if (req.sessionId.includes('-sub-')) {
          wave1Calls += 1;
          return wave1Calls === 1
            ? makeErrTurn(req.model, 'Transient worker error')
            : makeOkTurn(req.model, 'Constraints extracted cleanly.');
        }
        mainTurnModels.push(req.model.id);
        return makeOkTurn(req.model, 'Completed on workhorse model.');
      },
    });

    expect(res.ok).toBe(true);
    expect(mainTurnModels).toEqual([WORKHORSE_MODEL.id]);
    expect(res.resolvedModel).toBe(WORKHORSE_MODEL.id);
  });

  const directive = 'ESCALATE: deep-high';
  it.each([
    ['directive beyond the context limit', 'x'.repeat(2500) + '\n' + directive, FRONTIER_MODEL.id],
    ['directive beyond the report limit', 'x'.repeat(8100) + '\n' + directive, FRONTIER_MODEL.id],
    ['example cut at the category', 'x'.repeat(2399 - directive.length) + '\n' + directive + ' is only an example', WORKHORSE_MODEL.id],
  ])('uses the complete Wave 1 reply for escalation: %s', async (_label, report, expectedModel) => {
    const prompt = 'Refactor multi-module architecture';
    const result = await runAdaptiveAgentLoop({
      prompt,
      sessionId: 's_dag_long_report',
      model: WORKHORSE_MODEL,
      availableModels: [FAST_MODEL, WORKHORSE_MODEL, FRONTIER_MODEL],
      decision: routeTaskAndModel(WORKHORSE_MODEL, analyzeTaskPrompt(prompt, 'desktop'), DIY, 'omo-dag'),
      diy: DIY,
      workspace: createMemWorkspace(),
      streamTurn: async (req) => {
        const explore = req.sessionId.includes('-sub-') && req.systemBlocks.join('\n').includes('explore:');
        return makeOkTurn(req.model, explore ? report : 'Done.');
      },
    });
    expect(result.ok).toBe(true);
    expect(result.resolvedModel).toBe(expectedModel);
  });

  it('rejects negated, quoted, blockquoted, inline, and fenced ESCALATE mentions while parsing standalone directives', async () => {
    // Negated & mid-sentence prose
    expect(parseEscalationSignal('No need to ESCALATE: ultrabrain')).toBeNull();
    expect(parseEscalationSignal('Do not ESCALATE: deep-high — task is simple')).toBeNull();
    expect(parseEscalationSignal('Worker blocked -> ESCALATE: deep-high — inline arrow')).toBeNull();

    // Quoted prompt instructions & blockquotes
    expect(parseEscalationSignal('"ESCALATE: deep-high — <reason>"')).toBeNull();
    expect(parseEscalationSignal("'ESCALATE: ultrabrain'")).toBeNull();
    expect(parseEscalationSignal('`ESCALATE: deep-high`')).toBeNull();
    expect(parseEscalationSignal('> ESCALATE: deep-high — quoted guideline')).toBeNull();
    expect(
      parseEscalationSignal('If complex, emit "ESCALATE: deep-high — <reason>" on its own line in your report.'),
    ).toBeNull();

    // Fenced code blocks (backticks and tildes, plus inline triple backticks)
    expect(parseEscalationSignal('```text\nESCALATE: deep-high — example inside fence\n```')).toBeNull();
    expect(parseEscalationSignal('~~~\nESCALATE: ultrabrain\n~~~')).toBeNull();
    expect(parseEscalationSignal('```ESCALATE: deep-high```')).toBeNull();

    // Standalone directives succeed (including indented, multi-line, and after closed fences)
    expect(parseEscalationSignal('ESCALATE: deep-high')).toEqual({
      targetCategory: 'deep-high',
      reason: '触发架构复杂度边界，升级至 deep-high 节点处理。',
    });
    expect(parseEscalationSignal('  ESCALATE: ultrabrain — cross-package lock cycle  ')).toEqual({
      targetCategory: 'ultrabrain',
      reason: 'cross-package lock cycle',
    });
    expect(
      parseEscalationSignal('```md\nESCALATE: quick — ignored example\n```\nSummary complete.\nESCALATE: deep-high — real boundary'),
    ).toEqual({
      targetCategory: 'deep-high',
      reason: 'real boundary',
    });
    expect(
      parseEscalationSignal('Inline ```ESCALATE: quick``` note.\nESCALATE: deep-high — valid standalone line'),
    ).toEqual({
      targetCategory: 'deep-high',
      reason: 'valid standalone line',
    });

    // Live OMO-DAG run must not escalate when Wave 1 worker mentions ESCALATE in negated/quoted prose
    const prompt = 'Simple rename across two files';
    const decision = routeTaskAndModel(WORKHORSE_MODEL, analyzeTaskPrompt(prompt, 'desktop'), DIY, 'omo-dag');
    const mainTurnModels: string[] = [];

    const res = await runAdaptiveAgentLoop({
      prompt,
      sessionId: 's_dag_no_false_escalate',
      model: WORKHORSE_MODEL,
      availableModels: [FAST_MODEL, WORKHORSE_MODEL, FRONTIER_MODEL],
      decision,
      diy: DIY,
      workspace: createMemWorkspace(),
      streamTurn: async (req) => {
        if (req.sessionId.includes('-sub-')) {
          return makeOkTurn(
            req.model,
            'Task is straightforward. No need to ESCALATE: ultrabrain.\n> ESCALATE: deep-high — quoted rule',
          );
        }
        mainTurnModels.push(req.model.id);
        return makeOkTurn(req.model, 'Done without false escalation.');
      },
    });

    expect(res.ok).toBe(true);
    expect(mainTurnModels).toEqual([WORKHORSE_MODEL.id]);
    expect(res.resolvedModel).toBe(WORKHORSE_MODEL.id);
  });
});
