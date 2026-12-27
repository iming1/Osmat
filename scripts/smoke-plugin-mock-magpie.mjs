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
