import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ControlBrowser } from '../src/control-browser.js';
import { parseControlStatusReply } from '../src/control-entry.js';
import {
  classifyListWindowsFailure,
  handleControlMcpLine,
  probeDesktopWith,
  type DesktopProbeBridge,
} from '../src/control-mcp.js';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const CONTROL_MCP_DIST = resolve(MODULE_DIR, '../dist/control-mcp.js');
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

async function callControlStatusOverStdio(envOverrides: Record<string, string | undefined>) {
  expect(existsSync(CONTROL_MCP_DIST), `Expected built MCP entrypoint at ${CONTROL_MCP_DIST}`).toBe(true);
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }

  const child = spawn(process.execPath, [CONTROL_MCP_DIST], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env,
    windowsHide: true,
  });

  const rl = createInterface({ input: child.stdout });
  const pending = new Map<number, (msg: Record<string, unknown>) => void>();
  rl.on('line', (line) => {
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (typeof parsed.id === 'number') {
        const resolvePending = pending.get(parsed.id);
        if (resolvePending) {
          pending.delete(parsed.id);
          resolvePending(parsed);
        }
      }
    } catch {
      /* ignore non-JSON lines */
    }
  });

  const send = (id: number, method: string, params?: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolveMsg, rejectMsg) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectMsg(new Error(`Timed out waiting for MCP response to ${method}`));
      }, 20_000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolveMsg(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }) + '\n');
    });

  try {
    await send(1, 'initialize', { protocolVersion: '2025-11-25' });
    const reply = await send(2, 'tools/call', { name: 'control_status', arguments: {} });
    const result = reply.result as { content?: Array<{ type?: string; text?: string }>; isError?: boolean };
    const text = result?.content?.[0]?.text ?? '';
    return {
      raw: reply,
      parsed: parseControlStatusReply({ ok: true, result }),
      payload: JSON.parse(text) as {
        desktop: { ok: boolean; state: string; error?: string; windowCount?: number };
        browser: { ok: boolean; state: string; error?: string };
      },
    };
  } finally {
    rl.close();
    child.stdin.end();
    await new Promise<void>((resolveExit) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolveExit();
        return;
      }
      const killTimer = setTimeout(() => child.kill(), 3_000);
      child.once('exit', () => {
        clearTimeout(killTimer);
        resolveExit();
      });
    });
  }
}

function writeSyntheticDriver(dir: string, listError: string): string {
  const driverPath = join(dir, 'synthetic-win-driver.mjs');
  writeFileSync(
    driverPath,
    [
      'const sub = process.argv[2];',
      "if (sub === 'desktop-session') {",
      "  process.stdout.write(JSON.stringify({ ok: true, state: 'ready' }) + '\\n');",
      '  process.exit(0);',
      '}',
      "if (sub === 'list-windows') {",
      `  process.stdout.write(JSON.stringify({ ok: false, windows: [], error: ${JSON.stringify(listError)} }) + '\\n');`,
      '  process.exit(1);',
      '}',
      "process.stdout.write(JSON.stringify({ ok: false, error: 'unexpected subcommand: ' + sub }) + '\\n');",
      'process.exit(1);',
    ].join('\n'),
    'utf8',
  );
  return driverPath;
}

describe('probeDesktopWith and classifyListWindowsFailure', () => {
  it.each([
    {
      name: 'DESKTOP_LOCKED with surrounding whitespace',
      error: '  DESKTOP_LOCKED: 请在电脑上解锁 Windows 后重试。  ',
      expectedState: 'locked',
      expectedError: 'DESKTOP_LOCKED: 请在电脑上解锁 Windows 后重试。',
    },
    {
      name: 'DESKTOP_DISCONNECTED',
      error: 'DESKTOP_DISCONNECTED: 请重新连接 Windows 会话后重试。',
      expectedState: 'disconnected',
      expectedError: 'DESKTOP_DISCONNECTED: 请重新连接 Windows 会话后重试。',
    },
    {
      name: 'DESKTOP_SESSION_UNKNOWN',
      error: 'DESKTOP_SESSION_UNKNOWN: 无法确认桌面状态，请重新检测。',
      expectedState: 'unknown',
      expectedError: 'DESKTOP_SESSION_UNKNOWN: 无法确认桌面状态，请重新检测。',
    },
  ])('classifies $name without auto-retrying listWindows', async ({ error, expectedState, expectedError }) => {
    const listWindows = vi.fn(async () => ({ ok: false, driverAvailable: true, windows: [], error }));
    const bridge: DesktopProbeBridge = {
      desktopSession: vi.fn(async () => ({ ok: true, state: 'ready' })),
      listWindows,
    };

    const status = await probeDesktopWith(bridge);
    expect(status).toEqual({ ok: false, state: expectedState, error: expectedError });
    expect(listWindows).toHaveBeenCalledTimes(1);
  });

  it('classifies missing-driver failures as state: missing and keeps error verbatim', async () => {
    const notFoundError = 'DRIVER_BINARY_NOT_FOUND: Native osmat-win-driver.exe is not built or unavailable on this host.';
    const bridgeA: DesktopProbeBridge = {
      desktopSession: async () => ({ ok: true, state: 'ready' }),
      listWindows: async () => ({ ok: false, driverAvailable: false, windows: [], error: ` ${notFoundError} ` }),
    };
    expect(await probeDesktopWith(bridgeA)).toEqual({
      ok: false,
      state: 'missing',
      error: notFoundError,
    });

    const localizedMissing = '未找到 Osmat Windows 驱动，请修复安装后重试。';
    expect(classifyListWindowsFailure({ driverAvailable: false, error: localizedMissing })).toEqual({
      ok: false,
      state: 'missing',
      error: localizedMissing,
    });
  });

  it('keeps state: unavailable for non-missing generic failures and falls back only when error is empty', async () => {
    const timeoutBridge: DesktopProbeBridge = {
      desktopSession: async () => ({ ok: true, state: 'ready' }),
      listWindows: async () => ({ ok: false, driverAvailable: false, windows: [], error: 'timed out' }),
    };
    expect(await probeDesktopWith(timeoutBridge)).toEqual({
      ok: false,
      state: 'unavailable',
      error: 'timed out',
    });

    const genericWithText: DesktopProbeBridge = {
      desktopSession: async () => ({ ok: true, state: 'ready' }),
      listWindows: async () => ({ ok: false, driverAvailable: true, windows: [], error: '  EnumWindows failed (5)  ' }),
    };
    expect(await probeDesktopWith(genericWithText)).toEqual({
      ok: false,
      state: 'unavailable',
      error: 'EnumWindows failed (5)',
    });

    const blankError: DesktopProbeBridge = {
      desktopSession: async () => ({ ok: true, state: 'ready' }),
      listWindows: async () => ({ ok: false, driverAvailable: true, windows: [], error: '   \n\t  ' }),
    };
    expect(await probeDesktopWith(blankError)).toEqual({
      ok: false,
      state: 'unavailable',
      error: '读取窗口列表失败，请重新检测。',
    });

    const omittedError: DesktopProbeBridge = {
      desktopSession: async () => ({ ok: true, state: 'ready' }),
      listWindows: async () => ({ ok: false, driverAvailable: true, windows: [] }),
    };
    expect(await probeDesktopWith(omittedError)).toEqual({
      ok: false,
      state: 'unavailable',
      error: '读取窗口列表失败，请重新检测。',
    });
  });

  it('returns desktopSession failure immediately and reports windowCount when healthy', async () => {
    const listWindowsFail = vi.fn(async () => ({ ok: true, driverAvailable: true, windows: [] }));
    const failingSession = { ok: false, state: 'locked', error: 'DESKTOP_LOCKED: 请在电脑上解锁 Windows 后重试。' };
    expect(await probeDesktopWith({
      desktopSession: async () => failingSession,
      listWindows: listWindowsFail,
    })).toEqual(failingSession);
    expect(listWindowsFail).not.toHaveBeenCalled();

    const healthyStatus = await probeDesktopWith({
      desktopSession: async () => ({ ok: true, state: 'ready' }),
      listWindows: async () => ({
        ok: true,
        driverAvailable: true,
        windows: [{ hwnd: 101 }, { hwnd: 202 }, { hwnd: 303 }],
      }),
    });
    expect(healthyStatus).toEqual({ ok: true, state: 'ready', windowCount: 3 });
  });
});

describe('control_status over real stdio MCP', () => {
  it('preserves structured desktop state from list-windows while keeping browser probe independent', async () => {
    const dir = makeTempDir('osmat-control-mcp-probe-');
    const missingBrowserPath = join(dir, 'missing-browser.exe');

    for (const [listError, expectedState] of [
      ['DESKTOP_LOCKED: 请在电脑上解锁 Windows 后重试。', 'locked'],
      ['DESKTOP_DISCONNECTED: 请重新连接 Windows 会话后重试。', 'disconnected'],
      ['DESKTOP_SESSION_UNKNOWN: 无法确认桌面状态，请重新检测。', 'unknown'],
    ] as const) {
      const driverPath = writeSyntheticDriver(dir, listError);
      const { payload, parsed } = await callControlStatusOverStdio({
        OSMAT_WIN_DRIVER_BIN: driverPath,
        OSMAT_CONTROL_BROWSER: missingBrowserPath,
      });

      expect(payload.desktop).toEqual({
        ok: false,
        state: expectedState,
        error: listError,
      });
      expect(payload.browser.ok).toBe(false);
      expect(payload.browser.state).toBe('missing');
      expect(payload.browser.error).toContain('BROWSER_MISSING:');
      expect(parsed.desktopOk).toBe(false);
      expect(parsed.browserOk).toBe(false);
      expect(parsed.desktop).toEqual(payload.desktop);
    }
  });

  it('reports browser ready independently when desktop list-windows fails with DESKTOP_LOCKED', async () => {
    const dir = makeTempDir('osmat-control-mcp-browser-');
    const lockedError = 'DESKTOP_LOCKED: 请在电脑上解锁 Windows 后重试。';
    const driverPath = writeSyntheticDriver(dir, lockedError);
    vi.stubEnv('OSMAT_WIN_DRIVER_BIN', driverPath);
    const probeSpy = vi.spyOn(ControlBrowser.prototype, 'probe').mockResolvedValueOnce({ ok: true, state: 'ready' });

    const reply = await handleControlMcpLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'control_status', arguments: {} },
    }));
    const result = reply?.result as { content?: Array<{ type?: string; text?: string }>; isError?: boolean };
    const payload = JSON.parse(result?.content?.[0]?.text ?? '') as {
      desktop: { ok: boolean; state: string; error?: string; windowCount?: number };
      browser: { ok: boolean; state: string; error?: string };
    };
    const parsed = parseControlStatusReply({ ok: true, result });

    expect(probeSpy).toHaveBeenCalledTimes(1);
    expect(payload.desktop).toEqual({
      ok: false,
      state: 'locked',
      error: lockedError,
    });
    expect(payload.browser).toEqual({ ok: true, state: 'ready' });
    expect(parsed.ok).toBe(true);
    expect(parsed.desktopOk).toBe(false);
    expect(parsed.browserOk).toBe(true);
    expect(parsed.partial).toBe(true);
  });
});
