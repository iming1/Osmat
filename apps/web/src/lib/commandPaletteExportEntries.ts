/**
 * Pure builder for CommandPaletteModal session export entries (`commandPaletteExportEntries.ts`).
 * Extracted from `CommandPaletteAndCheckpoints.tsx` to keep every file well below the 800-line cap.
 * Author: Tanner
 */
import type { PaletteEntry } from '../components/CommandPaletteAndCheckpoints';
import type { SessionExportAction } from './sessionExport';

export interface ExportPaletteLabels {
  exportMarkdown: string;
  exportJson: string;
  copyMarkdown: string;
  exportHtml: string;
  exportPrintPdf: string;
  exportPng: string;
}

export interface BuildExportPaletteEntriesParams {
  canExport: boolean;
  labels: ExportPaletteLabels;
  onExport: (action: SessionExportAction) => void;
}

export function buildExportPaletteEntries({
  canExport,
  labels,
  onExport,
}: BuildExportPaletteEntriesParams): PaletteEntry[] {
  if (!canExport) return [];
  return [
    {
      id: 'act-export',
      group: 'actions',
      label: labels.exportMarkdown,
      keywords: 'export markdown md 导出',
      run: () => onExport('markdown'),
    },
    {
      id: 'act-export-json',
      group: 'actions',
      label: labels.exportJson,
      keywords: 'export json backup archive 导出 备份',
      run: () => onExport('json'),
    },
    {
      id: 'act-export-copy',
      group: 'actions',
      label: labels.copyMarkdown,
      keywords: 'copy markdown clipboard export 复制 剪贴板 导出',
      run: () => onExport('copy-markdown'),
    },
    {
      id: 'act-export-html',
      group: 'actions',
      label: labels.exportHtml,
      keywords: 'export html webpage standalone 导出 网页',
      run: () => onExport('html'),
    },
    {
      id: 'act-export-print',
      group: 'actions',
      label: labels.exportPrintPdf,
      keywords: 'print pdf export save 打印 导出',
      run: () => onExport('print'),
    },
    {
      id: 'act-export-png',
      group: 'actions',
      label: labels.exportPng,
      keywords: 'export png image card share screenshot 导出 图片 长图 分享',
      run: () => onExport('png'),
    },
  ];
}
