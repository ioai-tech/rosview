import { describe, expect, it, vi } from 'vitest';
import { createCachedRawReadable } from './rawChunkReadCache';
import { isTransferableBufferPinned } from '@/infra/workers/transferables';

describe('createCachedRawReadable', () => {
  it('coalesces concurrent identical reads and serves subsequent reads from LRU cache with pinned buffers', async () => {
    let releaseRead!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const baseRead = vi.fn(async (offset: bigint, length: bigint) => {
      await gate;
      const out = new Uint8Array(Number(length));
      out.fill(Number(offset & 0xffn));
      return out;
    });
    const readable = createCachedRawReadable(
      { size: async () => 10_000_000n, read: baseRead },
      { maxBytes: 4 * 1024 * 1024 },
    );

    // 4 concurrent backfill lanes reading the same uncompressed chunk share 1 underlying read.
    const pending = [0, 1, 2, 3].map(() => readable.read(42n, 1024n));
    releaseRead();
    const results = await Promise.all(pending);

    expect(baseRead).toHaveBeenCalledTimes(1);
    expect(results[0]).toBe(results[1]);
    expect(isTransferableBufferPinned(results[0].buffer)).toBe(true);

    // Subsequent read hits the LRU cache without touching the underlying readable.
    const cached = await readable.read(42n, 1024n);
    expect(cached).toBe(results[0]);
    expect(baseRead).toHaveBeenCalledTimes(1);
  });

  it('evicts least-recently-used entries over budget and bypasses oversized single reads', async () => {
    const baseRead = vi.fn(async (offset: bigint, length: bigint) => {
      const out = new Uint8Array(Number(length));
      out[0] = Number(offset & 0xffn);
      return out;
    });
    const mib = 1024 * 1024;
    const readable = createCachedRawReadable(
      { size: async () => BigInt(20 * mib), read: baseRead },
      { maxBytes: 2 * mib },
    );

    await readable.read(0n, BigInt(mib));
    await readable.read(BigInt(mib), BigInt(mib));
    // Touch offset 0 so offset 1 MiB becomes LRU.
    await readable.read(0n, BigInt(mib));
    expect(baseRead).toHaveBeenCalledTimes(2);

    // Reading a third 1 MiB chunk evicts 1 MiB (LRU), keeping 0 and 2 MiB.
    await readable.read(BigInt(2 * mib), BigInt(mib));
    expect(baseRead).toHaveBeenCalledTimes(3);

    await readable.read(0n, BigInt(mib));
    expect(baseRead).toHaveBeenCalledTimes(3);
    await readable.read(BigInt(mib), BigInt(mib));
    expect(baseRead).toHaveBeenCalledTimes(4);

    // Oversized read (> 50% of 2 MiB = 1 MiB) bypasses cache without evicting entries.
    await readable.read(BigInt(5 * mib), BigInt(mib + 1));
    await readable.read(BigInt(5 * mib), BigInt(mib + 1));
    expect(baseRead).toHaveBeenCalledTimes(6);
  });

  it('does not poison the cache when an in-flight read rejects', async () => {
    let fail = true;
    const baseRead = vi.fn(async (_offset: bigint, length: bigint) => {
      if (fail) {
        fail = false;
        throw new Error('transient I/O error');
      }
      return new Uint8Array(Number(length)).fill(9);
    });
    const readable = createCachedRawReadable({ size: async () => 10_000n, read: baseRead });

    await expect(readable.read(0n, 64n)).rejects.toThrow('transient I/O error');
    const recovered = await readable.read(0n, 64n);
    expect(recovered[0]).toBe(9);
    expect(baseRead).toHaveBeenCalledTimes(2);
  });
});
