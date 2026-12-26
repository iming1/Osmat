import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ProductStore } from '../src/product-store.js';

describe('ProductStore promptSnippets persistence', () => {
  it('normalizes and persists promptSnippets across store reload', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'osmat-prompt-snippets-'));
    try {
      const store1 = new ProductStore({ dataDir: dir });
      expect(store1.getPublicSettings().promptSnippets).toEqual([]);

      store1.updateSettings({
        promptSnippets: [
          {
            id: 'ps_b',
            title: 'Second',
            description: 'Desc B',
            body: 'Check {{branch=main}}',
            agentIds: ['codex', 'codex'],
            order: 5,
            updatedAt: '2026-12-26T00:00:00.000Z',
          },
          {
            id: 'ps_a',
            title: 'First',
            description: 'Desc A',
            body: 'Review ${focus}',
            agentIds: [],
            order: 1,
            updatedAt: '2026-12-26T00:00:00.000Z',
          },
        ],
      });
      await store1.flush();
      store1.close();

      const store2 = new ProductStore({ dataDir: dir });
      const loaded = store2.getPublicSettings().promptSnippets;
      expect(loaded).toEqual([
        {
          id: 'ps_a',
          title: 'First',
          description: 'Desc A',
          body: 'Review ${focus}',
          agentIds: [],
          order: 0,
          updatedAt: '2026-12-26T00:00:00.000Z',
        },
        {
          id: 'ps_b',
          title: 'Second',
          description: 'Desc B',
          body: 'Check {{branch=main}}',
          agentIds: ['codex'],
          order: 1,
          updatedAt: '2026-12-26T00:00:00.000Z',
        },
      ]);
      store2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
