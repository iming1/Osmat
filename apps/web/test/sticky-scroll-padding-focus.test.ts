/**
 * Osmat — WCAG 2.2 SC 2.4.11 Focus Not Obscured (Minimum) Behavioral Regression Tests
 * (`sticky-scroll-padding-focus.test.ts`).
 * Drives real Headless Chrome/Edge over native Node 22+ CDP with the actual compiled
 * `MarkdownView` / `TimelineFindBar` markup and production stylesheets to verify:
 *   1. Reverse focus navigation inside scrollable GFM Markdown tables clears sticky `<thead>`.
 *   2. Reverse focus navigation inside open Find-in-Chat timelines clears `.timeline-find-bar`
 *      across both Osmat native and AgentHub remote `.remote-scroll-area` structures.
 *   3. Toggling Find-in-Chat causes zero vertical layout shift, preserves `scroll-padding-bottom`,
 *      and restores default `scroll-padding-top` when closed.
 *   4. `scrollFindMarkIntoHost` match centering remains intact while Find-in-Chat is open.
 * Author: Tanner
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { I18nProvider } from '../src/i18n/messages';
import { MarkdownView } from '../src/components/MarkdownView';
import { TimelineFindBar } from '../src/components/TimelineFindBar';
import { scrollFindMarkIntoHost } from '../src/utils/timelineFindIndex';

const STYLES_DIR = resolve(__dirname, '../src/styles');

function findBrowserBin(): string | null {
  const candidates = [
    process.env.OSMAT_SMOKE_CHROME,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter((p): p is string => Boolean(p));
  for (const bin of candidates) {
    if (existsSync(bin)) return bin;
  }
  return null;
}

function prepareSafeProfileDir(browserBin: string): { dir: string; temporary: boolean } {
  const isEdge = /msedge/i.test(browserBin);
  const shared = join(homedir(), '.cache', isEdge ? 'headless-edge-profile' : 'headless-chrome-profile');
  if (existsSync(join(shared, 'Local State'))) {
    return { dir: shared, temporary: false };
  }
  const dir = mkdtempSync(join(tmpdir(), 'osmat-a11y-chrome-'));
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

function killTree(pid: number | undefined): void {
  if (!pid || pid <= 0) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  } else {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ }
    try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
  }
}

class MiniCdp {
  private seq = 0;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  constructor(private readonly ws: WebSocket) {
    ws.addEventListener('message', (evt) => {
      const msg = JSON.parse(String(evt.data)) as {
        id?: number;
        result?: unknown;
        error?: { code: number; message: string };
      };
      if (msg.id && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
        else entry.resolve(msg.result);
      }
    });
  }

  send<T = unknown>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    const id = ++this.seq;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise<T>((res, rej) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rej(new Error(`CDP timeout waiting for ${method}`));
      }, 10_000);
      this.pending.set(id, {
        resolve: (val) => { clearTimeout(timer); res(val as T); },
        reject: (err) => { clearTimeout(timer); rej(err); },
      });
      this.ws.send(JSON.stringify(payload));
    });
  }

  async eval<T = unknown>(sessionId: string, expression: string): Promise<T> {
    const res = await this.send<{
      result?: { value?: T };
      exceptionDetails?: { text?: string };
    }>('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (res.exceptionDetails) {
      throw new Error(`Page eval error: ${res.exceptionDetails.text ?? JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result?.value as T;
  }

  close(): void {
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

function launchChrome(browserBin: string, profileDir: string): ChildProcess {
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-extensions',
    '--disable-sync',
    '--mute-audio',
    '--blink-settings=primaryPointerType=4,availablePointerTypes=4',
    ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
    `--user-data-dir=${profileDir}`,
    '--remote-debugging-port=0',
    'about:blank',
  ];
  return spawn(browserBin, args, {
    detached: process.platform !== 'win32',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function connectChrome(child: ChildProcess): Promise<MiniCdp> {
  const wsUrl = await new Promise<string>((res, rej) => {
    let stderrBuf = '';
    const timer = setTimeout(() => rej(new Error(`Chrome DevTools WS timeout.\n${stderrBuf}`)), 30_000);
    child.once('error', (error) => {
      clearTimeout(timer);
      rej(error);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(stderrBuf);
      if (m) {
        clearTimeout(timer);
        res(m[1]!);
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      rej(new Error(`Chrome exited prematurely (${code}).\n${stderrBuf}`));
    });
  });

  const ws = new WebSocket(wsUrl);
  await new Promise<void>((res, rej) => {
    ws.addEventListener('open', () => res(), { once: true });
    ws.addEventListener('error', () => rej(new Error('CDP WebSocket failed to open')), { once: true });
  });
  return new MiniCdp(ws);
}

function loadProductionCssBundle(): string {
  // Exact cascade order from apps/web/src/main.tsx and apps/web/src/styles/workbenchStyles.ts
  return [
    'cds-tokens.css',
    'remote-timeline-composer.css',
    'product-v2.css',
    'markdown.css',
  ]
    .map((file) => readFileSync(join(STYLES_DIR, file), 'utf8'))
    .join('\n\n');
}

function buildLongTableMarkdown(rowCount: number): string {
  const rows = Array.from({ length: rowCount }, (_, idx) => {
    const n = idx + 1;
    return `| Row ${n} | [Inspect item ${n}](https://example.com/items/${n}) | ${n * 10}ms |`;
  });
  return ['| Name | Action | Latency |', '| --- | --- | ---: |', ...rows].join('\n');
}

function renderFindBarMarkup(): string {
  return renderToStaticMarkup(
    createElement(
      I18nProvider,
      { locale: 'en', setLocale: () => {} },
      createElement(TimelineFindBar, {
        query: 'needle',
        activeQuery: 'needle',
        currentIndex: 0,
        totalCount: 3,
        locale: 'en',
        findLabel: 'Find in conversation',
        clearLabel: 'Clear',
        closeLabel: 'Close',
        onQueryChange: () => {},
        onStep: () => {},
        onClear: () => {},
        onClose: () => {},
      }),
    ),
  );
}

const browserBin = findBrowserBin();

describe.skipIf(!browserBin)('Sticky scroll containers: WCAG 2.2 SC 2.4.11 focus visibility', () => {
  let child: ChildProcess | null = null;
  let cdp: MiniCdp | null = null;
  let sessionId = '';
  let frameId = '';
  let profile: { dir: string; temporary: boolean } | null = null;
  let cssBundle = '';

  beforeAll(async () => {
    cssBundle = loadProductionCssBundle();
    profile = prepareSafeProfileDir(browserBin!);
    child = launchChrome(browserBin!, profile.dir);
    cdp = await connectChrome(child);

    const target = await cdp.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' });
    const attached = await cdp.send<{ sessionId: string }>('Target.attachToTarget', {
      targetId: target.targetId,
      flatten: true,
    });
    sessionId = attached.sessionId;
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    }, sessionId);
    const tree = await cdp.send<{ frameTree: { frame: { id: string } } }>('Page.getFrameTree', {}, sessionId);
    frameId = tree.frameTree.frame.id;
  }, 45_000);

  afterAll(async () => {
    const proc = child;
    const exited = proc
      ? new Promise<void>((res) => {
          if (proc.exitCode !== null || proc.killed) { res(); return; }
          proc.once('exit', () => res());
          setTimeout(res, 1500);
        })
      : Promise.resolve();
    try { await cdp?.send('Browser.close'); } catch { /* ignore */ }
    cdp?.close();
    if (proc && proc.exitCode === null && proc.signalCode === null) killTree(proc.pid);
    await exited;
    if (profile?.temporary) {
      try {
        rmSync(profile.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch { /* best-effort temp profile cleanup */ }
    }
  });

  async function setPageBody(bodyHtml: string): Promise<void> {
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>${cssBundle}</style></head><body style="margin:0;padding:24px;background:var(--remote-bg,#fff);">${bodyHtml}</body></html>`;
    await cdp!.send('Page.setDocumentContent', { frameId, html }, sessionId);
    await cdp!.eval(sessionId, 'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
  }

  it('keeps backward-focused links inside a scrollable Markdown table clear of sticky <thead>', async () => {
    const tableMarkup = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(MarkdownView, { content: buildLongTableMarkdown(32) }),
      ),
    );
    await setPageBody(`<div class="remote-md-content" style="width:760px;">${tableMarkup}</div>`);

    const result = await cdp!.eval<{
      overflowsVertically: boolean;
      scrollPaddingBlockStart: string;
      wasBehindHeaderBeforeFocus: boolean;
      scrollTopAfterFocus: number;
      theadBottom: number;
      linkTop: number;
    }>(
      sessionId,
      `(async () => {
        const wrapper = document.querySelector('.remote-md-table-wrapper');
        const thead = wrapper.querySelector('thead');
        const links = Array.from(wrapper.querySelectorAll('tbody a'));
        const targetLink = links[12];
        const targetRow = targetLink.closest('tr');
        // Scroll so targetRow sits directly underneath the sticky <thead>.
        wrapper.scrollTop = targetRow.offsetTop;
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const overflowsVertically = wrapper.scrollHeight > wrapper.clientHeight && wrapper.scrollTop > 0;
        const wasBehindHeaderBeforeFocus =
          targetLink.getBoundingClientRect().top < thead.getBoundingClientRect().bottom;
        targetLink.focus();
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        return {
          overflowsVertically,
          scrollPaddingBlockStart: getComputedStyle(wrapper).scrollPaddingBlockStart,
          wasBehindHeaderBeforeFocus,
          scrollTopAfterFocus: wrapper.scrollTop,
          theadBottom: thead.getBoundingClientRect().bottom,
          linkTop: targetLink.getBoundingClientRect().top,
        };
      })()`,
    );

    expect(result.overflowsVertically).toBe(true);
    expect(result.wasBehindHeaderBeforeFocus).toBe(true);
    expect(parseFloat(result.scrollPaddingBlockStart)).toBeGreaterThanOrEqual(44);
    expect(result.scrollTopAfterFocus).toBeGreaterThan(0);
    // Target link + 2px focus-ring clearance must remain below the sticky <thead> bottom edge.
    expect(result.linkTop).toBeGreaterThanOrEqual(result.theadBottom + 2);
  });

  it.each([
    {
      name: 'Osmat native timeline (.remote-timeline)',
      containerClass: 'remote-scroll-area',
      wrapMessages: (items: string) => `<div class="remote-timeline">${items}</div>`,
    },
    {
      name: 'AgentHub remote timeline (.ah-stage-scroll > .ah-stage-inner > .ah-timeline-list)',
      containerClass: 'remote-scroll-area ah-stage-scroll',
      wrapMessages: (items: string) =>
        `<div class="ah-stage-inner"><div class="ah-timeline-list">${items}</div></div>`,
    },
  ])(
    'keeps backward-focused controls clear of .timeline-find-bar with zero layout shift on $name',
    async ({ containerClass, wrapMessages }) => {
      const findBarHtml = renderFindBarMarkup();
      const messagesHtml = Array.from({ length: 18 }, (_, i) => {
        const n = i + 1;
        return `<article class="remote-message assistant" data-message-id="m-${n}" style="min-height:64px;">
          <div class="remote-message-body">
            <p>Message ${n} body with <button type="button" class="msg-focus-target" data-idx="${n}">Action ${n}</button></p>
          </div>
        </article>`;
      }).join('');

      await setPageBody(
        `<div class="remote-main" style="height:520px;display:flex;flex-direction:column;">
          <div class="remote-session-view">
            <div class="${containerClass}" style="height:480px;">${wrapMessages(messagesHtml)}</div>
          </div>
        </div>`,
      );

      const metrics = await cdp!.eval<{
        scrollPaddingTopClosed: string;
        scrollPaddingBottomClosed: number;
        firstMsgTopBefore: number;
        firstMsgTopAfter: number;
        slotHeight: number;
        scrollPaddingTopOpen: string;
        scrollPaddingBottomOpen: number;
        findBarBottom: number;
        wasBehindFindBarBeforeFocus: boolean;
        targetTop: number;
        scrollTopAfterFocus: number;
        scrollPaddingTopReclosed: string;
      }>(
        sessionId,
        `(async () => {
          const host = document.querySelector('.remote-scroll-area');
          const firstMsg = host.querySelector('[data-message-id="m-1"]');
          const scrollPaddingTopClosed = getComputedStyle(host).scrollPaddingTop;
          const scrollPaddingBottomClosed = parseFloat(getComputedStyle(host).scrollPaddingBottom);
          const firstMsgTopBefore = firstMsg.getBoundingClientRect().top;

          host.insertAdjacentHTML('afterbegin', ${JSON.stringify(findBarHtml)});
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

          const slot = host.querySelector('.timeline-find-bar-slot');
          const bar = host.querySelector('.timeline-find-bar');
          const firstMsgTopAfter = firstMsg.getBoundingClientRect().top;
          const slotHeight = slot.getBoundingClientRect().height;
          const scrollPaddingTopOpen = getComputedStyle(host).scrollPaddingTop;
          const scrollPaddingBottomOpen = parseFloat(getComputedStyle(host).scrollPaddingBottom);

          const targetBtn = host.querySelector('button[data-idx="6"]');
          // Scroll so targetBtn sits directly underneath the sticky .timeline-find-bar.
          host.scrollTop += targetBtn.getBoundingClientRect().top - host.getBoundingClientRect().top - 8;
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          const wasBehindFindBarBeforeFocus =
            targetBtn.getBoundingClientRect().top < bar.getBoundingClientRect().bottom;
          targetBtn.focus();
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

          const findBarBottom = bar.getBoundingClientRect().bottom;
          const targetTop = targetBtn.getBoundingClientRect().top;
          const scrollTopAfterFocus = host.scrollTop;

          slot.remove();
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          const scrollPaddingTopReclosed = getComputedStyle(host).scrollPaddingTop;

          return {
            scrollPaddingTopClosed,
            scrollPaddingBottomClosed,
            firstMsgTopBefore,
            firstMsgTopAfter,
            slotHeight,
            scrollPaddingTopOpen,
            scrollPaddingBottomOpen,
            findBarBottom,
            wasBehindFindBarBeforeFocus,
            targetTop,
            scrollTopAfterFocus,
            scrollPaddingTopReclosed,
          };
        })()`,
      );

      // Zero vertical layout shift and zero-height sticky slot.
      expect(metrics.slotHeight).toBe(0);
      expect(metrics.firstMsgTopAfter).toBe(metrics.firstMsgTopBefore);
      // Conditional scroll-padding-top only when Find-in-Chat is open; scroll-padding-bottom preserved.
      expect(metrics.scrollPaddingTopClosed).toBe('auto');
      expect(parseFloat(metrics.scrollPaddingTopOpen)).toBeGreaterThanOrEqual(60);
      expect(metrics.scrollPaddingBottomClosed).toBeGreaterThanOrEqual(96);
      expect(metrics.scrollPaddingBottomOpen).toBe(metrics.scrollPaddingBottomClosed);
      expect(metrics.scrollPaddingTopReclosed).toBe('auto');
      // Target button starts occluded behind .timeline-find-bar and scrolls clear on focus.
      expect(metrics.wasBehindFindBarBeforeFocus).toBe(true);
      expect(metrics.scrollTopAfterFocus).toBeGreaterThan(0);
      expect(metrics.targetTop).toBeGreaterThanOrEqual(metrics.findBarBottom + 2);
    },
  );
});

describe('scrollFindMarkIntoHost centering contract', () => {
  it('continues centering active find marks regardless of scroll-padding-top', () => {
    const host = {
      clientHeight: 400,
      scrollHeight: 2000,
      scrollTop: 100,
      getBoundingClientRect: () => ({ top: 50, height: 400, width: 800 }),
    } as unknown as HTMLElement;
    const mark = {
      getBoundingClientRect: () => ({ top: 750, height: 20, width: 60 }),
    } as unknown as HTMLElement;

    expect(scrollFindMarkIntoHost(mark, host, 1)).toBe(true);
    // markTopInHost = 100 + (750 - 50) = 800; centeredTop = 800 - (400 - 20) / 2 = 610
    expect(host.scrollTop).toBe(610);
  });
});
