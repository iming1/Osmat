/**
 * Official P2 Magpie ACP Plugin Adapter (`official-magpie-plugin-adapter.ts`).
 * - Implements `MagpiePluginAdapter` by bridging read-only ACP JSON-RPC 2.0 calls
 *   (`initialize`, `agenthub/probe`, `agenthub/models`) to the official
 *   `xiaoran7/agenthub-plugins` `plugins/magpie/adapter.mjs` process over stdio.
 * - Preserves Osmat's local `MagpiePluginStore`, origin-scoped `modelHeaders`,
 *   dashboard cache invalidation, and read-only `magpie_mcp` runtime.
 * - Strictly enforces the `:3425` read-only data-plane boundary (blocks `:3430`
 *   before spawning or fetching) and same-origin credential isolation.
 * Author: Tanner
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { MagpieCloudError, describeFetchError, validateMagpieEndpoint } from '@osmat/plugins';
import type {
  MagpiePluginAdapter,
  MagpiePluginAdapterFactoryContext,
  MagpiePluginRouteOptions,
} from './magpie-plugin-adapter.js';
import { MagpiePluginStore } from './magpie-plugin-store.js';
import { createMagpieMcpToolRuntime } from './magpie-runtime-tools.js';
import { createProxyAwareServerFetch } from './outbound-http.js';
import { handleMagpiePluginRoute, invalidateMagpieDashboardCache } from './routes-magpie-plugin.js';
import {
  HttpPayloadError,
  hasSameUrlOrigin,
  isMaskedApiKeyPlaceholder,
  readJsonBody,
  sendJson,
} from './routes-v2.js';

export type MagpiePluginAdapterMode = 'builtin' | 'official-acp';

export interface OfficialMagpiePluginAdapterOptions extends MagpiePluginAdapterFactoryContext {
  store?: MagpiePluginStore;
  adapterEntryPath?: string;
  nodeExecutable?: string;
  acpTimeoutMs?: number;
}

export interface OfficialMagpieAcpInitializeResult {
  protocolVersion: string;
  serverInfo?: { name?: string; version?: string };
  capabilities?: Record<string, boolean>;
}

export interface OfficialMagpieAcpProbeResult {
  available: boolean;
  binary_path?: string | null;
  version?: string | null;
  error?: string | null;
  code?: string;
  status?: number | null;
  route?: Record<string, unknown>;
}

export interface OfficialMagpieAcpModelItem {
  id: string;
  name?: string;
  display_name?: string;
  tier?: string;
  context_length?: number;
  context_window_str?: string;
  max_output_tokens?: number | null;
  input_modalities?: string[];
  output_modalities?: string[];
  supports_reasoning?: boolean;
  supports_tools?: boolean;
  supports_vision?: boolean;
  upstream_provider?: string;
  route?: Record<string, unknown>;
}

export interface OfficialMagpieAcpModelsResult {
  models: OfficialMagpieAcpModelItem[];
  error?: string | null;
  code?: string;
  status?: number | null;
  route?: Record<string, unknown>;
}

export interface OfficialMagpieAcpInvocation {
  adapterEntryPath: string;
  baseUrl: string;
  healthPath?: string;
  modelsPath?: string;
  apiKey?: string;
  credentialOrigin?: string;
  cfClientId?: string;
  cfClientSecret?: string;
  methods: Array<'agenthub/probe' | 'agenthub/models'>;
  nodeExecutable?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface OfficialMagpieAcpBatchResult {
  initialize: OfficialMagpieAcpInitializeResult;
  probe?: OfficialMagpieAcpProbeResult;
  models?: OfficialMagpieAcpModelsResult;
}

const DEFAULT_ACP_TIMEOUT_MS = 6_000;
const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(MODULE_DIR, '../../..');

export function resolveOfficialMagpieAdapterEntry(
  explicitPath?: string,
  dataDir?: string,
): string | undefined {
  const candidates: string[] = [];
  if (explicitPath?.trim()) candidates.push(resolve(explicitPath.trim()));
  const envPath = process.env.OSMAT_MAGPIE_ACP_ADAPTER_PATH?.trim();
  if (envPath) candidates.push(resolve(envPath));
  if (dataDir?.trim()) candidates.push(join(resolve(dataDir.trim()), 'plugins', 'magpie', 'adapter.mjs'));
  candidates.push(resolve(REPO_ROOT, '..', 'agenthub-plugins', 'plugins', 'magpie', 'adapter.mjs'));

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function sendOfficialAdapterError(res: ServerResponse, err: unknown): void {
  if (err instanceof HttpPayloadError) {
    sendJson(res, err.statusCode, { ok: false, error: err.errorCode, code: err.errorCode, message: err.message });
    return;
  }
  if (err instanceof MagpieCloudError) {
    sendJson(res, err.status, {
      ok: false,
      error: err.errorCode,
      code: err.errorCode,
      ...(err.causeCode ? { causeCode: err.causeCode } : {}),
      heldKey: err.isHeldKey,
      message: err.message,
    });
    return;
  }
  const info = describeFetchError(err);
  sendJson(res, 502, {
    ok: false,
    error: 'MAGPIE_GATEWAY_UNREACHABLE',
    code: 'MAGPIE_GATEWAY_UNREACHABLE',
    causeCode: info.code,
    message: info.detail,
  });
}

function ensureCurrentStore(
  res: ServerResponse,
  store: MagpiePluginStore,
  getCurrentStore?: () => MagpiePluginStore | undefined,
): boolean {
  if (!getCurrentStore) return true;
  const current = getCurrentStore();
  if (current === store) return true;
  if (!current) {
    sendJson(res, 404, {
      ok: false,
      code: 'MAGPIE_PLUGIN_NOT_INSTALLED',
      error: 'MAGPIE_PLUGIN_NOT_INSTALLED',
      message: 'Magpie plugin is not installed.',
    });
    return false;
  }
  sendJson(res, 409, {
    ok: false,
    code: 'MAGPIE_PLUGIN_INSTANCE_STALE',
    error: 'MAGPIE_PLUGIN_INSTANCE_STALE',
    message: 'Magpie plugin was reinstalled while the request was in flight; retry against the new instance.',
  });
  return false;
}

function extractOrigin(rawUrl: string): string {
  try {
    return new URL(rawUrl).origin;
  } catch {
    return '';
  }
}

function joinGatewayUrl(baseUrl: string, suffix: string): string {
  const clean = baseUrl.replace(/\/+$/, '');
  if (suffix === '/v1/models' && clean.endsWith('/v1')) {
    return `${clean}/models`;
  }
  return `${clean}${suffix}`;
}

interface LoopbackRelayHandle {
  baseUrl: string;
  close(): Promise<void>;
}

async function startReadOnlyFetchRelay(options: {
  targetBaseUrl: string;
  fetchImpl: typeof fetch;
  cfClientId?: string;
  cfClientSecret?: string;
}): Promise<LoopbackRelayHandle> {
  const normalizedTarget = options.targetBaseUrl.replace(/\/+$/, '');
  const server = createServer((req, res) => {
    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'GET') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'read_only_get_required' }));
      return;
    }
    const reqPath = req.url || '/';
    const upstreamUrl = `${normalizedTarget}${reqPath.startsWith('/') ? reqPath : `/${reqPath}`}`;
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (typeof req.headers.authorization === 'string' && req.headers.authorization) {
      headers.Authorization = req.headers.authorization;
    }
    if (typeof req.headers['x-api-key'] === 'string' && req.headers['x-api-key']) {
      headers['x-api-key'] = req.headers['x-api-key'];
    }
    if (options.cfClientId && options.cfClientSecret) {
      headers['CF-Access-Client-Id'] = options.cfClientId;
      headers['CF-Access-Client-Secret'] = options.cfClientSecret;
    }

    void options
      .fetchImpl(upstreamUrl, { method: 'GET', headers })
      .then(async (upstreamRes) => {
        const text = await upstreamRes.text();
        res.writeHead(upstreamRes.status, {
          'Content-Type': upstreamRes.headers.get('content-type') || 'application/json',
        });
        res.end(text);
      })
      .catch((err) => {
        const info = describeFetchError(err);
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: info.detail, code: info.code }));
      });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      }),
  };
}

export async function invokeOfficialMagpieAcp(
  invocation: OfficialMagpieAcpInvocation,
): Promise<OfficialMagpieAcpBatchResult> {
  const hasCfHeaders = Boolean(invocation.cfClientId?.trim() || invocation.cfClientSecret?.trim());
  const validation = validateMagpieEndpoint(invocation.baseUrl, hasCfHeaders);
  if (!validation.ok) {
    throw new MagpieCloudError(400, validation.code, validation.message);
  }
  const normalizedBaseUrl = validation.normalizedBaseUrl;
  const targetOrigin = extractOrigin(normalizedBaseUrl);
  const effectiveCredOrigin =
    invocation.credentialOrigin !== undefined ? invocation.credentialOrigin.trim() : targetOrigin;
  const originMatches = Boolean(effectiveCredOrigin && targetOrigin && effectiveCredOrigin === targetOrigin);
  const safeApiKey = originMatches ? (invocation.apiKey?.trim() || '') : '';
  const safeCfId = originMatches ? (invocation.cfClientId?.trim() || '') : '';
  const safeCfSecret = originMatches && safeCfId ? (invocation.cfClientSecret?.trim() || '') : '';

  if (!existsSync(invocation.adapterEntryPath)) {
    throw new MagpieCloudError(
      503,
      'MAGPIE_OFFICIAL_ADAPTER_UNAVAILABLE',
      `Official Magpie ACP adapter script not found at ${invocation.adapterEntryPath}`,
    );
  }

  const useRelay = Boolean(invocation.fetchImpl || (safeCfId && safeCfSecret));
  let relay: LoopbackRelayHandle | null = null;
  if (useRelay) {
    relay = await startReadOnlyFetchRelay({
      targetBaseUrl: normalizedBaseUrl,
      fetchImpl: invocation.fetchImpl ?? createProxyAwareServerFetch(),
      cfClientId: safeCfId,
      cfClientSecret: safeCfSecret,
    });
  }

  const effectiveBaseUrl = relay ? relay.baseUrl : normalizedBaseUrl;
  const effectiveOrigin = extractOrigin(effectiveBaseUrl);
  const healthPath = invocation.healthPath || '/api/hello';
  const modelsPath = invocation.modelsPath || '/v1/models';
  const timeoutMs = Math.max(500, Math.min(15_000, invocation.timeoutMs ?? DEFAULT_ACP_TIMEOUT_MS));

  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    NODE_ENV: process.env.NODE_ENV,
    MAGPIE_ENABLED: '1',
    MAGPIE_BASE_URL: effectiveBaseUrl,
    MAGPIE_HEALTH_URL: joinGatewayUrl(effectiveBaseUrl, healthPath),
    MAGPIE_MODELS_URL: joinGatewayUrl(effectiveBaseUrl, modelsPath),
    MAGPIE_CREDENTIAL_ORIGIN: safeApiKey ? effectiveOrigin : '',
    MAGPIE_API_KEY: safeApiKey,
    MAGPIE_TIMEOUT_MS: String(Math.min(timeoutMs, 5_000)),
  };

  try {
    return await new Promise<OfficialMagpieAcpBatchResult>((resolveRpc, rejectRpc) => {
      const child = spawn(invocation.nodeExecutable || process.execPath, [invocation.adapterEntryPath], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env,
        windowsHide: true,
      });

      const pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();
      let nextId = 1;
      let settled = false;
      let stderrText = '';

      const cleanup = () => {
        clearTimeout(timer);
        rl.close();
        try {
          child.stdin.end();
        } catch {
          // ignore
        }
        if (!child.killed) {
          child.kill();
        }
      };

      const failAll = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        for (const entry of pending.values()) entry.reject(err);
        pending.clear();
        rejectRpc(err);
      };

      const timer = setTimeout(() => {
        failAll(new MagpieCloudError(504, 'MAGPIE_ACP_TIMEOUT', `Official Magpie ACP adapter timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) return;
        let msg: { id?: number; result?: unknown; error?: { code?: number; message?: string } };
        try {
          msg = JSON.parse(trimmed) as { id?: number; result?: unknown; error?: { code?: number; message?: string } };
        } catch {
          return;
        }
        if (typeof msg.id !== 'number') return;
        const entry = pending.get(msg.id);
        if (!entry) return;
        pending.delete(msg.id);
        if (msg.error) {
          entry.reject(
            new MagpieCloudError(
              502,
              'MAGPIE_ACP_RPC_ERROR',
              msg.error.message || `ACP JSON-RPC error (${msg.error.code ?? -32000})`,
            ),
          );
        } else {
          entry.resolve(msg.result);
        }
      });

      child.stderr.on('data', (chunk: Buffer) => {
        if (stderrText.length < 2048) stderrText += chunk.toString('utf8');
      });

      child.on('error', (err) => {
        failAll(new MagpieCloudError(503, 'MAGPIE_ACP_SPAWN_FAILED', err.message));
      });

      child.on('exit', (code, signal) => {
        if (!settled && pending.size > 0) {
          const detail = stderrText.trim() || `exit code ${code ?? 'null'} signal ${signal ?? 'none'}`;
          failAll(new MagpieCloudError(502, 'MAGPIE_ACP_EXITED', `Official Magpie ACP process exited unexpectedly: ${detail}`));
        }
      });

      const sendRequest = <T>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
        const id = nextId++;
        return new Promise<T>((resReq, rejReq) => {
          pending.set(id, {
            resolve: (val) => resReq(val as T),
            reject: rejReq,
          });
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        });
      };

      void (async () => {
        const initRes = await sendRequest<OfficialMagpieAcpInitializeResult>('initialize', {
          protocolVersion: '1.0',
        });
        const out: OfficialMagpieAcpBatchResult = { initialize: initRes };
        for (const method of invocation.methods) {
          if (method === 'agenthub/probe') {
            out.probe = await sendRequest<OfficialMagpieAcpProbeResult>('agenthub/probe');
          } else if (method === 'agenthub/models') {
            out.models = await sendRequest<OfficialMagpieAcpModelsResult>('agenthub/models');
          }
        }
        if (!settled) {
          settled = true;
          cleanup();
          resolveRpc(out);
        }
      })().catch((err) => {
        failAll(err instanceof Error ? err : new Error(String(err)));
      });
    });
  } finally {
    if (relay) await relay.close();
  }
}

function mapAcpModelsToOsmat(items: OfficialMagpieAcpModelItem[]): Array<Record<string, unknown>> {
  return items.map((item) => ({
    id: item.id,
    name: item.name ?? item.id,
    displayName: item.display_name ?? item.id,
    provider: item.upstream_provider ?? 'magpie',
    tier: item.tier ?? 'standard',
    contextWindow: item.context_length ?? 128_000,
    contextWindowLabel: item.context_window_str ?? '128K',
    maxOutputTokens: item.max_output_tokens ?? null,
    supportsReasoning: Boolean(item.supports_reasoning),
    supportsTools: item.supports_tools !== false,
    supportsVision: Boolean(item.supports_vision),
  }));
}

export function createOfficialMagpiePluginAdapter(
  options: OfficialMagpiePluginAdapterOptions,
): MagpiePluginAdapter {
  const store =
    options.store ??
    new MagpiePluginStore({
      dataDir: options.dataDir,
      productStore: options.productStore,
      fallbackMagpieUrl: options.fallbackMagpieUrl,
    });

  const resolveEntryPath = (): string => {
    const resolved = resolveOfficialMagpieAdapterEntry(options.adapterEntryPath, options.dataDir);
    if (!resolved) {
      throw new MagpieCloudError(
        503,
        'MAGPIE_OFFICIAL_ADAPTER_UNAVAILABLE',
        'Official Magpie ACP adapter script (plugins/magpie/adapter.mjs) is not configured or missing.',
      );
    }
    return resolved;
  };

  async function handleOfficialProbe(
    req: IncomingMessage,
    res: ServerResponse,
    routeOptions?: MagpiePluginRouteOptions,
  ): Promise<boolean> {
    try {
      const body = await readJsonBody(req);
      if (!ensureCurrentStore(res, store, routeOptions?.getCurrentStore)) return true;
      const rawCfg = store.getRawConfig();
      const rawDraftBase = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : undefined;
      if (!rawCfg.enabled && !rawDraftBase) {
        sendJson(res, 403, {
          ok: false,
          code: 'MAGPIE_PLUGIN_DISABLED',
          error: 'MAGPIE_PLUGIN_DISABLED',
          enabled: false,
          message: 'Magpie 云网关插件尚未启用，请先启用插件或显式提供探测地址。',
        });
        return true;
      }

      const hasReuseOverride = typeof body.reusePrimaryEndpoint === 'boolean';
      const reuseOverride = hasReuseOverride ? { reusePrimaryEndpoint: body.reusePrimaryEndpoint as boolean } : undefined;
      const eff = store.resolveEffectiveConnection(reuseOverride);
      const targetBase =
        body.reusePrimaryEndpoint === true
          ? eff.baseUrl
          : body.reusePrimaryEndpoint === false
            ? (rawDraftBase !== undefined ? rawDraftBase : eff.baseUrl)
            : (rawDraftBase || eff.baseUrl);
      const sameOrigin = Boolean(targetBase && eff.baseUrl && hasSameUrlOrigin(targetBase, eff.baseUrl));
      const rawProbeKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
      const targetKey =
        body.clearApiKey === true
          ? ''
          : rawProbeKey && !isMaskedApiKeyPlaceholder(rawProbeKey)
            ? rawProbeKey
            : sameOrigin
              ? eff.apiKey
              : '';
      const targetCfId =
        typeof body.cfClientId === 'string' ? body.cfClientId.trim() : sameOrigin ? eff.cfClientId : '';
      const rawProbeCfSecret = typeof body.cfClientSecret === 'string' ? body.cfClientSecret.trim() : undefined;
      const resolvedCfSecret =
        body.clearCfSecret === true
          ? ''
          : rawProbeCfSecret === undefined
            ? body.cfClientSecret === undefined && sameOrigin
              ? eff.cfClientSecret
              : ''
            : !rawProbeCfSecret
              ? ''
              : isMaskedApiKeyPlaceholder(rawProbeCfSecret)
                ? sameOrigin
                  ? eff.cfClientSecret
                  : ''
                : rawProbeCfSecret;
      const targetCfSecret = targetCfId ? resolvedCfSecret : '';

      const validation = validateMagpieEndpoint(targetBase, Boolean(targetCfId || targetCfSecret));
      if (!validation.ok) {
        throw new MagpieCloudError(400, validation.code, validation.message);
      }

      const acpRes = await invokeOfficialMagpieAcp({
        adapterEntryPath: resolveEntryPath(),
        baseUrl: validation.normalizedBaseUrl,
        apiKey: targetKey,
        credentialOrigin: targetKey ? extractOrigin(validation.normalizedBaseUrl) : '',
        cfClientId: targetCfId,
        cfClientSecret: targetCfSecret,
        methods: ['agenthub/probe', 'agenthub/models'],
        nodeExecutable: options.nodeExecutable,
        timeoutMs: options.acpTimeoutMs,
        fetchImpl: routeOptions?.fetchImpl,
      });

      const probe = acpRes.probe;
      const models = acpRes.models?.models ?? [];
      const reachable = Boolean(probe?.available || models.length > 0);
      const hello = probe?.available
        ? { service: 'magpie', version: probe.version ?? acpRes.initialize.serverInfo?.version ?? '1.0.0' }
        : null;
      const causeCode = !reachable ? (probe?.code || acpRes.models?.code) : undefined;
      const detail = !reachable ? (probe?.error || acpRes.models?.error || undefined) : undefined;

      sendJson(res, reachable ? 200 : 502, {
        ok: reachable,
        adapterId: 'official-magpie-acp',
        baseUrl: validation.normalizedBaseUrl,
        hello,
        limit: null,
        statusline: null,
        modelsCount: models.length,
        heldKey: false,
        route: probe?.route ?? acpRes.models?.route ?? null,
        ...(!reachable
          ? {
              error: 'MAGPIE_GATEWAY_UNREACHABLE',
              ...(causeCode ? { causeCode } : {}),
              message: detail
                ? `无法连通该 Magpie 网关地址：${detail}`
                : '无法连通该 Magpie 网关地址，请检查网络或鉴权。',
            }
          : {}),
      });
    } catch (err) {
      sendOfficialAdapterError(res, err);
    }
    return true;
  }

  async function handleOfficialModels(
    res: ServerResponse,
    routeOptions?: MagpiePluginRouteOptions,
  ): Promise<boolean> {
    if (!ensureCurrentStore(res, store, routeOptions?.getCurrentStore)) return true;
    const rawCfg = store.getRawConfig();
    if (!rawCfg.enabled) {
      sendJson(res, 403, {
        ok: false,
        code: 'MAGPIE_PLUGIN_DISABLED',
        error: 'MAGPIE_PLUGIN_DISABLED',
        enabled: false,
        message: 'Magpie 云网关插件尚未启用，请先在「设置 -> Magpie 网关」开启。',
      });
      return true;
    }

    try {
      const eff = store.resolveEffectiveConnection();
      const validation = validateMagpieEndpoint(eff.baseUrl, Boolean(eff.cfClientId || eff.cfClientSecret));
      if (!validation.ok) {
        throw new MagpieCloudError(400, validation.code, validation.message);
      }

      const acpRes = await invokeOfficialMagpieAcp({
        adapterEntryPath: resolveEntryPath(),
        baseUrl: validation.normalizedBaseUrl,
        apiKey: eff.apiKey,
        credentialOrigin: eff.apiKey ? extractOrigin(validation.normalizedBaseUrl) : '',
        cfClientId: eff.cfClientId,
        cfClientSecret: eff.cfClientSecret,
        methods: ['agenthub/models'],
        nodeExecutable: options.nodeExecutable,
        timeoutMs: options.acpTimeoutMs,
        fetchImpl: routeOptions?.fetchImpl,
      });

      const modelsRes = acpRes.models;
      if (modelsRes?.error && (!modelsRes.models || modelsRes.models.length === 0)) {
        const status = modelsRes.status === 401 || modelsRes.status === 403 ? modelsRes.status : 502;
        sendJson(res, status, {
          ok: false,
          error: 'MAGPIE_GATEWAY_UNREACHABLE',
          code: 'MAGPIE_GATEWAY_UNREACHABLE',
          causeCode: modelsRes.code,
          message: modelsRes.error,
        });
        return true;
      }

      const mapped = mapAcpModelsToOsmat(modelsRes?.models ?? []);
      sendJson(res, 200, {
        ok: true,
        adapterId: 'official-magpie-acp',
        count: mapped.length,
        models: mapped,
        route: modelsRes?.route ?? null,
      });
    } catch (err) {
      sendOfficialAdapterError(res, err);
    }
    return true;
  }

  return {
    adapterId: 'official-magpie-acp',
    getPublicConfig: () => store.getPublicConfig(),
    updateConfig: (patch) => store.updateConfig(patch),
    resolveEffectiveConnection: (override) => store.resolveEffectiveConnection(override),
    modelHeaders: (endpointBase) => store.modelHeaders(endpointBase),
    invalidateDashboardCache: () => invalidateMagpieDashboardCache(store),
    handleRoute: async (req, res, reqUrl, routeOptions) => {
      const method = (req.method ?? 'GET').toUpperCase();
      if (method === 'POST' && reqUrl.pathname === '/v1/plugins/magpie/probe') {
        return handleOfficialProbe(req, res, routeOptions);
      }
      if (method === 'GET' && reqUrl.pathname === '/v1/plugins/magpie/models') {
        return handleOfficialModels(res, routeOptions);
      }
      return handleMagpiePluginRoute(req, res, reqUrl, {
        magpiePluginStore: store,
        getCurrentStore: routeOptions?.getCurrentStore,
        fetchImpl: routeOptions?.fetchImpl,
        onConfigChanged: routeOptions?.onConfigChanged,
      });
    },
    createMcpToolRuntime: (fetchImpl) => createMagpieMcpToolRuntime(store, fetchImpl),
  };
}
