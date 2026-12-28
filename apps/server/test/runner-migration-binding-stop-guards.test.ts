/**
 * Focused regression tests for runner migration marker persistence, registered-only
 * binding confirmation, and external `daemon_starting` stop protection.
 * Author: Tanner
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentHubRunnerSidecarManager } from '../src/index.js';
import { isLegacyBindingMigrated, migrateLegacyRunnerConfigToDir } from '../src/osmat-runner-migration.js';
import { makeSyntheticRunnerIdentity } from './helpers/synthetic-identity.js';

describe('@osmat/server runner migration marker, registered binding guard & daemon_starting stop guard', () => {
  const tempDirs: string[] = [];
  const makeTmp = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  const closedFetch: typeof fetch = async () => {
    throw new Error('port closed');
  };

  it('persists legacy-migration.json and prevents post-migration unbind from resurrecting ~/.agenthub/binding.json', async () => {
    const root = makeTmp('osmat-unbind-marker-');
    const osmatRunnerDir = join(root, '.Osmat', 'runner');
    const legacyDir = join(root, '.agenthub');
    mkdirSync(legacyDir, { recursive: true });

    const identity = makeSyntheticRunnerIdentity();
    const gateway = 'https://hub.example.test';
    writeFileSync(join(legacyDir, 'identity.json'), JSON.stringify(identity), 'utf8');
    writeFileSync(join(legacyDir, 'device.json'), JSON.stringify({ device_name: 'Workstation-A' }), 'utf8');
    writeFileSync(
      join(legacyDir, 'binding.json'),
      JSON.stringify({ device_id: identity.device_id, server: gateway, registered: true }),
      'utf8',
    );

    const sidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: root,
      osmatRunnerDir,
      agentHubHomeDir: legacyDir,
      fetchImpl: closedFetch,
    });

    // 1. Initial migration copies all 3 files and writes legacy-migration.json atomically
    const migrated = sidecar.migrateLegacyConfig();
    expect(migrated.migratedFiles).toEqual(['identity.json', 'device.json', 'binding.json']);
    expect(isLegacyBindingMigrated(osmatRunnerDir)).toBe(true);
    expect(existsSync(join(osmatRunnerDir, 'legacy-migration.json'))).toBe(true);
    expect(readdirSync(osmatRunnerDir).some((name) => name.includes('.tmp.'))).toBe(false);
    expect(existsSync(join(legacyDir, 'binding.json'))).toBe(true);

    // 2. Transitional mtime refresh still works while ~/.Osmat/runner/binding.json exists on disk
    const newerGateway = 'https://hub-refreshed.example.test';
    const legacyBindingPath = join(legacyDir, 'binding.json');
    writeFileSync(
      legacyBindingPath,
      JSON.stringify({ device_id: identity.device_id, server: newerGateway, registered: true }),
      'utf8',
    );
    const future = new Date(Date.now() + 5_000);
    utimesSync(legacyBindingPath, future, future);

    const beforeRefresh = await sidecar.getStatus(true);
    expect(beforeRefresh.boundGateway).toBe(newerGateway);
    expect(beforeRefresh.legacyMigrationAvailable).toBe(true);
    expect(sidecar.migrateLegacyConfig().migratedFiles).toEqual(['binding.json']);

    // 3. Unbind deletes ~/.Osmat/runner/binding.json while ~/.agenthub/binding.json stays on disk
    rmSync(join(osmatRunnerDir, 'binding.json'), { force: true });
    expect(existsSync(join(osmatRunnerDir, 'binding.json'))).toBe(false);
    expect(existsSync(legacyBindingPath)).toBe(true);

    const afterUnbind = await sidecar.getStatus(true);
    expect(afterUnbind.deviceId).toBe(identity.device_id);
    expect(afterUnbind.deviceName).toBe('Workstation-A');
    expect(afterUnbind.boundGateway).toBeNull();
    expect(afterUnbind.legacyMigrationAvailable).toBe(false);
    expect(sidecar.hasConfirmedBindingFor(newerGateway).bound).toBe(false);

    // 4. Subsequent migration passes / restarts must NOT copy ~/.agenthub/binding.json back
    const retryMig = sidecar.migrateLegacyConfig();
    expect(retryMig.migratedFiles).toEqual([]);
    expect(retryMig.skippedFiles).toContain('binding.json');
    expect(existsSync(join(osmatRunnerDir, 'binding.json'))).toBe(false);

    // Even if legacy binding.json gets a newer mtime, absent target binding.json stays unbound
    const later = new Date(Date.now() + 10_000);
    utimesSync(legacyBindingPath, later, later);
    expect((await sidecar.getStatus(true)).boundGateway).toBeNull();
    expect((await sidecar.getStatus(true)).legacyMigrationAvailable).toBe(false);
    expect(migrateLegacyRunnerConfigToDir(osmatRunnerDir, legacyDir).migratedFiles).toEqual([]);
    expect(existsSync(join(osmatRunnerDir, 'binding.json'))).toBe(false);
  });

  it('writes legacy-migration.json when confirming an already-present binding.json so later unbind stays unbound', async () => {
    const root = makeTmp('osmat-confirm-marker-');
    const osmatRunnerDir = join(root, '.Osmat', 'runner');
    const legacyDir = join(root, '.agenthub');
    mkdirSync(osmatRunnerDir, { recursive: true });
    mkdirSync(legacyDir, { recursive: true });

    const identity = makeSyntheticRunnerIdentity();
    const bindingPayload = JSON.stringify({
      device_id: identity.device_id,
      server: 'https://hub.example.test',
      registered: true,
    });
    writeFileSync(join(osmatRunnerDir, 'identity.json'), JSON.stringify(identity), 'utf8');
    writeFileSync(join(osmatRunnerDir, 'binding.json'), bindingPayload, 'utf8');
    writeFileSync(join(legacyDir, 'identity.json'), JSON.stringify(identity), 'utf8');
    writeFileSync(join(legacyDir, 'binding.json'), bindingPayload, 'utf8');

    const res = migrateLegacyRunnerConfigToDir(osmatRunnerDir, legacyDir);
    expect(res.migratedFiles).toEqual([]);
    expect(isLegacyBindingMigrated(osmatRunnerDir)).toBe(true);
    const marker = JSON.parse(readFileSync(join(osmatRunnerDir, 'legacy-migration.json'), 'utf8')) as {
      version: number;
      bindingMigrated: boolean;
    };
    expect(marker.version).toBe(1);
    expect(marker.bindingMigrated).toBe(true);

    rmSync(join(osmatRunnerDir, 'binding.json'), { force: true });
    const afterUnbind = migrateLegacyRunnerConfigToDir(osmatRunnerDir, legacyDir);
    expect(afterUnbind.migratedFiles).toEqual([]);
    expect(existsSync(join(osmatRunnerDir, 'binding.json'))).toBe(false);
  });

  it('requires registered === true in hasConfirmedBindingFor and allows autoBindToGateway to re-pair unregistered bindings', async () => {
    const root = makeTmp('osmat-registered-guard-');
    const osmatRunnerDir = join(root, '.Osmat', 'runner');
    const legacyDir = join(root, '.agenthub');
    mkdirSync(osmatRunnerDir, { recursive: true });
    mkdirSync(legacyDir, { recursive: true });

    const identity = makeSyntheticRunnerIdentity();
    const gateway = 'https://hub.example.test';
    writeFileSync(join(osmatRunnerDir, 'identity.json'), JSON.stringify(identity), 'utf8');
    writeFileSync(
      join(osmatRunnerDir, 'binding.json'),
      JSON.stringify({
        device_id: identity.device_id,
        server: gateway,
        registered: false,
        preferred_gateways: ['https://tailnet.example.test:3443'],
      }),
      'utf8',
    );

    let bindCalls = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/status')) {
        return new Response(JSON.stringify({ result: { remote_connected: false } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/')) {
        return new Response('<html></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html', 'x-agenthub-csrf': 'csrf_token_0123456789abcdef' },
        });
      }
      if (url.endsWith('/api/device/bind') && init?.method === 'POST') {
        bindCalls += 1;
        writeFileSync(
          join(osmatRunnerDir, 'binding.json'),
          JSON.stringify({
            device_id: identity.device_id,
            server: gateway,
            registered: true,
            preferred_gateways: ['https://tailnet.example.test:3443'],
          }),
          'utf8',
        );
        return new Response(JSON.stringify({ binding: { device_id: identity.device_id, registered: true } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 });
    };

    const sidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: root,
      osmatRunnerDir,
      agentHubHomeDir: legacyDir,
      fetchImpl: mockFetch,
    });

    // Unregistered binding must NOT be treated as confirmed
    const beforeBind = sidecar.hasConfirmedBindingFor(gateway);
    expect(beforeBind.bound).toBe(false);
    expect(beforeBind.routes).toEqual([]);

    // autoBindToGateway must proceed to POST /api/device/bind instead of returning alreadyBound: true
    const outcome = await sidecar.autoBindToGateway(gateway, 'BIND-CODE-123');
    expect(outcome.ok).toBe(true);
    expect(outcome.alreadyBound).toBe(false);
    expect(bindCalls).toBe(1);

    // Once registered === true is written, hasConfirmedBindingFor returns bound: true and routes
    const afterBind = sidecar.hasConfirmedBindingFor(gateway);
    expect(afterBind.bound).toBe(true);
    expect(afterBind.deviceId).toBe(identity.device_id);
    expect(afterBind.routes).toEqual(['https://tailnet.example.test:3443']);

    // Subsequent autoBindToGateway now short-circuits cleanly
    const secondOutcome = await sidecar.autoBindToGateway(gateway, 'BIND-CODE-456');
    expect(secondOutcome.ok).toBe(true);
    expect(secondOutcome.alreadyBound).toBe(true);
    expect(bindCalls).toBe(1);
  });

  it('returns 409 EXTERNAL_RUNNER_PROTECTED when stopping an external runner in daemon_starting state', async () => {
    const root = makeTmp('osmat-stop-starting-');
    const osmatRunnerDir = join(root, '.Osmat', 'runner');
    const legacyDir = join(root, '.agenthub');
    mkdirSync(osmatRunnerDir, { recursive: true });
    mkdirSync(legacyDir, { recursive: true });

    const startingFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/status')) {
        return new Response(JSON.stringify({ type: 'error', result: { code: 'daemon_starting' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    const fakeBin = join(osmatRunnerDir, process.platform === 'win32' ? 'osmat-runner.exe' : 'osmat-runner');
    writeFileSync(fakeBin, 'stub', 'utf8');

    const sidecar = new AgentHubRunnerSidecarManager({
      runnerBinPath: fakeBin,
      defaultWorkspaceRoot: root,
      osmatRunnerDir,
      agentHubHomeDir: legacyDir,
      fetchImpl: startingFetch,
    });

    const status = await sidecar.getStatus(true);
    expect(status.state).toBe('stopped');
    expect(status.runnerStarting).toBe(true);
    expect(status.managedByOsmat).toBe(false);

    const stopResult = await sidecar.stop();
    expect(stopResult.ok).toBe(false);
    expect(stopResult.statusCode).toBe(409);
    expect(stopResult.error).toBe('EXTERNAL_RUNNER_PROTECTED');
    expect(stopResult.status.runnerStarting).toBe(true);
  });
});
