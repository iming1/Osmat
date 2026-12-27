/**
 * Collapsible sidebar folder header row & reusable Move-to-Group menu items (`SidebarGroupSection.tsx`).
 * Uses project SVG icons only, font weights 400/500/600, `tabular-nums` counts, and keyboard-accessible overlays.
 * Author: Tanner
 */
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import type { SessionGroup } from '@osmat/protocol';
import type { SidebarGroupHeaderEntry } from '../lib/sidebarSessionGroups';
import { useMenuPopoverKeyboard } from '../utils/useAccessibleOverlay';
import {
  IconArrowDown,
  IconArrowUp,
  IconCheck,
  IconCheckSquare,
  IconChevronRight,
  IconEdit,
  IconFolder,
  IconFolderOff,
  IconFolderPlus,
  IconMoreHorizontal,
  IconTrash,
} from './Icons';
import { registerOverlayBackHandler } from './Primitives';
import { handleRovingTabKeyDown } from '../utils/useAccessibleOverlay';

export interface SidebarTabActionBarProps {
  isEn: boolean;
  activeTab: 'all' | 'pinned' | 'archived';
  activeCount: number;
  hasPinnedItems: boolean;
  showPinned: boolean;
  showArchived: boolean;
  batchMode: boolean;
  batchDeleting?: boolean;
  canBatch: boolean;
  filterAllLabel: string;
  filterPinnedLabel: string;
  filterArchivedLabel: string;
  onSelectTab: (next: 'all' | 'pinned' | 'archived') => void;
  onCreateGroup: () => void;
  onToggleBatchMode: () => void;
}

export function SidebarTabActionBar({
  isEn,
  activeTab,
  activeCount,
  hasPinnedItems,
  showPinned,
  showArchived,
  batchMode,
  batchDeleting = false,
  canBatch,
  filterAllLabel,
  filterPinnedLabel,
  filterArchivedLabel,
  onSelectTab,
  onCreateGroup,
  onToggleBatchMode,
}: SidebarTabActionBarProps) {
  return (
    <div className="ah-sb-archive-bar">
      <div
        className="ah-sb-archive-tabs"
        role="tablist"
        aria-label={isEn ? 'Session archive view' : '会话归档视图'}
        onKeyDown={(e) => handleRovingTabKeyDown(
          e,
          hasPinnedItems || showPinned ? (['all', 'pinned', 'archived'] as const) : (['all', 'archived'] as const),
          activeTab,
          onSelectTab,
        )}
      >
        <button
          type="button"
          role="tab"
          tabIndex={activeTab === 'all' ? 0 : -1}
          aria-selected={activeTab === 'all'}
          className={`ah-sb-archive-tab${activeTab === 'all' ? ' active' : ''}`}
          onClick={() => onSelectTab('all')}
        >
          <span>{filterAllLabel}</span>
          <span className="tabular">{activeCount}</span>
        </button>
        {hasPinnedItems || showPinned ? (
          <button
            type="button"
            role="tab"
            tabIndex={activeTab === 'pinned' ? 0 : -1}
            aria-selected={activeTab === 'pinned'}
            className={`ah-sb-archive-tab${activeTab === 'pinned' ? ' active' : ''}`}
            onClick={() => onSelectTab('pinned')}
          >
            <span>{filterPinnedLabel}</span>
          </button>
        ) : null}
        <button
          type="button"
          role="tab"
          tabIndex={activeTab === 'archived' ? 0 : -1}
          aria-selected={activeTab === 'archived'}
          className={`ah-sb-archive-tab${activeTab === 'archived' ? ' active' : ''}`}
          onClick={() => onSelectTab('archived')}
        >
          <span>{filterArchivedLabel}</span>
        </button>
      </div>

      <div className="ah-sb-bar-actions">
        {!showArchived ? (
          <button
            type="button"
            className="ah-sb-new-group-btn"
            aria-label={isEn ? 'New folder' : '新建分组'}
            title={isEn ? 'New folder' : '新建分组'}
            onClick={onCreateGroup}
          >
            <IconFolderPlus size={14} />
          </button>
        ) : null}
        <button
          type="button"
          className={`ah-sb-batch-toggle${batchMode ? ' active' : ''}`}
          aria-pressed={batchMode}
          disabled={batchDeleting || (!canBatch && !batchMode)}
          title={isEn ? 'Batch move, archive, restore, or delete local sessions' : '批量分组、归档、恢复或删除本地会话'}
          onClick={onToggleBatchMode}
        >
          <IconCheckSquare size={12} />
          <span>{batchMode ? (isEn ? 'Done' : '完成') : (isEn ? 'Batch' : '批量')}</span>
        </button>
      </div>
    </div>
  );
}

export interface SidebarGroupHeaderRowProps {
  entry: SidebarGroupHeaderEntry;
  isEn: boolean;
  onToggleCollapse: (groupId: string | null) => void;
  onRenameGroup: (group: SessionGroup) => void;
  onReorderGroup: (groupId: string, direction: 'up' | 'down') => void;
  onDeleteGroup: (group: SessionGroup, memberCount: number) => void;
}

export const SidebarGroupHeaderRow = memo(function SidebarGroupHeaderRow({
  entry,
  isEn,
  onToggleCollapse,
  onRenameGroup,
  onReorderGroup,
  onDeleteGroup,
}: SidebarGroupHeaderRowProps) {
  const menuWrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);

  const group = entry.group;
  const moreLabel = group
    ? (isEn ? `Folder actions for ${group.name}` : `分组「${group.name}」的更多操作`)
    : (isEn ? 'Folder actions' : '分组操作');
  const closeMenu = useCallback(() => setMenuOpen(false), []);
  const { closeAndRestoreFocus, menuProps } = useMenuPopoverKeyboard({
    open: menuOpen,
    menuRef: popoverRef,
    triggerRef,
    onClose: closeMenu,
    ariaLabel: moreLabel,
  });

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!menuWrapRef.current?.contains(event.target as Node)) closeMenu();
    };
    const unregister = registerOverlayBackHandler(closeAndRestoreFocus);
    document.addEventListener('pointerdown', onPointerDown);
    const popup = popoverRef.current;
    const tree = menuWrapRef.current?.closest('nav');
    if (popup && tree && popup.getBoundingClientRect().bottom > tree.getBoundingClientRect().bottom) {
      popup.style.top = 'auto';
      popup.style.bottom = '100%';
    }
    return () => {
      unregister();
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [menuOpen, closeMenu, closeAndRestoreFocus]);

  const canMoveUp = Boolean(group && (entry.index ?? 0) > 0);
  const canMoveDown = Boolean(group && typeof entry.index === 'number' && typeof entry.totalGroups === 'number' && entry.index < entry.totalGroups - 1);

  return (
    <div className={`ah-sb-group-header${entry.collapsed ? ' is-collapsed' : ''}${group ? '' : ' is-ungrouped'}`}>
      <button
        type="button"
        className="ah-sb-group-toggle"
        aria-expanded={!entry.collapsed}
        onClick={() => onToggleCollapse(entry.groupId)}
      >
        <IconChevronRight size={13} className={`ah-sb-group-caret${entry.collapsed ? '' : ' is-open'}`} />
        <span className="ah-sb-group-icon" aria-hidden="true">
          {group ? <IconFolder size={13} /> : <IconFolderOff size={13} />}
        </span>
        <span className="ah-sb-group-name" title={entry.label}>{entry.label}</span>
        <span className="ah-sb-group-count tabular">{entry.count}</span>
      </button>

      {group ? (
        <div ref={menuWrapRef} className="ah-sb-group-menu-wrap">
          <button
            ref={triggerRef}
            type="button"
            className="ah-sb-group-more-btn"
            aria-label={moreLabel}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={(e) => {
              e.stopPropagation();
              setMenuOpen((prev) => !prev);
            }}
          >
            <IconMoreHorizontal size={14} />
          </button>
          {menuOpen ? (
            <div
              ref={popoverRef}
              className="session-menu-popover"
              {...menuProps}
              onClick={closeMenu}
            >
              <button
                type="button"
                role="menuitem"
                className="session-menu-item"
                onClick={(e) => {
                  e.stopPropagation();
                  closeMenu();
                  onRenameGroup(group);
                }}
              >
                <IconEdit size={13} />
                <span>{isEn ? 'Rename folder' : '重命名'}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="session-menu-item"
                disabled={!canMoveUp}
                onClick={(e) => {
                  e.stopPropagation();
                  closeAndRestoreFocus();
                  if (canMoveUp) onReorderGroup(group.id, 'up');
                }}
              >
                <IconArrowUp size={13} />
                <span>{isEn ? 'Move up' : '上移'}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="session-menu-item"
                disabled={!canMoveDown}
                onClick={(e) => {
                  e.stopPropagation();
                  closeAndRestoreFocus();
                  if (canMoveDown) onReorderGroup(group.id, 'down');
                }}
              >
                <IconArrowDown size={13} />
                <span>{isEn ? 'Move down' : '下移'}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="session-menu-item danger"
                onClick={(e) => {
                  e.stopPropagation();
                  closeMenu();
                  onDeleteGroup(group, entry.count);
                }}
              >
                <IconTrash size={13} />
                <span>{isEn ? 'Delete folder' : '删除分组'}</span>
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});

export interface SessionMoveToGroupMenuProps {
  groups: readonly SessionGroup[];
  currentGroupId?: string | null;
  isEn: boolean;
  onMoveToGroup: (groupId: string | null) => void;
  onCreateGroup?: () => void;
  onAfterSelect: () => void;
}

/**
 * Reusable Move-to-Group menu section rendered identically inside both
 * `LocalSessionActions` and `RemoteSessionRowMenu` for dual-track parity.
 * All interactive choices are `role="menuitem"` inside the parent `role="menu"`
 * so ArrowUp/ArrowDown/Home/End/Escape work uniformly.
 */
export function SessionMoveToGroupMenu({
  groups,
  currentGroupId,
  isEn,
  onMoveToGroup,
  onCreateGroup,
  onAfterSelect,
}: SessionMoveToGroupMenuProps) {
  const [expanded, setExpanded] = useState(false);
  const normalizedCurrent = typeof currentGroupId === 'string' && currentGroupId.trim() ? currentGroupId.trim() : null;

  return (
    <div className="session-menu-group-block" role="none">
      <div className="session-menu-divider" role="separator" />
      <button
        type="button"
        role="menuitem"
        className="session-menu-item session-menu-subtrigger"
        aria-expanded={expanded}
        onClick={(event) => {
          event?.stopPropagation?.();
          setExpanded((prev) => !prev);
        }}
      >
        <IconFolder size={14} />
        <span className="session-menu-subtrigger-label">{isEn ? 'Move to folder' : '移入分组'}</span>
        <IconChevronRight size={13} className={`ah-sb-group-caret${expanded ? ' is-open' : ''}`} />
      </button>
      {expanded ? (
        <div className="session-menu-sublist" role="none">
          {groups.map((group) => {
            const active = normalizedCurrent === group.id;
            return (
              <button
                key={group.id}
                type="button"
                role="menuitem"
                className={`session-menu-item session-menu-subitem${active ? ' is-active' : ''}`}
                onClick={(event) => {
                  event?.stopPropagation?.();
                  onAfterSelect();
                  onMoveToGroup(group.id);
                }}
              >
                <span className="session-menu-check-slot" aria-hidden="true">
                  {active ? <IconCheck size={12} /> : null}
                </span>
                <span className="session-menu-subitem-name">{group.name}</span>
              </button>
            );
          })}
          <button
            type="button"
            role="menuitem"
            className={`session-menu-item session-menu-subitem${normalizedCurrent === null ? ' is-active' : ''}`}
            onClick={(event) => {
              event?.stopPropagation?.();
              onAfterSelect();
              onMoveToGroup(null);
            }}
          >
            <span className="session-menu-check-slot" aria-hidden="true">
              {normalizedCurrent === null ? <IconCheck size={12} /> : null}
            </span>
            <span className="session-menu-subitem-name">{isEn ? 'Ungrouped' : '未分组'}</span>
          </button>
          {onCreateGroup ? (
            <button
              type="button"
              role="menuitem"
              className="session-menu-item session-menu-subitem"
              onClick={(event) => {
                event?.stopPropagation?.();
                onAfterSelect();
                onCreateGroup();
              }}
            >
              <IconFolderPlus size={12} />
              <span className="session-menu-subitem-name">{isEn ? 'New folder…' : '新建分组…'}</span>
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
