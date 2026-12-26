/**
 * Universal clipboard copy utility (`clipboardCopy.ts`).
 * Extracted from `MarkdownCodeAndBlocks.tsx` so `sessionExport.ts` and other non-Markdown callers
 * do not statically pull Markdown/diff preview modules into the `App` chunk.
 * Author: Tanner
 */
import { triggerTactileFeedback } from './interactionPhysics';

interface AndroidClipboardWindow {
  OsmatAndroidBridge?: {
    copyToClipboard?: (label: string, text: string) => boolean;
    performHaptic?: (kind: string) => void;
  };
}

export async function copyTextUniversal(text: string, label = 'Osmat'): Promise<boolean> {
  if (!text) return false;
  try {
    const bridge = (window as unknown as AndroidClipboardWindow).OsmatAndroidBridge;
    if (bridge?.copyToClipboard && bridge.copyToClipboard(label, text)) {
      triggerTactileFeedback('confirm');
      return true;
    }
  } catch { /* fall through */ }
  try {
    await navigator.clipboard.writeText(text);
    triggerTactileFeedback('confirm');
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      if (ok) triggerTactileFeedback('confirm');
      return ok;
    } catch {
      return false;
    }
  }
}
