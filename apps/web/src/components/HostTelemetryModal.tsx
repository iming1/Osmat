/**
 * Osmat v2.7.6 — Spacious Host & Workstation Telemetry Modal (`HostTelemetryModal.tsx`).
 * Moves the dense hardware telemetry card out of the narrow right sidebar into a spacious native
 * `<dialog closedby="any">` view with Safari click-outside fallback and Android back-stack support.
 * Author: Tanner
 */
import { useId, useRef } from 'react';
import { useI18n } from '../i18n/messages';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { RemoteDesktopStore } from '../state/useRemoteDesktopStore';
import type { OsmatProductStore } from '../types/product';
import { useNativeModalDialog } from '../utils/useNativeModalDialog';
import { ContextHostTelemetryCard } from './ContextHostTelemetryCard';
import { IconClose, IconMonitor, IconSliders } from './Icons';

export interface HostTelemetryModalProps {
  open: boolean;
  onClose: () => void;
  store: OsmatProductStore;
  agentHub?: AgentHubGlobalStore;
  remoteDesktop?: RemoteDesktopStore;
  onOpenAgentHubRunner?: () => void;
  onOpenSettingsHost?: () => void;
  onBindWorkstation?: () => void;
}

export function HostTelemetryModal({
  open,
  onClose,
  store,
  agentHub,
  remoteDesktop,
  onOpenAgentHubRunner,
  onOpenSettingsHost,
  onBindWorkstation,
}: HostTelemetryModalProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const openSettingsLabel = isEn ? 'Open in Settings' : '在设置中管理';
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  useNativeModalDialog(dialogRef, open, onClose);

  if (!open) {
    return (
      <dialog
        ref={dialogRef}
        className="host-telemetry-dialog"
        aria-labelledby={titleId}
        {...({ closedby: 'any' } as Record<string, unknown>)}
      />
    );
  }

  return (
    <dialog
      ref={dialogRef}
      className="host-telemetry-dialog"
      aria-labelledby={titleId}
      {...({ closedby: 'any' } as Record<string, unknown>)}
    >
      <div className="host-telemetry-dialog-inner">
        <header className="host-telemetry-dialog-head">
          <div className="host-telemetry-dialog-title-wrap">
            <span className="ctx-nav-tile" aria-hidden="true">
              <IconMonitor size={16} />
            </span>
            <h2 id={titleId}>{isEn ? 'Workstation status' : '工作站状态'}</h2>
          </div>
          <div className="host-telemetry-dialog-head-actions">
            {onOpenSettingsHost ? (
              <button
                type="button"
                className="btn btn-compact btn-subtle"
                aria-label={openSettingsLabel}
                title={openSettingsLabel}
                onClick={() => {
                  onClose();
                  onOpenSettingsHost();
                }}
              >
                <IconSliders size={13} />
                <span>{openSettingsLabel}</span>
              </button>
            ) : null}
            <button
              type="button"
              className="ht-sheet-close"
              aria-label={isEn ? 'Close' : '关闭'}
              onClick={onClose}
            >
              <IconClose size={15} />
            </button>
          </div>
        </header>

        <div className="host-telemetry-dialog-body">
          <ContextHostTelemetryCard
            store={store}
            agentHub={agentHub}
            remoteDesktop={remoteDesktop}
            variant="spacious"
            onBeforeNavigate={onClose}
            onBindWorkstation={onBindWorkstation}
            onOpenAgentHubRunner={
              onOpenAgentHubRunner
                ? () => {
                    onClose();
                    onOpenAgentHubRunner();
                  }
                : undefined
            }
          />
        </div>
      </div>
    </dialog>
  );
}
