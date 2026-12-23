import { afterEach, describe, expect, it, vi } from 'vitest';

const HEVC_VPS_HIGH_L41 = new Uint8Array([
  0x00, 0x00, 0x00, 0x01,
  0x40, 0x01,
  0x0c, 0x01, 0xff, 0xff,
  0x21,
  0x60, 0x00, 0x00, 0x03, 0x00,
  0x90, 0x00, 0x00, 0x03, 0x00, 0x00, 0x03, 0x00,
  0x7b,
  0x97, 0x02, 0x40,
]);

const HEVC_SPS_HIGH_L41 = new Uint8Array([
  0x00, 0x00, 0x00, 0x01,
  0x42, 0x01,
  0x01,
  0x21,
  0x60, 0x00, 0x00, 0x03, 0x00,
  0x90, 0x00, 0x00, 0x03, 0x00, 0x00, 0x03, 0x00,
  0x7b,
  0xa0, 0x02, 0x80,
]);

const HEVC_PPS = new Uint8Array([
  0x00, 0x00, 0x00, 0x01,
  0x44, 0x01,
  0xc1, 0x73, 0xd1, 0x89,
]);

const HEVC_IDR = new Uint8Array([
  0x00, 0x00, 0x00, 0x01,
  0x26, 0x01,
  0xaf, 0x08, 0x40,
]);

const HEVC_DELTA = new Uint8Array([
  0x00, 0x00, 0x00, 0x01,
  0x4e, 0x01, 0x01, 0x03, 0x00,
  0x00, 0x00, 0x00, 0x01,
  0x02, 0x01, 0xd0, 0x4f, 0x25,
]);

function concat(...arrays: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = arrays.reduce((sum, a) => sum + a.byteLength, 0);
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.byteLength;
  }
  return out;
}

const HEVC_VPS_HIGH_L40 = new Uint8Array([
  0x00, 0x00, 0x00, 0x01,
  0x40, 0x01,
  0x0c, 0x01, 0xff, 0xff,
  0x21,
  0x60, 0x00, 0x00, 0x03, 0x00,
  0x90, 0x00, 0x00, 0x03, 0x00, 0x00, 0x03, 0x00,
  0x78, // level_idc = 120 (L4.0)
  0x97, 0x02, 0x40,
]);

const HEVC_SPS_HIGH_L40 = new Uint8Array([
  0x00, 0x00, 0x00, 0x01,
  0x42, 0x01,
  0x01,
  0x21,
  0x60, 0x00, 0x00, 0x03, 0x00,
  0x90, 0x00, 0x00, 0x03, 0x00, 0x00, 0x03, 0x00,
  0x78, // level_idc = 120 (L4.0)
  0xa0, 0x02, 0x80,
]);

const H264_KEYFRAME = new Uint8Array([
  0x00, 0x00, 0x00, 0x01, 0x67, 0x64, 0x00, 0x29,
  0x00, 0x00, 0x00, 0x01, 0x68, 0xee, 0x3c, 0x80,
  0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x21,
]);

const HEVC_KEYFRAME = concat(HEVC_VPS_HIGH_L41, HEVC_SPS_HIGH_L41, HEVC_PPS, HEVC_IDR);
const HEVC_KEYFRAME_L40 = concat(HEVC_VPS_HIGH_L40, HEVC_SPS_HIGH_L40, HEVC_PPS, HEVC_IDR);

interface RecordedChunk {
  type: 'key' | 'delta';
  timestamp: number;
  data: Uint8Array;
}

function makeFakeCanvas() {
  const ctx = {
    fillStyle: '',
    imageSmoothingEnabled: true,
    imageSmoothingQuality: 'high',
    fillRect: vi.fn(),
    clearRect: vi.fn(),
    drawImage: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    translate: vi.fn(),
    rotate: vi.fn(),
    scale: vi.fn(),
    setTransform: vi.fn(),
    resetTransform: vi.fn(),
    putImageData: vi.fn(),
    getImageData: vi.fn(),
  };
  return {
    width: 1,
    height: 1,
    getContext: vi.fn(() => ctx),
  };
}

async function loadWorkerHarness(options: {
  isConfigSupported: (cfg: VideoDecoderConfig) => Promise<{ supported: boolean; config?: VideoDecoderConfig }>;
  onDecode?: (ctx: {
    config: VideoDecoderConfig | null;
    chunk: RecordedChunk;
    emitOutput: () => void;
    emitError: (err: Error) => void;
  }) => void;
}) {
  vi.resetModules();

  const posted: unknown[] = [];
  const configured: VideoDecoderConfig[] = [];
  const decoded: RecordedChunk[] = [];

  class FakeEncodedVideoChunk {
    public readonly type: 'key' | 'delta';
    public readonly timestamp: number;
    public readonly data: Uint8Array;

    public constructor(init: { type: 'key' | 'delta'; timestamp: number; data: BufferSource }) {
      this.type = init.type;
      this.timestamp = init.timestamp;
      this.data =
        init.data instanceof Uint8Array
          ? new Uint8Array(init.data)
          : new Uint8Array(init.data as ArrayBuffer);
    }
  }

  type FakeVideoFrame = {
    timestamp: number;
    displayWidth: number;
    displayHeight: number;
    codedWidth: number;
    codedHeight: number;
    close: () => void;
  };
  type OutputCallback = (frame: FakeVideoFrame) => void;

  class FakeVideoDecoder {
    public static isConfigSupported = vi.fn(options.isConfigSupported);
    public state: 'unconfigured' | 'configured' | 'closed' = 'unconfigured';
    public decodeQueueSize = 0;
    #output: OutputCallback;
    #error: (err: unknown) => void;
    #activeConfig: VideoDecoderConfig | null = null;

    public constructor(init: { output: OutputCallback; error: (err: unknown) => void }) {
      this.#output = init.output;
      this.#error = init.error;
    }

    public addEventListener(): void {}
    public configure(config: VideoDecoderConfig): void {
      this.state = 'configured';
      this.#activeConfig = config;
      configured.push(config);
    }
    public decode(chunk: FakeEncodedVideoChunk): void {
      const recorded: RecordedChunk = { type: chunk.type, timestamp: chunk.timestamp, data: chunk.data };
      decoded.push(recorded);
      const emitOutput = () => {
        this.#output({
          timestamp: chunk.timestamp,
          displayWidth: 1280,
          displayHeight: 1088,
          codedWidth: 1280,
          codedHeight: 1088,
          close: vi.fn(),
        });
      };
      if (options.onDecode) {
        options.onDecode({
          config: this.#activeConfig,
          chunk: recorded,
          emitOutput,
          emitError: (err) => this.#error(err),
        });
        return;
      }
      emitOutput();
    }
    public reset(): void {
      this.state = 'unconfigured';
    }
    public close(): void {
      this.state = 'closed';
    }
  }

  class FakeOffscreenCanvas {
    public width: number;
    public height: number;
    #inner = makeFakeCanvas();
    public constructor(w: number, h: number) {
      this.width = w;
      this.height = h;
    }
    public getContext() {
      return this.#inner.getContext();
    }
  }

  const fakeSelf = {
    onmessage: null as ((event: { data: unknown }) => void) | null,
    postMessage: vi.fn((msg: unknown) => {
      posted.push(msg);
    }),
    close: vi.fn(),
  };

  vi.stubGlobal('self', fakeSelf);
  vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas);
  vi.stubGlobal('VideoDecoder', FakeVideoDecoder);
  vi.stubGlobal('EncodedVideoChunk', FakeEncodedVideoChunk);
  vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ close: vi.fn() })));

  await import('./ImageRender.worker');

  const send = (data: unknown) => {
    fakeSelf.onmessage?.({ data });
  };
  send({ type: 'init', canvas: makeFakeCanvas() });
  send({ type: 'viewport', viewport: { cssWidth: 640, cssHeight: 480, devicePixelRatio: 1 } });

  return { posted, configured, decoded, send };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

describe('ImageRender.worker H.265/HEVC decoding', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('decodes Annex-B H.265 keyframe + delta GOP via WebCodecs VideoDecoder', async () => {
    const { posted, configured, decoded, send } = await loadWorkerHarness({
      isConfigSupported: async (cfg) => ({
        supported: cfg.codec === 'hev1.1.6.H123.90' && cfg.description === undefined,
        config: cfg,
      }),
    });

    send({
      type: 'bootstrapH264',
      frames: [
        { kind: 'compressed', receiveTime: { sec: 2, nsec: 0 }, format: 'h265', data: HEVC_KEYFRAME },
        { kind: 'compressed', receiveTime: { sec: 2, nsec: 33_000_000 }, format: 'h265', data: HEVC_DELTA },
      ],
    });
    await flushMicrotasks();

    expect(configured).toHaveLength(1);
    expect(configured[0]?.codec).toBe('hev1.1.6.H123.90');
    expect(configured[0]?.description).toBeUndefined();

    expect(decoded).toHaveLength(2);
    expect(decoded[0]?.type).toBe('key');
    expect(decoded[1]?.type).toBe('delta');

    const readyEvents = posted.filter(
      (msg) =>
        typeof msg === 'object' &&
        msg !== null &&
        'type' in msg &&
        (msg as { type: string }).type === 'status' &&
        (msg as { status: { phase: string } }).status.phase === 'ready',
    );
    expect(readyEvents.length).toBeGreaterThanOrEqual(1);
    expect((readyEvents[0] as { status: { width: number; height: number; encoding: string } }).status).toMatchObject({
      width: 1280,
      height: 1088,
      encoding: 'h265',
    });
  });

  it('falls back to hvcC description + 4-byte length-prefixed framing when Annex-B is rejected', async () => {
    const { posted, configured, decoded, send } = await loadWorkerHarness({
      isConfigSupported: async (cfg) => ({
        supported: cfg.codec.startsWith('hvc1.') && cfg.description != null,
        config: cfg,
      }),
    });

    send({
      type: 'bootstrapH264',
      frames: [
        { kind: 'compressed', receiveTime: { sec: 2, nsec: 0 }, format: 'h265', data: HEVC_KEYFRAME },
        { kind: 'compressed', receiveTime: { sec: 2, nsec: 33_000_000 }, format: 'h265', data: HEVC_DELTA },
      ],
    });
    await flushMicrotasks();

    expect(configured).toHaveLength(1);
    expect(configured[0]?.codec).toBe('hvc1.1.6.H123.90');
    expect(configured[0]?.description).toBeInstanceOf(Uint8Array);
    expect((configured[0]?.description as Uint8Array)[0]).toBe(1); // hvcC configurationVersion

    // Keyframe chunk was converted to 4-byte length-prefixed HVCC (VPS/SPS/PPS stripped)
    expect(decoded).toHaveLength(2);
    expect(decoded[0]?.type).toBe('key');
    const keyView = new DataView(decoded[0].data.buffer, decoded[0].data.byteOffset, decoded[0].data.byteLength);
    expect(keyView.getUint32(0, false)).toBe(HEVC_IDR.byteLength - 4);
    expect(decoded[0].data[4]).toBe(0x26); // IDR_W_RADL

    const readyEvents = posted.filter(
      (msg) =>
        typeof msg === 'object' &&
        msg !== null &&
        'type' in msg &&
        (msg as { type: string }).type === 'status' &&
        (msg as { status: { phase: string } }).status.phase === 'ready',
    );
    expect(readyEvents.length).toBeGreaterThanOrEqual(1);
  });

  it('halts cleanly without requesting bootstrap loops when browser lacks H.265 support', async () => {
    const { posted, send } = await loadWorkerHarness({
      isConfigSupported: async () => ({ supported: false }),
    });

    send({
      type: 'bootstrapH264',
      frames: [
        { kind: 'compressed', receiveTime: { sec: 2, nsec: 0 }, format: 'h265', data: HEVC_KEYFRAME },
      ],
    });
    await flushMicrotasks();

    const errorEvents = posted.filter(
      (msg) =>
        typeof msg === 'object' &&
        msg !== null &&
        'type' in msg &&
        (msg as { type: string }).type === 'status' &&
        (msg as { status: { phase: string } }).status.phase === 'error',
    );
    expect(errorEvents).toHaveLength(1);
    expect((errorEvents[0] as { status: { message: string } }).status.message).toContain(
      'H.265 codec hev1.1.6.H123.90 is not supported by this browser',
    );

    const bootstrapRequests = posted.filter(
      (msg) =>
        typeof msg === 'object' &&
        msg !== null &&
        'type' in msg &&
        (msg as { type: string }).type === 'needsBootstrap',
    );
    expect(bootstrapRequests).toHaveLength(0);
  });

  it('caches split H.265 VPS/SPS/PPS packets and prepends them to a bare IDR frame', async () => {
    const { configured, decoded, send } = await loadWorkerHarness({
      isConfigSupported: async (cfg) => ({
        supported: cfg.codec === 'hev1.1.6.H123.90' && cfg.description === undefined,
        config: cfg,
      }),
    });

    send({
      type: 'bootstrapH264',
      frames: [
        { kind: 'compressed', receiveTime: { sec: 1, nsec: 0 }, format: 'h265', data: HEVC_VPS_HIGH_L41 },
        { kind: 'compressed', receiveTime: { sec: 1, nsec: 1 }, format: 'h265', data: HEVC_SPS_HIGH_L41 },
        { kind: 'compressed', receiveTime: { sec: 1, nsec: 2 }, format: 'h265', data: HEVC_PPS },
        { kind: 'compressed', receiveTime: { sec: 1, nsec: 3 }, format: 'h265', data: HEVC_IDR },
      ],
    });
    await flushMicrotasks();

    expect(configured).toHaveLength(1);
    expect(configured[0]?.codec).toBe('hev1.1.6.H123.90');
    expect(decoded).toHaveLength(1);
    expect(decoded[0]?.type).toBe('key');
    expect(decoded[0].data.byteLength).toBe(
      HEVC_VPS_HIGH_L41.byteLength +
        HEVC_SPS_HIGH_L41.byteLength +
        HEVC_PPS.byteLength +
        HEVC_IDR.byteLength,
    );
  });

  it('replays the startup GOP in hvcC mode when Annex-B passes isConfigSupported but fails at decode()', async () => {
    const { posted, configured, decoded, send } = await loadWorkerHarness({
      isConfigSupported: async (cfg) => ({
        supported:
          (cfg.codec === 'hev1.1.6.H123.90' && cfg.description === undefined) ||
          (cfg.codec === 'hvc1.1.6.H123.90' && cfg.description != null),
        // Simulate a browser that omits `description` in support.config to test retention.
        config: { codec: cfg.codec, hardwareAcceleration: cfg.hardwareAcceleration },
      }),
      onDecode: ({ config, emitOutput, emitError }) => {
        if (!config?.description) {
          // Simulate asynchronous VideoToolbox/D3D11 rejection of Annex-B HEVC.
          queueMicrotask(() => emitError(new Error('Annex-B HEVC decode failed')));
          return;
        }
        emitOutput();
      },
    });

    send({
      type: 'bootstrapH264',
      frames: [
        { kind: 'compressed', receiveTime: { sec: 2, nsec: 0 }, format: 'h265', data: HEVC_KEYFRAME },
        { kind: 'compressed', receiveTime: { sec: 2, nsec: 33_000_000 }, format: 'h265', data: HEVC_DELTA },
      ],
    });
    await flushMicrotasks();

    expect(configured).toHaveLength(2);
    expect(configured[0]?.codec).toBe('hev1.1.6.H123.90');
    expect(configured[0]?.description).toBeUndefined();
    expect(configured[1]?.codec).toBe('hvc1.1.6.H123.90');
    expect(configured[1]?.description).toBeInstanceOf(Uint8Array);

    // Both keyframe and delta were replayed cleanly after switching to hvcC.
    expect(decoded.slice(-2).map((c) => c.type)).toEqual(['key', 'delta']);

    const readyEvents = posted.filter(
      (msg) =>
        typeof msg === 'object' &&
        msg !== null &&
        'type' in msg &&
        (msg as { type: string }).type === 'status' &&
        (msg as { status: { phase: string } }).status.phase === 'ready',
    );
    const errorEvents = posted.filter(
      (msg) =>
        typeof msg === 'object' &&
        msg !== null &&
        'type' in msg &&
        (msg as { type: string }).type === 'status' &&
        (msg as { status: { phase: string } }).status.phase === 'error',
    );
    const bootstrapRequests = posted.filter(
      (msg) =>
        typeof msg === 'object' &&
        msg !== null &&
        'type' in msg &&
        (msg as { type: string }).type === 'needsBootstrap',
    );
    expect(readyEvents.length).toBeGreaterThanOrEqual(1);
    expect(errorEvents).toHaveLength(0);
    expect(bootstrapRequests).toHaveLength(0);
  });

  it('keeps hvcC fallback working after switching from an H.264 stream to an H.265 stream', async () => {
    const { posted, configured, send } = await loadWorkerHarness({
      isConfigSupported: async (cfg) => ({
        supported:
          cfg.codec.startsWith('avc1.') ||
          (cfg.codec === 'hev1.1.6.H123.90' && cfg.description === undefined) ||
          (cfg.codec === 'hvc1.1.6.H123.90' && cfg.description != null),
        config: cfg,
      }),
      onDecode: ({ config, emitOutput, emitError }) => {
        if (config?.codec.startsWith('hev1.') && !config.description) {
          queueMicrotask(() => emitError(new Error('Annex-B HEVC decode failed')));
          return;
        }
        emitOutput();
      },
    });

    // Decode H.264 first so #hasProducedOutput becomes true.
    send({
      type: 'bootstrapH264',
      frames: [
        { kind: 'compressed', receiveTime: { sec: 1, nsec: 0 }, format: 'h264', data: H264_KEYFRAME },
      ],
    });
    await flushMicrotasks();

    // Switch topics (full reset with preserveFrame: false) to H.265.
    send({ type: 'reset', preserveFrame: false });
    send({
      type: 'bootstrapH264',
      frames: [
        { kind: 'compressed', receiveTime: { sec: 2, nsec: 0 }, format: 'h265', data: HEVC_KEYFRAME },
      ],
    });
    await flushMicrotasks();

    expect(configured.map((c) => c.codec)).toEqual([
      'avc1.640029',
      'hev1.1.6.H123.90',
      'hvc1.1.6.H123.90',
    ]);
    const h265Ready = posted.filter(
      (msg) =>
        typeof msg === 'object' &&
        msg !== null &&
        'type' in msg &&
        (msg as { type: string }).type === 'status' &&
        (msg as { status: { phase: string; encoding?: string } }).status.phase === 'ready' &&
        (msg as { status: { encoding?: string } }).status.encoding === 'h265',
    );
    expect(h265Ready.length).toBeGreaterThanOrEqual(1);
  });

  it('decodes the triggering keyframe after mid-stream H.265 codec/SPS reconfiguration', async () => {
    const { configured, decoded, send } = await loadWorkerHarness({
      isConfigSupported: async (cfg) => ({
        supported:
          (cfg.codec === 'hev1.1.6.H123.90' || cfg.codec === 'hev1.1.6.H120.90') &&
          cfg.description === undefined,
        config: cfg,
      }),
    });

    send({
      type: 'bootstrapH264',
      frames: [
        { kind: 'compressed', receiveTime: { sec: 1, nsec: 0 }, format: 'h265', data: HEVC_KEYFRAME },
      ],
    });
    await flushMicrotasks();

    // Send a new keyframe with a different SPS level (L4.0 instead of L4.1).
    send({
      type: 'frame',
      frame: { kind: 'compressed', receiveTime: { sec: 1, nsec: 33_000_000 }, format: 'h265', data: HEVC_KEYFRAME_L40 },
    });
    await flushMicrotasks();

    expect(configured.map((c) => c.codec)).toEqual(['hev1.1.6.H123.90', 'hev1.1.6.H120.90']);
    // Must not drop the second keyframe after internal reconfiguration reset.
    expect(decoded).toHaveLength(2);
    expect(decoded[1]?.type).toBe('key');
  });
});
