/**
 * Strict 2xx JSON Proxy Validation & Receiptless Guard Regression Tests.
 * Verifies that non-JSON (e.g. Cloudflare Access / captive portal HTML) and empty HTTP 2xx
 * upstream responses fail closed with HTTP 502 instead of wrapping into `{ ok: true, raw }`,
 * while preserving HTTP 204, valid 2xx JSON/receipts, and non-2xx diagnostic `raw` snippets.
 * Author: Tanner
 */
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildProxyJsonResponse } from '../src/agenthub-client-helpers.js';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { normalizeCommandReceiptResponse } from '../src/local-runner-protocol.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const HTML_INTERSTITIAL = '<!DOCTYPE html><html><head><title>Cloudflare Access</title></head><body>Sign in</body></html>';

type RawUpstreamOutcome = {
  status: number;
  headers?: Record<string, string>;
  body: string;
};

async function startRawMockGateway(
  handler: (method: string, pathname: string, body: string) => RawUpstreamOutcome,
): Promise<{ server: Server; port: number; getWriteCount: () => number; resetCounts: () => void }> {
  let writeCount = 0;
  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      if (req.method === 'POST' && /^\/v3\/remote\/runners\/[^/]+\/commands$/.test(reqUrl.pathname)) {
        writeCount += 1;
      }
      const outcome = handler(req.method ?? 'GET', reqUrl.pathname, rawBody);
      res.writeHead(outcome.status, outcome.headers ?? {});
      res.end(outcome.body);
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
  const port = (server.address() as { port: number }).port;
  return {
    server,
    port,
    getWriteCount: () => writeCount,
    resetCounts: () => { writeCount = 0; },
  };
}

describe('buildProxyJsonResponse strict 2xx JSON validation', () => {
  it('fails closed with HTTP 502 command_outcome_unknown for non-GET 2xx HTML or empty bodies', () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const htmlRes = buildProxyJsonResponse(method, {
        ok: true,
        contentType: 'text/html',
        status: 200,
        retryAfter: null,
        text: HTML_INTERSTITIAL,
      });
      expect(htmlRes).toMatchObject({
        ok: false,
        status: 502,
        code: 'command_outcome_unknown',
        body: {
          ok: false,
          error: 'command_outcome_unknown',
          indeterminate: true,
        },
      });

      const emptyRes = buildProxyJsonResponse(method, {
        ok: true,
        contentType: null,
        status: 200,
        retryAfter: null,
        text: '   ',
      });
      expect(emptyRes).toMatchObject({
        ok: false,
        status: 502,
        code: 'command_outcome_unknown',
        body: {
          ok: false,
          error: 'command_outcome_unknown',
          indeterminate: true,
        },
      });
    }
  });

  it('fails closed with HTTP 502 AGENTHUB_INVALID_RESPONSE for GET 2xx HTML or empty bodies', () => {
    const htmlGet = buildProxyJsonResponse('GET', {
      ok: true,
      contentType: 'text/html',
      status: 200,
      retryAfter: null,
      text: HTML_INTERSTITIAL,
    });
    expect(htmlGet).toMatchObject({
      ok: false,
      status: 502,
      code: 'AGENTHUB_INVALID_RESPONSE',
      body: {
        ok: false,
        error: 'AGENTHUB_INVALID_RESPONSE',
      },
    });
    expect(htmlGet.body.indeterminate).toBeUndefined();

    const emptyGet = buildProxyJsonResponse('GET', {
      ok: true,
      contentType: null,
      status: 200,
      retryAfter: null,
      text: '',
    });
    expect(emptyGet).toMatchObject({
      ok: false,
      status: 502,
      code: 'AGENTHUB_INVALID_RESPONSE',
      body: {
        ok: false,
        error: 'AGENTHUB_INVALID_RESPONSE',
      },
    });
  });

  it('allows empty HTTP 204 responses and preserves valid 2xx JSON and non-2xx raw diagnostics', () => {
    const noContent = buildProxyJsonResponse('POST', {
      ok: true,
      contentType: null,
      status: 204,
      retryAfter: null,
      text: '',
    });
    expect(noContent).toEqual({ ok: true, status: 204, body: { ok: true } });

    const validQueued = buildProxyJsonResponse('POST', {
      ok: true,
      contentType: 'application/json',
      status: 202,
      retryAfter: null,
      text: JSON.stringify({ status: 'queued', hub_session_id: 'hub-1' }),
    });
    expect(validQueued).toEqual({
      ok: true,
      status: 202,
      body: { ok: true, status: 'queued', hub_session_id: 'hub-1' },
    });

    const errHtml = buildProxyJsonResponse('POST', {
      ok: false,
      contentType: 'text/html',
      status: 502,
      retryAfter: '5',
      text: HTML_INTERSTITIAL,
    });
    expect(errHtml).toMatchObject({
      ok: false,
      status: 502,
      code: 'HTTP_502',
      retryAfter: '5',
      retryAfterMs: 5000,
      body: {
        ok: false,
        raw: HTML_INTERSTITIAL,
      },
    });
  });
});

describe('normalizeCommandReceiptResponse receiptless 2xx guards', () => {
  it('converts receiptless 2xx raw fallback and empty { ok: true } shells to HTTP 502 indeterminate', () => {
    const rawRes = normalizeCommandReceiptResponse(
      200,
      { ok: true, raw: HTML_INTERSTITIAL },
      { runnerId: 'runner-1', fallbackHubSessionId: 'hub-1', fallbackCommandId: 'cmd-raw-1' },
    );
    expect(rawRes).toEqual({
      status: 502,
      body: {
        ok: false,
        indeterminate: true,
        error: 'command_outcome_unknown',
        message: '工作站回执未收到，正在核对会话',
        runner_id: 'runner-1',
        hub_session_id: 'hub-1',
        commandId: 'cmd-raw-1',
      },
      invalidateRunnerStatus: false,
      invalidateSnapshots: true,
    });

    const emptyShell = normalizeCommandReceiptResponse(
      200,
      { ok: true },
      { runnerId: 'runner-1', fallbackCommandId: 'cmd-empty-1' },
    );
    expect(emptyShell).toMatchObject({
      status: 502,
      invalidateRunnerStatus: false,
      invalidateSnapshots: true,
      body: {
        ok: false,
        indeterminate: true,
        error: 'command_outcome_unknown',
        runner_id: 'runner-1',
        commandId: 'cmd-empty-1',
      },
    });
  });

  it('preserves valid HTTP 202 queued, HTTP 200 receipts, and legacy structured JSON payloads', () => {
    const queued202 = normalizeCommandReceiptResponse(
      202,
      { ok: true, status: 'queued', hub_session_id: 'hub-1' },
      { runnerId: 'runner-1', fallbackCommandId: 'cmd-202' },
    );
    expect(queued202.status).toBe(202);
    expect(queued202.body).toEqual({ ok: true, status: 'queued', hub_session_id: 'hub-1' });

    const legacyQueued = normalizeCommandReceiptResponse(
      200,
      { ok: true, queued: true },
      { runnerId: 'runner-1', fallbackCommandId: 'cmd-legacy' },
    );
    expect(legacyQueued.status).toBe(200);
    expect(legacyQueued.body).toEqual({ ok: true, queued: true });

    const validReceipt = normalizeCommandReceiptResponse(
      200,
      { ok: true, receipt: { status: 'accepted', client_cmd_id: 'cmd-ok' } },
      { runnerId: 'runner-1', fallbackCommandId: 'cmd-ok' },
    );
    expect(validReceipt.status).toBe(200);
    expect(validReceipt.invalidateSnapshots).toBe(true);
  });
});

describe('HTTP proxy integration for non-JSON and empty HTTP 200 upstream responses', () => {
  const activeServers: OsmatServerHandle[] = [];
  const mockServers: Server[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (activeServers.length > 0) await activeServers.pop()!.shutdown();
    while (mockServers.length > 0) {
      const s = mockServers.pop()!;
      await new Promise<void>((done) => s.close(() => done()));
    }
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  async function createHarness(handler: (method: string, pathname: string, body: string) => RawUpstreamOutcome) {
    const mock = await startRawMockGateway(handler);
    mockServers.push(mock.server);
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-nonjson-data-'));
    const wsDir = await mkdtemp(join(tmpdir(), 'osmat-nonjson-ws-'));
    const runnerDir = await mkdtemp(join(tmpdir(), 'osmat-nonjson-runner-'));
    tempDirs.push(dataDir, wsDir, runnerDir);

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      autoStartRunner: false,
      skipAdbProbe: true,
      agentHubHomeDir: runnerDir,
    });
    activeServers.push(srv);
    srv.productStore.updateSettings({ agentHubBaseUrl: `http://127.0.0.1:${mock.port}` });
    const { url } = await srv.start(0, '127.0.0.1');
    return { url, mock };
  }

  it('rejects HTTP 200 HTML and empty bodies on POST commands and GET reads while keeping non-2xx raw diagnostics', async () => {
    let nextOutcome: RawUpstreamOutcome = {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
      body: HTML_INTERSTITIAL,
    };
    const { url, mock } = await createHarness(() => nextOutcome);

    // 1. N=20 HTTP 200 HTML interstitials on POST commands -> 0 false ok:true, 20/20 HTTP 502 indeterminate, 1 write/cmd
    mock.resetCounts();
    for (let i = 0; i < 20; i += 1) {
      const res = await fetch(`${url}/v3/remote/runners/runner-cloud-1/commands`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          client_cmd_id: `cmd-html-${i}`,
          hub_session_id: 'hub-1',
          command: { action: 'send_message', text: `prompt-${i}` },
        }),
      });
      const body = (await res.json()) as Record<string, unknown>;
      expect(res.status).toBe(502);
      expect(body).toMatchObject({
        ok: false,
        error: 'command_outcome_unknown',
        indeterminate: true,
      });
    }
    expect(mock.getWriteCount()).toBe(20);

    // 2. N=20 empty HTTP 200 bodies on POST commands -> 0 false ok:true, 20/20 HTTP 502 indeterminate, 1 write/cmd
    nextOutcome = { status: 200, headers: JSON_HEADERS, body: '' };
    mock.resetCounts();
    for (let i = 0; i < 20; i += 1) {
      const res = await fetch(`${url}/v3/remote/runners/runner-cloud-1/commands`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          client_cmd_id: `cmd-empty-${i}`,
          hub_session_id: 'hub-1',
          command: { action: 'resolve_approval', approval_id: 'ap-1', approved: true },
        }),
      });
      const body = (await res.json()) as Record<string, unknown>;
      expect(res.status).toBe(502);
      expect(body).toMatchObject({
        ok: false,
        error: 'command_outcome_unknown',
        indeterminate: true,
      });
    }
    expect(mock.getWriteCount()).toBe(20);

    nextOutcome = { status: 200, headers: { 'Content-Type': 'text/html' }, body: HTML_INTERSTITIAL };
    const getRes = await fetch(`${url}/v3/remote/sessions`);
    const getBody = (await getRes.json()) as Record<string, unknown>;
    expect(getRes.status).toBe(502);
    expect(getBody).toMatchObject({ ok: false, error: 'AGENTHUB_INVALID_RESPONSE' });

    // 4. Non-2xx upstream HTML error preserves diagnostic raw snippet
    nextOutcome = { status: 403, headers: { 'Content-Type': 'text/html' }, body: '<html>Forbidden</html>' };
    const errRes = await fetch(`${url}/v3/remote/runners/runner-cloud-1/commands`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ client_cmd_id: 'cmd-403', command: { action: 'send_message', text: 'hi' } }),
    });
    const errBody = (await errRes.json()) as Record<string, unknown>;
    expect(errRes.status).toBe(403);
    expect(errBody).toMatchObject({ ok: false, raw: '<html>Forbidden</html>' });
  });
});
