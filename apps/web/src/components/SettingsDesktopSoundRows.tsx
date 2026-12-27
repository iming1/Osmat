/**
 * Desktop & Web alert sound chime and quiet-hours controls extracted from `SettingsNotificationsPanel.tsx`
 * to keep panel modules well within the 800-line guardrail.
 * Author: Tanner
 */
import {
  DEFAULT_QUIET_HOURS_END,
  DEFAULT_QUIET_HOURS_START,
} from '../state/desktopAlertSound';
import type { OsmatUiPreferences } from '../state/uiPreferences';
import { IconMoon, IconMusic } from './Icons';
import { SettingsDivider, SettingsSwitchRow } from './Primitives';

export function SettingsDesktopSoundRows({
  baseId,
  prefs,
  updateUiPrefs,
  isEn,
}: {
  baseId: string;
  prefs: OsmatUiPreferences;
  updateUiPrefs: (fn: (prev: OsmatUiPreferences) => OsmatUiPreferences) => void;
  isEn: boolean;
}) {
  const soundEnabled = prefs.notifications.soundEnabled !== false;
  const quietEnabled = Boolean(prefs.notifications.quietHoursEnabled);
  const quietStart = prefs.notifications.quietHoursStart || DEFAULT_QUIET_HOURS_START;
  const quietEnd = prefs.notifications.quietHoursEnd || DEFAULT_QUIET_HOURS_END;

  return (
    <>
      <SettingsDivider />
      <SettingsSwitchRow
        icon={<IconMusic size={15} />}
        title={isEn ? 'Alert Sound Chime' : '提醒提示音'}
        detail={
          isEn
            ? 'Play a subtle chime for replies, approvals, and errors (even when focused)'
            : '收到回复、审批或出错时播放轻提示音（窗口聚焦时也生效）'
        }
        checked={soundEnabled}
        onChange={(on) =>
          updateUiPrefs((p) => ({
            ...p,
            notifications: { ...p.notifications, soundEnabled: on },
          }))
        }
      />
      <SettingsDivider />
      <SettingsSwitchRow
        icon={<IconMoon size={15} />}
        title={isEn ? 'Quiet Hours' : '免打扰时段'}
        detail={
          isEn
            ? `Mute desktop alert chimes from ${quietStart} to ${quietEnd}`
            : `在 ${quietStart} 至 ${quietEnd} 期间静音桌面提示音`
        }
        checked={quietEnabled}
        onChange={(on) =>
          updateUiPrefs((p) => ({
            ...p,
            notifications: {
              ...p.notifications,
              quietHoursEnabled: on,
              quietHoursStart: p.notifications.quietHoursStart || DEFAULT_QUIET_HOURS_START,
              quietHoursEnd: p.notifications.quietHoursEnd || DEFAULT_QUIET_HOURS_END,
            },
          }))
        }
      />
      {quietEnabled ? (
        <div
          className="settings-inline-pad"
          style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', paddingTop: 0 }}
        >
          <label
            htmlFor={`${baseId}-quiet-start`}
            className="muted-text"
            style={{ fontSize: '0.8125rem', display: 'inline-flex', alignItems: 'center', gap: 6 }}
          >
            <span>{isEn ? 'From' : '开始'}</span>
            <input
              id={`${baseId}-quiet-start`}
              type="time"
              className="input"
              style={{ width: 'auto', minHeight: 30, padding: '2px 8px', fontVariantNumeric: 'tabular-nums' }}
              value={quietStart}
              onChange={(e) => {
                const value = e.target.value;
                updateUiPrefs((p) => ({
                  ...p,
                  notifications: { ...p.notifications, quietHoursStart: value || DEFAULT_QUIET_HOURS_START },
                }));
              }}
            />
          </label>
          <label
            htmlFor={`${baseId}-quiet-end`}
            className="muted-text"
            style={{ fontSize: '0.8125rem', display: 'inline-flex', alignItems: 'center', gap: 6 }}
          >
            <span>{isEn ? 'To' : '结束'}</span>
            <input
              id={`${baseId}-quiet-end`}
              type="time"
              className="input"
              style={{ width: 'auto', minHeight: 30, padding: '2px 8px', fontVariantNumeric: 'tabular-nums' }}
              value={quietEnd}
              onChange={(e) => {
                const value = e.target.value;
                updateUiPrefs((p) => ({
                  ...p,
                  notifications: { ...p.notifications, quietHoursEnd: value || DEFAULT_QUIET_HOURS_END },
                }));
              }}
            />
          </label>
        </div>
      ) : null}
    </>
  );
}
