/**
 * Osmat — Interactive, Searchable, Localized Keyboard Shortcuts Editor Modal (`KeyboardShortcutsModal.tsx`).
 * Built with native <dialog> + useNativeModalDialog so Escape cancels active recording first,
 * and otherwise dismisses this modal before underlying panels.
 * Author: Tanner
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  detectShortcutPlatform,
  filterShortcutGroups,
  formatShortcutKeys,
  formatShortcutLabel,
  type ShortcutKeyToken,
  type ShortcutPlatform,
} from '../constants/keyboardShortcuts';
import '../i18n/registerModalMessages';
import { useI18n } from '../i18n/messages';
import {
  eventToShortcutCombo,
  findShortcutConflict,
  isLoneModifierEvent,
  resetShortcutEntry,
  resolveShortcutEntries,
  sanitizeShortcutKeybindings,
  setShortcutEnabled,
  type ShortcutKeybindingsMap,
} from '../utils/shortcutKeybindings';
import { useNativeModalDialog } from '../utils/useNativeModalDialog';
import { IconAlertFence, IconClose, IconKeyboard, IconRefresh, IconSearch } from './Icons';

export interface KeyboardShortcutsModalProps {
  open: boolean;
  onClose: () => void;
  platform?: ShortcutPlatform;
  dovetEnabled?: boolean;
  hasActiveChat?: boolean;
  keybindings?: ShortcutKeybindingsMap;
  onChangeKeybindings?: (next: ShortcutKeybindingsMap) => void;
}

interface RowFeedback {
  entryId: string;
  message: string;
}

function renderKeycapBindings(
  entryId: string,
  bindings: readonly (readonly ShortcutKeyToken[])[],
  platform: ShortcutPlatform,
) {
  return bindings.map((combo, comboIdx) => {
    const tokens = formatShortcutKeys(combo, platform);
    return (
      <span key={`${entryId}-${comboIdx}`} className="shortcuts-combo">
        {comboIdx > 0 ? <span className="shortcut-or" aria-hidden="true">/</span> : null}
        {tokens.map((token, tokenIdx) => (
          <span key={`${entryId}-${comboIdx}-${tokenIdx}`} className="shortcuts-token-wrap">
            {tokenIdx > 0 ? <span className="shortcut-plus" aria-hidden="true">+</span> : null}
            <kbd className="shortcut-kbd">{token}</kbd>
          </span>
        ))}
      </span>
    );
  });
}

export function KeyboardShortcutsModal({
  open,
  onClose,
  platform,
  dovetEnabled = true,
  hasActiveChat = true,
  keybindings,
  onChangeKeybindings,
}: KeyboardShortcutsModalProps) {
  const { locale, t } = useI18n();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const [query, setQuery] = useState<string>('');
  const [recordingId, setRecordingId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<RowFeedback | null>(null);

  const editable = typeof onChangeKeybindings === 'function';
  const resolvedPlatform = useMemo(
    () => platform ?? detectShortcutPlatform(),
    [platform],
  );
  const resolvedEntries = useMemo(
    () => resolveShortcutEntries(keybindings),
    [keybindings],
  );
  const hasAnyCustom = useMemo(
    () => resolvedEntries.some((entry) => entry.customized),
    [resolvedEntries],
  );
  const filteredGroups = useMemo(
    () => filterShortcutGroups(query, { dovetEnabled, hasActiveChat, entries: resolvedEntries }),
    [query, dovetEnabled, hasActiveChat, resolvedEntries],
  );

  useNativeModalDialog(dialogRef, open, onClose, { resetReturnValue: true });

  useEffect(() => {
    if (!open) {
      setRecordingId(null);
      setFeedback(null);
      return;
    }
    setQuery('');
    setRecordingId(null);
    setFeedback(null);
    const raf = window.requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
    return () => window.cancelAnimationFrame(raf);
  }, [open]);

  useEffect(() => {
    if (!open || !recordingId || !onChangeKeybindings) return;
    const dialog = dialogRef.current;

    const handleCancel = (event: Event) => {
      event.preventDefault();
      setRecordingId(null);
      setFeedback(null);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setRecordingId(null);
        setFeedback(null);
        return;
      }
      if (isLoneModifierEvent(event)) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      event.preventDefault();
      event.stopPropagation();

      const combo = eventToShortcutCombo(event, resolvedPlatform);
      if (!combo) {
        setFeedback({ entryId: recordingId, message: t.shortcutsInvalidCombo });
        return;
      }
      const conflict = findShortcutConflict(recordingId, combo, keybindings, resolvedPlatform);
      if (conflict) {
        const conflictLabel = locale === 'en' ? conflict.entry.label.en : conflict.entry.label.zh;
        setFeedback({
          entryId: recordingId,
          message: t.shortcutsConflictAlert(formatShortcutLabel(combo, resolvedPlatform), conflictLabel),
        });
        return;
      }
      const next = sanitizeShortcutKeybindings({
        ...keybindings,
        [recordingId]: { ...keybindings?.[recordingId], binding: combo, enabled: true },
      });
      onChangeKeybindings(next);
      setRecordingId(null);
      setFeedback(null);
    };

    window.addEventListener('keydown', handleKeyDown, true);
    dialog?.addEventListener('cancel', handleCancel);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
      dialog?.removeEventListener('cancel', handleCancel);
    };
  }, [open, recordingId, keybindings, locale, onChangeKeybindings, resolvedPlatform, t]);

  const dismiss = () => {
    setRecordingId(null);
    setFeedback(null);
    const dialog = dialogRef.current;
    if (dialog?.open) dialog.close();
    else onClose();
  };

  const toggleEntryEnabled = (entryId: string, enabled: boolean) => {
    if (!onChangeKeybindings) return;
    if (recordingId === entryId && !enabled) setRecordingId(null);
    const result = setShortcutEnabled(entryId, enabled, keybindings, resolvedPlatform);
    if (!result.ok && result.conflict && result.combo) {
      const conflictLabel = locale === 'en' ? result.conflict.entry.label.en : result.conflict.entry.label.zh;
      setFeedback({
        entryId,
        message: t.shortcutsConflictActionAlert(formatShortcutLabel(result.combo, resolvedPlatform), conflictLabel),
      });
      return;
    }
    if (feedback?.entryId === entryId) setFeedback(null);
    onChangeKeybindings(result.keybindings);
  };

  const resetEntry = (entryId: string) => {
    if (!onChangeKeybindings) return;
    if (recordingId === entryId) setRecordingId(null);
    const result = resetShortcutEntry(entryId, keybindings, resolvedPlatform);
    if (!result.ok && result.conflict && result.combo) {
      const conflictLabel = locale === 'en' ? result.conflict.entry.label.en : result.conflict.entry.label.zh;
      setFeedback({
        entryId,
        message: t.shortcutsConflictActionAlert(formatShortcutLabel(result.combo, resolvedPlatform), conflictLabel),
      });
      return;
    }
    if (feedback?.entryId === entryId) setFeedback(null);
    onChangeKeybindings(result.keybindings);
  };

  const resetAll = () => {
    if (!onChangeKeybindings) return;
    setRecordingId(null);
    setFeedback(null);
    onChangeKeybindings({});
  };

  return (
    <dialog
      ref={dialogRef}
      className="v2-dialog shortcuts-dialog"
      aria-labelledby="osmat-shortcuts-title"
      data-shortcut-recording={recordingId ? 'true' : undefined}
      {...({ closedby: 'any' } as Record<string, string>)}
    >
      <div className="shortcuts-header">
        <div className="shortcuts-title-wrap">
          <IconKeyboard size={17} className="shortcuts-title-icon" />
          <h2 id="osmat-shortcuts-title">{t.shortcutsTitle}</h2>
        </div>
        <div className="shortcuts-header-actions">
          {editable && hasAnyCustom ? (
            <button
              type="button"
              className="shortcuts-reset-all-btn"
              onClick={resetAll}
            >
              <IconRefresh size={13} />
              <span>{t.shortcutsResetAll}</span>
            </button>
          ) : null}
          <button
            type="button"
            className="remote-modal-close"
            aria-label={t.shortcutsCloseAria}
            onClick={dismiss}
          >
            <IconClose size={15} />
          </button>
        </div>
      </div>

      <div className="cmdk-search-row shortcuts-search-row">
        <IconSearch size={15} style={{ color: 'var(--remote-muted)', flexShrink: 0 }} />
        <input
          ref={inputRef}
          type="search"
          autoFocus
          placeholder={t.shortcutsSearchPlaceholder}
          aria-label={t.shortcutsSearchAria}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {query ? (
          <button
            type="button"
            className="remote-search-clear"
            aria-label={t.shortcutsClearSearchAria}
            onClick={() => {
              setQuery('');
              inputRef.current?.focus({ preventScroll: true });
            }}
          >
            <IconClose size={12} />
          </button>
        ) : null}
      </div>

      <div
        className="shortcuts-body"
        tabIndex={0}
        role="region"
        aria-label={t.shortcutsListAria}
      >
        {filteredGroups.length > 0 ? (
          filteredGroups.map(({ group, entries }) => (
            <section
              key={group.id}
              className="shortcuts-group"
              aria-labelledby={`osmat-shortcuts-grp-${group.id}`}
            >
              <h3 id={`osmat-shortcuts-grp-${group.id}`} className="shortcuts-group-title">
                {locale === 'en' ? group.label.en : group.label.zh}
              </h3>
              <ul className="shortcuts-list">
                {entries.map((entry) => {
                  const rowLabel = locale === 'en' ? entry.label.en : entry.label.zh;
                  const isRecording = recordingId === entry.id;
                  const isEditableRow = Boolean(entry.customizable && editable);
                  const rowAlert = feedback?.entryId === entry.id ? feedback.message : null;
                  const currentBindingText = entry.bindings
                    .map((combo) => formatShortcutLabel(combo, resolvedPlatform))
                    .join(' / ');
                  return (
                    <li
                      key={entry.id}
                      className={`shortcuts-row${!entry.enabled ? ' is-disabled' : ''}${isRecording ? ' is-recording' : ''}`}
                    >
                      <div className="shortcuts-row-main">
                        <span className="shortcuts-label">{rowLabel}</span>
                        {isEditableRow ? (
                          <div className="shortcuts-controls">
                            <button
                              type="button"
                              className={`shortcuts-record-btn${isRecording ? ' is-recording' : ''}`}
                              aria-pressed={isRecording}
                              aria-label={t.shortcutsRecordAria(rowLabel, currentBindingText)}
                              onClick={() => {
                                setFeedback(null);
                                setRecordingId(isRecording ? null : entry.id);
                              }}
                            >
                              {isRecording ? (
                                <span className="shortcuts-recording-prompt">{t.shortcutsRecordingPrompt}</span>
                              ) : (
                                <span className="shortcuts-keys">
                                  {renderKeycapBindings(entry.id, entry.bindings, resolvedPlatform)}
                                </span>
                              )}
                            </button>
                            {entry.customized ? (
                              <button
                                type="button"
                                className="shortcuts-reset-btn"
                                aria-label={t.shortcutsResetRowAria(rowLabel)}
                                title={t.shortcutsResetRowAria(rowLabel)}
                                onClick={() => resetEntry(entry.id)}
                              >
                                <IconRefresh size={13} />
                              </button>
                            ) : null}
                            <input
                              type="checkbox"
                              role="switch"
                              className="shortcuts-switch"
                              checked={entry.enabled}
                              aria-label={t.shortcutsToggleAria(rowLabel, entry.enabled)}
                              onChange={(e) => toggleEntryEnabled(entry.id, e.currentTarget.checked)}
                            />
                          </div>
                        ) : (
                          <span className="shortcuts-keys">
                            {renderKeycapBindings(entry.id, entry.bindings, resolvedPlatform)}
                          </span>
                        )}
                      </div>
                      {rowAlert ? (
                        <div className="shortcuts-inline-alert" role="alert">
                          <IconAlertFence size={13} className="shortcuts-alert-icon" />
                          <span>{rowAlert}</span>
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </section>
          ))
        ) : (
          <div className="muted-text shortcuts-empty" role="status">
            {t.shortcutsEmptyResult(query)}
          </div>
        )}
      </div>
    </dialog>
  );
}
