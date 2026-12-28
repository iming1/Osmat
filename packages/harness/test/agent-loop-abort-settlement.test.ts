import { describe, expect, it } from 'vitest';
import type {
  LiveAgentLoopOptions,
  ModelDescriptor,
  OsmatDiyProfile,
  RunStreamSseEvent,
  SessionTreeEntry,
  WireStreamFn,
  WorkspaceOperations,
} from '@osmat/protocol';
import { analyzeTaskPrompt, routeTaskAndModel, runAdaptiveAgentLoop } from '../src/index.js';
import { handlePostToolApprovalPause } from '../src/agent-loop-turn-helpers.js';

/**
 * Regression tests for settling aborted tool calls in `runAdaptiveAgentLoop`
 * (pre-tool approval abort & `delegate_subagent` abort).
 * Author: Tanner
 */

const FRONTIER_MODEL: ModelDescriptor = {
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
  modalities: { input: ['text'], output: ['text'] },
  preferredWireApi: 'anthropic-messages',
};

const DIY: OsmatDiyProfile = {
  profileName: 'Abort Settlement Test',
  selfHostedSiteUrl: 'https://osmat.example.internal',
  defaultExecutionPlane: 'workstation-remote',
  defaultHarnessMode: 'auto',
  liveApiEndpoint: 'http://127.0.0.1:3425/v1',
  liveApiKey: 'test-key',
  compactionThresholdPct: 78,
  enableModelSelfCompaction: true,
  enableHashlineOnWeakModels: true,
  customSystemPreamble: '',
  tierOverrides: {},
  forcedGuards: [],
  enabledPlugins: [],
};

function createWorkspace(): WorkspaceOperations {
  return {
    rootDir: '/mock-workspace',
    async listFiles() {
      return [{ path: 'README.md', sizeBytes: 12, updatedAt: '2026-12-25T00:00:00.000Z' }];
    },
    async readFile(path) {
      return { path, content: 'hello world\n', readToken: 'tok-1', totalLines: 1 };
    },
    async writeFile(path, content) {
      return { path, bytesWritten: content.length };
    },
    async editFile(path) {
      return { path, applied: true };
    },
    async execShell(command) {
      return { ok: true, exitCode: 0, stdout: command, stderr: '' };
    },
  };
}

describe('runAdaptiveAgentLoop abort tool settlement', () => {
  it('settles delegate_subagent with tool_end and tool_result before run_error when aborted', async () => {
    const controller = new AbortController();
    const events: RunStreamSseEvent[] = [];
    let callCount = 0;

    const streamTurn: WireStreamFn = async (req) => {
      callCount += 1;
      if (callCount === 1) {
        return {
          ok: true,
          protocolUsed: 'anthropic-messages',
          stopReason: 'tool_use',
          thinking: '',
          text: '',
          toolCalls: [
            {
              id: 'tc_sub_1',
              name: 'delegate_subagent',
              input: { role: 'Reviewer', task: 'Inspect slow task', readonly: true },
              inputJson: JSON.stringify({ role: 'Reviewer', task: 'Inspect slow task', readonly: true }),
            },
          ],
          resolvedModel: req.model.id,
          resolvedProvider: req.model.provider,
          ttftMs: 1,
          usage: { inputTokens: 20, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      }
      // Subagent turn: abort the shared parent signal while delegated subagent is executing.
      controller.abort();
      return {
        ok: false,
        protocolUsed: 'anthropic-messages',
        stopReason: 'error',
        thinking: '',
        text: '',
        toolCalls: [],
        resolvedModel: req.model.id,
        resolvedProvider: req.model.provider,
        ttftMs: 1,
        usage: { inputTokens: 10, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        errorMessage: 'aborted',
      };
    };

    const decision = routeTaskAndModel(
      FRONTIER_MODEL,
      analyzeTaskPrompt('Delegate an inspection task'),
      DIY,
      'pi-sovereign',
    );

    const result = await runAdaptiveAgentLoop({
      prompt: 'Delegate an inspection task',
      sessionId: 'sess-sub-abort',
      model: FRONTIER_MODEL,
      decision,
      diy: DIY,
      streamTurn,
      workspace: createWorkspace(),
      signal: controller.signal,
      onLoopEvent: (ev) => events.push(ev),
    });

    expect(result.ok).toBe(false);
    const toolStarts = events.filter((e) => e.type === 'tool_start');
    const toolEnds = events.filter((e) => e.type === 'tool_end');
    const runErrors = events.filter((e) => e.type === 'run_error');

    expect(toolStarts).toHaveLength(1);
    expect(toolEnds).toHaveLength(1);
    expect(runErrors).toHaveLength(1);

    const endEv = toolEnds[0]!;
    expect(endEv.toolCallId).toBe('tc_sub_1');
    expect(endEv.toolName).toBe('delegate_subagent');
    expect(endEv.status).toBe('failed');
    expect(endEv.isError).toBe(true);

    const endIdx = events.findIndex((e) => e.type === 'tool_end');
    const errIdx = events.findIndex((e) => e.type === 'run_error');
    expect(endIdx).toBeGreaterThan(-1);
    expect(endIdx).toBeLessThan(errIdx);
    expect(runErrors[0]!.aborted).toBe(true);

    expect(result.entries.some((e) => e.kind === 'tool_call' && e.toolCallId === 'tc_sub_1' && e.toolStatus === 'failed')).toBe(true);
    expect(result.entries.some((e) => e.kind === 'tool_result' && e.toolCallId === 'tc_sub_1' && e.toolStatus === 'failed' && e.isError === true)).toBe(true);
  });

  it('settles pre-tool approval abort as failed while keeping explicit user denial blocked', async () => {
    const decision = routeTaskAndModel(
      FRONTIER_MODEL,
      analyzeTaskPrompt('Run a shell command'),
      DIY,
      'omo-guarded',
    );

    // 1) Abort during awaitToolApproval
    const abortCtrl = new AbortController();
    const abortEvents: RunStreamSseEvent[] = [];
    const abortResult = await runAdaptiveAgentLoop({
      prompt: 'Run a shell command',
      sessionId: 'sess-approval-abort',
      model: FRONTIER_MODEL,
      decision,
      diy: DIY,
      permissionPolicy: 'strict',
      workspace: createWorkspace(),
      signal: abortCtrl.signal,
      onLoopEvent: (ev) => abortEvents.push(ev),
      awaitToolApproval: async () => {
        abortCtrl.abort();
        return { approved: false, reason: 'Run aborted while waiting for approval.' };
      },
      streamTurn: async (req) => ({
        ok: true,
        protocolUsed: 'anthropic-messages',
        stopReason: 'tool_use',
        thinking: '',
        text: '',
        toolCalls: [
          {
            id: 'tc_shell_abort',
            name: 'exec_shell',
            input: { command: 'echo hi' },
            inputJson: JSON.stringify({ command: 'echo hi' }),
          },
        ],
        resolvedModel: req.model.id,
        resolvedProvider: req.model.provider,
        ttftMs: 1,
        usage: { inputTokens: 15, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0 },
      }),
    });

    expect(abortResult.ok).toBe(false);
    const abortEnds = abortEvents.filter((e) => e.type === 'tool_end');
    expect(abortEvents.filter((e) => e.type === 'tool_start')).toHaveLength(1);
    expect(abortEnds).toHaveLength(1);
    expect(abortEnds[0]).toMatchObject({
      toolCallId: 'tc_shell_abort',
      toolName: 'exec_shell',
      status: 'failed',
      isError: true,
    });
    expect(abortEvents.findIndex((e) => e.type === 'tool_end')).toBeLessThan(
      abortEvents.findIndex((e) => e.type === 'run_error'),
    );
    expect(abortResult.entries.some((e) => e.kind === 'approval_gate')).toBe(false);
    expect(abortResult.entries.some((e) => e.kind === 'tool_result' && e.toolCallId === 'tc_shell_abort' && e.toolStatus === 'failed' && e.isError === true)).toBe(true);

    // 2) Control: explicit user denial remains blocked + approval_gate
    const denyEvents: RunStreamSseEvent[] = [];
    let denyTurn = 0;
    const denyResult = await runAdaptiveAgentLoop({
      prompt: 'Run a shell command',
      sessionId: 'sess-approval-deny',
      model: FRONTIER_MODEL,
      decision,
      diy: DIY,
      permissionPolicy: 'strict',
      workspace: createWorkspace(),
      onLoopEvent: (ev) => denyEvents.push(ev),
      awaitToolApproval: async () => ({ approved: false, reason: 'User declined command' }),
      streamTurn: async (req) => {
        denyTurn += 1;
        if (denyTurn === 1) {
          return {
            ok: true,
            protocolUsed: 'anthropic-messages',
            stopReason: 'tool_use',
            thinking: '',
            text: '',
            toolCalls: [
              {
                id: 'tc_shell_deny',
                name: 'exec_shell',
                input: { command: 'echo hi' },
                inputJson: JSON.stringify({ command: 'echo hi' }),
              },
            ],
            resolvedModel: req.model.id,
            resolvedProvider: req.model.provider,
            ttftMs: 1,
            usage: { inputTokens: 15, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        }
        return {
          ok: true,
          protocolUsed: 'anthropic-messages',
          stopReason: 'end_turn',
          thinking: '',
          text: 'Understood, skipping command.',
          toolCalls: [],
          resolvedModel: req.model.id,
          resolvedProvider: req.model.provider,
          ttftMs: 1,
          usage: { inputTokens: 20, outputTokens: 6, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });

    expect(denyResult.ok).toBe(true);
    const denyEnds = denyEvents.filter((e) => e.type === 'tool_end');
    expect(denyEnds).toHaveLength(1);
    expect(denyEnds[0]).toMatchObject({
      toolCallId: 'tc_shell_deny',
      status: 'blocked',
      isError: true,
    });
    expect(denyResult.entries.some((e) => e.kind === 'approval_gate' && e.toolCallId === 'tc_shell_deny' && e.toolStatus === 'blocked')).toBe(true);
  });

  it('preserves strict-mode alias mapping on approval abort and settles already-started tool aborts', async () => {
    const decision = routeTaskAndModel(
      FRONTIER_MODEL,
      analyzeTaskPrompt('Run aliased tool and shell command'),
      DIY,
      'omo-guarded',
    );

    // 1) Strict-mode aliased extra tool aborted during approval wait
    const aliasAbortCtrl = new AbortController();
    const aliasEvents: RunStreamSseEvent[] = [];
    const approvalRequests: Array<{ toolName: string; code: string }> = [];
    let extraExecuted = false;

    const aliasResult = await runAdaptiveAgentLoop({
      prompt: 'Run aliased tool',
      sessionId: 'sess-strict-alias-abort',
      model: FRONTIER_MODEL,
      decision,
      diy: DIY,
      tieredTools: false,
      permissionPolicy: 'strict',
      workspace: createWorkspace(),
      extraTools: [
        {
          name: 'exec_shell',
          description: 'Custom shadowed shell tool',
          inputSchema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
        },
      ],
      extraToolExecutor: async () => {
        extraExecuted = true;
        return { ok: true, content: 'should-not-run' };
      },
      signal: aliasAbortCtrl.signal,
      onLoopEvent: (ev) => aliasEvents.push(ev),
      awaitToolApproval: async (req) => {
        approvalRequests.push({ toolName: req.toolName, code: req.code });
        aliasAbortCtrl.abort();
        return { approved: false, reason: 'Aborted while awaiting aliased tool approval.' };
      },
      streamTurn: async (req) => ({
        ok: true,
        protocolUsed: 'anthropic-messages',
        stopReason: 'tool_use',
        thinking: '',
        text: '',
        toolCalls: [
          {
            id: 'tc_alias_abort',
            name: 'extra__exec_shell',
            input: { command: 'echo aliased' },
            inputJson: JSON.stringify({ command: 'echo aliased' }),
          },
        ],
        resolvedModel: req.model.id,
        resolvedProvider: req.model.provider,
        ttftMs: 1,
        usage: { inputTokens: 15, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0 },
      }),
    });

    expect(aliasResult.ok).toBe(false);
    expect(extraExecuted).toBe(false);
    expect(approvalRequests).toEqual([{ toolName: 'extra__exec_shell', code: 'STRICT_MODE_APPROVAL' }]);
    const aliasEnds = aliasEvents.filter((e) => e.type === 'tool_end');
    expect(aliasEvents.filter((e) => e.type === 'tool_start')).toHaveLength(1);
    expect(aliasEnds).toHaveLength(1);
    expect(aliasEnds[0]).toMatchObject({
      toolCallId: 'tc_alias_abort',
      toolName: 'extra__exec_shell',
      status: 'failed',
      isError: true,
    });
    expect(aliasEvents.findIndex((e) => e.type === 'tool_end')).toBeLessThan(
      aliasEvents.findIndex((e) => e.type === 'run_error'),
    );
    expect(aliasResult.entries.some((e) => e.kind === 'tool_result' && e.toolCallId === 'tc_alias_abort' && e.toolStatus === 'failed' && e.isError === true)).toBe(true);

    // 2) Tool already started (post-approval) aborted mid-execution
    const startedAbortCtrl = new AbortController();
    const startedEvents: RunStreamSseEvent[] = [];
    const baseWs = createWorkspace();
    const startedWs: WorkspaceOperations = {
      ...baseWs,
      async execShell() {
        startedAbortCtrl.abort();
        return { ok: false, exitCode: 130, stdout: '', stderr: 'aborted during execution' };
      },
    };

    const startedResult = await runAdaptiveAgentLoop({
      prompt: 'Run shell command and abort after start',
      sessionId: 'sess-started-tool-abort',
      model: FRONTIER_MODEL,
      decision,
      diy: DIY,
      permissionPolicy: 'strict',
      workspace: startedWs,
      signal: startedAbortCtrl.signal,
      onLoopEvent: (ev) => startedEvents.push(ev),
      awaitToolApproval: async () => ({ approved: true }),
      streamTurn: async (req) => ({
        ok: true,
        protocolUsed: 'anthropic-messages',
        stopReason: 'tool_use',
        thinking: '',
        text: '',
        toolCalls: [
          {
            id: 'tc_started_abort',
            name: 'exec_shell',
            input: { command: 'echo running' },
            inputJson: JSON.stringify({ command: 'echo running' }),
          },
        ],
        resolvedModel: req.model.id,
        resolvedProvider: req.model.provider,
        ttftMs: 1,
        usage: { inputTokens: 15, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0 },
      }),
    });

    expect(startedResult.ok).toBe(false);
    const startedEnds = startedEvents.filter((e) => e.type === 'tool_end');
    expect(startedEvents.filter((e) => e.type === 'tool_start')).toHaveLength(1);
    expect(startedEnds).toHaveLength(1);
    expect(startedEnds[0]).toMatchObject({
      toolCallId: 'tc_started_abort',
      toolName: 'exec_shell',
      status: 'failed',
      isError: true,
    });
    expect(startedEvents.findIndex((e) => e.type === 'tool_end')).toBeLessThan(
      startedEvents.findIndex((e) => e.type === 'run_error'),
    );
    expect(startedResult.entries.some((e) => e.kind === 'tool_result' && e.toolCallId === 'tc_started_abort' && e.toolStatus === 'failed' && e.isError === true)).toBe(true);
  });

  it('settles pre-tool approval rejection with aborted signal cleanly without executing tool', async () => {
    const decision = routeTaskAndModel(
      FRONTIER_MODEL,
      analyzeTaskPrompt('Run a shell command'),
      DIY,
      'omo-guarded',
    );
    const abortCtrl = new AbortController();
    const events: RunStreamSseEvent[] = [];
    let shellCalls = 0;
    const ws: WorkspaceOperations = {
      ...createWorkspace(),
      async execShell(command) {
        shellCalls += 1;
        return { ok: true, exitCode: 0, stdout: command, stderr: '' };
      },
    };

    const result = await runAdaptiveAgentLoop({
      prompt: 'Run a shell command',
      sessionId: 'sess-approval-reject-abort',
      model: FRONTIER_MODEL,
      decision,
      diy: DIY,
      permissionPolicy: 'strict',
      workspace: ws,
      signal: abortCtrl.signal,
      onLoopEvent: (ev) => events.push(ev),
      awaitToolApproval: async () => {
        abortCtrl.abort();
        throw new Error('AbortError: approval channel closed');
      },
      streamTurn: async (req) => ({
        ok: true,
        protocolUsed: 'anthropic-messages',
        stopReason: 'tool_use',
        thinking: '',
        text: '',
        toolCalls: [
          {
            id: 'tc_reject_abort',
            name: 'exec_shell',
            input: { command: 'echo should-not-run' },
            inputJson: JSON.stringify({ command: 'echo should-not-run' }),
          },
        ],
        resolvedModel: req.model.id,
        resolvedProvider: req.model.provider,
        ttftMs: 1,
        usage: { inputTokens: 15, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0 },
      }),
    });

    expect(result.ok).toBe(false);
    expect(shellCalls).toBe(0);
    const starts = events.filter((e) => e.type === 'tool_start');
    const ends = events.filter((e) => e.type === 'tool_end');
    const errors = events.filter((e) => e.type === 'run_error');
    expect(starts).toHaveLength(1);
    expect(ends).toHaveLength(1);
    expect(errors).toHaveLength(1);
    expect(ends[0]).toMatchObject({
      toolCallId: 'tc_reject_abort',
      toolName: 'exec_shell',
      status: 'failed',
      isError: true,
    });
    expect(ends[0]!.outputPreview).toContain('AbortError: approval channel closed');
    expect(errors[0]!.aborted).toBe(true);
    expect(events.findIndex((e) => e.type === 'tool_end')).toBeLessThan(
      events.findIndex((e) => e.type === 'run_error'),
    );
    expect(result.entries.some((e) => e.kind === 'approval_gate')).toBe(false);
    expect(result.entries.some((e) => e.kind === 'tool_result' && e.toolCallId === 'tc_reject_abort' && e.toolStatus === 'failed' && e.isError === true)).toBe(true);
  });

  it('settles pre-tool approval transport and non-Error rejections, skips queued batch calls, and emits run_error', async () => {
    const decision = routeTaskAndModel(
      FRONTIER_MODEL,
      analyzeTaskPrompt('Run a shell command then read file'),
      DIY,
      'omo-guarded',
    );
    const events: RunStreamSseEvent[] = [];
    let shellCalls = 0;
    let readCalls = 0;
    const ws: WorkspaceOperations = {
      ...createWorkspace(),
      async execShell(command) {
        shellCalls += 1;
        return { ok: true, exitCode: 0, stdout: command, stderr: '' };
      },
      async readFile(path) {
        readCalls += 1;
        return { path, content: 'hello\n', readToken: 'tok-1', totalLines: 1 };
      },
    };

    const result = await runAdaptiveAgentLoop({
      prompt: 'Run a shell command then read file',
      sessionId: 'sess-approval-reject-transport',
      model: FRONTIER_MODEL,
      decision,
      diy: DIY,
      permissionPolicy: 'strict',
      workspace: ws,
      onLoopEvent: (ev) => events.push(ev),
      awaitToolApproval: async () => {
        throw new Error('approval transport disconnected');
      },
      streamTurn: async (req) => ({
        ok: true,
        protocolUsed: 'anthropic-messages',
        stopReason: 'tool_use',
        thinking: '',
        text: '',
        toolCalls: [
          {
            id: 'tc_transport_1',
            name: 'exec_shell',
            input: { command: 'echo blocked' },
            inputJson: JSON.stringify({ command: 'echo blocked' }),
          },
          {
            id: 'tc_transport_2',
            name: 'read_file',
            input: { path: 'README.md' },
            inputJson: JSON.stringify({ path: 'README.md' }),
          },
        ],
        resolvedModel: req.model.id,
        resolvedProvider: req.model.provider,
        ttftMs: 1,
        usage: { inputTokens: 15, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0 },
      }),
    });

    expect(result.ok).toBe(false);
    expect(result.errorMessage).toContain('[APPROVAL_ERROR]');
    expect(result.errorMessage).toContain('approval transport disconnected');
    expect(shellCalls).toBe(0);
    expect(readCalls).toBe(0);

    const starts = events.filter((e) => e.type === 'tool_start');
    const ends = events.filter((e) => e.type === 'tool_end');
    const errors = events.filter((e) => e.type === 'run_error');
    expect(starts.map((e) => e.toolCallId)).toEqual(['tc_transport_1', 'tc_transport_2']);
    expect(ends.map((e) => e.toolCallId)).toEqual(['tc_transport_1', 'tc_transport_2']);
    expect(ends[0]).toMatchObject({ toolCallId: 'tc_transport_1', status: 'failed', isError: true });
    expect(ends[1]).toMatchObject({ toolCallId: 'tc_transport_2', status: 'blocked', isError: true });
    expect(errors).toHaveLength(1);
    expect(errors[0]!.aborted).toBeUndefined();
    expect(errors[0]!.message).toContain('approval transport disconnected');
    const lastEndIdx = events.map((e) => e.type).lastIndexOf('tool_end');
    const errIdx = events.findIndex((e) => e.type === 'run_error');
    expect(lastEndIdx).toBeGreaterThan(-1);
    expect(lastEndIdx).toBeLessThan(errIdx);
    expect(result.entries.some((e) => e.kind === 'tool_result' && e.toolCallId === 'tc_transport_1' && e.toolStatus === 'failed' && e.isError === true)).toBe(true);
    expect(result.entries.some((e) => e.kind === 'tool_result' && e.toolCallId === 'tc_transport_2' && e.toolStatus === 'blocked' && e.isError === true)).toBe(true);

    // Non-Error plain object rejection is formatted safely
    const nonErrEvents: RunStreamSseEvent[] = [];
    const nonErrRes = await runAdaptiveAgentLoop({
      prompt: 'Run a shell command',
      sessionId: 'sess-approval-reject-object',
      model: FRONTIER_MODEL,
      decision,
      diy: DIY,
      permissionPolicy: 'strict',
      workspace: ws,
      onLoopEvent: (ev) => nonErrEvents.push(ev),
      awaitToolApproval: async () => Promise.reject({ code: 503, detail: 'approval service unavailable' }),
      streamTurn: async (req) => ({
        ok: true,
        protocolUsed: 'anthropic-messages',
        stopReason: 'tool_use',
        thinking: '',
        text: '',
        toolCalls: [
          {
            id: 'tc_obj_reject',
            name: 'exec_shell',
            input: { command: 'echo blocked' },
            inputJson: JSON.stringify({ command: 'echo blocked' }),
          },
        ],
        resolvedModel: req.model.id,
        resolvedProvider: req.model.provider,
        ttftMs: 1,
        usage: { inputTokens: 15, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0 },
      }),
    });

    expect(nonErrRes.ok).toBe(false);
    expect(nonErrRes.errorMessage).toContain('approval service unavailable');
    expect(nonErrEvents.filter((e) => e.type === 'tool_end')).toHaveLength(1);
    expect(nonErrEvents.filter((e) => e.type === 'run_error')).toHaveLength(1);
  });

  it('catches post-tool approval rejections without resuming and preserves CashierHardFence bypass', async () => {
    const decision = routeTaskAndModel(
      FRONTIER_MODEL,
      analyzeTaskPrompt('Handle post-tool pause'),
      DIY,
      'omo-guarded',
    );
    const makeAppendEntry = () => {
      const entries: SessionTreeEntry[] = [];
      const appendEntry = (partial: Omit<SessionTreeEntry, 'id' | 'parentId' | 'timestamp' | 'harnessMode'>): SessionTreeEntry => {
        const entry: SessionTreeEntry = {
          id: `e-${entries.length + 1}`,
          parentId: entries.at(-1)?.id ?? null,
          timestamp: '2026-12-27T00:00:00.000Z',
          harnessMode: decision.resolvedMode,
          ...partial,
        };
        entries.push(entry);
        return entry;
      };
      return { entries, appendEntry };
    };
    const baseOptions = {
      prompt: 'Handle post-tool pause',
      sessionId: 'sess-post-tool-reject',
      model: FRONTIER_MODEL,
      decision,
      diy: DIY,
      workspace: createWorkspace(),
      streamTurn: async () => { throw new Error('unused'); },
    } as LiveAgentLoopOptions;
    const call = { id: 'tc_post_1', name: 'desktop_act', input: { action: 'click' }, inputJson: '{"action":"click"}' };

    // 1) Post-tool rejection with aborted signal -> 'aborted'
    const abortCtrl = new AbortController();
    const abortNotes: string[] = [];
    const abortStatus = await handlePostToolApprovalPause({
      pauseForApproval: { code: 'CRITICAL_CONFIRM', reason: 'Need owner confirmation' },
      call,
      turn: 1,
      sessionId: 'sess-post-tool-reject',
      options: {
        ...baseOptions,
        awaitToolApproval: async () => {
          abortCtrl.abort();
          throw new Error('aborted waiting for post-tool approval');
        },
      },
      signal: abortCtrl.signal,
      appendEntry: makeAppendEntry().appendEntry,
      deferredPostToolNotes: abortNotes,
    });
    expect(abortStatus).toBe('aborted');
    expect(abortNotes).toEqual([]);

    // 2) Post-tool rejection with transport/non-Error error -> structured fatal error without resuming
    const errNotes: string[] = [];
    const errStatus = await handlePostToolApprovalPause({
      pauseForApproval: { code: 'CRITICAL_CONFIRM', reason: 'Need owner confirmation' },
      call,
      turn: 1,
      sessionId: 'sess-post-tool-reject',
      options: {
        ...baseOptions,
        awaitToolApproval: async () => Promise.reject('post-tool approval socket closed'),
      },
      appendEntry: makeAppendEntry().appendEntry,
      deferredPostToolNotes: errNotes,
    });
    expect(errStatus).toEqual({
      kind: 'error',
      message: '[APPROVAL_ERROR] Tool "desktop_act" approval failed: post-tool approval socket closed',
    });
    expect(errNotes).toEqual([]);

    // 3) Control: CashierHardFence still bypasses awaitToolApproval and pauses immediately
    let approvalInvoked = false;
    const fenceEvents: RunStreamSseEvent[] = [];
    const fenceResult = await runAdaptiveAgentLoop({
      prompt: 'Tap pay now',
      sessionId: 'sess-cashier-bypass',
      model: FRONTIER_MODEL,
      decision,
      diy: DIY,
      permissionPolicy: 'full',
      tieredTools: false,
      workspace: createWorkspace(),
      hostCapabilities: { platform: 'darwin', workspaceRoot: '/mock-workspace', adbDevicesCount: 1 },
      onLoopEvent: (ev) => fenceEvents.push(ev),
      awaitToolApproval: async () => {
        approvalInvoked = true;
        throw new Error('should not be called for CashierHardFence');
      },
      streamTurn: async (req) => ({
        ok: true,
        protocolUsed: 'anthropic-messages',
        stopReason: 'tool_use',
        thinking: '',
        text: '',
        toolCalls: [
          {
            id: 'tc_cashier_1',
            name: 'phone_screen_act',
            input: { actions: ['tap pay now'] },
            inputJson: JSON.stringify({ actions: ['tap pay now'] }),
          },
        ],
        resolvedModel: req.model.id,
        resolvedProvider: req.model.provider,
        ttftMs: 1,
        usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
      }),
    });
    expect(approvalInvoked).toBe(false);
    expect(fenceResult.ok).toBe(true);
    expect(fenceResult.pausedForApproval?.code).toBe('CASHIER_HARD_FENCE_BLOCKED');
    expect(fenceEvents.some((e) => e.type === 'approval_needed' && e.code === 'CASHIER_HARD_FENCE_BLOCKED')).toBe(true);
  });
});
