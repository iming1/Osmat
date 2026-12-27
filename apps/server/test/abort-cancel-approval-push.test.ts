import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OsmatHubStore } from '../src/store.js';
import { ProductStore } from '../src/product-store.js';
import { createDetachedRunEventSink } from '../src/product-run-stream.js';
import type { FcmPushManager, FcmPushPayload } from '../src/fcm-push.js';

const stores = new Map<string, ProductStore>();

afterEach(() => {
  for (const [dir, store] of stores) {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
  stores.clear();
});

function createTestHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'osmat-abort-push-'));
  const store = new OsmatHubStore();
  const productStore = new ProductStore({ dataDir: dir, workspaceRoot: dir });
  stores.set(dir, productStore);
  productStore.updateSettings({ fcmEnabled: true, notificationsEnabled: true });

  const sentNotifications: FcmPushPayload[] = [];
  const fcmPush = {
    sendNotification: vi.fn(async (payload: FcmPushPayload) => {
      sentNotifications.push(payload);
      return { sent: 1, failed: 0, pruned: 0 };
    }),
  } as unknown as FcmPushManager;

  const fakeRes = {
    writableEnded: false,
    write: () => true,
    end: () => {},
    on: () => {},
    off: () => {},
  } as unknown as ServerResponse;

  const startWaitingApproval = async (runId: string, sessionId: string, toolCallId: string) => {
    const ctrl = productStore.registerRun(runId, sessionId);
    const sink = createDetachedRunEventSink({
      runId,
      runCtrl: ctrl,
      sessionId,
      res: fakeRes,
      store,
      options: { productStore, workspaceDir: dir, fcmPush },
    });
    const waiter = sink.createApprovalWaiter(() => 1, ctrl.abortController.signal);
    const decisionPromise = waiter({
      toolCallId,
      toolName: 'exec_shell',
      input: { command: 'echo test' },
      code: 'APPROVAL_REQUIRED',
      reason: 'Confirm command',
      risk: 'high',
    });
    await Promise.resolve();
    const approvalId = productStore.getActiveRun(runId)!.pendingApproval!.approvalId;
    return { ctrl, sink, decisionPromise, approvalId };
  };

  return { store, productStore, sentNotifications, startWaitingApproval };
}

describe('ProductRunRegistry abort ordering dispatches cancel_approval push exactly once', () => {
  it('dispatches cancel_approval once and resolves approved=false on abortRun', async () => {
    const { productStore, sentNotifications, startWaitingApproval } = createTestHarness();
    const { ctrl, sink, decisionPromise, approvalId } = await startWaitingApproval('run_abort_1', 'sess_1', 'tc_1');

    const res = productStore.abortRun('run_abort_1');
    expect(res).toEqual({ ok: true, sessionId: 'sess_1' });
    expect(ctrl.pendingApproval).toBeUndefined();

    const decision = await decisionPromise;
    expect(decision.approved).toBe(false);
    sink.cleanup();
    productStore.finishRun('run_abort_1', ctrl);

    const cancels = sentNotifications.filter((n) => n.type === 'cancel_approval' && n.approvalId === approvalId);
    expect(cancels).toHaveLength(1);
    expect(cancels[0]).toMatchObject({ sessionId: 'sess_1', runId: 'run_abort_1', approvalId });
  });

  it('dispatches cancel_approval once and resolves approved=false on abortSessionRun via deleteSession', async () => {
    const { productStore, sentNotifications, startWaitingApproval } = createTestHarness();
    const session = productStore.createSession({ title: 'Delete While Pending' });
    const { sink, decisionPromise, approvalId } = await startWaitingApproval('run_sess_1', session.sessionId, 'tc_2');

    expect(productStore.deleteSession(session.sessionId)).toBe(true);
    const decision = await decisionPromise;
    expect(decision.approved).toBe(false);
    sink.cleanup();

    const cancels = sentNotifications.filter((n) => n.type === 'cancel_approval' && n.approvalId === approvalId);
    expect(cancels).toHaveLength(1);
  });

  it('dispatches cancel_approval once per pending approval on abortAllActiveRuns', async () => {
    const { productStore, sentNotifications, startWaitingApproval } = createTestHarness();
    const first = await startWaitingApproval('run_all_1', 'sess_a', 'tc_a');
    const second = await startWaitingApproval('run_all_2', 'sess_b', 'tc_b');

    productStore.abortAllActiveRuns();
    expect((await first.decisionPromise).approved).toBe(false);
    expect((await second.decisionPromise).approved).toBe(false);
    first.sink.cleanup();
    second.sink.cleanup();

    expect(sentNotifications.filter((n) => n.type === 'cancel_approval' && n.approvalId === first.approvalId)).toHaveLength(1);
    expect(sentNotifications.filter((n) => n.type === 'cancel_approval' && n.approvalId === second.approvalId)).toHaveLength(1);
  });

  it('dispatches cancel_approval once and resolves approved=false when superseding an active run in the same session', async () => {
    const { productStore, sentNotifications, startWaitingApproval } = createTestHarness();
    const prior = await startWaitingApproval('run_old', 'sess_sup', 'tc_old');

    const replacement = productStore.registerRun('run_new', 'sess_sup');
    expect(replacement.runId).toBe('run_new');
    expect(prior.ctrl.pendingApproval).toBeUndefined();

    const decision = await prior.decisionPromise;
    expect(decision.approved).toBe(false);
    prior.sink.cleanup();
    productStore.finishRun('run_new', replacement);

    const cancels = sentNotifications.filter((n) => n.type === 'cancel_approval' && n.approvalId === prior.approvalId);
    expect(cancels).toHaveLength(1);
  });

  it('emits approval_resolved SSE, declines store approval, and dispatches cancel_approval once on finishRun', async () => {
    const { store, productStore, sentNotifications, startWaitingApproval } = createTestHarness();
    const { ctrl, sink, decisionPromise, approvalId } = await startWaitingApproval('run_finish_1', 'sess_fin', 'tc_fin');

    const liveEvents: Array<{ seq: number; event: { type: string; approvalId?: string; approved?: boolean } }> = [];
    const sub = productStore.subscribeRunEvents('run_finish_1', 0, (seq, event) => {
      liveEvents.push({ seq, event: event as { type: string; approvalId?: string; approved?: boolean } });
    });

    productStore.finishRun('run_finish_1', ctrl);
    sub.unsubscribe();

    const decision = await decisionPromise;
    expect(decision.approved).toBe(false);
    expect(ctrl.pendingApproval).toBeUndefined();
    expect(store.getApproval(approvalId)?.status).toBe('declined');
    sink.cleanup();

    const liveResolved = liveEvents.filter((e) => e.event.type === 'approval_resolved');
    expect(liveResolved).toHaveLength(1);
    expect(liveResolved[0]?.event).toMatchObject({ type: 'approval_resolved', approvalId, approved: false });

    const replaySub = productStore.subscribeRunEvents('run_finish_1', 0, () => {});
    replaySub.unsubscribe();
    expect(replaySub.found).toBe(true);
    expect(replaySub.replay.some((e) => e.event.type === 'approval_resolved' && e.event.approvalId === approvalId && e.event.approved === false)).toBe(true);

    const cancels = sentNotifications.filter((n) => n.type === 'cancel_approval' && n.approvalId === approvalId);
    expect(cancels).toHaveLength(1);
    expect(cancels[0]).toMatchObject({ sessionId: 'sess_fin', runId: 'run_finish_1', approvalId });
  });

  it('dispatches cancel_approval exactly once when a live waiter is denied via POST /v1/approvals/:id', async () => {
    const { store, productStore, sentNotifications, startWaitingApproval } = createTestHarness();
    const { handleDetachedRunControlRoute } = await import('../src/product-run-stream.js');
    const { ctrl, sink, decisionPromise, approvalId } = await startWaitingApproval('run_http_deny', 'sess_deny', 'tc_deny');

    const bodyStr = JSON.stringify({ approved: false, sessionId: 'sess_deny', runId: 'run_http_deny' });
    const fakeReq = Object.assign(Readable.from([Buffer.from(bodyStr, 'utf8')]), {
      url: `/v1/approvals/${approvalId}`,
      headers: { 'content-type': 'application/json' },
    }) as unknown as IncomingMessage;
    let statusCode = 0;
    const fakeHttpRes = {
      writableEnded: false,
      writeHead: (code: number) => { statusCode = code; },
      end: () => {},
    } as unknown as ServerResponse;

    const handled = await handleDetachedRunControlRoute(
      fakeReq,
      fakeHttpRes,
      `/v1/approvals/${approvalId}`,
      'POST',
      store,
      { productStore, workspaceDir: tmpdir(), fcmPush: { sendNotification: async (p) => { sentNotifications.push(p); return { sent: 1, failed: 0, pruned: 0 }; } } as unknown as FcmPushManager },
    );
    expect(handled).toBe(true);
    expect(statusCode).toBe(200);
    expect((await decisionPromise).approved).toBe(false);
    expect(store.getApproval(approvalId)?.status).toBe('declined');
    sink.cleanup();
    productStore.finishRun('run_http_deny', ctrl);

    const cancels = sentNotifications.filter((n) => n.type === 'cancel_approval' && n.approvalId === approvalId);
    expect(cancels).toHaveLength(1);
  });
});
