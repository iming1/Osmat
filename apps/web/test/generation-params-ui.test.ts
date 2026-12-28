/**
 * UI behavior tests for `GenerationParamsFields`:
 * - Toggle switches enable/disable parameters and omit disabled fields from payload
 * - Slider and numeric inputs update typed `ModelGenerationParams`
 * - Reasoning lock disables sampling controls and shows concise note while keeping maxOutputTokens editable
 * Author: Tanner
 */
import type { ReactElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { ModelGenerationParams } from '@osmat/protocol';

type HookHarness = {
  cursor: number;
  states: unknown[];
};

let activeHarness: HookHarness | null = null;

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useId: () => 'test-id',
    useEffect: () => {},
    useState: <T,>(initial: T | (() => T)) => {
      const h = activeHarness;
      if (!h) return actual.useState(initial);
      const idx = h.cursor++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setState] as const;
    },
  };
});

vi.mock('../src/i18n/messages', () => ({
  useI18n: () => ({ locale: 'en' }),
}));

vi.mock('../src/components/DetailHelpTip', () => ({
  DetailHelpToggletip: () => null,
}));

function collectElements(node: unknown, out: ReactElement[] = []): ReactElement[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectElements(item, out);
    return out;
  }
  const el = node as ReactElement<{ children?: unknown }>;
  if ('type' in el && 'props' in el) {
    out.push(el);
    if (el.props?.children !== undefined) collectElements(el.props.children, out);
  }
  return out;
}

describe('GenerationParamsFields UI component', () => {
  it('toggles parameters on/off and omits disabled fields from emitted params', async () => {
    const { GenerationParamsFields } = await import('../src/components/GenerationParamsFields');
    const emitted: Array<ModelGenerationParams | undefined> = [];

    const render = (value?: ModelGenerationParams) => {
      activeHarness = { cursor: 0, states: [] };
      const tree = GenerationParamsFields({
        value,
        fallbackParams: { temperature: 0.5 },
        modelMaxOutputTokens: 8192,
        onChange: (next) => emitted.push(next),
        variant: 'composer',
      });
      activeHarness = null;
      return collectElements(tree);
    };

    // Initially all toggles off -> no sliders or number input rendered
    const initialEls = render(undefined);
    const switches = initialEls.filter((el) => el.type === 'button' && (el.props as { role?: string }).role === 'switch');
    expect(switches).toHaveLength(3);
    expect(initialEls.filter((el) => el.type === 'input')).toHaveLength(0);

    // Toggle Temperature ON -> inherits fallbackParams.temperature (0.5)
    (switches[0]!.props as { onClick: () => void }).onClick();
    expect(emitted.at(-1)).toEqual({ temperature: 0.5 });

    // Render with temperature enabled -> slider appears and updates value
    const enabledEls = render({ temperature: 0.5 });
    const tempSlider = enabledEls.find((el) => el.type === 'input' && (el.props as { type?: string }).type === 'range');
    expect(tempSlider).toBeDefined();
    (tempSlider!.props as { onChange: (e: { target: { value: string } }) => void }).onChange({ target: { value: '1.2' } });
    expect(emitted.at(-1)).toEqual({ temperature: 1.2 });

    // Toggle Temperature OFF -> emits undefined (field omitted)
    const enabledSwitches = enabledEls.filter((el) => el.type === 'button' && (el.props as { role?: string }).role === 'switch');
    (enabledSwitches[0]!.props as { onClick: () => void }).onClick();
    expect(emitted.at(-1)).toBeUndefined();
  });

  it('locks sampling switches and renders concise note when reasoning mode is active while keeping maxOutputTokens editable', async () => {
    const { GenerationParamsFields } = await import('../src/components/GenerationParamsFields');
    const emitted: Array<ModelGenerationParams | undefined> = [];

    activeHarness = { cursor: 0, states: [] };
    const tree = GenerationParamsFields({
      value: { temperature: 0.7 },
      modelMaxOutputTokens: 16384,
      samplingLockedReason: 'anthropic_thinking',
      onChange: (next) => emitted.push(next),
      variant: 'composer',
    });
    activeHarness = null;

    const els = collectElements(tree);
    const note = els.find((el) => (el.props as { role?: string }).role === 'note');
    expect(note).toBeDefined();
    expect(String((note!.props as { children?: unknown }).children)).toContain('Extended thinking');

    const switches = els.filter((el) => el.type === 'button' && (el.props as { role?: string }).role === 'switch');
    expect((switches[0]!.props as { disabled?: boolean }).disabled).toBe(true);
    expect((switches[1]!.props as { disabled?: boolean }).disabled).toBe(true);
    expect((switches[2]!.props as { disabled?: boolean }).disabled).toBe(false);

    // Max output tokens toggle still works while sampling is locked
    (switches[2]!.props as { onClick: () => void }).onClick();
    expect(emitted.at(-1)).toEqual({ temperature: 0.7, maxOutputTokens: 4096 });
  });
});
