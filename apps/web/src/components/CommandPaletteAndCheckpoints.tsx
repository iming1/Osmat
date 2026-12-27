/**
 * Osmat v2.0.0 — CommandPaletteModal (Ctrl+K), CheckpointsModal & ProductToastViewport.
 * Built with native <dialog> (showModal + closedby="any" + returnValue reset + light-dismiss fallback).
 * Author: Tanner
 */
import {
  useEffect, useLayoutEffect, useMemo, useRef, useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import '../i18n/registerModalMessages';
import { useI18n } from '../i18n/messages';
import {
  DEFAULT_SESSION_SEARCH_LIMIT,
  searchProductSessions,
  supportsCrossSessionSearch,
  type SessionSearchHit,
} from '../state/sessionSearchClient';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { OsmatProductStore } from '../types/product';
import type { PrimaryStageId } from '../utils/experienceContinuity';
import type { ShortcutKeybindingsMap } from '../utils/shortcutKeybindings';
import { isMobilePlatformContext } from '../utils/tauriHostBridge';
import { isImeComposingEvent, useComboboxAria } from '../utils/useAccessibleOverlay';
import { useNativeModalDialog } from '../utils/useNativeModalDialog';
import {
  IconBranch, IconCpu, IconKeyboard,
  IconChat, IconClose, IconCompress, IconDownload, IconLayers, IconMonitor, IconMoon, IconPhone,
  IconPlus, IconRefresh, IconSliders, IconSpark, IconSun,
} from './Icons';
import { resolveOsmatTheme, type OsmatThemeMode } from './Primitives';
import { highlightMatch } from './TimelineToolGroupCard';
import {
  buildCommandPaletteItems,
  clampPaletteActiveIndex,
  filterPaletteEntries,
  MAX_LOCAL_SESSION_RESULTS,
  MAX_REMOTE_SESSION_RESULTS,
  PALETTE_GROUP_ORDER,
  type PaletteCapBucket,
  type PaletteEntry,
  type PaletteGroupKey,
} from './commandPaletteItems';

export {
  clampPaletteActiveIndex,
  filterPaletteEntries,
  MAX_LOCAL_SESSION_RESULTS,
  MAX_REMOTE_SESSION_RESULTS,
  PALETTE_GROUP_ORDER,
  type PaletteCapBucket,
  type PaletteEntry,
  type PaletteGroupKey,
};

type PaletteMessageSearchState = 'idle' | 'loading' | 'success' | 'error';

const CMDK_SEARCH_DEBOUNCE_MS = 200;

export function CommandPaletteModal({
  store,
  localChatId,
  hasActiveChat,
  agentHub,
  isMobile = false,
  themeMode,
  keybindings,
  onSwitchStage,
  onOpenAgentHubSidebar,
  onOpenSettingsUsage,
  onOpenSettingsRunner,
  onOpenRemoteSession,
  onToggleQuickTheme,
  onOpenShortcuts,
  onOpenForkDialog,
}: {
  store: OsmatProductStore;
  localChatId?: string;
  hasActiveChat?: boolean;
  agentHub?: AgentHubGlobalStore;
  isMobile?: boolean;
  themeMode: OsmatThemeMode;
  keybindings?: ShortcutKeybindingsMap;
  onSwitchStage?: (next: PrimaryStageId, opts?: { clearRemote?: boolean }) => void;
  onOpenAgentHubSidebar?: () => void;
  onOpenSettingsUsage?: () => void;
  onOpenSettingsRunner?: () => void;
  onOpenRemoteSession?: (runnerId: string, hubSessionId: string) => void;
  onToggleQuickTheme: () => void;
  onOpenShortcuts?: () => void;
  onOpenForkDialog?: (sessionId: string) => void;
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
      models: t.cmdkGroupModels,
      sessions: t.cmdkGroupSessions,
      messages: t.cmdkGroupMessages,
      skills: t.cmdkGroupSkills,
    }),
    [isPlatformGateway, t],
  );

  const allItems = useMemo<PaletteEntry[]>(
    () =>
      buildCommandPaletteItems({
        store,
        localChatId,
        hasActiveChat,
        agentHub,
        resolvedTheme,
        isPlatformGateway,
        showMobileOnly,
        isEn,
        t,
        keybindings,
        onClose: () => dialogRef.current?.close(),
        onSwitchStage,
        onOpenAgentHubSidebar,
        onOpenSettingsUsage,
        onOpenSettingsRunner,
        onOpenRemoteSession,
        onToggleQuickTheme,
        onOpenShortcuts,
        onOpenForkDialog,
      }),
    [
      store,
      localChatId,
      hasActiveChat,
      agentHub,
      resolvedTheme,
      isPlatformGateway,
      showMobileOnly,
      isEn,
      t,
      keybindings,
      onOpenAgentHubSidebar,
      onOpenSettingsUsage,
      onOpenSettingsRunner,
      onOpenRemoteSession,
      onToggleQuickTheme,
      onOpenShortcuts,
      onOpenForkDialog,
      onSwitchStage,
    ],
  );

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
                      : item.group === 'models' ? <IconCpu size={14} />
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
                      : item.id === 'act-fork' ? <IconBranch size={14} />
                      : item.id === 'act-compact-context' ? <IconCompress size={14} />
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

export { CheckpointsModal } from './CheckpointsModal';
export { ProductToastViewport } from './ProductToastViewport';
