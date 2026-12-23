import { describe, expect, it, vi } from 'vitest';

// The worker module exposes itself over Comlink when loaded; a test drives the class directly.
vi.mock('comlink', async (importOriginal) => ({
  ...(await importOriginal<typeof import('comlink')>()),
  expose: vi.fn(),
}));

const { McapWorkerImpl } = await import('./mcap.worker');

const MIB = 1024 * 1024;
const SEC = 1_000_000_000n;

/** A remote recording of ten 1 s chunks of 1 MiB each, nothing cached yet. */
function remoteWorker() {
  const worker = new McapWorkerImpl();
  const prefetch = vi.fn();
  const chunks = Array.from({ length: 10 }, (_, i) => ({
    byteRange: { start: i * MIB, end: (i + 1) * MIB },
    timeRange: { start: { sec: i, nsec: 0 }, end: { sec: i + 1, nsec: 0 } },
    startNs: BigInt(i) * SEC,
    endNs: BigInt(i + 1) * SEC - 1n,
  }));
  const source = {
    initialize: vi.fn(),
    messageIterator: vi.fn(async function* () {}),
    getBackfillMessages: vi.fn(async () => []),
  };
  Object.assign(worker as unknown as Record<string, unknown>, {
    _source: source,
    _cachedReadable: {
      prefetch,
      getDownloadedRanges: () => [],
      refreshRanges: vi.fn(async () => undefined),
      size: async () => 10 * MIB,
    },
    _totalBytes: 10 * MIB,
    _chunkCoverage: chunks,
    _prefetchAnchor: { sec: 0, nsec: 0 },
  });
  return { worker, prefetch, source };
}

describe('mcap worker read-ahead', () => {
  it('reads no further than the frame while paused: backfill and panel range scans start no read-ahead', async () => {
    const { worker, prefetch, source } = remoteWorker();
    const onTopic = vi.fn(() => true);
    await worker.getBackfillMessages({ time: { sec: 2, nsec: 0 }, topics: ['/camera'] }, onTopic);
    expect(source.getBackfillMessages).toHaveBeenCalledWith(
      { time: { sec: 2, nsec: 0 }, topics: ['/camera'] },
      onTopic,
    );
    const cursor = await worker.getMessageCursor({
      startTime: { sec: 1, nsec: 0 },
      endTime: { sec: 6, nsec: 0 },
      topics: ['/joint_states'],
    });
    await cursor.end();
    expect(prefetch).not.toHaveBeenCalled();
  });

  it('starts read-ahead with playback: the open-ended playback cursor and preparePlaybackBuffer', async () => {
    const { worker, prefetch } = remoteWorker();
    const cursor = await worker.getMessageCursor({ startTime: { sec: 2, nsec: 0 }, topics: ['/camera'] });
    await cursor.end();
    expect(prefetch).toHaveBeenCalledTimes(1);
    // Each chunk of the next 5 s at the playhead, by its own byte range (adjacent ones merged).
    expect(prefetch.mock.calls[0][0]).toEqual([{ start: 2 * MIB, end: 8 * MIB }]);

    await worker.preparePlaybackBuffer({ time: { sec: 4, nsec: 0 }, topics: ['/camera'], minAheadMs: 2_000 });
    expect(prefetch).toHaveBeenCalledTimes(2);
    expect(prefetch.mock.calls[1][0]).toEqual([{ start: 4 * MIB, end: 7 * MIB }]);
  });

  it('keeps sliding prefetch alive during continuous playback and prevents backfill from hijacking the anchor', async () => {
    const { worker, prefetch, source } = remoteWorker();
    let now = 0;
    const oldPerfNow = performance.now;
    Object.defineProperty(performance, 'now', { configurable: true, value: () => now });
    source.messageIterator.mockImplementation(async function* () {
      for (let sec = 0; sec <= 4; sec++) {
        yield {
          topic: '/camera',
          schemaName: 'sensor_msgs/CompressedImage',
          receiveTime: { sec, nsec: 0 },
          publishTime: { sec, nsec: 0 },
          message: { data: new Uint8Array([sec]) },
        };
      }
    });

    try {
      const cursor = await worker.getMessageCursor({ startTime: { sec: 0, nsec: 0 }, topics: ['/camera'] });
      expect(prefetch).toHaveBeenCalledTimes(1);
      expect(prefetch.mock.calls[0][1]).toEqual({ replace: true });

      // While playback cursor is active, a backfill call must not hijack _prefetchAnchor.
      await worker.getBackfillMessages({ time: { sec: 9, nsec: 0 }, topics: ['/tf_static'] });
      expect((worker as unknown as { _prefetchAnchor?: { sec: number } })._prefetchAnchor?.sec).not.toBe(9);

      // Advance wall clock and drain messages so sliding prefetch schedules with replace: false.
      now = 500;
      await cursor.nextBatch(5_000);
      await new Promise((resolve) => setTimeout(resolve, 20));
      now = 1_000;
      await cursor.nextBatch(5_000);
      await new Promise((resolve) => setTimeout(resolve, 20));

      const nonReplacingCalls = prefetch.mock.calls.filter(
        (call) => (call[1] as { replace?: boolean } | undefined)?.replace === false,
      );
      expect(nonReplacingCalls.length).toBeGreaterThanOrEqual(1);

      await cursor.end();
    } finally {
      Object.defineProperty(performance, 'now', { configurable: true, value: oldPerfNow });
    }
  });

  it('ignores late messages from a superseded playback cursor so it cannot poison anchor or sliding prefetch', async () => {
    const { worker, prefetch, source } = remoteWorker();
    let releaseOldNext!: () => void;
    const oldGate = new Promise<void>((resolve) => {
      releaseOldNext = resolve;
    });
    let cursorCalls = 0;
    source.messageIterator.mockImplementation(async function* () {
      const idx = ++cursorCalls;
      if (idx === 1) {
        await oldGate;
        yield {
          topic: '/camera',
          schemaName: 'sensor_msgs/CompressedImage',
          receiveTime: { sec: 9, nsec: 0 },
          publishTime: { sec: 9, nsec: 0 },
          message: { data: new Uint8Array([9]) },
        };
        return;
      }
      yield {
        topic: '/camera',
        schemaName: 'sensor_msgs/CompressedImage',
        receiveTime: { sec: 1, nsec: 0 },
        publishTime: { sec: 1, nsec: 0 },
        message: { data: new Uint8Array([1]) },
      };
    });

    const cursor1 = await worker.getMessageCursor({ startTime: { sec: 8, nsec: 0 }, topics: ['/camera'] });
    const cursor2 = await worker.getMessageCursor({ startTime: { sec: 0, nsec: 0 }, topics: ['/camera'] });
    const prefetchCountAfterCursor2 = prefetch.mock.calls.length;

    // Cursor 1 resolves late with t=9s after Cursor 2 already took over at t=0..1s.
    releaseOldNext();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect((worker as unknown as { _prefetchAnchor?: { sec: number } })._prefetchAnchor?.sec).toBeLessThanOrEqual(1);
    expect(prefetch.mock.calls.length).toBe(prefetchCountAfterCursor2);

    await cursor1.end();
    await cursor2.end();
  });
});
