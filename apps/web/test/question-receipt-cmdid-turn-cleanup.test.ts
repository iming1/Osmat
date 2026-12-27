/**
 * Osmat — Regression tests for remote question receipt failure classification,
 * edited-answer `client_cmd_id` rotation, and `turn/completed` cleanup fencing.
 * Author: Tanner
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  deliveredQuestionId,
  type RemoteCommandRecord,
  type RemotePendingQuestion,
  type RemoteSessionInfo,
} from '../src/lib/agenthubRemoteClient';
import { classifyRemoteCommandResult } from '../src/lib/remoteCommandRetry';
import {
  applyGlobalStreamFrameToInterventions,
  clearQuestionCommandAttempts,
  interventionKey,
  mergeGlobalPendingQuestions,
  questionAttemptKey,
  questionKey,
  rememberQuestionCommandAttempt,
  type GlobalRemoteApproval,
  type GlobalRemoteQuestion,
} from '../src/state/agentHubInterventions';
import {
  clearAllQuestionDrafts,
  getOrCreateQuestionCmdId,
  getQuestionDraft,
  setQuestionDraft,
  settleQuestionDispatch,
} from '../src/state/questionDraftStore';

function makeQuestion(overrides: Partial<GlobalRemoteQuestion> = {}): GlobalRemoteQuestion {
  return {
    runnerId: 'r1',
    hubSessionId: 'hub-1',
    questionId: 'q-1',
    prompt: 'Proceed with deployment?',
    options: [{ label: 'Yes' }, { label: 'No' }],
    multiSelect: false,
    hostGeneration: 'g1',
    turnId: 't1',
    ...overrides,
  };
}

function makeApproval(overrides: Partial<GlobalRemoteApproval> = {}): GlobalRemoteApproval {
  return {
    runnerId: 'r1',
    approvalId: 'ap-1',
    hubSessionId: 'hub-1',
    hostGeneration: 'g1',
    turnId: 't1',
    ...overrides,
  };
}

const LIVE_SESSION: RemoteSessionInfo = {
  runnerId: 'r1',
  hubSessionId: 'hub-1',
  hostGeneration: 'g1',
  currentTurnId: 't1',
  executionState: 'waiting_user',
  workspacePath: '/repo',
  agentType: 'codex',
  controlConnected: true,
  online: true,
};

afterEach(() => {
  clearAllQuestionDrafts();
  clearQuestionCommandAttempts();
});

describe('question receipt failure classification and merge projection', () => {
  it('classifies answer_question accepted + response_sent:false as immediate terminal failure across N=20 trials without losing draft', () => {
    for (let i = 0; i < 20; i += 1) {
      const qId = `q-fail-${i}`;
      const attemptKey = questionAttemptKey('r1', makeQuestion({ questionId: qId }));
      const draft = { picked: ['Yes'], custom: `custom-${i}`, preferCustom: true };
      setQuestionDraft(attemptKey, draft);
      const cmdId = getOrCreateQuestionCmdId(attemptKey, `custom-${i}`, () => `cmd-fail-${i}`);
      const receiptCode = i % 2 === 0 ? undefined : 'delivery_dropped';

      const classified = classifyRemoteCommandResult({
        result: {
          ok: true,
          status: 200,
          data: {
            hub_session_id: 'hub-1',
            receipt: {
              status: 'accepted',
              code: receiptCode,
              client_cmd_id: cmdId,
              result: { question_id: qId, response_sent: false },
            },
          },
        },
        command: { action: 'answer_question', question_id: qId, answer: `custom-${i}` },
        hubSessionId: 'hub-1',
        clientCmdId: cmdId,
        deliveredQuestionId,
      });

      expect(classified.ok).toBe(false);
      expect(classified.outcome).toBe('failed');
      expect(classified.errorCode).toBe(receiptCode ?? 'command_rejected');

      const settled = settleQuestionDispatch(attemptKey, classified);
      expect(settled.outcome).toBe('failed');
      expect(settled.succeeded).toBe(false);
      expect(settled.tactile).toBe('reject');
      expect(settled.removeQuestion).toBe(false);
      expect(settled.scheduleRefresh).toBe(false);
      expect(getQuestionDraft(attemptKey)).toEqual(draft);
    }
  });

  it('keeps indeterminate and missing response_sent as non-confirmed pending states', () => {
    const indet = classifyRemoteCommandResult({
      result: { ok: true, status: 200, data: { receipt: { status: 'indeterminate' } } },
      command: { action: 'answer_question', question_id: 'q-1', answer: 'Yes' },
      hubSessionId: 'hub-1',
      clientCmdId: 'cmd-indet',
      deliveredQuestionId,
    });
    expect(indet.ok).toBe(false);
    expect(indet.outcome).toBe('indeterminate');
    expect(indet.errorCode).toBe('indeterminate');

    const unconfirmed = classifyRemoteCommandResult({
      result: {
        ok: true,
        status: 200,
        data: { hub_session_id: 'hub-1', receipt: { status: 'accepted', result: { question_id: 'q-1' } } },
      },
      command: { action: 'answer_question', question_id: 'q-1', answer: 'Yes' },
      hubSessionId: 'hub-1',
      clientCmdId: 'cmd-unconf',
      deliveredQuestionId,
    });
    expect(unconfirmed.ok).toBe(false);
    expect(unconfirmed.errorCode).toBe('question_unconfirmed');
    expect(settleQuestionDispatch('["r1","hub-1","q-1","g1","t1"]', unconfirmed).outcome).toBe('pending');
  });

  it('projects accepted + response_sent:false as failed in mergeGlobalPendingQuestions across N=20 trials', () => {
    const target = { runnerId: 'r1', hubSessionId: 'hub-1' };
    for (let i = 0; i < 20; i += 1) {
      const qId = `q-merge-${i}`;
      const cmdId = `cmd-merge-${i}`;
      const q = makeQuestion({ questionId: qId });
      const key = questionKey('r1', q);
      rememberQuestionCommandAttempt(cmdId, {
        runnerId: 'r1',
        hubSessionId: 'hub-1',
        questionId: qId,
        hostGeneration: 'g1',
        turnId: 't1',
      });
      const cmdRecord: RemoteCommandRecord = {
        command: {
          hub_session_id: 'hub-1',
          host_generation: 'g1',
          client_cmd_id: cmdId,
          command: { action: 'answer_question', question_id: qId, answer: 'Yes' },
        },
        receipt: {
          status: 'accepted',
          result: { question_id: qId, response_sent: false },
        },
      };

      const merged = mergeGlobalPendingQuestions(
        { [key]: q },
        target,
        [q as RemotePendingQuestion],
        new Map(),
        [cmdRecord],
        [LIVE_SESSION],
      );
      expect(merged).toHaveLength(1);
      expect(merged[0]?.answerState?.status).toBe('failed');
      expect(merged[0]?.answerState?.clientCmdId).toBe(cmdId);
    }

    // Accepted without response_sent:false remains pending (unconfirmed).
    const qUnconf = makeQuestion({ questionId: 'q-unconf' });
    const kUnconf = questionKey('r1', qUnconf);
    rememberQuestionCommandAttempt('cmd-unconf', {
      runnerId: 'r1',
      hubSessionId: 'hub-1',
      questionId: 'q-unconf',
      hostGeneration: 'g1',
      turnId: 't1',
    });
    const unconfMerged = mergeGlobalPendingQuestions(
      { [kUnconf]: qUnconf },
      target,
      [qUnconf],
      new Map(),
      [{
        command: {
          hub_session_id: 'hub-1',
          host_generation: 'g1',
          client_cmd_id: 'cmd-unconf',
          command: { action: 'answer_question', question_id: 'q-unconf', answer: 'Yes' },
        },
        receipt: { status: 'accepted', result: { question_id: 'q-unconf' } },
      }],
      [LIVE_SESSION],
    );
    expect(unconfMerged[0]?.answerState?.status).toBe('pending');
  });
});

describe('question client_cmd_id rotation on edited answer after indeterminate submit', () => {
  it('reuses client_cmd_id for unchanged retries and rotates when answerDigest changes across N=20 trials', () => {
    let seq = 0;
    const makeId = () => `cmd-rot-${++seq}`;

    for (let i = 0; i < 20; i += 1) {
      const attemptKey = questionAttemptKey('r1', makeQuestion({ questionId: `q-rot-${i}` }));
      const initialDraft = { picked: ['Yes'], custom: '', preferCustom: false };
      setQuestionDraft(attemptKey, initialDraft);

      const firstId = getOrCreateQuestionCmdId(attemptKey, 'Yes', makeId);
      const settledIndet = settleQuestionDispatch(attemptKey, { ok: false, errorCode: 'indeterminate' });
      expect(settledIndet.outcome).toBe('pending');
      expect(getQuestionDraft(attemptKey)).toEqual(initialDraft);

      // Unchanged answer after indeterminate reuses the exact same client_cmd_id.
      expect(getOrCreateQuestionCmdId(attemptKey, 'Yes', makeId)).toBe(firstId);

      // Editing the answer after indeterminate rotates to a new client_cmd_id and keeps the edited draft.
      const editedDraft = { picked: ['No'], custom: `revised-${i}`, preferCustom: true };
      setQuestionDraft(attemptKey, editedDraft);
      const rotatedId = getOrCreateQuestionCmdId(attemptKey, `revised-${i}`, makeId);
      expect(rotatedId).not.toBe(firstId);
      expect(getQuestionDraft(attemptKey)).toEqual(editedDraft);

      // Retrying the edited answer with the same digest reuses the rotated ID.
      expect(getOrCreateQuestionCmdId(attemptKey, `revised-${i}`, makeId)).toBe(rotatedId);
    }
  });
});

describe('turn/completed cleanup with optional turnId, hostGeneration, and runnerId fences', () => {
  it('clears turn-less, generation-less, and runner-less approvals/questions while preserving other-turn cards across N=20 trials', () => {
    for (let i = 0; i < 20; i += 1) {
      const appNoTurn = makeApproval({ approvalId: `ap-noturn-${i}`, turnId: undefined, hostGeneration: 'g1' });
      const appNoGen = makeApproval({ approvalId: `ap-nogen-${i}`, turnId: 't1', hostGeneration: undefined });
      const appOtherTurn = makeApproval({ approvalId: `ap-other-${i}`, turnId: 't2', hostGeneration: 'g1' });
      const appOtherGen = makeApproval({ approvalId: `ap-othergen-${i}`, turnId: 't1', hostGeneration: 'g2' });

      const qNoTurn = makeQuestion({ questionId: `q-noturn-${i}`, turnId: undefined, hostGeneration: 'g1' });
      const qNoGen = makeQuestion({ questionId: `q-nogen-${i}`, turnId: 't1', hostGeneration: undefined });
      const qOtherTurn = makeQuestion({ questionId: `q-other-${i}`, turnId: 't2', hostGeneration: 'g1' });
      const qOtherGen = makeQuestion({ questionId: `q-othergen-${i}`, turnId: 't1', hostGeneration: 'g2' });

      let approvals: Record<string, GlobalRemoteApproval> = {
        [interventionKey('r1', 'hub-1', appNoTurn.approvalId)]: appNoTurn,
        [interventionKey('r1', 'hub-1', appNoGen.approvalId)]: appNoGen,
        [interventionKey('r1', 'hub-1', appOtherTurn.approvalId)]: appOtherTurn,
        [interventionKey('r1', 'hub-1', appOtherGen.approvalId)]: appOtherGen,
      };
      let questions: Record<string, GlobalRemoteQuestion> = {
        [questionKey('r1', qNoTurn)]: qNoTurn,
        [questionKey('r1', qNoGen)]: qNoGen,
        [questionKey('r1', qOtherTurn)]: qOtherTurn,
        [questionKey('r1', qOtherGen)]: qOtherGen,
      };

      const apply = (frame: { runner_id: string; payload: Record<string, unknown> }) =>
        applyGlobalStreamFrameToInterventions(
          frame,
          (updater) => { approvals = updater(approvals); },
          (updater) => { questions = updater(questions); },
          () => {},
        );

      // Event with turn=t1 and host_generation=g1 clears turn-less & generation-less cards,
      // while preserving cards explicitly fenced to t2 or g2.
      apply({
        runner_id: 'r1',
        payload: {
          type: 'event',
          event: {
            kind: 'turn/completed',
            binding: { hub_session_id: 'hub-1', runner_id: 'r1', host_generation: 'g1' },
            raw: { params: { turn: { id: 't1' } } },
          },
        },
      });

      expect(Object.keys(approvals).sort()).toEqual([
        interventionKey('r1', 'hub-1', appOtherGen.approvalId),
        interventionKey('r1', 'hub-1', appOtherTurn.approvalId),
      ].sort());
      expect(Object.keys(questions).sort()).toEqual([
        questionKey('r1', qOtherGen),
        questionKey('r1', qOtherTurn),
      ].sort());

      // Event with empty evRunnerId clears matching session cards for t2 + g1,
      // while preserving g2 cards.
      const otherTurnDraftKey = questionAttemptKey('r1', qOtherTurn);
      setQuestionDraft(otherTurnDraftKey, { picked: ['Yes'], custom: '', preferCustom: false });
      apply({
        runner_id: '',
        payload: {
          type: 'event',
          event: {
            kind: 'turn/completed',
            binding: { hub_session_id: 'hub-1', host_generation: 'g1' },
            turn_id: 't2',
          },
        },
      });

      expect(Object.keys(approvals)).toEqual([interventionKey('r1', 'hub-1', appOtherGen.approvalId)]);
      expect(Object.keys(questions)).toEqual([questionKey('r1', qOtherGen)]);
      expect(getQuestionDraft(otherTurnDraftKey)).toBeUndefined();
    }
  });
});
