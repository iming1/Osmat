/**
 * Pure ntfy URL validation, notification channel badge state, and host-aware copy helpers.
 * Extracted from `SettingsNotificationsPanel.tsx` to keep panel modules concise (<= 800 lines).
 * Author: Tanner
 */

export const DEFAULT_NTFY_SERVER = 'https://ntfy.sh';

export type NtfyUrlValidationResult =
  | { ok: true; normalizedUrl: string }
  | { ok: false; error: 'INVALID_NTFY_URL' | 'INVALID_NTFY_URL_SCHEME' };

export function validateNtfyServerUrl(raw: unknown): NtfyUrlValidationResult {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'INVALID_NTFY_URL' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, normalizedUrl: DEFAULT_NTFY_SERVER };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'INVALID_NTFY_URL' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'INVALID_NTFY_URL_SCHEME' };
  }
  return { ok: true, normalizedUrl: trimmed.replace(/\/+$/, '') };
}

export function resolveNtfyInvalidUrlToast(isEn: boolean): string {
  return isEn
    ? 'Invalid ntfy server URL — use http:// or https://'
    : '推送服务地址无效，请使用 http:// 或 https:// 开头的网址';
}

export function resolveNtfySaveToast(opts: {
  cleanTopic: string;
  nextEnabled: boolean;
  isEn: boolean;
}): string {
  if (!opts.cleanTopic) {
    return opts.isEn ? 'Cleared ntfy topic' : '已清除 ntfy 推送配置';
  }
  if (opts.nextEnabled) {
    return opts.isEn ? 'Push notification settings saved & enabled' : '已保存并开启 ntfy 远程推送';
  }
  return opts.isEn
    ? 'ntfy settings saved (push remains off)'
    : '已保存 ntfy 配置（推送仍处于关闭状态）';
}

export function resolveTestAlertFallbackToast(opts: {
  inTauriDesktop: boolean;
  showMobileOnly: boolean;
  isEn: boolean;
}): string {
  if (opts.inTauriDesktop) {
    return opts.isEn
      ? 'Desktop alert could not be shown — check OS notification settings'
      : '桌面提醒未能弹出，请检查系统通知设置';
  }
  if (opts.showMobileOnly) {
    return opts.isEn
      ? 'Allow system notifications for Osmat in Android settings first'
      : '请先在手机系统设置中允许 Osmat 发送通知';
  }
  return opts.isEn ? 'Allow browser notifications first' : '请先在浏览器权限中允许通知';
}

export interface NtfyDraftValues {
  ntfyServer: string;
  ntfyTopic: string;
  ntfyToken: string;
}

export interface NtfyPrefsShape extends NtfyDraftValues {
  ntfyEnabled: boolean;
  fcmEnabled?: boolean;
  soundEnabled?: boolean;
}

export type TestPushMode = 'main' | 'ntfy';

export type PreparedTestPush<T extends NtfyPrefsShape> =
  | { ok: true; nextNotif: T }
  | { ok: false; errorToast: string };

export function prepareTestPushNotification<T extends NtfyPrefsShape>(opts: {
  mode: TestPushMode;
  savedNotif: T;
  drafts?: NtfyDraftValues;
  isEn: boolean;
}): PreparedTestPush<T> {
  const { mode, savedNotif, drafts, isEn } = opts;
  if (mode === 'ntfy') {
    const cleanTopic = (drafts?.ntfyTopic ?? '').trim();
    if (!cleanTopic) {
      return {
        ok: false,
        errorToast: isEn
          ? 'Enter a topic name before testing ntfy push'
          : '请先填写订阅频道 (Topic) 后再发送测试通知',
      };
    }
    const validated = validateNtfyServerUrl(drafts?.ntfyServer ?? '');
    if (!validated.ok) {
      return { ok: false, errorToast: resolveNtfyInvalidUrlToast(isEn) };
    }
    return {
      ok: true,
      nextNotif: {
        ...savedNotif,
        ntfyServer: validated.normalizedUrl,
        ntfyTopic: cleanTopic,
        ntfyToken: (drafts?.ntfyToken ?? '').trim(),
        ntfyEnabled: true,
        fcmEnabled: false,
        soundEnabled: false,
      },
    };
  }

  const cleanTopic = savedNotif.ntfyTopic.trim();
  const shouldTestNtfy = Boolean(savedNotif.ntfyEnabled && cleanTopic);
  if (!shouldTestNtfy) {
    return {
      ok: true,
      nextNotif: {
        ...savedNotif,
        ntfyTopic: cleanTopic,
        ntfyToken: savedNotif.ntfyToken.trim(),
        ntfyEnabled: false,
      },
    };
  }
  const validated = validateNtfyServerUrl(savedNotif.ntfyServer);
  if (!validated.ok) {
    return { ok: false, errorToast: resolveNtfyInvalidUrlToast(isEn) };
  }
  return {
    ok: true,
    nextNotif: {
      ...savedNotif,
      ntfyServer: validated.normalizedUrl,
      ntfyTopic: cleanTopic,
      ntfyToken: savedNotif.ntfyToken.trim(),
      ntfyEnabled: true,
    },
  };
}

export function resolveTestPushToast(opts: {
  mode: TestPushMode;
  res: { localShown: boolean; ntfySent: boolean; ntfyError?: string };
  inTauriDesktop: boolean;
  showMobileOnly: boolean;
  isEn: boolean;
}): string {
  const { mode, res, inTauriDesktop, showMobileOnly, isEn } = opts;
  if (mode === 'ntfy') {
    if (res.ntfySent) return isEn ? 'ntfy push delivered' : 'ntfy 远程推送已送达';
    if (res.ntfyError) return isEn ? `ntfy failed: ${res.ntfyError}` : `ntfy 推送失败：${res.ntfyError}`;
    return isEn ? 'ntfy push failed' : 'ntfy 推送失败';
  }
  if (res.ntfySent && res.localShown) {
    return isEn ? 'Local & ntfy test alerts sent' : '本机提醒与 ntfy 远程推送均已送达';
  }
  if (res.ntfySent) return isEn ? 'ntfy push delivered' : 'ntfy 远程推送已送达';
  if (res.localShown && res.ntfyError) {
    return isEn
      ? `Local shown, ntfy failed (${res.ntfyError})`
      : `本机提醒已送达，但 ntfy 失败（${res.ntfyError}）`;
  }
  if (res.localShown) return isEn ? 'Test alert delivered' : '已发送测试提醒';
  if (res.ntfyError) return isEn ? `ntfy failed: ${res.ntfyError}` : `ntfy 推送失败：${res.ntfyError}`;
  return resolveTestAlertFallbackToast({ inTauriDesktop, showMobileOnly, isEn });
}

export interface NotificationChannelStatus {
  masterEnabled: boolean;
  ntfyConfigured: boolean;
  ntfyActive: boolean;
  fcmConfigured: boolean;
  fcmActive: boolean;
}

export function resolveNotificationChannelStatus(
  notif: {
    enabled?: boolean;
    ntfyEnabled: boolean;
    ntfyTopic: string;
    fcmEnabled: boolean;
  },
  serverSettings?: {
    notificationsEnabled?: boolean;
    fcmEnabled?: boolean;
  },
  isServerHub = false,
): NotificationChannelStatus {
  const masterEnabled = isServerHub
    ? notif.enabled !== false && serverSettings?.notificationsEnabled !== false
    : notif.enabled !== false;
  const ntfyConfigured = Boolean(notif.ntfyEnabled && notif.ntfyTopic.trim());
  const fcmConfigured = isServerHub && typeof serverSettings?.fcmEnabled === 'boolean'
    ? serverSettings.fcmEnabled
    : notif.fcmEnabled !== false;
  return {
    masterEnabled,
    ntfyConfigured,
    ntfyActive: masterEnabled && ntfyConfigured,
    fcmConfigured,
    fcmActive: masterEnabled && fcmConfigured,
  };
}

export type NotificationEnableOutcome =
  | { action: 'enable'; toast?: string }
  | { action: 'pending' }
  | { action: 'blocked'; toast: string };

export function resolveNotificationEnableOutcome(opts: {
  res: 'granted' | 'pending' | 'blocked' | 'unsupported';
  fresh: 'granted' | 'prompt' | 'blocked' | 'unsupported';
  showMobileOnly: boolean;
  isAndroidBridge: boolean;
  isEn: boolean;
  kind: 'master' | 'sub';
}): NotificationEnableOutcome {
  const { res, fresh, showMobileOnly, isAndroidBridge, isEn, kind } = opts;
  if (res === 'granted' || fresh === 'granted') {
    return {
      action: 'enable',
      ...(kind === 'master' ? { toast: isEn ? 'Notifications enabled' : '已开启通知' } : {}),
    };
  }
  if (res === 'pending') {
    return { action: 'pending' };
  }
  if (isAndroidBridge) {
    return {
      action: 'blocked',
      toast: showMobileOnly
        ? (isEn ? 'Notifications are blocked — allow Osmat in system settings' : '系统通知权限已关闭，请前往手机应用设置开启')
        : (isEn ? 'Allow system notification permission first' : '开启提醒前需要先授予系统通知权限'),
    };
  }
  if (res === 'blocked') {
    return {
      action: 'enable',
      toast: isEn
        ? 'Browser notifications are blocked; in-app banners and remote push are active'
        : '浏览器站点通知已禁用，应用内横幅与远程推送已开启',
    };
  }
  return {
    action: 'enable',
    toast: isEn
      ? 'Browser notifications are unavailable here; in-app banners and remote push are active'
      : '当前环境不支持浏览器弹窗，应用内横幅与远程推送已开启',
  };
}

export function resolveMasterNotificationChecked(opts: {
  masterEnabled: boolean;
  inTauriDesktop: boolean;
  effectivePermState: 'granted' | 'prompt' | 'blocked' | 'unsupported';
  isAndroidBridge: boolean;
}): boolean {
  if (!opts.masterEnabled) return false;
  if (opts.inTauriDesktop || opts.effectivePermState === 'granted') return true;
  return !opts.isAndroidBridge && (opts.effectivePermState === 'unsupported' || opts.effectivePermState === 'blocked');
}

export function resolveMasterNotificationDetail(opts: {
  inTauriDesktop: boolean;
  showMobileOnly: boolean;
  effectivePermState: 'granted' | 'prompt' | 'blocked' | 'unsupported';
  masterNotifChecked: boolean;
  isEn: boolean;
}): string {
  const { inTauriDesktop, showMobileOnly, effectivePermState, masterNotifChecked, isEn } = opts;
  if (inTauriDesktop) {
    return masterNotifChecked
      ? (isEn
          ? 'Desktop alerts are active for approvals and background task completions.'
          : '桌面提醒已开启，等待确认或后台任务完成时自动提示。')
      : (isEn
          ? 'Desktop alerts are paused. Turn on to resume reminders.'
          : '桌面提醒已暂停，打开后恢复等待审批与任务完成提醒。');
  }
  if (showMobileOnly) {
    if (effectivePermState === 'granted') {
      return masterNotifChecked
        ? (isEn
            ? 'Notification permission granted — transient heads-up alerts will appear on replies & approvals.'
            : '已获得系统通知权限，收到回复或审批时将像微信一样弹出提醒（不常驻通知栏）。')
        : (isEn
            ? 'System notifications are paused. Turn on to resume heads-up alerts.'
            : '系统通知已暂停，打开开关后立即恢复弹窗提醒。');
    }
    if (effectivePermState === 'prompt') {
      return isEn
        ? 'Enabling notifications requires system permission — toggling on will request it immediately.'
        : '开启通知需要先授予系统通知权限，打开开关将立即弹出系统授权。';
    }
    if (effectivePermState === 'blocked') {
      return isEn
        ? 'System notification permission is disabled. Open system settings to re-enable it.'
        : '系统通知权限当前已关闭，请前往系统通知设置允许后即可开启。';
    }
    return isEn
      ? 'This environment does not expose system notifications; use Firebase or ntfy remote push below.'
      : '当前环境不支持系统通知接口，可使用下方 Firebase 或 ntfy 远程推送。';
  }
  if (effectivePermState === 'granted') {
    return masterNotifChecked
      ? (isEn ? 'Browser notifications are active when this tab is in the background.' : '浏览器通知已允许，标签页切至后台时自动提醒。')
      : (isEn ? 'Browser notifications are paused.' : '浏览器通知已暂停，打开后恢复后台提醒。');
  }
  if (effectivePermState === 'blocked') {
    return isEn
      ? 'Browser notifications are blocked for this site. Allow them in your browser address bar, or rely on the in-app banner below.'
      : '浏览器站点通知当前已禁用，请在浏览器地址栏站点权限中允许通知；应用内横幅与远程推送仍可正常工作。';
  }
  return isEn
    ? 'Enable browser notifications for background tabs, or rely on the in-app banner below.'
    : '网页版开启后台弹窗需浏览器站点授权；即使未开启，下方应用内横幅仍可正常工作。';
}
