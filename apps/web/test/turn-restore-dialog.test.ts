/**
 * Unit tests for turn-level restore UI (`MessageMoreMenu`, `TurnRestoreDialog`, `CheckpointsModal`).
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { FileCheckpointRecord, PersistentChatSession, TurnRestoreResponse } from '@osmat/protocol';
import { I18nProvider } from '../src/i18n/messages';
import { MessageActionRow } from '../src/components/TimelineMessageActions';
import { TurnRestoreDialog } from '../src/components/TurnRestoreDialog';
import { CheckpointsModal } from '../src/components/CommandPaletteAndCheckpoints';
import type { OsmatProductStore } from '../src/types/product';

function renderZh(node: React.ReactElement): string {
  return renderToStaticMarkup(
    createElement(I18nProvider, { locale: 'zh', setLocale: () => {}, children: node }),
  );
}

function renderEn(node: React.ReactElement): string {
  return renderToStaticMarkup(
    createElement(I18nProvider, { locale: 'en', setLocale: () => {}, children: node }),
  );
}

describe('Turn restore UI components', () => {
  it('renders MessageActionRow with more-menu trigger when onRestoreEntry is provided', () => {
    const html = renderEn(
      createElement(MessageActionRow, {
        content: 'Apply multi-file refactor',
        quoteLabel: 'User',
        entryId: 'entry_u1',
        onRestoreEntry: vi.fn(),
        isEn: true,
      }),
    );
    expect(html).toContain('More message actions');
  });

  it('renders TurnRestoreDialog with all 3 restore modes and streaming guard in zh and en', () => {
    const mockStore: Pick<OsmatProductStore, 'previewTurnRestore' | 'restoreTurn'> = {
      previewTurnRestore: vi.fn(async (): Promise<TurnRestoreResponse> => ({
        ok: true,
        preview: true,
        mode: 'both',
        sessionId: 'sess_1',
        turnId: 'turn_1',
        targetLeafId: null,
        affectedFiles: [],
        checkpointIds: [],
        conflicts: [],
      })),
      restoreTurn: vi.fn(),
    };

    const zhHtml = renderZh(
      createElement(TurnRestoreDialog, {
        open: true,
        sessionId: 'sess_1',
        turnId: 'turn_1',
        turnLabel: '重构模块接口',
        isStreaming: true,
        store: mockStore,
        onClose: () => {},
      }),
    );
    expect(zhHtml).toContain('恢复到此步');
    expect(zhHtml).toContain('重构模块接口');
    expect(zhHtml).toContain('恢复文件与对话');
    expect(zhHtml).toContain('仅恢复文件');
    expect(zhHtml).toContain('仅恢复对话');
    expect(zhHtml).toContain('当前会话正在输出');

    const enHtml = renderEn(
      createElement(TurnRestoreDialog, {
        open: true,
        sessionId: 'sess_1',
        turnId: 'turn_1',
        turnLabel: 'Refactor API',
        isStreaming: false,
        store: mockStore,
        onClose: () => {},
      }),
    );
    expect(enHtml).toContain('Restore to this step');
    expect(enHtml).toContain('Restore files &amp; conversation');
    expect(enHtml).toContain('Restore files only');
    expect(enHtml).toContain('Restore conversation only');
  });

  it('groups linked checkpoints by turn in CheckpointsModal while preserving per-file rollback and unlinked legacy items', () => {
    const session: PersistentChatSession = {
      sessionId: 'sess_cp_1',
      title: 'Session 1',
      pinned: false,
      archived: false,
      workspaceLabel: 'ws',
      modelId: 'm1',
      harnessMode: 'auto',
      executionPlane: 'hybrid-auto',
      createdAt: '2026-12-26T00:00:00.000Z',
      updatedAt: '2026-12-26T00:00:00.000Z',
      entries: [
        {
          id: 'turn_u1',
          parentId: null,
          timestamp: '2026-12-26T00:00:00.000Z',
          kind: 'user',
          title: 'User Prompt',
          content: 'Update header and footer',
          harnessMode: 'pi-sovereign',
        },
      ],
      todos: [],
    };
    const checkpoints: FileCheckpointRecord[] = [
      {
        checkpointId: 'cp_linked_1',
        sessionId: 'sess_cp_1',
        turnId: 'turn_u1',
        entryId: 'entry_tc1',
        filePath: 'src/header.ts',
        existedBefore: true,
        existsAfter: true,
        beforeContent: '',
        afterContent: '',
        additions: 3,
        deletions: 1,
        diffPatch: '@@ -1 +1 @@\n-a\n+b',
        createdAt: '2026-12-26T00:00:01.000Z',
        rolledBack: false,
      },
      {
        checkpointId: 'cp_legacy_1',
        sessionId: 'sess_cp_1',
        filePath: 'src/legacy.ts',
        existedBefore: true,
        existsAfter: true,
        beforeContent: '',
        afterContent: '',
        additions: 1,
        deletions: 0,
        diffPatch: '',
        createdAt: '2026-12-26T00:00:00.000Z',
        rolledBack: false,
      },
    ];

    const store = {
      checkpointsModalOpen: true,
      setCheckpointsModalOpen: vi.fn(),
      activeSession: session,
      sessions: [session],
      checkpoints,
      rollbackCheckpoint: vi.fn(),
      previewTurnRestore: vi.fn(),
      restoreTurn: vi.fn(),
      connectionMode: 'server-hub',
      streamingRun: null,
    } as unknown as OsmatProductStore;

    const html = renderEn(createElement(CheckpointsModal, { store }));
    expect(html).toContain('Grouped by turn');
    expect(html).toContain('Update header and footer');
    expect(html).toContain('Restore turn');
    expect(html).toContain('Unlinked checkpoints');
    expect(html).toContain('src/header.ts');
    expect(html).toContain('src/legacy.ts');
  });
});
