/// <reference lib="webworker" />

import type { Time } from '@/core/types/ros';
import { decodeCompressedDepth } from './compressedDepthDecoder';
import { decodeRawImage } from './rawDecoders';
import { monotonicH264TimestampUs } from './h264';
import {
  annexBToHvcc,
  buildHevcDecoderConfigurationRecord,
  getH265CodecCandidates,
  prependMissingH265ParameterSets,
  serializeH265ParameterSetSlots,
  updateH265ParameterSetSlots,
  type H265ParameterSetSlots,
} from './h265';
import {
  containsVideoIdrNal,
  getVideoChunkType,
  getVideoCodecCandidates,
  hasVideoVclNal,
  isVideoConfigOnly,
  parseVideoSpsCodec,
  resolveVideoCodecFromFormat,
} from './videoCodec';
import {
  H264_DECODE_QUEUE_HIGH_WATER,
  H264_DEGRADED_TRIM_FRAMES,
  H264_DEGRADED_TRIM_SPAN_MS,
  H264_PRESSURED_RENDER_INTERVAL_MS,
  H264_RENDER_INTERVAL_MS,
  decodedFrameLatenessMs,
  h264StreamPosition,
  initialH264PressureState,
  isH264HardLimitExceeded,
  isH264StreamDiscontinuity,
  isSupersededH264Output,
  updateDecodeDurationEwma,
  updateH264Pressure,
  type H264PressureState,
} from './h264Backpressure';
import {
  applyH264HardLimit,
  selectLatestCompleteH264Gop,
  updateH264ConfigPackets,
} from './h264Queue';
import { withTimeout } from './asyncTimeout';
import {
  getCompressedKind,
  isCompressedDepthFormat,
  isVideoCodecKind,
  normalizeCompressedMime,
  type ImageSurfaceStatus,
  type VideoCodecKind,
} from './imageTypes';
import { discardStaleAsyncResult } from './asyncEpoch';
import type {
  ImageRenderOptions,
  ImageRenderMetrics,
  ImageRenderWorkerEvent,
  ImageRenderWorkerRequest,
  ImageViewport,
  ImageWorkerFrameEnvelope,
} from './imageWorkerProtocol';
import type { RawImageDecodeOptions } from './imageColorMode';
import { H264_SEEK_MAX_FRAMES } from './h264SeekRepair';
import { H264StallWatch } from './h264StallWatch';

const DEFAULT_RENDER_OPTIONS: ImageRenderOptions = {
  backgroundColor: '#000000',
  flipHorizontal: false,
  flipVertical: false,
  rotationDeg: 0,
  smoothing: true,
  fitMode: 'contain',
};

function normalizeRotationDeg(deg: number): number {
  const d = ((deg % 360) + 360) % 360;
  return d;
}

/** Axis-aligned bounding size of a `sourceW × sourceH` rectangle rotated by `rotationDeg` (degrees). */
function rotatedAabbSize(sourceWidth: number, sourceHeight: number, rotationDeg: number): { w: number; h: number } {
  const rad = (normalizeRotationDeg(rotationDeg) * Math.PI) / 180;
  const absCos = Math.abs(Math.cos(rad));
  const absSin = Math.abs(Math.sin(rad));
  return {
    w: sourceWidth * absCos + sourceHeight * absSin,
    h: sourceWidth * absSin + sourceHeight * absCos,
  };
}

const DEFAULT_VIEWPORT: ImageViewport = {
  cssWidth: 0,
  cssHeight: 0,
  devicePixelRatio: 1,
};

const OUTPUT_TIMEOUT_MS = 5000;
const WECODECS_CONFIG_TIMEOUT_MS = 3000;
const METRICS_INTERVAL_MS = 1000;
const H264_RESYNC_COOLDOWN_MS = 1000;
const H264_BITMAP_CACHE_INTERVAL_MS = 1000;
/** Minimum spacing between bootstrap requests sent to the panel. */
const H264_BOOTSTRAP_REQUEST_COOLDOWN_MS = 1500;
/**
 * How long the worker waits for an in-band IDR before asking the panel to
 * bootstrap from the nearest preceding one. Streams with a single IDR, or with a
 * keyframe interval of several seconds, would otherwise stay blank indefinitely.
 */
const H264_IDR_WAIT_TIMEOUT_MS = 500;
/** How long a stalled H.264 panel stays silent before reporting the stall. */
const H264_STALL_REPORT_MS = 4000;

// ---------- H.264 / H.265 WebCodecs decoder ----------

class VideoCodecUnsupportedError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'VideoCodecUnsupportedError';
  }
}

interface CachedDecoderConfig {
  config: VideoDecoderConfig;
  useHvcc: boolean;
}

const EMPTY_HEVC_PARAM_SLOTS: H265ParameterSetSlots = { vps: null, sps: null, pps: null };

function bytesEqual(a: Uint8Array | null, b: Uint8Array | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

class WorkerH264Decoder {
  #decoder: VideoDecoder | null = null;
  #lastTimestampUs = -1;
  #configuredCodec: string | null = null;
  #configuredKind: VideoCodecKind | null = null;
  #streamCodec: string | null = null;
  #activeConfig: VideoDecoderConfig | null = null;
  #useHvccMode = false;
  #configuredHvccBytes: Uint8Array<ArrayBuffer> | null = null;
  #preferHvcc = false;
  #hevcParamSlots: H265ParameterSetSlots = EMPTY_HEVC_PARAM_SLOTS;
  #configCache = new Map<string, CachedDecoderConfig>();
  #preferSoftware = false;
  #consecutiveHardwareErrors = 0;
  #hasProducedOutput = false;
  #generation = 0;
  #submitted = new Map<number, {
    frame: ImageWorkerFrameEnvelope;
    startedAt: number;
    queueDepth: number;
    generation: number;
  }>();
  #callbacks: {
    output: (output: {
      videoFrame: VideoFrame;
      sourceFrame: ImageWorkerFrameEnvelope;
      decodeMs: number;
    }) => void;
    error: (error: Error) => void;
    dequeue: () => void;
  };

  public constructor(
    callbacks: {
      output: (output: {
        videoFrame: VideoFrame;
        sourceFrame: ImageWorkerFrameEnvelope;
        decodeMs: number;
      }) => void;
      error: (error: Error) => void;
      dequeue: () => void;
    },
  ) {
    this.#callbacks = callbacks;
  }

  public dispose(): void {
    this.clearStreamState();
    this.#configCache.clear();
    this.#preferSoftware = false;
    this.#lastTimestampUs = -1;
  }

  /** Clear topic-specific state when switching topics or streams. */
  public clearStreamState(): void {
    this.reset();
    this.#preferHvcc = false;
    this.#hevcParamSlots = EMPTY_HEVC_PARAM_SLOTS;
    this.#consecutiveHardwareErrors = 0;
    this.#hasProducedOutput = false;
  }

  public reset(): void {
    this.#generation += 1;
    if (this.#decoder && this.#decoder.state !== 'closed') {
      this.#decoder.close();
    }
    this.#decoder = null;
    this.#configuredCodec = null;
    this.#configuredKind = null;
    this.#streamCodec = null;
    this.#activeConfig = null;
    this.#useHvccMode = false;
    this.#configuredHvccBytes = null;
    this.#submitted.clear();
  }

  /**
   * Flush and reconfigure the existing VideoDecoder in place without destroying
   * the underlying OS/GPU hardware decode session. Falls back to full `reset()`
   * if the decoder is closed or rejects in-place reconfiguration.
   */
  public softReset(): void {
    this.#generation += 1;
    this.#submitted.clear();
    if (!this.#decoder || this.#decoder.state !== 'configured' || !this.#activeConfig) {
      this.reset();
      return;
    }
    try {
      this.#decoder.reset();
      this.#decoder.configure(this.#activeConfig);
    } catch {
      this.reset();
    }
  }

  /**
   * Record a decoder error/timeout. On multi-camera high-resolution streams,
   * consumer GPUs can exhaust concurrent hardware decode sessions or output
   * pools; after repeated hardware failures, switch this panel to software
   * decoding rather than looping forever on a broken hardware session.
   * For H.265, if Annex-B failed before producing any output and parameter sets
   * are available, switch to out-of-band hvcC + length-prefixed framing.
   *
   * Returns `true` when this error triggered a one-way decoder strategy
   * transition (Annex-B -> hvcC, or hardware -> software) so the runtime can
   * immediately replay the buffered startup GOP without flashing an error.
   */
  public noteError(): boolean {
    if (
      this.#configuredKind === 'h265' &&
      !this.#hasProducedOutput &&
      !this.#useHvccMode &&
      !this.#preferHvcc &&
      this.#getCachedHvcc() != null
    ) {
      this.#preferHvcc = true;
      this.#configCache.clear();
      return true;
    }
    if (this.#preferSoftware) {
      return false;
    }
    if (this.#activeConfig?.hardwareAcceleration !== 'prefer-hardware') {
      return false;
    }
    this.#consecutiveHardwareErrors += 1;
    if (this.#consecutiveHardwareErrors >= 2 || !this.#hasProducedOutput) {
      this.#preferSoftware = true;
      this.#configCache.clear();
      return true;
    }
    return false;
  }

  public get hasProducedOutput(): boolean {
    return this.#hasProducedOutput;
  }

  public get codec(): string | undefined {
    return this.#configuredCodec ?? undefined;
  }

  public get decodeQueueSize(): number {
    return this.#decoder?.state === 'configured' ? this.#decoder.decodeQueueSize : 0;
  }

  public sweepPending(): void {
    this.#sweepSubmitted();
  }

  public async submitFrame(
    frame: ImageWorkerFrameEnvelope,
    data: Uint8Array<ArrayBuffer>,
    sortTimeKey: bigint,
    codecKind: VideoCodecKind = 'h264',
  ): Promise<void> {
    if (typeof VideoDecoder === 'undefined') {
      throw new VideoCodecUnsupportedError('WebCodecs VideoDecoder is not supported');
    }

    if (codecKind === 'h265') {
      this.#hevcParamSlots = updateH265ParameterSetSlots(this.#hevcParamSlots, data);
    }

    const hasVcl = hasVideoVclNal(codecKind, data);
    if (codecKind === 'h265' && !hasVcl) {
      // Cache split HEVC VPS/SPS/PPS packets until the next coded picture
      // arrives so hardware decoders receive parameter sets atomically with
      // the IRAP access unit (or packed into hvcC).
      return;
    }

    let effectiveAnnexB = data;
    if (codecKind === 'h265' && containsVideoIdrNal('h265', data)) {
      effectiveAnnexB = prependMissingH265ParameterSets(data, this.#hevcParamSlots);
    }

    const ready = await this.#ensureDecoder(codecKind, effectiveAnnexB);
    if (!ready || !this.#decoder || this.#decoder.state !== 'configured') {
      return;
    }
    const generation = this.#generation;
    const decoder = this.#decoder;
    let chunkData: Uint8Array<ArrayBuffer> = effectiveAnnexB;
    let chunkType: 'key' | 'delta' = getVideoChunkType(codecKind, effectiveAnnexB);

    if (codecKind === 'h265' && this.#useHvccMode) {
      chunkData = annexBToHvcc(effectiveAnnexB);
      if (chunkData.byteLength === 0) {
        return;
      }
      chunkType = containsVideoIdrNal('h265', effectiveAnnexB) ? 'key' : 'delta';
    }

    const timestamp = this.#monotonicTimestampUs(sortTimeKey);
    if (hasVcl) {
      this.#submitted.set(timestamp, {
        frame,
        startedAt: performance.now(),
        queueDepth: decoder.decodeQueueSize,
        generation,
      });
    }
    try {
      decoder.decode(
        new EncodedVideoChunk({
          type: chunkType,
          timestamp,
          data: chunkData,
        }),
      );
    } catch (error) {
      this.#submitted.delete(timestamp);
      throw error;
    }
    this.#sweepSubmitted();
  }

  #getCachedHvcc(data?: Uint8Array): Uint8Array<ArrayBuffer> | null {
    if (data) {
      const fromFrame = buildHevcDecoderConfigurationRecord(data);
      if (fromFrame) {
        return fromFrame;
      }
    }
    const serialized = serializeH265ParameterSetSlots(this.#hevcParamSlots);
    return serialized ? buildHevcDecoderConfigurationRecord(serialized) : null;
  }

  #sweepSubmitted(now = performance.now()): void {
    for (const [timestamp, submitted] of this.#submitted) {
      if (now - submitted.startedAt <= OUTPUT_TIMEOUT_MS) {
        continue;
      }
      this.#submitted.delete(timestamp);
      this.#callbacks.error(
        new Error(`${this.#configuredKind === 'h265' ? 'H.265' : 'H.264'} decode timed out`),
      );
      return;
    }
  }

  async #probeCandidates(
    codecs: string[],
    accelOrder: HardwareAcceleration[],
    description?: Uint8Array<ArrayBuffer>,
  ): Promise<VideoDecoderConfig | null> {
    for (const codec of codecs) {
      for (const hardwareAcceleration of accelOrder) {
        for (const optimizeForLatency of [true, undefined] as const) {
          const candidate: VideoDecoderConfig = {
            codec,
            hardwareAcceleration,
            ...(optimizeForLatency === true ? { optimizeForLatency: true } : {}),
            ...(description ? { description } : {}),
          };
          try {
            const support = await withTimeout(
              VideoDecoder.isConfigSupported(candidate),
              WECODECS_CONFIG_TIMEOUT_MS,
              'VideoDecoder.isConfigSupported timed out',
            );
            if (support.supported) {
              const cfg = support.config ?? candidate;
              return description && !cfg.description ? { ...cfg, description } : cfg;
            }
          } catch {
            // Some implementations throw for an unsupported acceleration mode or option.
          }
        }
      }
    }
    return null;
  }

  async #ensureDecoder(
    codecKind: VideoCodecKind,
    data: Uint8Array<ArrayBuffer>,
  ): Promise<boolean> {
    const parsedCodec = parseVideoSpsCodec(codecKind, data);
    const frameHvcc = codecKind === 'h265' ? buildHevcDecoderConfigurationRecord(data) : null;
    const hvccChanged =
      codecKind === 'h265' &&
      this.#useHvccMode &&
      frameHvcc != null &&
      !bytesEqual(frameHvcc, this.#configuredHvccBytes);

    if (
      this.#decoder &&
      this.#decoder.state !== 'closed' &&
      ((this.#configuredKind != null && this.#configuredKind !== codecKind) ||
        (parsedCodec && parsedCodec !== this.#streamCodec) ||
        hvccChanged)
    ) {
      this.reset();
    }
    if (this.#decoder && this.#decoder.state !== 'closed') {
      return true;
    }

    const probeGeneration = this.#generation;
    const cacheKey = `${codecKind}:${this.#preferHvcc ? 'hvcc' : 'annexb'}:${parsedCodec ?? 'fallback'}:${this.#preferSoftware ? 'sw' : 'hw'}`;
    let resolved: CachedDecoderConfig | null = this.#configCache.get(cacheKey) ?? null;
    let resolvedHvccBytes: Uint8Array<ArrayBuffer> | null = null;

    if (!resolved) {
      const accelOrder: HardwareAcceleration[] = this.#preferSoftware
        ? ['prefer-software', 'no-preference']
        : ['prefer-hardware', 'no-preference'];

      if (codecKind === 'h265' && this.#preferHvcc) {
        const hvcc = frameHvcc ?? this.#getCachedHvcc();
        if (hvcc) {
          const hvccConfig = await this.#probeCandidates(
            getH265CodecCandidates(data, { prefix: 'hvc1' }),
            accelOrder,
            hvcc,
          );
          if (hvccConfig) {
            resolved = { config: hvccConfig, useHvcc: true };
            resolvedHvccBytes = hvcc;
          }
        }
      }

      if (!resolved) {
        const annexBConfig = await this.#probeCandidates(
          getVideoCodecCandidates(codecKind, data),
          accelOrder,
        );
        if (annexBConfig) {
          resolved = { config: annexBConfig, useHvcc: false };
        }
      }

      if (!resolved && codecKind === 'h265') {
        const hvcc = frameHvcc ?? this.#getCachedHvcc();
        if (hvcc) {
          const hvccConfig = await this.#probeCandidates(
            getH265CodecCandidates(data, { prefix: 'hvc1' }),
            accelOrder,
            hvcc,
          );
          if (hvccConfig) {
            resolved = { config: hvccConfig, useHvcc: true };
            resolvedHvccBytes = hvcc;
          }
        }
      }

      if (resolved && !resolved.useHvcc) {
        this.#configCache.set(cacheKey, resolved);
      }
    }

    if (probeGeneration !== this.#generation) {
      return false;
    }

    if (!resolved) {
      const label = codecKind === 'h265' ? 'H.265' : 'H.264';
      throw new VideoCodecUnsupportedError(
        `${label} codec ${parsedCodec ?? 'fallback candidates'} is not supported by this browser`,
      );
    }

    this.#decoder = new VideoDecoder({
      output: (frame) => {
        const submitted = this.#submitted.get(frame.timestamp);
        this.#submitted.delete(frame.timestamp);
        if (!submitted || submitted.generation !== this.#generation) {
          frame.close();
          return;
        }
        this.#consecutiveHardwareErrors = 0;
        this.#hasProducedOutput = true;
        this.#callbacks.output({
          videoFrame: frame,
          sourceFrame: submitted.frame,
          // Elapsed time also covers the wait behind frames already queued in
          // the decoder, so amortise it to approximate per-frame decode cost.
          // Without this the sample tracks pipeline latency and permanently
          // reports overload on healthy multi-stream playback.
          decodeMs: (performance.now() - submitted.startedAt) / (submitted.queueDepth + 1),
        });
      },
      error: (error) => {
        this.#callbacks.error(new Error(String(error)));
      },
    });
    this.#decoder.addEventListener('dequeue', this.#callbacks.dequeue);
    try {
      this.#decoder.configure(resolved.config);
      this.#configuredCodec = resolved.config.codec;
      this.#configuredKind = codecKind;
      this.#streamCodec = parsedCodec;
      this.#activeConfig = resolved.config;
      this.#useHvccMode = resolved.useHvcc;
      this.#configuredHvccBytes = resolved.useHvcc ? resolvedHvccBytes : null;
      return true;
    } catch (error) {
      this.#decoder.close();
      this.#decoder = null;
      this.#configuredCodec = null;
      this.#configuredKind = null;
      this.#activeConfig = null;
      this.#useHvccMode = false;
      this.#configuredHvccBytes = null;
      throw error;
    }
  }

  #monotonicTimestampUs(timeKey: bigint): number {
    const timestamp = monotonicH264TimestampUs(timeKey, this.#lastTimestampUs);
    this.#lastTimestampUs = timestamp;
    return timestamp;
  }
}

// ---------- Cached frame state ----------

/**
 * Cached state for the last successfully decoded frame.
 * - Raw frames retain the source pixel bytes so rawDecodeOptions changes
 *   can re-decode without a new incoming frame.
 * - Compressed / h264 frames retain an ImageBitmap so renderOptions /
 *   viewport changes can redraw without re-decoding.
 */
type CachedFrame =
  | {
      kind: 'raw';
      width: number;
      height: number;
      encoding: string;
      step: number;
      isBigEndian: boolean;
      data: Uint8Array<ArrayBuffer>;
      receiveTime: Time;
    }
  | {
      kind: 'bitmap';
      width: number;
      height: number;
      encoding: string;
      bitmap: ImageBitmap;
      receiveTime: Time;
    };

// ---------- Main runtime ----------

class ImageRenderWorkerRuntime {
  #canvas: OffscreenCanvas | null = null;
  #ctx: OffscreenCanvasRenderingContext2D | null = null;
  #bufferCanvas = new OffscreenCanvas(1, 1);
  #bufferCtx = this.#bufferCanvas.getContext('2d', { alpha: false });
  #renderOptions: ImageRenderOptions = { ...DEFAULT_RENDER_OPTIONS };
  #viewport: ImageViewport = { ...DEFAULT_VIEWPORT };
  #rawDecodeOptions: Partial<RawImageDecodeOptions> = {};
  #pendingFrame: ImageWorkerFrameEnvelope | null = null;
  #pendingH264Frames: ImageWorkerFrameEnvelope[] = [];
  #isProcessing = false;
  #decoder: WorkerH264Decoder;
  #pendingDecodedH264: {
    videoFrame: VideoFrame;
    sourceFrame: ImageWorkerFrameEnvelope;
  } | null = null;
  #h264RenderTimer: ReturnType<typeof setTimeout> | null = null;
  #isRenderingH264 = false;
  #lastPostedUiPhase: ImageSurfaceStatus['phase'] = 'idle';
  #haltUntilReset = false;
  /** Reused RGBA buffer for raw frames; resized as needed. */
  #rawRgba: Uint8ClampedArray<ArrayBuffer> | null = null;
  #rawImageData: ImageData | null = null;
  /** MIME keys already probed with ImageDecoder.isTypeSupported. */
  #imageDecoderMimeSupported = new Map<string, boolean>();
  /** The last decoded frame retained for instant-redraw on option changes. */
  #cachedFrame: CachedFrame | null = null;
  #h264Pressure: H264PressureState = initialH264PressureState();
  #h264DecodeMs = 0;
  #h264WaitingForIdr = false;
  #h264WaitingForIdrSince: number | null = null;
  #h264ConfigBeforeIdr: ImageWorkerFrameEnvelope[] = [];
  #h264RecentConfig: ImageWorkerFrameEnvelope[] = [];
  #h264NeedsResync = false;
  /**
   * Leading `#pendingH264Frames` entries that form an in-flight bootstrap GOP.
   * They are a dependency chain that cannot be shortened, so backpressure must
   * never discard them; doing so throws away the only decodable prefix and
   * leaves the panel waiting for a random-access point it already had.
   */
  #h264ProtectedQueueCount = 0;
  /**
   * Startup GOP retained until the decoder produces its first output frame, so
   * a one-way decoder strategy fallback (H.265 Annex-B -> hvcC or hardware ->
   * software) can immediately replay from the IRAP/IDR in memory without
   * flashing an error or round-tripping through bootstrap cooldowns.
   */
  #h264StartupGopFrames: ImageWorkerFrameEnvelope[] = [];
  #h264LastEnqueuedTimeNs: bigint | null = null;
  #h264FrameIntervalMs = 0;
  #lastH264BootstrapRequestAt = -Infinity;
  /** Stall watchdog: playing time since the last visible H.264 progress. */
  #h264StallWatch = new H264StallWatch();
  #lastH264RenderAt = -Infinity;
  #lastH264BitmapAt = -Infinity;
  #droppedH264Frames = 0;
  #renderedH264Frames = 0;
  #h264ResyncCount = 0;
  #lastH264ResyncAt = -Infinity;
  #playbackTimeNs: bigint | null = null;
  #lastDecodedH264TimeNs: bigint | null = null;
  #isPlaying = false;
  #lastMetricsAt = -Infinity;
  #epoch = 0;

  public constructor() {
    if (!this.#bufferCtx) {
      throw new Error('Buffer canvas context is unavailable in worker');
    }
    this.#decoder = new WorkerH264Decoder({
      output: (output) => this.#handleH264Output(output),
      error: (error) => this.#handleH264DecoderError(error),
      dequeue: () => {
        this.#updateH264Pressure();
        void this.#drainLatestFrame();
      },
    });
  }

  public handle(message: ImageRenderWorkerRequest): void {
    switch (message.type) {
      case 'init':
        this.#canvas = message.canvas;
        // Keep double-buffered compositor synchronization (avoid `desynchronized: true`),
        // which causes front-buffer black flashes on macOS Metal / Windows D3D when
        // drawing hardware-decoded VideoFrames across multiple concurrent panels.
        this.#ctx = message.canvas.getContext('2d', {
          alpha: false,
        });
        if (!this.#ctx) {
          throw new Error('Canvas 2D context is unavailable in worker');
        }
        this.#applyViewport();
        this.#clearCanvas();
        this.#emitStatus({ phase: 'idle' });
        return;

      case 'viewport':
        this.#viewport = message.viewport;
        this.#applyViewport();
        this.#redrawCachedFrame();
        return;

      case 'renderOptions':
        this.#renderOptions = message.options;
        this.#redrawCachedFrame();
        return;

      case 'rawDecodeOptions':
        this.#rawDecodeOptions = message.options;
        // Re-decode and redraw immediately if we have a cached raw frame.
        this.#redrawRawCached();
        return;

      case 'playback':
        this.#playbackTimeNs = timeToKey(message.currentTime);
        this.#isPlaying = message.isPlaying;
        this.#h264StallWatch.setPlaying(message.isPlaying, performance.now());
        this.#updateH264Pressure();
        this.#trimPendingH264FramesIfNeeded();
        this.#reportH264StallIfDue();
        this.#emitMetricsIfDue();
        return;

      case 'frame':
        if (this.#haltUntilReset) {
          return;
        }
        this.#enqueueFrame(message.frame);
        if (!this.#isProcessing) {
          void this.#drainLatestFrame();
        }
        return;

      case 'bootstrapH264':
        this.#bootstrapH264(message.frames, message.preserveFrame === true);
        return;

      case 'reset':
        this.#epoch += 1;
        this.#pendingFrame = null;
        this.#pendingH264Frames = [];
        this.#h264ProtectedQueueCount = 0;
        this.#h264StartupGopFrames = [];
        this.#disposePendingH264Output();
        this.#haltUntilReset = false;
        this.#resetH264RuntimeState();
        if (!message.preserveFrame) {
          this.#h264RecentConfig = [];
          this.#h264ConfigBeforeIdr = [];
          this.#decoder.clearStreamState();
        } else {
          this.#decoder.reset();
        }
        this.#disposeAuxiliaryDecodeState();
        if (!message.preserveFrame) {
          this.#disposeCachedBitmap();
          this.#cachedFrame = null;
          this.#clearCanvas();
          this.#emitStatus({ phase: 'idle' });
        }
        return;

      case 'dispose':
        this.#epoch += 1;
        this.#pendingFrame = null;
        this.#pendingH264Frames = [];
        this.#h264ProtectedQueueCount = 0;
        this.#h264StartupGopFrames = [];
        this.#disposePendingH264Output();
        this.#haltUntilReset = false;
        this.#decoder.dispose();
        this.#disposeAuxiliaryDecodeState();
        this.#disposeCachedBitmap();
        this.#cachedFrame = null;
        self.close();
        return;
    }
  }

  #bootstrapH264(frames: ImageWorkerFrameEnvelope[], preserveFrame: boolean): void {
    this.#epoch += 1;
    this.#pendingFrame = null;
    this.#pendingH264Frames = [];
    this.#h264ProtectedQueueCount = 0;
    this.#h264StartupGopFrames = [];
    this.#disposePendingH264Output();
    this.#haltUntilReset = false;
    this.#resetH264RuntimeState();
    if (preserveFrame) {
      this.#decoder.softReset();
    } else {
      this.#decoder.reset();
    }
    if (!preserveFrame) {
      this.#disposeCachedBitmap();
      this.#cachedFrame = null;
      this.#clearCanvas();
      this.#emitStatus({ phase: 'idle' });
    }

    const videoFrames = frames.filter(isH264Frame).slice(0, H264_SEEK_MAX_FRAMES);
    if (
      videoFrames.length === 0 ||
      !videoFrames.some((frame) => containsVideoIdrNal(frameVideoCodec(frame), frame.data))
    ) {
      this.#beginWaitForH264Idr();
      this.#emitMetricsIfDue(true);
      return;
    }

    for (const frame of videoFrames) {
      this.#enqueueH264Frame(frame, { applyBackpressure: false });
    }
    this.#h264ProtectedQueueCount = this.#pendingH264Frames.length;
    // The decoder now stands at the batch's last frame: the next live frame is
    // judged against it (a paused forward seek right after this repair must not
    // decode its delta on these references).
    const position = h264StreamPosition(videoFrames.map((frame) => timeToKey(frame.receiveTime)));
    this.#h264LastEnqueuedTimeNs = position.lastTimeNs;
    this.#h264FrameIntervalMs = position.frameIntervalMs;

    this.#emitMetricsIfDue(true);
    if (!this.#isProcessing) {
      void this.#drainLatestFrame();
    }
  }

  #enqueueH264Frame(
    frame: ImageWorkerFrameEnvelope,
    options: { applyBackpressure?: boolean } = {},
  ): void {
    const live = options.applyBackpressure !== false;
    const codec = frameVideoCodec(frame);
    this.#h264RecentConfig = updateH264ConfigPackets(this.#h264RecentConfig, frame);
    if (live) {
      this.#trackH264Cadence(frame);
    }
    if (this.#h264WaitingForIdr && !containsVideoIdrNal(codec, frame.data)) {
      if (isVideoConfigOnly(codec, frame.data)) {
        this.#h264ConfigBeforeIdr = updateH264ConfigPackets(
          this.#h264ConfigBeforeIdr,
          frame,
        );
        return;
      }
      this.#droppedH264Frames += 1;
      if (live) {
        this.#requestH264BootstrapIfIdrWaitStalled();
        this.#emitMetricsIfDue();
      }
      return;
    }
    if (containsVideoIdrNal(codec, frame.data)) {
      this.#clearWaitForH264Idr();
      if (this.#h264ConfigBeforeIdr.length > 0) {
        this.#pendingH264Frames.push(...this.#h264ConfigBeforeIdr);
        this.#h264ConfigBeforeIdr = [];
      }
    }
    this.#pendingH264Frames.push(frame);
    if (live) {
      this.#updateH264Pressure();
      this.#trimPendingH264FramesIfNeeded();
      this.#emitMetricsIfDue();
    }
  }

  /**
   * Track the stream's frame cadence and detect breaks in it. A delta frame that
   * follows a gap references pictures this decoder never saw (forward seek, loop
   * wrap, or a skipped backlog), so it must not be fed to the decoder.
   */
  #trackH264Cadence(frame: ImageWorkerFrameEnvelope): void {
    const frameTimeNs = timeToKey(frame.receiveTime);
    const previousNs = this.#h264LastEnqueuedTimeNs;
    this.#h264LastEnqueuedTimeNs = frameTimeNs;
    if (previousNs == null) {
      // Arm the stall watchdog from the first live frame.
      this.#h264StallWatch.arm(performance.now());
      return;
    }
    const gapMs = Number(frameTimeNs - previousNs) / 1_000_000;
    if (gapMs <= 0) {
      return;
    }
    if (
      !containsVideoIdrNal(frameVideoCodec(frame), frame.data) &&
      isH264StreamDiscontinuity(gapMs, this.#h264FrameIntervalMs)
    ) {
      this.#droppedH264Frames += this.#pendingH264Frames.length;
      this.#pendingH264Frames = [];
      this.#h264ProtectedQueueCount = 0;
      this.#beginWaitForH264Idr();
      this.#resyncH264Decoder();
      this.#requestH264Bootstrap();
      // Leave the cadence estimate untouched so the jump does not become the
      // baseline for the next continuity check.
      return;
    }
    this.#h264FrameIntervalMs = updateDecodeDurationEwma(this.#h264FrameIntervalMs, gapMs);
  }

  #beginWaitForH264Idr(): void {
    this.#h264WaitingForIdr = true;
    this.#h264WaitingForIdrSince = performance.now();
    this.#h264ConfigBeforeIdr = [...this.#h264RecentConfig];
  }

  #clearWaitForH264Idr(): void {
    this.#h264WaitingForIdr = false;
    this.#h264WaitingForIdrSince = null;
  }

  /**
   * Ask the panel for a bootstrap batch starting at the nearest *preceding* IDR.
   * Waiting for the next in-band IDR is not a recovery: recordings exist whose
   * keyframe interval is several seconds, and others carry exactly one IDR for
   * the whole file, so the wait can never end.
   */
  #requestH264Bootstrap(): void {
    const now = performance.now();
    if (now - this.#lastH264BootstrapRequestAt < H264_BOOTSTRAP_REQUEST_COOLDOWN_MS) {
      return;
    }
    this.#lastH264BootstrapRequestAt = now;
    workerScope.postMessage({ type: 'needsBootstrap' } satisfies ImageRenderWorkerEvent);
  }

  #requestH264BootstrapIfIdrWaitStalled(): void {
    const since = this.#h264WaitingForIdrSince;
    if (since == null || performance.now() - since < H264_IDR_WAIT_TIMEOUT_MS) {
      return;
    }
    this.#requestH264Bootstrap();
  }

  /**
   * Surface a stall instead of leaving a silently frozen canvas: every H.264
   * discard path only moves a metrics counter, so without this the panel looks
   * like a still image with no explanation.
   */
  #reportH264StallIfDue(): void {
    if (!this.#h264StallWatch.shouldReport(performance.now(), H264_STALL_REPORT_MS)) {
      return;
    }
    this.#emitStatus({ phase: 'stalled' });
    this.#requestH264Bootstrap();
  }

  #noteH264Progress(): void {
    this.#h264StallWatch.noteProgress(performance.now());
  }

  #enqueueFrame(frame: ImageWorkerFrameEnvelope): void {
    if (!isH264Frame(frame)) {
      this.#pendingFrame = frame;
      return;
    }
    this.#enqueueH264Frame(frame);
  }

  #trimPendingH264FramesIfNeeded(): void {
    if (this.#h264ProtectedQueueCount > 0) {
      // An in-flight bootstrap GOP is still draining. Its frames are a
      // dependency chain, and a bootstrap batch legitimately exceeds the live
      // queue bounds, so trimming here would discard the decodable prefix that
      // was just fetched.
      return;
    }
    const queueSpanMs = h264QueueSpanMs(this.#pendingH264Frames);
    const hardLimitExceeded = isH264HardLimitExceeded(
      this.#pendingH264Frames.length,
      queueSpanMs,
    );
    const pressureTrim =
      this.#h264Pressure.mode === 'degraded' &&
      (this.#pendingH264Frames.length > H264_DEGRADED_TRIM_FRAMES ||
        queueSpanMs > H264_DEGRADED_TRIM_SPAN_MS);
    if (!hardLimitExceeded && !pressureTrim) {
      return;
    }

    const selection = selectLatestCompleteH264Gop(
      this.#pendingH264Frames,
      this.#h264RecentConfig,
    );
    const resyncAllowed =
      hardLimitExceeded ||
      performance.now() - this.#lastH264ResyncAt >= H264_RESYNC_COOLDOWN_MS;
    if (selection.resync && resyncAllowed) {
      this.#pendingH264Frames = selection.frames;
      this.#resyncH264Decoder();
      this.#droppedH264Frames += selection.droppedFrames;
    }

    if (
      isH264HardLimitExceeded(
        this.#pendingH264Frames.length,
        h264QueueSpanMs(this.#pendingH264Frames),
      )
    ) {
      this.#waitForNextH264Idr();
      return;
    }

    if (!selection.resync) {
      // No newer complete GOP exists. Preserve every dependent delta in the
      // current GOP while pressure is soft. The hard-limit branch above drops
      // the complete backlog rather than decoding a truncated dependency chain.
      return;
    }
  }

  #waitForNextH264Idr(): void {
    const plan = applyH264HardLimit(this.#pendingH264Frames, true);
    this.#droppedH264Frames += plan.droppedFrames;
    this.#pendingH264Frames = plan.frames;
    this.#h264ProtectedQueueCount = 0;
    this.#beginWaitForH264Idr();
    this.#resyncH264Decoder();
    this.#updateH264Pressure();
    this.#emitMetricsIfDue(true);
    this.#requestH264Bootstrap();
  }

  #takeNextFrame(): ImageWorkerFrameEnvelope | null {
    const h264Frame = this.#pendingH264Frames.shift();
    if (h264Frame) {
      if (this.#h264ProtectedQueueCount > 0) {
        this.#h264ProtectedQueueCount -= 1;
      }
      return h264Frame;
    }
    const frame = this.#pendingFrame;
    this.#pendingFrame = null;
    return frame;
  }

  async #drainLatestFrame(): Promise<void> {
    if (this.#isProcessing) {
      return;
    }
    this.#isProcessing = true;
    const epoch = this.#epoch;
    try {
      let frame: ImageWorkerFrameEnvelope | null;
      while (true) {
        if (
          this.#pendingH264Frames.length > 0 &&
          this.#decoder.decodeQueueSize >= H264_DECODE_QUEUE_HIGH_WATER
        ) {
          break;
        }
        frame = this.#takeNextFrame();
        if (!frame) {
          break;
        }
        if (epoch !== this.#epoch) {
          break;
        }
        if (isH264Frame(frame) && this.#h264NeedsResync) {
          this.#resyncH264Decoder();
          this.#h264NeedsResync = false;
        }
        await this.#decodeAndRender(frame, epoch);
        if (this.#haltUntilReset) {
          this.#pendingFrame = null;
          this.#pendingH264Frames = [];
          break;
        }
      }
    } finally {
      this.#isProcessing = false;
      if (
        this.#pendingFrame ||
        (this.#pendingH264Frames.length > 0 &&
          this.#decoder.decodeQueueSize < H264_DECODE_QUEUE_HIGH_WATER)
      ) {
        void this.#drainLatestFrame();
      }
    }
  }

  async #decodeAndRender(frame: ImageWorkerFrameEnvelope, epoch: number): Promise<void> {
    this.#emitStatus({ phase: 'decoding', receiveTime: frame.receiveTime });
    try {
      if (frame.kind === 'compressed') {
        const bytes = ensureOwnedBytes(frame.data);
        if (bytes.byteLength === 0) {
          throw new Error(`Compressed image payload is empty: ${frame.format}`);
        }

        // ROS compressedDepth: PNG → 16UC1/32FC1, then same colormap path as RawImage.
        if (isCompressedDepthFormat(frame.format)) {
          const decoded = await decodeCompressedDepth(bytes, frame.format);
          if (epoch !== this.#epoch) {
            return;
          }
          this.#renderRawFrame({
            receiveTime: frame.receiveTime,
            encoding: decoded.encoding,
            width: decoded.width,
            height: decoded.height,
            step: decoded.step,
            isBigEndian: decoded.isBigEndian,
            data: ensureOwnedBytes(decoded.data),
          });
          return;
        }

        const kind = getCompressedKind(frame.format);
        const sortKey = timeToKey(frame.receiveTime);

        if (isVideoCodecKind(kind)) {
          if (!this.#decoder.hasProducedOutput) {
            if (containsVideoIdrNal(kind, bytes)) {
              const prefixConfig = this.#h264StartupGopFrames.filter(
                (entry) =>
                  entry.kind === 'compressed' &&
                  isVideoConfigOnly(kind, entry.data),
              );
              this.#h264StartupGopFrames = [...prefixConfig, frame];
            } else if (isVideoConfigOnly(kind, bytes)) {
              if (!this.#h264StartupGopFrames.some((entry) => entry.kind === 'compressed' && containsVideoIdrNal(kind, entry.data))) {
                this.#h264StartupGopFrames = updateH264ConfigPackets(
                  this.#h264StartupGopFrames,
                  frame,
                );
              }
            } else if (
              this.#h264StartupGopFrames.length > 0 &&
              this.#h264StartupGopFrames.length < H264_SEEK_MAX_FRAMES
            ) {
              this.#h264StartupGopFrames.push(frame);
            }
          }
          await this.#decoder.submitFrame(frame, bytes, sortKey, kind);
          if (epoch !== this.#epoch) {
            return;
          }
          this.#updateH264Pressure();
          this.#emitMetricsIfDue();
          return;
        }

        const imageSource = await withTimeout(
          this.#decodeCompressed(bytes, frame.format),
          OUTPUT_TIMEOUT_MS,
          `Compressed image decode timed out: ${frame.format}`,
          closeCanvasImageSource,
        );
        if (discardStaleAsyncResult(imageSource, epoch, this.#epoch)) {
          return;
        }
        const width = 'displayWidth' in imageSource ? imageSource.displayWidth : imageSource.width;
        const height = 'displayHeight' in imageSource ? imageSource.displayHeight : imageSource.height;
        let bitmap: ImageBitmap;
        if (isImageBitmap(imageSource)) {
          bitmap = imageSource;
        } else {
          try {
            bitmap = await withTimeout(
              createImageBitmap(imageSource as ImageBitmapSource),
              OUTPUT_TIMEOUT_MS,
              `Compressed image bitmap creation timed out: ${frame.format}`,
              closeImageBitmap,
            );
          } finally {
            closeCanvasImageSource(imageSource);
          }
          if (discardStaleAsyncResult(bitmap, epoch, this.#epoch)) {
            return;
          }
        }
        this.#storeBitmap(bitmap, width, height, frame.format, frame.receiveTime);
        this.#drawBitmap(bitmap, width, height);
        this.#emitStatus({
          phase: 'ready',
          width,
          height,
          encoding: frame.format,
          receiveTime: frame.receiveTime,
        });
        return;
      }

      // Raw frame
      const bytes = ensureOwnedBytes(frame.data);
      this.#renderRawFrame({
        receiveTime: frame.receiveTime,
        encoding: frame.encoding,
        width: frame.width,
        height: frame.height,
        step: frame.step ?? (frame.width * bytesPerPixel(frame.encoding)),
        isBigEndian: frame.isBigEndian ?? false,
        data: bytes,
      });
    } catch (error) {
      if (epoch !== this.#epoch) {
        return;
      }
      if (isH264Frame(frame)) {
        this.#droppedH264Frames += 1;
        this.#handleH264DecoderError(
          error instanceof Error ? error : new Error(String(error)),
        );
        return;
      }
      this.#haltUntilReset = true;
      this.#emitStatus({
        phase: 'error',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  #handleH264Output(output: {
    videoFrame: VideoFrame;
    sourceFrame: ImageWorkerFrameEnvelope;
    decodeMs: number;
  }): void {
    this.#h264StartupGopFrames = [];
    const frameTimeNs = timeToKey(output.sourceFrame.receiveTime);
    this.#lastDecodedH264TimeNs = frameTimeNs;
    this.#h264DecodeMs = updateDecodeDurationEwma(this.#h264DecodeMs, output.decodeMs);

    // Newest-wins: the freshest decoded frame always takes the paint slot, so the
    // canvas keeps advancing no matter how far behind the playhead the pipeline
    // runs. Lateness alone is never a reason to discard output.
    const pending = this.#pendingDecodedH264;
    if (pending) {
      if (isSupersededH264Output(frameTimeNs, timeToKey(pending.sourceFrame.receiveTime))) {
        output.videoFrame.close();
        this.#droppedH264Frames += 1;
        this.#updateH264Pressure();
        this.#emitMetricsIfDue();
        return;
      }
      pending.videoFrame.close();
      this.#droppedH264Frames += 1;
    }
    this.#pendingDecodedH264 = {
      videoFrame: output.videoFrame,
      sourceFrame: output.sourceFrame,
    };
    this.#scheduleH264Render();
    this.#updateH264Pressure();
    this.#emitMetricsIfDue();
  }

  #scheduleH264Render(): void {
    if (this.#isRenderingH264 || this.#h264RenderTimer != null || !this.#pendingDecodedH264) {
      return;
    }
    const renderIntervalMs =
      this.#h264Pressure.mode === 'normal'
        ? H264_RENDER_INTERVAL_MS
        : H264_PRESSURED_RENDER_INTERVAL_MS;
    const delayMs = Math.max(
      0,
      renderIntervalMs - (performance.now() - this.#lastH264RenderAt),
    );
    if (delayMs <= 0) {
      void this.#renderPendingH264Output();
      return;
    }
    this.#h264RenderTimer = setTimeout(() => {
      this.#h264RenderTimer = null;
      void this.#renderPendingH264Output();
    }, delayMs);
  }

  async #renderPendingH264Output(): Promise<void> {
    if (this.#isRenderingH264) {
      return;
    }
    const pending = this.#pendingDecodedH264;
    this.#pendingDecodedH264 = null;
    if (!pending) {
      return;
    }
    this.#isRenderingH264 = true;
    const { videoFrame, sourceFrame } = pending;
    const epoch = this.#epoch;
    const now = performance.now();
    try {
      const width = videoFrame.displayWidth || videoFrame.codedWidth;
      const height = videoFrame.displayHeight || videoFrame.codedHeight;
      this.#drawCanvasImageSource(videoFrame, width, height);
      this.#lastH264RenderAt = now;
      this.#renderedH264Frames += 1;
      this.#noteH264Progress();
      this.#emitStatus({
        phase: 'ready',
        width,
        height,
        encoding: sourceFrame.kind === 'compressed' ? sourceFrame.format : 'h264',
        receiveTime: sourceFrame.receiveTime,
      });

      const shouldCacheBitmap =
        !this.#cachedFrame ||
        (this.#h264Pressure.mode === 'normal' &&
          now - this.#lastH264BitmapAt >= H264_BITMAP_CACHE_INTERVAL_MS);
      if (shouldCacheBitmap) {
        try {
          const bitmap = await createImageBitmap(videoFrame);
          if (discardStaleAsyncResult(bitmap, epoch, this.#epoch)) {
            return;
          }
          this.#storeBitmap(
            bitmap,
            width,
            height,
            sourceFrame.kind === 'compressed' ? sourceFrame.format : 'h264',
            sourceFrame.receiveTime,
          );
          this.#lastH264BitmapAt = now;
        } catch {
          // The frame is already visible; resize caching is optional.
        }
      }
    } finally {
      videoFrame.close();
      this.#isRenderingH264 = false;
      this.#emitMetricsIfDue();
      if (this.#pendingDecodedH264) {
        this.#scheduleH264Render();
      }
    }
  }

  #handleH264DecoderError(error: Error): void {
    console.warn('ImageRenderWorker: video decode failed', error);
    if (error instanceof VideoCodecUnsupportedError) {
      this.#haltUntilReset = true;
      this.#pendingFrame = null;
      this.#pendingH264Frames = [];
      this.#h264ProtectedQueueCount = 0;
      this.#h264StartupGopFrames = [];
      this.#resyncH264Decoder(true);
      this.#emitStatus({ phase: 'error', message: error.message });
      this.#emitMetricsIfDue(true);
      return;
    }
    const switchedStrategy = this.#decoder.noteError();
    this.#resyncH264Decoder(true);
    if (switchedStrategy && this.#h264StartupGopFrames.length > 0) {
      const replay = this.#h264StartupGopFrames;
      this.#h264StartupGopFrames = [];
      this.#pendingH264Frames = [...replay, ...this.#pendingH264Frames].slice(
        0,
        H264_SEEK_MAX_FRAMES,
      );
      this.#h264ProtectedQueueCount = Math.min(replay.length, this.#pendingH264Frames.length);
      this.#clearWaitForH264Idr();
      this.#emitMetricsIfDue(true);
      if (!this.#isProcessing) {
        void this.#drainLatestFrame();
      }
      return;
    }
    this.#h264StartupGopFrames = [];
    const recovery = selectLatestCompleteH264Gop(
      this.#pendingH264Frames,
      this.#h264RecentConfig,
      true,
    );
    if (recovery.resync) {
      this.#pendingH264Frames = recovery.frames;
      this.#h264ProtectedQueueCount = 0;
      this.#clearWaitForH264Idr();
      this.#droppedH264Frames += recovery.droppedFrames;
      void this.#drainLatestFrame();
    } else {
      this.#droppedH264Frames += this.#pendingH264Frames.length;
      this.#pendingH264Frames = [];
      this.#h264ProtectedQueueCount = 0;
      this.#beginWaitForH264Idr();
      // Nothing in the queue can restart decoding, and the next in-band IDR may
      // never arrive, so pull a fresh GOP from before the current playhead.
      this.#requestH264Bootstrap();
    }
    if (this.#renderedH264Frames === 0 && !this.#cachedFrame) {
      this.#emitStatus({ phase: 'error', message: error.message });
    }
    this.#emitMetricsIfDue(true);
  }

  #resyncH264Decoder(hard = false): void {
    if (hard) {
      this.#decoder.reset();
    } else {
      this.#decoder.softReset();
    }
    this.#disposePendingH264Output();
    this.#h264NeedsResync = false;
    this.#h264ResyncCount += 1;
    this.#lastH264ResyncAt = performance.now();
  }

  #disposePendingH264Output(): void {
    if (this.#h264RenderTimer != null) {
      clearTimeout(this.#h264RenderTimer);
      this.#h264RenderTimer = null;
    }
    this.#pendingDecodedH264?.videoFrame.close();
    this.#pendingDecodedH264 = null;
  }

  #updateH264Pressure(): void {
    const previousMode = this.#h264Pressure.mode;
    // While waiting for a keyframe (e.g. right after a forward seek), the last
    // decoded timestamp is from before the jump and does not indicate decoder overload.
    const mediaLagMs =
      !this.#isPlaying || this.#h264WaitingForIdr || this.#lastDecodedH264TimeNs == null
        ? 0
        : decodedFrameLatenessMs(this.#playbackTimeNs, this.#lastDecodedH264TimeNs);
    this.#h264Pressure = updateH264Pressure(this.#h264Pressure, {
      queueFrames: this.#pendingH264Frames.length,
      queueSpanMs: h264QueueSpanMs(this.#pendingH264Frames),
      decodeMs: this.#h264DecodeMs,
      decodeQueueSize: this.#decoder.decodeQueueSize,
      mediaLagMs,
    });
    if (previousMode !== this.#h264Pressure.mode) {
      this.#emitMetricsIfDue(true);
    }
  }

  #resetH264RuntimeState(): void {
    this.#h264Pressure = initialH264PressureState();
    this.#h264DecodeMs = 0;
    // After close()/configure(), WebCodecs requires the next VCL chunk to be an
    // IDR. Keep recent SPS/PPS so a bare IDR can still reconfigure the decoder.
    this.#beginWaitForH264Idr();
    this.#h264NeedsResync = false;
    this.#h264LastEnqueuedTimeNs = null;
    this.#h264FrameIntervalMs = 0;
    this.#h264StallWatch.reset();
    // #lastH264BootstrapRequestAt is intentionally preserved: a bootstrap runs
    // through here, so clearing it would let a bootstrap that fails to produce
    // output immediately request another one.
    this.#lastH264RenderAt = -Infinity;
    this.#lastH264BitmapAt = -Infinity;
    this.#droppedH264Frames = 0;
    this.#renderedH264Frames = 0;
    this.#h264ResyncCount = 0;
    this.#lastH264ResyncAt = -Infinity;
    this.#lastDecodedH264TimeNs = null;
    this.#lastMetricsAt = -Infinity;
  }

  #emitMetricsIfDue(force = false): void {
    this.#decoder.sweepPending();
    const now = performance.now();
    if (!force && now - this.#lastMetricsAt < METRICS_INTERVAL_MS) {
      return;
    }
    this.#lastMetricsAt = now;
    const mediaLagMs =
      this.#lastDecodedH264TimeNs == null
        ? 0
        : decodedFrameLatenessMs(this.#playbackTimeNs, this.#lastDecodedH264TimeNs);
    const metrics: ImageRenderMetrics = {
      pressureMode: this.#h264Pressure.mode,
      queueFrames: this.#pendingH264Frames.length,
      queueSpanMs: h264QueueSpanMs(this.#pendingH264Frames),
      decodeMs: this.#h264DecodeMs,
      droppedFrames: this.#droppedH264Frames,
      renderedFrames: this.#renderedH264Frames,
      decodeQueueSize: this.#decoder.decodeQueueSize,
      mediaLagMs,
      resyncCount: this.#h264ResyncCount,
      waitingForIdr: this.#h264WaitingForIdr,
      codec: this.#decoder.codec,
    };
    workerScope.postMessage({ type: 'metrics', metrics } satisfies ImageRenderWorkerEvent);
  }

  #renderRawFrame(frame: {
    receiveTime: Time;
    encoding: string;
    width: number;
    height: number;
    step: number;
    isBigEndian: boolean;
    data: Uint8Array<ArrayBuffer>;
  }): void {
    const pixelBytes = frame.width * frame.height * 4;
    let rgba = this.#rawRgba;
    if (!rgba || rgba.length !== pixelBytes) {
      rgba = new Uint8ClampedArray(pixelBytes);
      this.#rawRgba = rgba;
    }
    if (!this.#rawImageData || this.#rawImageData.width !== frame.width || this.#rawImageData.height !== frame.height) {
      this.#rawImageData = new ImageData(rgba, frame.width, frame.height);
    }

    decodeRawImage(
      {
        encoding: frame.encoding,
        width: frame.width,
        height: frame.height,
        step: frame.step,
        is_bigendian: frame.isBigEndian,
        data: frame.data,
      },
      rgba,
      this.#rawDecodeOptions,
    );

    this.#disposeCachedBitmap();
    this.#cachedFrame = {
      kind: 'raw',
      width: frame.width,
      height: frame.height,
      encoding: frame.encoding,
      step: frame.step,
      isBigEndian: frame.isBigEndian,
      data: frame.data,
      receiveTime: frame.receiveTime,
    };

    this.#drawRawImageData(frame.width, frame.height);
    this.#emitStatus({
      phase: 'ready',
      width: frame.width,
      height: frame.height,
      encoding: frame.encoding,
      receiveTime: frame.receiveTime,
    });
  }

  /** Re-decode the last raw frame with current rawDecodeOptions and redraw. */
  #redrawRawCached(): void {
    const cached = this.#cachedFrame;
    if (!cached || cached.kind !== 'raw') {
      return;
    }
    const pixelBytes = cached.width * cached.height * 4;
    let rgba = this.#rawRgba;
    if (!rgba || rgba.length !== pixelBytes) {
      rgba = new Uint8ClampedArray(pixelBytes);
      this.#rawRgba = rgba;
    }
    if (!this.#rawImageData || this.#rawImageData.width !== cached.width || this.#rawImageData.height !== cached.height) {
      this.#rawImageData = new ImageData(rgba, cached.width, cached.height);
    }
    try {
      decodeRawImage(
        {
          encoding: cached.encoding,
          width: cached.width,
          height: cached.height,
          step: cached.step,
          is_bigendian: cached.isBigEndian,
          data: cached.data,
        },
        rgba,
        this.#rawDecodeOptions,
      );
      this.#drawRawImageData(cached.width, cached.height);
      this.#emitStatus({
        phase: 'ready',
        width: cached.width,
        height: cached.height,
        encoding: cached.encoding,
        receiveTime: cached.receiveTime,
      });
    } catch {
      // Ignore re-decode errors; the last successful frame is still visible.
    }
  }

  /** Redraw the cached frame with current renderOptions / viewport. */
  #redrawCachedFrame(): void {
    const cached = this.#cachedFrame;
    if (!cached) {
      // Never wipe an already-rendered video canvas to solid black if the
      // optional resize bitmap cache has not been populated yet.
      if (this.#renderedH264Frames === 0 && this.#lastPostedUiPhase === 'idle') {
        this.#clearCanvas();
      }
      return;
    }
    if (cached.kind === 'raw') {
      this.#drawRawImageData(cached.width, cached.height);
      this.#emitStatus({
        phase: 'ready',
        width: cached.width,
        height: cached.height,
        encoding: cached.encoding,
        receiveTime: cached.receiveTime,
      });
    } else {
      this.#drawBitmap(cached.bitmap, cached.width, cached.height);
      this.#emitStatus({
        phase: 'ready',
        width: cached.width,
        height: cached.height,
        encoding: cached.encoding,
        receiveTime: cached.receiveTime,
      });
    }
  }

  #storeBitmap(bitmap: ImageBitmap, width: number, height: number, encoding: string, receiveTime: Time): void {
    this.#disposeCachedBitmap();
    this.#cachedFrame = { kind: 'bitmap', width, height, encoding, bitmap, receiveTime };
  }

  #disposeCachedBitmap(): void {
    if (this.#cachedFrame?.kind === 'bitmap') {
      this.#cachedFrame.bitmap.close();
    }
  }

  async #decodeCompressed(
    data: Uint8Array<ArrayBuffer>,
    format: string,
  ): Promise<ImageBitmap | VideoFrame> {
    const mime = normalizeCompressedMime(format, data);
    if (typeof ImageDecoder !== 'undefined') {
      let supported = this.#imageDecoderMimeSupported.get(mime);
      if (supported === undefined) {
        supported = await ImageDecoder.isTypeSupported(mime);
        this.#imageDecoderMimeSupported.set(mime, supported);
      }
      if (supported) {
        const decoder = new ImageDecoder({ type: mime, data });
        try {
          const { image } = await decoder.decode({ frameIndex: 0 });
          return image;
        } finally {
          decoder.close();
        }
      }
    }
    return createImageBitmap(new Blob([data], { type: mime }));
  }

  #disposeAuxiliaryDecodeState(): void {
    this.#imageDecoderMimeSupported.clear();
    this.#rawRgba = null;
    this.#rawImageData = null;
  }

  #emitStatus(status: ImageSurfaceStatus): void {
    if (status.phase === 'decoding') {
      if (this.#lastPostedUiPhase !== 'idle' && this.#lastPostedUiPhase !== 'error') {
        return;
      }
    }
    this.#lastPostedUiPhase = status.phase;
    const event: ImageRenderWorkerEvent = { type: 'status', status };
    workerScope.postMessage(event);
  }

  #drawRawImageData(width: number, height: number): void {
    ensureBufferCanvas(this.#bufferCanvas, width, height);
    this.#bufferCtx!.putImageData(this.#rawImageData!, 0, 0);
    this.#drawCanvasImageSource(this.#bufferCanvas, width, height);
  }

  #drawBitmap(bitmap: ImageBitmap, width: number, height: number): void {
    this.#drawCanvasImageSource(bitmap, width, height);
  }

  #drawCanvasImageSource(source: CanvasImageSource, sourceWidth: number, sourceHeight: number): void {
    this.#applyViewport();
    const ctx = this.#ctx;
    const canvas = this.#canvas;
    if (!ctx || !canvas) {
      return;
    }
    const viewportWidth = this.#viewport.cssWidth || canvas.width / Math.max(1, this.#viewport.devicePixelRatio) || 1;
    const viewportHeight = this.#viewport.cssHeight || canvas.height / Math.max(1, this.#viewport.devicePixelRatio) || 1;
    const rotDeg = normalizeRotationDeg(this.#renderOptions.rotationDeg);
    const { w: logicalWidth, h: logicalHeight } = rotatedAabbSize(sourceWidth, sourceHeight, rotDeg);
    const scale =
      this.#renderOptions.fitMode === 'contain'
        ? Math.min(viewportWidth / logicalWidth, viewportHeight / logicalHeight)
        : Math.max(viewportWidth / logicalWidth, viewportHeight / logicalHeight);
    const drawWidth = Math.max(1, sourceWidth * scale);
    const drawHeight = Math.max(1, sourceHeight * scale);

    ctx.save();
    const renderDpr = this.#renderDevicePixelRatio();
    ctx.setTransform(renderDpr, 0, 0, renderDpr, 0, 0);
    ctx.fillStyle = this.#renderOptions.backgroundColor;
    if (rotDeg === 0) {
      // Paint only letterbox/pillarbox margins so the active video rectangle is
      // never transiently overwritten with solid black before `drawImage`.
      const left = (viewportWidth - drawWidth) / 2;
      const top = (viewportHeight - drawHeight) / 2;
      if (left > 0.5) {
        ctx.fillRect(0, 0, Math.ceil(left), viewportHeight);
        ctx.fillRect(Math.floor(left + drawWidth), 0, Math.ceil(viewportWidth - (left + drawWidth)), viewportHeight);
      }
      if (top > 0.5) {
        ctx.fillRect(0, 0, viewportWidth, Math.ceil(top));
        ctx.fillRect(0, Math.floor(top + drawHeight), viewportWidth, Math.ceil(viewportHeight - (top + drawHeight)));
      }
    } else {
      ctx.fillRect(0, 0, viewportWidth, viewportHeight);
    }
    ctx.imageSmoothingEnabled = this.#renderOptions.smoothing;
    ctx.imageSmoothingQuality =
      this.#renderOptions.smoothing && this.#h264Pressure.mode === 'normal' ? 'high' : 'low';
    ctx.translate(viewportWidth / 2, viewportHeight / 2);
    ctx.rotate((rotDeg * Math.PI) / 180);
    ctx.scale(this.#renderOptions.flipHorizontal ? -1 : 1, this.#renderOptions.flipVertical ? -1 : 1);
    ctx.drawImage(source, -drawWidth / 2, -drawHeight / 2, drawWidth, drawHeight);
    ctx.restore();
  }

  #applyViewport(): void {
    if (!this.#canvas) {
      return;
    }
    const renderDpr = this.#renderDevicePixelRatio();
    const pixelWidth = Math.max(1, Math.round(Math.max(0, this.#viewport.cssWidth) * renderDpr));
    const pixelHeight = Math.max(1, Math.round(Math.max(0, this.#viewport.cssHeight) * renderDpr));
    if (this.#canvas.width !== pixelWidth) {
      this.#canvas.width = pixelWidth;
    }
    if (this.#canvas.height !== pixelHeight) {
      this.#canvas.height = pixelHeight;
    }
  }

  #renderDevicePixelRatio(): number {
    // Keep the backing store DPR stable across pressure transitions: mutating
    // canvas.width/height mid-playback destroys and reallocates the GPU surface
    // on every transition, causing stalls and black flashes on HiDPI displays.
    return Math.min(2, Math.max(1, this.#viewport.devicePixelRatio));
  }

  #clearCanvas(): void {
    if (!this.#ctx || !this.#canvas) {
      return;
    }
    this.#ctx.save();
    this.#ctx.setTransform(1, 0, 0, 1, 0, 0);
    this.#ctx.clearRect(0, 0, this.#canvas.width, this.#canvas.height);
    this.#ctx.fillStyle = this.#renderOptions.backgroundColor;
    this.#ctx.fillRect(0, 0, this.#canvas.width, this.#canvas.height);
    this.#ctx.restore();
  }
}

// ---------- Helpers ----------

function bytesPerPixel(encoding: string): number {
  const lower = encoding.trim().toLowerCase();
  switch (lower) {
    case 'rgb8':
    case 'bgr8':
    case '8uc3':
      return 3;
    case 'rgba8':
    case 'bgra8':
    case '32fc1':
      return 4;
    case 'mono16':
    case '16uc1':
    case 'uyvy':
    case 'yuyv':
    case 'yuv422':
    case 'yuv422_yuy2':
      return 2;
    default:
      return 1;
  }
}

function ensureBufferCanvas(canvas: OffscreenCanvas, width: number, height: number): void {
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
}

function cloneBytes(data: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(data.byteLength));
  copy.set(data);
  return copy;
}

function ensureOwnedBytes(data: Uint8Array): Uint8Array<ArrayBuffer> {
  if (
    data.buffer instanceof ArrayBuffer &&
    data.byteOffset === 0 &&
    data.byteLength === data.buffer.byteLength
  ) {
    return data as Uint8Array<ArrayBuffer>;
  }
  return cloneBytes(data);
}

function isH264Frame(frame: ImageWorkerFrameEnvelope): boolean {
  return frame.kind === 'compressed' && isVideoCodecKind(getCompressedKind(frame.format));
}

function frameVideoCodec(frame: ImageWorkerFrameEnvelope): VideoCodecKind {
  return frame.kind === 'compressed' ? resolveVideoCodecFromFormat(frame.format) : 'h264';
}

function h264QueueSpanMs(frames: ImageWorkerFrameEnvelope[]): number {
  if (frames.length < 2) {
    return 0;
  }
  const first = frames.find(
    (frame) => !isH264Frame(frame) || !isVideoConfigOnly(frameVideoCodec(frame), frame.data),
  );
  const last = frames.findLast(
    (frame) => !isH264Frame(frame) || !isVideoConfigOnly(frameVideoCodec(frame), frame.data),
  );
  if (!first || !last) {
    return 0;
  }
  const spanNs = timeToKey(last.receiveTime) - timeToKey(first.receiveTime);
  return Math.max(0, Number(spanNs) / 1_000_000);
}

function timeToKey(time: Time): bigint {
  return BigInt(time.sec) * 1_000_000_000n + BigInt(time.nsec);
}

function closeCanvasImageSource(source: ImageBitmap | VideoFrame): void {
  source.close();
}

function closeImageBitmap(bitmap: ImageBitmap): void {
  bitmap.close();
}

function isImageBitmap(source: ImageBitmap | VideoFrame): source is ImageBitmap {
  return typeof ImageBitmap !== 'undefined' && source instanceof ImageBitmap;
}

// ---------- Bootstrap ----------

const runtime = new ImageRenderWorkerRuntime();
const workerScope = self as unknown as DedicatedWorkerGlobalScope;

workerScope.onmessage = (event: MessageEvent<ImageRenderWorkerRequest>) => {
  try {
    runtime.handle(event.data);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    workerScope.postMessage({
      type: 'status',
      status: { phase: 'error', message },
    } satisfies ImageRenderWorkerEvent);
  }
};
