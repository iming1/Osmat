/**
 * Registry-driven plugin stage host (`HostPluginStages.tsx`).
 * Renders mounted enabled plugin stages inside `LazyStageSlot` without hardcoding
 * specific plugin components in `App.tsx`.
 * Author: Tanner
 */
import type { UIEvent } from 'react';
import { LazyStageSlot } from '../components/LazyStageSlot';
import type { OsmatLocale } from '../i18n/messages';
import type { HostPluginEntry } from './registry';

export interface HostPluginStagesProps {
  plugins: ReadonlyArray<HostPluginEntry>;
  mountedStageIds: ReadonlyArray<string>;
  activeStageId?: string;
  locale: OsmatLocale;
  isMobile: boolean;
  onBackToChat: () => boolean;
  onOpenSettings: (pluginId?: string) => void;
  onBringToChat: (label: string, text: string) => void;
  onScroll: (event: UIEvent<HTMLDivElement>) => void;
}

export function HostPluginStages({
  plugins,
  mountedStageIds,
  activeStageId,
  locale,
  isMobile,
  onBackToChat,
  onOpenSettings,
  onBringToChat,
  onScroll,
}: HostPluginStagesProps) {
  const isEn = locale === 'en';
  return (
    <>
      {plugins.map((plugin) => {
        if (!plugin.stage || !mountedStageIds.includes(plugin.id)) return null;
        const isVisible = activeStageId === plugin.id;
        const loadingLabel = isEn
          ? (plugin.stage.loadingLabelEn ?? plugin.stage.loadingLabel)
          : plugin.stage.loadingLabel;
        return (
          <div
            key={plugin.id}
            className={`osmat-stage-pane${isVisible ? '' : ' is-cached-hidden'}`}
            aria-hidden={!isVisible ? true : undefined}
            inert={!isVisible || undefined}
          >
            <LazyStageSlot
              scope={`${plugin.id}-stage`}
              locale={locale}
              loadingLabel={loadingLabel}
              onDismiss={() => { onBackToChat(); }}
            >
              {plugin.stage.render({
                isEn,
                visible: isVisible,
                isMobile,
                onBackToChat,
                onOpenSettings: () => onOpenSettings(plugin.id),
                onBringToChat,
                onScroll,
              })}
            </LazyStageSlot>
          </div>
        );
      })}
    </>
  );
}
