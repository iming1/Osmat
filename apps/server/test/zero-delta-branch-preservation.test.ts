/**
 * Osmat — Zero-Delta Run Branch Preservation, Storage & FCM Regression Suite.
 * Author: Tanner
 */
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LiveAgentLoopOptions, LiveAgentLoopResult, WireTurnRequest, WireTurnResult } from '@osmat/protocol';

const harnessMock = vi.hoisted(() => ({
  overrideLoop: null as ((
    opts: LiveAgentLoopOptions,
    actualRun: (opts: LiveAgentLoopOptions) => Promise<LiveAgentLoopResult>,
  ) => Promise<LiveAgentLoopResult>) | null,
}));

vi.mock('@osmat/harness', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@osmat/harness')>();
  return {
    ...actual,
    runAdaptiveAgentLoop: async (opts: LiveAgentLoopOptions): Promise<LiveAgentLoopResult> => {
      if (harnessMock.overrideLoop) return harnessMock.overrideLoop(opts, actual.runAdaptiveAgentLoop);
      return actual.runAdaptiveAgentLoop(opts);
    },
  };
});

import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

function okTurn(req: WireTurnRequest, text: string): WireTurnResult {
  return {
    ok: true,
    protocolUsed: 'anthropic-messages',
    resolvedModel: req.model.id,
    resolvedProvider: req.model.provider,
    ttftMs: 1,
    thinking: '',
    text,
    toolCalls: [],
    usage: { inputTokens: 20, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
  };
}

function writeMockServiceAccount(secDir: string, projectId: string): string {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const saPath = join(secDir, 'fcm-service-account.json');
  writeFileSync(
    saPath,
    JSON.stringify({
      type: 'service_account',
      project_id: projectId,
      private_key_id: 'zd-key-1',
      private_key: privateKey,
      client_email: `firebase-adminsdk@${projectId}.iam.gserviceaccount.com`,
      token_uri: 'https://oauth2.googleapis.com/token',
    }),
    'utf8',
  );
  return saPath;
}

describe('Zero-delta runs preserve active branch leaf, skip redundant SQLite writes, and suppress stale FCM pushes', () => {
  const servers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    harnessMock.overrideLoop = null;
    vi.restoreAllMocks();
    while (servers.length > 0) await servers.pop()!.shutdown();
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  function makeTemp(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  async function setupBranchedSessionWithFcm() {
    const dataDir = makeTemp('osmat-zd-data-');
    const wsDir = makeTemp('osmat-zd-ws-');
    const secDir = makeTemp('osmat-zd-sec-');
    const saPath = writeMockServiceAccount(secDir, 'osmat-zd-proj');
    const sentFcmPayloads: Array<{ message: { data: Record<string, string> } }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (u === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({ access_token: 'ya29.zd-tok', expires_in: 3600 }), { status: 200 });
      }
      if (u === 'https://fcm.googleapis.com/v1/projects/osmat-zd-proj/messages:send') {
        sentFcmPayloads.push(JSON.parse(String(init?.body ?? '{}')));
        return new Response(JSON.stringify({ name: `projects/osmat-zd-proj/messages/zd-${sentFcmPayloads.length}` }), { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    };

    let turnSeq = 0;
    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      fcmServiceAccountPath: saPath,
      winDriverBin: join(secDir, 'no-win-driver-for-test.exe'),
      fetchImpl: mockFetch,
      skipAdbProbe: true,
      autoStartRunner: false,
      streamTurnOverride: async (req) => {
        turnSeq += 1;
        if (turnSeq === 1) return okTurn(req, 'Root reply');
        if (turnSeq === 2) return okTurn(req, 'Branch A reply');
        if (turnSeq === 3) return okTurn(req, 'Branch B stale reply');
        return okTurn(req, `Fresh reply ${turnSeq}`);
      },
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const sessionId = 'sess_zero_delta_branch';
    const runTurn = async (prompt: string, activeLeafId?: string) => {
      const res = await fetch(`${url}/v1/runs/stream`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          sessionId,
          ...(activeLeafId ? { activeLeafId } : {}),
          modelId: 'anthropic/claude-opus-4-6',
          strengthProfile: 'strong-pi',
          harnessMode: 'pi-sovereign',
          disableApprovals: true,
          prompt,
        }),
      });
      expect(res.status).toBe(200);
      await res.text();
    };

    // Register FCM token up front so seeding pushes flush deterministically before the test run.
    const regRes = await fetch(`${url}/v1/notifications/fcm/register`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ token: 'valid-android-fcm-device-token-zerodelta-1234567890' }),
    });
    expect(regRes.status).toBe(200);

    // Build tree: Root -> Branch A, and Root -> Branch B (Branch B is last in session.entries).
    await runTurn('Root prompt');
    const rootLeafId = srv.productStore.getSession(sessionId)!.activeLeafId!;
    await runTurn('Branch A prompt', rootLeafId);
    const branchALeafId = srv.productStore.getSession(sessionId)!.activeLeafId!;
    await runTurn('Branch B prompt', rootLeafId);
    const branchBLeafId = srv.productStore.getSession(sessionId)!.activeLeafId!;
    expect(branchBLeafId).not.toBe(branchALeafId);
    expect(srv.productStore.getSession(sessionId)!.entries.at(-1)?.id).toBe(branchBLeafId);

    // Switch active leaf back to non-latest Branch A.
    const patchRes = await fetch(`${url}/v1/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ activeLeafId: branchALeafId }),
    });
    expect(patchRes.status).toBe(200);
    expect(srv.productStore.getSession(sessionId)!.activeLeafId).toBe(branchALeafId);

    // Wait for the 3 seeding FCM reply notifications to finish before resetting the recorder.
    const seedDeadline = Date.now() + 2_000;
    while (sentFcmPayloads.length < 3 && Date.now() < seedDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(sentFcmPayloads).toHaveLength(3);
    await srv.productStore.flush();
    sentFcmPayloads.length = 0;

    return { srv, url, sessionId, branchALeafId, branchBLeafId, sentFcmPayloads, runTurn };
  }

  it('preserves non-latest activeLeafId and skips SQLite writes and FCM pushes on early-aborted zero-delta runs', async () => {
    const { srv, sessionId, branchALeafId, sentFcmPayloads, runTurn } = await setupBranchedSessionWithFcm();
    const sessionBefore = srv.productStore.getSession(sessionId)!;
    const revBefore = srv.productStore.getSessionRevision(sessionId);

    const appendSpy = vi.spyOn(srv.productStore, 'appendSessionEntriesFast');
    const fcmSpy = vi.spyOn(srv.fcmPush!, 'sendNotification');

    harnessMock.overrideLoop = async (opts, actualRun) => {
      const ac = new AbortController();
      ac.abort();
      return actualRun({ ...opts, signal: ac.signal });
    };

    await runTurn('Early aborted prompt on Branch A', branchALeafId);
    await srv.productStore.flush();
    await new Promise((r) => setTimeout(r, 40));

    const sessionAfter = srv.productStore.getSession(sessionId)!;
    expect(sessionAfter.activeLeafId).toBe(branchALeafId);
    expect(sessionAfter.entries).toHaveLength(sessionBefore.entries.length);
    expect(sessionAfter.updatedAt).toBe(sessionBefore.updatedAt);
    expect(srv.productStore.getSessionRevision(sessionId)).toBe(revBefore);
    expect(appendSpy).not.toHaveBeenCalled();
    expect(fcmSpy).not.toHaveBeenCalled();
    expect(sentFcmPayloads).toHaveLength(0);
  });

  it('preserves non-latest activeLeafId and suppresses stale FCM reply push on non-aborted zero-delta runs', async () => {
    const { srv, sessionId, branchALeafId, sentFcmPayloads, runTurn } = await setupBranchedSessionWithFcm();
    const sessionBefore = srv.productStore.getSession(sessionId)!;
    const revBefore = srv.productStore.getSessionRevision(sessionId);

    const appendSpy = vi.spyOn(srv.productStore, 'appendSessionEntriesFast');
    const fcmSpy = vi.spyOn(srv.fcmPush!, 'sendNotification');

    harnessMock.overrideLoop = async (opts) => ({
      ok: true,
      usedLiveWire: false,
      protocolUsed: opts.model.preferredWireApi,
      turnsExecuted: 0,
      resolvedModel: opts.model.id,
      resolvedProvider: opts.model.provider,
      ttftMs: 0,
      totalUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      entries: [...(opts.priorEntries ?? [])],
      compactionsTriggered: 0,
      guardsTriggered: [],
      workspaceFilesModified: [],
      todos: [...(opts.initialTodos ?? [])],
      checkpoints: [],
    });

    await runTurn('No-op zero-delta prompt on Branch A', branchALeafId);
    await srv.productStore.flush();
    await new Promise((r) => setTimeout(r, 40));

    const sessionAfter = srv.productStore.getSession(sessionId)!;
    expect(sessionAfter.activeLeafId).toBe(branchALeafId);
    expect(sessionAfter.entries).toHaveLength(sessionBefore.entries.length);
    expect(sessionAfter.updatedAt).toBe(sessionBefore.updatedAt);
    expect(srv.productStore.getSessionRevision(sessionId)).toBe(revBefore);
    expect(appendSpy).not.toHaveBeenCalled();
    expect(fcmSpy).not.toHaveBeenCalled();
    expect(sentFcmPayloads).toHaveLength(0);
  });

  it('still persists entries, advances activeLeafId, and dispatches reply FCM push when deltaEntries is non-empty', async () => {
    const { srv, sessionId, branchALeafId, sentFcmPayloads, runTurn } = await setupBranchedSessionWithFcm();
    const countBefore = srv.productStore.getSession(sessionId)!.entries.length;

    await runTurn('Normal follow-up on Branch A', branchALeafId);
    await srv.productStore.flush();

    const deadline = Date.now() + 2_000;
    while (sentFcmPayloads.length < 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }

    const sessionAfter = srv.productStore.getSession(sessionId)!;
    expect(sessionAfter.entries.length).toBeGreaterThan(countBefore);
    expect(sessionAfter.activeLeafId).toBe(sessionAfter.entries.at(-1)?.id);
    expect(sessionAfter.activeLeafId).not.toBe(branchALeafId);
    expect(sentFcmPayloads).toHaveLength(1);
    expect(sentFcmPayloads[0]!.message.data.body).toContain('Fresh reply 4');
  });
});
