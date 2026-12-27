import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CompiledPromptToolDescriptor, CompiledSystemPrompt, DeclarativeMemoryState } from '@osmat/protocol';
import { I18nProvider } from '../src/i18n/messages';
import { PromptSkillsMemoryPage } from '../src/components/PromptSkillsMemoryPage';
import {
  DEFAULT_PRODUCT_SETTINGS,
  compileProductPrompt,
  resetAndroidLoopbackTokenCacheForTest,
} from '../src/state/productApiClient';
import { resetActiveConnectionInfo, setActiveConnectionInfo } from '../src/state/productBootstrapConn';
import type { OsmatProductStore } from '../src/types/product';

const BASE_21_ANDROID_TOOLS: CompiledPromptToolDescriptor[] = [
  { name: 'tool_search', description: 'Activate installed tools by keywords, select:name1,name2, or * for all.' },
  { name: 'context_checkpoint', description: 'Inspect context and cache, recall original messages, or compact after this batch.' },
  { name: 'list_files', description: 'List files and directories inside workspace.' },
  { name: 'read_file', description: 'Read a UTF-8 text file inside workspace.' },
  { name: 'write_file', description: 'Atomically write a UTF-8 text file inside workspace.' },
  { name: 'edit_file', description: 'Replace an exact substring inside a workspace text file.' },
  { name: 'delete_file', description: 'Delete a single file inside workspace.' },
  { name: 'grep_search', description: 'Search non-binary workspace text files by regex or substring.' },
  { name: 'web_fetch', description: 'Fetch a public HTTP/HTTPS webpage or text document.' },
  { name: 'web_search', description: 'Search the public web and return concise results.' },
  { name: 'skill_view', description: 'List installed on-device skills or load a skill.' },
  { name: 'android_notifications_read', description: 'Read recent local-only Android notifications.' },
  { name: 'phone_assist_read', description: 'Read foreground text snapshot without Shizuku.' },
  { name: 'exec_shell', description: 'Execute a command in built-in POSIX or Shizuku shell.' },
  { name: 'termux_exec', description: 'Execute a bash command inside built-in Termux.' },
  { name: 'phone_screen_launch', description: 'Launch an Android app by package name or label.' },
  { name: 'phone_screen_observe', description: 'Observe foreground Android UI elements.' },
  { name: 'phone_screen_act', description: 'Execute UI actions on foreground Android screen.' },
  { name: 'android_media_control', description: 'Read or control Android media playback.' },
  { name: 'memory_manage', description: 'Read or update persistent on-device MEMORY.md or USER.md.' },
  { name: 'todo_write', description: 'Publish or update the structured task checklist.' },
];

const CORE_10_ACTIVE_TOOLS = [
  'tool_search',
  'context_checkpoint',
  'read_file',
  'write_file',
  'edit_file',
  'exec_shell',
  'phone_screen_launch',
  'phone_screen_observe',
  'phone_screen_act',
  'memory_manage',
];

const DEFERRED_11_BASE_TOOLS = BASE_21_ANDROID_TOOLS
  .map((t) => t.name)
  .filter((name) => !CORE_10_ACTIVE_TOOLS.includes(name));

const EMPTY_MEMORY: DeclarativeMemoryState = {
  memoryEntries: [],
  userEntries: [],
  memoryChars: 0,
  memoryLimit: 2200,
  userChars: 0,
  userLimit: 1375,
  updatedAt: '2026-12-26T00:00:00Z',
};

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function makeCompileParams(overrides: Partial<Parameters<typeof compileProductPrompt>[0]> = {}) {
  return {
    sessionId: 'sess_android_live_1',
    modelId: 'cloud/group/codex-business-fast',
    harnessMode: 'pi-sovereign' as const,
    executionPlane: 'phone-direct-api' as const,
    startInstruction: '',
    memory: EMPTY_MEMORY,
    skills: [],
    hostCapabilities: {
      platform: 'android' as const,
      workspaceRoot: '/data/user/0/dev.tanner.osmat/files/workspace',
    },
    models: [],
    ...overrides,
  };
}

function makeAndroidStore(compiledPrompt: CompiledSystemPrompt | null): OsmatProductStore {
  return {
    bootstrapped: true,
    connectionMode: 'android-standalone',
    gatewayBaseUrl: 'http://127.0.0.1:4391',
    hostCapabilities: {
      platform: 'android',
      workspaceRoot: '/data/user/0/dev.tanner.osmat/files/workspace',
      terminalEngine: 'posix',
    },
    models: [],
    selectedModelId: 'cloud/group/codex-business-fast',
    sessions: [],
    activeSession: null,
    activeSessionId: 'sess_android_live_1',
    compiledPrompt,
    memory: EMPTY_MEMORY,
    skills: [],
    commands: [],
    settings: { ...DEFAULT_PRODUCT_SETTINGS },
    refreshCompiledPrompt: vi.fn(async () => {}),
    refreshBootstrap: vi.fn(async () => {}),
    pushToast: vi.fn(),
  } as unknown as OsmatProductStore;
}

describe('Android live tool catalog hydration and Tools tab rendering', () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    resetActiveConnectionInfo();
    resetAndroidLoopbackTokenCacheForTest();
    (globalThis as { window?: unknown }).window = originalWindow;
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('hydrates live /v1/tools in android-standalone mode and degrades per request without permanent disablement', async () => {
    (globalThis as { window?: unknown }).window = {
      location: { hostname: '127.0.0.1', protocol: 'http:', port: '4391', pathname: '/', search: '', hash: '' },
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      OsmatAndroidBridge: { getLoopbackToken: () => 'tok_live_tools' },
    };
    setActiveConnectionInfo({
      mode: 'android-standalone',
      hubOrigin: 'http://127.0.0.1:4391',
      androidOrigin: 'http://127.0.0.1:4391',
    });

    const requestedUrls: string[] = [];
    let attempt = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      requestedUrls.push(url);
      attempt += 1;
      if (attempt === 1) {
        // Simulate older loopback build returning 404 on first request
        return makeJsonResponse({ ok: false, error: 'not_found' }, 404);
      }
      return makeJsonResponse({
        ok: true,
        harnessMode: 'pi-sovereign',
        registeredTools: BASE_21_ANDROID_TOOLS,
        activeToolNames: CORE_10_ACTIVE_TOOLS,
        deferredToolNames: DEFERRED_11_BASE_TOOLS,
      });
    }) as typeof fetch;

    // 1. First request degrades cleanly when /v1/tools returns 404
    const degraded = await compileProductPrompt(makeCompileParams());
    expect(degraded).not.toBeNull();
    expect(degraded?.registeredTools).toBeUndefined();
    expect(requestedUrls[0]).toBe('http://127.0.0.1:4391/v1/tools?sessionId=sess_android_live_1&harnessMode=pi-sovereign');

    // 2. Subsequent request still queries /v1/tools (no permanent disablement) and hydrates live catalog
    const hydrated = await compileProductPrompt(makeCompileParams({ invalidate: true }));
    expect(hydrated?.registeredTools).toHaveLength(21);
    expect(hydrated?.activeToolNames).toEqual(CORE_10_ACTIVE_TOOLS);
    expect(hydrated?.deferredToolNames).toEqual(DEFERRED_11_BASE_TOOLS);
    expect(requestedUrls).toHaveLength(2);
  });

  it('renders live Android registered, active, and deferred counts/badges while hiding disabled integrations', () => {
    const livePrompt: CompiledSystemPrompt = {
      layers: [],
      combinedText: '',
      systemBlocks: [],
      totalTokens: 100,
      stablePrefixHash: 'hash_live_1',
      cachePrefixPreserved: true,
      compiledAt: '2026-12-26T00:00:00Z',
      activeSkillIds: [],
      registeredTools: BASE_21_ANDROID_TOOLS,
      activeToolNames: [...CORE_10_ACTIVE_TOOLS, 'grep_search'],
      deferredToolNames: DEFERRED_11_BASE_TOOLS.filter((name) => name !== 'grep_search'),
    };

    const htmlZh = renderToStaticMarkup(
      createElement(I18nProvider, {
        locale: 'zh',
        setLocale: () => {},
        children: createElement(PromptSkillsMemoryPage, {
          store: makeAndroidStore(livePrompt),
          isMobile: true,
          initialTab: 'tools',
        }),
      }),
    );

    expect(htmlZh).toContain('已注册工具集（共 21 项）');
    expect(htmlZh).toContain('当前分层已启用 11 项');
    expect(htmlZh).toContain('按需加载 10 项');
    expect(htmlZh).toContain('tool_search');
    expect(htmlZh).toContain('context_checkpoint');
    expect(htmlZh).toContain('已启用');
    expect(htmlZh).toContain('按需加载');
    // Disabled integrations must not appear
    expect(htmlZh).not.toContain('magpie_mcp');
    expect(htmlZh).not.toContain('dovet_deliver');
    expect(htmlZh).not.toContain('pc_control');
    expect(htmlZh).not.toContain('pc_list_devices');

    const htmlEn = renderToStaticMarkup(
      createElement(I18nProvider, {
        locale: 'en',
        setLocale: () => {},
        children: createElement(PromptSkillsMemoryPage, {
          store: makeAndroidStore(livePrompt),
          isMobile: true,
          initialTab: 'tools',
        }),
      }),
    );
    expect(htmlEn).toContain('Registered Tools (21)');
    expect(htmlEn).toContain('11 active');
    expect(htmlEn).toContain('10 deferred');
  });
});
