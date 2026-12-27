import { describe, expect, it } from 'vitest';
import type {
  ModelDescriptor,
  OsmatDiyProfile,
  SessionTreeEntry,
  WireToolCall,
  WireTurnResult,
  WorkspaceOperations,
} from '@osmat/protocol';
import {
  analyzeTaskPrompt,
  routeTaskAndModel,
  runAdaptiveAgentLoop,
  verifyClaimReceipt,
} from '../src/index.js';

/**
 * Regression tests for verifyClaimReceipt with blocked tool_result diffStat
 * (e.g., writable delegate_subagent paused on CASHIER_HARD_FENCE_BLOCKED).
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
  modalities: { input: ['text', 'image', 'pdf'], output: ['text'] },
  preferredWireApi: 'anthropic-messages',
};

function makeDiy(overrides?: Partial<OsmatDiyProfile>): OsmatDiyProfile {
  return {
    profileName: 'Tanner Subagent Claim Receipt Test',
    selfHostedSiteUrl: 'https://osmat.example.internal',
    defaultExecutionPlane: 'workstation-remote',
    defaultHarnessMode: 'auto',
    liveApiEndpoint: 'http://127.0.0.1:3425/v1',
    liveApiKey: 'test-key',
    compactionThresholdPct: 78,
    enableModelSelfCompaction: true,
    enableHashlineOnWeakModels: true,
    customSystemPreamble: 'Maintain strict LF line endings.',
    tierOverrides: {},
    forcedGuards: ['claim-receipt-verifier'],
    enabledPlugins: ['magpie'],
    ...overrides,
  };
}

function makeCall(id: string, name: string, input: Record<string, unknown>): WireToolCall {
  return { id, name, input };
}

function makeTurnResult(partial: Partial<WireTurnResult>): WireTurnResult {
  return {
    ok: true,
    protocolUsed: 'anthropic-messages',
    stopReason: partial.toolCalls && partial.toolCalls.length > 0 ? 'tool_use' : 'end_turn',
    text: '',
    thinking: '',
    toolCalls: [],
    resolvedModel: FRONTIER_MODEL.id,
    resolvedProvider: FRONTIER_MODEL.provider,
    ttftMs: 1,
    usage: { inputTokens: 40, outputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0 },
    ...partial,
  };
}

function createMemoryWorkspace(seed: Record<string, string> = {}) {
  const files = new Map<string, string>(Object.entries(seed));
  const shellCalls: string[] = [];
  let tokSeq = 0;

  const workspace: WorkspaceOperations = {
    rootDir: '/mock-workspace',
    async listFiles() {
      return Array.from(files.entries()).map(([path, text]) => ({
        path,
        sizeBytes: text.length,
        updatedAt: '2026-12-26T00:00:00.000Z',
        lineCount: text.split('\n').length,
      }));
    },
    async readFile({ path, offsetLine = 1, limitLines = 200 }) {
      const content = files.get(path);
      if (content === undefined) {
        return {
          ok: false, path, content: '', totalLines: 0, returnedLines: 0, startLine: 1, endLine: 0,
          truncated: false, lineEnding: 'LF', readToken: '', error: `ENOENT: "${path}"`,
        };
      }
      const allLines = content.split('\n');
      const startIdx = Math.max(0, offsetLine - 1);
      const slice = allLines.slice(startIdx, startIdx + limitLines);
      tokSeq += 1;
      return {
        ok: true, path, content: slice.join('\n'), totalLines: allLines.length, returnedLines: slice.length,
        startLine: startIdx + 1, endLine: startIdx + slice.length, truncated: startIdx + slice.length < allLines.length,
        lineEnding: 'LF', readToken: `rtok-${tokSeq}`,
      };
    },
    async writeFile({ path, content }) {
      const existed = files.has(path);
      files.set(path, content);
      tokSeq += 1;
      const additions = content.split('\n').length;
      return {
        ok: true, path, bytesWritten: content.length, created: !existed, lineEnding: 'LF',
        diffStat: { additions, deletions: 0, patch: `@@ +1,${additions} @@` }, nextReadToken: `rtok-${tokSeq}`,
      };
    },
    async editFile({ path, oldText, newText }) {
      const current = files.get(path);
      if (current === undefined || !oldText || !current.includes(oldText)) {
        return { ok: false, path, lineEndingPreserved: 'LF', diffStat: { additions: 0, deletions: 0, patch: '' }, error: 'edit failed' };
      }
      files.set(path, current.replace(oldText, newText ?? ''));
      tokSeq += 1;
      return {
        ok: true, path, lineEndingPreserved: 'LF',
        diffStat: { additions: 1, deletions: 1, patch: '@@ -1 +1 @@' }, nextReadToken: `rtok-${tokSeq}`,
      };
    },
    async execShell({ command }) {
      shellCalls.push(command);
      return { ok: true, command, exitCode: 0, stdout: 'PASS all checks', stderr: '', durationMs: 1, timedOut: false };
    },
    async grepSearch() {
      return { ok: true, matches: [], truncated: false };
    },
  };

  return { workspace, files, shellCalls };
}

function makeEntry(overrides: Partial<SessionTreeEntry> & Pick<SessionTreeEntry, 'id' | 'kind'>): SessionTreeEntry {
  return {
    parentId: null,
    timestamp: '2026-12-26T00:00:00.000Z',
    harnessMode: 'pi-sovereign',
    title: overrides.id,
    content: '',
    ...overrides,
  };
}

describe('@osmat/harness — verifyClaimReceipt blocked diffStat handling', () => {
  it('treats blocked tool_result with diffStat (including zero-delta) as committed edits while skipping zero-mutation blocked tools', () => {
    const blockedWithDiff = verifyClaimReceipt('Fix complete.', [
      makeEntry({ id: 'u1', kind: 'user', content: 'Delegate file update' }),
      makeEntry({
        id: 'tr-blocked-diff',
        parentId: 'u1',
        kind: 'tool_result',
        toolCallId: 'del_1',
        toolName: 'delegate_subagent',
        toolStatus: 'blocked',
        diffStat: { additions: 2, deletions: 0 },
        content: '{"ok":false,"pausedForApproval":{"code":"CASHIER_HARD_FENCE_BLOCKED"}}',
      }),
    ]);
    expect(blockedWithDiff.claimDetected).toBe(true);
    expect(blockedWithDiff.lastEditEntryId).toBe('tr-blocked-diff');
    expect(blockedWithDiff.passed).toBe(false);

    const blockedWithZeroDeltaDiff = verifyClaimReceipt('Fix complete.', [
      makeEntry({ id: 'u1', kind: 'user', content: 'Delegate file update with zero net delta' }),
      makeEntry({
        id: 'tr-blocked-zero-delta',
        parentId: 'u1',
        kind: 'tool_result',
        toolCallId: 'del_2',
        toolName: 'delegate_subagent',
        toolStatus: 'blocked',
        diffStat: { additions: 0, deletions: 0 },
        content: '{"ok":false,"pausedForApproval":{"code":"CASHIER_HARD_FENCE_BLOCKED"}}',
      }),
    ]);
    expect(blockedWithZeroDeltaDiff.claimDetected).toBe(true);
    expect(blockedWithZeroDeltaDiff.lastEditEntryId).toBe('tr-blocked-zero-delta');
    expect(blockedWithZeroDeltaDiff.passed).toBe(false);

    const blockedNoDiff = verifyClaimReceipt('Fix complete.', [
      makeEntry({ id: 'u1', kind: 'user', content: 'Attempt blocked write' }),
      makeEntry({
        id: 'tr-blocked-no-diff',
        parentId: 'u1',
        kind: 'tool_result',
        toolCallId: 'w_1',
        toolName: 'write_file',
        toolStatus: 'blocked',
        content: '[USER_DENIED_APPROVAL] write_file denied',
      }),
    ]);
    expect(blockedNoDiff.claimDetected).toBe(true);
    expect(blockedNoDiff.lastEditEntryId).toBeUndefined();
    expect(blockedNoDiff.passed).toBe(true);
  });

  it('triggers claim-receipt-verifier on resume after paused writable delegate_subagent (completion-only claim)', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('Delegate edit and verify', 'desktop'), diy, 'pi-sovereign');
    const { workspace, files, shellCalls } = createMemoryWorkspace();
    let parentTurn = 0;
    let subTurn = 0;

    const pauseRes = await runAdaptiveAgentLoop({
      sessionId: 'sess-subagent-pause-completion',
      prompt: 'Delegate creating src/feature.ts then handle checkout',
      model: FRONTIER_MODEL,
      decision,
      diy,
      workspace,
      hostCapabilities: { platform: 'windows', workspaceRoot: '/mock-workspace', adbDevicesCount: 1 },
      phoneScreenAct: async () => ({
        ok: false,
        cashierBlocked: true,
        code: 'CASHIER_HARD_FENCE_BLOCKED',
        hint: 'Payment screen detected',
      }),
      streamTurn: async (req) => {
        if (req.sessionId.includes('-sub-')) {
          subTurn += 1;
          if (subTurn === 1) {
            return makeTurnResult({
              toolCalls: [
                makeCall('sub_w1', 'write_file', { path: 'src/feature.ts', content: 'export const ready = true;\n' }),
                makeCall('sub_pay1', 'phone_screen_act', { actions: ['tap 去支付 ¥199'] }),
              ],
            });
          }
          return makeTurnResult({ text: 'Subagent finished.' });
        }
        parentTurn += 1;
        return makeTurnResult({
          toolCalls: [makeCall('del_pause_1', 'delegate_subagent', { role: 'Implementer', task: 'Create src/feature.ts and pay', readonly: false })],
        });
      },
    });

    expect(pauseRes.ok).toBe(true);
    expect(pauseRes.pausedForApproval?.code).toBe('CASHIER_HARD_FENCE_BLOCKED');
    expect(files.get('src/feature.ts')).toBe('export const ready = true;\n');

    const subToolResult = pauseRes.entries.find((e) => e.kind === 'tool_result' && e.toolCallId === 'del_pause_1');
    expect(subToolResult?.toolStatus).toBe('blocked');
    expect(subToolResult?.diffStat).toEqual({ additions: 1, deletions: 0 });

    let resumeTurn = 0;
    const resumeRes = await runAdaptiveAgentLoop({
      sessionId: 'sess-subagent-pause-completion',
      prompt: 'Approval handled, please wrap up.',
      model: FRONTIER_MODEL,
      decision,
      diy,
      workspace,
      priorEntries: pauseRes.entries,
      activeLeafId: pauseRes.activeLeafId,
      streamTurn: async () => {
        resumeTurn += 1;
        if (resumeTurn === 1) {
          return makeTurnResult({ text: 'Fix complete.' });
        }
        if (resumeTurn === 2) {
          return makeTurnResult({ toolCalls: [makeCall('chk_post_1', 'exec_shell', { command: 'npm test' })] });
        }
        return makeTurnResult({ text: 'Fix complete. All tests pass.' });
      },
    });

    expect(resumeRes.ok).toBe(true);
    expect(resumeRes.guardsTriggered).toContain('claim-receipt-verifier');
    expect(shellCalls).toEqual(['npm test']);
    const resumeAssistants = resumeRes.entries.filter((e) => e.kind === 'assistant' && e.receiptCheck);
    expect(resumeAssistants[0]?.receiptCheck?.passed).toBe(false);
    expect(resumeAssistants[0]?.receiptCheck?.lastEditEntryId).toBe(subToolResult?.id);
    expect(resumeAssistants[resumeAssistants.length - 1]?.receiptCheck?.passed).toBe(true);
  });

  it('triggers claim-receipt-verifier on resume for stale pre-edit test claims after paused writable delegate_subagent', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('Run baseline test then delegate edit', 'desktop'), diy, 'pi-sovereign');
    const { workspace, shellCalls } = createMemoryWorkspace();
    let parentTurn = 0;
    let subTurn = 0;

    const pauseRes = await runAdaptiveAgentLoop({
      sessionId: 'sess-subagent-pause-stale-test',
      prompt: 'Run npm test first, then delegate creating src/updated.ts',
      model: FRONTIER_MODEL,
      decision,
      diy,
      workspace,
      hostCapabilities: { platform: 'windows', workspaceRoot: '/mock-workspace', adbDevicesCount: 1 },
      phoneScreenAct: async () => ({
        ok: false,
        cashierBlocked: true,
        code: 'CASHIER_HARD_FENCE_BLOCKED',
        hint: 'Payment screen detected',
      }),
      streamTurn: async (req) => {
        if (req.sessionId.includes('-sub-')) {
          subTurn += 1;
          if (subTurn === 1) {
            return makeTurnResult({
              toolCalls: [
                makeCall('sub_w2', 'write_file', { path: 'src/updated.ts', content: 'export const v = 2;\n' }),
                makeCall('sub_pay2', 'phone_screen_act', { actions: ['tap 去支付 ¥99'] }),
              ],
            });
          }
          return makeTurnResult({ text: 'Subagent finished.' });
        }
        parentTurn += 1;
        if (parentTurn === 1) {
          return makeTurnResult({
            toolCalls: [makeCall('chk_pre_1', 'exec_shell', { command: 'npm test' })],
          });
        }
        return makeTurnResult({
          toolCalls: [makeCall('del_pause_2', 'delegate_subagent', { role: 'Implementer', task: 'Create src/updated.ts and pay', readonly: false })],
        });
      },
    });

    expect(pauseRes.ok).toBe(true);
    expect(pauseRes.pausedForApproval?.code).toBe('CASHIER_HARD_FENCE_BLOCKED');
    expect(shellCalls).toEqual(['npm test']);

    const subToolResult = pauseRes.entries.find((e) => e.kind === 'tool_result' && e.toolCallId === 'del_pause_2');
    expect(subToolResult?.toolStatus).toBe('blocked');
    expect(subToolResult?.diffStat).toEqual({ additions: 1, deletions: 0 });

    let resumeTurn = 0;
    const resumeRes = await runAdaptiveAgentLoop({
      sessionId: 'sess-subagent-pause-stale-test',
      prompt: 'Approval handled, report status.',
      model: FRONTIER_MODEL,
      decision,
      diy,
      workspace,
      priorEntries: pauseRes.entries,
      activeLeafId: pauseRes.activeLeafId,
      streamTurn: async () => {
        resumeTurn += 1;
        if (resumeTurn === 1) {
          return makeTurnResult({ text: 'All tests pass.' });
        }
        if (resumeTurn === 2) {
          return makeTurnResult({ toolCalls: [makeCall('chk_post_2', 'exec_shell', { command: 'npm test' })] });
        }
        return makeTurnResult({ text: 'Verified: all tests pass.' });
      },
    });

    expect(resumeRes.ok).toBe(true);
    expect(resumeRes.guardsTriggered).toContain('claim-receipt-verifier');
    expect(shellCalls).toEqual(['npm test', 'npm test']);
    const resumeAssistants = resumeRes.entries.filter((e) => e.kind === 'assistant' && e.receiptCheck);
    expect(resumeAssistants[0]?.receiptCheck?.passed).toBe(false);
    expect(resumeAssistants[0]?.receiptCheck?.lastEditEntryId).toBe(subToolResult?.id);
    expect(resumeAssistants[resumeAssistants.length - 1]?.receiptCheck?.passed).toBe(true);
  });
});
