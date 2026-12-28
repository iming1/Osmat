/**
 * Regression tests for parallel runtime setup waterfalls, omo-dag discovery reuse,
 * and bounded-concurrency async disk skill scanning with snapshot reuse.
 * Author: Tanner
 */
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WireStreamFn } from '@osmat/harness';

const testHooks = vi.hoisted(() => ({
  fsCounts: {
    realpath: 0,
    readdir: 0,
    stat: 0,
    readFile: 0,
  },
  computeSigAsyncHook: null as null | ((skillsDir: string) => Promise<void>),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    realpath: ((...args: Parameters<typeof actual.realpath>) => {
      testHooks.fsCounts.realpath += 1;
      return actual.realpath(...args);
    }) as typeof actual.realpath,
    readdir: ((...args: Parameters<typeof actual.readdir>) => {
      testHooks.fsCounts.readdir += 1;
      return actual.readdir(...args);
    }) as typeof actual.readdir,
    stat: ((...args: Parameters<typeof actual.stat>) => {
      testHooks.fsCounts.stat += 1;
      return actual.stat(...args);
    }) as typeof actual.stat,
    readFile: ((...args: Parameters<typeof actual.readFile>) => {
      testHooks.fsCounts.readFile += 1;
      return actual.readFile(...args);
    }) as typeof actual.readFile,
  };
});

vi.mock('../src/osmat-home.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/osmat-home.js')>();
  return {
    ...actual,
    computeDiskSkillsSignatureAsync: async (
      ...args: Parameters<typeof actual.computeDiskSkillsSignatureAsync>
    ) => {
      if (testHooks.computeSigAsyncHook) {
        await testHooks.computeSigAsyncHook(args[0]);
      }
      return actual.computeDiskSkillsSignatureAsync(...args);
    },
  };
});

import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import {
  computeDiskSkillsSignature,
  computeDiskSkillsSignatureAsync,
  loadDiskSkillsFromOsmatHome,
  loadDiskSkillsFromOsmatHomeAsync,
  type DiskSkillScanSnapshot,
} from '../src/osmat-home.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

function resetFsCounts(): void {
  testHooks.fsCounts.realpath = 0;
  testHooks.fsCounts.readdir = 0;
  testHooks.fsCounts.stat = 0;
  testHooks.fsCounts.readFile = 0;
}

function createConcurrencyBarrier(expectedParties: number, timeoutMs = 1_500) {
  let arrived = 0;
  let releaseAll!: () => void;
  let rejectAll!: (err: Error) => void;
  const done = new Promise<void>((resolve, reject) => {
    releaseAll = resolve;
    rejectAll = reject;
  });
  const timer = setTimeout(() => {
    rejectAll(
      new Error(
        `Concurrency barrier timed out: only ${arrived}/${expectedParties} stages started concurrently`,
      ),
    );
  }, timeoutMs);
  done.catch(() => undefined);

  return {
    arrive: async (): Promise<void> => {
      arrived += 1;
      if (arrived >= expectedParties) {
        clearTimeout(timer);
        releaseAll();
      }
      await done;
    },
    cleanup: () => clearTimeout(timer),
  };
}

const mockSingleTurnStream: WireStreamFn = async (request) => {
  request.onEvent?.({ type: 'text_delta', delta: 'ok' });
  return {
    ok: true,
    text: 'ok',
    thinking: '',
    toolCalls: [],
    stopReason: 'end_turn',
    usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
  } as unknown as Awaited<ReturnType<WireStreamFn>>;
};

function writeSkill(dir: string, filename: string, id: string, body: string): string {
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, filename);
  writeFileSync(
    filePath,
    `---\nid: ${id}\nname: Skill ${id}\ncategory: custom\nsummary: Summary ${id}\n---\n${body}\n`,
    'utf8',
  );
  return filePath;
}

describe('Parallel runtime setup & bounded-concurrency disk skill scan', () => {
  const servers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];

  beforeEach(() => {
    resetFsCounts();
    testHooks.computeSigAsyncHook = null;
  });

  afterEach(async () => {
    testHooks.computeSigAsyncHook = null;
    while (servers.length > 0) await servers.pop()!.shutdown();
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('runs model resolution, host capability probing, and workspace skill loading concurrently in POST /v1/prompt/compile', async () => {
    const dataDir = makeTempDir('osmat-compile-par-data-');
    const wsDir = makeTempDir('osmat-compile-par-ws-');
    const projectSkillsDir = join(wsDir, '.Osmat', 'skills');
    writeSkill(projectSkillsDir, 'proj-alpha.md', 'proj-alpha', 'Project alpha playbook');

    const barrier = createConcurrencyBarrier(3);
    let discoveryCalls = 0;

    const stubFetch: typeof fetch = (async () => {
      discoveryCalls += 1;
      await barrier.arrive();
      return new Response(
        JSON.stringify({
          data: [{ id: 'anthropic/claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }],
        }),
        { status: 200, headers: JSON_HEADERS },
      );
    }) as typeof fetch;

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      magpieUrl: 'http://127.0.0.1:3425',
      autoStartRunner: false,
      skipAdbProbe: false,
      adbRunner: async () => {
        await barrier.arrive();
        return 'List of devices attached\n';
      },
      fetchImpl: stubFetch,
    });
    srv.magpieLifecycle.install({ enabled: true });
    servers.push(srv);

    testHooks.computeSigAsyncHook = async (dir) => {
      if (dir === projectSkillsDir) {
        await barrier.arrive();
      }
    };

    try {
      const { url } = await srv.start(0, '127.0.0.1');
      const res = await fetch(`${url}/v1/prompt/compile`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          prompt: 'Verify parallel setup',
          modelId: 'anthropic/claude-sonnet-4-6',
        }),
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as { ok: boolean; prompt?: { systemPrompt?: string } };
      expect(json.ok).toBe(true);
      expect(discoveryCalls).toBe(1);
    } finally {
      barrier.cleanup();
    }
  });

  it('overlaps model resolution, host probing, and skill loading in POST /v1/runs/stream and reuses discovery for omo-dag', async () => {
    const dataDir = makeTempDir('osmat-stream-par-data-');
    const wsDir = makeTempDir('osmat-stream-par-ws-');
    const projectSkillsDir = join(wsDir, '.Osmat', 'skills');
    writeSkill(projectSkillsDir, 'proj-beta.md', 'proj-beta', 'Project beta playbook');

    const barrier = createConcurrencyBarrier(3);
    let discoveryCalls = 0;

    const stubFetch: typeof fetch = (async () => {
      discoveryCalls += 1;
      await barrier.arrive();
      return new Response(
        JSON.stringify({
          data: [
            { id: 'anthropic/claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
            { id: 'openai/gpt-5-mini', name: 'GPT-5 Mini' },
          ],
        }),
        { status: 200, headers: JSON_HEADERS },
      );
    }) as typeof fetch;

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      magpieUrl: 'http://127.0.0.1:3425',
      autoStartRunner: false,
      skipAdbProbe: false,
      adbRunner: async () => {
        await barrier.arrive();
        return 'List of devices attached\n';
      },
      fetchImpl: stubFetch,
      streamTurnOverride: mockSingleTurnStream,
    });
    servers.push(srv);
    srv.productStore.updateSettings({ upstreamBaseUrl: 'http://127.0.0.1:3425' });

    testHooks.computeSigAsyncHook = async (dir) => {
      if (dir === projectSkillsDir) {
        await barrier.arrive();
      }
    };

    try {
      const { url } = await srv.start(0, '127.0.0.1');
      const res = await fetch(`${url}/v1/runs/stream`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          prompt: 'Run a quick check in omo-dag mode',
          modelId: 'anthropic/claude-sonnet-4-6',
          harnessMode: 'omo-dag',
        }),
      });
      expect(res.status).toBe(200);
      const sseBody = await res.text();
      expect(sseBody).toContain('"type":"run_done"');
      expect(sseBody).toContain('"assignedModel":"openai/gpt-5-mini"');
      // Must perform at most one live model discovery call (reused for omo-dag availableModels)
      expect(discoveryCalls).toBe(1);
    } finally {
      barrier.cleanup();
    }
  });

  it('reuses pre-discovered models for omo-dag when no modelId is specified', async () => {
    const dataDir = makeTempDir('osmat-stream-predisc-data-');
    const wsDir = makeTempDir('osmat-stream-predisc-ws-');
    let discoveryCalls = 0;

    const stubFetch: typeof fetch = (async () => {
      discoveryCalls += 1;
      return new Response(
        JSON.stringify({
          data: [
            { id: 'anthropic/claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
            { id: 'openai/gpt-5-mini', name: 'GPT-5 Mini' },
          ],
        }),
        { status: 200, headers: JSON_HEADERS },
      );
    }) as typeof fetch;

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      magpieUrl: 'http://127.0.0.1:3425',
      autoStartRunner: false,
      skipAdbProbe: true,
      fetchImpl: stubFetch,
      streamTurnOverride: mockSingleTurnStream,
    });
    servers.push(srv);
    srv.productStore.updateSettings({ defaultModelId: '', upstreamBaseUrl: 'http://127.0.0.1:3425' });

    const { url } = await srv.start(0, '127.0.0.1');
    const res = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        prompt: 'Auto-discover model for omo-dag',
        harnessMode: 'omo-dag',
      }),
    });
    expect(res.status).toBe(200);
    const sseBody = await res.text();
    expect(sseBody).toContain('"type":"run_done"');
    expect(sseBody).toContain('"assignedModel":"openai/gpt-5-mini"');
    expect(discoveryCalls).toBe(1);
  });

  it('preserves exact signature, ordering, symlink rejection, 256 KiB cap, and duplicate-ID precedence while cutting cold FS calls to 3N + 2', async () => {
    const root = makeTempDir('osmat-scan-parity-');
    const skillsDir = join(root, 'skills');
    const outsideDir = join(root, 'outside');
    mkdirSync(skillsDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    // Create 20 mixed flat & nested valid skills
    const validCount = 20;
    for (let i = 0; i < validCount; i += 1) {
      const slug = `skill-${String(i).padStart(2, '0')}`;
      if (i % 2 === 0) {
        writeSkill(skillsDir, `${slug}.md`, slug, `Flat body ${i}`);
      } else {
        writeSkill(join(skillsDir, slug), 'SKILL.md', slug, `Nested body ${i}`);
      }
    }

    // Duplicate-ID precedence: 'dup-a.md' sorts before 'dup-b.md', both declare id: 'dup-id'
    writeSkill(skillsDir, 'dup-a.md', 'dup-id', 'FIRST_WINS');
    writeSkill(skillsDir, 'dup-b.md', 'dup-id', 'SECOND_IGNORED');

    // Ignored files: README.md, dotfile, empty file, oversized (> 256 KiB) file
    writeFileSync(join(skillsDir, 'README.md'), '# Readme\nIgnored\n', 'utf8');
    writeFileSync(join(skillsDir, '.hidden.md'), '---\nid: hidden\n---\nHidden\n', 'utf8');
    writeFileSync(join(skillsDir, 'empty.md'), '', 'utf8');
    writeFileSync(join(skillsDir, 'huge.md'), 'x'.repeat(256 * 1024 + 10), 'utf8');

    // Symlink escape attempts: top-level symlink and nested SKILL.md symlink pointing outside skillsDir
    const outsideSkill = writeSkill(outsideDir, 'escaped.md', 'escaped', 'ESCAPED_SECRET');
    symlinkSync(outsideSkill, join(skillsDir, 'symlink-flat.md'));
    mkdirSync(join(skillsDir, 'nested-escape'), { recursive: true });
    symlinkSync(outsideSkill, join(skillsDir, 'nested-escape', 'SKILL.md'));

    // 1. Exact parity with synchronous implementation
    const syncSig = computeDiskSkillsSignature(skillsDir);
    const syncSkills = loadDiskSkillsFromOsmatHome(skillsDir, 'global');

    let snapshot: DiskSkillScanSnapshot | null = null;
    const asyncSig = await computeDiskSkillsSignatureAsync(skillsDir, {
      onSnapshot: (s) => {
        snapshot = s;
      },
    });
    const asyncSkills = await loadDiskSkillsFromOsmatHomeAsync(skillsDir, 'global', { snapshot });

    expect(asyncSig).toBe(syncSig);
    expect(asyncSkills.map((s) => s.id)).toEqual(syncSkills.map((s) => s.id));
    expect(asyncSkills.map((s) => s.directory)).toEqual(syncSkills.map((s) => s.directory));
    expect(asyncSkills.find((s) => s.id === 'dup-id')?.content).toBe('FIRST_WINS');
    expect(asyncSkills.some((s) => s.id === 'escaped')).toBe(false);
    expect(asyncSkills.some((s) => s.id === 'hidden')).toBe(false);
    expect(asyncSkills.some((s) => s.id === 'huge')).toBe(false);
    expect(asyncSkills.some((s) => s.id === 'empty')).toBe(false);

    // 2. Verify exact 3N + 2 FS syscall count on a clean N-skill directory with snapshot reuse
    const cleanDir = join(root, 'clean-skills');
    const N = 25;
    for (let i = 0; i < N; i += 1) {
      const slug = `clean-${String(i).padStart(2, '0')}`;
      writeSkill(cleanDir, `${slug}.md`, slug, `Clean body ${i}`);
    }

    resetFsCounts();
    let cleanSnap: DiskSkillScanSnapshot | null = null;
    const cleanSig = await computeDiskSkillsSignatureAsync(cleanDir, {
      onSnapshot: (s) => {
        cleanSnap = s;
      },
    });
    const loadedClean = await loadDiskSkillsFromOsmatHomeAsync(cleanDir, 'global', { snapshot: cleanSnap });
    expect(cleanSig).not.toBe('empty');
    expect(loadedClean).toHaveLength(N);

    const totalFsCalls =
      testHooks.fsCounts.realpath +
      testHooks.fsCounts.readdir +
      testHooks.fsCounts.stat +
      testHooks.fsCounts.readFile;
    expect(testHooks.fsCounts.realpath).toBe(N + 1);
    expect(testHooks.fsCounts.readdir).toBe(1);
    expect(testHooks.fsCounts.stat).toBe(N);
    expect(testHooks.fsCounts.readFile).toBe(N);
    expect(totalFsCalls).toBe(3 * N + 2);
  });
});
