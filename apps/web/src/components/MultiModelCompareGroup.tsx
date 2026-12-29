/**
 * Osmat — Responsive Multi-Model Side-by-Side Comparison Cards (`MultiModelCompareGroup.tsx`).
 * Renders both live parallel streaming runs and persisted sibling assistant replies sharing a
 * user `parentId` (or `compareGroupId`).
 * - Desktop (1440x900): horizontal columns, 2x2 grid, or fold back to `< 1/N >` branch pager.
 * - Mobile (390x844): segmented tabs (`role="tablist"`) + single card (`role="tabpanel"`), zero overflow.
 * - Browse vs Promote: reading/scrolling/tab-switching NEVER mutates `activeLeafId`; explicit
 *   promote button sets `activeLeafId` to that model's entry for follow-up turns.
 * Author: Tanner
 */
import { memo, useId, useMemo, useState } from 'react';
import { classifyRunError, type ModelDescriptor, type SessionTreeEntry, type WireTokenUsage } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import type { ActiveCompareRun, CompareTargetLiveState } from '../types/product';
import { handleRovingTabKeyDown } from '../utils/useAccessibleOverlay';
import { IconAlertFence, IconCheck, IconCopy, IconLayers, IconRefresh, IconStop } from './Icons';
import { MarkdownView } from './MarkdownView';
import { ModelVendorIcon } from './ModelVendorIcon';
import { ThinkingBlock } from './TimelineToolGroupCard';

export type CompareDesktopLayout = 'horizontal' | 'grid';

export interface HistoricalCompareGroup {
  userEntryId: string;
  compareGroupId?: string;
  siblings: SessionTreeEntry[];
  hasExplicitCompareGroup: boolean;
}

/**
 * Indexes groups of >= 2 sibling assistant entries sharing the same user `parentId`
 * (covering both `POST /v1/runs/compare` groups and legacy `Retry with model…` siblings).
 */
export function buildCompareSiblingMap(
  allEntries: ReadonlyArray<SessionTreeEntry>,
): Map<string, HistoricalCompareGroup> {
  const byAssistantId = new Map<string, HistoricalCompareGroup>();
  if (allEntries.length < 2) return byAssistantId;

  const entryById = new Map<string, SessionTreeEntry>();
  for (const e of allEntries) entryById.set(e.id, e);

  const resolveOwningUserId = (entry: SessionTreeEntry): string | null => {
    let cur: SessionTreeEntry | undefined = entry;
    const seen = new Set<string>();
    while (cur && cur.parentId && !seen.has(cur.id)) {
      seen.add(cur.id);
      const parent = entryById.get(cur.parentId);
      if (!parent) return cur.parentId;
      if (parent.kind === 'user') return parent.id;
      cur = parent;
    }
    return entry.parentId ?? null;
  };

  const groupsByUser = new Map<string, SessionTreeEntry[]>();
  for (const entry of allEntries) {
    if (entry.kind !== 'assistant') continue;
    const ownerUserId = resolveOwningUserId(entry);
    if (!ownerUserId) continue;
    const list = groupsByUser.get(ownerUserId);
    if (list) list.push(entry);
    else groupsByUser.set(ownerUserId, [entry]);
  }

  for (const [userEntryId, siblings] of groupsByUser) {
    if (siblings.length < 2) continue;
    const explicitGroupId = siblings.find((s) => Boolean(s.compareGroupId))?.compareGroupId;
    const group: HistoricalCompareGroup = {
      userEntryId,
      ...(explicitGroupId ? { compareGroupId: explicitGroupId } : {}),
      siblings,
      hasExplicitCompareGroup: Boolean(explicitGroupId),
    };
    for (const s of siblings) {
      byAssistantId.set(s.id, group);
    }
  }
  return byAssistantId;
}

function formatNullableMs(ms: number | null | undefined): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return null;
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

function formatNullableTokens(usage: WireTokenUsage | null | undefined): string | null {
  if (!usage || usage.reported === false) return null;
  const out = usage.outputTokens;
  if (!Number.isFinite(out) || out <= 0) return null;
  return `${out} tok`;
}

interface CompareCardItem {
  key: string;
  modelId: string;
  displayName: string;
  provider?: string;
  status: 'streaming' | 'completed' | 'failed' | 'aborted';
  runId?: string;
  entryId?: string | null;
  content: string;
  thinking?: string;
  errorMessage?: string;
  errorCode?: SessionTreeEntry['errorCode'];
  durationMs: number | null;
  ttftMs: number | null;
  usage: WireTokenUsage | null;
}

function liveTargetToCard(t: CompareTargetLiveState, modelById: ReadonlyMap<string, ModelDescriptor>): CompareCardItem {
  const m = modelById.get(t.modelId);
  return {
    key: t.runId,
    modelId: t.modelId,
    displayName: m?.displayName || t.resolvedModel || t.modelId,
    provider: m?.provider,
    status: t.status,
    runId: t.runId,
    entryId: t.entryId ?? null,
    content: t.assistantText,
    thinking: t.thinkingText || undefined,
    errorMessage: t.errorMessage,
    errorCode: t.errorCode,
    durationMs: t.durationMs,
    ttftMs: t.ttftMs,
    usage: t.usage,
  };
}

function historicalEntryToCard(
  entry: SessionTreeEntry,
  modelById: ReadonlyMap<string, ModelDescriptor>,
  userTimestampMs: number | null,
): CompareCardItem {
  const modelId = entry.modelId || 'unknown';
  const m = modelById.get(modelId);
  const entryTs = Date.parse(entry.timestamp);
  const durationMs =
    userTimestampMs !== null && Number.isFinite(entryTs) && entryTs >= userTimestampMs
      ? entryTs - userTimestampMs
      : null;
  return {
    key: entry.id,
    modelId,
    displayName: m?.displayName || modelId,
    provider: m?.provider,
    status: entry.isError ? 'failed' : 'completed',
    entryId: entry.id,
    content: entry.content ?? '',
    thinking: entry.thinking,
    errorMessage: entry.isError ? (entry.content || undefined) : undefined,
    errorCode: entry.errorCode,
    durationMs,
    ttftMs: typeof entry.ttftMs === 'number' && Number.isFinite(entry.ttftMs) && entry.ttftMs > 0 ? entry.ttftMs : null,
    usage: entry.usage ?? null,
  };
}

export interface MultiModelCompareGroupProps {
  mode: 'live' | 'historical';
  liveRun?: ActiveCompareRun;
  historicalGroup?: HistoricalCompareGroup;
  userTimestamp?: string;
  activeEntryId?: string | null;
  modelById: ReadonlyMap<string, ModelDescriptor>;
  isMobile: boolean;
  showReasoning: boolean;
  findQuery?: string;
  onPromoteEntry?: (entryId: string) => void;
  onStopTarget?: (runId: string) => void;
  onStopAll?: (compareGroupId: string) => void;
  onRetryTarget?: (modelId: string, userEntryId: string, compareGroupId?: string) => void;
  onFoldToPager?: () => void;
}

export const MultiModelCompareGroup = memo(function MultiModelCompareGroup({
  mode,
  liveRun,
  historicalGroup,
  userTimestamp,
  activeEntryId,
  modelById,
  isMobile,
  showReasoning,
  findQuery = '',
  onPromoteEntry,
  onStopTarget,
  onStopAll,
  onRetryTarget,
  onFoldToPager,
}: MultiModelCompareGroupProps) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const tabIdPrefix = useId();

  const cards = useMemo<CompareCardItem[]>(() => {
    if (mode === 'live' && liveRun) {
      return liveRun.targets.map((target) => liveTargetToCard(target, modelById));
    }
    if (historicalGroup) {
      const parsedUserTs = userTimestamp ? Date.parse(userTimestamp) : NaN;
      const userTsMs = Number.isFinite(parsedUserTs) ? parsedUserTs : null;
      return historicalGroup.siblings.map((entry) => historicalEntryToCard(entry, modelById, userTsMs));
    }
    return [];
  }, [mode, liveRun, historicalGroup, modelById, userTimestamp]);

  const [desktopLayout, setDesktopLayout] = useState<CompareDesktopLayout>(() => (cards.length >= 4 ? 'grid' : 'horizontal'));
  // Local browse tab index on mobile — intentionally isolated from `activeLeafId`!
  const [browsedIndex, setBrowsedIndex] = useState<number>(() => {
    if (!activeEntryId) return 0;
    const idx = cards.findIndex((c) => c.entryId === activeEntryId);
    return idx >= 0 ? idx : 0;
  });
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  if (cards.length === 0) return null;

  const safeTabIndex = Math.max(0, Math.min(browsedIndex, cards.length - 1));
  const mobileTabKeys = cards.map((_, idx) => String(idx));
  const mobilePanelId = `${tabIdPrefix}-compare-panel`;
  const activeMobileTabId = `${tabIdPrefix}-compare-tab-${safeTabIndex}`;
  const streamingCount = cards.filter((c) => c.status === 'streaming').length;
  const userEntryId = mode === 'live' ? (liveRun?.userEntryId ?? '') : (historicalGroup?.userEntryId ?? '');
  const compareGroupId = mode === 'live' ? liveRun?.compareGroupId : historicalGroup?.compareGroupId;

  const handleCopy = (card: CompareCardItem) => {
    if (!card.content.trim() || typeof navigator === 'undefined' || !navigator.clipboard) return;
    void navigator.clipboard.writeText(card.content).then(() => {
      setCopiedKey(card.key);
      window.setTimeout(() => setCopiedKey((prev) => (prev === card.key ? null : prev)), 1500);
    }).catch(() => {});
  };

  const renderCard = (card: CompareCardItem) => {
    const isPromoted = Boolean(activeEntryId && card.entryId && card.entryId === activeEntryId);
    const isFailed = card.status === 'failed';
    const isAborted = card.status === 'aborted';
    const isStreaming = card.status === 'streaming';
    const resolvedErrCode = isFailed
      ? classifyRunError({ code: card.errorCode, message: card.errorMessage || card.content })
      : null;
    const diagnosis = resolvedErrCode ? t.runErrorDiagnosis?.[resolvedErrCode] ?? null : null;
    const durText = formatNullableMs(card.durationMs);
    const ttftText = formatNullableMs(card.ttftMs);
    const tokText = formatNullableTokens(card.usage);

    return (
      <article
        key={card.key}
        className={`compare-card${isPromoted ? ' is-promoted' : ''}${isFailed ? ' is-failed' : ''}`}
        data-compare-model={card.modelId}
        data-compare-entry-id={card.entryId ?? undefined}
      >
        <header className="compare-card-header">
          <div className="compare-card-model">
            <ModelVendorIcon modelId={card.modelId} provider={card.provider} size={15} />
            <span className="compare-card-model-name" title={card.modelId}>{card.displayName}</span>
            {isStreaming ? (
              <span className="compare-status-pill is-streaming">
                {isEn ? 'Streaming' : '输出中'}
              </span>
            ) : isAborted ? (
              <span className="compare-status-pill is-aborted">
                {isEn ? 'Stopped' : '已停止'}
              </span>
            ) : isFailed ? (
              <span className="compare-status-pill is-failed">
                {isEn ? 'Error' : '失败'}
              </span>
            ) : null}
          </div>
          <div className="compare-card-metrics tabular">
            {ttftText ? <span title={isEn ? 'Time to first token' : '首字延迟'}>TTFT {ttftText}</span> : null}
            {durText ? <span title={isEn ? 'Duration' : '耗时'}>{durText}</span> : null}
            {tokText ? <span title={isEn ? 'Output tokens' : '输出 Token'}>{tokText}</span> : null}
          </div>
        </header>

        <div className="compare-card-body">
          {showReasoning && card.thinking?.trim() ? (
            <ThinkingBlock
              title={isEn ? 'Reasoning' : '思考过程'}
              text={card.thinking}
              findQuery={findQuery}
            />
          ) : null}

          {card.content.trim() && !(isFailed && diagnosis && resolvedErrCode && card.errorMessage && card.content.trim() === card.errorMessage.trim()) ? (
            <MarkdownView content={card.content} findQuery={findQuery} keyPrefix={card.key} />
          ) : isStreaming ? (
            <div className="compare-card-waiting">
              <span className="osmat-text-shimmer is-inline">
                {isEn ? 'Waiting for response…' : '正在等待模型响应…'}
              </span>
            </div>
          ) : null}

          {isFailed && diagnosis && resolvedErrCode ? (
            <div className="run-error-recovery compare-card-error" data-error-code={resolvedErrCode} role="status">
              <div className="run-error-diagnosis">
                <span className="run-error-title">
                  <IconAlertFence size={14} className="run-error-icon" />
                  <span>{diagnosis.label}</span>
                </span>
                <span className="run-error-hint">{card.errorMessage || diagnosis.hint}</span>
              </div>
            </div>
          ) : isAborted && !card.content.trim() ? (
            <div className="compare-card-aborted-note">
              {isEn ? 'Stopped before producing a reply.' : '已在输出前停止。'}
            </div>
          ) : null}
        </div>

        <footer className="compare-card-footer">
          <div className="compare-card-actions-left">
            {isStreaming && card.runId && onStopTarget ? (
              <button
                type="button"
                className="btn btn-compact btn-subtle"
                onClick={() => onStopTarget(card.runId!)}
              >
                <IconStop size={12} />
                <span>{isEn ? 'Stop' : '停止'}</span>
              </button>
            ) : null}

            {!isStreaming && onRetryTarget && userEntryId && (mode === 'historical' || Boolean(compareGroupId)) ? (
              <button
                type="button"
                className="btn btn-compact btn-subtle"
                onClick={() => onRetryTarget(card.modelId, userEntryId, compareGroupId)}
              >
                <IconRefresh size={12} />
                <span>{isEn ? 'Retry' : '重试'}</span>
              </button>
            ) : null}

            {card.content.trim() ? (
              <button
                type="button"
                className="btn btn-compact btn-subtle"
                onClick={() => handleCopy(card)}
                aria-label={isEn ? 'Copy reply' : '复制回复'}
              >
                {copiedKey === card.key ? <IconCheck size={12} /> : <IconCopy size={12} />}
                <span>{copiedKey === card.key ? (isEn ? 'Copied' : '已复制') : (isEn ? 'Copy' : '复制')}</span>
              </button>
            ) : null}
          </div>

          <div className="compare-card-actions-right">
            {card.entryId && onPromoteEntry ? (
              isPromoted ? (
                <span className="compare-promoted-badge">
                  <IconCheck size={12} />
                  <span>{isEn ? 'Active branch' : '当前分支'}</span>
                </span>
              ) : (
                <button
                  type="button"
                  className="btn btn-compact btn-primary compare-promote-btn"
                  onClick={() => onPromoteEntry(card.entryId!)}
                >
                  <span>{isEn ? 'Use as active' : '设为当前分支'}</span>
                </button>
              )
            ) : null}
          </div>
        </footer>
      </article>
    );
  };

  return (
    <section
      className="compare-group-shell"
      data-compare-layout={isMobile ? 'tabs' : desktopLayout}
      aria-label={isEn ? 'Parallel model comparison' : '多模型并行对比'}
    >
      <div className="compare-group-toolbar">
        <div className="compare-group-meta">
          <IconLayers size={14} />
          <span className="compare-group-title">
            {isEn ? `Comparing ${cards.length} models` : `并行对比 ${cards.length} 个模型`}
          </span>
          {streamingCount > 0 ? (
            <span className="compare-group-progress tabular">
              {isEn ? `${streamingCount} streaming` : `${streamingCount} 个输出中`}
            </span>
          ) : null}
        </div>

        <div className="compare-group-controls">
          {streamingCount > 0 && compareGroupId && onStopAll ? (
            <button
              type="button"
              className="btn btn-compact btn-subtle compare-stop-all-btn"
              onClick={() => onStopAll(compareGroupId)}
            >
              <IconStop size={12} />
              <span>{isEn ? 'Stop all' : '全部停止'}</span>
            </button>
          ) : null}

          {!isMobile ? (
            <div className="compare-layout-switch" role="group" aria-label={isEn ? 'Comparison layout' : '对比视图布局'}>
              <button
                type="button"
                className={`compare-layout-btn${desktopLayout === 'horizontal' ? ' is-active' : ''}`}
                aria-pressed={desktopLayout === 'horizontal'}
                onClick={() => setDesktopLayout('horizontal')}
              >
                {isEn ? 'Columns' : '横排'}
              </button>
              <button
                type="button"
                className={`compare-layout-btn${desktopLayout === 'grid' ? ' is-active' : ''}`}
                aria-pressed={desktopLayout === 'grid'}
                onClick={() => setDesktopLayout('grid')}
              >
                {isEn ? '2×2 Grid' : '网格'}
              </button>
            </div>
          ) : null}

          {onFoldToPager && mode === 'historical' ? (
            <button
              type="button"
              className="btn btn-compact btn-subtle"
              onClick={onFoldToPager}
            >
              {isEn ? 'Fold (< 1/N >)' : '折叠为分页'}
            </button>
          ) : null}
        </div>
      </div>

      {isMobile ? (
        <div className="compare-mobile-tabs-wrap">
          <div
            className="compare-mobile-tablist"
            role="tablist"
            aria-label={isEn ? 'Model replies' : '模型回复切换'}
            onKeyDown={(event) => {
              handleRovingTabKeyDown(event, mobileTabKeys, String(safeTabIndex), (next) => {
                setBrowsedIndex(Number(next));
              });
            }}
          >
            {cards.map((card, idx) => {
              const selected = idx === safeTabIndex;
              const isPromoted = Boolean(activeEntryId && card.entryId && card.entryId === activeEntryId);
              const tabId = `${tabIdPrefix}-compare-tab-${idx}`;
              return (
                <button
                  key={card.key}
                  id={tabId}
                  type="button"
                  role="tab"
                  tabIndex={selected ? 0 : -1}
                  aria-selected={selected}
                  aria-controls={mobilePanelId}
                  className={`compare-mobile-tab${selected ? ' is-active' : ''}${isPromoted ? ' is-promoted' : ''}`}
                  onClick={() => setBrowsedIndex(idx)}
                >
                  <ModelVendorIcon modelId={card.modelId} provider={card.provider} size={13} />
                  <span className="compare-mobile-tab-name">{card.displayName}</span>
                  {card.status === 'streaming' ? <span className="compare-tab-dot is-streaming" aria-hidden="true" /> : null}
                  {card.status === 'failed' ? <span className="compare-tab-dot is-failed" aria-hidden="true" /> : null}
                </button>
              );
            })}
          </div>
          <div
            id={mobilePanelId}
            role="tabpanel"
            aria-labelledby={activeMobileTabId}
            className="compare-mobile-tabpanel"
          >
            {renderCard(cards[safeTabIndex]!)}
          </div>
        </div>
      ) : (
        <div
          className={`compare-cards-grid is-${desktopLayout}`}
          style={
            desktopLayout === 'horizontal'
              ? { gridTemplateColumns: `repeat(${Math.min(cards.length, 4)}, minmax(0, 1fr))` }
              : undefined
          }
        >
          {cards.map(renderCard)}
        </div>
      )}
    </section>
  );
});
