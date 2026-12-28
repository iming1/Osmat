/**
 * Minimal P2 Magpie ACP JSON-RPC 2.0 test fixture mirroring `xiaoran7/agenthub-plugins/plugins/magpie/adapter.mjs`.
 * Used automatically by `magpie-plugin-adapter-parity.test.ts` in standalone CI environments where a sibling
 * `../agenthub-plugins` checkout is not present.
 * Author: Tanner
 */
import http from 'node:http';
import https from 'node:https';
import readline from 'node:readline';

const PLUGIN_NAME = 'agenthub-magpie-acp';
const PLUGIN_VERSION = '1.0.0';
const CAPABILITIES = Object.freeze({
  discover: false,
  launch: false,
  resume: false,
  models: true,
  history: false,
  approvals: false,
});

function parseUrl(raw) {
  try {
    const parsed = new URL(String(raw || '').trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : null;
  } catch {
    return null;
  }
}

function getJson(targetUrl, credentialOrigin, authToken, timeoutMs) {
  return new Promise((resolve) => {
    const parsed = parseUrl(targetUrl);
    if (!parsed) {
      resolve({ ok: false, code: 'invalid_url', status: null, error: 'Invalid URL', data: null });
      return;
    }
    const headers = { Accept: 'application/json', 'User-Agent': `${PLUGIN_NAME}/${PLUGIN_VERSION}` };
    if (authToken && credentialOrigin && parsed.origin === credentialOrigin) {
      headers.Authorization = `Bearer ${authToken}`;
      headers['x-api-key'] = authToken;
    }
    const transport = parsed.protocol === 'https:' ? https : http;
    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || undefined,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        headers,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.destroy();
          finish({ ok: false, code: 'redirect_rejected', status, error: `HTTP ${status} redirect rejected`, data: null });
          return;
        }
        if (status === 401 || status === 403) {
          res.destroy();
          finish({
            ok: false,
            code: status === 401 ? 'unauthorized' : 'forbidden',
            status,
            error: `Gateway authentication rejected with HTTP ${status}`,
            data: null,
          });
          return;
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (status < 200 || status >= 300) {
            finish({ ok: false, code: 'http_error', status, error: `Gateway returned HTTP ${status}`, data: null });
            return;
          }
          try {
            finish({ ok: true, code: 'ok', status, error: null, data: text.trim() ? JSON.parse(text) : {} });
          } catch {
            finish({ ok: false, code: 'invalid_json', status, error: 'Invalid JSON payload', data: null });
          }
        });
      },
    );
    const timer = setTimeout(() => {
      req.destroy();
      finish({ ok: false, code: 'timeout', status: null, error: 'Request timed out', data: null });
    }, timeoutMs);
    req.on('error', (err) => finish({ ok: false, code: 'network_error', status: null, error: err.message, data: null }));
    req.end();
  });
}

const enabled = String(process.env.MAGPIE_ENABLED ?? '1').trim() !== '0';
const baseUrl = String(process.env.MAGPIE_BASE_URL || '').trim().replace(/\/+$/, '');
const healthUrl = String(process.env.MAGPIE_HEALTH_URL || '').trim() || (baseUrl ? `${baseUrl}/health` : '');
const modelsUrl = String(process.env.MAGPIE_MODELS_URL || '').trim() || (baseUrl ? `${baseUrl}/v1/models` : '');
const credentialOrigin = String(process.env.MAGPIE_CREDENTIAL_ORIGIN || '').trim();
const authToken = String(process.env.MAGPIE_API_KEY || '').trim();
const timeoutMs = Number.parseInt(String(process.env.MAGPIE_TIMEOUT_MS || '3000'), 10) || 3000;

function routeMeta(endpointUrl) {
  const parsed = parseUrl(endpointUrl || baseUrl);
  return {
    route_id: 'magpie-data-plane',
    provider: 'magpie',
    origin: parsed ? parsed.origin : null,
    endpoint: parsed ? `${parsed.origin}${parsed.pathname}` : null,
    read_only: true,
    enabled,
    configured: Boolean(baseUrl || healthUrl || modelsUrl),
  };
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.id === undefined || !msg.method) return;
  void (async () => {
    if (msg.method === 'initialize') {
      return {
        protocolVersion: msg.params?.protocolVersion || '1.0',
        serverInfo: { name: PLUGIN_NAME, version: PLUGIN_VERSION },
        capabilities: { ...CAPABILITIES },
      };
    }
    if (msg.method === 'agenthub/probe') {
      const route = routeMeta(healthUrl);
      if (!enabled) return { available: false, version: PLUGIN_VERSION, error: 'disabled', code: 'disabled', route };
      const res = await getJson(healthUrl, credentialOrigin, authToken, timeoutMs);
      if (res.ok) {
        return {
          available: true,
          binary_path: null,
          version: typeof res.data?.version === 'string' ? res.data.version : PLUGIN_VERSION,
          error: null,
          status: res.status,
          route,
        };
      }
      return { available: false, binary_path: null, version: PLUGIN_VERSION, error: res.error, code: res.code, status: res.status, route };
    }
    if (msg.method === 'agenthub/models') {
      const route = routeMeta(modelsUrl);
      if (!enabled) return { models: [], error: 'disabled', code: 'disabled', route };
      const res = await getJson(modelsUrl, credentialOrigin, authToken, timeoutMs);
      if (!res.ok) return { models: [], error: res.error, code: res.code, status: res.status, route };
      const items = Array.isArray(res.data?.data) ? res.data.data : Array.isArray(res.data?.models) ? res.data.models : [];
      const models = items
        .filter((item) => item && typeof item === 'object' && typeof (item.id || item.name) === 'string')
        .map((item) => {
          const id = String(item.id || item.name).trim();
          return {
            id,
            name: id,
            display_name: String(item.display_name || item.displayName || id),
            tier: 'standard',
            context_length: 128_000,
            context_window_str: '128K',
            max_output_tokens: null,
            supports_reasoning: false,
            supports_tools: true,
            supports_vision: false,
            upstream_provider: String(item.owned_by || 'magpie'),
            route,
          };
        });
      return { models, route };
    }
    throw new Error(`Method not found: ${msg.method}`);
  })().then(
    (result) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n`),
    (err) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: err.message } })}\n`),
  );
});
