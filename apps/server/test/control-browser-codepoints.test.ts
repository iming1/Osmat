import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { describe, expect, it } from 'vitest';
import { ControlBrowser } from '../src/control-browser.js';

function findHeadlessBrowser(): string | undefined {
  const candidates = [
    process.env.OSMAT_CONTROL_BROWSER,
    process.env.OSMAT_SMOKE_CHROME,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return undefined;
}

function toCodePoints(text: string): string[] {
  return Array.from(text, ch => `U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`);
}

function findRefByLabel(snapshot: unknown, label: string): string {
  const line = String(snapshot).split('\n').find(item => item.includes(`"${label}"`));
  const ref = line?.match(/\[ref=(\w+)\]/)?.[1];
  if (!ref) throw new Error(`Missing ref for "${label}" in snapshot:\n${String(snapshot)}`);
  return ref;
}

const browserBin = findHeadlessBrowser();

describe('ControlBrowser codePoints readback on form and contenteditable targets', () => {
  it.runIf(Boolean(browserBin))(
    'preserves multiline line breaks on contenteditable while keeping strict mismatch detection',
    async () => {
      const server = createServer((_request, response) => {
        response.setHeader('Content-Type', 'text/html;charset=UTF-8');
        response.end(`<!doctype html>
<html><head><meta charset="utf-8"><title>CodePoints Loopback</title></head><body>
  <input aria-label="single-input">
  <textarea aria-label="multi-textarea"></textarea>
  <div contenteditable="true" role="textbox" aria-label="ce-plain"></div>
  <div contenteditable="true" role="textbox" aria-label="ce-prewrap" style="white-space: pre-wrap"></div>
  <div contenteditable="true" role="textbox" aria-label="ce-paragraph"><p>初始</p></div>
  <input aria-label="truncated-input" maxlength="3">
  <textarea aria-label="mutated-textarea"></textarea>
  <div contenteditable="true" role="textbox" aria-label="mutated-ce"></div>
  <div contenteditable="true" role="textbox" aria-label="nbsp-ce"></div>
  <script>
    document.querySelector('[aria-label="mutated-textarea"]').addEventListener('input', (event) => {
      event.target.value = event.target.value.slice(0, 3);
    });
    document.querySelector('[aria-label="mutated-ce"]').addEventListener('input', (event) => {
      event.target.textContent = (event.target.textContent || '').slice(0, 3);
    });
    document.querySelector('[aria-label="nbsp-ce"]').addEventListener('input', (event) => {
      event.target.textContent = (event.target.textContent || '').replace(/ /g, '\\u00A0');
    });
  </script>
</body></html>`);
      });

      const profileDir = mkdtempSync(join(tmpdir(), 'osmat-ce-codepoints-'));
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');

      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing loopback server address');
      const url = `http://127.0.0.1:${address.port}/`;

      const context = await chromium.launchPersistentContext(profileDir, {
        executablePath: browserBin,
        headless: true,
        args: process.platform === 'linux' ? ['--no-sandbox'] : [],
        viewport: { width: 1366, height: 850 },
      });
      const page = context.pages()[0] ?? await context.newPage();
      const browser = new ControlBrowser();
      const internal = browser as unknown as {
        context: unknown;
        profile: string;
        register: (p: unknown) => number | undefined;
      };
      internal.context = context;
      internal.profile = profileDir;
      const tabId = internal.register(page) ?? 1;

      try {
        let state = await browser.run({ action: 'navigate', tabId, url });

        const singleSamples = [
          '北京赛车群',
          '中文😀𠀀测试',
        ];
        for (const label of ['single-input', 'multi-textarea', 'ce-plain', 'ce-prewrap']) {
          for (const sample of singleSamples) {
            state = await browser.run({
              action: 'fill',
              tabId,
              ref: findRefByLabel(state.snapshot, label),
              codePoints: toCodePoints(sample),
            });
            expect(state.exactMatch, `${label} single-line "${sample}"`).toBe(true);
          }
        }

        const multilineSamples = [
          '第一行\n第二行',
          '第一段\n\n第二段',
          '中文😀\n𠀀测试\n\n末行',
          '\n开头换行',
          '结尾换行\n',
          'a  b\n\n\nc',
        ];
        for (const label of ['multi-textarea', 'ce-plain', 'ce-prewrap', 'ce-paragraph']) {
          for (const sample of multilineSamples) {
            state = await browser.run({
              action: 'fill',
              tabId,
              ref: findRefByLabel(state.snapshot, label),
              codePoints: toCodePoints(sample),
            });
            expect(state.exactMatch, `${label} multiline ${JSON.stringify(sample)}`).toBe(true);
          }
        }

        // Plain text fill without codePoints must omit exactMatch.
        state = await browser.run({
          action: 'fill',
          tabId,
          ref: findRefByLabel(state.snapshot, 'ce-plain'),
          text: '普通填充\n第二行',
        });
        expect(state.exactMatch).toBeUndefined();

        // Negative cases: truncation, mutation, or NBSP substitution must return exactMatch: false.
        state = await browser.run({
          action: 'fill',
          tabId,
          ref: findRefByLabel(state.snapshot, 'truncated-input'),
          codePoints: toCodePoints('北京赛车群'),
        });
        expect(state.exactMatch).toBe(false);

        state = await browser.run({
          action: 'fill',
          tabId,
          ref: findRefByLabel(state.snapshot, 'mutated-textarea'),
          codePoints: toCodePoints('第一行\n第二行'),
        });
        expect(state.exactMatch).toBe(false);

        state = await browser.run({
          action: 'fill',
          tabId,
          ref: findRefByLabel(state.snapshot, 'mutated-ce'),
          codePoints: toCodePoints('第一行\n第二行'),
        });
        expect(state.exactMatch).toBe(false);

        state = await browser.run({
          action: 'fill',
          tabId,
          ref: findRefByLabel(state.snapshot, 'nbsp-ce'),
          codePoints: toCodePoints('a b'),
        });
        expect(state.exactMatch).toBe(false);
      } finally {
        await browser.close();
        server.close();
        server.closeAllConnections();
      }

      // browser.close() must clean up the profile directory without leftovers.
      const leftover = existsSync(profileDir);
      if (leftover) rmSync(profileDir, { recursive: true, force: true });
      expect(leftover).toBe(false);
    },
    35_000,
  );
});
