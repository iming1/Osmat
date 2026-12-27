/**
 * Regression test for AgentHubMainStage preserving Osmat model and reasoning effort options
 * via fallbackOsmatModels when a runner omits models.agents.osmat.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AgentHubMainStage } from '../src/components/AgentHubMainStage';
import { I18nProvider } from '../src/i18n/messages';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteFold';
import type { AgentHubGlobalStore } from '../src/state/agentHubDiff';
import { rememberRemoteSession, resetRemotePreferenceStateForTest } from '../src/state/remoteSessionPreferences';

function makeRunnerWithoutOsmatModels(id = 'dev_osmat-stage'): RemoteRunnerInfo {
  return {
    id,
    online: true,
    hostGeneration: 'gen-1',
    deviceName: 'demo-pc',
    workspaces: ['ws-demospace-12345678'],
    workspaceLabels: { 'ws-demospace-12345678': 'D:/DemoSpace' },
    remoteFsSupported: true,
    connectInitialPrompt: true,
    availableAgents: [
      { id: 'codex', label: 'Codex', kind: 'native', available: true, launchable: true },
      { id: 'osmat', label: 'Osmat', kind: 'plugin', available: true, launchable: true },
    ],
    models: {
      agents: {
        codex: [{ id: 'gpt-5.4', displayName: 'GPT-5.4' }],
      },
    },
    candidates: [],
    hasFullDiscovery: true,
  };
}

function makeAgentHubStore(
  runner: RemoteRunnerInfo,
  session: RemoteSessionInfo,
  fallbackOsmatModels?: AgentHubGlobalStore['fallbackOsmatModels'],
): AgentHubGlobalStore {
  return {
    configured: true,
    browserOnline: true,
    streamState: 'connected',
    controlPhase: 'controlled',
    cmdBusy: false,
    loadingHistory: false,
    historyFailed: false,
    hasPendingOptimisticPrompt: false,
    activeRunner: runner,
    activeItems: [],
    activePlanSteps: [],
    activePendingApprovals: [],
    activePendingQuestions: [],
    runners: [runner],
    onlineRunners: [runner],
    sessions: [session],
    fallbackOsmatModels,
    queue: { items: [], attachments: [], setAttachments: () => {} },
    resolvingIds: new Set<string>(),
    pendingCountForSession: () => 0,
    refreshSnapshot: async () => {},
    refreshActiveHistory: async () => {},
    sendOptimisticPrompt: async () => true,
    sendSessionCommand: async () => true,
    resolveApproval: async () => true,
    answerQuestion: async () => true,
    retryOptimisticPrompt: async () => true,
    dismissOptimisticPrompt: () => {},
  } as unknown as AgentHubGlobalStore;
}

describe('AgentHubMainStage remote osmat fallback models', () => {
  it('keeps model and reasoning effort options for a remote osmat session when runner omits models.agents.osmat', () => {
    const storage = new Map<string, string>();
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => { storage.set(k, v); },
        removeItem: (k: string) => { storage.delete(k); },
      },
      sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      location: new URL('http://localhost/'),
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    try {
      resetRemotePreferenceStateForTest();
      const runner = makeRunnerWithoutOsmatModels();
      const session: RemoteSessionInfo = {
        runnerId: runner.id,
        hubSessionId: 'hub_osmat_1',
        title: 'Osmat Remote',
        agent: 'osmat',
        workspacePath: 'ws-demospace-12345678',
        executionState: 'idle',
        controlConnected: true,
        hostGeneration: 'gen-1',
        online: true,
      };
      rememberRemoteSession(runner.id, session.hubSessionId, {
        model: 'claude-opus-4-6',
        effort: 'high',
        permissionMode: 'auto',
      });
      const withFallback = makeAgentHubStore(runner, session, [
        { id: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', supportedEfforts: ['low', 'medium', 'high'] },
      ]);
      const htmlWithFallback = renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale: 'en', setLocale: () => {} },
          createElement(AgentHubMainStage, { agentHub: withFallback, session, isMobile: false }),
        ),
      );
      expect(htmlWithFallback).toContain('<span class="composer-model-label">Claude Opus 4.6</span>');
      expect(htmlWithFallback).toContain('class="composer-effort-label" data-level="high"');

      const withoutFallback = makeAgentHubStore(runner, session, undefined);
      const htmlWithoutFallback = renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale: 'en', setLocale: () => {} },
          createElement(AgentHubMainStage, { agentHub: withoutFallback, session, isMobile: false }),
        ),
      );
      expect(htmlWithoutFallback).toContain('<span class="composer-model-label">Default model</span>');
      expect(htmlWithoutFallback).not.toContain('class="composer-effort-label"');
    } finally {
      resetRemotePreferenceStateForTest();
      vi.unstubAllGlobals();
    }
  });
});
