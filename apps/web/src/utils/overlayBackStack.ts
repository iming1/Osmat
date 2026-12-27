/**
 * Osmat — Global Overlay Back-Stack (`overlayBackStack.ts`).
 * Manages LIFO overlay dismissal handlers for Android hardware back and modal/tooltip layering.
 * Kept in `utils/` so both `useNativeModalDialog` and `Primitives.tsx` share one stack without circular imports.
 * Author: Tanner
 */
export type OverlayBackKind = 'overlay' | 'native-dialog';

interface OverlayBackEntry {
  onClose: () => void;
  kind: OverlayBackKind;
}

const overlayBackStack: OverlayBackEntry[] = [];

export function registerOverlayBackHandler(
  onClose: () => void,
  kind: OverlayBackKind = 'overlay',
): () => void {
  const entry: OverlayBackEntry = { onClose, kind };
  overlayBackStack.push(entry);
  return () => {
    const idx = overlayBackStack.lastIndexOf(entry);
    if (idx !== -1) overlayBackStack.splice(idx, 1);
  };
}

export function hasActiveOverlayBack(): boolean {
  return overlayBackStack.length > 0;
}

export function isTopOverlayNativeDialog(): boolean {
  return overlayBackStack.at(-1)?.kind === 'native-dialog';
}

export function consumeTopOverlayBack(): boolean {
  const top = overlayBackStack.at(-1);
  if (!top) return false;
  top.onClose();
  return true;
}
