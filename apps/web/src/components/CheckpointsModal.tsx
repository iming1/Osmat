/**
 * Osmat v2.0.0 — CheckpointsModal extracted from CommandPaletteAndCheckpoints.tsx to stay under the 800-line gate.
 * Built with native <dialog> (showModal + closedby="any" + returnValue reset + light-dismiss fallback).
 * Author: Tanner
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import '../i18n/registerModalMessages';
import { useI18n } from '../i18n/messages';
import { annotateUnifiedLines, parseAllUnifiedDiffs } from '../lib/universalDiffParser';
import { useCheckpointDiffs } from '../state/useCheckpointDiffs';
import type { OsmatProductStore } from '../types/product';
import { useNativeModalDialog } from '../utils/useNativeModalDialog';
import {
  CheckpointRollbackButton,
  useCheckpointRollbackController,
} from './CheckpointRollbackControl';
import { IconClose, IconRestore } from './Icons';
import { TurnRestoreDialog } from './TurnRestoreDialog';
import { UnifiedDiffViewer } from './UnifiedDiffViewer';

export function CheckpointsModal({ store }: { store: OsmatProductStore }) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const [scope, setScope] = useState<'session' | 'all'>('session');
  const [groupByTurn, setGroupByTurn] = useState(true);
  const [restoreTurnTarget, setRestoreTurnTarget] = useState<{ sessionId: string; turnId: string; label?: string } | null>(null);
  const rollback = useCheckpointRollbackController(store.rollbackCheckpoint);

  useNativeModalDialog(dialogRef, store.checkpointsModalOpen, () => store.setCheckpointsModalOpen(false), {
    resetReturnValue: true,
  });

  useEffect(() => {
    if (!store.checkpointsModalOpen) {
      rollback.cancelConfirm();
      setRestoreTurnTarget(null);
    }
  }, [store.checkpointsModalOpen, rollback.cancelConfirm]);

  const sessionId = store.activeSession?.sessionId ?? '';
  const sessionList = useMemo(
    () => (sessionId ? store.checkpoints.filter((c) => c.sessionId === sessionId) : []),
    [store.checkpoints, sessionId]
  );
  const effectiveList = scope === 'session' && sessionId ? sessionList : store.checkpoints;
  const diffs = useCheckpointDiffs(effectiveList, scope === 'session' ? sessionId : '', store.checkpointsModalOpen);
  const hasLinkedTurns = useMemo(() => effectiveList.some((cp) => Boolean(cp.turnId)), [effectiveList]);
  const entryLabelById = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of store.sessions ?? []) {
      for (const e of s.entries ?? []) {
        if (e.kind === 'user' && e.content) {
          map.set(`${s.sessionId}:${e.id}`, e.content.replace(/\s+/g, ' ').trim().slice(0, 72));
        }
      }
    }
    return map;
  }, [store.sessions]);
  const groupedTurns = useMemo(() => {
    const groups: Array<{ key: string; sessionId: string; turnId?: string; label: string; items: typeof effectiveList }> = [];
    const byKey = new Map<string, (typeof groups)[number]>();
    for (const cp of effectiveList) {
      const key = cp.turnId ? `${cp.sessionId}:${cp.turnId}` : '__unlinked__';
      let grp = byKey.get(key);
      if (!grp) {
        const label = cp.turnId
          ? (entryLabelById.get(key) || (isEn ? `Turn ${cp.turnId.slice(-8)}` : `轮次 ${cp.turnId.slice(-8)}`))
          : (isEn ? 'Unlinked checkpoints' : '未关联轮次');
        grp = { key, sessionId: cp.sessionId, ...(cp.turnId ? { turnId: cp.turnId } : {}), label, items: [] };
        byKey.set(key, grp);
        groups.push(grp);
      }
      grp.items.push(cp);
    }
    return groups;
  }, [effectiveList, entryLabelById, isEn]);
  const canTurnRestore = Boolean(store.restoreTurn && store.previewTurnRestore && store.connectionMode === 'server-hub');
  const isStreaming = store.streamingRun !== null;

  const renderCheckpointCard = (cp: (typeof effectiveList)[number]) => (
    <section key={cp.checkpointId} className="stat-tile" style={{ gap: 10 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <code style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--remote-ink)', wordBreak: 'break-all' }}>{cp.filePath}</code>
          <span className="remote-diff-badge tabular">
            <span className="diff-add">+{cp.additions}</span><span className="diff-del">-{cp.deletions}</span>
          </span>
          {cp.rolledBack ? <span className="pill pill-muted">{t.checkpointsRolledBack}</span> : null}
        </div>
        <CheckpointRollbackButton
          checkpointId={cp.checkpointId}
          rolledBack={cp.rolledBack}
          confirming={rollback.isConfirming(cp.checkpointId)}
          busy={rollback.isBusy(cp.checkpointId)}
          isEn={isEn}
          variant="modal"
          rollbackLabel={t.checkpointsRollbackBtn}
          restoredLabel={t.checkpointsRestored}
          rollingBackLabel={t.checkpointsRollingBack}
          onRequestConfirm={rollback.requestConfirm}
          onCancelConfirm={rollback.cancelConfirm}
          onConfirmRollback={(id) => { void rollback.confirmRollback(id); }}
        />
      </div>
      {(() => {
        const patch = diffs.patch(cp);
        if (!patch) return null;
        const parsed = parseAllUnifiedDiffs(patch, cp.filePath)[0];
        const lines = parsed?.lines ?? annotateUnifiedLines(patch.split(/\r?\n/)).lines;
        return (
          <UnifiedDiffViewer
            lines={lines} patch={patch} filePath={cp.filePath}
            maxInitialLines={140} isEn={isEn} showCopy compact
            ariaLabel={isEn ? `Checkpoint diff for ${cp.filePath}` : `检查点差异：${cp.filePath}`}
            onCommentLine={(comment) => {
              store.addQuote(comment.label, comment.quoteText);
              store.pushToast(isEn ? `Quoted ${comment.label}` : `已添加到引用：${comment.label}`);
            }}
          />
        );
      })()}
    </section>
  );

  return (
    <dialog ref={dialogRef} className="v2-dialog checkpoints-dialog" aria-labelledby="osmat-checkpoints-title" {...({ closedby: 'any' } as Record<string, string>)}>
      <div className="remote-modal-header">
        <div>
          <h2 id="osmat-checkpoints-title" style={{ margin: 0, fontSize: 17, fontWeight: 600 }}>{t.checkpointsTitle}</h2>
          <div className="muted-text" style={{ fontSize: 12 }}>{t.checkpointsSubtitle}</div>
        </div>
        <button type="button" className="remote-modal-close" aria-label={t.checkpointsCloseAria} onClick={() => dialogRef.current?.close()}>
          <IconClose size={16} />
        </button>
      </div>

      <div className="remote-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {sessionId || hasLinkedTurns ? (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            {sessionId ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <button type="button" aria-pressed={scope === 'session'} className={`btn btn-compact ${scope === 'session' ? 'btn-primary' : 'btn-subtle'}`} onClick={() => setScope('session')}>
                  {t.checkpointsScopeSession(sessionList.length)}
                </button>
                <button type="button" aria-pressed={scope === 'all'} className={`btn btn-compact ${scope === 'all' ? 'btn-primary' : 'btn-subtle'}`} onClick={() => setScope('all')}>
                  {t.checkpointsScopeAll(store.checkpoints.length)}
                </button>
              </div>
            ) : <span />}
            {hasLinkedTurns ? (
              <button
                type="button"
                aria-pressed={groupByTurn}
                className={`btn btn-compact ${groupByTurn ? 'btn-primary' : 'btn-subtle'}`}
                onClick={() => setGroupByTurn((prev) => !prev)}
              >
                {groupByTurn ? (isEn ? 'Grouped by turn' : '按轮次分组') : (isEn ? 'Flat list' : '按文件平铺')}
              </button>
            ) : null}
          </div>
        ) : null}

        {diffs.loading ? <span role="status">{t.checkpointsDiffLoading}</span> :
          effectiveList.some(cp => cp.diffDeferred && !diffs.patch(cp)) ? (
            <button type="button" className="btn btn-compact" onClick={diffs.retry}>{t.checkpointsDiffRetry}</button>
          ) : null}
        {effectiveList.length === 0 ? (
          <div className="stat-tile" style={{ padding: '22px 18px', textAlign: 'center' }}>
            <strong style={{ fontSize: 14 }}>{t.checkpointsEmptyTitle}</strong>
            <span className="muted-text">{t.checkpointsEmptyDesc}</span>
          </div>
        ) : groupByTurn && hasLinkedTurns ? (
          groupedTurns.map((group) => {
            const activeCount = group.items.filter((cp) => !cp.rolledBack).length;
            return (
              <div key={group.key} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, padding: '2px 2px 0' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                    <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--remote-ink)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {group.label}
                    </span>
                    <span className="pill pill-muted tabular">{group.items.length}</span>
                  </div>
                  {group.turnId && canTurnRestore ? (
                    <button
                      type="button"
                      className="btn btn-compact btn-subtle"
                      disabled={isStreaming || activeCount === 0}
                      onClick={() => setRestoreTurnTarget({ sessionId: group.sessionId, turnId: group.turnId!, label: group.label })}
                    >
                      <IconRestore size={13} />
                      <span>{isEn ? 'Restore turn' : '恢复此轮'}</span>
                    </button>
                  ) : null}
                </div>
                {group.items.map(renderCheckpointCard)}
              </div>
            );
          })
        ) : (
          effectiveList.map(renderCheckpointCard)
        )}
      </div>
      {restoreTurnTarget ? (
        <TurnRestoreDialog
          open
          sessionId={restoreTurnTarget.sessionId}
          turnId={restoreTurnTarget.turnId}
          turnLabel={restoreTurnTarget.label}
          isStreaming={isStreaming}
          store={store}
          onClose={() => setRestoreTurnTarget(null)}
        />
      ) : null}
    </dialog>
  );
}
