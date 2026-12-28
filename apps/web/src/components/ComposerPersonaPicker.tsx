/**
 * Osmat Compact Assistant Persona Selectors (`ComposerPersonaPicker.tsx`).
 * - `WelcomePersonaSelector`: compact pill bar for `OsmatWelcome` when personas exist
 * - `ComposerPersonaToolbarControl` & `useComposerPersonaControl`: compact toolbar picker for `ComposerToolbar`
 * Author: Tanner
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { UserRound } from 'lucide-react';
import type { AssistantPersona } from '@osmat/protocol';
import { updateProductSession } from '../state/productApiClient';
import type { OsmatProductStore } from '../types/product';
import { IconCheck, IconChevronDown, IconClose } from './Icons';
import { registerOverlayBackHandler } from './Primitives';

export interface ComposerPersonaToolbarConfig {
  personas: readonly AssistantPersona[];
  activePersonaId: string | null;
  activePersonaName: string | null;
  hasCustomSnapshot: boolean;
  isEn: boolean;
  open: boolean;
  disabled?: boolean;
  onToggle: () => void;
  onClose: () => void;
  onSelect: (personaId: string | null) => void;
  onOpenManage?: () => void;
}

export function useComposerPersonaControl(params: {
  store: OsmatProductStore;
  isEn: boolean;
  disabled?: boolean;
  onWillOpen?: () => void;
}): ComposerPersonaToolbarConfig | undefined {
  const { store, isEn, disabled = false, onWillOpen } = params;
  const [open, setOpen] = useState(false);
  const personas = store.settings?.assistantPersonas ?? [];
  const activeSession = store.activeSession;
  const activePersonaId = activeSession ? (activeSession.assistantId ?? null) : (store.selectedAssistantId ?? null);
  const matchedPersona = useMemo(
    () => (activePersonaId ? personas.find((p) => p.id === activePersonaId) ?? null : null),
    [personas, activePersonaId],
  );
  const hasCustomSnapshot = Boolean(activeSession?.assistantInstruction?.trim()) && !matchedPersona;

  useEffect(() => {
    setOpen(false);
  }, [activeSession?.sessionId]);

  const handleSelect = useCallback((nextId: string | null) => {
    setOpen(false);
    const nextPersona = nextId ? personas.find((p) => p.id === nextId) ?? null : null;
    if (!activeSession) {
      store.setSelectedAssistantId?.(nextPersona ? nextPersona.id : '');
      return;
    }
    const sid = activeSession.sessionId;
    const patch = nextPersona
      ? { assistantId: nextPersona.id, assistantInstruction: nextPersona.systemInstruction }
      : { assistantId: '', assistantInstruction: '' };
    store.applySessionPatch?.(sid, activeSession, {
      assistantId: nextPersona?.id,
      assistantInstruction: nextPersona?.systemInstruction,
    });
    void updateProductSession(sid, patch).then((updated) => {
      if (updated) store.applySessionPatch?.(sid, updated);
    }).catch(() => {});
  }, [activeSession, personas, store]);

  const handleToggle = useCallback(() => {
    setOpen((prev) => {
      if (!prev) onWillOpen?.();
      return !prev;
    });
  }, [onWillOpen]);

  const handleClose = useCallback(() => setOpen(false), []);

  return useMemo<ComposerPersonaToolbarConfig | undefined>(() => {
    if (personas.length === 0 && !activePersonaId && !hasCustomSnapshot) return undefined;
    return {
      personas,
      activePersonaId,
      activePersonaName: matchedPersona?.name ?? (hasCustomSnapshot ? (isEn ? 'Custom' : '已保存角色') : null),
      hasCustomSnapshot,
      isEn,
      open,
      disabled,
      onToggle: handleToggle,
      onClose: handleClose,
      onSelect: handleSelect,
      onOpenManage: () => {
        setOpen(false);
        store.setActivePage('prompts');
      },
    };
  }, [personas, activePersonaId, matchedPersona, hasCustomSnapshot, isEn, open, disabled, handleToggle, handleClose, handleSelect, store]);
}

export function ComposerPersonaToolbarControl({ config }: { config: ComposerPersonaToolbarConfig }) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const { personas, activePersonaId, activePersonaName, isEn, open, disabled, onToggle, onClose, onSelect, onOpenManage } = config;

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      const targetEl = target instanceof Element ? target : null;
      if (!target) return;
      if (wrapRef.current?.contains(target) || targetEl?.closest('[data-composer-popover="persona-picker"]')) return;
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    const unregBack = registerOverlayBackHandler(onClose);
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      unregBack();
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, onClose]);

  const triggerLabel = activePersonaName || (isEn ? 'Persona' : '角色');

  return (
    <div ref={wrapRef} className="composer-prompt-wrap">
      <button
        type="button"
        className={`composer-tool-btn${open || activePersonaName ? ' active' : ''}`}
        disabled={disabled}
        aria-expanded={open}
        aria-label={isEn ? `Assistant persona: ${triggerLabel}` : `助手角色：${triggerLabel}`}
        title={isEn ? `Assistant persona: ${triggerLabel}` : `助手角色：${triggerLabel}`}
        onClick={onToggle}
      >
        <UserRound size={15} strokeWidth={1.85} aria-hidden="true" />
        <span className="composer-tool-label" style={{ maxWidth: 96, overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {triggerLabel}
        </span>
        <IconChevronDown size={12} className="composer-tool-caret" />
      </button>

      {open ? (
        <div
          className="composer-prompt-popover"
          data-composer-popover="persona-picker"
          role="dialog"
          aria-label={isEn ? 'Assistant personas' : '助手角色'}
        >
          <div className="composer-prompt-head">
            <strong className="composer-prompt-title">{isEn ? 'Assistant Persona' : '助手角色'}</strong>
            <div className="composer-prompt-head-actions">
              {onOpenManage ? (
                <button type="button" className="composer-prompt-scope-btn" onClick={onOpenManage}>
                  {isEn ? 'Manage' : '管理'}
                </button>
              ) : null}
              <button
                type="button"
                className="composer-prompt-icon-btn"
                aria-label={isEn ? 'Close persona picker' : '关闭角色选择'}
                onClick={onClose}
              >
                <IconClose size={14} />
              </button>
            </div>
          </div>
          <div className="composer-prompt-list" role="listbox" aria-label={isEn ? 'Saved personas' : '已保存角色'}>
            <button
              type="button"
              role="option"
              aria-selected={!activePersonaId}
              className={`composer-prompt-item${!activePersonaId ? ' is-active' : ''}`}
              onClick={() => onSelect(null)}
            >
              <span className="composer-prompt-item-head">
                <span className="composer-prompt-item-title">{isEn ? 'Default (no persona)' : '默认（不使用角色）'}</span>
                {!activePersonaId ? <IconCheck size={14} /> : null}
              </span>
              <span className="composer-prompt-item-desc">
                {isEn ? 'Use global start instruction and session defaults.' : '使用全局起始指令与默认会话参数。'}
              </span>
            </button>
            {personas.map((persona) => {
              const selected = persona.id === activePersonaId;
              return (
                <button
                  key={persona.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={`composer-prompt-item${selected ? ' is-active' : ''}`}
                  onClick={() => onSelect(persona.id)}
                >
                  <span className="composer-prompt-item-head">
                    <span className="composer-prompt-item-title">{persona.name}</span>
                    {selected ? <IconCheck size={14} /> : null}
                  </span>
                  <span className="composer-prompt-item-desc">
                    {persona.description || persona.systemInstruction}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function WelcomePersonaSelector({ store, isEn }: { store: OsmatProductStore; isEn: boolean }) {
  const personas = store.settings?.assistantPersonas ?? [];
  if (personas.length === 0) return null;
  const activeId = store.selectedAssistantId ?? null;

  return (
    <div
      className="prompt-snippet-agents"
      role="group"
      aria-label={isEn ? 'Select assistant persona' : '选择助手角色'}
      style={{ justifyContent: 'center', maxWidth: '100%', padding: '0 4px' }}
    >
      <button
        type="button"
        className={`prompt-agent-chip${!activeId ? ' is-selected' : ''}`}
        aria-pressed={!activeId}
        onClick={() => store.setSelectedAssistantId?.('')}
      >
        {isEn ? 'Default' : '默认'}
      </button>
      {personas.slice(0, 8).map((persona) => {
        const active = activeId === persona.id;
        return (
          <button
            key={persona.id}
            type="button"
            className={`prompt-agent-chip${active ? ' is-selected' : ''}`}
            aria-pressed={active}
            title={persona.description || persona.systemInstruction}
            onClick={() => store.setSelectedAssistantId?.(active ? '' : persona.id)}
          >
            {persona.name}
          </button>
        );
      })}
    </div>
  );
}
