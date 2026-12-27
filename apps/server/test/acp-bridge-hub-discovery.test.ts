/**
 * Regression tests for ACP Plugin Bridge `readHubEndpoint()` PID liveness checks.
 * Verifies dead/invalid `local-hub-runtime.json` files are skipped without unlinking,
 * live candidates and `sameOrigin()` tokens are respected, and isolation/fallbacks hold.
 * Author: Tanner
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, describe, expect, it } from 'vitest';
import { buildOsmatAcpBridgeScript, writeLocalHubRuntimeFile } from '../src/osmat-acp-plugin-bridge.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Spawns a short-lived Node process and returns its exited (guaranteed dead) PID. */
async function getDeadPid(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    const pid = child.pid;
    child.once('error', reject);
    child.once('exit', () => {
      if (typeof pid === 'number' && pid > 0) {
        resolve(pid);
      } else {
        reject(new Error('Failed to capture exited child PID'));
      }
    });
  });
}

async function probeViaBridge(
  scriptPath: string,
  envOverrides: Record<string, string>,
): Promise<Record<string, unknown>> {
  const child = spawn(process.execPath, [scriptPath], {
    env: {
      ...process.env,
      OSMAT_HOME: '',
      OSMAT_DATA_DIR: '',
      OSMAT_LOCAL_HUB_URL: '',
      OSMAT_LOCAL_HUB_TOKEN: '',
      ...envOverrides,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const rl = createInterface({ input: child.stdout! });
  try {
    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for agenthub/probe')), 5000);
      rl.on('line', (line) => {
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (parsed.id === 1) {
            clearTimeout(timer);
            resolve(parsed);
          }
        } catch {
          /* ignore non-JSON lines */
        }
      });
      child.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'agenthub/probe', params: {} })}\n`);
    });
  } finally {
    rl.close();
    child.kill();
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('ACP Bridge Hub Discovery PID Liveness', () => {
  it('skips dead-PID runtime files, falls through to live candidate, rejects dead sameOrigin tokens, and preserves read-only discovery', async () => {
    const deadPid = await getDeadPid();
    const deadDir = makeTempDir('osmat-dead-dir-');
    const liveDir = makeTempDir('osmat-live-dir-');
    const isolatedDir = makeTempDir('osmat-isolated-dir-');
    const bridgeDir = makeTempDir('osmat-bridge-dir-');

    const seenTokens: Array<string | undefined> = [];
    const mockServer = createServer((req, res) => {
      if (req.url === '/v1/health') {
        seenTokens.push(typeof req.headers['x-osmat-token'] === 'string' ? req.headers['x-osmat-token'] : undefined);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, service: 'osmat-hub', version: '2.11.7' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const port = (mockServer.address() as { port: number }).port;
    const mockUrl = `http://127.0.0.1:${port}`;

    try {
      const deadFile = writeLocalHubRuntimeFile(deadDir, {
        url: 'http://127.0.0.1:1',
        pid: deadPid,
        version: '2.11.7',
        token: 'dead-hub-tok',
      })!;
      const liveFile = writeLocalHubRuntimeFile(liveDir, {
        url: mockUrl,
        pid: process.pid,
        version: '2.11.7',
        token: 'live-hub-tok',
      })!;

      const scriptPath = join(bridgeDir, 'index.mjs');
      writeFileSync(scriptPath, buildOsmatAcpBridgeScript('2.11.7', deadDir), 'utf8');

      // 1. Dead-PID first candidate (OSMAT_DATA_DIR) is skipped; live second candidate (OSMAT_HOME) is used.
      const fallthroughRes = await probeViaBridge(scriptPath, {
        OSMAT_DATA_DIR: deadDir,
        OSMAT_HOME: liveDir,
      });
      expect((fallthroughRes.result as { available?: boolean })?.available).toBe(true);
      expect(seenTokens.at(-1)).toBe('live-hub-tok');
      expect(existsSync(deadFile)).toBe(true);
      expect(existsSync(liveFile)).toBe(true);

      // 2. Dead-PID runtime file matching sameOrigin(OSMAT_LOCAL_HUB_URL, url) must NOT leak its stale token.
      writeLocalHubRuntimeFile(deadDir, {
        url: mockUrl,
        pid: deadPid,
        version: '2.11.7',
        token: 'stale-same-origin-tok',
      });
      const deadSameOriginRes = await probeViaBridge(scriptPath, {
        OSMAT_DATA_DIR: deadDir,
        OSMAT_LOCAL_HUB_URL: mockUrl,
      });
      expect((deadSameOriginRes.result as { available?: boolean })?.available).toBe(true);
      expect(seenTokens.at(-1)).toBeUndefined();
      expect(existsSync(deadFile)).toBe(true);

      // 3. Live-PID runtime file matching sameOrigin(OSMAT_LOCAL_HUB_URL, url) still attaches its token.
      const liveSameOriginRes = await probeViaBridge(scriptPath, {
        OSMAT_DATA_DIR: liveDir,
        OSMAT_LOCAL_HUB_URL: mockUrl,
      });
      expect((liveSameOriginRes.result as { available?: boolean })?.available).toBe(true);
      expect(seenTokens.at(-1)).toBe('live-hub-tok');

      // 4. Explicit OSMAT_LOCAL_HUB_URL + OSMAT_LOCAL_HUB_TOKEN precedence is preserved over dead/live files.
      const envPrecedenceRes = await probeViaBridge(scriptPath, {
        OSMAT_DATA_DIR: deadDir,
        OSMAT_LOCAL_HUB_URL: mockUrl,
        OSMAT_LOCAL_HUB_TOKEN: 'explicit-env-tok',
      });
      expect((envPrecedenceRes.result as { available?: boolean })?.available).toBe(true);
      expect(seenTokens.at(-1)).toBe('explicit-env-tok');

      // 5. Missing/non-positive/non-integer PID in explicit OSMAT_DATA_DIR is skipped and preserves isolation.
      for (const badPayload of [
        { url: mockUrl, version: '2.11.7', token: 'no-pid' },
        { url: mockUrl, pid: 0, version: '2.11.7', token: 'zero-pid' },
        { url: mockUrl, pid: -5, version: '2.11.7', token: 'neg-pid' },
        { url: mockUrl, pid: 12.5, version: '2.11.7', token: 'float-pid' },
        { url: mockUrl, pid: String(process.pid), version: '2.11.7', token: 'str-pid' },
      ]) {
        writeFileSync(join(isolatedDir, 'local-hub-runtime.json'), JSON.stringify(badPayload), 'utf8');
        const isolatedRes = await probeViaBridge(scriptPath, {
          OSMAT_DATA_DIR: isolatedDir,
        });
        expect(isolatedRes.result).toMatchObject({ available: false, error: 'osmat_hub_offline' });
      }
    } finally {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    }
  });

  it('falls back to default http://127.0.0.1:4390 when default runtime candidates only contain dead PIDs', async () => {
    const deadPid = await getDeadPid();
    const defaultDir = makeTempDir('osmat-default-dead-');
    const fakeHome = makeTempDir('osmat-fake-home-');
    const bridgeDir = makeTempDir('osmat-bridge-default-');

    writeLocalHubRuntimeFile(defaultDir, {
      url: 'http://127.0.0.1:1',
      pid: deadPid,
      version: '2.11.7',
      token: 'dead-default-tok',
    });

    // Extract the generated readHubEndpoint() function from the real bridge script and execute it
    // in an isolated subprocess with fake HOME/USERPROFILE to assert the 127.0.0.1:4390 fallback directly.
    const fullScript = buildOsmatAcpBridgeScript('2.11.7', defaultDir);
    const marker = '\nasync function hubFetch(';
    const idx = fullScript.indexOf(marker);
    expect(idx).toBeGreaterThan(0);
    const evalScript = `${fullScript.slice(0, idx)}\nprocess.stdout.write(JSON.stringify(readHubEndpoint()) + '\\n');\n`;
    const evalPath = join(bridgeDir, 'eval-discovery.mjs');
    writeFileSync(evalPath, evalScript, 'utf8');

    const stdout = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, [evalPath], {
        env: {
          ...process.env,
          HOME: fakeHome,
          USERPROFILE: fakeHome,
          OSMAT_HOME: '',
          OSMAT_DATA_DIR: '',
          OSMAT_LOCAL_HUB_URL: '',
          OSMAT_LOCAL_HUB_TOKEN: '',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let out = '';
      child.stdout!.on('data', (c: Buffer | string) => {
        out += String(c);
      });
      child.once('error', reject);
      child.once('exit', (code) => {
        if (code === 0) resolve(out.trim());
        else reject(new Error(`eval-discovery exited with code ${code}`));
      });
    });

    expect(JSON.parse(stdout)).toEqual({ url: 'http://127.0.0.1:4390', token: '' });
    expect(existsSync(join(defaultDir, 'local-hub-runtime.json'))).toBe(true);
  });
});
