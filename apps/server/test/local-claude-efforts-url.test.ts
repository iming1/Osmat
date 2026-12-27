/**
 * Regression tests for shared `/v1`-stripping URL normalization between
 * `resolveEffectiveUpstreamBase` and `withLocalClaudeEfforts`.
 * Author: Tanner
 */
import { afterEach, describe, expect, it } from 'vitest';
import { withLocalClaudeEfforts } from '../src/local-runner-models.js';
import { normalizeUpstreamBaseUrl, resolveEffectiveUpstreamBase } from '../src/magpie-model-discovery.js';

describe('local Claude Code efforts /v1 URL normalization', () => {
  const savedEnv = {
    OSMAT_MAGPIE_URL: process.env.OSMAT_MAGPIE_URL,
    MAGPIE_BASE_URL: process.env.MAGPIE_BASE_URL,
    MAGPIE_URL: process.env.MAGPIE_URL,
  };

  afterEach(() => {
    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  });

  it('normalizes trailing slashes and /v1 endpoint suffixes without reading process.env', () => {
    process.env.OSMAT_MAGPIE_URL = 'http://127.0.0.1:3425';
    process.env.MAGPIE_BASE_URL = 'http://127.0.0.1:3425';

    expect(normalizeUpstreamBaseUrl('')).toBe('');
    expect(normalizeUpstreamBaseUrl('   ')).toBe('');
    expect(normalizeUpstreamBaseUrl('http://127.0.0.1:3425/v1')).toBe('http://127.0.0.1:3425');
    expect(normalizeUpstreamBaseUrl('http://127.0.0.1:3425/v1/')).toBe('http://127.0.0.1:3425');
    expect(normalizeUpstreamBaseUrl('http://127.0.0.1:3425/v1/messages')).toBe('http://127.0.0.1:3425');
    expect(normalizeUpstreamBaseUrl('https://gw.example.com/openai/v1/models')).toBe('https://gw.example.com/openai');
    expect(normalizeUpstreamBaseUrl('https://generativelanguage.googleapis.com/v1beta/models'))
      .toBe('https://generativelanguage.googleapis.com/v1beta');
  });

  it('populates supported_reasoning_levels when ANTHROPIC_BASE_URL ends in /v1', () => {
    const upstreamBase = resolveEffectiveUpstreamBase('http://127.0.0.1:3425/v1');
    expect(upstreamBase).toBe('http://127.0.0.1:3425');

    const response = {
      hello: {
        models: {
          agents: {
            claude_code: [{ id: 'claude-sonnet-4-6' }],
          },
        },
      },
    };
    const live = [
      { id: 'claude-sonnet-4-6', supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh'] },
    ];

    for (const anthropicUrl of [
      'http://127.0.0.1:3425/v1',
      'http://127.0.0.1:3425/v1/',
      'http://127.0.0.1:3425/v1/messages',
    ]) {
      const settings = {
        model: 'claude-sonnet-4-6',
        env: {
          ANTHROPIC_BASE_URL: anthropicUrl,
          CLAUDE_CODE_MODEL_CAPABILITIES: 'claude-sonnet-4-6=effort,max_effort',
        },
      };
      const enriched = withLocalClaudeEfforts(response, settings, upstreamBase, live);
      expect(enriched).toEqual({
        hello: {
          models: {
            agents: {
              claude_code: [
                {
                  id: 'claude-sonnet-4-6',
                  is_default: true,
                  supported_reasoning_levels: ['low', 'medium', 'high', 'max'],
                },
              ],
            },
          },
        },
      });
    }
  });

  it('does not fall back to environment variables when ANTHROPIC_BASE_URL is empty', () => {
    process.env.OSMAT_MAGPIE_URL = 'http://127.0.0.1:3425';
    process.env.MAGPIE_BASE_URL = 'http://127.0.0.1:3425';

    const response = {
      hello: {
        models: {
          agents: {
            claude_code: [{ id: 'claude-sonnet-4-6' }],
          },
        },
      },
    };
    const live = [{ id: 'claude-sonnet-4-6', supported_reasoning_levels: ['low', 'high'] }];
    const settings = {
      env: {
        ANTHROPIC_BASE_URL: '',
        CLAUDE_CODE_MODEL_CAPABILITIES: 'claude-sonnet-4-6=effort',
      },
    };

    expect(withLocalClaudeEfforts(response, settings, 'http://127.0.0.1:3425', live)).toBe(response);
  });

  it('keeps response untouched when normalized ANTHROPIC_BASE_URL differs from upstreamBase', () => {
    const response = {
      hello: {
        models: {
          agents: {
            claude_code: [{ id: 'claude-sonnet-4-6' }],
          },
        },
      },
    };
    const live = [{ id: 'claude-sonnet-4-6', supported_reasoning_levels: ['low', 'high'] }];
    const settings = {
      env: {
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:9999/v1',
        CLAUDE_CODE_MODEL_CAPABILITIES: 'claude-sonnet-4-6=effort',
      },
    };

    expect(withLocalClaudeEfforts(response, settings, 'http://127.0.0.1:3425/v1', live)).toBe(response);
  });
});
