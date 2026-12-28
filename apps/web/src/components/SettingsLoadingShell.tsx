/**
 * Osmat — Loading shell for lazy-loaded Settings page (`SettingsLoadingShell.tsx`).
 * Mirrors the two-column `.settings-md-body` geometry of `OsmatSettingsPage`.
 * Author: Tanner
 */

import { MESSAGES, useI18n, type OsmatLocale } from '../i18n/messages';

export function SettingsLoadingShell({
  open,
  isMobile,
  gateway,
  locale,
}: {
  open: boolean;
  isMobile: boolean;
  gateway?: boolean;
  locale?: OsmatLocale;
}) {
  const { locale: ctxLocale } = useI18n();
  if (!open) return null;
  const activeLocale = locale ?? ctxLocale;
  return (
    <div
      className="settings-page"
      role="status"
      aria-busy="true"
      aria-label={MESSAGES[activeLocale].lazyLoadingSettings}
    >
      <header className="ht-settings-header">
        <div className="ht-settings-header-inner">
          <div className="osmat-skeleton-card" style={{ width: 120, height: 28, borderRadius: 10 }} />
          <div className="osmat-skeleton-card" style={{ width: 180, height: 34, borderRadius: 999 }} />
        </div>
      </header>
      <div className="settings-md-body">
        {!isMobile ? (
          <aside className="settings-md-nav" aria-hidden="true">
            {[2, 3, gateway ? 2 : 3].map((count, group) => (
              <div key={group} className="settings-nav-group">
                {Array.from({ length: count }, (_, idx) => (
                  <div key={idx} className="osmat-skeleton-card" style={{ height: 48, borderRadius: 13 }} />
                ))}
              </div>
            ))}
          </aside>
        ) : null}
        <div className="settings-md-detail">
          <div className="settings-md-detail-inner">
            <div className="osmat-skeleton-card" style={{ height: 78 }} />
            <div className="osmat-skeleton-card" style={{ height: 220 }} />
            <div className="osmat-skeleton-card" style={{ height: 180 }} />
          </div>
        </div>
      </div>
    </div>
  );
}
