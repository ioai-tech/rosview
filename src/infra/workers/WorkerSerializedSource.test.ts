import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Initialization } from '@/core/types/ros';
import {
  WorkerSerializedSource,
  WorkerSourceCancelledError,
} from './WorkerSerializedSource';
import { resolveCursorTransportConfig } from './transport';

const mockInitialization: Initialization = {
  topics: [],
  datatypes: new Map(),
  start: { sec: 0, nsec: 0 },
  end: { sec: 1, nsec: 0 },
  publishersByTopic: {},
  topicStats: {},
  problems: [],
};

type MockRemote = {
  initialize: ReturnType<typeof vi.fn>;
  configureTransport: ReturnType<typeof vi.fn>;
  getTransportDiagnostics: ReturnType<typeof vi.fn>;
  getAdjacentMessage: ReturnType<typeof vi.fn>;
  startDataQualityScan: ReturnType<typeof vi.fn>;
  getDataQualityReport: ReturnType<typeof vi.fn>;
};

let mockRemote: MockRemote;
let workerListeners: Map<string, Set<EventListener>>;

function createMockWorker(): Worker {
  workerListeners = new Map();
  return {
    addEventListener(type: string, listener: EventListener) {
      let set = workerListeners.get(type);
      if (!set) {
        set = new Set();
        workerListeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: EventListener) {
      workerListeners.get(type)?.delete(listener);
    },
    terminate: vi.fn(),
  } as unknown as Worker;
}

function dispatchWorkerError(message: string): void {
  const event = { message } as ErrorEvent;
  for (const listener of workerListeners.get('error') ?? []) {
    listener.call(globalThis, event);
  }
}

vi.mock('comlink', () => ({
  wrap: vi.fn(() => mockRemote),
  proxy: vi.fn((value: unknown) => value),
  transfer: vi.fn((value: unknown) => value),
}));

vi.mock('./transports/createWorkerTransport', () => ({
  createWorkerTransport: vi.fn(() => ({
    configure: vi.fn(async () => undefined),
    diagnostics: vi.fn(async () => ({ mode: 'comlink' as const })),
    mode: () => 'comlink' as const,
    fallbackReason: () => undefined,
  })),
}));

describe('WorkerSerializedSource.initialize', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockRemote = {
      initialize: vi.fn(),
      configureTransport: vi.fn(),
      getTransportDiagnostics: vi.fn(),
      getAdjacentMessage: vi.fn(),
      startDataQualityScan: vi.fn(),
      getDataQualityReport: vi.fn(),
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('waits longer than the former 30s timeout without failing', async () => {
    let resolveInitialize!: (value: Initialization) => void;
    mockRemote.initialize.mockReturnValue(
      new Promise<Initialization>((resolve) => {
        resolveInitialize = resolve;
      }),
    );

    const source = new WorkerSerializedSource(createMockWorker());
    const pending = source.initialize({ file: new Blob(['x']) });

    await vi.advanceTimersByTimeAsync(60_000);
    resolveInitialize(mockInitialization);

    await expect(pending).resolves.toEqual(mockInitialization);
  });

  it('propagates worker initialize rejection without a timed-out message', async () => {
    mockRemote.initialize.mockRejectedValue(new Error('HTTP 404'));

    const source = new WorkerSerializedSource(createMockWorker());

    await expect(source.initialize({ url: 'https://example.com/file.mcap' })).rejects.toThrow('HTTP 404');
  });

  it('rejects with WorkerSourceCancelledError when terminate is called during initialize', async () => {
    mockRemote.initialize.mockReturnValue(new Promise<Initialization>(() => undefined));

    const worker = createMockWorker();
    const source = new WorkerSerializedSource(worker);
    const pending = source.initialize({ file: new Blob(['x']) });

    await Promise.resolve();
    source.terminate();

    await expect(pending).rejects.toBeInstanceOf(WorkerSourceCancelledError);
    expect(worker.terminate).toHaveBeenCalled();
  });

  it('logs a cancelled initialize at debug level, not as a console error', async () => {
    mockRemote.initialize.mockReturnValue(new Promise<Initialization>(() => undefined));
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    try {
      const source = new WorkerSerializedSource(createMockWorker());
      const pending = source.initialize({ file: new Blob(['x']) });
      await Promise.resolve();
      source.terminate();
      await expect(pending).rejects.toBeInstanceOf(WorkerSourceCancelledError);
      expect(error).not.toHaveBeenCalled();
      expect(debug).toHaveBeenCalledWith('WorkerSerializedSource: initialize cancelled');
    } finally {
      error.mockRestore();
      debug.mockRestore();
    }
  });

  it('rejects when the worker emits an error event during initialize', async () => {
    mockRemote.initialize.mockReturnValue(new Promise<Initialization>(() => undefined));

    const source = new WorkerSerializedSource(createMockWorker());
    const pending = source.initialize({ file: new Blob(['x']) });

    await Promise.resolve();
    dispatchWorkerError('Worker script failed');

    await expect(pending).rejects.toThrow('Worker script failed');
  });

  it('rejects getAdjacentMessage and data quality RPCs when the worker crashes', async () => {
    mockRemote.getAdjacentMessage.mockReturnValue(new Promise(() => undefined));
    mockRemote.startDataQualityScan.mockReturnValue(new Promise(() => undefined));
    mockRemote.getDataQualityReport.mockReturnValue(new Promise(() => undefined));

    const source = new WorkerSerializedSource(createMockWorker());
    const p1 = source.getAdjacentMessage({ topics: ['/a'], time: { sec: 0, nsec: 0 }, direction: 'next' });
    const p2 = source.startDataQualityScan();
    const p3 = source.getDataQualityReport();

    await Promise.resolve();
    dispatchWorkerError('Worker crashed');

    await expect(p1).rejects.toThrow('Worker crashed');
    await expect(p2).rejects.toThrow('Worker crashed');
    await expect(p3).rejects.toThrow('Worker crashed');
  });
});

describe('resolveCursorTransportConfig', () => {
  it('downgrades sab mode to transfer for bounded range scans while keeping open playback on sab', () => {
    const sabConfig = {
      mode: 'sab' as const,
      binaryPayloadThresholdBytes: 64 * 1024,
      payloadRing: {
        control: new ArrayBuffer(64) as unknown as SharedArrayBuffer,
        data: new ArrayBuffer(1024) as unknown as SharedArrayBuffer,
        slotCount: 24,
        slotSizeBytes: 32,
      },
    };
    expect(resolveCursorTransportConfig(sabConfig, false)).toBe(sabConfig);
    expect(resolveCursorTransportConfig(sabConfig, true)).toEqual({
      mode: 'transfer',
      binaryPayloadThresholdBytes: 64 * 1024,
      payloadRing: undefined,
    });
  });
});
