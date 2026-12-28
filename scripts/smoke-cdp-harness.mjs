/**
 * Shared native Node 22+ CDP harness for Osmat real-browser smoke suites
 * (`scripts/smoke-viewport.mjs` and `scripts/smoke-plugin-migration.mjs`).
 *
 * Zero external dependencies — uses only Node built-in modules and native `WebSocket`.
 * Enforces Windows Chrome anti-lockout safety (`Local State` pre-write / shared profile
 * reuse), unified Linux CI flags and timeouts, and full process-tree teardown.
 *
 * Author: Tanner
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

export function findBrowserBin() {
  const candidates = [
    process.env.OSMAT_SMOKE_CHROME,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const bin of candidates) {
    if (existsSync(bin)) return bin;
  }
  return null;
}

export function prepareSafeProfileDir(browserBin, tempPrefix = 'osmat-smoke-chrome-') {
  const isEdge = /msedge/i.test(browserBin);
  const shared = join(homedir(), '.cache', isEdge ? 'headless-edge-profile' : 'headless-chrome-profile');
  if (existsSync(join(shared, 'Local State'))) {
    return { dir: shared, temporary: false };
  }
  const dir = mkdtempSync(join(tmpdir(), tempPrefix));
  // Pre-write Local State to prevent Windows LogonUser blank-password 4625 lockout.
  writeFileSync(
    join(dir, 'Local State'),
    JSON.stringify({
      password_manager: {
        os_password_blank: false,
        os_password_last_changed: '9223372036854775807',
      },
    }),
    'utf8',
  );
  return { dir, temporary: true };
}

export function killTree(pid) {
  if (!pid || pid <= 0) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  } else {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ }
    try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
  }
}

export async function stopChildProcess(child, timeoutMs = 5_000) {
  if (!child || !child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((done) => {
    const finish = () => {
      clearTimeout(timer);
      child.off('exit', finish);
      child.off('close', finish);
      child.off('error', finish);
      done();
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    child.once('exit', finish);
    child.once('close', finish);
    child.once('error', finish);
  });
  killTree(child.pid);
  await exited;
}

export class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.events = [];
    ws.addEventListener('message', (evt) => {
      const msg = JSON.parse(String(evt.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve: res, reject: rej } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) rej(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
        else res(msg.result);
      } else if (msg.method) {
        this.events.push(msg);
      }
    });
  }

  send(method, params = {}, sessionId) {
    const id = ++this.seq;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rej(new Error(`CDP timeout waiting for ${method}`));
      }, 15_000);
      this.pending.set(id, {
        resolve: (val) => { clearTimeout(timer); res(val); },
        reject: (err) => { clearTimeout(timer); rej(err); },
      });
      this.ws.send(JSON.stringify(payload));
    });
  }

  async eval(sessionId, expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    }, sessionId);
    if (res.exceptionDetails) {
      throw new Error(`Page eval error: ${res.exceptionDetails.text || JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result?.value;
  }

  close() {
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

export async function launchChromeCdp(browserBin, profileDir, options = {}) {
  const defaultDevToolsTimeoutMs = process.env.CI ? 45_000 : 15_000;
  const {
    devToolsTimeoutMs = defaultDevToolsTimeoutMs,
    wsHandshakeTimeoutMs = 15_000,
  } = options;
  const chromeArgs = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-extensions',
    '--disable-sync',
    '--mute-audio',
    ...(process.platform === 'linux' && Boolean(process.env.CI)
      ? ['--no-sandbox', '--disable-dev-shm-usage', '--password-store=basic', '--disable-crash-reporter']
      : []),
    `--user-data-dir=${profileDir}`,
    '--remote-debugging-port=0',
    'about:blank',
  ];
  const child = spawn(browserBin, chromeArgs, {
    windowsHide: true,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let ws = null;
  try {
    const wsUrl = await new Promise((res, rej) => {
      let stderrBuf = '';
      const cleanup = () => {
        clearTimeout(timer);
        child.stderr?.off('data', onData);
        child.off('exit', onExit);
        child.off('error', onError);
      };
      const onData = (chunk) => {
        stderrBuf += chunk.toString('utf8');
        const m = /DevTools listening on (ws:\/\/\S+)/.exec(stderrBuf);
        if (m) {
          cleanup();
          res(m[1]);
        }
      };
      const onExit = (code, signal) => {
        cleanup();
        rej(new Error(`Chrome exited prematurely (${signal || `code ${code}`}).\n${stderrBuf}`));
      };
      const onError = (err) => {
        cleanup();
        rej(new Error(`Failed to spawn Chrome: ${err.message}`));
      };
      const timer = setTimeout(() => {
        cleanup();
        rej(new Error(`Chrome failed to expose DevTools WS within ${devToolsTimeoutMs}ms.\n${stderrBuf}`));
      }, devToolsTimeoutMs);
      child.stderr?.on('data', onData);
      child.once('exit', onExit);
      child.once('error', onError);
    });
    ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => {
      const cleanup = () => {
        clearTimeout(timer);
        ws.removeEventListener('open', onOpen);
        ws.removeEventListener('error', onWsError);
        ws.removeEventListener('close', onWsClose);
      };
      const onOpen = () => { cleanup(); res(); };
      const onWsError = (e) => {
        cleanup();
        rej(new Error(`CDP WebSocket error: ${e.message || 'failed'}`));
      };
      const onWsClose = (e) => {
        cleanup();
        rej(new Error(`CDP WebSocket closed before open (code ${e.code})`));
      };
      const timer = setTimeout(() => {
        cleanup();
        rej(new Error(`CDP WebSocket handshake timed out after ${wsHandshakeTimeoutMs}ms`));
      }, wsHandshakeTimeoutMs);
      ws.addEventListener('open', onOpen);
      ws.addEventListener('error', onWsError);
      ws.addEventListener('close', onWsClose);
    });
    return { child, cdp: new CdpClient(ws) };
  } catch (err) {
    if (ws) {
      ws.addEventListener('error', () => {}, { once: true });
      try { ws.close(); } catch { /* ignore */ }
    }
    await stopChildProcess(child);
    throw err;
  }
}

export async function dismissDiscoveryDialog(cdp, sessionId, options = {}) {
  const {
    discoveryAttempts = 45,
    openAttempts = 20,
    closeAttempts = 20,
  } = options;
  await cdp.eval(sessionId, `(async () => {
    const discovery = '/v1/local-integrations/discover';
    for (let attempt = 0; attempt < ${Number(discoveryAttempts)}; attempt++) {
      if (performance.getEntriesByType('resource').some(entry => entry.name.endsWith(discovery))) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const selector = 'dialog.local-int-dialog[open]';
    for (let attempt = 0; attempt < ${Number(openAttempts)}; attempt++) {
      const close = document.querySelector(selector + ' .remote-search-clear');
      if (close) {
        close.click();
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    for (let attempt = 0; attempt < ${Number(closeAttempts)} && document.querySelector(selector); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  })()`);
}
