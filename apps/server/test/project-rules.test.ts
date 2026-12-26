import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AGENTS_MD_MAX_CHARS, truncateAgentsMdSmart } from '@osmat/harness';
import type { ProjectRulesSummary } from '@osmat/protocol';
import { bootstrapScopedAgentContext } from '../src/context-bootstrap.js';
import { createOsmatServer } from '../src/index.js';
import { resolveEnabledProjectRules } from '../src/rules-sync.js';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('project rules discovery, /v1/rules HTTP API, and prompt assembly', () => {
  it('discovers global, root, and modular workspace rules in deterministic order and excludes private memory', () => {
    const homeDir = makeTempDir('osmat-rules-home-');
    const wsDir = makeTempDir('osmat-rules-ws-');

    mkdirSync(join(homeDir, 'rules'), { recursive: true });
    mkdirSync(join(homeDir, 'memory'), { recursive: true });
    mkdirSync(join(wsDir, '.Osmat', 'rules'), { recursive: true });

    writeFileSync(join(homeDir, 'memory', 'MEMORY.md'), 'Private agent memory secret\n', 'utf8');
    writeFileSync(join(homeDir, 'memory', 'USER.md'), 'Private user profile secret\n', 'utf8');
    writeFileSync(join(homeDir, 'rules', 'MEMORY.md'), 'Should be ignored\n', 'utf8');
    writeFileSync(join(homeDir, 'rules', 'b-global.md'), 'Global rule B\n', 'utf8');
    writeFileSync(join(homeDir, 'rules', 'a-global.md'), 'Global rule A\n', 'utf8');
    writeFileSync(join(wsDir, 'AGENTS.md'), 'Root AGENTS guidance\n', 'utf8');
    writeFileSync(join(wsDir, 'CLAUDE.md'), 'Root CLAUDE guidance\n', 'utf8');
    writeFileSync(join(wsDir, '.Osmat', 'rules', 'z-api.md'), 'Workspace API rule\n', 'utf8');
    writeFileSync(join(wsDir, '.Osmat', 'rules', 'a-style.md'), 'Workspace style rule\n', 'utf8');

    const { content, summary } = resolveEnabledProjectRules(homeDir, wsDir);
    expect(summary.rules.map((r) => r.id)).toEqual([
      'global:a-global.md',
      'global:b-global.md',
      'workspace-root:AGENTS.md',
      'workspace-root:CLAUDE.md',
      'workspace:a-style.md',
      'workspace:z-api.md',
    ]);
    expect(summary.enabledCount).toBe(6);
    expect(summary.totalCount).toBe(6);
    expect(summary.truncated).toBe(false);
    expect(content).toBeDefined();
    expect(content).not.toContain('Private agent memory secret');
    expect(content).not.toContain('Private user profile secret');
    expect(content!.indexOf('Global rule A')).toBeLessThan(content!.indexOf('Root AGENTS guidance'));
    expect(content!.indexOf('Root AGENTS guidance')).toBeLessThan(content!.indexOf('Workspace style rule'));
  });

  it('supports GET/POST/PATCH/DELETE on /v1/rules, rejects unregistered paths & traversal with 400, and excludes toggled-off rules from prompt preview and ACP context', async () => {
    const dataDir = makeTempDir('osmat-rules-data-');
    const wsDir = makeTempDir('osmat-rules-ws-');
    const unregisteredWs = makeTempDir('osmat-rules-unreg-');

    writeFileSync(join(wsDir, 'AGENTS.md'), '# Repo Rules\nAlways keep files under 800 lines.\n', 'utf8');

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      skipAdbProbe: true,
    });
    const { url: base } = await srv.start(0, '127.0.0.1');

    try {
      // Reject unregistered workspace with HTTP 400
      const unregRes = await fetch(`${base}/v1/rules?workspacePath=${encodeURIComponent(unregisteredWs)}`);
      expect(unregRes.status).toBe(400);

      // GET registered workspace rules
      const getRes = await fetch(`${base}/v1/rules?workspacePath=${encodeURIComponent(wsDir)}`);
      expect(getRes.status).toBe(200);
      const getData = (await getRes.json()) as { ok: boolean } & ProjectRulesSummary;
      expect(getData.ok).toBe(true);
      expect(getData.rules).toHaveLength(1);
      expect(getData.rules[0]?.id).toBe('workspace-root:AGENTS.md');
      expect(getData.rules[0]?.enabled).toBe(true);

      // Reject path traversal & reserved memory file names with HTTP 400
      const travRes = await fetch(`${base}/v1/rules`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'workspace', name: '../escape.md', content: 'bad', workspacePath: wsDir }),
      });
      expect(travRes.status).toBe(400);

      const memRes = await fetch(`${base}/v1/rules`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'global', name: 'MEMORY.md', content: 'forbidden' }),
      });
      expect(memRes.status).toBe(400);

      // POST modular workspace rule
      const postRes = await fetch(`${base}/v1/rules`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope: 'workspace',
          name: 'api-contract',
          content: '# API Contract\nNever break backwards compatibility.\n',
          workspacePath: wsDir,
        }),
      });
      expect(postRes.status).toBe(200);
      const postData = (await postRes.json()) as { ok: boolean; rule?: { id: string } } & ProjectRulesSummary;
      expect(postData.ok).toBe(true);
      expect(postData.rule?.id).toBe('workspace:api-contract.md');
      expect(existsSync(join(wsDir, '.Osmat', 'rules', 'api-contract.md'))).toBe(true);

      // Compile prompt preview (session-scoped to test cache invalidation)
      const previewBefore = await fetch(`${base}/v1/prompt/compile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: 'rules-preview-sess', workspacePath: wsDir }),
      });
      expect(previewBefore.status).toBe(200);
      const beforeJson = (await previewBefore.json()) as {
        combinedText: string;
        fromCache: boolean;
        rulesSummary: ProjectRulesSummary;
      };
      expect(beforeJson.combinedText).toContain('Never break backwards compatibility.');
      expect(beforeJson.rulesSummary.enabledCount).toBe(2);

      // PATCH toggle off the modular rule
      const patchRes = await fetch(`${base}/v1/rules`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'workspace:api-contract.md',
          enabled: false,
          workspacePath: wsDir,
        }),
      });
      expect(patchRes.status).toBe(200);
      const patchData = (await patchRes.json()) as { ok: boolean } & ProjectRulesSummary;
      expect(patchData.enabledCount).toBe(1);

      // Prompt preview cache must be invalidated and toggled-off rule excluded
      const previewAfter = await fetch(`${base}/v1/prompt/compile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: 'rules-preview-sess', workspacePath: wsDir }),
      });
      expect(previewAfter.status).toBe(200);
      const afterJson = (await previewAfter.json()) as {
        combinedText: string;
        fromCache: boolean;
        rulesSummary: ProjectRulesSummary;
      };
      expect(afterJson.fromCache).toBe(false);
      expect(afterJson.combinedText).not.toContain('Never break backwards compatibility.');
      expect(afterJson.combinedText).toContain('Always keep files under 800 lines.');
      expect(afterJson.rulesSummary.enabledCount).toBe(1);

      // Scoped ACP/live context also excludes toggled-off rule
      const scoped = bootstrapScopedAgentContext({ osmatHomeDir: dataDir, workspaceDir: wsDir });
      const refreshed = scoped.refreshWorkspaceContext(wsDir);
      expect(refreshed.agentsMdContent).toContain('Always keep files under 800 lines.');
      expect(refreshed.agentsMdContent).not.toContain('Never break backwards compatibility.');

      // PATCH content update writes atomically
      const editRes = await fetch(`${base}/v1/rules`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'workspace:api-contract.md',
          content: '# Updated Contract\nUse strict JSON schemas.\n',
          workspacePath: wsDir,
        }),
      });
      expect(editRes.status).toBe(200);
      expect(readFileSync(join(wsDir, '.Osmat', 'rules', 'api-contract.md'), 'utf8')).toContain('Use strict JSON schemas.');

      // DELETE modular rule
      const delRes = await fetch(`${base}/v1/rules`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'workspace:api-contract.md', workspacePath: wsDir }),
      });
      expect(delRes.status).toBe(200);
      expect(existsSync(join(wsDir, '.Osmat', 'rules', 'api-contract.md'))).toBe(false);
    } finally {
      await srv.close();
    }
  });

  it('reports exact character count, truncation flag, and omitted headings over 24,000 chars', () => {
    const homeDir = makeTempDir('osmat-rules-trunc-home-');
    const wsDir = makeTempDir('osmat-rules-trunc-ws-');
    const bigBody = [
      '# Top Guidelines',
      'A'.repeat(18_000),
      '## Middle Security Checklist',
      'B'.repeat(4_000),
      '## Tail Notes',
      'C'.repeat(6_000),
    ].join('\n');
    writeFileSync(join(wsDir, 'AGENTS.md'), bigBody, 'utf8');

    const resolved = resolveEnabledProjectRules(homeDir, wsDir);
    const expected = truncateAgentsMdSmart(bigBody, AGENTS_MD_MAX_CHARS);
    expect(resolved.summary.maxChars).toBe(24_000);
    expect(resolved.summary.totalChars).toBe(bigBody.trim().length);
    expect(resolved.summary.truncated).toBe(true);
    expect(resolved.summary.omittedHeadings).toEqual(expected.omittedHeadings);
    expect(resolved.summary.omittedHeadings).toContain('## Middle Security Checklist');
  });
});
