/**
 * Visual session export submodule (`sessionVisualExport.ts`).
 * Renders `SessionExportDocument` to escaped standalone HTML with print styles,
 * prints to PDF via a hidden iframe, and renders native Canvas 2D PNG cards
 * (1080px wide, capped at 10800px with an explicit truncation notice).
 * Author: Tanner
 */
import type {
  SessionExportDocument,
  SessionExportSource,
  SessionExportTranscriptItem,
} from './sessionExport';

export const PNG_CARD_WIDTH = 1080;
export const PNG_CARD_MAX_HEIGHT = 10800;

const CARD_PAD_X = 48;
const CARD_PAD_Y = 44;
const CONTENT_WIDTH = PNG_CARD_WIDTH - CARD_PAD_X * 2;
const INNER_PAD_X = 28;
const INNER_PAD_Y = 22;
const BLOCK_GAP = 18;
const TRUNCATION_BANNER_HEIGHT = 84;
const FOOTER_HEIGHT = 44;

export type PngCardRenderResult =
  | { ok: true; blob: Blob; width: number; height: number; truncated: boolean }
  | { ok: false };

export interface SingleTurnExportInput {
  entryId: string;
  role: 'user' | 'assistant';
  content: string;
  thinking?: string;
  modelLabel?: string;
  timestamp?: string | number;
  source?: SessionExportSource;
  title?: string;
  exportedAt?: string;
}

export function escapeHtml(value: string): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizeTimestamp(value?: string | number): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    return value.trim();
  }
  return undefined;
}

export function buildSingleTurnExportDocument(input: SingleTurnExportInput): SessionExportDocument {
  const source: SessionExportSource = input.source ?? 'local';
  const exportedAt = input.exportedAt ?? new Date().toISOString();
  const timestamp = normalizeTimestamp(input.timestamp);
  const roleLabel = input.role === 'user' ? 'User' : (input.modelLabel?.trim() || 'Assistant');
  const title = input.title?.trim() || `${roleLabel} Message`;

  const item: SessionExportTranscriptItem = {
    id: input.entryId || 'message',
    kind: input.role,
    ...(timestamp ? { timestamp } : {}),
    ...(input.role === 'assistant' && input.modelLabel ? { modelId: input.modelLabel } : {}),
    ...(input.role === 'assistant' && input.thinking?.trim() ? { thinking: input.thinking } : {}),
    content: input.content ?? '',
  };

  return {
    schemaVersion: 1,
    source,
    exportedAt,
    session: {
      id: input.entryId || 'message',
      title,
      ...(input.modelLabel ? { model: input.modelLabel } : {}),
      ...(timestamp ? { updatedAt: timestamp } : {}),
    },
    checklist: [],
    transcript: [item],
  };
}

function collectMetadataEntries(doc: SessionExportDocument): Array<{ label: string; value: string }> {
  const meta: Array<{ label: string; value: string }> = [
    { label: 'Source', value: doc.source === 'remote' ? 'AgentHub Remote' : 'Osmat Local' },
    { label: 'Session ID', value: doc.session.id },
  ];
  if (doc.session.agent) meta.push({ label: 'Agent', value: doc.session.agent });
  if (doc.session.model) meta.push({ label: 'Model', value: doc.session.model });
  if (doc.session.runnerLabel || doc.session.runnerId) {
    meta.push({
      label: 'Workstation',
      value: doc.session.runnerLabel && doc.session.runnerId && doc.session.runnerLabel !== doc.session.runnerId
        ? `${doc.session.runnerLabel} (${doc.session.runnerId})`
        : (doc.session.runnerLabel || doc.session.runnerId || ''),
    });
  }
  if (doc.session.workspacePath) meta.push({ label: 'Workspace', value: doc.session.workspacePath });
  if (doc.session.updatedAt) meta.push({ label: 'Updated', value: doc.session.updatedAt });
  meta.push({ label: 'Exported', value: doc.exportedAt });
  return meta;
}

function checklistSymbol(status: string): string {
  if (status === 'completed') return '[x]';
  if (status === 'in_progress') return '[-]';
  if (status === 'failed') return '[!]';
  return '[ ]';
}

function renderTranscriptItemHtml(item: SessionExportTranscriptItem, doc: SessionExportDocument): string {
  const tsHtml = item.timestamp ? `<span class="turn-time">${escapeHtml(item.timestamp)}</span>` : '';
  if (item.kind === 'user') {
    return `<section class="turn-card is-user">
      <header class="turn-head"><span class="turn-role">User</span>${tsHtml}</header>
      <div class="turn-body">${escapeHtml(item.content ?? '')}</div>
    </section>`;
  }
  if (item.kind === 'assistant') {
    const modelTag = item.modelId || doc.session.model || doc.session.agent || 'Assistant';
    const thinkingHtml = item.thinking
      ? `<details class="thinking-block"><summary>Thinking</summary><pre class="thinking-pre">${escapeHtml(item.thinking)}</pre></details>`
      : '';
    return `<section class="turn-card is-assistant">
      <header class="turn-head"><span class="turn-role">Assistant · ${escapeHtml(modelTag)}</span>${tsHtml}</header>
      ${thinkingHtml}
      ${item.content ? `<div class="turn-body">${escapeHtml(item.content)}</div>` : ''}
    </section>`;
  }
  if (item.kind === 'tool_call') {
    const jsonText = JSON.stringify(item.toolInput ?? {}, null, 2);
    return `<section class="turn-card is-tool">
      <header class="turn-head"><span class="turn-role">Tool Call · ${escapeHtml(item.toolName ?? 'tool')}</span>${tsHtml}</header>
      <pre class="code-block">${escapeHtml(jsonText)}</pre>
    </section>`;
  }
  if (item.kind === 'tool_result') {
    const status = item.status ?? 'completed';
    const body = item.diff || item.output || '';
    return `<section class="turn-card is-tool">
      <header class="turn-head"><span class="turn-role">Tool Result · ${escapeHtml(item.toolName ?? 'tool')} [${escapeHtml(status)}]</span>${tsHtml}</header>
      ${body ? `<pre class="code-block">${escapeHtml(body)}</pre>` : ''}
    </section>`;
  }
  if (item.kind === 'tool') {
    const status = item.status ? ` [${item.status}]` : '';
    const parts: string[] = [];
    if (item.description) parts.push(`<div class="turn-body">${escapeHtml(item.description)}</div>`);
    if (item.command) parts.push(`<pre class="code-block">${escapeHtml(item.command)}</pre>`);
    if (item.diff) parts.push(`<pre class="code-block">${escapeHtml(item.diff)}</pre>`);
    const output = item.output || (!item.command && !item.diff ? item.content : '');
    if (output) parts.push(`<pre class="code-block">${escapeHtml(output)}</pre>`);
    return `<section class="turn-card is-tool">
      <header class="turn-head"><span class="turn-role">Tool · ${escapeHtml(item.title ?? 'tool')}${escapeHtml(status)}</span>${tsHtml}</header>
      ${parts.join('\n')}
    </section>`;
  }
  const label = item.kind === 'compaction' ? 'Context Checkpoint' : 'System';
  return `<section class="turn-card is-system">
    <header class="turn-head"><span class="turn-role">${escapeHtml(label)}</span>${tsHtml}</header>
    <div class="turn-body">${escapeHtml(item.content ?? '')}</div>
  </section>`;
}

export function renderSessionExportHtml(doc: SessionExportDocument): string {
  const title = escapeHtml(doc.session.title || 'Osmat Session');
  const metaHtml = collectMetadataEntries(doc)
    .map((m) => `<div class="meta-item"><span class="meta-label">${escapeHtml(m.label)}</span><span class="meta-value">${escapeHtml(m.value)}</span></div>`)
    .join('\n');
  const checklistHtml = doc.checklist.length > 0
    ? `<section class="checklist-card">
        <h2>${doc.source === 'remote' ? 'Plan' : 'Checklist'}</h2>
        <ul>${doc.checklist.map((item) => `<li><code>${escapeHtml(checklistSymbol(item.status))}</code> ${escapeHtml(item.title)}</li>`).join('')}</ul>
      </section>`
    : '';
  const transcriptHtml = doc.transcript.map((item) => renderTranscriptItemHtml(item, doc)).join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title}</title>
<style>
  :root {
    color-scheme: light;
    --bg: #f8fafc;
    --surface: #ffffff;
    --surface-user: #eef2ff;
    --surface-tool: #f1f5f9;
    --surface-system: #fffbeb;
    --border: #dbe3ee;
    --ink: #0f172a;
    --muted: #475569;
    --accent: #1d4ed8;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 32px 20px 56px;
    background: var(--bg);
    color: var(--ink);
    font: 400 15px/1.65 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  }
  .export-shell {
    max-width: 860px;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  .export-header, .checklist-card, .turn-card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 18px 20px;
  }
  .export-header h1 {
    margin: 0 0 12px;
    font-size: 22px;
    font-weight: 600;
    line-height: 1.3;
    word-break: break-word;
  }
  .meta-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
    gap: 8px 16px;
    font-size: 13px;
  }
  .meta-item { display: flex; flex-direction: column; gap: 2px; }
  .meta-label { color: var(--muted); font-weight: 500; font-size: 12px; }
  .meta-value { color: var(--ink); font-weight: 400; word-break: break-all; }
  .checklist-card h2 { margin: 0 0 10px; font-size: 15px; font-weight: 600; }
  .checklist-card ul { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 6px; }
  .turn-card.is-user { background: var(--surface-user); }
  .turn-card.is-tool { background: var(--surface-tool); }
  .turn-card.is-system { background: var(--surface-system); }
  .turn-head {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 12px;
    margin-bottom: 10px;
    font-size: 13px;
  }
  .turn-role { font-weight: 600; color: var(--accent); }
  .turn-time { color: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums; }
  .turn-body { white-space: pre-wrap; word-break: break-word; }
  .thinking-block {
    margin: 0 0 10px;
    padding: 10px 12px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: #f8fafc;
  }
  .thinking-block summary { cursor: pointer; font-weight: 500; color: var(--muted); font-size: 13px; }
  .thinking-pre, .code-block {
    margin: 8px 0 0;
    padding: 12px;
    border-radius: 8px;
    background: #0f172a;
    color: #f8fafc;
    font: 400 13px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    white-space: pre-wrap;
    word-break: break-word;
    overflow-x: auto;
  }
  .export-footer { text-align: right; color: var(--muted); font-size: 12px; }
  @media print {
    @page { margin: 14mm; }
    body { padding: 0; background: #ffffff; color: #111827; font-size: 12pt; }
    .export-shell { max-width: none; gap: 10px; }
    .export-header, .checklist-card, .turn-card { break-inside: avoid; page-break-inside: avoid; border-color: #cbd5e1; }
    .code-block, .thinking-pre { background: #f8fafc; color: #111827; border: 1px solid #cbd5e1; }
  }
</style>
</head>
<body>
  <main class="export-shell">
    <header class="export-header">
      <h1>${title}</h1>
      <div class="meta-grid">${metaHtml}</div>
    </header>
    ${checklistHtml}
    ${transcriptHtml}
    <footer class="export-footer">Exported by Osmat</footer>
  </main>
</body>
</html>
`;
}

export async function printSessionExportHtml(html: string): Promise<{ ok: boolean }> {
  if (typeof document === 'undefined' || !document.body || typeof document.createElement !== 'function') {
    return { ok: false };
  }
  let iframe: HTMLIFrameElement | null = null;
  const cleanup = () => {
    try {
      iframe?.remove();
    } catch {
      // Ignore cleanup failures in restricted DOMs.
    }
    iframe = null;
  };

  try {
    iframe = document.createElement('iframe');
    iframe.setAttribute('aria-hidden', 'true');
    iframe.style.position = 'fixed';
    iframe.style.right = '0';
    iframe.style.bottom = '0';
    iframe.style.width = '0';
    iframe.style.height = '0';
    iframe.style.border = '0';
    document.body.appendChild(iframe);

    const frameDoc = iframe.contentDocument;
    const frameWin = iframe.contentWindow;
    if (!frameDoc || !frameWin || typeof frameWin.print !== 'function') {
      cleanup();
      return { ok: false };
    }
    frameDoc.open();
    frameDoc.write(html);
    frameDoc.close();

    frameWin.addEventListener?.('afterprint', cleanup, { once: true });
    frameWin.focus?.();
    frameWin.print();
    if (typeof setTimeout === 'function') {
      setTimeout(cleanup, 1500);
    }
    return { ok: true };
  } catch {
    cleanup();
    return { ok: false };
  }
}

interface CanvasBlock {
  role: string;
  timestamp?: string;
  bg: string;
  border: string;
  roleColor: string;
  bodyLines: string[];
  height: number;
}

function measureWidth(ctx: CanvasRenderingContext2D, text: string, fallbackCharWidth: number): number {
  if (typeof ctx.measureText === 'function') {
    const measured = ctx.measureText(text)?.width;
    if (typeof measured === 'number' && Number.isFinite(measured) && measured > 0) {
      return measured;
    }
  }
  let est = 0;
  for (const ch of text) {
    est += ch.charCodeAt(0) > 255 ? fallbackCharWidth * 1.65 : fallbackCharWidth;
  }
  return est;
}

function wrapTextToLines(
  ctx: CanvasRenderingContext2D,
  raw: string,
  maxWidth: number,
  fallbackCharWidth: number,
): string[] {
  const out: string[] = [];
  const paragraphs = String(raw ?? '').replace(/\r\n/g, '\n').split('\n');
  for (const para of paragraphs) {
    if (!para) {
      out.push('');
      continue;
    }
    let current = '';
    for (const ch of para) {
      const candidate = current + ch;
      if (current && measureWidth(ctx, candidate, fallbackCharWidth) > maxWidth) {
        out.push(current);
        current = ch;
      } else {
        current = candidate;
      }
    }
    if (current) out.push(current);
  }
  return out.length > 0 ? out : [''];
}

function formatTranscriptItemPlainBody(item: SessionExportTranscriptItem): string {
  if (item.kind === 'user') return item.content ?? '';
  if (item.kind === 'assistant') {
    return item.thinking ? `[Thinking]\n${item.thinking}\n\n${item.content ?? ''}`.trim() : (item.content ?? '');
  }
  if (item.kind === 'tool_call') {
    return JSON.stringify(item.toolInput ?? {}, null, 2);
  }
  if (item.kind === 'tool_result') {
    return item.diff || item.output || '';
  }
  if (item.kind === 'tool') {
    return [item.description, item.command, item.diff, item.output || item.content].filter(Boolean).join('\n\n');
  }
  return item.content ?? '';
}

function resolveTranscriptBlockVisual(item: SessionExportTranscriptItem, doc: SessionExportDocument) {
  if (item.kind === 'user') {
    return { role: 'User', bg: '#eef2ff', border: '#c7d2fe', roleColor: '#1d4ed8' };
  }
  if (item.kind === 'assistant') {
    const label = item.modelId || doc.session.model || doc.session.agent || 'Assistant';
    return { role: `Assistant · ${label}`, bg: '#ffffff', border: '#dbe3ee', roleColor: '#0f172a' };
  }
  if (item.kind === 'tool_call' || item.kind === 'tool_result' || item.kind === 'tool') {
    const name = item.toolName || item.title || 'tool';
    const status = item.status ? ` [${item.status}]` : '';
    return { role: `Tool · ${name}${status}`, bg: '#f1f5f9', border: '#cbd5e1', roleColor: '#334155' };
  }
  return {
    role: item.kind === 'compaction' ? 'Context Checkpoint' : 'System',
    bg: '#fffbeb',
    border: '#fde68a',
    roleColor: '#92400e',
  };
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  if (typeof ctx.beginPath !== 'function') {
    ctx.fillRect(x, y, w, h);
    return;
  }
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
}

export async function renderExportCardPngBlob(doc: SessionExportDocument): Promise<PngCardRenderResult> {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    return { ok: false };
  }
  const canvas = document.createElement('canvas');
  if (!canvas || typeof canvas.getContext !== 'function' || typeof canvas.toBlob !== 'function') {
    return { ok: false };
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return { ok: false };

  const titleFont = '600 30px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif';
  const metaFont = '400 18px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif';
  const roleFont = '600 20px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif';
  const bodyFont = '400 22px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif';

  const innerWidth = CONTENT_WIDTH - INNER_PAD_X * 2;
  ctx.font = titleFont;
  const titleLines = wrapTextToLines(ctx, doc.session.title || 'Osmat Session', innerWidth, 17);
  ctx.font = metaFont;
  const metaText = collectMetadataEntries(doc)
    .slice(0, 5)
    .map((m) => `${m.label}: ${m.value}`)
    .join('  ·  ');
  const metaLines = wrapTextToLines(ctx, metaText, innerWidth, 10.5);
  const headerHeight = INNER_PAD_Y * 2 + titleLines.length * 40 + 10 + metaLines.length * 28;

  let cursorY = CARD_PAD_Y + headerHeight + BLOCK_GAP;
  const maxBodyBottom = PNG_CARD_MAX_HEIGHT - CARD_PAD_Y - FOOTER_HEIGHT - TRUNCATION_BANNER_HEIGHT - BLOCK_GAP;
  const renderedBlocks: CanvasBlock[] = [];
  let truncated = false;

  ctx.font = bodyFont;
  const allItems: Array<{ role: string; timestamp?: string; bg: string; border: string; roleColor: string; body: string }> = [];
  if (doc.checklist.length > 0) {
    allItems.push({
      role: doc.source === 'remote' ? 'Plan' : 'Checklist',
      bg: '#ffffff',
      border: '#dbe3ee',
      roleColor: '#0f172a',
      body: doc.checklist.map((c) => `${checklistSymbol(c.status)} ${c.title}`).join('\n'),
    });
  }
  for (const item of doc.transcript) {
    const visual = resolveTranscriptBlockVisual(item, doc);
    allItems.push({ ...visual, timestamp: item.timestamp, body: formatTranscriptItemPlainBody(item) });
  }

  const lineHeight = 32;
  const headHeight = 34;

  for (const item of allItems) {
    const allLines = wrapTextToLines(ctx, item.body, innerWidth, 13);
    const available = maxBodyBottom - cursorY;
    const minBlockHeight = INNER_PAD_Y * 2 + headHeight + lineHeight;
    if (available < minBlockHeight) {
      truncated = true;
      break;
    }
    const maxLinesThatFit = Math.max(1, Math.floor((available - INNER_PAD_Y * 2 - headHeight) / lineHeight));
    const lines = allLines.length > maxLinesThatFit ? allLines.slice(0, maxLinesThatFit) : allLines;
    const blockHeight = INNER_PAD_Y * 2 + headHeight + lines.length * lineHeight;
    renderedBlocks.push({
      role: item.role,
      timestamp: item.timestamp,
      bg: item.bg,
      border: item.border,
      roleColor: item.roleColor,
      bodyLines: lines,
      height: blockHeight,
    });
    cursorY += blockHeight + BLOCK_GAP;
    if (allLines.length > maxLinesThatFit) {
      truncated = true;
      break;
    }
  }

  const totalHeight = Math.min(
    PNG_CARD_MAX_HEIGHT,
    cursorY + (truncated ? TRUNCATION_BANNER_HEIGHT + BLOCK_GAP : 0) + FOOTER_HEIGHT + CARD_PAD_Y,
  );

  canvas.width = PNG_CARD_WIDTH;
  canvas.height = totalHeight;

  ctx.fillStyle = '#f8fafc';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  // Header card
  let drawY = CARD_PAD_Y;
  ctx.fillStyle = '#ffffff';
  ctx.strokeStyle = '#dbe3ee';
  ctx.lineWidth = 2;
  drawRoundedRect(ctx, CARD_PAD_X, drawY, CONTENT_WIDTH, headerHeight, 16);

  ctx.textBaseline = 'top';
  ctx.fillStyle = '#0f172a';
  ctx.font = titleFont;
  let textY = drawY + INNER_PAD_Y;
  for (const line of titleLines) {
    ctx.fillText(line, CARD_PAD_X + INNER_PAD_X, textY);
    textY += 40;
  }
  textY += 10;
  ctx.fillStyle = '#475569';
  ctx.font = metaFont;
  for (const line of metaLines) {
    ctx.fillText(line, CARD_PAD_X + INNER_PAD_X, textY);
    textY += 28;
  }
  drawY += headerHeight + BLOCK_GAP;

  // Content cards
  for (const block of renderedBlocks) {
    ctx.fillStyle = block.bg;
    ctx.strokeStyle = block.border;
    ctx.lineWidth = 1.5;
    drawRoundedRect(ctx, CARD_PAD_X, drawY, CONTENT_WIDTH, block.height, 14);

    let y = drawY + INNER_PAD_Y;
    ctx.font = roleFont;
    ctx.fillStyle = block.roleColor;
    ctx.fillText(block.role, CARD_PAD_X + INNER_PAD_X, y);
    if (block.timestamp) {
      ctx.font = metaFont;
      ctx.fillStyle = '#475569';
      const tsWidth = measureWidth(ctx, block.timestamp, 10);
      ctx.fillText(block.timestamp, CARD_PAD_X + CONTENT_WIDTH - INNER_PAD_X - tsWidth, y + 2);
    }
    y += headHeight;

    ctx.font = bodyFont;
    ctx.fillStyle = '#0f172a';
    for (const line of block.bodyLines) {
      ctx.fillText(line, CARD_PAD_X + INNER_PAD_X, y);
      y += lineHeight;
    }
    drawY += block.height + BLOCK_GAP;
  }

  if (truncated) {
    ctx.fillStyle = '#fef2f2';
    ctx.strokeStyle = '#fca5a5';
    ctx.lineWidth = 1.5;
    drawRoundedRect(ctx, CARD_PAD_X, drawY, CONTENT_WIDTH, TRUNCATION_BANNER_HEIGHT, 12);
    ctx.font = roleFont;
    ctx.fillStyle = '#991b1b';
    ctx.fillText(
      `Content truncated at ${PNG_CARD_MAX_HEIGHT}px height limit`,
      CARD_PAD_X + INNER_PAD_X,
      drawY + 18,
    );
    ctx.font = metaFont;
    ctx.fillStyle = '#7f1d1d';
    ctx.fillText(
      'Export as standalone HTML or Markdown for the complete transcript.',
      CARD_PAD_X + INNER_PAD_X,
      drawY + 48,
    );
    drawY += TRUNCATION_BANNER_HEIGHT + BLOCK_GAP;
  }

  ctx.font = metaFont;
  ctx.fillStyle = '#475569';
  ctx.fillText('Exported by Osmat', CARD_PAD_X + INNER_PAD_X, drawY + 8);

  try {
    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((result) => resolve(result), 'image/png');
    });
    if (!blob) return { ok: false };
    return { ok: true, blob, width: canvas.width, height: canvas.height, truncated };
  } catch {
    return { ok: false };
  }
}
