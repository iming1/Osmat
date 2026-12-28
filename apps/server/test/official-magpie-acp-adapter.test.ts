/**
 * Targeted tests for selectable official P2 Magpie ACP adapter and lifecycle host wiring.
 * - Verifies `MagpiePluginLifecycleHost` selection between `official-acp` and `builtin` fallback
 *   without changing `/v1/plugins/magpie/lifecycle*` contracts or lazy `not_installed` initialization.
 * - Verifies direct ACP JSON-RPC calls (`initialize`, `agenthub/probe`, `agenthub/models`),
 *   `:3430` control-plane blocking, and same-origin credential stripping.
 * Author: Tanner
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createOsmatServer,
  invokeOfficialMagpieAcp,
  resolveOfficialMagpieAdapterEntry,
  type OsmatServerHandle,
} from '../src/index.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const FALLBACK_FIXTURE = resolve(TEST_DIR, 'fixtures', 'official-magpie-acp-adapter.mjs');

function resolveAdapterEntry(): string {
  const discovered = resolveOfficialMagpieAdapterEntry();
  if (discovered && existsSync(discovered)) return discovered;
  return FALLBACK_FIXTURE;
}

describe('@osmat/server official P2 Magpie ACP adapter & lifecycle selection', () => {
  const servers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.shutdown();
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  function makeDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('keeps not_installed lazy and instantiates official-magpie-acp only upon install when adapterMode=official-acp', async () => {
    const dataDir = makeDir('osmat-official-mp-data-');
    const wsDir = makeDir('osmat-official-mp-ws-');
    const seenRequests: Array<{ url: string; auth: string | null }> = [];

    const mockFetch: typeof fetch = (async (input, init) => {
      const u = String(input);
      const hdrs = new Headers(init?.headers);
      seenRequests.push({ url: u, auth: hdrs.get('Authorization') });
      if (u.endsWith('/api/hello')) {
        return new Response(JSON.stringify({ service: 'magpie', version: '0.4.0' }), { status: 200 });
      }
      if (u.endsWith('/v1/models')) {
        return new Response(
          JSON.stringify({ data: [{ id: 'anthropic/claude-opus-4-6', owned_by: 'anthropic' }] }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      magpieAdapterMode: 'official-acp',
      magpieOfficialAdapterPath: resolveAdapterEntry(),
      autoStartRunner: false,
      skipAdbProbe: true,
      fetchImpl: mockFetch,
    });
    servers.push(srv);

    expect(srv.magpieLifecycle.getAdapterMode()).toBe('official-acp');
    expect(srv.magpieLifecycle.getState()).toBe('not_installed');
    expect(srv.magpieLifecycle.isStoreInitialized()).toBe(false);
    expect(srv.magpieLifecycle.getAdapterIfInstalled()).toBeUndefined();

    const { url } = await srv.start(0, '127.0.0.1');

    // Lifecycle route contract stays unchanged
    const statusRes = await fetch(`${url}/v1/plugins/magpie/lifecycle`);
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as {
      ok: boolean;
      lifecycle: { state: string; installed: boolean; storeInitialized: boolean };
    };
    expect(statusJson.ok).toBe(true);
    expect(statusJson.lifecycle).toMatchObject({
      state: 'not_installed',
      installed: false,
      storeInitialized: false,
    });
    expect(seenRequests).toEqual([]);

    // Install lazily constructs official-magpie-acp
    const installRes = await fetch(`${url}/v1/plugins/magpie/lifecycle/install`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: true }),
    });
    expect(installRes.status).toBe(200);
    expect(srv.magpieLifecycle.isStoreInitialized()).toBe(true);
    expect(srv.magpieLifecycle.getAdapterIfInstalled()?.adapterId).toBe('official-magpie-acp');

    // Configure and query /models via ACP JSON-RPC
    const cfgPatch = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        enabled: true,
        reusePrimaryEndpoint: false,
        baseUrl: 'https://official-gw.example.com',
        apiKey: 'sk-official-acp-1234',
      }),
    });
    expect(cfgPatch.status).toBe(200);

    const modelsRes = await fetch(`${url}/v1/plugins/magpie/models`);
    expect(modelsRes.status).toBe(200);
    const modelsJson = (await modelsRes.json()) as {
      ok: boolean;
      adapterId: string;
      count: number;
      models: Array<{ id: string; provider: string }>;
    };
    expect(modelsJson.ok).toBe(true);
    expect(modelsJson.adapterId).toBe('official-magpie-acp');
    expect(modelsJson.count).toBe(1);
    expect(modelsJson.models[0]?.id).toBe('anthropic/claude-opus-4-6');
    expect(seenRequests.at(-1)).toEqual({
      url: 'https://official-gw.example.com/v1/models',
      auth: 'Bearer sk-official-acp-1234',
    });
  });

  it('keeps CF-only credentials on the configured origin and does not forward the relay token', async () => {
    const dataDir = makeDir('osmat-cf-only-');
    expect(resolveOfficialMagpieAdapterEntry(join(dataDir, 'missing.mjs'))).toBeUndefined();
    const requests: Array<{ headers: Headers; redirect?: RequestRedirect }> = [];
    const server = createOsmatServer({
      port: 0, dataDir, workspaceDir: makeDir('osmat-cf-ws-'),
      magpieAdapterMode: 'official-acp',
      magpieOfficialAdapterPath: resolveAdapterEntry(),
      autoStartRunner: false, skipAdbProbe: true,
      fetchImpl: async (_, init) => {
        requests.push({ headers: new Headers(init?.headers), redirect: init?.redirect });
        return Response.json({ data: [{ id: 'test-model' }] });
      },
    });
    servers.push(server);
    const { url } = await server.start(0, '127.0.0.1');
    server.magpieLifecycle.install({ enabled: true });
    const endpoint = `${url}/v1/plugins/magpie`;
    const config = await fetch(`${endpoint}/config`, {
      method: 'PATCH', headers: JSON_HEADERS,
      body: JSON.stringify({
        enabled: true, reusePrimaryEndpoint: false, baseUrl: 'https://gw.example.com',
        cfClientId: 'test-id', cfClientSecret: 'test-secret',
      }),
    });
    expect(config.status).toBe(200);
    expect((await fetch(`${endpoint}/models`)).status).toBe(200);
    const request = requests.at(-1);
    expect(request?.redirect).toBe('error');
    expect(request?.headers.get('CF-Access-Client-Secret')).toBe('test-secret');
    expect(request?.headers.has('Authorization')).toBe(false);
    expect(request?.headers.has('x-api-key')).toBe(false);
  });

  it('defaults MagpiePluginLifecycleHost to builtin-magpie fallback when adapterMode is omitted', () => {
    const dataDir = makeDir('osmat-builtin-mp-data-');
    const wsDir = makeDir('osmat-builtin-mp-ws-');
    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      autoStartRunner: false,
      skipAdbProbe: true,
    });
    servers.push(srv);
    expect(srv.magpieLifecycle.getAdapterMode()).toBe('builtin');
    srv.magpieLifecycle.install({ enabled: false });
    expect(srv.magpieLifecycle.getAdapterIfInstalled()?.adapterId).toBe('builtin-magpie');
  });

  it('enforces :3430 blocking and same-origin credential stripping in direct invokeOfficialMagpieAcp calls', async () => {
    const outbound: Array<{ url: string; auth: string | null }> = [];
    const mockFetch: typeof fetch = (async (input, init) => {
      const hdrs = new Headers(init?.headers);
      outbound.push({ url: String(input), auth: hdrs.get('Authorization') });
      return new Response(JSON.stringify({ service: 'magpie', version: '0.4.1', data: [{ id: 'openai/gpt-5' }] }), {
        status: 200,
      });
    }) as typeof fetch;

    await expect(
      invokeOfficialMagpieAcp({
        adapterEntryPath: resolveAdapterEntry(),
        baseUrl: 'http://127.0.0.1:3430',
        apiKey: 'sk-never-sent',
        methods: ['agenthub/probe'],
        fetchImpl: mockFetch,
      }),
    ).rejects.toThrow();
    expect(outbound).toEqual([]);

    const crossOrigin = await invokeOfficialMagpieAcp({
      adapterEntryPath: resolveAdapterEntry(),
      baseUrl: 'https://target-gw.example.com',
      apiKey: 'sk-secret-for-other-origin',
      credentialOrigin: 'https://other-origin.example.com',
      methods: ['agenthub/probe', 'agenthub/models'],
      fetchImpl: mockFetch,
    });
    expect(crossOrigin.initialize.serverInfo?.name).toBe('agenthub-magpie-acp');
    expect(crossOrigin.probe?.available).toBe(true);
    expect(crossOrigin.models?.models.map((m) => m.id)).toEqual(['openai/gpt-5']);
    expect(outbound.length).toBeGreaterThan(0);
    expect(outbound.every((r) => r.auth === null)).toBe(true);
  });
});
