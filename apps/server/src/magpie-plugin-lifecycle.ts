/**
 * Osmat Server Optional Magpie Plugin Lifecycle Host (`magpie-plugin-lifecycle.ts`).
 * - Owns the explicit lifecycle state machine: `not_installed` | `installed_disabled` | `installed_enabled`.
 * - Persists install state in `<dataDir>/magpie-plugin-lifecycle.json` without eagerly reading
 *   `<dataDir>/magpie-plugin.json` while `not_installed`.
 * - Lazily constructs `MagpiePluginStore` only when Magpie enters `installed_disabled` or `installed_enabled`.
 * - Exposes explicit lifecycle HTTP endpoints (`/v1/plugins/magpie/lifecycle{,/install,/migrate,/disable,/uninstall}`)
 *   and conditionally mounts `handleMagpiePluginRoute` only when installed (HTTP 404 `MAGPIE_PLUGIN_NOT_INSTALLED`
 *   otherwise).
 * - Clears dashboard, discovery, and prompt caches on every disable or uninstall transition.
 * Author: Tanner
 */
import { existsSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import type { MagpiePluginConfigPatch, PublicMagpiePluginConfig } from '@osmat/protocol';
import { MagpieCloudError } from '@osmat/plugins';
import type { ExtraToolRuntime } from './dovet-agent-tools.js';
import type {
  MagpieEffectiveConnection,
  MagpiePluginAdapter,
  MagpiePluginRouteOptions,
} from './magpie-plugin-adapter.js';
import { MagpiePluginStore } from './magpie-plugin-store.js';
import { createMagpieMcpToolRuntime } from './magpie-runtime-tools.js';
import type { ProductStore } from './product-store.js';
import { readJsonFileSafe, writeAtomicUtf8Sync } from './product-store-io.js';
import { handleMagpiePluginRoute, invalidateMagpieDashboardCache } from './routes-magpie-plugin.js';
import { HttpPayloadError, readJsonBody, sendJson } from './routes-v2.js';

export type MagpiePluginLifecycleState = 'not_installed' | 'installed_disabled' | 'installed_enabled';

export interface MagpiePluginLifecycleManifest {
  version: 1;
  pluginId: 'magpie';
  state: MagpiePluginLifecycleState;
  installedAt?: string;
  updatedAt: string;
  migratedFromLegacy?: boolean;
}

export interface MagpiePluginLifecycleStatus {
  pluginId: 'magpie';
  state: MagpiePluginLifecycleState;
  installed: boolean;
  enabled: boolean;
  storeInitialized: boolean;
  legacyConfigDetected: boolean;
  installedAt: string | null;
  updatedAt: string | null;
  migratedFromLegacy: boolean;
}

export interface MagpiePluginLifecycleHostOptions {
  dataDir?: string;
  productStore: ProductStore;
  fallbackMagpieUrl?: string;
  onCacheInvalidate?: () => void;
  createStore?: () => MagpiePluginStore;
}

const LIFECYCLE_MANIFEST_FILENAME = 'magpie-plugin-lifecycle.json';
const LEGACY_CONFIG_FILENAME = 'magpie-plugin.json';

const VALID_STATES = new Set<MagpiePluginLifecycleState>([
  'not_installed',
  'installed_disabled',
  'installed_enabled',
]);

const EMPTY_PUBLIC_CONFIG: PublicMagpiePluginConfig = {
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

const EMPTY_CONNECTION: MagpieEffectiveConnection = {
  baseUrl: '',
  apiKey: '',
  cfClientId: '',
  cfClientSecret: '',
  pinnedAccount: '',
};

export function readPersistedMagpieLifecycleState(dataDir?: string): MagpiePluginLifecycleState {
  const trimmed = dataDir?.trim();
  if (!trimmed) return 'not_installed';
  const manifestPath = join(resolve(trimmed), LIFECYCLE_MANIFEST_FILENAME);
  const raw = readJsonFileSafe<Partial<MagpiePluginLifecycleManifest>>(manifestPath);
  if (raw && typeof raw === 'object' && VALID_STATES.has(raw.state as MagpiePluginLifecycleState)) {
    return raw.state as MagpiePluginLifecycleState;
  }
  return 'not_installed';
}

function sendNotInstalled(res: ServerResponse): void {
  sendJson(res, 404, {
    ok: false,
    code: 'MAGPIE_PLUGIN_NOT_INSTALLED',
    error: 'MAGPIE_PLUGIN_NOT_INSTALLED',
    installed: false,
    state: 'not_installed',
    message: 'Magpie plugin is not installed.',
  });
}

async function readOptionalJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (req.headers['content-length'] === '0') return {};
  return readJsonBody(req);
}

function sendLifecycleError(res: ServerResponse, err: unknown): void {
  if (err instanceof HttpPayloadError) {
    sendJson(res, err.statusCode, { ok: false, error: err.errorCode, code: err.errorCode, message: err.message });
  } else if (err instanceof MagpieCloudError) {
    sendJson(res, err.status, { ok: false, error: err.errorCode, code: err.errorCode, message: err.message });
  } else {
    sendJson(res, 500, { ok: false, error: 'internal_error', message: err instanceof Error ? err.message : String(err) });
  }
}

export class MagpiePluginLifecycleHost implements MagpiePluginAdapter {
  public readonly adapterId = 'builtin-magpie-lifecycle';

  private readonly dataDir: string | null;
  private readonly manifestFile: string | null;
  private readonly legacyConfigFile: string | null;
  private readonly productStore: ProductStore;
  private readonly fallbackMagpieUrl?: string;
  private readonly onCacheInvalidate?: () => void;
  private readonly storeFactory: () => MagpiePluginStore;

  private state: MagpiePluginLifecycleState;
  private installedAt: string | null = null;
  private updatedAt: string | null = null;
  private migratedFromLegacy = false;
  private store: MagpiePluginStore | null = null;

  constructor(options: MagpiePluginLifecycleHostOptions) {
    const trimmedDir = options.dataDir?.trim() || '';
    this.dataDir = trimmedDir ? resolve(trimmedDir) : null;
    this.manifestFile = this.dataDir ? join(this.dataDir, LIFECYCLE_MANIFEST_FILENAME) : null;
    this.legacyConfigFile = this.dataDir ? join(this.dataDir, LEGACY_CONFIG_FILENAME) : null;
    this.productStore = options.productStore;
    this.fallbackMagpieUrl = options.fallbackMagpieUrl?.trim() || undefined;
    this.onCacheInvalidate = options.onCacheInvalidate;
    this.storeFactory =
      options.createStore ??
      (() =>
        new MagpiePluginStore({
          dataDir: this.dataDir ?? undefined,
          productStore: this.productStore,
          fallbackMagpieUrl: this.fallbackMagpieUrl,
        }));

    this.state = 'not_installed';
    this.loadManifestOnly();
  }

  private loadManifestOnly(): void {
    if (!this.manifestFile) return;
    const raw = readJsonFileSafe<Partial<MagpiePluginLifecycleManifest>>(this.manifestFile);
    if (!raw || typeof raw !== 'object') return;
    if (VALID_STATES.has(raw.state as MagpiePluginLifecycleState)) {
      this.state = raw.state as MagpiePluginLifecycleState;
    }
    if (typeof raw.installedAt === 'string' && raw.installedAt.trim()) {
      this.installedAt = raw.installedAt;
    }
    if (typeof raw.updatedAt === 'string' && raw.updatedAt.trim()) {
      this.updatedAt = raw.updatedAt;
    }
    if (typeof raw.migratedFromLegacy === 'boolean') {
      this.migratedFromLegacy = raw.migratedFromLegacy;
    }
  }

  private persistManifest(): void {
    const now = new Date().toISOString();
    this.updatedAt = now;
    if (!this.manifestFile) return;
    const manifest: MagpiePluginLifecycleManifest = {
      version: 1,
      pluginId: 'magpie',
      state: this.state,
      ...(this.installedAt ? { installedAt: this.installedAt } : {}),
      updatedAt: now,
      ...(this.migratedFromLegacy ? { migratedFromLegacy: true } : {}),
    };
    writeAtomicUtf8Sync(this.manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
  }

  private ensureStore(): MagpiePluginStore {
    if (this.state === 'not_installed') {
      throw new MagpieCloudError(404, 'MAGPIE_PLUGIN_NOT_INSTALLED', 'Magpie plugin is not installed.');
    }
    if (!this.store) {
      this.store = this.storeFactory();
    }
    return this.store;
  }

  private clearAllCaches(): void {
    if (this.store) {
      invalidateMagpieDashboardCache(this.store);
    }
    this.onCacheInvalidate?.();
  }

  private syncStateFromStore(): void {
    if (this.state === 'not_installed' || !this.store) return;
    const enabled = this.store.getRawConfig().enabled;
    const nextState: MagpiePluginLifecycleState = enabled ? 'installed_enabled' : 'installed_disabled';
    if (nextState !== this.state) {
      this.state = nextState;
      this.persistManifest();
    }
    if (nextState === 'installed_disabled') {
      this.clearAllCaches();
    }
  }

  public getState(): MagpiePluginLifecycleState {
    return this.state;
  }

  public isInstalled(): boolean {
    return this.state !== 'not_installed';
  }

  public isEnabled(): boolean {
    return this.state === 'installed_enabled';
  }

  public isStoreInitialized(): boolean {
    return this.store !== null;
  }

  public hasLegacyConfig(): boolean {
    return Boolean(this.legacyConfigFile && existsSync(this.legacyConfigFile));
  }

  public getStatus(): MagpiePluginLifecycleStatus {
    return {
      pluginId: 'magpie',
      state: this.state,
      installed: this.isInstalled(),
      enabled: this.isEnabled(),
      storeInitialized: this.store !== null,
      legacyConfigDetected: this.hasLegacyConfig(),
      installedAt: this.installedAt,
      updatedAt: this.updatedAt,
      migratedFromLegacy: this.migratedFromLegacy,
    };
  }

  public install(options?: { enable?: boolean }): {
    status: MagpiePluginLifecycleStatus;
    config: PublicMagpiePluginConfig;
  } {
    const wantEnabled = Boolean(options?.enable);
    const wasInstalled = this.isInstalled();
    if (!wasInstalled) {
      this.installedAt = new Date().toISOString();
      this.state = wantEnabled ? 'installed_enabled' : 'installed_disabled';
    }
    const store = this.ensureStore();
    if (store.getRawConfig().enabled !== wantEnabled) {
      store.updateConfig({ enabled: wantEnabled });
    }
    this.state = store.getRawConfig().enabled ? 'installed_enabled' : 'installed_disabled';
    this.persistManifest();
    this.clearAllCaches();
    return {
      status: this.getStatus(),
      config: store.getPublicConfig(),
    };
  }

  public migrateLegacyConfig(options?: { enable?: boolean }): {
    ok: true;
    status: MagpiePluginLifecycleStatus;
    config: PublicMagpiePluginConfig;
  } | {
    ok: false;
    code: 'MAGPIE_LEGACY_CONFIG_NOT_FOUND';
    message: string;
  } {
    if (!this.hasLegacyConfig()) {
      return {
        ok: false,
        code: 'MAGPIE_LEGACY_CONFIG_NOT_FOUND',
        message: 'No legacy magpie-plugin.json file was found in dataDir.',
      };
    }
    if (!this.installedAt) {
      this.installedAt = new Date().toISOString();
    }
    this.migratedFromLegacy = true;
    if (this.state === 'not_installed') {
      this.state = 'installed_disabled';
    }
    const store = this.ensureStore();
    if (typeof options?.enable === 'boolean' && store.getRawConfig().enabled !== options.enable) {
      store.updateConfig({ enabled: options.enable });
    }
    this.state = store.getRawConfig().enabled ? 'installed_enabled' : 'installed_disabled';
    this.persistManifest();
    this.clearAllCaches();
    return {
      ok: true,
      status: this.getStatus(),
      config: store.getPublicConfig(),
    };
  }

  public disable(): {
    ok: true;
    status: MagpiePluginLifecycleStatus;
    config: PublicMagpiePluginConfig;
  } | {
    ok: false;
    code: 'MAGPIE_PLUGIN_NOT_INSTALLED';
    message: string;
  } {
    if (!this.isInstalled()) {
      return {
        ok: false,
        code: 'MAGPIE_PLUGIN_NOT_INSTALLED',
        message: 'Magpie plugin is not installed.',
      };
    }
    const store = this.ensureStore();
    const config = store.getRawConfig().enabled
      ? store.updateConfig({ enabled: false })
      : store.getPublicConfig();
    this.state = 'installed_disabled';
    this.persistManifest();
    this.clearAllCaches();
    return {
      ok: true,
      status: this.getStatus(),
      config,
    };
  }

  public uninstall(): { status: MagpiePluginLifecycleStatus } {
    if (this.store) {
      invalidateMagpieDashboardCache(this.store);
      this.store = null;
    }
    this.state = 'not_installed';
    this.installedAt = null;
    this.persistManifest();
    this.onCacheInvalidate?.();
    return { status: this.getStatus() };
  }

  // --- MagpiePluginAdapter implementation ---

  public getPublicConfig(): PublicMagpiePluginConfig {
    if (!this.isInstalled()) {
      return { ...EMPTY_PUBLIC_CONFIG, enabledMcpServers: [] };
    }
    return this.ensureStore().getPublicConfig();
  }

  public updateConfig(patch: MagpiePluginConfigPatch): PublicMagpiePluginConfig {
    const store = this.ensureStore();
    const updated = store.updateConfig(patch);
    this.syncStateFromStore();
    return updated;
  }

  public resolveEffectiveConnection(override?: { reusePrimaryEndpoint?: boolean }): MagpieEffectiveConnection {
    if (!this.isInstalled()) {
      return { ...EMPTY_CONNECTION };
    }
    return this.ensureStore().resolveEffectiveConnection(override);
  }

  public modelHeaders(endpointBase: string): Record<string, string> | undefined {
    if (!this.isEnabled()) return undefined;
    return this.ensureStore().modelHeaders(endpointBase);
  }

  public invalidateDashboardCache(): void {
    if (this.store) {
      invalidateMagpieDashboardCache(this.store);
    }
  }

  public createMcpToolRuntime(fetchImpl?: typeof fetch): ExtraToolRuntime | null {
    if (!this.isEnabled()) return null;
    return createMagpieMcpToolRuntime(this.ensureStore(), fetchImpl);
  }

  public async handleRoute(
    req: IncomingMessage,
    res: ServerResponse,
    reqUrl: URL,
    routeOptions?: MagpiePluginRouteOptions,
  ): Promise<boolean> {
    const { pathname } = reqUrl;
    if (!pathname.startsWith('/v1/plugins/magpie')) return false;
    const method = (req.method ?? 'GET').toUpperCase();

    // 1. Explicit lifecycle endpoints (reachable in all states)
    if (method === 'GET' && pathname === '/v1/plugins/magpie/lifecycle') {
      sendJson(res, 200, { ok: true, ...this.getStatus() });
      return true;
    }

    if (method === 'POST' && pathname === '/v1/plugins/magpie/lifecycle/install') {
      try {
        const body = await readOptionalJsonBody(req);
        const result = this.install({ enable: body.enable === true });
        routeOptions?.onConfigChanged?.();
        sendJson(res, 200, { ok: true, ...result });
      } catch (err) {
        sendLifecycleError(res, err);
      }
      return true;
    }

    if (method === 'POST' && pathname === '/v1/plugins/magpie/lifecycle/migrate') {
      try {
        const body = await readOptionalJsonBody(req);
        const enableOpt = typeof body.enable === 'boolean' ? body.enable : undefined;
        const result = this.migrateLegacyConfig({ enable: enableOpt });
        if (!result.ok) {
          sendJson(res, 404, { ok: false, code: result.code, error: result.code, message: result.message });
          return true;
        }
        routeOptions?.onConfigChanged?.();
        sendJson(res, 200, { ok: true, status: result.status, config: result.config });
      } catch (err) {
        sendLifecycleError(res, err);
      }
      return true;
    }

    if (method === 'POST' && pathname === '/v1/plugins/magpie/lifecycle/disable') {
      const result = this.disable();
      if (!result.ok) {
        sendNotInstalled(res);
        return true;
      }
      routeOptions?.onConfigChanged?.();
      sendJson(res, 200, { ok: true, status: result.status, config: result.config });
      return true;
    }

    if (method === 'POST' && pathname === '/v1/plugins/magpie/lifecycle/uninstall') {
      const result = this.uninstall();
      routeOptions?.onConfigChanged?.();
      sendJson(res, 200, { ok: true, status: result.status });
      return true;
    }

    // 2. Conditional plugin route mounting: reject all operational plugin routes when uninstalled
    if (!this.isInstalled()) {
      sendNotInstalled(res);
      return true;
    }

    return handleMagpiePluginRoute(req, res, reqUrl, {
      magpiePluginStore: this.ensureStore(),
      fetchImpl: routeOptions?.fetchImpl,
      onConfigChanged: () => {
        this.syncStateFromStore();
        routeOptions?.onConfigChanged?.();
      },
    });
  }
}

export function createMagpiePluginLifecycleHost(
  options: MagpiePluginLifecycleHostOptions,
): MagpiePluginLifecycleHost {
  return new MagpiePluginLifecycleHost(options);
}
