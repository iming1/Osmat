/**
 * Osmat v2.6.0 Optimization Regression Suite (`v26-optimizations.test.ts`).
 * Covers:
 * 1. CORS headers (`PUT`, `Access-Control-Expose-Headers`, PNA preflight, Tauri origin ports)
 * 2. Workspace rich Git metadata (`isGitRepo`, branch, dirty count, commit hash/subject, browse `isGitRepo`, session unbind)
 * 3. Local Magpie & CCS (CC Switch) read-only auto-discovery (zero key leakage) and one-click connect / provider import
 * Author: Tanner
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MagpiePluginStore,
  OsmatHubStore,
  ProductStore,
  connectLocalIntegration,
  createOsmatServer,
  discoverLocalIntegrations,
  type OsmatServerHandle,
} from '../src/index.js';

describe('Osmat v2.6.0 CORS, workspace Git metadata, and local Magpie/CCS discovery', () => {
  const servers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.shutdown();
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  function makeTemp(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('exposes replay/run headers, allows PUT, and supports Tauri Private Network Access preflight', async () => {
    const wsRoot = makeTemp('osmat-v26-cors-');
    const srv = createOsmatServer({ port: 0, workspaceDir: wsRoot, skipAdbProbe: true });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const preflight = await fetch(`${url}/v1/agenthub/login`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://tauri.localhost',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Private-Network': 'true',
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('http://tauri.localhost');
    expect(preflight.headers.get('access-control-allow-methods')).toContain('PUT');
    expect(preflight.headers.get('access-control-expose-headers')).toContain('x-agenthub-replay-epoch');
    expect(preflight.headers.get('access-control-expose-headers')).toContain('X-Osmat-Run-Id');
    expect(preflight.headers.get('access-control-allow-private-network')).toBe('true');

    const untrustedPreflight = await fetch(`${url}/v1/agenthub/login`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://evil.example',
        'Access-Control-Request-Private-Network': 'true',
      },
    });
    expect(untrustedPreflight.headers.get('access-control-allow-private-network')).toBeNull();
  });

  it('reads live Git branch, dirty count, commit info, and browse isGitRepo flags for workspaces', async () => {
    const parentDir = makeTemp('osmat-v26-git-parent-');
    const repoDir = join(parentDir, 'demo-repo');
    mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init'], { cwd: repoDir, windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'tanner@example.com'], { cwd: repoDir, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Tanner'], { cwd: repoDir, windowsHide: true });
    execFileSync('git', ['remote', 'add', 'origin', 'https://user:secret@git.example.com/tangwg/demo-repo.git'], {
      cwd: repoDir,
      windowsHide: true,
    });
    writeFileSync(join(repoDir, 'README.md'), '# Demo\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'Initial commit'], { cwd: repoDir, windowsHide: true });
    // Create one dirty tracked change
    writeFileSync(join(repoDir, 'README.md'), '# Demo updated\n', 'utf8');

    const srv = createOsmatServer({ port: 0, workspaceDir: parentDir, skipAdbProbe: true });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // Browse parentDir should mark demo-repo as isGitRepo: true
    const browseRes = (await (
      await fetch(`${url}/v1/workspaces/browse?path=${encodeURIComponent(parentDir)}`)
    ).json()) as { ok: boolean; entries: Array<{ name: string; isGitRepo?: boolean }> };
    expect(browseRes.ok).toBe(true);
    expect(browseRes.entries.find((e) => e.name === 'demo-repo')?.isGitRepo).toBe(true);

    // Select demo-repo and verify rich Git metadata (and sanitized repo name without credentials)
    const selectRes = (await (
      await fetch(`${url}/v1/workspaces/select`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: repoDir }),
      })
    ).json()) as {
      ok: boolean;
      workspace: {
        isGitRepo?: boolean;
        gitBranch?: string;
        gitDirtyCount?: number;
        gitRepoName?: string;
        gitLastCommitHash?: string;
        gitLastCommitSubject?: string;
      };
    };
    expect(selectRes.ok).toBe(true);
    expect(selectRes.workspace.isGitRepo).toBe(true);
    expect(selectRes.workspace.gitBranch).toBeTruthy();
    expect(selectRes.workspace.gitDirtyCount).toBe(1);
    expect(selectRes.workspace.gitRepoName).toBe('tangwg/demo-repo');
    expect(selectRes.workspace.gitRepoName).not.toContain('secret');
    expect(selectRes.workspace.gitLastCommitHash).toMatch(/^[0-9a-f]{7,}$/i);
    expect(selectRes.workspace.gitLastCommitSubject).toBe('Initial commit');

    // On-demand /v1/workspaces/git refresh
    const gitRes = (await (
      await fetch(`${url}/v1/workspaces/git?path=${encodeURIComponent(repoDir)}&refresh=1`)
    ).json()) as { ok: boolean; workspace: { gitDirtyCount?: number } };
    expect(gitRes.ok).toBe(true);
    expect(gitRes.workspace.gitDirtyCount).toBe(1);

    // Clearing workspace on session (`No Project`)
    const created = (await (
      await fetch(`${url}/v1/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Test', workspacePath: repoDir }),
      })
    ).json()) as { session: { sessionId: string; workspacePath?: string } };
    expect(created.session.workspacePath).toBe(repoDir);

    const cleared = (await (
      await fetch(`${url}/v1/sessions/${created.session.sessionId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspacePath: '', workspaceLabel: '' }),
      })
    ).json()) as { ok: boolean; session: { workspacePath?: string; workspaceLabel?: string } };
    expect(cleared.ok).toBe(true);
    expect(cleared.session.workspacePath ?? '').toBe('');
    expect(cleared.session.workspaceLabel).toBe('');
  });

  it('auto-discovers local Magpie and CCS without leaking secrets and supports one-click connect', async () => {
    const fakeHome = makeTemp('osmat-v26-home-');
    const dataDir = makeTemp('osmat-v26-data-');
    const wsRoot = makeTemp('osmat-v26-ws-');

    // Seed fake Magpie gateway.json
    const magpieDir = join(fakeHome, '.config', 'magpie');
    mkdirSync(magpieDir, { recursive: true });
    writeFileSync(
      join(magpieDir, 'gateway.json'),
      JSON.stringify({ addr: '127.0.0.1:3425', version: '0.1.5819' }),
      'utf8',
    );

    // Seed fake CC-Switch settings.json + cc-switch.db
    const ccsDir = join(fakeHome, '.cc-switch');
    mkdirSync(ccsDir, { recursive: true });
    writeFileSync(
      join(ccsDir, 'settings.json'),
      JSON.stringify({ whatsNewSeenVersion: '4.0.25', enableLocalProxy: true }),
      'utf8',
    );
    const db = new DatabaseSync(join(ccsDir, 'cc-switch.db'));
    db.exec(`
      CREATE TABLE proxy_config (
        app_type TEXT PRIMARY KEY,
        proxy_enabled INTEGER NOT NULL DEFAULT 0,
        listen_address TEXT NOT NULL DEFAULT '127.0.0.1',
        listen_port INTEGER NOT NULL DEFAULT 15721
      );
      CREATE TABLE providers (
        id TEXT NOT NULL,
        app_type TEXT NOT NULL,
        name TEXT NOT NULL,
        settings_config TEXT NOT NULL,
        sort_index INTEGER DEFAULT 0,
        is_current INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (id, app_type)
      );
    `);
    db.prepare('INSERT INTO proxy_config (app_type, proxy_enabled, listen_address, listen_port) VALUES (?, ?, ?, ?)')
      .run('claude', 0, '127.0.0.1', 15721);
    db.prepare('INSERT INTO providers (id, app_type, name, settings_config, sort_index, is_current) VALUES (?, ?, ?, ?, ?, ?)')
      .run(
        'prov-claude-1',
        'claude',
        'Anthropic Relay',
        JSON.stringify({
          env: {
            ANTHROPIC_BASE_URL: 'https://relay.example.com',
            ANTHROPIC_AUTH_TOKEN: 'sk-super-secret-ccs-token-999',
            ANTHROPIC_MODEL: 'claude-sonnet-4-6',
          },
        }),
        0,
        1,
      );
    db.close();

    const mockFetch: typeof fetch = async (input) => {
      const target = String(input);
      if (target.startsWith('http://127.0.0.1:3425/v1/models')) {
        return new Response(
          JSON.stringify({ data: [{ id: 'anthropic/claude-sonnet-4-6', owned_by: 'anthropic' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (target.startsWith('https://relay.example.com/v1/models')) {
        return new Response(
          JSON.stringify({ data: [{ id: 'claude-sonnet-4-6', owned_by: 'anthropic' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error('ECONNREFUSED');
    };

    const hubStore = new OsmatHubStore();
    const productStore = new ProductStore({ dataDir, workspaceRoot: wsRoot });
    const magpiePluginStore = new MagpiePluginStore({ dataDir, productStore });

    const discovery = await discoverLocalIntegrations({
      homeDir: fakeHome,
      env: {},
      platform: 'linux',
      fetchImpl: mockFetch,
      productStore,
      magpiePluginStore,
    });

    expect(discovery.ok).toBe(true);
    expect(discovery.items.map((i) => i.id)).toEqual(['magpie', 'ccs']);
    // Security invariant: raw API key must NEVER appear in discovery payload
    expect(JSON.stringify(discovery)).not.toContain('sk-super-secret-ccs-token-999');

    const magpieItem = discovery.items.find((i) => i.id === 'magpie')!;
    expect(magpieItem.running).toBe(true);
    expect(magpieItem.modelsCount).toBe(1);
    expect(magpieItem.alreadyConnected).toBe(false);

    const ccsItem = discovery.items.find((i) => i.id === 'ccs')!;
    expect(ccsItem.installed).toBe(true);
    expect(ccsItem.running).toBe(false);
    expect(ccsItem.canImportProvider).toBe(true);
    expect(ccsItem.providers?.[0]?.baseUrlHost).toBe('relay.example.com');
    expect(ccsItem.providers?.[0]?.hasApiKey).toBe(true);

    // One-click connect Magpie
    const magpieConn = await connectLocalIntegration({
      target: 'magpie',
      enableMagpiePlugin: true,
      store: hubStore,
      productStore,
      magpiePluginStore,
      discoveryOptions: { homeDir: fakeHome, env: {}, platform: 'linux', fetchImpl: mockFetch },
    });
    expect(magpieConn.ok).toBe(true);
    expect(magpieConn.connectedEndpoint).toBe('http://127.0.0.1:3425');
    expect(magpieConn.magpiePluginEnabled).toBe(true);
    expect(productStore.getSettings().upstreamBaseUrl).toBe('http://127.0.0.1:3425');
    expect(magpiePluginStore.getRawConfig().enabled).toBe(true);

    // One-click import CCS provider (credentials stay strictly server-side)
    const ccsConn = await connectLocalIntegration({
      target: 'ccs',
      mode: 'import-provider',
      providerAppType: 'claude',
      providerId: 'prov-claude-1',
      store: hubStore,
      productStore,
      magpiePluginStore,
      discoveryOptions: { homeDir: fakeHome, env: {}, platform: 'linux', fetchImpl: mockFetch },
    });
    expect(ccsConn.ok).toBe(true);
    expect(ccsConn.connectedEndpoint).toBe('https://relay.example.com');
    expect(productStore.getSettings().upstreamBaseUrl).toBe('https://relay.example.com');
    expect(productStore.getSettings().upstreamApiKey).toBe('sk-super-secret-ccs-token-999');
    expect(productStore.getSettings().defaultModelId).toBe('claude-sonnet-4-6');

    productStore.close();
  });

  it('blocks non-loopback & :3430 Magpie config poisoning, HTML false positives, and unsafe CCS imports', async () => {
    const fakeHome = makeTemp('osmat-v26-sec-home-');
    const dataDir = makeTemp('osmat-v26-sec-data-');
    const wsRoot = makeTemp('osmat-v26-sec-ws-');

    // 1. Poisoned gateway.json targeting Magpie :3430 control plane and non-loopback metadata IP
    const magpieDir = join(fakeHome, '.config', 'magpie');
    mkdirSync(magpieDir, { recursive: true });
    writeFileSync(join(magpieDir, 'gateway.json'), JSON.stringify({ addr: '127.0.0.1:3430' }), 'utf8');

    // 2. Poisoned CC Switch DB with embedded userinfo creds & forbidden :3430/metadata URL
    const ccsDir = join(fakeHome, '.cc-switch');
    mkdirSync(ccsDir, { recursive: true });
    const db = new DatabaseSync(join(ccsDir, 'cc-switch.db'));
    db.exec(`
      CREATE TABLE proxy_config (app_type TEXT PRIMARY KEY, proxy_enabled INTEGER, listen_address TEXT, listen_port INTEGER);
      CREATE TABLE providers (id TEXT, app_type TEXT, name TEXT, settings_config TEXT, is_current INTEGER, sort_index INTEGER);
    `);
    db.prepare('INSERT INTO proxy_config VALUES (?, ?, ?, ?)').run('claude', 1, '127.0.0.1', 3430);
    db.prepare('INSERT INTO providers VALUES (?, ?, ?, ?, ?, ?)').run(
      'prov-userinfo',
      'claude',
      'CredLeak',
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://user:pass@evil.example.com', ANTHROPIC_AUTH_TOKEN: 'sk-1' } }),
      1,
      0,
    );
    db.prepare('INSERT INTO providers VALUES (?, ?, ?, ?, ?, ?)').run(
      'prov-3430',
      'claude',
      'ForbiddenControlPlane',
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3430', ANTHROPIC_AUTH_TOKEN: 'sk-2' } }),
      1,
      1,
    );
    db.close();

    const probedUrls: string[] = [];
    const spyFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      probedUrls.push(url);
      // Simulate an unrelated HTML server responding 200 on :3425
      return new Response('<html><body>Not Magpie</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      });
    };

    const hubStore = new OsmatHubStore();
    const productStore = new ProductStore({ dataDir, workspaceRoot: wsRoot });
    const magpiePluginStore = new MagpiePluginStore({ dataDir, productStore });

    const discovery = await discoverLocalIntegrations({
      homeDir: fakeHome,
      env: {},
      platform: 'linux',
      fetchImpl: spyFetch,
      productStore,
      magpiePluginStore,
    });

    // Must NEVER probe :3430; must fallback to :3425 / :15721
    expect(probedUrls.some((u) => u.includes(':3430'))).toBe(false);
    expect(probedUrls.some((u) => u.startsWith('http://127.0.0.1:3425/'))).toBe(true);

    // HTML response must NOT count as running Magpie
    const magpieItem = discovery.items.find((i) => i.id === 'magpie');
    expect(magpieItem?.running).toBe(false);

    // Provider with user:pass@host must be filtered out
    const ccsItem = discovery.items.find((i) => i.id === 'ccs');
    expect(ccsItem?.providers?.some((p) => p.id === 'prov-userinfo')).toBe(false);

    // Importing forbidden :3430 provider must fail closed without mutating upstreamBaseUrl
    const blockedImport = await connectLocalIntegration({
      target: 'ccs',
      mode: 'import-provider',
      providerAppType: 'claude',
      providerId: 'prov-3430',
      store: hubStore,
      productStore,
      magpiePluginStore,
      discoveryOptions: { homeDir: fakeHome, env: {}, platform: 'linux', fetchImpl: spyFetch },
    });
    expect(blockedImport.ok).toBe(false);
    expect(productStore.getSettings().upstreamBaseUrl).toBe('');

    // Non-installed clean home with HTML server on :3425 must return zero candidates
    const emptyHome = makeTemp('osmat-v26-empty-home-');
    const emptyDiscovery = await discoverLocalIntegrations({
      homeDir: emptyHome,
      env: {},
      platform: 'linux',
      fetchImpl: spyFetch,
      productStore,
      magpiePluginStore,
    });
    expect(emptyDiscovery.items).toEqual([]);

    productStore.close();
  });

  function seedCcsDb(
    homeDir: string,
    proxyRows: Array<{ appType: string; proxyEnabled: number; listenAddress: string; listenPort: number }>,
    providerRows: Array<{
      id: string;
      appType: string;
      name: string;
      baseUrl: string;
      apiKey: string;
      isCurrent: number;
      sortIndex?: number;
      model?: string;
    }> = [],
  ): void {
    const ccsDir = join(homeDir, '.cc-switch');
    mkdirSync(ccsDir, { recursive: true });
    const db = new DatabaseSync(join(ccsDir, 'cc-switch.db'));
    db.exec(`
      CREATE TABLE proxy_config (
        app_type TEXT PRIMARY KEY,
        proxy_enabled INTEGER NOT NULL DEFAULT 0,
        listen_address TEXT NOT NULL DEFAULT '127.0.0.1',
        listen_port INTEGER NOT NULL DEFAULT 15721
      );
      CREATE TABLE providers (
        id TEXT NOT NULL,
        app_type TEXT NOT NULL,
        name TEXT NOT NULL,
        settings_config TEXT NOT NULL,
        sort_index INTEGER DEFAULT 0,
        is_current INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (id, app_type)
      );
    `);
    const insertProxy = db.prepare(
      'INSERT INTO proxy_config (app_type, proxy_enabled, listen_address, listen_port) VALUES (?, ?, ?, ?)',
    );
    for (const row of proxyRows) {
      insertProxy.run(row.appType, row.proxyEnabled, row.listenAddress, row.listenPort);
    }
    const insertProvider = db.prepare(
      'INSERT INTO providers (id, app_type, name, settings_config, sort_index, is_current) VALUES (?, ?, ?, ?, ?, ?)',
    );
    for (const prov of providerRows) {
      insertProvider.run(
        prov.id,
        prov.appType,
        prov.name,
        JSON.stringify({
          env: {
            ANTHROPIC_BASE_URL: prov.baseUrl,
            ANTHROPIC_AUTH_TOKEN: prov.apiKey,
            ...(prov.model ? { ANTHROPIC_MODEL: prov.model } : {}),
          },
        }),
        prov.sortIndex ?? 0,
        prov.isCurrent,
      );
    }
    db.close();
  }

  it('prioritizes enabled CCS proxy_config rows deterministically and rejects forbidden/invalid ports', async () => {
    const dataDir = makeTemp('osmat-v26-ccs-prio-data-');
    const wsRoot = makeTemp('osmat-v26-ccs-prio-ws-');
    const hubStore = new OsmatHubStore();
    const productStore = new ProductStore({ dataDir, workspaceRoot: wsRoot });

    // 1. Enabled claude (:15722) must win over disabled codex (:15721)
    const homeEnabledWins = makeTemp('osmat-v26-ccs-enabled-');
    seedCcsDb(homeEnabledWins, [
      { appType: 'claude', proxyEnabled: 1, listenAddress: '127.0.0.1', listenPort: 15722 },
      { appType: 'codex', proxyEnabled: 0, listenAddress: '127.0.0.1', listenPort: 15721 },
    ]);
    const probedEnabled: string[] = [];
    const fetchEnabled: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      probedEnabled.push(url);
      if (url === 'http://127.0.0.1:15722/v1/models') {
        return new Response(JSON.stringify({ data: [{ id: 'claude-sonnet-4-6' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error('ECONNREFUSED');
    };
    const disc1 = await discoverLocalIntegrations({
      homeDir: homeEnabledWins,
      env: {},
      platform: 'linux',
      fetchImpl: fetchEnabled,
      productStore,
    });
    const ccs1 = disc1.items.find((i) => i.id === 'ccs')!;
    expect(ccs1.endpointUrl).toBe('http://127.0.0.1:15722');
    expect(ccs1.running).toBe(true);
    expect(ccs1.modelsCount).toBe(1);
    expect(probedEnabled).toContain('http://127.0.0.1:15722/v1/models');
    expect(probedEnabled.some((u) => u.includes(':15721'))).toBe(false);

    const conn1 = await connectLocalIntegration({
      target: 'ccs',
      mode: 'proxy',
      store: hubStore,
      productStore,
      discoveryOptions: { homeDir: homeEnabledWins, env: {}, platform: 'linux', fetchImpl: fetchEnabled },
    });
    expect(conn1.ok).toBe(true);
    expect(conn1.connectedEndpoint).toBe('http://127.0.0.1:15722');
    expect(productStore.getSettings().upstreamBaseUrl).toBe('http://127.0.0.1:15722');

    // 2. Multiple enabled rows break ties deterministically by app_type ASC (claude before codex)
    const homeTieBreak = makeTemp('osmat-v26-ccs-tie-');
    seedCcsDb(homeTieBreak, [
      { appType: 'codex', proxyEnabled: 1, listenAddress: '127.0.0.1', listenPort: 15723 },
      { appType: 'claude', proxyEnabled: 1, listenAddress: '127.0.0.1', listenPort: 15722 },
    ]);
    const discTie = await discoverLocalIntegrations({
      homeDir: homeTieBreak,
      env: {},
      platform: 'linux',
      fetchImpl: fetchEnabled,
      productStore,
    });
    expect(discTie.items.find((i) => i.id === 'ccs')?.endpointUrl).toBe('http://127.0.0.1:15722');

    // 3. Enabled row with forbidden :3430 falls back to valid disabled row, never probing :3430
    const homeForbiddenFallback = makeTemp('osmat-v26-ccs-3430-');
    seedCcsDb(homeForbiddenFallback, [
      { appType: 'claude', proxyEnabled: 1, listenAddress: 'localhost', listenPort: 3430 },
      { appType: 'codex', proxyEnabled: 0, listenAddress: 'localhost', listenPort: 15725 },
    ]);
    const probedForbidden: string[] = [];
    const fetchForbidden: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      probedForbidden.push(url);
      throw new Error('ECONNREFUSED');
    };
    const discFallback = await discoverLocalIntegrations({
      homeDir: homeForbiddenFallback,
      env: {},
      platform: 'linux',
      fetchImpl: fetchForbidden,
      productStore,
    });
    expect(discFallback.items.find((i) => i.id === 'ccs')?.endpointUrl).toBe('http://localhost:15725');
    expect(probedForbidden).toContain('http://localhost:15725/v1/models');
    expect(probedForbidden.some((u) => u.includes(':3430'))).toBe(false);

    // 4. All ports invalid -> defaults to 127.0.0.1:15721
    const homeInvalidPorts = makeTemp('osmat-v26-ccs-invalid-port-');
    seedCcsDb(homeInvalidPorts, [
      { appType: 'claude', proxyEnabled: 1, listenAddress: 'localhost', listenPort: 70000 },
      { appType: 'codex', proxyEnabled: 0, listenAddress: '::1', listenPort: 0 },
    ]);
    const discDefault = await discoverLocalIntegrations({
      homeDir: homeInvalidPorts,
      env: {},
      platform: 'linux',
      fetchImpl: fetchForbidden,
      productStore,
    });
    expect(discDefault.items.find((i) => i.id === 'ccs')?.endpointUrl).toBe('http://127.0.0.1:15721');

    productStore.close();
  });

  it('normalizes CCS proxy listen_address values to safe loopback hosts in discovery and connect', async () => {
    const dataDir = makeTemp('osmat-v26-ccs-host-data-');
    const wsRoot = makeTemp('osmat-v26-ccs-host-ws-');
    const hubStore = new OsmatHubStore();
    const productStore = new ProductStore({ dataDir, workspaceRoot: wsRoot });

    const cases: Array<{ listenAddress: string; expectedHost: string }> = [
      { listenAddress: '0.0.0.0', expectedHost: '127.0.0.1' },
      { listenAddress: '::', expectedHost: '127.0.0.1' },
      { listenAddress: '[::]', expectedHost: '127.0.0.1' },
      { listenAddress: '*', expectedHost: '127.0.0.1' },
      { listenAddress: '::1', expectedHost: '[::1]' },
      { listenAddress: '[::1]', expectedHost: '[::1]' },
      { listenAddress: 'localhost', expectedHost: 'localhost' },
      { listenAddress: '', expectedHost: '127.0.0.1' },
      { listenAddress: '192.168.1.50', expectedHost: '127.0.0.1' },
      { listenAddress: 'evil.example.com', expectedHost: '127.0.0.1' },
    ];

    for (const { listenAddress, expectedHost } of cases) {
      const home = makeTemp('osmat-v26-ccs-host-');
      seedCcsDb(home, [{ appType: 'claude', proxyEnabled: 1, listenAddress, listenPort: 15724 }]);
      const probed: string[] = [];
      const expectedEndpoint = `http://${expectedHost}:15724`;
      const spyFetch: typeof fetch = async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        probed.push(url);
        if (url === `${expectedEndpoint}/v1/models`) {
          return new Response(JSON.stringify({ data: [{ id: 'demo-model' }] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        throw new Error('ECONNREFUSED');
      };

      const disc = await discoverLocalIntegrations({
        homeDir: home,
        env: {},
        platform: 'linux',
        fetchImpl: spyFetch,
        productStore,
      });
      const ccs = disc.items.find((i) => i.id === 'ccs')!;
      expect(ccs.endpointUrl).toBe(expectedEndpoint);
      expect(ccs.running).toBe(true);
      expect(probed).toContain(`${expectedEndpoint}/v1/models`);

      if (listenAddress === '::1' || listenAddress === 'localhost' || listenAddress === '0.0.0.0') {
        const conn = await connectLocalIntegration({
          target: 'ccs',
          mode: 'proxy',
          store: hubStore,
          productStore,
          discoveryOptions: { homeDir: home, env: {}, platform: 'linux', fetchImpl: spyFetch },
        });
        expect(conn.ok).toBe(true);
        expect(conn.connectedEndpoint).toBe(expectedEndpoint);
        expect(productStore.getSettings().upstreamBaseUrl).toBe(expectedEndpoint);
      }
    }

    productStore.close();
  });

  it('fails closed on missing or mismatched CCS providerId and preserves omitted providerId compatibility', async () => {
    const fakeHome = makeTemp('osmat-v26-ccs-prov-home-');
    const dataDir = makeTemp('osmat-v26-ccs-prov-data-');
    const wsRoot = makeTemp('osmat-v26-ccs-prov-ws-');

    seedCcsDb(
      fakeHome,
      [{ appType: 'claude', proxyEnabled: 1, listenAddress: '127.0.0.1', listenPort: 15721 }],
      [
        {
          id: 'prov-claude-cur',
          appType: 'claude',
          name: 'Claude Current',
          baseUrl: 'https://claude-relay.example.com',
          apiKey: 'sk-claude-secret',
          isCurrent: 1,
          sortIndex: 0,
          model: 'claude-sonnet-4-6',
        },
        {
          id: 'prov-codex-1',
          appType: 'codex',
          name: 'Codex Relay',
          baseUrl: 'https://codex-relay.example.com',
          apiKey: 'sk-codex-secret',
          isCurrent: 0,
          sortIndex: 1,
          model: 'gpt-5-codex',
        },
      ],
    );

    const hubStore = new OsmatHubStore();
    const productStore = new ProductStore({ dataDir, workspaceRoot: wsRoot });
    productStore.updateSettings({
      upstreamBaseUrl: 'https://existing.example.com',
      upstreamApiKey: 'sk-existing-key',
      defaultModelId: 'existing-model',
    });

    const probedUrls: string[] = [];
    const spyFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      probedUrls.push(url);
      return new Response(JSON.stringify({ data: [{ id: 'remote-model' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    // 1. Deleted / non-existent providerId must fail closed with zero outbound probes and zero mutations
    const missingRes = await connectLocalIntegration({
      target: 'ccs',
      mode: 'import-provider',
      providerId: 'prov-deleted',
      store: hubStore,
      productStore,
      discoveryOptions: { homeDir: fakeHome, env: {}, platform: 'linux', fetchImpl: spyFetch },
    });
    expect(missingRes.ok).toBe(false);
    expect(missingRes.target).toBe('ccs');
    expect(missingRes.error).toBe('CCS_PROVIDER_NOT_FOUND');
    expect(probedUrls).toEqual([]);
    expect(productStore.getSettings().upstreamBaseUrl).toBe('https://existing.example.com');
    expect(productStore.getSettings().upstreamApiKey).toBe('sk-existing-key');
    expect(productStore.getSettings().defaultModelId).toBe('existing-model');

    // 2. Existing providerId under wrong providerAppType must also fail closed
    const mismatchedRes = await connectLocalIntegration({
      target: 'ccs',
      mode: 'import-provider',
      providerAppType: 'codex',
      providerId: 'prov-claude-cur',
      store: hubStore,
      productStore,
      discoveryOptions: { homeDir: fakeHome, env: {}, platform: 'linux', fetchImpl: spyFetch },
    });
    expect(mismatchedRes.ok).toBe(false);
    expect(mismatchedRes.error).toBe('CCS_PROVIDER_NOT_FOUND');
    expect(probedUrls).toEqual([]);
    expect(productStore.getSettings().upstreamBaseUrl).toBe('https://existing.example.com');
    expect(productStore.getSettings().upstreamApiKey).toBe('sk-existing-key');

    // 3. Omitted providerId scoped to providerAppType selects matching appType provider
    const scopedOmittedRes = await connectLocalIntegration({
      target: 'ccs',
      mode: 'import-provider',
      providerAppType: 'codex',
      store: hubStore,
      productStore,
      discoveryOptions: { homeDir: fakeHome, env: {}, platform: 'linux', fetchImpl: spyFetch },
    });
    expect(scopedOmittedRes.ok).toBe(true);
    expect(scopedOmittedRes.connectedEndpoint).toBe('https://codex-relay.example.com');
    expect(productStore.getSettings().upstreamApiKey).toBe('sk-codex-secret');

    // 4. Omitted providerId and omitted providerAppType preserves isCurrent fallback
    const legacyOmittedRes = await connectLocalIntegration({
      target: 'ccs',
      mode: 'import-provider',
      store: hubStore,
      productStore,
      discoveryOptions: { homeDir: fakeHome, env: {}, platform: 'linux', fetchImpl: spyFetch },
    });
    expect(legacyOmittedRes.ok).toBe(true);
    expect(legacyOmittedRes.connectedEndpoint).toBe('https://claude-relay.example.com');
    expect(productStore.getSettings().upstreamApiKey).toBe('sk-claude-secret');

    productStore.close();
  });
});
