/**
 * Isolated read-only `:3425`-style mock Magpie HTTP server for `scripts/smoke-plugin-migration.mjs`.
 * Serves deterministic quota cards, model catalog, usage, and telemetry fixtures over `127.0.0.1:0`
 * and records every incoming request so the smoke script can enforce read-only GET traffic.
 *
 * Author: Tanner
 */
import { createServer } from 'node:http';

export const MOCK_QUOTA_LABEL = 'Smoke Anthropic Pro';
export const MOCK_MODEL_PRIMARY = 'claude-sonnet-4-5-smoke';
export const MOCK_MODEL_SECONDARY = 'gpt-5-codex-smoke';

export function startMockMagpieServer() {
  const requests = [];
  const nowIso = new Date().toISOString();
  const routes = {
    '/api/hello': () => ({ service: 'magpie', version: '3.4.25-smoke', models_count: 2 }),
    '/v1/models': () => ({
      object: 'list',
      data: [
        { id: MOCK_MODEL_PRIMARY, object: 'model', owned_by: 'anthropic', provider: 'anthropic' },
        { id: MOCK_MODEL_SECONDARY, object: 'model', owned_by: 'openai', provider: 'openai' },
      ],
    }),
    '/v1/magpie/statusline': () => ({
      text: 'Magpie OK · 2 active · 82% min quota',
      compact: '82% · $0.42',
      active_requests: 1,
      today_cost_usd: 0.42,
      today_tokens: 18400,
      lowest_quota_pct: 82,
    }),
    '/v1/magpie/quotas/cards': () => ({
      updated_at: nowIso,
      cards: [{
        id: 'smoke-card-1',
        provider: 'anthropic',
        label: MOCK_QUOTA_LABEL,
        account: 'smoke-acct@example.com',
        plan: 'Pro',
        remaining_pct: 82,
        windows: [
          { label: '5h Window', remaining_pct: 82, display: '82% left' },
          { label: '7d Window', remaining_pct: 91, display: '91% left' },
        ],
      }],
    }),
    '/v1/magpie/limit': () => ({
      full: true,
      held: false,
      label: 'Smoke Caller Key',
      rpm_limit: 120,
      daily_budget_usd: 25,
      daily_spent_usd: 0.42,
    }),
    '/v1/magpie/accounts': () => ({
      accounts: [{ id: 'acc-1', provider: 'anthropic', label: MOCK_QUOTA_LABEL, status: 'active', active: true }],
    }),
    '/v1/magpie/usage': (url) => ({
      window: url.searchParams.get('window') || '24h',
      requests: 14,
      input_tokens: 12000,
      output_tokens: 6400,
      total_tokens: 18400,
      cost_usd: 0.42,
      errors: 0,
      by_model: [{ model: MOCK_MODEL_PRIMARY, requests: 14, total_tokens: 18400, cost_usd: 0.42 }],
    }),
    '/v1/magpie/usage/requests': () => ({
      total: 1,
      rows: [{
        id: 'req-smoke-1',
        timestamp: nowIso,
        model: MOCK_MODEL_PRIMARY,
        provider: 'anthropic',
        status: 200,
        input_tokens: 1200,
        output_tokens: 450,
        cost_usd: 0.03,
        latency_ms: 420,
      }],
    }),
    '/v1/magpie/concurrency': () => ({ active: 1, waiting: 0, requests: [] }),
    '/v1/magpie/trace': () => ({
      entries: [{ id: 'tr-1', timestamp: nowIso, model: MOCK_MODEL_PRIMARY, provider: 'anthropic', status: 200, latency_ms: 420 }],
    }),
    '/v1/magpie/mcp': () => ({ servers: [] }),
  };

  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const method = (req.method || 'GET').toUpperCase();
    requests.push({ method, path: reqUrl.pathname + reqUrl.search });
    const handler = method === 'GET' ? routes[reqUrl.pathname] : null;
    const status = handler ? 200 : 404;
    const body = handler ? handler(reqUrl) : { error: 'not_found', path: reqUrl.pathname };
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  });

  return new Promise((res, rej) => {
    server.once('error', rej);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        rej(new Error('Mock Magpie server failed to bind ephemeral port'));
        return;
      }
      res({
        url: `http://127.0.0.1:${addr.port}`,
        requests,
        close: () => new Promise((done) => {
          server.closeAllConnections?.();
          server.close(() => done());
        }),
      });
    });
  });
}

export function createGuardedServerFetch(allowedOrigin, baseFetch = fetch) {
  const targetOrigin = new URL(allowedOrigin).origin;
  const requests = [];

  const fetchImpl = async (input, init) => {
    const rawUrl = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : String(input?.url || '');
    const method = String(
      init?.method ?? (typeof input === 'object' && input && 'method' in input ? input.method : 'GET'),
    ).toUpperCase();
    let origin = '';
    let port = '';
    let pathname = '';
    try {
      const parsed = new URL(rawUrl);
      origin = parsed.origin;
      port = parsed.port;
      pathname = parsed.pathname;
    } catch {
      // Invalid URL will be rejected below.
    }
    const allowed = origin === targetOrigin;
    requests.push({ method, url: rawUrl, origin, port, pathname, allowed, blocked: !allowed });
    if (!allowed) {
      throw new Error(`Blocked server outbound fetch to non-test target: ${rawUrl}`);
    }
    return baseFetch(input, init);
  };

  return {
    fetchImpl,
    requests,
    getAllowedRequests: () => requests.filter((r) => r.allowed),
    getBlockedRequests: () => requests.filter((r) => r.blocked),
    getPort3430Requests: () => requests
      .filter((r) => r.port === '3430' || /:3430\b/.test(r.url))
      .map((r) => `${r.method} ${r.url}`),
  };
}

export async function assertGuardedServerFetch(allowedOrigin) {
  let underlyingCalls = 0;
  const spyFetch = async () => {
    underlyingCalls += 1;
    throw new Error('Underlying fetch must not be invoked for blocked targets');
  };
  const guard = createGuardedServerFetch(allowedOrigin, spyFetch);
  const blockedUrls = [
    'http://127.0.0.1:3430/api/status',
    'http://127.0.0.1:3426/v1/models',
  ];
  for (const target of blockedUrls) {
    let rejected = false;
    try {
      await guard.fetchImpl(target, { method: 'GET' });
    } catch {
      rejected = true;
    }
    if (!rejected) {
      throw new Error(`Guarded server fetch failed to reject non-test target: ${target}`);
    }
  }
  if (underlyingCalls !== 0) {
    throw new Error(`Guarded server fetch invoked underlying fetch ${underlyingCalls} time(s) for blocked targets`);
  }
  const blocked = guard.getBlockedRequests().map((r) => r.url);
  if (blocked.length !== blockedUrls.length || !blockedUrls.every((u) => blocked.includes(u))) {
    throw new Error(`Guarded server fetch did not record all blocked targets: ${JSON.stringify(blocked)}`);
  }
  const port3430 = guard.getPort3430Requests();
  if (port3430.length !== 1 || !port3430[0].includes(':3430')) {
    throw new Error(`Guarded server fetch failed to flag synthetic :3430 request: ${JSON.stringify(port3430)}`);
  }
}
