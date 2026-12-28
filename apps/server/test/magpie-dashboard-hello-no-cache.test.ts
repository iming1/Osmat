/**
 * Integration test verifying `/v1/plugins/magpie/dashboard` does not cache hello-only 9x401 failures.
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

describe('@osmat/server Magpie dashboard hello-only failure non-caching', () => {
  const servers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.shutdown();
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  it('returns ok: false with error on hello-only 9x401 and does not cache the failed snapshot', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'osmat-mp-nocache-data-'));
    const wsDir = mkdtempSync(join(tmpdir(), 'osmat-mp-nocache-ws-'));
    tempDirs.push(dataDir, wsDir);

    let authRecovered = false;
    let helloCalls = 0;
    const mockFetch: typeof fetch = (async (input) => {
      const u = String(input);
      if (u.endsWith('/api/hello')) {
        helloCalls += 1;
        return new Response(JSON.stringify({ service: 'magpie', version: '2.10.9' }), {
          status: 200,
          headers: JSON_HEADERS,
        });
      }
      if (!authRecovered) {
        return new Response(JSON.stringify({ error: { code: 'unauthorized', message: 'invalid api key' } }), {
          status: 401,
          headers: JSON_HEADERS,
        });
      }
      if (u.includes('/v1/magpie/statusline')) {
        return new Response(JSON.stringify({ text: 'Codex 90%', compact: '90%', active_requests: 0 }), {
          status: 200,
          headers: JSON_HEADERS,
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: JSON_HEADERS });
    }) as typeof fetch;

    const srv = createOsmatServer({ port: 0, dataDir, workspaceDir: wsDir, skipAdbProbe: true, fetchImpl: mockFetch });
    srv.magpieLifecycle.install();
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const patchRes = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        enabled: true,
        reusePrimaryEndpoint: false,
        baseUrl: 'https://magpie.example.com',
        apiKey: 'mp-bad-key-1234',
      }),
    });
    expect(patchRes.status).toBe(200);

    const firstRes = await fetch(`${url}/v1/plugins/magpie/dashboard?window=24h`);
    expect(firstRes.status).toBe(200);
    const firstJson = (await firstRes.json()) as {
      ok: boolean;
      error?: string;
      degradedEndpoints: string[];
      hello?: { version?: string } | null;
    };
    expect(firstJson.ok).toBe(false);
    expect(firstJson.error).toBeTruthy();
    expect(firstJson.degradedEndpoints).toHaveLength(9);
    expect(firstJson.hello?.version).toBe('2.10.9');
    expect(helloCalls).toBe(1);

    // Recover upstream auth and poll again without refresh=1; must not serve cached failure.
    authRecovered = true;
    const secondRes = await fetch(`${url}/v1/plugins/magpie/dashboard?window=24h`);
    expect(secondRes.status).toBe(200);
    const secondJson = (await secondRes.json()) as { ok: boolean; error?: string };
    expect(secondJson.ok).toBe(true);
    expect(secondJson.error).toBeUndefined();
    expect(helloCalls).toBe(2);
  });
});
