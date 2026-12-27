/**
 * Osmat Diagnostics Snapshot HTTP Route (`routes-diagnostics.ts`).
 * - `GET /v1/diagnostics/bundle` -> strictly redacted `osmat.diagnostics.v1` JSON snapshot
 *   with `Cache-Control: no-store`.
 * Author: Tanner
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { buildDiagnosticsBundle } from './diagnostics-bundle.js';
import type { OsmatProductRouteOptions } from './routes-product.js';
import { sendJson } from './routes-v2.js';
import { SERVER_VERSION } from './server-version.js';
import type { OsmatHubStore } from './store.js';

export async function handleDiagnosticsRoute(
  req: IncomingMessage,
  res: ServerResponse,
  reqUrl: URL,
  store: OsmatHubStore,
  options: OsmatProductRouteOptions,
): Promise<boolean> {
  const { pathname } = reqUrl;
  const method = (req.method ?? 'GET').toUpperCase();

  if (method === 'GET' && pathname === '/v1/diagnostics/bundle') {
    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.once('close', onClose);
    try {
      const bundle = await buildDiagnosticsBundle({
        store,
        productStore: options.productStore,
        desktopBridge: options.desktopBridge,
        runnerSidecar: options.runnerSidecar,
        workspaceRoot: options.workspace.rootDir,
        serverVersion: SERVER_VERSION,
        fetchImpl: options.fetchImpl,
        errorBuffer: options.diagnosticsErrors,
        signal: controller.signal,
      });
      if (!res.writableEnded && !res.destroyed) {
        sendJson(res, 200, bundle, { 'Cache-Control': 'no-store' });
      }
    } finally {
      res.off('close', onClose);
    }
    return true;
  }

  return false;
}
