/**
 * Regression Suite for RemoteDesktopStageBanners stacking & dismissal behavior (`remote-desktop-stage-banners.test.ts`).
 * Author: Tanner
 */
import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { RemoteDesktopStageBanners } from '../src/components/RemoteDesktopStageChrome';

function findElement(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate);
      if (found) return found;
    }
    return null;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) return el;
  const children = el.props?.children as ReactNode;
  return children ? findElement(children, predicate) : null;
}

describe('RemoteDesktopStageBanners', () => {
  it('returns null and mounts neither wrapper nor banners when both states are empty', () => {
    const onDismissInputError = vi.fn();
    const element = RemoteDesktopStageBanners({
      inputError: '',
      reconnecting: false,
      isEn: false,
      onDismissInputError,
    });
    expect(element).toBeNull();

    const html = renderToStaticMarkup(
      createElement(RemoteDesktopStageBanners, {
        inputError: '',
        reconnecting: false,
        isEn: true,
        onDismissInputError,
      }),
    );
    expect(html).toBe('');
  });

  it('stacks reconnecting status and dismissible inputError inside .rd-stage-banners with accessible roles', () => {
    const onDismissInputError = vi.fn();
    const htmlZh = renderToStaticMarkup(
      createElement(RemoteDesktopStageBanners, {
        inputError: '连接断开，输入是否已送达无法确认',
        reconnecting: true,
        isEn: false,
        onDismissInputError,
      }),
    );
    expect(htmlZh).toContain('<div class="rd-stage-banners">');
    expect(htmlZh).toContain('<div class="rd-input-error is-status" role="status">连接中断，正在自动重连…</div>');
    expect(htmlZh).toContain('<button type="button" class="rd-input-error" aria-live="polite">连接断开，输入是否已送达无法确认</button>');
    expect(htmlZh.indexOf('is-status')).toBeLessThan(htmlZh.indexOf('aria-live="polite"'));

    const htmlEn = renderToStaticMarkup(
      createElement(RemoteDesktopStageBanners, {
        inputError: 'Connection dropped before input was confirmed',
        reconnecting: true,
        isEn: true,
        onDismissInputError,
      }),
    );
    expect(htmlEn).toContain('Connection lost, reconnecting…');
    expect(htmlEn).toContain('Connection dropped before input was confirmed');
  });

  it('clicking inputError invokes onDismissInputError and clears only inputError while keeping reconnecting visible', () => {
    let inputError = '连接断开，输入是否已送达无法确认';
    const reconnecting = true;
    const onDismissInputError = vi.fn(() => {
      inputError = '';
    });

    const beforeTree = RemoteDesktopStageBanners({
      inputError,
      reconnecting,
      isEn: false,
      onDismissInputError,
    });
    expect(beforeTree).not.toBeNull();
    expect((beforeTree as ReactElement<Record<string, unknown>>).props.className).toBe('rd-stage-banners');

    const statusBannerBefore = findElement(
      beforeTree,
      (el) => el.type === 'div' && el.props?.role === 'status' && el.props?.className === 'rd-input-error is-status',
    );
    const errorButtonBefore = findElement(
      beforeTree,
      (el) => el.type === 'button' && el.props?.className === 'rd-input-error' && el.props?.['aria-live'] === 'polite',
    );
    expect(statusBannerBefore).not.toBeNull();
    expect(errorButtonBefore).not.toBeNull();

    (errorButtonBefore!.props.onClick as () => void)();
    expect(onDismissInputError).toHaveBeenCalledTimes(1);
    expect(inputError).toBe('');

    const afterTree = RemoteDesktopStageBanners({
      inputError,
      reconnecting,
      isEn: false,
      onDismissInputError,
    });
    expect(afterTree).not.toBeNull();
    const statusBannerAfter = findElement(
      afterTree,
      (el) => el.type === 'div' && el.props?.role === 'status' && el.props?.className === 'rd-input-error is-status',
    );
    const errorButtonAfter = findElement(
      afterTree,
      (el) => el.type === 'button' && el.props?.className === 'rd-input-error',
    );
    expect(statusBannerAfter).not.toBeNull();
    expect(errorButtonAfter).toBeNull();
  });
});
