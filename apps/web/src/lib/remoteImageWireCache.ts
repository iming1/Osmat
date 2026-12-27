/**
 * Osmat — WeakMap Wire-Image Cache for Native Timeline Entries (`remoteImageWireCache.ts`).
 * Preserves stable `MessageImage[]` references per `entry.images` array so `memo(RemoteMessageImages)`
 * skips re-rendering during streaming deltas and unrelated entry appends.
 * Author: Tanner
 */
import type { SessionTreeEntry } from '@osmat/protocol';
import type { MessageImage } from './agenthubRemoteClient';

type EntryImages = NonNullable<SessionTreeEntry['images']>;

const wireImagesCache = new WeakMap<EntryImages, readonly MessageImage[]>();

export function toCachedWireImages(images?: EntryImages): readonly MessageImage[] | undefined {
  if (!images || images.length === 0) return undefined;
  const cached = wireImagesCache.get(images);
  if (cached) return cached;
  const mapped: readonly MessageImage[] = images.map((img) => ({
    media_type: img.mediaType,
    data: img.dataBase64,
    name: img.name,
  }));
  wireImagesCache.set(images, mapped);
  return mapped;
}
