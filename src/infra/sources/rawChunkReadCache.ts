import type { IReadable } from "@mcap/core";
import { pinTransferableBuffer } from "@/infra/workers/transferables";

const DEFAULT_MAX_CACHE_BYTES = 24 * 1024 * 1024;
const MAX_SINGLE_ENTRY_SHARE = 0.5;

export interface CachedRawReadableOptions {
  /** Maximum total bytes retained across cached raw reads (default 24 MiB). */
  maxBytes?: number;
}

/**
 * Bounded LRU + in-flight coalescing read cache for `IReadable.read(offset, length)`.
 *
 * Complements `decompressedChunkCache`: uncompressed MCAP chunks bypass
 * decompression handlers completely, so concurrent multi-topic backfill lanes
 * or overlapping iterators otherwise re-read the exact same chunk from
 * `BlobReadable` or `RemoteRangeFile` up to N times. Coalescing identical
 * in-flight `(offset, length)` reads and pinning cached buffers via
 * `pinTransferableBuffer` eliminates duplicate I/O while keeping memory bounded
 * and cached ArrayBuffers safe from Transferable detachment.
 */
interface CacheEntry {
  bytes: Uint8Array;
  byteLength: number;
}

export function createCachedRawReadable(
  base: IReadable,
  options: CachedRawReadableOptions = {},
): IReadable {
  const maxBytes = Math.max(1024 * 1024, options.maxBytes ?? DEFAULT_MAX_CACHE_BYTES);
  const maxEntryBytes = Math.floor(maxBytes * MAX_SINGLE_ENTRY_SHARE);
  const cache = new Map<string, CacheEntry>();
  const inFlight = new Map<string, Promise<Uint8Array>>();
  let totalBytes = 0;

  return {
    size: () => base.size(),
    read: async (offset: bigint, length: bigint): Promise<Uint8Array> => {
      const byteLength = Number(length);
      if (byteLength <= 0 || byteLength > maxEntryBytes) {
        return await base.read(offset, length);
      }

      const key = `${offset}:${length}`;
      const cached = cache.get(key);
      if (cached && cached.bytes.buffer.byteLength > 0) {
        cache.delete(key);
        cache.set(key, cached);
        return cached.bytes;
      }
      if (cached) {
        totalBytes -= cached.byteLength;
        cache.delete(key);
      }

      const existingFlight = inFlight.get(key);
      if (existingFlight) {
        return await existingFlight;
      }

      const pending = (async (): Promise<Uint8Array> => {
        const bytes = await base.read(offset, length);
        if (bytes.byteLength > 0 && bytes.byteLength <= maxEntryBytes) {
          pinTransferableBuffer(bytes.buffer);
          const prev = cache.get(key);
          if (prev) {
            totalBytes -= prev.byteLength;
            cache.delete(key);
          }
          const entry: CacheEntry = { bytes, byteLength: bytes.byteLength };
          cache.set(key, entry);
          totalBytes += entry.byteLength;
          while (totalBytes > maxBytes) {
            const oldest = cache.entries().next();
            if (oldest.done) break;
            cache.delete(oldest.value[0]);
            totalBytes -= oldest.value[1].byteLength;
          }
        }
        return bytes;
      })();

      inFlight.set(key, pending);
      try {
        return await pending;
      } finally {
        if (inFlight.get(key) === pending) {
          inFlight.delete(key);
        }
      }
    },
  };
}
