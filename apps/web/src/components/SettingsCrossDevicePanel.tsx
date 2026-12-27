/**
 * Osmat v2.6.4 — Cross-Device Control Tools & Remote Control Settings (`SettingsCrossDevicePanel.tsx`).
 * - Mobile Osmat: toggle native tools that operate same-account online PCs running Osmat.
 * - Desktop Osmat: toggle native tools that operate same-account online Android phones running Osmat.
 * - Remote Control reuses `osmat-runner` & `AgentHub` authenticated channel (zero third-party names).
 * Author: Tanner
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../i18n/messages';
import { buildDeviceDisplayLabelMap, buildRunnerDeviceLabelMap } from '../lib/agenthubRunnerLabels';
import { fetchProductJson, jsonPost, resolveHubApiUrl } from '../state/productApiClient';
import { DEFAULT_UI_PREFS, type OsmatCrossDevicePrefs, type OsmatUiPreferences } from '../state/uiPreferences';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { OsmatProductStore } from '../types/product';
import { isMobilePlatformContext } from '../utils/tauriHostBridge';
import { IconArrowLeft, IconMonitor, IconPhone, IconShieldKey } from './Icons';
import { InlineErrorBanner, SettingsDivider, SettingsInfoRow, SettingsSection, SettingsSwitchRow } from './Primitives';

type LoadStatus = 'loading' | 'ready' | 'error';

function mergeCrossDeviceConfig(
  base: OsmatCrossDevicePrefs,
  raw: Partial<Record<keyof OsmatCrossDevicePrefs, unknown>>,
): OsmatCrossDevicePrefs {
  return {
    ...base,
    ...(typeof raw.enablePcControlTools === 'boolean' ? { enablePcControlTools: raw.enablePcControlTools } : {}),
    ...(typeof raw.enablePhoneControlTools === 'boolean' ? { enablePhoneControlTools: raw.enablePhoneControlTools } : {}),
    ...(typeof raw.allowRemoteDeviceControl === 'boolean' ? { allowRemoteDeviceControl: raw.allowRemoteDeviceControl } : {}),
    ...(typeof raw.reuseRunnerForRemoteControl === 'boolean' ? { reuseRunnerForRemoteControl: raw.reuseRunnerForRemoteControl } : {}),
  };
}

export interface SettingsCrossDevicePanelProps {
  store: OsmatProductStore;
  agentHub?: AgentHubGlobalStore;
  prefs: OsmatUiPreferences;
  updateUiPrefs: (fn: (prev: OsmatUiPreferences) => OsmatUiPreferences) => void;
  isMobile?: boolean;
  onBack: () => void;
}

export function SettingsCrossDevicePanel({
  store,
  agentHub,
  prefs,
  updateUiPrefs,
  isMobile = false,
  onBack,
}: SettingsCrossDevicePanelProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const isMobileHost = isMobilePlatformContext(store.hostCapabilities.platform, store.connectionMode, isMobile);
  const cross: OsmatCrossDevicePrefs = {
    ...DEFAULT_UI_PREFS.crossDevice!,
    ...(prefs.crossDevice ?? {}),
  };

  const [configStatus, setConfigStatus] = useState<LoadStatus>('loading');
  const [retryingConfig, setRetryingConfig] = useState(false);
  const [peersStatus, setPeersStatus] = useState<LoadStatus>('loading');
  const [retryingPeers, setRetryingPeers] = useState(false);
  const [saving, setSaving] = useState(false);
  const [onlinePhones, setOnlinePhones] = useState<Array<{ id: string; name: string; online: boolean }>>([]);

  const mountedRef = useRef(true);
  const configReqSeqRef = useRef(0);
  const peersReqSeqRef = useRef(0);
  const configAbortRef = useRef<AbortController | null>(null);
  const peersAbortRef = useRef<AbortController | null>(null);
  const patchSeqRef = useRef(0);
  const savingRef = useRef(false);
  const confirmedCrossRef = useRef<OsmatCrossDevicePrefs>(cross);

  const loadConfig = useCallback(async () => {
    configAbortRef.current?.abort();
    const ctrl = new AbortController();
    configAbortRef.current = ctrl;
    const seq = ++configReqSeqRef.current;
    const patchSeqAtStart = patchSeqRef.current;
    const res = await fetchProductJson(resolveHubApiUrl('/v1/cross-device/config'), { signal: ctrl.signal });
    if (!mountedRef.current || ctrl.signal.aborted || seq !== configReqSeqRef.current || patchSeqRef.current !== patchSeqAtStart) {
      return;
    }
    const rawCfg = res.data?.config;
    if (!res.ok || !rawCfg || typeof rawCfg !== 'object') {
      setConfigStatus('error');
      return;
    }
    const hydrated = mergeCrossDeviceConfig(
      confirmedCrossRef.current,
      rawCfg as Partial<Record<keyof OsmatCrossDevicePrefs, unknown>>,
    );
    confirmedCrossRef.current = hydrated;
    updateUiPrefs((prev) => ({ ...prev, crossDevice: hydrated }));
    setConfigStatus('ready');
  }, [updateUiPrefs]);

  const loadPeers = useCallback(async () => {
    peersAbortRef.current?.abort();
    const ctrl = new AbortController();
    peersAbortRef.current = ctrl;
    const seq = ++peersReqSeqRef.current;
    const res = await fetchProductJson(resolveHubApiUrl('/v1/cross-device/peers'), { signal: ctrl.signal });
    if (!mountedRef.current || ctrl.signal.aborted || seq !== peersReqSeqRef.current) return;
    if (!res.ok || !Array.isArray(res.data?.phones)) {
      setPeersStatus('error');
      return;
    }
    setOnlinePhones((res.data.phones as Array<{ id: string; name: string; online: boolean }>).filter((p) => p.online));
    setPeersStatus('ready');
  }, []);

  const retryConfig = async () => {
    if (retryingConfig) return;
    setRetryingConfig(true);
    try {
      await loadConfig();
    } finally {
      if (mountedRef.current) setRetryingConfig(false);
    }
  };

  const retryPeers = async () => {
    if (retryingPeers) return;
    setRetryingPeers(true);
    try {
      await loadPeers();
    } finally {
      if (mountedRef.current) setRetryingPeers(false);
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    void loadConfig();
    void loadPeers();
    return () => {
      mountedRef.current = false;
      configAbortRef.current?.abort();
      peersAbortRef.current?.abort();
    };
  }, [loadConfig, loadPeers]);

  const patchCross = async (patch: Partial<OsmatCrossDevicePrefs>, toastText: string) => {
    if (savingRef.current || configStatus !== 'ready') return;
    savingRef.current = true;
    setSaving(true);
    configAbortRef.current?.abort();
    const seq = ++patchSeqRef.current;
    const nextMerged = { ...confirmedCrossRef.current, ...patch };
    updateUiPrefs((prev) => ({ ...prev, crossDevice: nextMerged }));
    try {
      const res = await fetchProductJson(
        resolveHubApiUrl('/v1/cross-device/config'),
        jsonPost('PUT', nextMerged),
        10_000,
      );
      if (!res.ok) {
        updateUiPrefs((prev) => ({ ...prev, crossDevice: confirmedCrossRef.current }));
        const errMsg =
          (typeof res.data?.message === 'string' && res.data.message) ||
          (typeof res.data?.error === 'string' && res.data.error) ||
          (res.status > 0
            ? (isEn ? `Failed to save cross-device setting (HTTP ${res.status})` : `保存跨端配置失败 (HTTP ${res.status})`)
            : (isEn ? 'Failed to save cross-device setting. Check the connection to the local service.' : '保存跨端配置失败，请检查本机服务连接'));
        store.pushToast(errMsg);
        return;
      }
      const rawCfg = res.data?.config;
      const confirmed =
        rawCfg && typeof rawCfg === 'object'
          ? mergeCrossDeviceConfig(nextMerged, rawCfg as Partial<Record<keyof OsmatCrossDevicePrefs, unknown>>)
          : nextMerged;
      confirmedCrossRef.current = confirmed;
      if (patchSeqRef.current === seq) {
        updateUiPrefs((prev) => ({ ...prev, crossDevice: confirmed }));
      }
      store.pushToast(toastText);
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  };

  const onlineRunners = useMemo(
    () => (agentHub?.runners ?? []).filter((r) => r.online),
    [agentHub?.runners],
  );
  const onlineRunnerLabels = useMemo(
    () => buildRunnerDeviceLabelMap(onlineRunners, isEn, agentHub?.verifiedLocalRunnerId),
    [onlineRunners, agentHub?.verifiedLocalRunnerId, isEn],
  );
  const onlinePhoneLabels = useMemo(
    () => buildDeviceDisplayLabelMap(onlinePhones.map((p) => ({ id: p.id, name: p.name }))),
    [onlinePhones],
  );

  const switchesDisabled = saving || configStatus !== 'ready';
  const configLoadFailed = isEn
    ? 'Could not load cross-device settings. Check the connection to the local service.'
    : '无法读取跨端互控配置，请检查与本机服务的连接。';
  const peersLoadFailed = isEn
    ? 'Could not load online phone status. Check the connection to the local service.'
    : '无法读取在线手机状态，请检查与本机服务的连接。';
  const phonesRowValue =
    peersStatus === 'loading'
      ? (isEn ? 'Loading…' : '加载中…')
      : peersStatus === 'error'
        ? (isEn ? 'Failed to load' : '读取失败')
        : onlinePhones.length > 0
          ? onlinePhones.map((p) => onlinePhoneLabels.get(p.id) ?? (p.name || p.id)).join(' · ')
          : (isEn ? 'None online yet' : '暂无在线手机节点');

  return (
    <div className="settings-pane-stack">
      <div className="settings-sub-back-bar">
        <button type="button" className="btn btn-compact btn-subtle" onClick={onBack}>
          <IconArrowLeft size={14} />
          <span>{isEn ? 'Back to Plugins & Devices' : '返回执行器与插件'}</span>
        </button>
        <strong>{isEn ? 'Cross-Device & Remote Control' : '跨端互控与远程操控'}</strong>
      </div>

      {configStatus === 'error' ? (
        <InlineErrorBanner
          message={configLoadFailed}
          isEn={isEn}
          retrying={retryingConfig}
          onRetry={() => { void retryConfig(); }}
        />
      ) : null}

      {configStatus === 'loading' ? (
        <div
          className="settings-pane-stack"
          role="status"
          aria-busy="true"
          aria-label={isEn ? 'Loading cross-device settings' : '正在加载跨端互控配置'}
        >
          <div className="osmat-skeleton-card" style={{ height: 156 }} />
          <div className="osmat-skeleton-card" style={{ height: 196 }} />
        </div>
      ) : (
        <>
          <SettingsSection title={isMobileHost ? (isEn ? 'Phone -> PC Native Tools' : '手机操控同账号电脑（内置工具）') : (isEn ? 'PC -> Phone Native Tools' : '电脑操控同账号手机（内置工具）')}>
            {isMobileHost ? (
              <>
                <SettingsSwitchRow
                  icon={<IconMonitor size={15} />}
                  title={isEn ? 'Enable Same-Account PC Control Tools' : '启用操控同账号电脑工具'}
                  detail={
                    isEn
                      ? 'Let mobile Osmat inspect hardware, dispatch commands, and interact with your online PCs running Osmat under the same AgentHub account.'
                      : '开启后，手机端 Osmat 对话可直接调用内置工具查看同账号在线电脑状态、执行工作站命令或发起交互操作（受安全门禁保护）。'
                  }
                  checked={cross.enablePcControlTools}
                  disabled={switchesDisabled}
                  onChange={(on) =>
                    void patchCross(
                      { enablePcControlTools: on },
                      on ? (isEn ? 'PC control tools enabled' : '已开启操控同账号电脑工具') : (isEn ? 'PC control tools disabled' : '已关闭操控同账号电脑工具'),
                    )
                  }
                />
                <SettingsDivider />
                <SettingsSwitchRow
                  icon={<IconShieldKey size={15} />}
                  title={isEn ? 'Allow Same-Account PCs to Control This Phone' : '允许同账号电脑操控本机手机'}
                  detail={
                    isEn
                      ? 'Register this phone as a guarded mobile node so desktop Osmat can observe UI, launch apps, or run Termux tasks (payment/PIN screens remain hard-blocked).'
                      : '开启后，同账号电脑端 Osmat 可受控调用本机屏幕观察、应用拉起与内置 Termux 工具（支付与密码界面始终硬件熔断拦截）。'
                  }
                  checked={cross.allowRemoteDeviceControl}
                  disabled={switchesDisabled}
                  onChange={(on) =>
                    void patchCross(
                      { allowRemoteDeviceControl: on },
                      on ? (isEn ? 'Desktop control of this phone enabled' : '已允许同账号电脑受控操作本机') : (isEn ? 'Desktop control of this phone paused' : '已暂停同账号电脑操作本机'),
                    )
                  }
                />
              </>
            ) : (
              <>
                <SettingsSwitchRow
                  icon={<IconPhone size={15} />}
                  title={isEn ? 'Enable Same-Account Phone Control Tools' : '启用操控同账号手机工具'}
                  detail={
                    isEn
                      ? 'Let desktop Osmat observe screens, tap/type via guarded UI actions, launch apps, and run Termux tools on your online Android phones running Osmat.'
                      : '开启后，电脑端 Osmat 对话可直接调用内置工具操控登录同一账号的在线手机（屏幕观察、安全点击、拉起应用与内置终端）。'
                  }
                  checked={cross.enablePhoneControlTools}
                  disabled={switchesDisabled}
                  onChange={(on) =>
                    void patchCross(
                      { enablePhoneControlTools: on },
                      on ? (isEn ? 'Phone control tools enabled' : '已开启操控同账号手机工具') : (isEn ? 'Phone control tools disabled' : '已关闭操控同账号手机工具'),
                    )
                  }
                />
                <SettingsDivider />
                <SettingsSwitchRow
                  icon={<IconShieldKey size={15} />}
                  title={isEn ? 'Allow Same-Account Phones to Control This PC' : '允许同账号手机操控本机电脑'}
                  detail={
                    isEn
                      ? 'Expose guarded PC status, command execution, and desktop interaction via local osmat-runner (password vaults & UAC prompts remain hard-blocked).'
                      : '通过本机 osmat-runner 向同账号手机开放受控系统状态、命令与桌面交互工具（密码库与系统提权窗口始终拦截）。'
                  }
                  checked={cross.allowRemoteDeviceControl}
                  disabled={switchesDisabled}
                  onChange={(on) =>
                    void patchCross(
                      { allowRemoteDeviceControl: on },
                      on ? (isEn ? 'Mobile control of this PC enabled' : '已允许同账号手机受控操作本机电脑') : (isEn ? 'Mobile control of this PC paused' : '已暂停同账号手机操作本机电脑'),
                    )
                  }
                />
              </>
            )}
          </SettingsSection>

          <SettingsSection title={isEn ? 'Remote Control Channel' : '远程操控通道'}>
            <SettingsSwitchRow
              icon={<IconMonitor size={15} />}
              title={isEn ? 'Reuse osmat-runner Channel for Remote Control' : '远程操控默认复用 osmat-runner 通道'}
              detail={
                isEn
                  ? 'Reuse the same AgentHub account and osmat-runner public tunnel directly without extra pairing or PINs.'
                  : '直接复用 AgentHub 同一账号与本机 osmat-runner 公网通道建立远程操控，无需单独配置地址、设备码或密码。'
              }
              checked={cross.reuseRunnerForRemoteControl}
              disabled={switchesDisabled}
              onChange={(on) =>
                void patchCross(
                  { reuseRunnerForRemoteControl: on },
                  on ? (isEn ? 'Remote Control linked to osmat-runner' : '远程操控已设为优先复用 osmat-runner 通道') : (isEn ? 'Manual route fallback active' : '已切回手动自定义远控路由'),
                )
              }
            />
            <SettingsDivider />
            <SettingsInfoRow
              title={isEn ? 'Online Same-Account PCs' : '当前同账号在线电脑'}
              value={
                onlineRunners.length > 0
                  ? onlineRunners.map((r) => onlineRunnerLabels.get(r.id) ?? (r.deviceName || r.id)).join(' · ')
                  : (isEn ? 'None online yet' : '暂无在线工作站')
              }
            />
            <SettingsDivider />
            <SettingsInfoRow
              title={isEn ? 'Online Same-Account Phones' : '当前同账号在线手机'}
              value={phonesRowValue}
            />
          </SettingsSection>
        </>
      )}

      {peersStatus === 'error' ? (
        <InlineErrorBanner
          message={peersLoadFailed}
          isEn={isEn}
          retrying={retryingPeers}
          onRetry={() => { void retryPeers(); }}
        />
      ) : null}
    </div>
  );
}
