import { describe, expect, it } from 'vitest';
import {
  deriveBranchPromptKey,
  type CompiledSystemPrompt,
  type ModelDescriptor,
  type OsmatDiyProfile,
  type WireStreamFn,
  type WireTurnRequest,
  type WorkspaceOperations,
} from '@osmat/protocol';
import {
  DeclarativeMemoryStore,
  SessionPromptCache,
  analyzeTaskPrompt,
  previewSessionPrompt,
  routeTaskAndModel,
  runAdaptiveAgentLoop,
} from '../src/index.js';

/**
 * Regression tests for copy-on-write branch prompt slot detachment and
 * executionPlane cache invalidation / frozen runtime snapshot refresh.
 * Author: Tanner
 */

const MODEL_A: ModelDescriptor = {
  id: 'claude-opus-4.6',
  displayName: 'Claude Opus 4.6',
  provider: 'anthropic',
  tier: 'frontier',
  tierScore: 97,
  tierReasons: ['frontier autonomy'],
  contextWindow: 200_000,
  maxOutputTokens: 16_384,
  reasoning: true,
  supportedEfforts: ['low', 'medium', 'high'],
  modalities: { input: ['text', 'image', 'pdf'], output: ['text'] },
  preferredWireApi: 'anthropic-messages',
};

const MODEL_B: ModelDescriptor = {
  id: 'gpt-5.4',
  displayName: 'GPT-5.4',
  provider: 'openai',
  tier: 'frontier',
  tierScore: 96,
  tierReasons: ['frontier reasoning'],
  contextWindow: 200_000,
  maxOutputTokens: 16_384,
  reasoning: true,
  supportedEfforts: ['low', 'medium', 'high'],
  modalities: { input: ['text', 'image'], output: ['text'] },
  preferredWireApi: 'openai-responses',
};

function makeDiy(overrides?: Partial<OsmatDiyProfile>): OsmatDiyProfile {
  return {
    profileName: 'Branch & Plane Cache Test',
    selfHostedSiteUrl: 'https://osmat.example.internal',
    defaultExecutionPlane: 'workstation-remote',
    defaultHarnessMode: 'auto',
    liveApiEndpoint: 'http://127.0.0.1:3425/v1',
    liveApiKey: 'test-key',
    compactionThresholdPct: 78,
    enableModelSelfCompaction: true,
    enableHashlineOnWeakModels: true,
    customSystemPreamble: 'Keep replies concise.',
    tierOverrides: {},
    forcedGuards: [],
    enabledPlugins: [],
    ...overrides,
  };
}

function makeWorkspace(): WorkspaceOperations {
  return {
    rootDir: '/workspace/demo',
    listFiles: async () => [],
    readFile: async () => '',
    writeFile: async () => undefined,
    deleteFile: async () => undefined,
    execShell: async ({ command }) => ({
      ok: true,
      command,
      exitCode: 0,
      stdout: '',
      stderr: '',
      truncated: false,
      durationMs: 1,
      timedOut: false,
      treeKilled: false,
      windowsHideApplied: true,
    }),
  };
}

function makeEchoStream(): { streamTurn: WireStreamFn; requests: WireTurnRequest[] } {
  const requests: WireTurnRequest[] = [];
  const streamTurn: WireStreamFn = async (req) => {
    requests.push(req);
    return {
      ok: true,
      protocolUsed: req.model.preferredWireApi,
      resolvedModel: req.model.id,
      resolvedProvider: req.model.provider,
      ttftMs: 2,
      thinking: '',
      text: `Reply from ${req.model.id}`,
      toolCalls: [],
      usage: { inputTokens: 120, outputTokens: 20, cacheReadTokens: 80, cacheWriteTokens: 0, reported: true },
    };
  };
  return { streamTurn, requests };
}

describe('Copy-on-write branch prompt slot & executionPlane cache key', () => {
  it('preserves ancestor branch slot and prefix hash when Fork B runs on Model B, keeping Fork A cache hit', async () => {
    const diy = makeDiy();
    const promptCache = new SessionPromptCache();
    const workspace = makeWorkspace();
    const { streamTurn } = makeEchoStream();
    const sessionId = 'sess-cow-fork';
    const conversationDate = '2026-12-26';

    const decisionA = routeTaskAndModel(MODEL_A, analyzeTaskPrompt('Explain module layout', 'desktop'), diy, 'pi-sovereign');
    const decisionB = routeTaskAndModel(MODEL_B, analyzeTaskPrompt('Explain module layout', 'desktop'), diy, 'pi-sovereign');

    // Turn 1 (ancestor a1) on Model A
    const turn1 = await runAdaptiveAgentLoop({
      prompt: 'Turn 1 on Model A',
      sessionId,
      model: MODEL_A,
      decision: decisionA,
      diy,
      streamTurn,
      workspace,
      promptCache,
      conversationDate,
    });
    expect(turn1.ok).toBe(true);
    const a1Leaf = turn1.entries.at(-1)?.id ?? null;
    expect(a1Leaf).toBeTruthy();
    const a1BranchKey = deriveBranchPromptKey(turn1.entries, a1Leaf);
    const a1CachedBefore = promptCache.get(sessionId, a1BranchKey)!;
    const a1PrefixBefore = promptCache.getLastPrefixHash(sessionId, a1BranchKey);
    expect(a1CachedBefore).toBeDefined();
    expect(a1PrefixBefore).toBe(a1CachedBefore.stablePrefixHash);

    // Fork B from a1 using Model B: must copy-on-write detach without mutating a1 slot
    const compiledB: Array<{ fromCache: boolean; prompt: CompiledSystemPrompt }> = [];
    const forkB = await runAdaptiveAgentLoop({
      prompt: 'Fork B on Model B',
      sessionId,
      priorEntries: turn1.entries,
      activeLeafId: a1Leaf,
      model: MODEL_B,
      decision: decisionB,
      diy,
      streamTurn,
      workspace,
      promptCache,
      conversationDate,
      onLoopEvent: (ev) => {
        if (ev.type === 'prompt_compiled') compiledB.push({ fromCache: ev.fromCache, prompt: ev.prompt });
      },
    });
    expect(forkB.ok).toBe(true);
    expect(compiledB).toHaveLength(1);
    expect(compiledB[0]!.fromCache).toBe(false);

    // Ancestor slot a1 and its lastPrefixHash must stay completely untouched
    expect(promptCache.get(sessionId, a1BranchKey)?.configurationHash).toBe(a1CachedBefore.configurationHash);
    expect(promptCache.get(sessionId, a1BranchKey)?.stablePrefixHash).toBe(a1CachedBefore.stablePrefixHash);
    expect(promptCache.getLastPrefixHash(sessionId, a1BranchKey)).toBe(a1PrefixBefore);

    // Fork A from a1 using Model A: must hit cache and preserve KV-Cache prefix
    const compiledA: Array<{ fromCache: boolean; prompt: CompiledSystemPrompt }> = [];
    const forkA = await runAdaptiveAgentLoop({
      prompt: 'Fork A on Model A',
      sessionId,
      priorEntries: forkB.entries,
      activeLeafId: a1Leaf,
      model: MODEL_A,
      decision: decisionA,
      diy,
      streamTurn,
      workspace,
      promptCache,
      conversationDate,
      onLoopEvent: (ev) => {
        if (ev.type === 'prompt_compiled') compiledA.push({ fromCache: ev.fromCache, prompt: ev.prompt });
      },
    });
    expect(forkA.ok).toBe(true);
    expect(compiledA).toHaveLength(1);
    expect(compiledA[0]!.fromCache).toBe(true);
    expect(compiledA[0]!.prompt.stablePrefixHash).toBe(a1CachedBefore.stablePrefixHash);
    expect(compiledA[0]!.prompt.cachePrefixPreserved).toBe(true);
  });

  it('invalidates cache and refreshes executionPlane on plane switch while preserving frozen memory and host probes', async () => {
    const promptCache = new SessionPromptCache();
    const memoryStore = new DeclarativeMemoryStore({
      memoryEntries: ['FROZEN_MEM_FACT'],
      userEntries: ['FROZEN_USER_PREF'],
    });
    const sessionId = 'sess-plane-switch';
    const conversationDate = '2026-12-26';

    const diyHybrid = makeDiy({ defaultExecutionPlane: 'hybrid-auto' });
    const decisionWorkstation = routeTaskAndModel(MODEL_A, analyzeTaskPrompt('Inspect repository', 'desktop'), diyHybrid, 'pi-sovereign');
    decisionWorkstation.executionPlane = 'workstation-remote';

    const first = promptCache.getOrCompile(sessionId, {
      model: MODEL_A,
      decision: decisionWorkstation,
      diy: diyHybrid,
      conversationDate,
      capabilities: { platform: 'linux', workspaceRoot: '/workspace/demo', gitBranch: 'main', gitDirtyCount: 2, adbDevicesCount: 1 },
      memory: memoryStore.getState(),
    });
    expect(first.fromCache).toBe(false);
    expect(first.prompt.systemBlocks[2]).toContain('executionPlane=workstation-remote');
    expect(first.prompt.systemBlocks[2]).toContain('gitDirtyFiles=2');
    expect(first.prompt.systemBlocks[2]).toContain('adbDevicesCount=1');

    // Mutate memory and host probe counts mid-session, then switch executionPlane -> pc-cli-only
    memoryStore.add('MEMORY.md', 'UNFROZEN_LATER_FACT');
    const diyCliOnly = makeDiy({ defaultExecutionPlane: 'pc-cli-only' });
    const decisionCliOnly = routeTaskAndModel(MODEL_A, analyzeTaskPrompt('Inspect repository', 'desktop'), diyCliOnly, 'pi-sovereign');
    decisionCliOnly.executionPlane = 'pc-cli-only';

    const nextParams = {
      model: MODEL_A,
      decision: decisionCliOnly,
      diy: diyCliOnly,
      conversationDate,
      capabilities: { platform: 'linux' as const, workspaceRoot: '/workspace/demo', gitBranch: 'main', gitDirtyCount: 9, adbDevicesCount: 4 },
      memory: memoryStore.getState(),
    };

    // Read-only preview must miss stale cache and emit pc-cli-only while keeping frozen host probes & memory
    const preview = previewSessionPrompt(promptCache, sessionId, nextParams);
    expect(preview.fromCache).toBe(false);
    expect(preview.prompt.systemBlocks[2]).toContain('executionPlane=pc-cli-only');
    expect(preview.prompt.systemBlocks[2]).not.toContain('executionPlane=workstation-remote');
    expect(preview.prompt.systemBlocks[2]).toContain('gitDirtyFiles=2');
    expect(preview.prompt.systemBlocks[2]).toContain('adbDevicesCount=1');
    expect(preview.prompt.systemBlocks[2]).toContain('FROZEN_MEM_FACT');
    expect(preview.prompt.systemBlocks[2]).not.toContain('UNFROZEN_LATER_FACT');
    expect(preview.prompt.cachePrefixPreserved).toBe(true);

    // Live compile must also miss stale cache and update executionPlane
    const live = promptCache.getOrCompile(sessionId, nextParams);
    expect(live.fromCache).toBe(false);
    expect(live.prompt.systemBlocks[2]).toContain('executionPlane=pc-cli-only');
    expect(live.prompt.frozenRuntimeSnapshot?.executionPlane).toBe('pc-cli-only');
    expect(live.prompt.frozenRuntimeSnapshot?.gitDirtyCount).toBe(2);
    expect(live.prompt.frozenRuntimeSnapshot?.adbDevicesCount).toBe(1);
    expect(live.prompt.cachePrefixPreserved).toBe(true);
  });
});
