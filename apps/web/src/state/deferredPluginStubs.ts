/**
 * Lightweight dormant stubs for optional Dovet & Magpie plugins (`deferredPluginStubs.ts`).
 * Keeps `useDovetPluginStore`, `useMagpiePluginStore`, and their API clients out of the
 * initial entry bundle when plugins are disabled or inactive on first paint.
 * Author: Tanner
 */
import type { PublicDovetPluginConfig, PublicMagpiePluginConfig } from '@osmat/protocol';
import type { DovetPluginStore } from './useDovetPluginStore';
import type { MagpiePluginStore } from './useMagpiePluginStore';

const DORMANT_DOVET_CONFIG: PublicDovetPluginConfig = {
  enabled: false,
  serverUrl: '',
  effectiveServerUrl: '',
  hasAuthCode: false,
  authCodePreview: '',
  defaultRoom: 'osmat',
  senderId: 'osmat',
  senderName: 'Osma',
  autoDiscoverLocalConfig: true,
  enableAgentTools: true,
  configSource: 'default',
};

const DORMANT_MAGPIE_CONFIG: PublicMagpiePluginConfig = {
  enabled: false,
  reusePrimaryEndpoint: true,
  baseUrl: '',
  effectiveBaseUrl: '',
  hasApiKey: false,
  apiKeyMasked: '',
  cfClientId: '',
  hasCfSecret: false,
  pinnedAccount: '',
  enabledMcpServers: [],
};

const EMPTY_MAP = new Map<string, never>();
const EMPTY_SET = new Set<string>();
const NOOP = () => {};
const NOOP_ASYNC = async () => {};
const FALSE_ASYNC = async () => false;

const BLOCKED_MODE_ERROR = 'Plugin unavailable in current connection mode';
const LOADING_RUNTIME_ERROR = 'Plugin runtime loading';

function isBlockedPluginMode(connectionMode: string): boolean {
  return connectionMode === 'platform-gateway' || connectionMode === 'browser-local';
}

export function createDormantDovetPluginStore(
  connectionMode: string,
  onActivateRuntime: () => void,
): DovetPluginStore {
  const blocked = isBlockedPluginMode(connectionMode);
  const unavailableError = blocked ? BLOCKED_MODE_ERROR : LOADING_RUNTIME_ERROR;
  return {
    config: DORMANT_DOVET_CONFIG,
    configLoaded: connectionMode === 'platform-gateway',
    channels: [],
    activeRoom: 'osmat',
    serviceRevision: 0,
    roomScopeKey: '',
    roomPages: EMPTY_MAP,
    roomErrors: EMPTY_MAP,
    unreadByRoom: EMPTY_MAP,
    totalUnread: 0,
    osmatUnread: 0,
    streamState: 'idle',
    streamNonce: 0,
    loadingRoom: false,
    loadingOlderRooms: EMPTY_SET,
    sending: false,
    sendingText: false,
    uploadingFiles: false,
    savingConfig: false,
    selectRoom: NOOP,
    reloadConfig: async () => {
      if (!blocked) onActivateRuntime();
    },
    saveConfig: async () => {
      if (!blocked) onActivateRuntime();
      return false;
    },
    probeConnection: async () => ({
      ok: false,
      status: 503,
      latencyMs: 0,
      serverUrl: '',
      rooms: [],
      error: unavailableError,
    }),
    refreshRoom: NOOP_ASYNC,
    refreshChannels: NOOP_ASYNC,
    reconnectStream: NOOP,
    loadOlderMessages: NOOP_ASYNC,
    sendText: FALSE_ASYNC,
    deliverFile: FALSE_ASYNC,
    uploadFiles: async (files) => ({
      ok: false,
      deliveredCount: 0,
      failedCount: files.length,
      totalCount: files.length,
      succeeded: [],
      failed: [],
    }),
    pullMessageToWorkspace: async () => null,
    createChannel: FALSE_ASYNC,
    deleteChannel: FALSE_ASYNC,
    revokeMessage: FALSE_ASYNC,
    markRoomRead: NOOP,
  };
}

export function createDormantMagpiePluginStore(
  connectionMode: string,
  onActivateRuntime: () => void,
): MagpiePluginStore {
  const blocked = isBlockedPluginMode(connectionMode);
  const unavailableError = blocked ? BLOCKED_MODE_ERROR : LOADING_RUNTIME_ERROR;
  const unavailableLifecycleOutcome = {
    ok: false,
    lifecycle: null,
    config: null,
    error: unavailableError,
    message: unavailableError,
  };
  return {
    config: DORMANT_MAGPIE_CONFIG,
    configLoaded: connectionMode === 'platform-gateway',
    lifecycle: null,
    lifecycleBusy: false,
    statusline: null,
    dashboard: null,
    statuslineError: null,
    dashboardError: null,
    telemetryVersion: 0,
    window: '24h',
    setWindow: NOOP,
    sheetOpen: false,
    setSheetOpen: NOOP,
    loadingDashboard: false,
    refreshingQuotas: false,
    savingConfig: false,
    reloadConfig: async () => {
      if (!blocked) onActivateRuntime();
    },
    reloadLifecycle: async () => {
      if (!blocked) onActivateRuntime();
      return null;
    },
    installPlugin: async () => {
      if (!blocked) onActivateRuntime();
      return unavailableLifecycleOutcome;
    },
    migrateLegacyPlugin: async () => {
      if (!blocked) onActivateRuntime();
      return unavailableLifecycleOutcome;
    },
    uninstallPlugin: async () => {
      if (!blocked) onActivateRuntime();
      return unavailableLifecycleOutcome;
    },
    saveConfig: async () => {
      if (!blocked) onActivateRuntime();
      return false;
    },
    probeConnection: async () => ({
      ok: false,
      status: 503,
      latencyMs: 0,
      error: unavailableError,
    }),
    refreshDashboard: NOOP_ASYNC,
    refreshQuotas: NOOP_ASYNC,
    toggleMcpServer: NOOP_ASYNC,
    listMcpTools: async (server) => ({ ok: false, server, tools: [] }),
    invokeMcpTool: async (server, tool) => ({
      ok: false,
      server,
      tool,
      contentText: '',
      error: unavailableError,
    }),
    fetchSessionRoute: async () => null,
  };
}
