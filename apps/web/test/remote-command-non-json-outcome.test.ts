/**
 * Web Remote Command Non-JSON / Empty HTTP 200 Outcome Classification & Reconciliation Tests.
 * Verifies that receiptless `{ ok: true, raw }` and empty HTTP 200 responses are classified as
 * `indeterminate` (`command_outcome_unknown`) across all write commands, preserving drafts and
 * reconciling by `clientCmdId` before any retry, while valid receipts and legacy payloads pass.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dispatchRemoteCommand, type RemoteSessionDetail } from '../src/lib/agenthubRemoteClient';
import {
  classifyRemoteCommandResult,
  executeUnknownOutcomeRetry,
  UNKNOWN_OUTCOME_MESSAGE,
} from '../src/lib/remoteCommandRetry';
import type { OptimisticRemotePrompt } from '../src/state/agentHubFsm';

const HTML_INTERSTITIAL = '<!DOCTYPE html><html><head><title>Cloudflare Access</title></head><body>Login</body></html>';

const WRITE_COMMANDS: Array<Record<string, unknown>> = [
  { action: 'send_message', text: 'deploy release' },
  { action: 'send_prompt', text: 'deploy release' },
  { action: 'resolve_approval', approval_id: 'ap-1', approved: true },
  { action: 'connect', mode: 'attach', workspace_path: '/work' },
  { action: 'interrupt' },
  { action: 'set_model', model: 'gpt-5' },
  { action: 'answer_question', question_id: 'q-1', answers: ['yes'] },
];

describe('classifyRemoteCommandResult receiptless 2xx guards', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('classifies receiptless { ok: true, raw } and empty HTTP 200 objects as indeterminate across all write commands', () => {
    const noQuestion = () => undefined;

    for (const command of WRITE_COMMANDS) {
      const action = String(command.action);
      const htmlRes = classifyRemoteCommandResult({
        result: { ok: true, status: 200, data: { ok: true, raw: HTML_INTERSTITIAL } as Record<string, unknown> },
        command,
        hubSessionId: 'hub-1',
        clientCmdId: `cmd-html-${action}`,
        deliveredQuestionId: noQuestion,
      });
      expect(htmlRes, `${action} html`).toEqual({
        ok: false,
        status: 200,
        data: null,
        errorCode: 'command_outcome_unknown',
        errorMessage: UNKNOWN_OUTCOME_MESSAGE,
        outcome: 'indeterminate',
        clientCmdId: `cmd-html-${action}`,
      });

      const emptyRes = classifyRemoteCommandResult({
        result: { ok: true, status: 200, data: { ok: true } as Record<string, unknown> },
        command,
        hubSessionId: 'hub-1',
        clientCmdId: `cmd-empty-${action}`,
        deliveredQuestionId: noQuestion,
      });
      expect(emptyRes, `${action} empty`).toEqual({
        ok: false,
        status: 200,
        data: null,
        errorCode: 'command_outcome_unknown',
        errorMessage: UNKNOWN_OUTCOME_MESSAGE,
        outcome: 'indeterminate',
        clientCmdId: `cmd-empty-${action}`,
      });

      const nullDataRes = classifyRemoteCommandResult({
        result: { ok: true, status: 200, data: null },
        command,
        hubSessionId: 'hub-1',
        clientCmdId: `cmd-null-${action}`,
        deliveredQuestionId: noQuestion,
      });
      expect(nullDataRes, `${action} null`).toEqual({
        ok: false,
        status: 200,
        data: null,
        errorCode: 'command_outcome_unknown',
        errorMessage: UNKNOWN_OUTCOME_MESSAGE,
        outcome: 'indeterminate',
        clientCmdId: `cmd-null-${action}`,
      });
    }
  });

  it('preserves valid HTTP 200 receipts, HTTP 202 queued, and legacy structured JSON payloads', () => {
    const noQuestion = () => undefined;

    for (const receiptStatus of ['accepted', 'running', 'succeeded']) {
      const res = classifyRemoteCommandResult({
        result: {
          ok: true,
          status: 200,
          data: {
            hub_session_id: 'hub-1',
            receipt: { status: receiptStatus, client_cmd_id: 'cmd-ok' },
          },
        },
        command: { action: 'send_message', text: 'hello' },
        hubSessionId: 'hub-1',
        clientCmdId: 'cmd-ok',
        deliveredQuestionId: noQuestion,
      });
      expect(res).toMatchObject({ ok: true, status: 200, outcome: 'executed', clientCmdId: 'cmd-ok' });
    }

    const queued202 = classifyRemoteCommandResult({
      result: { ok: true, status: 202, data: { hub_session_id: 'hub-1', status: 'queued' } },
      command: { action: 'resolve_approval', approval_id: 'ap-1', approved: true },
      hubSessionId: 'hub-1',
      clientCmdId: 'cmd-202',
      deliveredQuestionId: noQuestion,
    });
    expect(queued202).toMatchObject({ ok: true, status: 202, outcome: 'executed', clientCmdId: 'cmd-202' });

    for (const legacyData of [
      { queued: true },
      { status: 'accepted' },
      { session: { hub_session_id: 'hub-1' } },
      { command: { client_cmd_id: 'cmd-legacy' } },
    ] as Array<Record<string, unknown>>) {
      const res = classifyRemoteCommandResult({
        result: { ok: true, status: 200, data: legacyData },
        command: { action: 'send_message', text: 'legacy' },
        hubSessionId: 'hub-1',
        clientCmdId: 'cmd-legacy',
        deliveredQuestionId: noQuestion,
      });
      expect(res).toMatchObject({ ok: true, status: 200, outcome: 'executed', clientCmdId: 'cmd-legacy' });
    }
  });

  it('classifies HTTP 502 indeterminate and receiptless HTTP 200 responses from dispatchRemoteCommand and reconciles by clientCmdId without duplicate writes', async () => {
    vi.stubGlobal('navigator', { onLine: true });

    // 1. Server returns HTTP 502 command_outcome_unknown
    vi.stubGlobal('fetch', async () => Response.json(
      { ok: false, error: 'command_outcome_unknown', indeterminate: true },
      { status: 502 },
    ));
    const res502 = await dispatchRemoteCommand(
      'runner-1',
      'hub-1',
      'gen-1',
      { action: 'send_message', text: 'important prompt' },
      'cmd-reconcile-1',
    );
    expect(res502).toMatchObject({
      ok: false,
      status: 502,
      data: null,
      errorCode: 'command_outcome_unknown',
      errorMessage: UNKNOWN_OUTCOME_MESSAGE,
      outcome: 'indeterminate',
      clientCmdId: 'cmd-reconcile-1',
    });

    // 2. Even if an intermediate layer returned HTTP 200 { ok: true, raw }, dispatchRemoteCommand still fails closed
    vi.stubGlobal('fetch', async () => Response.json({ ok: true, raw: HTML_INTERSTITIAL }, { status: 200 }));
    const resRaw = await dispatchRemoteCommand(
      'runner-1',
      'hub-1',
      'gen-1',
      { action: 'resolve_approval', approval_id: 'ap-1', approved: true },
      'cmd-reconcile-2',
    );
    expect(resRaw).toMatchObject({
      ok: false,
      status: 200,
      data: null,
      errorCode: 'command_outcome_unknown',
      errorMessage: UNKNOWN_OUTCOME_MESSAGE,
      outcome: 'indeterminate',
      clientCmdId: 'cmd-reconcile-2',
    });

    // 3. Reconciling via executeUnknownOutcomeRetry checks session detail by clientCmdId and avoids duplicate write
    let prompts: OptimisticRemotePrompt[] = [{
      id: 'opt-1',
      runnerId: 'runner-1',
      hubSessionId: 'hub-1',
      clientCmdId: 'cmd-reconcile-1',
      text: 'important prompt',
      createdAt: Date.now(),
      status: 'failed',
      errorCode: 'command_outcome_unknown',
      errorMessage: UNKNOWN_OUTCOME_MESSAGE,
      retryCommand: {
        hostGeneration: 'gen-1',
        command: { action: 'send_message', text: 'important prompt' },
      },
    }];
    const dispatchSpy = vi.fn();
    const refreshSpy = vi.fn(async () => undefined);
    const reconciledSpy = vi.fn();
    const detailData: RemoteSessionDetail = {
      runner_id: 'runner-1',
      hub_session_id: 'hub-1',
      binding: {
        hub_session_id: 'hub-1',
        provider: 'codex',
        workspace_path: '/work',
        execution_state: 'running',
        current_turn_id: 'turn-reconciled-1',
        control_connected: true,
      },
      commands: [
        {
          command: {
            client_cmd_id: 'cmd-reconcile-1',
            hub_session_id: 'hub-1',
            action: 'send_message',
          },
          receipt: {
            status: 'accepted',
            client_cmd_id: 'cmd-reconcile-1',
            result: { turn: { id: 'turn-reconciled-1' } },
          },
        },
      ],
    };

    const retryResult = await executeUnknownOutcomeRetry({
      prompt: prompts[0]!,
      currentHostGeneration: 'gen-1',
      inFlightIds: new Set<string>(),
      setOptimisticPrompts: (updater) => { prompts = updater(prompts); },
      refreshActiveHistory: refreshSpy,
      onReconciled: reconciledSpy,
      fetchDetail: async () => ({ ok: true, status: 200, data: detailData }),
      dispatchCommand: dispatchSpy,
    });

    expect(retryResult).toBe('reconciled');
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(reconciledSpy).toHaveBeenCalledTimes(1);
    expect(prompts[0]?.status).toBe('sent');
    expect(prompts[0]?.turnId).toBe('turn-reconciled-1');
  });
});
