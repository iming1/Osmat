/**
 * Osmat — Unit tests for shared model provider profile helpers (`model-provider-profile.ts`).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import {
  MAX_MODEL_PROFILES,
  MIGRATED_PROFILE_ID,
  MODEL_PROVIDER_PRESET_IDS,
  MODEL_PROVIDER_PRESET_LABELS,
  defaultModelProviderProfileName,
  extractValidProfileOrigin,
  hasSameProfileOrigin,
  inferPresetIdFromBaseUrl,
  isModelProviderPresetId,
} from '../src/model-provider-profile.js';

describe('@osmat/protocol model-provider-profile helpers', () => {
  it('exports stable preset IDs, labels, and profile constants', () => {
    expect(MODEL_PROVIDER_PRESET_IDS).toEqual([
      'openai',
      'anthropic',
      'gemini',
      'deepseek',
      'openrouter',
      'ollama',
      'lmstudio',
      'custom',
    ]);
    expect(MIGRATED_PROFILE_ID).toBe('profile_migrated_default');
    expect(MAX_MODEL_PROFILES).toBe(32);

    for (const id of MODEL_PROVIDER_PRESET_IDS) {
      expect(isModelProviderPresetId(id)).toBe(true);
      if (id !== 'custom') {
        expect(MODEL_PROVIDER_PRESET_LABELS[id]).toBeTruthy();
      }
    }
    expect(isModelProviderPresetId('OpenAI')).toBe(false);
    expect(isModelProviderPresetId('unknown')).toBe(false);
    expect(isModelProviderPresetId(null)).toBe(false);
    expect(isModelProviderPresetId(undefined)).toBe(false);
    expect(isModelProviderPresetId(42)).toBe(false);
  });

  it('enforces fail-closed HTTP/HTTPS origin extraction and comparison', () => {
    expect(extractValidProfileOrigin(undefined)).toBe('');
    expect(extractValidProfileOrigin('')).toBe('');
    expect(extractValidProfileOrigin('   \r\n  ')).toBe('');
    expect(extractValidProfileOrigin('not-a-url')).toBe('');
    expect(extractValidProfileOrigin('api.openai.com/v1')).toBe('');
    expect(extractValidProfileOrigin('file:///etc/passwd')).toBe('');
    expect(extractValidProfileOrigin('ftp://api.example.test/v1')).toBe('');
    expect(extractValidProfileOrigin('javascript:alert(1)')).toBe('');
    expect(extractValidProfileOrigin('data:text/plain;base64,SGVsbG8=')).toBe('');

    expect(extractValidProfileOrigin('https://API.Example.TEST/v1/models')).toBe('https://api.example.test');
    expect(extractValidProfileOrigin('http://127.0.0.1:11434/v1')).toBe('http://127.0.0.1:11434');
    expect(extractValidProfileOrigin('  https://api.openai.com\r\n/v1  ')).toBe('https://api.openai.com');

    expect(hasSameProfileOrigin('https://api.example.test/v1', 'HTTPS://API.EXAMPLE.TEST/v2')).toBe(true);
    expect(hasSameProfileOrigin('https://api.example.test:443/v1', 'https://api.example.test/v2')).toBe(true);
    expect(hasSameProfileOrigin('http://api.example.test/v1', 'https://api.example.test/v1')).toBe(false);
    expect(hasSameProfileOrigin('https://api.example.test:8443/v1', 'https://api.example.test/v1')).toBe(false);
    expect(hasSameProfileOrigin('', 'https://api.example.test/v1')).toBe(false);
    expect(hasSameProfileOrigin('not-a-url', 'not-a-url')).toBe(false);
    expect(hasSameProfileOrigin(undefined, undefined)).toBe(false);
  });

  it('infers built-in presets by host, subdomain, and local port with custom fallback', () => {
    expect(inferPresetIdFromBaseUrl('https://api.openai.com/v1')).toBe('openai');
    expect(inferPresetIdFromBaseUrl('https://proxy.openai.com/v1')).toBe('openai');
    expect(inferPresetIdFromBaseUrl('api.openai.com')).toBe('openai');
    expect(inferPresetIdFromBaseUrl('https://api.anthropic.com/v1')).toBe('anthropic');
    expect(inferPresetIdFromBaseUrl('https://edge.anthropic.com')).toBe('anthropic');
    expect(inferPresetIdFromBaseUrl('https://generativelanguage.googleapis.com/v1beta/openai')).toBe('gemini');
    expect(inferPresetIdFromBaseUrl('https://api.deepseek.com/v1')).toBe('deepseek');
    expect(inferPresetIdFromBaseUrl('https://cn.deepseek.com')).toBe('deepseek');
    expect(inferPresetIdFromBaseUrl('https://openrouter.ai/api/v1')).toBe('openrouter');
    expect(inferPresetIdFromBaseUrl('https://eu.openrouter.ai/api/v1')).toBe('openrouter');
    expect(inferPresetIdFromBaseUrl('http://127.0.0.1:11434/v1')).toBe('ollama');
    expect(inferPresetIdFromBaseUrl('https://ollama.internal.example/v1')).toBe('ollama');
    expect(inferPresetIdFromBaseUrl('http://localhost:1234')).toBe('lmstudio');
    expect(inferPresetIdFromBaseUrl('https://lmstudio.local.example')).toBe('lmstudio');
    expect(inferPresetIdFromBaseUrl('https://relay.example.com/v1')).toBe('custom');
    expect(inferPresetIdFromBaseUrl('')).toBe('custom');
    expect(inferPresetIdFromBaseUrl('   ')).toBe('custom');
    expect(inferPresetIdFromBaseUrl('://malformed')).toBe('custom');
  });

  it('resolves default profile names for presets, custom hosts, and malformed fallbacks', () => {
    expect(defaultModelProviderProfileName('openai', '')).toBe('OpenAI');
    expect(defaultModelProviderProfileName('anthropic', 'https://relay.example.com')).toBe('Anthropic');
    expect(defaultModelProviderProfileName('gemini', '')).toBe('Gemini');
    expect(defaultModelProviderProfileName('deepseek', '')).toBe('DeepSeek');
    expect(defaultModelProviderProfileName('openrouter', '')).toBe('OpenRouter');
    expect(defaultModelProviderProfileName('ollama', '')).toBe('Ollama');
    expect(defaultModelProviderProfileName('lmstudio', '')).toBe('LM Studio');

    expect(defaultModelProviderProfileName('custom', 'https://relay.example.com:8443/v1')).toBe('relay.example.com:8443');
    expect(defaultModelProviderProfileName('custom', 'relay.example.com/v1')).toBe('relay.example.com');
    expect(defaultModelProviderProfileName('custom', '')).toBe('Custom Provider');
    expect(defaultModelProviderProfileName('custom', '://bad url')).toBe('Custom Provider');
    expect(defaultModelProviderProfileName('unknown', 'https://gateway.example.test/v1')).toBe('gateway.example.test');
    expect(defaultModelProviderProfileName('custom', '', '自定义接口')).toBe('自定义接口');
  });
});
