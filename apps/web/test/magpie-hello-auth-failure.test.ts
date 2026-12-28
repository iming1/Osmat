/**
 * Behavioral regression tests verifying that unauthenticated `/api/hello` metadata alone
 * never marks a Magpie dashboard snapshot as healthy, connected, or ready in web helpers.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import type { MagpieDashboardSnapshot, PublicMagpiePluginConfig } from '@osmat/protocol';
import { DEFAULT_MAGPIE_PUBLIC_CONFIG } from '../src/lib/magpiePluginClient';
import {
  deriveMagpieHealthStatus,
  deriveMagpieTelemetryViewState,
  getMagpieSectionAvailability,
  isMagpieAccountsHealthy,
} from '../src/lib/magpieStageHelpers';

const ALL_AUTH_ENDPOINTS = [
  'limit',
  'statusline',
  'quotas',
  'accounts',
  'usage',
  'usage_requests',
  'concurrency',
  'trace',
  'mcp',
] as const;

function makeConfig(overrides: Partial<PublicMagpiePluginConfig> = {}): PublicMagpiePluginConfig {
  return {
    ...DEFAULT_MAGPIE_PUBLIC_CONFIG,
    enabled: true,
    reusePrimaryEndpoint: false,
    baseUrl: 'http://127.0.0.1:3425',
    effectiveBaseUrl: 'http://127.0.0.1:3425',
    hasApiKey: true,
    apiKeyMasked: 'mp-***1',
    ...overrides,
  };
}

function makeHelloOnlySnapshot(overrides: Partial<MagpieDashboardSnapshot> = {}): MagpieDashboardSnapshot {
  return {
    ok: false,
    configured: true,
    enabled: true,
    probedAt: '2026-12-27T08:00:00.000Z',
    effectiveBaseUrl: 'http://127.0.0.1:3425',
    heldKeyMode: false,
    degradedEndpoints: [...ALL_AUTH_ENDPOINTS],
    error: 'Magpie Gateway authentication failed (HTTP 401)',
    hello: { ok: true, service: 'magpie', version: '2.10.9', modelsCount: 18 },
    statusline: null,
    limit: null,
    quotas: null,
    accounts: [],
    usage: null,
    recentRequests: [],
    concurrency: null,
    trace: [],
    mcpServers: [],
    ...overrides,
  };
}

describe('magpieStageHelpers hello-only auth failure handling', () => {
  it('marks hello-only 9x401 snapshots as sync_failed with unhealthy accounts and non-ready sections', () => {
    const config = makeConfig();
    const dashboard = makeHelloOnlySnapshot();
    const degradedSet = new Set(dashboard.degradedEndpoints);

    expect(deriveMagpieHealthStatus({ config, dashboard })).toBe('sync_failed');
    expect(isMagpieAccountsHealthy(dashboard, degradedSet)).toBe(false);
    expect(isMagpieAccountsHealthy(dashboard, new Set())).toBe(false);

    for (const section of ['quotas', 'requests', 'traces', 'mcp'] as const) {
      const availability = getMagpieSectionAvailability(section, {
        config,
        dashboard,
        loadingDashboard: false,
        degradedSet,
      });
      expect(availability).not.toBe('ready');
      expect(availability).toBe('degraded');
    }

    const viewState = deriveMagpieTelemetryViewState({
      config,
      dashboard,
      loadingDashboard: false,
      window: '24h',
    });
    expect(viewState.healthStatus).toBe('sync_failed');
    expect(viewState.hasHealthySnapshot).toBe(false);
    expect(viewState.isConnected).toBe(false);
    expect(viewState.hasErrorState).toBe(true);
    expect(viewState.accountsHealthy).toBe(false);
    expect(viewState.quotasHealthy).toBe(false);
    expect(viewState.usageHealthy).toBe(false);
    expect(viewState.concurrencyHealthy).toBe(false);
    expect(viewState.errorMessage).toContain('401');
    expect(viewState.sectionAvailability).toEqual({
      quotas: 'degraded',
      requests: 'degraded',
      traces: 'degraded',
      mcp: 'degraded',
    });
  });

  it('never counts dashboard.hello as authenticated telemetry even when ok is true and degradedEndpoints is empty', () => {
    const config = makeConfig();
    const helloOnlyLegacy = makeHelloOnlySnapshot({
      ok: true,
      error: undefined,
      degradedEndpoints: [],
    });

    expect(isMagpieAccountsHealthy(helloOnlyLegacy, new Set())).toBe(false);
    for (const section of ['quotas', 'requests', 'traces', 'mcp'] as const) {
      const availability = getMagpieSectionAvailability(section, {
        config,
        dashboard: helloOnlyLegacy,
        loadingDashboard: false,
        degradedSet: new Set(),
      });
      expect(availability).toBe('unsynced');
    }
  });
});
