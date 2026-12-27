/**
 * End-to-end scope, trust, and global disable precedence tests for Local MCP.
 *
 * Covers:
 * - Global disable (`disabled: true` / `enabled: false`) blocking same-named workspace servers
 *   when `allowProjectOverride` is false (default), both before and after workspace trust approval
 * - Explicit `allowProjectOverride: true` surfacing colliding workspace servers in `unapproved`
 *   before approval and activating them upon approval
 * - Re-enabling a globally disabled server restoring it immediately
 * - Disabling a workspace-only server clearing it from `loadLocalMcpServers` and tearing down
 *   its pooled HTTP session
 * - Multi-home (`homeA`/`homeB`), multi-project (`projA`/`projB`) switching & `OSMAT_MCP_CONFIG` env layer
 *
 * Author: Tanner
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  probeLocalMcpServersStatus,
  trustWorkspaceLocalMcpConfig,
} from '../src/local-mcp-management.js';
import {
  disposeLocalMcpPool,
  getLocalMcpPoolStats,
  invokeLocalMcpServer,
  loadLocalMcpServers,
} from '../src/mcp-client.js';
import { approveProjectMcpConfig, revokeProjectMcpConfig } from '../src/mcp-trust.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startMockMcpHttpServer(): Promise<{
  url: string;
  deletedSessions: string[];
  close: () => Promise<void>;
}> {
  let nextSid = 1;
  const deletedSessions: string[] = [];
  const srv = createServer((req, res) => {
    if (req.method === 'DELETE') {
      const sid = String(req.headers['mcp-session-id'] ?? '');
      if (sid) deletedSessions.push(sid);
      res.writeHead(204);
      res.end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        id?: number;
        method?: string;
      };
      if (body.method === 'initialize') {
        const sid = `sid-${nextSid++}`;
        res.writeHead(200, {
          'content-type': 'application/json',
          'mcp-session-id': sid,
        });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: {},
              serverInfo: { name: 'mock-mcp', version: '1.0.0' },
            },
          }),
        );
        return;
      }
      if (body.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (body.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { tools: [{ name: 'ping', description: 'Ping tool' }] },
          }),
        );
        return;
      }
      res.writeHead(400);
      res.end();
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    deletedSessions,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

afterEach(async () => {
  await disposeLocalMcpPool();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Local MCP global disable precedence over workspace configs', () => {
  it('blocks same-named workspace servers on trust approval when allowProjectOverride is false and surfaces them when true', async () => {
    const root = makeTempDir('osmat-mcp-global-disable-');
    const homeA = join(root, 'homeA');
    const homeB = join(root, 'homeB');
    const projA = join(root, 'projA');
    const projB = join(root, 'projB');
    mkdirSync(homeA, { recursive: true });
    mkdirSync(homeB, { recursive: true });
    mkdirSync(join(projA, '.Osmat'), { recursive: true });
    mkdirSync(join(projB, '.Osmat'), { recursive: true });

    const prevEnvMcp = process.env.OSMAT_MCP_CONFIG;
    delete process.env.OSMAT_MCP_CONFIG;
    const mock = await startMockMcpHttpServer();

    try {
      // 1. Add global servers in homeA and colliding workspace servers in projA + distinct server in projB
      writeFileSync(
        join(homeA, 'mcp.json'),
        JSON.stringify({
          mcpServers: {
            sharedDisabledFlag: { url: mock.url, headers: { 'x-src': 'global' }, disabled: true },
            sharedEnabledFalse: { url: mock.url, headers: { 'x-src': 'global' }, enabled: false },
            globalOnly: { url: mock.url, headers: { 'x-src': 'global' } },
          },
        }),
        'utf8',
      );
      writeFileSync(
        join(projA, '.Osmat', 'mcp.json'),
        JSON.stringify({
          mcpServers: {
            sharedDisabledFlag: { url: mock.url, headers: { 'x-src': 'projA' } },
            sharedEnabledFalse: { url: mock.url, headers: { 'x-src': 'projA' } },
            projAOnly: { url: mock.url, headers: { 'x-src': 'projA' } },
          },
        }),
        'utf8',
      );
      writeFileSync(
        join(projB, '.Osmat', 'mcp.json'),
        JSON.stringify({
          mcpServers: {
            sharedDisabledFlag: { url: mock.url, headers: { 'x-src': 'projB' } },
            projBOnly: { url: mock.url, headers: { 'x-src': 'projB' } },
          },
        }),
        'utf8',
      );

      // 2. Before approval with default allowProjectOverride=false:
      //    globally disabled servers stay disabled (global scope); only projAOnly is unapproved.
      const beforeDefault = await probeLocalMcpServersStatus({ osmatHomeDir: homeA, workspaceRoot: projA });
      expect(beforeDefault.servers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'globalOnly', scope: 'global', source: 'home', status: 'connected' }),
          expect.objectContaining({ name: 'sharedDisabledFlag', scope: 'global', source: 'home', status: 'disabled' }),
          expect.objectContaining({ name: 'sharedEnabledFalse', scope: 'global', source: 'home', status: 'disabled' }),
          expect.objectContaining({ name: 'projAOnly', scope: 'workspace', source: 'project', status: 'unapproved' }),
        ]),
      );
      expect(beforeDefault.servers.filter((s) => s.name === 'sharedDisabledFlag')).toHaveLength(1);
      expect(beforeDefault.servers.filter((s) => s.name === 'sharedEnabledFalse')).toHaveLength(1);

      // 3. Before approval with explicit allowProjectOverride=true:
      //    colliding workspace servers surface as unapproved so the trust UI matches post-approval activation.
      const beforeOverride = await probeLocalMcpServersStatus({
        osmatHomeDir: homeA,
        workspaceRoot: projA,
        allowProjectOverride: true,
      });
      expect(beforeOverride.servers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'globalOnly', scope: 'global', source: 'home', status: 'connected' }),
          expect.objectContaining({ name: 'sharedDisabledFlag', scope: 'workspace', source: 'project', status: 'unapproved' }),
          expect.objectContaining({ name: 'sharedEnabledFalse', scope: 'workspace', source: 'project', status: 'unapproved' }),
          expect.objectContaining({ name: 'projAOnly', scope: 'workspace', source: 'project', status: 'unapproved' }),
        ]),
      );
      expect(beforeOverride.servers.filter((s) => s.name === 'sharedDisabledFlag')).toHaveLength(1);
      expect(beforeOverride.servers.filter((s) => s.name === 'sharedEnabledFalse')).toHaveLength(1);

      // 4. Approve projA for homeA -> with default allowProjectOverride=false,
      //    globally disabled servers MUST NOT silently activate.
      const afterApproveDefault = await trustWorkspaceLocalMcpConfig(true, {
        osmatHomeDir: homeA,
        workspaceRoot: projA,
      });
      expect(afterApproveDefault.ok).toBe(true);
      if (afterApproveDefault.ok) {
        expect(afterApproveDefault.servers).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ name: 'globalOnly', scope: 'global', source: 'home', status: 'connected' }),
            expect.objectContaining({ name: 'projAOnly', scope: 'workspace', source: 'project', status: 'connected' }),
            expect.objectContaining({ name: 'sharedDisabledFlag', scope: 'global', source: 'home', status: 'disabled' }),
            expect.objectContaining({ name: 'sharedEnabledFalse', scope: 'global', source: 'home', status: 'disabled' }),
          ]),
        );
      }
      expect(
        loadLocalMcpServers({ osmatHomeDir: homeA, workspaceRoot: projA }).map((s) => `${s.name}:${s.source}`),
      ).toEqual(['globalOnly:home', 'projAOnly:project']);

      // 5. With explicit allowProjectOverride=true after approval, workspace servers activate.
      expect(
        loadLocalMcpServers({
          osmatHomeDir: homeA,
          workspaceRoot: projA,
          allowProjectOverride: true,
        }).map((s) => `${s.name}:${s.source}`),
      ).toEqual([
        'globalOnly:home',
        'sharedDisabledFlag:project',
        'sharedEnabledFalse:project',
        'projAOnly:project',
      ]);
      const afterApproveOverride = await probeLocalMcpServersStatus({
        osmatHomeDir: homeA,
        workspaceRoot: projA,
        allowProjectOverride: true,
      });
      expect(afterApproveOverride.servers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'sharedDisabledFlag', scope: 'workspace', source: 'project', status: 'connected' }),
          expect.objectContaining({ name: 'sharedEnabledFalse', scope: 'workspace', source: 'project', status: 'connected' }),
        ]),
      );

      // 6. Project switch (projA -> projB) and home isolation (homeA vs homeB)
      approveProjectMcpConfig(projB, homeA);
      expect(
        loadLocalMcpServers({ osmatHomeDir: homeA, workspaceRoot: projB }).map((s) => `${s.name}:${s.source}`),
      ).toEqual(['globalOnly:home', 'projBOnly:project']);

      // homeB has no global disable for sharedDisabledFlag and has not approved projB yet
      expect(loadLocalMcpServers({ osmatHomeDir: homeB, workspaceRoot: projB })).toEqual([]);
      approveProjectMcpConfig(projB, homeB);
      expect(
        loadLocalMcpServers({ osmatHomeDir: homeB, workspaceRoot: projB }).map((s) => `${s.name}:${s.source}`),
      ).toEqual(['sharedDisabledFlag:project', 'projBOnly:project']);

      // 7. Re-enabling global server in homeA restores it immediately from home
      writeFileSync(
        join(homeA, 'mcp.json'),
        JSON.stringify({
          mcpServers: {
            sharedDisabledFlag: { url: mock.url, headers: { 'x-src': 'global-reenabled' } },
            sharedEnabledFalse: { url: mock.url, headers: { 'x-src': 'global' }, enabled: false },
            globalOnly: { url: mock.url, headers: { 'x-src': 'global' } },
          },
        }),
        'utf8',
      );
      const afterReenable = loadLocalMcpServers({ osmatHomeDir: homeA, workspaceRoot: projA });
      expect(afterReenable.map((s) => `${s.name}:${s.source}:${s.headers?.['x-src']}`)).toEqual([
        'sharedDisabledFlag:home:global-reenabled',
        'globalOnly:home:global',
        'projAOnly:project:projA',
      ]);

      // 8. Disabling a workspace-only server clears it and tears down its pooled HTTP session
      const projAOnlyCfg = afterReenable.find((s) => s.name === 'projAOnly')!;
      const pooledRes = await invokeLocalMcpServer(projAOnlyCfg, 'tools/list', {}, { pooled: true });
      expect(pooledRes.ok).toBe(true);
      expect(getLocalMcpPoolStats().httpCount).toBeGreaterThanOrEqual(1);
      const deletedBefore = mock.deletedSessions.length;

      writeFileSync(
        join(projA, '.Osmat', 'mcp.json'),
        JSON.stringify({
          mcpServers: {
            sharedDisabledFlag: { url: mock.url, headers: { 'x-src': 'projA' } },
            sharedEnabledFalse: { url: mock.url, headers: { 'x-src': 'projA' } },
            projAOnly: { url: mock.url, headers: { 'x-src': 'projA' }, disabled: true },
          },
        }),
        'utf8',
      );
      approveProjectMcpConfig(projA, homeA);
      const afterWsDisable = loadLocalMcpServers({ osmatHomeDir: homeA, workspaceRoot: projA });
      expect(afterWsDisable.map((s) => s.name)).toEqual(['sharedDisabledFlag', 'globalOnly']);
      expect(getLocalMcpPoolStats().httpCount).toBe(0);
      await new Promise((r) => setTimeout(r, 50));
      expect(mock.deletedSessions.length).toBeGreaterThan(deletedBefore);

      // 9. OSMAT_MCP_CONFIG env override behaves consistently with global layer
      const envCfgPath = join(root, 'env-mcp.json');
      writeFileSync(
        envCfgPath,
        JSON.stringify({
          mcpServers: {
            sharedDisabledFlag: { url: mock.url, disabled: true },
            envActive: { url: mock.url },
          },
        }),
        'utf8',
      );
      process.env.OSMAT_MCP_CONFIG = envCfgPath;
      revokeProjectMcpConfig(projB, homeB);

      const envBeforeDefault = await probeLocalMcpServersStatus({ osmatHomeDir: homeB, workspaceRoot: projB });
      expect(envBeforeDefault.servers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'envActive', scope: 'global', source: 'env', status: 'connected' }),
          expect.objectContaining({ name: 'sharedDisabledFlag', scope: 'global', source: 'env', status: 'disabled' }),
          expect.objectContaining({ name: 'projBOnly', scope: 'workspace', source: 'project', status: 'unapproved' }),
        ]),
      );

      const envBeforeOverride = await probeLocalMcpServersStatus({
        osmatHomeDir: homeB,
        workspaceRoot: projB,
        allowProjectOverride: true,
      });
      expect(envBeforeOverride.servers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'sharedDisabledFlag', scope: 'workspace', source: 'project', status: 'unapproved' }),
        ]),
      );

      approveProjectMcpConfig(projB, homeB);
      expect(
        loadLocalMcpServers({ osmatHomeDir: homeB, workspaceRoot: projB }).map((s) => `${s.name}:${s.source}`),
      ).toEqual(['envActive:env', 'projBOnly:project']);
      expect(
        loadLocalMcpServers({
          osmatHomeDir: homeB,
          workspaceRoot: projB,
          allowProjectOverride: true,
        }).map((s) => `${s.name}:${s.source}`),
      ).toEqual(['envActive:env', 'sharedDisabledFlag:project', 'projBOnly:project']);
    } finally {
      if (prevEnvMcp === undefined) delete process.env.OSMAT_MCP_CONFIG;
      else process.env.OSMAT_MCP_CONFIG = prevEnvMcp;
      await mock.close();
    }
  });
});
