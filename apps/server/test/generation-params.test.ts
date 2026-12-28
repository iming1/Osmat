/**
 * Server-side tests for ModelGenerationParams persistence (profile + session SQLite/JSON),
 * precedence resolution (session override > active profile default > omitted provider default),
 * and HTTP 400 validation rejection on invalid bounds.
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer } from '../src/index.js';
import { resolveRunGenerationParams } from '../src/generation-params-helpers.js';

describe('Server generationParams persistence, precedence & validation', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  it('resolves precedence: session override > active profile default > omitted', () => {
    expect(resolveRunGenerationParams({})).toBeUndefined();

    const profiles = [
      { id: 'prof-1', generationParams: { temperature: 0.7, topP: 0.9, maxOutputTokens: 4096 } },
    ];
    expect(
      resolveRunGenerationParams({
        modelProfiles: profiles,
        activeModelProfileId: 'prof-1',
      }),
    ).toEqual({ temperature: 0.7, topP: 0.9, maxOutputTokens: 4096 });

    expect(
      resolveRunGenerationParams({
        sessionParams: { temperature: 0.2 },
        modelProfiles: profiles,
        activeModelProfileId: 'prof-1',
      }),
    ).toEqual({ temperature: 0.2, topP: 0.9, maxOutputTokens: 4096 });

    expect(
      resolveRunGenerationParams({
        hasExplicitRequestParams: true,
        requestParams: { maxOutputTokens: 1024 },
        sessionParams: { temperature: 0.2 },
        modelProfiles: profiles,
        activeModelProfileId: 'prof-1',
      }),
    ).toEqual({ temperature: 0.7, topP: 0.9, maxOutputTokens: 1024 });
  });

  it('persists profile and session generationParams across server reload and rejects out-of-range values with HTTP 400', async () => {
    const dataDir = makeTempDir('osmat-gp-data-');
    const wsDir = makeTempDir('osmat-gp-ws-');

    const fakeFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ data: [{ id: 'gpt-4o', owned_by: 'openai' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });

    const srv1 = createOsmatServer({
      workspaceRoot: wsDir,
      dataDir,
      autoStartRunner: false,
      skipAdbProbe: true,
      fetchImpl: fakeFetch,
    });
    try {
      const { url: base } = await srv1.start(0, '127.0.0.1');

      // 1. Invalid profile generationParams -> HTTP 400
      const badProfileRes = await fetch(`${base}/v1/product/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          modelProfiles: [
            {
              id: 'prof-1',
              name: 'OpenAI',
              presetId: 'openai',
              baseUrl: 'https://api.openai.com',
              defaultModelId: 'gpt-4o',
              generationParams: { temperature: 3.5 },
            },
          ],
          activeModelProfileId: 'prof-1',
        }),
      });
      expect(badProfileRes.status).toBe(400);

      // 2. Valid profile generationParams -> persisted
      const okProfileRes = await fetch(`${base}/v1/product/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          modelProfiles: [
            {
              id: 'prof-1',
              name: 'OpenAI',
              presetId: 'openai',
              baseUrl: 'https://api.openai.com',
              defaultModelId: 'gpt-4o',
              generationParams: { temperature: 0.6, topP: 0.9, maxOutputTokens: 2048 },
            },
          ],
          activeModelProfileId: 'prof-1',
        }),
      });
      expect(okProfileRes.status).toBe(200);
      const savedSettings = (await okProfileRes.json()) as {
        settings: { modelProfiles?: Array<{ id: string; generationParams?: Record<string, number> }> };
      };
      expect(savedSettings.settings.modelProfiles?.[0]?.generationParams).toEqual({
        temperature: 0.6,
        topP: 0.9,
        maxOutputTokens: 2048,
      });

      // 3. Invalid session generationParams -> HTTP 400
      const badSessRes = await fetch(`${base}/v1/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Bad Session', generationParams: { topP: 1.5 } }),
      });
      expect(badSessRes.status).toBe(400);

      // 4. Valid session creation & PATCH update
      const createRes = await fetch(`${base}/v1/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'GP Session', generationParams: { temperature: 0.2 } }),
      });
      expect(createRes.status).toBe(200);
      const created = (await createRes.json()) as { session: { sessionId: string; generationParams?: Record<string, number> } };
      expect(created.session.generationParams).toEqual({ temperature: 0.2 });

      // Invalid PATCH -> HTTP 400
      const badPatchRes = await fetch(`${base}/v1/sessions/${created.session.sessionId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ generationParams: { maxOutputTokens: -10 } }),
      });
      expect(badPatchRes.status).toBe(400);

      // Valid PATCH
      const patchRes = await fetch(`${base}/v1/sessions/${created.session.sessionId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ generationParams: { temperature: 0.3, maxOutputTokens: 1024 } }),
      });
      expect(patchRes.status).toBe(200);
      const patched = (await patchRes.json()) as { session: { generationParams?: Record<string, number> } };
      expect(patched.session.generationParams).toEqual({ temperature: 0.3, maxOutputTokens: 1024 });

      // Invalid /v1/runs/stream generationParams -> HTTP 400
      const badRunRes = await fetch(`${base}/v1/runs/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: created.session.sessionId,
          prompt: 'hello',
          generationParams: { temperature: -1 },
        }),
      });
      expect(badRunRes.status).toBe(400);
    } finally {
      await srv1.shutdown();
    }

    // 5. Reload server on same dataDir and verify SQLite/JSON persistence survived restart
    const srv2 = createOsmatServer({
      workspaceRoot: wsDir,
      dataDir,
      autoStartRunner: false,
      skipAdbProbe: true,
      fetchImpl: fakeFetch,
    });
    try {
      const { url: base2 } = await srv2.start(0, '127.0.0.1');
      const bootRes = await fetch(`${base2}/v1/product/bootstrap`);
      expect(bootRes.status).toBe(200);
      const boot = (await bootRes.json()) as {
        settings: { modelProfiles?: Array<{ id: string; generationParams?: Record<string, number> }> };
        sessions: Array<{ title: string; generationParams?: Record<string, number> }>;
      };
      expect(boot.settings.modelProfiles?.[0]?.generationParams).toEqual({
        temperature: 0.6,
        topP: 0.9,
        maxOutputTokens: 2048,
      });
      const restoredSession = boot.sessions.find((s) => s.title === 'GP Session');
      expect(restoredSession?.generationParams).toEqual({ temperature: 0.3, maxOutputTokens: 1024 });
    } finally {
      await srv2.shutdown();
    }
  });
});
