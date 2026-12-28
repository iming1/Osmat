import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getDesktopGlobalHotkey,
  setDesktopGlobalHotkey,
} from '../src/utils/tauriHostBridge';
import { eventToDesktopAccelerator } from '../src/components/DesktopHotkeySettingRow';

describe('desktop global hotkey bridge & accelerator conversion', () => {
  const originalWindow = globalThis.window;

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      Object.defineProperty(globalThis, 'window', {
        value: originalWindow,
        configurable: true,
        writable: true,
      });
    }
  });

  it('returns null / unavailable when Tauri host bridge is inactive', async () => {
    Object.defineProperty(globalThis, 'window', {
      value: {},
      configurable: true,
      writable: true,
    });

    await expect(getDesktopGlobalHotkey()).resolves.toBeNull();
    const res = await setDesktopGlobalHotkey(true, 'Alt+Space');
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe('host_unavailable');
  });

  it('invokes osmat_get_global_hotkey and osmat_set_global_hotkey via __TAURI_INTERNALS__', async () => {
    const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'osmat_get_global_hotkey') {
        return { enabled: true, accelerator: 'Alt+Space', registered: true };
      }
      if (cmd === 'osmat_set_global_hotkey') {
        if (args?.accelerator === 'Ctrl+Shift+O') {
          return {
            ok: false,
            enabled: true,
            accelerator: 'Alt+Space',
            registered: true,
            errorCode: 'hotkey_conflict',
            error: 'Already in use',
          };
        }
        return {
          ok: true,
          enabled: Boolean(args?.enabled),
          accelerator: String(args?.accelerator ?? ''),
          registered: Boolean(args?.enabled),
        };
      }
      return null;
    });

    Object.defineProperty(globalThis, 'window', {
      value: { __TAURI_INTERNALS__: { invoke } },
      configurable: true,
      writable: true,
    });

    const initial = await getDesktopGlobalHotkey();
    expect(initial).toEqual({ enabled: true, accelerator: 'Alt+Space', registered: true });

    const conflict = await setDesktopGlobalHotkey(true, 'Ctrl+Shift+O');
    expect(conflict.ok).toBe(false);
    expect(conflict.errorCode).toBe('hotkey_conflict');
    expect(conflict.accelerator).toBe('Alt+Space');

    const updated = await setDesktopGlobalHotkey(true, 'Alt+K');
    expect(updated).toEqual({
      ok: true,
      enabled: true,
      accelerator: 'Alt+K',
      registered: true,
    });
  });

  it('converts keyboard events to Windows global accelerator strings via eventToShortcutCombo', () => {
    expect(
      eventToDesktopAccelerator({
        key: ' ',
        code: 'Space',
        ctrlKey: false,
        metaKey: false,
        altKey: true,
        shiftKey: false,
      }),
    ).toBe('Alt+Space');

    expect(
      eventToDesktopAccelerator({
        key: 'o',
        code: 'KeyO',
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: true,
      }),
    ).toBe('Ctrl+Shift+O');

    expect(
      eventToDesktopAccelerator({
        key: 'k',
        code: 'KeyK',
        ctrlKey: false,
        metaKey: true,
        altKey: false,
        shiftKey: false,
      }),
    ).toBe('Win+K');

    // Bare key without modifiers is rejected.
    expect(
      eventToDesktopAccelerator({
        key: 'o',
        code: 'KeyO',
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
      }),
    ).toBeNull();
  });
});
