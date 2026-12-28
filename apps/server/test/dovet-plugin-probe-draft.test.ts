/**
 * Integration tests for Dovet Relay `/v1/plugins/dovet/probe` draft overrides (`serverUrl: ""` and
 * `autoDiscoverLocalConfig`) without mutating persisted plugin config.
 * Split from `dovet-plugin-routes.test.ts` to keep every test file well below 800 lines.
 * Author: Tanner
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

describe('@osmat/server /v1/plugins/dovet/probe draft overrides', () => {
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

  it('probes cleared serverUrl and autoDiscoverLocalConfig draft overrides without mutating stored config', async () => {
    const dataDir = makeDir('osmat-dovet-probe-data-');
    const wsDir = makeDir('osmat-dovet-probe-ws-');
    const localCfgDir = makeDir('osmat-dovet-probe-local-');
    const localCfgPath = join(localCfgDir, 'config.json');
    writeFileSync(
      localCfgPath,
      JSON.stringify({ server_url: 'https://clip-local.example.com', auth_code: 'local-secret-111' }),
      'utf8',
    );

    const seenCalls: Array<{ url: string; auth: string | null }> = [];
    const fetchImpl = (async (input, init) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenCalls.push({ url, auth: headers.Authorization ?? null });
      if (url.endsWith('/server')) {
        return new Response(JSON.stringify({ auth: true, protocolVersion: 2, capabilities: ['rooms'] }), { status: 200 });
      }
      if (url.endsWith('/rooms')) {
        return new Response(JSON.stringify({ code: 200, result: { rooms: [{ room: 'osmat', count: 1 }] } }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 200, result: {} }), { status: 200 });
    }) as typeof fetch;

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      skipAdbProbe: true,
      dovetLocalConfigPaths: [localCfgPath],
      fetchImpl,
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // Save custom serverUrl + authCode while keeping autoDiscoverLocalConfig=true
    const saveRes = await fetch(`${url}/v1/plugins/dovet/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        enabled: true,
        serverUrl: 'https://clip-saved.example.com',
        authCode: 'saved-secret-222',
        autoDiscoverLocalConfig: true,
      }),
    });
    expect(saveRes.status).toBe(200);

    // 1. Omitting optional fields stays backward-compatible and probes saved config
    seenCalls.length = 0;
    const compatRes = await fetch(`${url}/v1/plugins/dovet/probe`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({}),
    });
    expect(compatRes.status).toBe(200);
    const compatJson = (await compatRes.json()) as { ok: boolean; serverUrl: string; configSource: string };
    expect(compatJson.ok).toBe(true);
    expect(compatJson.serverUrl).toBe('https://clip-saved.example.com');
    expect(compatJson.configSource).toBe('saved');
    expect(seenCalls.some((c) => c.url.startsWith('https://clip-saved.example.com') && c.auth === 'Bearer saved-secret-222')).toBe(true);

    // 2. Explicit empty serverUrl with autoDiscoverLocalConfig=true probes discovered local config
    seenCalls.length = 0;
    const localDraftRes = await fetch(`${url}/v1/plugins/dovet/probe`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ serverUrl: '', autoDiscoverLocalConfig: true }),
    });
    expect(localDraftRes.status).toBe(200);
    const localDraftJson = (await localDraftRes.json()) as { ok: boolean; serverUrl: string; configSource: string };
    expect(localDraftJson.ok).toBe(true);
    expect(localDraftJson.serverUrl).toBe('https://clip-local.example.com');
    expect(localDraftJson.configSource).toBe('local-file');
    expect(seenCalls.some((c) => c.url.startsWith('https://clip-local.example.com') && c.auth === 'Bearer local-secret-111')).toBe(true);
    expect(seenCalls.every((c) => !c.url.startsWith('https://clip-saved.example.com'))).toBe(true);

    // 3. Explicit empty serverUrl with autoDiscoverLocalConfig=false skips local config and fails cleanly without probing stale saved URL
    seenCalls.length = 0;
    const defaultDraftRes = await fetch(`${url}/v1/plugins/dovet/probe`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ serverUrl: '', autoDiscoverLocalConfig: false }),
    });
    expect(defaultDraftRes.status).toBe(400);
    const defaultDraftJson = (await defaultDraftRes.json()) as { ok: boolean; error?: string };
    expect(defaultDraftJson.ok).toBe(false);
    expect(seenCalls).toHaveLength(0);

    // 4. Persisted config must remain completely untouched
    const cfgAfter = await fetch(`${url}/v1/plugins/dovet/config`);
    const cfgAfterJson = (await cfgAfter.json()) as { config: Record<string, unknown> };
    expect(cfgAfterJson.config.serverUrl).toBe('https://clip-saved.example.com');
    expect(cfgAfterJson.config.effectiveServerUrl).toBe('https://clip-saved.example.com');
    expect(cfgAfterJson.config.autoDiscoverLocalConfig).toBe(true);
    expect(cfgAfterJson.config.configSource).toBe('saved');
  });

  it('returns 403 DOVET_PLUGIN_DISABLED with zero outbound requests when disabled without a draft URL, while allowing explicit draft probes', async () => {
    const dataDir = makeDir('osmat-dovet-disabled-probe-data-');
    const wsDir = makeDir('osmat-dovet-disabled-probe-ws-');
    const seenCalls: Array<{ url: string; auth: string | null }> = [];
    const fetchImpl = (async (input, init) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenCalls.push({ url, auth: headers.Authorization ?? null });
      if (url.endsWith('/server')) {
        return new Response(JSON.stringify({ auth: true, protocolVersion: 2, capabilities: ['rooms'] }), { status: 200 });
      }
      if (url.endsWith('/rooms')) {
        return new Response(JSON.stringify({ code: 200, result: { rooms: [{ room: 'osmat', count: 1 }] } }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 200, result: {} }), { status: 200 });
    }) as typeof fetch;

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      skipAdbProbe: true,
      dovetLocalConfigPaths: [],
      fetchImpl,
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // Save credentials, then disable the plugin
    const saveRes = await fetch(`${url}/v1/plugins/dovet/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        enabled: false,
        serverUrl: 'https://clip-saved.example.com',
        authCode: 'disabled-secret-333',
      }),
    });
    expect(saveRes.status).toBe(200);

    // 1. Omitting serverUrl while disabled MUST return 403 DOVET_PLUGIN_DISABLED and issue zero outbound requests
    seenCalls.length = 0;
    const disabledProbe = await fetch(`${url}/v1/plugins/dovet/probe`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({}),
    });
    expect(disabledProbe.status).toBe(403);
    const disabledJson = (await disabledProbe.json()) as {
      ok: boolean;
      code?: string;
      error?: string;
      enabled?: boolean;
      message?: string;
    };
    expect(disabledJson.ok).toBe(false);
    expect(disabledJson.code).toBe('DOVET_PLUGIN_DISABLED');
    expect(disabledJson.error).toBe('DOVET_PLUGIN_DISABLED');
    expect(disabledJson.enabled).toBe(false);
    expect(disabledJson.message).toBeTruthy();
    expect(seenCalls).toHaveLength(0);

    // 2. Blank whitespace-only serverUrl while disabled is also rejected with 403 and zero outbound requests
    const blankProbe = await fetch(`${url}/v1/plugins/dovet/probe`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ serverUrl: '   ' }),
    });
    expect(blankProbe.status).toBe(403);
    expect(seenCalls).toHaveLength(0);

    // 3. Explicit same-origin draft serverUrl while disabled still probes cleanly and matches stored origin credentials
    const sameOriginDraft = await fetch(`${url}/v1/plugins/dovet/probe`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ serverUrl: 'https://clip-saved.example.com' }),
    });
    expect(sameOriginDraft.status).toBe(200);
    const sameOriginJson = (await sameOriginDraft.json()) as { ok: boolean; serverUrl: string };
    expect(sameOriginJson.ok).toBe(true);
    expect(sameOriginJson.serverUrl).toBe('https://clip-saved.example.com');
    expect(
      seenCalls.some((c) => c.url.startsWith('https://clip-saved.example.com') && c.auth === 'Bearer disabled-secret-333'),
    ).toBe(true);

    // 4. Explicit cross-origin draft serverUrl while disabled probes without leaking stored credentials
    seenCalls.length = 0;
    const crossOriginDraft = await fetch(`${url}/v1/plugins/dovet/probe`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ serverUrl: 'https://clip-other.example.com' }),
    });
    expect(crossOriginDraft.status).toBe(200);
    expect(seenCalls.some((c) => c.url.startsWith('https://clip-other.example.com'))).toBe(true);
    expect(seenCalls.every((c) => c.auth === null)).toBe(true);
  });
});
