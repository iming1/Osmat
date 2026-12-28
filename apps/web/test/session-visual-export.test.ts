/**
 * Unit tests for HTML, Print PDF, and Canvas 2D PNG session export (`session-visual-export.test.ts`).
 * Covers HTML escaping, print stylesheets, single-turn payloads, 1080x10800 canvas capping
 * with truncation notice, honest failure reporting, and command palette export builders.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';
import { buildExportPaletteEntries } from '../src/lib/commandPaletteExportEntries';
import {
  buildExportFilename,
  deliverSessionExport,
  formatLocalSessionExport,
  formatRemoteSessionExport,
  runRemoteSessionExport,
  type SessionExportAction,
  type SessionExportDocument,
} from '../src/lib/sessionExport';
import {
  buildSingleTurnExportDocument,
  escapeHtml,
  PNG_CARD_MAX_HEIGHT,
  PNG_CARD_WIDTH,
  printSessionExportHtml,
  renderExportCardPngBlob,
  renderSessionExportHtml,
} from '../src/lib/sessionVisualExport';
import type { RemoteRunnerInfo, RemoteSessionInfo, RemoteTranscriptItem } from '../src/lib/agenthubRemoteClient';
import { STORE_TOAST_MESSAGES_ZH } from '../src/i18n/storeToastMessagesZh';

function makeSessionDocument(overrides: Partial<SessionExportDocument> = {}): SessionExportDocument {
  return {
    schemaVersion: 1,
    source: 'local',
    exportedAt: '2026-12-27T12:00:00.000Z',
    session: {
      id: 'sess-vis-123456',
      title: 'Visual Export <script>alert("xss")</script>',
      agent: 'osmat',
      model: 'claude-opus-4-6',
      workspacePath: '/workspace/<bad>"path"',
      updatedAt: '2026-12-27T11:59:00.000Z',
    },
    checklist: [
      { title: 'Verify <b>escaping</b>', status: 'completed' },
      { title: 'Check print styles', status: 'in_progress' },
    ],
    transcript: [
      {
        id: 'u1',
        kind: 'user',
        timestamp: '2026-12-27T11:55:00.000Z',
        content: 'Run <img src=x onerror=alert(1)> & check "quotes"',
      },
      {
        id: 'a1',
        kind: 'assistant',
        timestamp: '2026-12-27T11:56:00.000Z',
        modelId: 'claude-opus-4-6',
        thinking: 'Inspect <script>evil()</script> carefully',
        content: 'Here is safe output: <svg onload=alert(2)>',
      },
      {
        id: 'tc1',
        kind: 'tool_call',
        timestamp: '2026-12-27T11:57:00.000Z',
        toolName: 'exec<script>',
        toolInput: { cmd: 'echo "<script>x</script>"' },
      },
      {
        id: 'tr1',
        kind: 'tool_result',
        timestamp: '2026-12-27T11:58:00.000Z',
        toolName: 'exec<script>',
        status: 'completed',
        output: '<iframe src="javascript:alert(3)"></iframe>',
      },
    ],
    ...overrides,
  };
}

function makeFakeCanvasContext() {
  const drawnTexts: string[] = [];
  const ctx = {
    font: '',
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    textBaseline: 'top',
    measureText: (text: string) => ({ width: text.length * 11 }),
    fillRect: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    quadraticCurveTo: vi.fn(),
    closePath: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    fillText: vi.fn((text: string) => {
      drawnTexts.push(text);
    }),
  };
  return { ctx, drawnTexts };
}

describe('sessionVisualExport', () => {
  const origDocument = globalThis.document;

  afterEach(() => {
    if (origDocument === undefined) {
      delete (globalThis as { document?: Document }).document;
    } else {
      Object.defineProperty(globalThis, 'document', { value: origDocument, configurable: true, writable: true });
    }
    vi.restoreAllMocks();
  });

  it('escapes HTML special characters across title, checklist, user, assistant, thinking, and tool text', () => {
    expect(escapeHtml(`<script>"a"&'b'</script>`)).toBe('&lt;script&gt;&quot;a&quot;&amp;&#39;b&#39;&lt;/script&gt;');

    const html = renderSessionExportHtml(makeSessionDocument());
    expect(html).toContain('<!DOCTYPE html>');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<svg onload=');
    expect(html).not.toContain('<iframe src=');
    expect(html).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('&lt;svg onload=alert(2)&gt;');
    expect(html).toContain('&lt;iframe src=&quot;javascript:alert(3)&quot;&gt;&lt;/iframe&gt;');
  });

  it('includes print stylesheets in standalone HTML output', () => {
    const html = renderSessionExportHtml(makeSessionDocument());
    expect(html).toContain('@media print');
    expect(html).toContain('@page');
    expect(html).toContain('break-inside: avoid');
  });

  it('builds single-turn export documents for local and remote messages', () => {
    const localDoc = buildSingleTurnExportDocument({
      entryId: 'entry-1',
      role: 'assistant',
      content: 'Answer body',
      thinking: 'Reasoning step',
      modelLabel: 'Claude Opus',
      timestamp: '2026-12-27T10:00:00.000Z',
      source: 'local',
      title: 'Claude Opus',
      exportedAt: '2026-12-27T10:01:00.000Z',
    });
    expect(localDoc.schemaVersion).toBe(1);
    expect(localDoc.source).toBe('local');
    expect(localDoc.transcript).toHaveLength(1);
    expect(localDoc.transcript[0]).toMatchObject({
      id: 'entry-1',
      kind: 'assistant',
      modelId: 'Claude Opus',
      thinking: 'Reasoning step',
      content: 'Answer body',
    });

    const remoteDoc = buildSingleTurnExportDocument({
      entryId: 'rem-u1',
      role: 'user',
      content: 'Remote prompt',
      timestamp: Date.parse('2026-12-27T10:05:00.000Z'),
      source: 'remote',
      title: 'User',
    });
    expect(remoteDoc.source).toBe('remote');
    expect(remoteDoc.transcript[0]).toMatchObject({
      id: 'rem-u1',
      kind: 'user',
      content: 'Remote prompt',
      timestamp: '2026-12-27T10:05:00.000Z',
    });
  });

  it('returns ok: false honestly when printing is unavailable', async () => {
    delete (globalThis as { document?: Document }).document;
    expect(await printSessionExportHtml('<html></html>')).toEqual({ ok: false });

    const fakeIframe = {
      style: {} as Record<string, string>,
      setAttribute: vi.fn(),
      remove: vi.fn(),
      contentDocument: { open: vi.fn(), write: vi.fn(), close: vi.fn() },
      contentWindow: {},
    };
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: {
        body: { appendChild: vi.fn() },
        createElement: vi.fn(() => fakeIframe),
      },
    });
    expect(await printSessionExportHtml('<html></html>')).toEqual({ ok: false });
    expect(fakeIframe.remove).toHaveBeenCalled();
  });

  it('prints via a hidden iframe when print API is available', async () => {
    const printSpy = vi.fn();
    const writeSpy = vi.fn();
    const fakeIframe = {
      style: {} as Record<string, string>,
      setAttribute: vi.fn(),
      remove: vi.fn(),
      contentDocument: { open: vi.fn(), write: writeSpy, close: vi.fn() },
      contentWindow: { print: printSpy, focus: vi.fn(), addEventListener: vi.fn() },
    };
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: {
        body: { appendChild: vi.fn() },
        createElement: vi.fn(() => fakeIframe),
      },
    });

    const html = renderSessionExportHtml(makeSessionDocument());
    const result = await printSessionExportHtml(html);
    expect(result).toEqual({ ok: true });
    expect(writeSpy).toHaveBeenCalledWith(html);
    expect(printSpy).toHaveBeenCalledTimes(1);
  });

  it('returns ok: false honestly when Canvas 2D or toBlob is unavailable', async () => {
    delete (globalThis as { document?: Document }).document;
    expect(await renderExportCardPngBlob(makeSessionDocument())).toEqual({ ok: false });

    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: {
        createElement: vi.fn(() => ({
          getContext: () => null,
          toBlob: vi.fn(),
        })),
      },
    });
    expect(await renderExportCardPngBlob(makeSessionDocument())).toEqual({ ok: false });

    const { ctx } = makeFakeCanvasContext();
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: {
        createElement: vi.fn(() => ({
          width: 0,
          height: 0,
          getContext: () => ctx,
          toBlob: (cb: (b: Blob | null) => void) => cb(null),
        })),
      },
    });
    expect(await renderExportCardPngBlob(makeSessionDocument())).toEqual({ ok: false });
  });

  it('renders a 1080px PNG card and caps height at 10800px with an explicit truncation notice', async () => {
    const { ctx, drawnTexts } = makeFakeCanvasContext();
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: () => ctx,
      toBlob: (cb: (b: Blob | null) => void) => cb(new Blob(['png-bytes'], { type: 'image/png' })),
    };
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: {
        createElement: vi.fn(() => fakeCanvas),
      },
    });

    const shortResult = await renderExportCardPngBlob(makeSessionDocument());
    expect(shortResult.ok).toBe(true);
    if (shortResult.ok) {
      expect(shortResult.width).toBe(PNG_CARD_WIDTH);
      expect(shortResult.height).toBeLessThan(PNG_CARD_MAX_HEIGHT);
      expect(shortResult.truncated).toBe(false);
    }

    drawnTexts.length = 0;
    const longTranscript = Array.from({ length: 180 }, (_, idx) => ({
      id: `m-${idx}`,
      kind: (idx % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `Turn ${idx}: ${'Long transcript line for canvas cap verification. '.repeat(8)}`,
    }));
    const cappedResult = await renderExportCardPngBlob(makeSessionDocument({ transcript: longTranscript }));
    expect(cappedResult.ok).toBe(true);
    if (cappedResult.ok) {
      expect(cappedResult.width).toBe(PNG_CARD_WIDTH);
      expect(cappedResult.height).toBeLessThanOrEqual(PNG_CARD_MAX_HEIGHT);
      expect(cappedResult.truncated).toBe(true);
      expect(drawnTexts.some((t) => t.includes(`${PNG_CARD_MAX_HEIGHT}px height limit`))).toBe(true);
    }
  });

  it('routes html, print, and png through deliverSessionExport and reports honest failures', async () => {
    expect(buildExportFilename('osmat', 'My Chat', 'sess-123456', 'html')).toBe('osmat-my-chat-123456.html');
    expect(buildExportFilename('agenthub', 'My Chat', 'hub-654321', 'png')).toBe('agenthub-my-chat-654321.png');

    const session = {
      sessionId: 'sess-local-abcdef',
      title: 'Visual Pipeline',
      pinned: false,
      archived: false,
      workspaceLabel: 'Osmat',
      modelId: 'claude-opus-4-6',
      harnessMode: 'auto',
      executionPlane: 'local',
      createdAt: '2026-12-27T10:00:00.000Z',
      updatedAt: '2026-12-27T10:05:00.000Z',
      activeLeafId: 'e1',
      entries: [
        { id: 'e1', parentId: null, timestamp: '2026-12-27T10:01:00.000Z', kind: 'user', harnessMode: 'pi-minimal', content: 'Hello <world>' },
      ],
    } as PersistentChatSession;
    const formatted = formatLocalSessionExport(session, '2026-12-27T10:06:00.000Z');
    expect(formatted.htmlFilename).toMatch(/\.html$/);
    expect(formatted.pngFilename).toMatch(/\.png$/);

    const downloadFile = vi.fn(() => true);
    const htmlRes = await deliverSessionExport('html', formatted, { downloadFile });
    expect(htmlRes).toEqual({ ok: true, filename: formatted.htmlFilename });
    expect(downloadFile).toHaveBeenCalledWith(expect.stringContaining('&lt;world&gt;'), formatted.htmlFilename, 'text/html;charset=utf-8');

    const printFail = await deliverSessionExport('print', formatted, { printHtml: async () => ({ ok: false }) });
    expect(printFail).toEqual({ ok: false });

    const downloadBlob = vi.fn(() => true);
    const pngOk = await deliverSessionExport('png', formatted, {
      downloadBlob,
      renderPngBlob: async () => ({ ok: true, blob: new Blob(['png']), width: 1080, height: 400, truncated: false }),
    });
    expect(pngOk).toEqual({ ok: true, filename: formatted.pngFilename });
    expect(downloadBlob).toHaveBeenCalledTimes(1);

    const pngFail = await deliverSessionExport('png', formatted, {
      downloadBlob,
      renderPngBlob: async () => ({ ok: false }),
    });
    expect(pngFail).toEqual({ ok: false });
  });

  it('pushes honest failure toasts from runRemoteSessionExport when print or png fails', async () => {
    const remoteSession: RemoteSessionInfo = {
      hubSessionId: 'hub-999999',
      runnerId: 'runner-1',
      title: 'Remote Visual Test',
      agent: 'codex',
      model: 'gpt-5.4',
      workspacePath: '/repo/osmat',
      executionState: 'idle',
      controlConnected: true,
      hostGeneration: 'g1',
      online: true,
      lastActivityAtMs: Date.parse('2026-12-27T10:00:00.000Z'),
    };
    const items: RemoteTranscriptItem[] = [
      { id: 'r1', kind: 'user', text: 'Inspect logs', timestamp: Date.parse('2026-12-27T10:00:01.000Z') },
    ];
    const formatted = formatRemoteSessionExport({ session: remoteSession, items });
    expect(formatted.htmlFilename).toMatch(/^agenthub-.*\.html$/);
    expect(formatted.pngFilename).toMatch(/^agenthub-.*\.png$/);

    const pushToast = vi.fn();
    const okPrint = await runRemoteSessionExport('print', {
      session: remoteSession,
      runnerId: remoteSession.runnerId,
      runnerOnline: true,
      runners: [{ id: 'runner-1', deviceName: 'Office', online: true } as RemoteRunnerInfo],
      sessions: [remoteSession],
      activeTarget: { runnerId: 'runner-1', hubSessionId: 'hub-999999' },
      activeItems: items,
      pushToast,
      printHtml: async () => ({ ok: false }),
    });
    expect(okPrint).toBe(false);
    expect(pushToast).toHaveBeenCalledWith(STORE_TOAST_MESSAGES_ZH.toastSessionPrintUnavailable);

    pushToast.mockClear();
    const okPng = await runRemoteSessionExport('png', {
      session: remoteSession,
      runnerId: remoteSession.runnerId,
      runnerOnline: true,
      runners: [{ id: 'runner-1', deviceName: 'Office', online: true } as RemoteRunnerInfo],
      sessions: [remoteSession],
      activeTarget: { runnerId: 'runner-1', hubSessionId: 'hub-999999' },
      activeItems: items,
      pushToast,
      renderPngBlob: async () => ({ ok: false }),
    });
    expect(okPng).toBe(false);
    expect(pushToast).toHaveBeenCalledWith(STORE_TOAST_MESSAGES_ZH.toastSessionPngUnavailable);
  });

  it('registers all six export commands via buildExportPaletteEntries', () => {
    const called: SessionExportAction[] = [];
    const entries = buildExportPaletteEntries({
      canExport: true,
      labels: {
        exportMarkdown: 'Export Markdown',
        exportJson: 'Export JSON',
        copyMarkdown: 'Copy Markdown',
        exportHtml: 'Export HTML',
        exportPrintPdf: 'Print / PDF',
        exportPng: 'Export PNG',
      },
      onExport: (action) => called.push(action),
    });
    expect(entries.map((e) => e.id)).toEqual([
      'act-export',
      'act-export-json',
      'act-export-copy',
      'act-export-html',
      'act-export-print',
      'act-export-png',
    ]);
    for (const entry of entries) entry.run();
    expect(called).toEqual(['markdown', 'json', 'copy-markdown', 'html', 'print', 'png']);
    expect(buildExportPaletteEntries({ canExport: false, labels: entries as never, onExport: () => {} })).toEqual([]);
  });
});
