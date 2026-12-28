/**
 * Regression tests for config backup restore hardening:
 * 1. Legacy single-endpoint preservation (`replace` / `merge`) and rollback on write failure
 * 2. Partial `settings` merge preservation and AgentHub origin-change secret clearing
 * 3. MCP server URL embedded credentials round-trip (raw & redacted) with strict non-MCP URLs
 * 4. Uppercase `.MD` slash command deduplication, canonical cleanup, and rollback
 * Author: Tanner
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadDiskSlashCommandsAsync } from '../src/command-sync.js';
import {
  buildConfigBackupBundle,
  OSMAT_BACKUP_SCHEMA,
  OSMAT_BACKUP_SCHEMA_VERSION,
  previewOrApplyConfigRestore,
  REDACTED_SECRET_PLACEHOLDER,
  validateConfigBackupBundle,
} from '../src/config-backup.js';
import { ProductStore } from '../src/product-store.js';
import { writeAtomicUtf8Sync } from '../src/product-store-io.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeStore(dataDir: string): ProductStore {
  return new ProductStore({ dataDir });
}

function makeMinimalBundle(overrides: {
  settings?: Record<string, unknown>;
  mcpServers?: Record<string, unknown>;
  commands?: unknown[];
  uiPreferences?: Record<string, unknown>;
  secretsIncluded?: boolean;
} = {}): Record<string, unknown> {
  return {
    $schema: OSMAT_BACKUP_SCHEMA,
    schemaVersion: OSMAT_BACKUP_SCHEMA_VERSION,
    exportedAt: '2026-12-26T00:00:00.000Z',
    serverVersion: '2.11.7',
    secretsIncluded: overrides.secretsIncluded ?? false,
    settings: overrides.settings ?? {},
    ...(overrides.mcpServers !== undefined ? { mcpServers: overrides.mcpServers } : {}),
    ...(overrides.commands !== undefined ? { commands: overrides.commands } : {}),
    ...(overrides.uiPreferences !== undefined ? { uiPreferences: overrides.uiPreferences } : {}),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('config backup restore hardening', () => {
  it('preserves single-endpoint LLM settings in replace mode, clears redacted keys, and clears all providers on empty bundle', async () => {
    const dataDir = makeTempDir('osmat-single-replace-');
    const store = makeStore(dataDir);
    store.updateSettings({
      modelProfilePatches: [
        {
          id: 'prof_a',
          name: 'Profile A',
          presetId: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          apiKey: 'sk-old-a',
          defaultModelId: 'gpt-4o',
        },
        {
          id: 'prof_b',
          name: 'Profile B',
          presetId: 'anthropic',
          baseUrl: 'https://api.anthropic.com',
          apiKey: 'sk-old-b',
          defaultModelId: 'claude-sonnet-4-6',
        },
      ],
      activeModelProfileId: 'prof_a',
    });
    await store.flush();

    const ctx = { productStore: store, serverVersion: '2.11.7', osmatHomeDir: dataDir };

    // 1) Single-endpoint bundle with raw API key in replace mode
    const rawSingleBundle = makeMinimalBundle({
      secretsIncluded: true,
      settings: {
        upstreamBaseUrl: 'https://legacy.example.test/v1',
        upstreamApiKey: 'sk-legacy-live-9999',
        defaultModelId: 'legacy-gpt-5',
        modelProfiles: [],
      },
    });
    const dryRes = await previewOrApplyConfigRestore(ctx, rawSingleBundle, { dryRun: true, mode: 'replace' });
    expect(dryRes.ok).toBe(true);
    if (!dryRes.ok) return;
    expect(dryRes.preview.summary.settingsChangedFields).toContain('upstreamBaseUrl');
    expect(dryRes.preview.summary.settingsChangedFields).toContain('defaultModelId');
    expect(dryRes.preview.summary.modelProfiles.added).toBe(1);
    expect(dryRes.preview.summary.modelProfiles.removed).toBe(2);

    const applyRes = await previewOrApplyConfigRestore(ctx, rawSingleBundle, { dryRun: false, mode: 'replace' });
    expect(applyRes.ok).toBe(true);
    const afterRaw = store.getSettings();
    expect(afterRaw.upstreamBaseUrl).toBe('https://legacy.example.test/v1');
    expect(afterRaw.upstreamApiKey).toBe('sk-legacy-live-9999');
    expect(afterRaw.defaultModelId).toBe('legacy-gpt-5');
    expect(afterRaw.modelProfiles).toHaveLength(1);

    // 2) Single-endpoint bundle with redacted API key in replace mode clears key with warning
    const redactedSingleBundle = makeMinimalBundle({
      secretsIncluded: false,
      settings: {
        upstreamBaseUrl: 'https://legacy.example.test/v1',
        upstreamApiKey: REDACTED_SECRET_PLACEHOLDER,
        defaultModelId: 'legacy-gpt-5-mini',
        modelProfiles: [],
      },
    });
    const redactedRes = await previewOrApplyConfigRestore(ctx, redactedSingleBundle, { dryRun: false, mode: 'replace' });
    expect(redactedRes.ok).toBe(true);
    if (!redactedRes.ok) return;
    expect(redactedRes.preview.warnings.some((w) => w.code === 'REDACTED_PROFILE_KEY_CLEARED')).toBe(true);
    const afterRedacted = store.getSettings();
    expect(afterRedacted.upstreamBaseUrl).toBe('https://legacy.example.test/v1');
    expect(afterRedacted.upstreamApiKey).toBe('');
    expect(afterRedacted.defaultModelId).toBe('legacy-gpt-5-mini');

    // 3) Empty replace bundle clears all profiles and scalar endpoint fields
    const emptyBundle = makeMinimalBundle({
      settings: {
        upstreamBaseUrl: '',
        upstreamApiKey: '',
        defaultModelId: '',
        modelProfiles: [],
      },
    });
    const clearRes = await previewOrApplyConfigRestore(ctx, emptyBundle, { dryRun: false, mode: 'replace' });
    expect(clearRes.ok).toBe(true);
    const afterClear = store.getSettings();
    expect(afterClear.modelProfiles).toHaveLength(0);
    expect(afterClear.activeModelProfileId).toBe('');
    expect(afterClear.upstreamBaseUrl).toBe('');
    expect(afterClear.upstreamApiKey).toBe('');
    expect(afterClear.defaultModelId).toBe('');
  });

  it('preserves single-endpoint settings in merge mode with origin-safe key handling and keeps extra profiles', async () => {
    const dataDir = makeTempDir('osmat-single-merge-');
    const store = makeStore(dataDir);
    store.updateSettings({
      modelProfilePatches: [
        {
          id: 'prof_primary',
          name: 'Primary',
          presetId: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          apiKey: 'sk-local-openai-key',
          defaultModelId: 'gpt-4o',
        },
        {
          id: 'prof_secondary',
          name: 'Secondary',
          presetId: 'anthropic',
          baseUrl: 'https://api.anthropic.com',
          apiKey: 'sk-local-anthropic-key',
          defaultModelId: 'claude-sonnet-4-6',
        },
      ],
      activeModelProfileId: 'prof_primary',
    });
    await store.flush();

    const ctx = { productStore: store, serverVersion: '2.11.7', osmatHomeDir: dataDir };

    // Same origin + redacted key preserves local key and keeps secondary profile
    const sameOriginBundle = makeMinimalBundle({
      settings: {
        upstreamBaseUrl: 'https://api.openai.com/v1',
        upstreamApiKey: REDACTED_SECRET_PLACEHOLDER,
        defaultModelId: 'gpt-5',
      },
    });
    const drySame = await previewOrApplyConfigRestore(ctx, sameOriginBundle, { dryRun: true, mode: 'merge' });
    expect(drySame.ok).toBe(true);
    if (!drySame.ok) return;
    expect(drySame.preview.summary.settingsChangedFields).toEqual(['defaultModelId']);

    const applySame = await previewOrApplyConfigRestore(ctx, sameOriginBundle, { dryRun: false, mode: 'merge' });
    expect(applySame.ok).toBe(true);
    const afterSame = store.getSettings();
    expect(afterSame.upstreamBaseUrl).toBe('https://api.openai.com/v1');
    expect(afterSame.upstreamApiKey).toBe('sk-local-openai-key');
    expect(afterSame.defaultModelId).toBe('gpt-5');
    expect(afterSame.modelProfiles?.map((p) => p.id)).toEqual(['prof_primary', 'prof_secondary']);

    // Different origin + redacted key clears key with origin-change warning
    const diffOriginBundle = makeMinimalBundle({
      settings: {
        upstreamBaseUrl: 'https://other-gateway.example.test/v1',
        upstreamApiKey: REDACTED_SECRET_PLACEHOLDER,
        defaultModelId: 'other-model',
      },
    });
    const applyDiff = await previewOrApplyConfigRestore(ctx, diffOriginBundle, { dryRun: false, mode: 'merge' });
    expect(applyDiff.ok).toBe(true);
    if (!applyDiff.ok) return;
    expect(applyDiff.preview.warnings.some((w) => w.code === 'PROFILE_ORIGIN_CHANGED_KEY_CLEARED')).toBe(true);
    const afterDiff = store.getSettings();
    expect(afterDiff.upstreamBaseUrl).toBe('https://other-gateway.example.test/v1');
    expect(afterDiff.upstreamApiKey).toBe('');
    expect(afterDiff.defaultModelId).toBe('other-model');
    expect(afterDiff.modelProfiles?.map((p) => p.id)).toEqual(['prof_primary', 'prof_secondary']);
  });

  it('rolls back legacy single-endpoint store cleanly on simulated writeFile failure', async () => {
    const dataDir = makeTempDir('osmat-legacy-rollback-');
    const store = makeStore(dataDir);
    // Simulate a legacy single-endpoint persisted settings object with empty modelProfiles
    const internalSettings = (store as unknown as { settings: Record<string, unknown> }).settings;
    internalSettings.modelProfiles = [];
    internalSettings.activeModelProfileId = '';
    internalSettings.upstreamBaseUrl = 'https://legacy-orig.example.test/v1';
    internalSettings.upstreamApiKey = 'sk-legacy-orig-secret';
    internalSettings.defaultModelId = 'legacy-orig-model';
    await store.flush();

    const incomingBundle = makeMinimalBundle({
      secretsIncluded: true,
      settings: {
        modelProfiles: [
          {
            id: 'prof_failed',
            name: 'Should Rollback',
            presetId: 'openai',
            baseUrl: 'https://failed.example.test/v1',
            apiKey: 'sk-failed-key',
            defaultModelId: 'failed-model',
          },
        ],
        activeModelProfileId: 'prof_failed',
      },
      mcpServers: {
        demo: { url: 'https://demo.example.test/mcp' },
      },
    });

    await expect(
      previewOrApplyConfigRestore(
        {
          productStore: store,
          serverVersion: '2.11.7',
          osmatHomeDir: dataDir,
          writeFile: () => {
            throw new Error('simulated disk full');
          },
        },
        incomingBundle,
        { dryRun: false, mode: 'replace' },
      ),
    ).rejects.toThrow('simulated disk full');

    const rolledBack = store.getSettings();
    expect(rolledBack.upstreamBaseUrl).toBe('https://legacy-orig.example.test/v1');
    expect(rolledBack.upstreamApiKey).toBe('sk-legacy-orig-secret');
    expect(rolledBack.defaultModelId).toBe('legacy-orig-model');
    expect(rolledBack.activeModelProfileId).not.toBe('prof_failed');
    expect(rolledBack.modelProfiles?.some((p) => p.id === 'prof_failed')).toBe(false);
  });

  it('preserves omitted settings in merge mode while clearing AgentHub secrets on explicit origin change', async () => {
    const dataDir = makeTempDir('osmat-partial-merge-');
    const store = makeStore(dataDir);
    store.updateSettings({
      startInstruction: 'Always keep local instruction.',
      agentHubBaseUrl: 'https://hub.example.test',
      agentHubToken: 'ah_live_secret_token',
      agentHubCfClientId: 'cf-client-123',
      agentHubCfClientSecret: 'cf-secret-xyz',
      sidebarPages: ['chat', 'settings'],
      smartPcActiveMute: true,
      notificationsEnabled: true,
    });
    await store.flush();

    const ctx = { productStore: store, serverVersion: '2.11.7', osmatHomeDir: dataDir };

    // Partial merge bundle only touches notificationsEnabled
    const partialBundle = makeMinimalBundle({
      settings: {
        notificationsEnabled: false,
      },
    });
    const dryPartial = await previewOrApplyConfigRestore(ctx, partialBundle, { dryRun: true, mode: 'merge' });
    expect(dryPartial.ok).toBe(true);
    if (!dryPartial.ok) return;
    expect(dryPartial.preview.summary.settingsChangedFields).toEqual(['notificationsEnabled']);

    const applyPartial = await previewOrApplyConfigRestore(ctx, partialBundle, { dryRun: false, mode: 'merge' });
    expect(applyPartial.ok).toBe(true);
    const afterPartial = store.getSettings();
    expect(afterPartial.notificationsEnabled).toBe(false);
    expect(afterPartial.startInstruction).toBe('Always keep local instruction.');
    expect(afterPartial.agentHubBaseUrl).toBe('https://hub.example.test');
    expect(afterPartial.agentHubToken).toBe('ah_live_secret_token');
    expect(afterPartial.agentHubCfClientId).toBe('cf-client-123');
    expect(afterPartial.agentHubCfClientSecret).toBe('cf-secret-xyz');
    expect(afterPartial.sidebarPages).toEqual(['chat', 'settings']);
    expect(afterPartial.smartPcActiveMute).toBe(true);

    // Explicit origin change on agentHubBaseUrl clears AgentHub secrets
    const originChangeBundle = makeMinimalBundle({
      settings: {
        agentHubBaseUrl: 'https://other-hub.example.test',
      },
    });
    const applyOriginChange = await previewOrApplyConfigRestore(ctx, originChangeBundle, { dryRun: false, mode: 'merge' });
    expect(applyOriginChange.ok).toBe(true);
    const afterOriginChange = store.getSettings();
    expect(afterOriginChange.agentHubBaseUrl).toBe('https://other-hub.example.test');
    expect(afterOriginChange.agentHubToken).toBe('');
    expect(afterOriginChange.agentHubCookie).toBe('');
    expect(afterOriginChange.agentHubCfClientId).toBe('');
    expect(afterOriginChange.agentHubCfClientSecret).toBe('');
    expect(afterOriginChange.startInstruction).toBe('Always keep local instruction.');
  });

  it('round-trips MCP URL embedded credentials while keeping port 3430 and non-MCP URLs strict', async () => {
    const dataDir = makeTempDir('osmat-mcp-cred-url-');
    const store = makeStore(dataDir);
    const mcpPath = join(dataDir, 'mcp.json');
    const authedUrl = 'https://alice:s3cr3t@mcp.example.test/sse';
    writeFileSync(
      mcpPath,
      JSON.stringify({ mcpServers: { authed: { url: authedUrl } } }, null, 2),
      'utf8',
    );

    const ctx = { productStore: store, serverVersion: '2.11.7', osmatHomeDir: dataDir };

    // 1) Redacted export -> merge restore preserves local embedded credentials
    const redactedExport = await buildConfigBackupBundle(ctx, { includeSecrets: false });
    expect(redactedExport.mcpServers.authed?.url).toBe(
      `https://${REDACTED_SECRET_PLACEHOLDER}:${REDACTED_SECRET_PLACEHOLDER}@mcp.example.test/sse`,
    );
    const mergeRes = await previewOrApplyConfigRestore(ctx, redactedExport, { dryRun: false, mode: 'merge' });
    expect(mergeRes.ok).toBe(true);
    const mergedMcp = JSON.parse(readFileSync(mcpPath, 'utf8')) as { mcpServers: Record<string, { url?: string }> };
    expect(mergedMcp.mcpServers.authed?.url).toBe(authedUrl);

    // 2) Raw export -> replace restore into clean dir restores raw embedded credentials
    const rawExport = await buildConfigBackupBundle(ctx, { includeSecrets: true });
    expect(rawExport.mcpServers.authed?.url).toBe(authedUrl);
    const targetDir = makeTempDir('osmat-mcp-cred-target-');
    const targetStore = makeStore(targetDir);
    const replaceRes = await previewOrApplyConfigRestore(
      { productStore: targetStore, serverVersion: '2.11.7', osmatHomeDir: targetDir },
      rawExport,
      { dryRun: false, mode: 'replace' },
    );
    expect(replaceRes.ok).toBe(true);
    const replacedMcp = JSON.parse(readFileSync(join(targetDir, 'mcp.json'), 'utf8')) as {
      mcpServers: Record<string, { url?: string }>;
    };
    expect(replacedMcp.mcpServers.authed?.url).toBe(authedUrl);

    // 3) MCP URL with credentials + forbidden port 3430 is still rejected
    const forbiddenPort = validateConfigBackupBundle(
      makeMinimalBundle({
        mcpServers: { badPort: { url: 'https://alice:s3cr3t@127.0.0.1:3430/mcp' } },
      }),
    );
    expect(forbiddenPort.ok).toBe(false);
    if (!forbiddenPort.ok) {
      expect(forbiddenPort.issues.some((i) => i.code === 'FORBIDDEN_CONTROL_PLANE_PORT')).toBe(true);
    }

    // 4) Non-MCP URLs with embedded credentials remain strictly rejected
    const badNonMcp = validateConfigBackupBundle(
      makeMinimalBundle({
        settings: {
          upstreamBaseUrl: 'https://alice:s3cr3t@api.openai.com/v1',
          agentHubBaseUrl: 'https://alice:s3cr3t@hub.example.test',
          modelProfiles: [
            {
              id: 'p1',
              name: 'P1',
              presetId: 'openai',
              baseUrl: 'https://alice:s3cr3t@api.openai.com/v1',
              apiKey: '',
              defaultModelId: 'gpt-4o',
            },
          ],
        },
        uiPreferences: {
          notifications: {
            ntfyServer: 'https://alice:s3cr3t@ntfy.example.test',
          },
        },
      }),
    );
    expect(badNonMcp.ok).toBe(false);
    if (!badNonMcp.ok) {
      const credPaths = badNonMcp.issues.filter((i) => i.code === 'INVALID_URL_CREDENTIALS').map((i) => i.path);
      expect(credPaths).toEqual(
        expect.arrayContaining([
          'settings.upstreamBaseUrl',
          'settings.agentHubBaseUrl',
          'settings.modelProfiles[0].baseUrl',
          'uiPreferences.notifications.ntfyServer',
        ]),
      );
    }
  });

  it('deduplicates uppercase .MD slash commands, cleans non-canonical siblings, and rolls back on failure', async () => {
    const dataDir = makeTempDir('osmat-cmd-case-');
    const commandsDir = join(dataDir, 'commands');
    mkdirSync(commandsDir, { recursive: true });
    const upperPath = join(commandsDir, 'deploy.MD');
    const origUpperContent = '---\ndescription: Uppercase deploy\n---\nRun old deploy\n';
    writeFileSync(upperPath, origUpperContent, 'utf8');

    // 1) loadDiskSlashCommandsAsync prefers canonical lowercase deploy.md when both exist
    const lowerPath = join(commandsDir, 'deploy.md');
    writeFileSync(lowerPath, '---\ndescription: Canonical deploy\n---\nRun canonical deploy\n', 'utf8');
    const loadedBoth = await loadDiskSlashCommandsAsync(commandsDir, 'global');
    expect(loadedBoth).toHaveLength(1);
    expect(loadedBoth[0]?.id).toBe('deploy');
    expect(loadedBoth[0]?.description).toBe('Canonical deploy');

    // Remove lowercase so only deploy.MD remains
    rmSync(lowerPath, { force: true });
    writeFileSync(upperPath, origUpperContent, 'utf8');

    const store = makeStore(dataDir);
    const ctx = { productStore: store, serverVersion: '2.11.7', osmatHomeDir: dataDir };

    // 2) Simulated failure during command write rolls back deploy.MD cleanly
    const failingBundle = makeMinimalBundle({
      commands: [
        { id: 'deploy', description: 'Updated deploy', body: 'Run updated deploy' },
        { id: 'second', description: 'Second cmd', body: 'Triggers failure' },
      ],
    });
    let cmdWriteCount = 0;
    await expect(
      previewOrApplyConfigRestore(
        {
          ...ctx,
          writeFile: (filePath, content, restrictMode) => {
            if (filePath.endsWith('.md')) {
              cmdWriteCount += 1;
              if (cmdWriteCount === 2) throw new Error('simulated second command failure');
            }
            writeAtomicUtf8Sync(filePath, content, restrictMode);
          },
        },
        failingBundle,
        { dryRun: false, mode: 'merge' },
      ),
    ).rejects.toThrow('simulated second command failure');

    expect(existsSync(upperPath)).toBe(true);
    expect(readFileSync(upperPath, 'utf8')).toBe(origUpperContent);
    expect(readdirSync(commandsDir)).toEqual(['deploy.MD']);

    // 3) Successful restore writes canonical deploy.md, removes deploy.MD, and re-exports cleanly
    const updateBundle = makeMinimalBundle({
      commands: [
        { id: 'deploy', description: 'Updated deploy', body: 'Run updated deploy' },
      ],
    });
    const okRes = await previewOrApplyConfigRestore(ctx, updateBundle, { dryRun: false, mode: 'merge' });
    expect(okRes.ok).toBe(true);
    expect(readdirSync(commandsDir)).toEqual(['deploy.md']);

    const reExported = await buildConfigBackupBundle(ctx, { includeSecrets: false });
    expect(reExported.commands.map((c) => c.id)).toEqual(['deploy']);
    const reValidated = validateConfigBackupBundle(reExported);
    expect(reValidated.ok).toBe(true);
  });

  it('rejects non-boolean and unknown settings.autoApprove leaves with bilingual diagnostics', () => {
    const invalid = validateConfigBackupBundle(
      makeMinimalBundle({
        settings: {
          autoApprove: {
            readOnlyFiles: true,
            workspaceEdits: 'false',
            safeShellCommands: 1,
            mcpTools: null,
            unknownToggle: true,
          },
        },
      }),
    );
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: 'INVALID_BOOLEAN', path: 'settings.autoApprove.workspaceEdits' }),
          expect.objectContaining({ code: 'INVALID_BOOLEAN', path: 'settings.autoApprove.safeShellCommands' }),
          expect.objectContaining({ code: 'INVALID_BOOLEAN', path: 'settings.autoApprove.mcpTools' }),
          expect.objectContaining({ code: 'UNKNOWN_AUTO_APPROVE_KEY', path: 'settings.autoApprove.unknownToggle' }),
        ]),
      );
      for (const issue of invalid.issues) {
        expect(issue.messageZh.length).toBeGreaterThan(0);
      }
    }

    const validPartial = validateConfigBackupBundle(
      makeMinimalBundle({
        settings: {
          autoApprove: {
            workspaceEdits: false,
          },
        },
      }),
    );
    expect(validPartial.ok).toBe(true);
    if (validPartial.ok) {
      expect(validPartial.bundle.settings.autoApprove).toEqual({
        readOnlyFiles: true,
        workspaceEdits: false,
        safeShellCommands: true,
        webAccess: true,
        mcpTools: true,
      });
    }
  });
});
