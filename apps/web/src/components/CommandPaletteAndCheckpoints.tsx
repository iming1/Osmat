/**
 * Osmat v2.0.0 — CommandPaletteModal (Ctrl+K), CheckpointsModal & ProductToastViewport.
 * Built with native <dialog> (showModal + closedby="any" + returnValue reset + light-dismiss fallback).
 * Author: Tanner
 */
import {
  useEffect, useLayoutEffect, useMemo, useRef, useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { formatShortcutLabel } from '../constants/keyboardShortcuts';
import '../i18n/registerModalMessages';
import { useI18n } from '../i18n/messages';
import { getAgentBrandMeta } from '../lib/agenthubSessionTree';
import { runRemoteSessionExport, type SessionExportAction } from '../lib/sessionExport';
import { annotateUnifiedLines, parseAllUnifiedDiffs } from '../lib/universalDiffParser';
import {
  DEFAULT_SESSION_SEARCH_LIMIT,
  searchProductSessions,
  supportsCrossSessionSearch,
  type SessionSearchHit,
} from '../state/sessionSearchClient';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import { useCheckpointDiffs } from '../state/useCheckpointDiffs';
import type { OsmatProductStore } from '../types/product';
import type { PrimaryStageId } from '../utils/experienceContinuity';
import { isMobilePlatformContext } from '../utils/tauriHostBridge';
import { isImeComposingEvent, useComboboxAria } from '../utils/useAccessibleOverlay';
import { useNativeModalDialog } from '../utils/useNativeModalDialog';
import {
  IconKeyboard,
  IconChat, IconClose, IconDownload, IconLayers, IconMonitor, IconMoon, IconPhone,
  IconPlus, IconRefresh, IconRestore, IconSliders, IconSpark, IconSun,
} from './Icons';
import {
  CheckpointRollbackButton,
  useCheckpointRollbackController,
} from './CheckpointRollbackControl';
import { resolveOsmatTheme, type OsmatThemeMode } from './Primitives';
import { highlightMatch } from './TimelineToolGroupCard';
import { TurnRestoreDialog } from './TurnRestoreDialog';
import { UnifiedDiffViewer } from './UnifiedDiffViewer';

export type PaletteGroupKey = 'remote' | 'pages' | 'actions' | 'sessions' | 'messages' | 'skills';
export type PaletteCapBucket = 'remoteSessions' | 'localSessions';
type PaletteMessageSearchState = 'idle' | 'loading' | 'success' | 'error';

export const PALETTE_GROUP_ORDER: readonly PaletteGroupKey[] = ['remote', 'pages', 'actions', 'sessions', 'messages', 'skills'];
export const MAX_REMOTE_SESSION_RESULTS = 8;
export const MAX_LOCAL_SESSION_RESULTS = 15;
const CMDK_SEARCH_DEBOUNCE_MS = 200;

export interface PaletteEntry {
  id: string;
  group: PaletteGroupKey;
  capBucket?: PaletteCapBucket;
  label: string;
  snippet?: string;
  badge?: string;
  keywords: string;
  run: () => void;
}

export function clampPaletteActiveIndex(activeIndex: number, itemCount: number): number {
  if (itemCount <= 0) return -1;
  return activeIndex >= 0 && activeIndex < itemCount ? activeIndex : 0;
}

export function filterPaletteEntries(entries: readonly PaletteEntry[], query: string): PaletteEntry[] {
  const q = query.trim().toLowerCase();
  const matched = q
    ? entries.filter((item) => `${item.label} ${item.keywords}`.toLowerCase().includes(q))
    : entries;

  const buckets: Record<PaletteGroupKey, PaletteEntry[]> = {
    remote: [],
    pages: [],
    actions: [],
    sessions: [],
    messages: [],
    skills: [],
  };
  let remoteCount = 0;
  let localCount = 0;
  for (const item of matched) {
    if (item.capBucket === 'remoteSessions') {
      if (remoteCount >= MAX_REMOTE_SESSION_RESULTS) continue;
      remoteCount += 1;
    } else if (item.capBucket === 'localSessions') {
      if (localCount >= MAX_LOCAL_SESSION_RESULTS) continue;
      localCount += 1;
    }
    buckets[item.group].push(item);
  }
  return PALETTE_GROUP_ORDER.flatMap((group) => buckets[group]);
}

export function CommandPaletteModal({
  store,
  localChatId,
  hasActiveChat,
  agentHub,
  isMobile = false,
  themeMode,
  onSwitchStage,
  onOpenAgentHubSidebar,
  onOpenSettingsUsage,
  onOpenSettingsRunner,
  onOpenRemoteSession,
  onToggleQuickTheme,
  onOpenShortcuts,
}: {
  store: OsmatProductStore;
  localChatId?: string;
  hasActiveChat?: boolean;
  agentHub?: AgentHubGlobalStore;
  isMobile?: boolean;
  themeMode: OsmatThemeMode;
  onSwitchStage?: (next: PrimaryStageId, opts?: { clearRemote?: boolean }) => void;
  onOpenAgentHubSidebar?: () => void;
  onOpenSettingsUsage?: () => void;
  onOpenSettingsRunner?: () => void;
  onOpenRemoteSession?: (runnerId: string, hubSessionId: string) => void;
  onToggleQuickTheme: () => void;
  onOpenShortcuts?: () => void;
}) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const lastCompEndRef = useRef<number | null>(null);

  const [query, setQuery] = useState<string>('');
  const [activeIdx, setActiveIdx] = useState<number>(0);
  const [messageHits, setMessageHits] = useState<SessionSearchHit[]>([]);
  const [messageSearchState, setMessageSearchState] = useState<PaletteMessageSearchState>('idle');
  const [searchRetryNonce, setSearchRetryNonce] = useState<number>(0);
  const cleanQuery = query.trim();

  useNativeModalDialog(dialogRef, store.commandPaletteOpen, () => store.setCommandPaletteOpen(false), {
    resetReturnValue: true,
  });

  useEffect(() => {
    if (!store.commandPaletteOpen) {
      setMessageHits([]);
      setMessageSearchState('idle');
      return;
    }
    setQuery('');
    setActiveIdx(0);
    setMessageHits([]);
    setMessageSearchState('idle');
    window.requestAnimationFrame(() => inputRef.current?.focus());
  }, [store.commandPaletteOpen]);

  useEffect(() => {
    if (!store.commandPaletteOpen || cleanQuery.length < 2 || !supportsCrossSessionSearch(store.connectionMode)) {
      setMessageHits([]);
      setMessageSearchState('idle');
      return;
    }
    setMessageSearchState('loading');
    setMessageHits([]);
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => {
      void searchProductSessions({
        query: cleanQuery,
        limit: DEFAULT_SESSION_SEARCH_LIMIT,
        offset: 0,
        connectionMode: store.connectionMode,
        signal: ctrl.signal,
      }).then((res) => {
        if (ctrl.signal.aborted || res.aborted) return;
        if (res.ok) {
          setMessageHits(res.hits);
          setMessageSearchState('success');
        } else {
          setMessageHits([]);
          setMessageSearchState('error');
        }
      });
    }, CMDK_SEARCH_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      ctrl.abort();
    };
  }, [cleanQuery, store.commandPaletteOpen, store.connectionMode, searchRetryNonce]);

  const handleQueryChange = (nextQuery: string) => {
    const nextClean = nextQuery.trim();
    setQuery(nextQuery);
    if (nextClean === cleanQuery) return;
    setMessageHits([]);
    if (store.commandPaletteOpen && nextClean.length >= 2 && supportsCrossSessionSearch(store.connectionMode)) {
      setMessageSearchState('loading');
    } else {
      setMessageSearchState('idle');
    }
  };

  const handleRetryMessageSearch = () => {
    setMessageSearchState('loading');
    setSearchRetryNonce((n) => n + 1);
  };

  const resolvedTheme = resolveOsmatTheme(themeMode);
  const isPlatformGateway = store.connectionMode === 'platform-gateway';
  const showMobileOnly = !isPlatformGateway && isMobilePlatformContext(store.hostCapabilities.platform, store.connectionMode, isMobile);

  const groupLabels = useMemo<Record<PaletteGroupKey, string>>(
    () => ({
      remote: isPlatformGateway ? t.cmdkGroupWorkstation : t.cmdkGroupAgentHub,
      pages: t.cmdkGroupPages,
      actions: t.cmdkGroupActions,
      sessions: t.cmdkGroupSessions,
      messages: t.cmdkGroupMessages,
      skills: t.cmdkGroupSkills,
    }),
    [isPlatformGateway, t],
  );

  const allItems = useMemo<PaletteEntry[]>(() => {
    const close = () => dialogRef.current?.close();
    const list: PaletteEntry[] = [
      ...(onOpenSettingsUsage
        ? ([
            {
              id: 'ah-insights',
              group: 'remote',
              label: t.cmdkOpenUsageInsights,
              keywords: 'agenthub osmat insights usage token cost heatmap mcp skills hooks 用量 统计 洞察',
              run: () => { close(); onOpenSettingsUsage(); },
            },
          ] as PaletteEntry[])
        : []),
      ...(onOpenSettingsRunner && !showMobileOnly && !isPlatformGateway
        ? ([
            {
              id: 'ah-runner',
              group: 'remote',
              label: t.cmdkOpenLocalRunner,
              keywords: 'agenthub osmat runner sidecar desktop local start stop 本机 托管 启动 执行器',
              run: () => { close(); onOpenSettingsRunner(); },
            },
          ] as PaletteEntry[])
        : []),
      ...(agentHub && onOpenRemoteSession
        ? agentHub.sessions.map((sess): PaletteEntry => {
            const runnerName = agentHub.runners.find((r) => r.id === sess.runnerId)?.deviceName || '';
            return {
              id: `ah-sess-${sess.runnerId}-${sess.hubSessionId}`,
              group: 'remote',
              capBucket: 'remoteSessions',
              label: t.cmdkRemoteSessionLabel(sess.title),
              badge: getAgentBrandMeta(sess.agent).label,
              keywords: `agenthub osmat remote session 远端 会话 ${sess.title} ${runnerName} ${sess.runnerId} ${sess.agent} ${sess.workspacePath}`,
              run: () => { close(); onOpenRemoteSession(sess.runnerId, sess.hubSessionId); },
            };
          })
        : []),
      ...(onOpenAgentHubSidebar
        ? ([
            {
              id: 'ah-sidebar',
              group: 'pages',
              label: t.cmdkOpenAllChats,
              badge: formatShortcutLabel(['Alt', '1']),
              keywords: 'agenthub workstation runner remote pc conversations chats 工作站 电脑 远端 列表 全部对话',
              run: () => { close(); onOpenAgentHubSidebar(); },
            },
          ] as PaletteEntry[])
        : []),
      {
        id: 'nav-overview', group: 'pages',
        label: isPlatformGateway ? t.cmdkOverviewGateway : showMobileOnly ? t.cmdkOverviewMobile : t.cmdkOverviewDesktop,
        badge: formatShortcutLabel(['Mod', 'I']), keywords: 'overview sidebar context panel 概览 侧栏 右侧',
        run: () => { close(); store.openContextSidebar('overview'); },
      },
      ...(!isPlatformGateway
        ? ([
            {
              id: 'nav-prompts', group: 'pages', label: t.cmdkOpenSkillsMemory,
              badge: t.cmdkSkillsCountBadge(store.skills.filter((s) => s.enabled).length),
              keywords: 'prompt skill memory 技能 记忆',
              run: () => { close(); store.openContextSidebar('prompts'); },
            },
          ] as PaletteEntry[])
        : []),
      ...(showMobileOnly
        ? ([
            {
              id: 'nav-devices', group: 'pages', label: t.cmdkOpenDevices,
              keywords: 'device phone screen desktop agenthub runner workstation 设备 手机 控屏 桌面 工作站',
              run: () => { close(); store.openContextSidebar('devices'); },
            },
          ] as PaletteEntry[])
        : []),
      {
        id: 'act-welcome', group: 'actions', label: t.cmdkNewBlankChat, keywords: 'new chat welcome 新建 对话',
        run: () => { close(); onSwitchStage?.('local', { clearRemote: true }); store.openWelcome(); },
      },
      ...(!isPlatformGateway
        ? ([
            {
              id: 'act-tier-pi', group: 'actions', label: t.cmdkSwitchTierPi, keywords: 'strong pi tier 强模型 极简',
              run: () => { close(); store.setStrengthProfile('strong-pi'); },
            },
            {
              id: 'act-tier-omo', group: 'actions', label: t.cmdkSwitchTierOmo, keywords: 'weak omo tier 弱模型 护栏',
              run: () => { close(); store.setStrengthProfile('weak-omo'); },
            },
            {
              id: 'act-checkpoints', group: 'actions', label: t.cmdkOpenCheckpoints,
              badge: `${store.checkpoints.length}`, keywords: 'checkpoint diff rollback 检查点 回滚 补丁',
              run: () => { close(); store.setCheckpointsModalOpen(true); },
            },
          ] as PaletteEntry[])
        : []),
      {
        id: 'act-theme', group: 'actions', label: t.cmdkToggleThemeLabel(resolvedTheme),
        keywords: 'theme dark light 主题 深色 浅色 外观',
        run: () => { close(); onToggleQuickTheme(); },
      },
      {
        id: 'act-refresh', group: 'actions', label: isPlatformGateway ? t.cmdkRefreshGateway : t.cmdkRefreshLocal,
        keywords: 'refresh sync bootstrap 刷新 同步 重连',
        run: () => { close(); void (isPlatformGateway && agentHub ? agentHub.refreshSnapshot({ forceHello: true }) : store.refreshBootstrap()); },
      },
      ...(onOpenShortcuts
        ? ([
            {
              id: 'act-shortcuts',
              group: 'actions',
              label: t.cmdkKeyboardShortcuts,
              badge: formatShortcutLabel(['Mod', '/']),
              keywords: 'keyboard shortcuts hotkeys keybinding cheatsheet help 快捷键 键盘 热键 帮助',
              run: () => { close(); onOpenShortcuts(); },
            },
          ] as PaletteEntry[])
        : []),
      {
        id: 'act-settings', group: 'actions', label: t.cmdkOpenSettings, keywords: 'settings api key magpie 设置 网关',
        run: () => { close(); store.setSettingsOpen(true); },
      },
    ];

    const canFindInChat = hasActiveChat ?? Boolean(localChatId);
    if (canFindInChat) {
      list.push({
        id: 'act-find', group: 'actions', label: t.cmdkFindInChat, badge: formatShortcutLabel(['Mod', 'F']), keywords: 'find search 查找 搜索',
        run: () => { close(); store.setFindInChatOpen(true); },
      });
    }
    const activeRemote = agentHub?.activeSession ?? null;
    if (localChatId || activeRemote) {
      const runExport = (action: SessionExportAction) => {
        close();
        if (localChatId) {
          if (store.exportSession) void store.exportSession(localChatId, action);
          else if (action === 'markdown') void store.exportSessionMarkdown(localChatId);
          return;
        }
        if (activeRemote && agentHub) {
          const runner = agentHub.runners.find((r) => r.id === activeRemote.runnerId);
          void runRemoteSessionExport(action, {
            session: activeRemote,
            runnerId: activeRemote.runnerId,
            runnerOnline: Boolean(runner?.online ?? activeRemote.online),
            runners: agentHub.runners,
            sessions: agentHub.sessions,
            verifiedLocalRunnerId: agentHub.verifiedLocalRunnerId,
            activeTarget: agentHub.activeTarget,
            activeItems: agentHub.activeItems,
            activePlanSteps: agentHub.activePlanSteps,
            streamConnected: agentHub.streamState === 'connected',
            pushToast: store.pushToast,
            isEn,
          });
        }
      };
      list.push(
        {
          id: 'act-export', group: 'actions', label: t.cmdkExportMarkdown, keywords: 'export markdown md 导出',
          run: () => runExport('markdown'),
        },
        {
          id: 'act-export-json', group: 'actions', label: t.cmdkExportJson, keywords: 'export json backup archive 导出 备份',
          run: () => runExport('json'),
        },
        {
          id: 'act-export-copy', group: 'actions', label: t.cmdkCopyMarkdown, keywords: 'copy markdown clipboard export 复制 剪贴板 导出',
          run: () => runExport('copy-markdown'),
        },
      );
    }

    for (const sess of store.sessions) {
      list.push({
        id: `sess-${sess.sessionId}`, group: 'sessions', capBucket: 'localSessions', label: sess.title,
        badge: sess.archived ? t.cmdkBadgeArchived : sess.pinned ? t.cmdkBadgePinned : (sess.modelId.split('/').pop() ?? ''),
        keywords: `${sess.title} ${sess.modelId} session 会话`,
        run: () => { close(); onSwitchStage?.('local', { clearRemote: true }); store.selectSession(sess.sessionId); store.setActivePage('chat'); },
      });
    }

    for (const sk of store.skills) {
      list.push({
        id: `skill-${sk.id}`, group: 'skills', label: t.cmdkToggleSkillLabel(sk.enabled, sk.name),
        badge: sk.enabled ? t.cmdkBadgeEnabled : t.cmdkBadgeDisabled,
        keywords: `${sk.name} ${sk.summary} ${sk.category} skill enable disable 技能 启用 停用`,
        run: () => { close(); void store.toggleSkill(sk.id, !sk.enabled); },
      });
    }
    return list;
  }, [store, localChatId, hasActiveChat, agentHub, resolvedTheme, isPlatformGateway, showMobileOnly, isEn, t, onOpenAgentHubSidebar, onOpenSettingsUsage, onOpenSettingsRunner, onOpenRemoteSession, onToggleQuickTheme, onOpenShortcuts, onSwitchStage]);

  const messageEntries = useMemo<PaletteEntry[]>(() => {
    const clean = query.trim();
    if (clean.length < 2 || messageHits.length === 0) return [];
    const close = () => dialogRef.current?.close();
    return messageHits.map((hit) => ({
      id: `msg-${hit.sessionId}-${hit.entryId ?? 'title'}`,
      group: 'messages',
      label: hit.title.trim() || t.newChatTitle,
      snippet: hit.snippet,
      keywords: `${hit.title} ${hit.snippet}`,
      run: () => {
        close();
        onSwitchStage?.('local', { clearRemote: true });
        store.setActivePage('chat');
        if (store.jumpToSessionEntry) void store.jumpToSessionEntry(hit.sessionId, hit.entryId, clean);
        else store.selectSession(hit.sessionId);
      },
    }));
  }, [messageHits, onSwitchStage, query, store, t.newChatTitle]);

  const filtered = useMemo(
    () => [...filterPaletteEntries(allItems, query), ...messageEntries],
    [allItems, query, messageEntries],
  );

  const safeActiveIdx = clampPaletteActiveIndex(activeIdx, filtered.length);

  const combobox = useComboboxAria({
    open: store.commandPaletteOpen && filtered.length > 0,
    activeIndex: safeActiveIdx,
    itemCount: filtered.length,
  });

  const groupedFiltered = useMemo(() => {
    const groups: Array<{ key: PaletteGroupKey; labelId: string; items: Array<{ item: PaletteEntry; idx: number }> }> = [];
    for (let idx = 0; idx < filtered.length; idx += 1) {
      const item = filtered[idx]!;
      const last = groups[groups.length - 1];
      if (last && last.key === item.group) {
        last.items.push({ item, idx });
      } else {
        groups.push({ key: item.group, labelId: `${combobox.listboxId}-grp-${item.group}-${groups.length}`, items: [{ item, idx }] });
      }
    }
    return groups;
  }, [filtered, combobox.listboxId]);

  useEffect(() => { setActiveIdx(0); }, [query]);

  useEffect(() => {
    if (activeIdx !== 0 && (filtered.length === 0 || activeIdx >= filtered.length || activeIdx < 0)) {
      setActiveIdx(0);
    }
  }, [filtered.length, activeIdx]);

  useLayoutEffect(() => {
    if (safeActiveIdx < 0) return;
    listRef.current?.querySelector<HTMLElement>(`[data-cmdk-idx="${safeActiveIdx}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [safeActiveIdx]);

  const handleInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (isImeComposingEvent(e)) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (filtered.length > 0) setActiveIdx((p) => (clampPaletteActiveIndex(p, filtered.length) + 1) % filtered.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (filtered.length > 0) setActiveIdx((p) => (clampPaletteActiveIndex(p, filtered.length) - 1 + filtered.length) % filtered.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (lastCompEndRef.current !== null && Math.abs(e.timeStamp - lastCompEndRef.current) < 50) return;
      if (safeActiveIdx >= 0) filtered[safeActiveIdx]?.run();
    }
  };

  return (
    <dialog ref={dialogRef} className="v2-dialog cmdk-dialog" aria-labelledby="osmat-cmdk-title" {...({ closedby: 'any' } as Record<string, string>)}>
      <h2 id="osmat-cmdk-title" className="visually-hidden">{t.cmdkTitle}</h2>
      <div className="cmdk-search-row">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ color: 'var(--remote-muted)' }}>
          <circle cx="11" cy="11" r="7.5" /><line x1="20" y1="20" x2="16.35" y2="16.35" />
        </svg>
        <input
          ref={inputRef}
          type="search"
          autoFocus
          placeholder={t.cmdkPlaceholder}
          aria-label={t.cmdkSearchAria}
          {...combobox.comboboxProps}
          value={query}
          onChange={(e) => handleQueryChange(e.target.value)}
          onCompositionEnd={(e) => { lastCompEndRef.current = e.timeStamp; }}
          onKeyDown={handleInputKeyDown}
        />
        <button type="button" className="remote-modal-close" aria-label={t.cmdkCloseAria} onClick={() => dialogRef.current?.close()}>
          <IconClose size={15} />
        </button>
      </div>

      {filtered.length > 0 ? (
        <>
          <div ref={listRef} id={combobox.listboxId} className="cmdk-list" role="listbox" aria-label={t.cmdkResultsAria}>
            {groupedFiltered.map((group) => (
              <div key={group.labelId} role="group" aria-labelledby={group.labelId} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                <div id={group.labelId} className="cmdk-group-label" role="presentation">{groupLabels[group.key]}</div>
                {group.items.map(({ item, idx }) => (
                  <button
                    key={item.id}
                    id={combobox.getOptionId(idx)}
                    type="button"
                    role="option"
                    aria-selected={idx === safeActiveIdx}
                    data-cmdk-idx={idx}
                    className={`cmdk-item${item.snippet ? ' cmdk-item-with-snippet' : ''}`}
                    data-active={idx === safeActiveIdx ? 'true' : 'false'}
                    onMouseEnter={() => setActiveIdx(idx)}
                    onClick={item.run}
                  >
                    <span style={{ display: 'inline-flex', alignItems: item.snippet ? 'flex-start' : 'center', gap: 8, minWidth: 0, flex: 1 }}>
                      {item.group === 'remote' ? <IconMonitor size={14} />
                      : item.group === 'messages' ? <IconChat size={14} />
                      : item.group === 'pages' ? (
                        item.id === 'nav-prompts' ? <IconSpark size={14} /> : item.id === 'nav-devices' ? <IconPhone size={14} /> : <IconChat size={14} />
                      ) : item.group === 'skills' ? <IconSpark size={14} />
                      : item.id === 'act-theme' ? (resolvedTheme === 'dark' ? <IconSun size={14} /> : <IconMoon size={14} />)
                      : item.id === 'act-settings' ? <IconSliders size={14} />
                      : item.id === 'act-shortcuts' ? <IconKeyboard size={14} />
                      : item.id === 'act-refresh' ? <IconRefresh size={14} />
                      : item.id === 'act-export' ? <IconDownload size={14} />
                      : item.id === 'act-checkpoints' ? <IconLayers size={14} />
                      : <IconPlus size={14} />}
                      {item.snippet ? (
                        <span className="cmdk-item-text-col">
                          <span className="cmdk-item-title">{item.label}</span>
                          <span className="cmdk-item-snippet">{highlightMatch(item.snippet, query)}</span>
                        </span>
                      ) : (
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.label}</span>
                      )}
                    </span>
                    {item.badge ? <span className="pill tabular">{item.badge}</span> : null}
                  </button>
                ))}
              </div>
            ))}
          </div>
          {messageSearchState === 'loading' ? (
            <div className="cmdk-search-footer" role="status">
              <span className="remote-session-shimmer-label">{t.cmdkSearchLoading}</span>
            </div>
          ) : messageSearchState === 'error' ? (
            <div className="cmdk-search-footer cmdk-search-footer-error" role="status">
              <span>{t.cmdkSearchError}</span>
              <button type="button" className="btn btn-compact btn-subtle cmdk-search-retry" onClick={handleRetryMessageSearch}>
                {t.cmdkSearchRetry}
              </button>
            </div>
          ) : null}
        </>
      ) : (
        <div className="cmdk-list">
          {messageSearchState === 'loading' ? (
            <div className="cmdk-search-status" role="status">
              <span className="remote-session-shimmer-label">{t.cmdkSearchLoading}</span>
            </div>
          ) : messageSearchState === 'error' ? (
            <div className="cmdk-search-status" role="status">
              <span className="cmdk-search-error-text">{t.cmdkSearchError}</span>
              <button type="button" className="btn btn-compact btn-subtle cmdk-search-retry" onClick={handleRetryMessageSearch}>
                {t.cmdkSearchRetry}
              </button>
            </div>
          ) : (
            <div className="muted-text cmdk-search-status" role="status">{t.cmdkEmptyResult(query)}</div>
          )}
        </div>
      )}
    </dialog>
  );
}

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

export { ProductToastViewport } from './ProductToastViewport';
