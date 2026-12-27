/**
 * Unit & static render tests for `SettingsDiagnosticsCard` client metadata merge,
 * redacted summary formatting, filename formatting, and bilingual EN/ZH rendering.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/messages';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import type { OsmatProductStore } from '../src/types/product';
import {
  OSMAT_DIAGNOSTICS_SCHEMA,
  SettingsDiagnosticsCard,
  buildClientDiagnosticsMetadata,
  formatDiagnosticsFilename,
  formatDiagnosticsSummary,
  mergeClientDiagnosticsBundle,
} from '../src/components/SettingsDiagnosticsCard';

function makeStoreStub(): OsmatProductStore {
  return {
    pushToast: vi.fn(),
  } as unknown as OsmatProductStore;
}

describe('SettingsDiagnosticsCard helpers & bilingual UI', () => {
  it('formats diagnostics filename with timestamp prefix', () => {
    const fixed = new Date(2026, 11, 26, 9, 5, 3);
    expect(formatDiagnosticsFilename(fixed)).toBe('osmat-diagnostics-20261226-090503.json');
  });

  it('merges client metadata onto server bundle while preserving schema', () => {
    const client = buildClientDiagnosticsMetadata(DEFAULT_UI_PREFS, 'en');
    const merged = mergeClientDiagnosticsBundle(
      {
        $schema: OSMAT_DIAGNOSTICS_SCHEMA,
        schemaVersion: 1,
        generatedAt: '2026-12-26T12:00:00.000Z',
        redacted: true,
      },
      client,
    );

    expect(merged.$schema).toBe(OSMAT_DIAGNOSTICS_SCHEMA);
    expect(merged.redacted).toBe(true);
    expect(merged.client.locale).toBe('en');
    expect(merged.client.surfaceStyle).toBe(DEFAULT_UI_PREFS.surfaceStyle);
    expect(typeof merged.client.appVersion).toBe('string');
  });

  it('formats a compact redacted summary and handles unavailable subsystems honestly', () => {
    const summary = formatDiagnosticsSummary({
      $schema: OSMAT_DIAGNOSTICS_SCHEMA,
      generatedAt: '2026-12-26T12:00:00.000Z',
      runtime: {
        serverVersion: '2.11.7',
        protocolVersion: '2.11.7',
        nodeVersion: 'v22.23.5',
        uptimeSec: 420,
        os: { platform: 'linux', arch: 'x64', release: '6.8.0' },
      },
      providers: { profileCount: 2 },
      mcp: { status: 'ok', serverCount: 3, connectedCount: 2, errorCount: 1 },
      runner: { status: 'unavailable', state: 'stopped', running: false },
      hostDriver: { status: 'unavailable', driverAvailable: false, platform: 'linux' },
      recentErrors: { count: 4 },
      client: { appVersion: '2.11.7' },
    });

    expect(summary).toContain('Osmat Diagnostics Summary (Redacted)');
    expect(summary).toContain('Schema: osmat.diagnostics.v1');
    expect(summary).toContain('Versions: app=2.11.7 server=2.11.7 protocol=2.11.7 node=v22.23.5');
    expect(summary).toContain('OS: linux x64 (6.8.0)');
    expect(summary).toContain('Hub Uptime: 420s');
    expect(summary).toContain('Providers: 2 profile(s)');
    expect(summary).toContain('Local MCP: 2/3 connected, 1 error');
    expect(summary).toContain('Desktop Runner: stopped');
    expect(summary).toContain('Host Driver: unavailable (linux)');
    expect(summary).toContain('Recent Errors: 4');

    const emptySummary = formatDiagnosticsSummary({});
    expect(emptySummary).toContain('Hub Uptime: unavailable');
    expect(emptySummary).toContain('Local MCP: unavailable');
    expect(emptySummary).toContain('Desktop Runner: unavailable');
    expect(emptySummary).toContain('Host Driver: unavailable (unavailable)');
  });

  it('renders clean bilingual EN and ZH UI with zero Chinese leakage in EN, zero emojis, and no secret toggle', () => {
    const store = makeStoreStub();

    const enHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en' },
        createElement(SettingsDiagnosticsCard, { store, prefs: { ...DEFAULT_UI_PREFS, locale: 'en' } }),
      ),
    );
    expect(enHtml).toContain('Diagnostics');
    expect(enHtml).toContain('Export JSON');
    expect(enHtml).toContain('Copy Summary');
    expect(enHtml).toContain('popover="hint"');
    expect(enHtml).toContain('ht-detail-help-popover');
    expect(enHtml).not.toContain('helptip-popover');
    expect(enHtml).not.toContain('Include credentials');
    expect(enHtml).not.toContain('type="checkbox"');
    expect(/[\u4e00-\u9fff]/.test(enHtml)).toBe(false);
    expect(/\p{Extended_Pictographic}/u.test(enHtml)).toBe(false);

    const zhHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh' },
        createElement(SettingsDiagnosticsCard, { store, prefs: { ...DEFAULT_UI_PREFS, locale: 'zh' } }),
      ),
    );
    expect(zhHtml).toContain('故障诊断');
    expect(zhHtml).toContain('导出 JSON');
    expect(zhHtml).toContain('复制摘要');
    expect(zhHtml).toContain('popover="hint"');
    expect(zhHtml).toContain('ht-detail-help-popover');
    expect(zhHtml).not.toContain('helptip-popover');
    expect(zhHtml).not.toContain('type="checkbox"');
    expect(/\p{Extended_Pictographic}/u.test(zhHtml)).toBe(false);
  });
});
