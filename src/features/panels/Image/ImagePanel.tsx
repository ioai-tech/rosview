import React, { useEffect, useRef, useState } from 'react';
import { useIntl } from 'react-intl';
import type { Player } from '@/core/types/player';
import { useMessagePipeline } from '@/core/pipeline/useMessagePipeline';
import type { MessageEvent as RosMessageEvent, Time } from '@/core/types/ros';
import { scheduleFrame } from '@/shared/utils/rafScheduler';
import { toNano } from '@/shared/utils/time';
import type { RawImageDecodeOptions } from './core/imageColorMode';
import type {
  ImageRenderMetrics,
  ImageRenderOptions,
  ImageRenderWorkerEvent,
  ImageRenderWorkerRequest,
} from './core/imageWorkerProtocol';
import {
  IMAGE_PANEL_TOPIC_INCLUDES,
  topicNeedsOrderedVideoFrames,
  type ImageSurfaceStatus,
} from './core/imageTypes';
import {
  executeH264Bootstrap,
  postH264Bootstrap,
  toWorkerFramesFromEvents,
  trySelectLiveH264BootstrapFrames,
} from './core/h264SeekRepair';
import { pushH264LiveEvent } from './core/h264LiveBuffer';
import { isVideoMessageEvent, toWorkerFrame } from './core/messageFrameAdapter';
import { applyDepthTopicPreset } from './core/depthColorDefaults';
import type { ImageConfig } from './defaults';
import { TopicQuickPicker } from '../framework/TopicQuickPicker';
import { getStatusText } from './core/imageStatusText';
import { usePanelTopicReadError } from '@/features/panels/framework/panelReadErrors';
import { PanelTopicBar } from '../framework/PanelTopicBar';
import ImageRenderWorkerClass from './core/ImageRender.worker.ts?worker&inline';

type ColorOptions = Pick<ImageConfig, 'colorMode' | 'flatColor' | 'gradient' | 'colorMap' | 'explicitAlpha' | 'minValue' | 'maxValue'>;

function configToRawDecodeOptions(opts: ColorOptions): Partial<RawImageDecodeOptions> {
  return {
    colorMode: opts.colorMode,
    flatColor: opts.flatColor,
    gradient: opts.gradient,
    colorMap: opts.colorMap,
    explicitAlpha: opts.explicitAlpha,
    minValue: opts.minValue,
    maxValue: opts.maxValue,
  };
}

export type ImagePanelProps = ImageConfig & {
  player: Player;
  panelId: string;
  setConfig: (next: ImageConfig | ((prev: ImageConfig) => ImageConfig)) => void;
};

export const ImagePanel: React.FC<ImagePanelProps> = (props) => {
  const { formatMessage } = useIntl();
  const isPlaying = useMessagePipeline(
    (state) => state.playerState.activeData?.isPlaying ?? false,
  );
  const {
    player,
    panelId,
    setConfig,
    topic,
    backgroundColor,
    showStatusText,
    fitMode,
    flipHorizontal,
    flipVertical,
    rotation,
    smoothing,
    colorMode,
    colorMap,
    gradient,
    flatColor,
    explicitAlpha,
    minValue,
    maxValue,
  } = props;

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const workerDisposeTimerRef = useRef<number | null>(null);
  const transferredCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const lastPlaybackTimeNsRef = useRef<bigint | null>(null);
  const h264SeekRepairAbortRef = useRef<AbortController | null>(null);
  const lastUiStatusRef = useRef<ImageSurfaceStatus>({ phase: 'idle' });
  const h264OrderedModeRef = useRef(false);
  const h264BootstrapInFlightRef = useRef(false);
  const h264BootstrapTargetTimeRef = useRef<Time | null>(null);
  const h264BootstrapPreserveFrameRef = useRef(false);
  const h264BootstrapGenerationRef = useRef(0);
  const h264BufferedLiveRef = useRef<RosMessageEvent[]>([]);
  const isPlayingRef = useRef(isPlaying);
  useEffect(() => {
    isPlayingRef.current = isPlaying;
  }, [isPlaying]);
  const consumerModeRef = useRef<'latest' | 'all'>('latest');
  /** Set by the subscription effect so worker-driven bootstrap requests can reuse it. */
  const requestH264BootstrapRef = useRef<(() => void) | null>(null);
  const [status, setStatus] = useState<ImageSurfaceStatus>({ phase: 'idle' });
  const [metrics, setMetrics] = useState<ImageRenderMetrics | null>(null);
  const imageConsumerId = `${panelId}:image-main`;
  const topicSchema = useMessagePipeline((state) =>
    state.playerState.activeData?.topics.find((entry) => entry.name === topic)?.type ?? '',
  );
  const readError = usePanelTopicReadError(topic);

  // Worker lifecycle: init on mount, dispose on unmount
  useEffect(() => {
    const canvas = canvasRef.current;
    const viewport = viewportRef.current;
    if (!canvas || !viewport) {
      return;
    }
    if (typeof canvas.transferControlToOffscreen !== 'function') {
      const nextStatus: ImageSurfaceStatus = {
        phase: 'error',
        message: formatMessage({ id: 'panels.image.error.offscreenUnsupported' }),
      };
      lastUiStatusRef.current = nextStatus;
      setStatus(nextStatus);
      return;
    }

    if (workerDisposeTimerRef.current != null) {
      window.clearTimeout(workerDisposeTimerRef.current);
      workerDisposeTimerRef.current = null;
    }

    // Reuse existing worker/offscreen binding across React StrictMode double-mount probe.
    if (workerRef.current && transferredCanvasRef.current && transferredCanvasRef.current !== canvas) {
      workerRef.current.postMessage({ type: 'dispose' } satisfies ImageRenderWorkerRequest);
      workerRef.current.terminate();
      workerRef.current = null;
      transferredCanvasRef.current = null;
    }

    let worker = workerRef.current;
    if (!worker) {
      worker = new ImageRenderWorkerClass();
      workerRef.current = worker;
      const offscreen = canvas.transferControlToOffscreen();
      transferredCanvasRef.current = canvas;
      worker.postMessage(
        {
          type: 'init',
          canvas: offscreen,
        } satisfies ImageRenderWorkerRequest,
        [offscreen],
      );
    }

    const handleWorkerFailure = (message: string) => {
      h264SeekRepairAbortRef.current?.abort();
      h264BufferedLiveRef.current = [];
      h264BootstrapInFlightRef.current = false;
      h264BootstrapTargetTimeRef.current = null;
      const nextStatus: ImageSurfaceStatus = { phase: 'error', message };
      lastUiStatusRef.current = nextStatus;
      setStatus(nextStatus);
    };
    worker.onerror = (event) => {
      handleWorkerFailure(event.message || 'Image worker crashed');
    };
    worker.onmessageerror = () => {
      handleWorkerFailure('Image worker failed to deserialize a message');
    };

    worker.onmessage = (event) => {
      const data = event.data as ImageRenderWorkerEvent;
      if (data.type === 'metrics') {
        setMetrics(data.metrics);
        return;
      }
      if (data.type === 'needsBootstrap') {
        requestH264BootstrapRef.current?.();
        return;
      }
      if (data.type !== 'status') {
        return;
      }
      const nextStatus = data.status;
      // The time of the frame on the canvas, for browser measurements; set directly, since a new
      // frame of the same size changes no UI state.
      const frameTime = nextStatus.phase === 'ready' ? nextStatus.receiveTime : undefined;
      if (frameTime && viewportRef.current) {
        viewportRef.current.dataset.frameTime = `${frameTime.sec}.${String(frameTime.nsec).padStart(9, '0')}`;
      }
      if (isUiStatusEqual(lastUiStatusRef.current, nextStatus)) {
        return;
      }
      lastUiStatusRef.current = nextStatus;
      setStatus(nextStatus);
    };

    let lastCssW = -1;
    let lastCssH = -1;
    let lastDpr = -1;
    let cancelScheduledViewport: (() => void) | null = null;

    const applyViewportNow = () => {
      const rect = viewport.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const cssWidth = rect.width;
      const cssHeight = rect.height;
      if (cssWidth === lastCssW && cssHeight === lastCssH && dpr === lastDpr) {
        return;
      }
      lastCssW = cssWidth;
      lastCssH = cssHeight;
      lastDpr = dpr;
      worker.postMessage({
        type: 'viewport',
        viewport: { cssWidth, cssHeight, devicePixelRatio: dpr },
      } satisfies ImageRenderWorkerRequest);
    };

    const scheduleViewport = () => {
      cancelScheduledViewport?.();
      cancelScheduledViewport = scheduleFrame(applyViewportNow);
    };

    applyViewportNow();
    const resizeObserver = new ResizeObserver(scheduleViewport);
    resizeObserver.observe(viewport);
    window.addEventListener('resize', scheduleViewport);

    return () => {
      cancelScheduledViewport?.();
      cancelScheduledViewport = null;
      window.removeEventListener('resize', scheduleViewport);
      resizeObserver.disconnect();
      workerDisposeTimerRef.current = window.setTimeout(() => {
        const activeWorker = workerRef.current;
        if (!activeWorker) return;
        activeWorker.postMessage({ type: 'dispose' } satisfies ImageRenderWorkerRequest);
        activeWorker.terminate();
        workerRef.current = null;
        transferredCanvasRef.current = null;
        lastUiStatusRef.current = { phase: 'idle' };
        setStatus({ phase: 'idle' });
        setMetrics(null);
        workerDisposeTimerRef.current = null;
      }, 0);
    };
  }, [formatMessage]);

  // High-frequency image frames bypass messageBus. Still images/raw frames use
  // latest-only; ordered video codecs use mode=all from registration and bootstrap
  // the nearest decodable GOP before accepting live delta frames.
  useEffect(() => {
    if (!topic) {
      return;
    }
    const worker = workerRef.current;
    if (!worker) {
      return;
    }

    h264OrderedModeRef.current = false;
    h264BootstrapInFlightRef.current = false;
    h264BootstrapTargetTimeRef.current = null;
    h264BootstrapPreserveFrameRef.current = false;
    h264BootstrapGenerationRef.current += 1;
    h264BufferedLiveRef.current = [];
    consumerModeRef.current = 'latest';
    setMetrics(null);
    worker.postMessage({ type: 'reset' } satisfies ImageRenderWorkerRequest);

    const initialOrdered = topicNeedsOrderedVideoFrames(topicSchema);
    if (initialOrdered) {
      h264OrderedModeRef.current = true;
      consumerModeRef.current = 'all';
    }

    const handleH264Frame = (event: RosMessageEvent) => {
      if (h264BootstrapInFlightRef.current) {
        pushH264LiveEvent(h264BufferedLiveRef.current, event);
        const targetTime = h264BootstrapTargetTimeRef.current;
        if (isPlayingRef.current && targetTime) {
          const liveGop = trySelectLiveH264BootstrapFrames(
            h264BufferedLiveRef.current,
            targetTime,
            { requireSps: !h264BootstrapPreserveFrameRef.current },
          );
          if (liveGop.length > 0) {
            const prepared = toWorkerFramesFromEvents(liveGop, { transferOwnership: true });
            if (
              postH264Bootstrap(worker, prepared.frames, {
                preserveFrame: h264BootstrapPreserveFrameRef.current,
                transfer: prepared.transfer,
              })
            ) {
              h264BootstrapGenerationRef.current += 1;
              h264BootstrapInFlightRef.current = false;
              h264BootstrapTargetTimeRef.current = null;
              h264BufferedLiveRef.current = [];
              h264SeekRepairAbortRef.current?.abort();
              h264SeekRepairAbortRef.current = null;
            }
          }
        }
        return;
      }
      postImageFrame(worker, event);
    };

    const dispatchHighFrequencyBatch = (messages: RosMessageEvent[]) => {
      for (const event of messages) {
        if (isVideoMessageEvent(event)) {
          handleH264Frame(event);
        } else {
          postImageFrame(worker, event);
        }
      }
    };

    const runBootstrap = async (
      targetTime: ReturnType<Player['getCurrentTime']>,
      preserveFrame: boolean,
    ) => {
      if (!targetTime) {
        return false;
      }
      const generation = ++h264BootstrapGenerationRef.current;
      h264BootstrapInFlightRef.current = true;
      h264BootstrapTargetTimeRef.current = targetTime;
      h264BootstrapPreserveFrameRef.current = preserveFrame;
      h264SeekRepairAbortRef.current?.abort();
      const controller = new AbortController();
      h264SeekRepairAbortRef.current = controller;

      try {
        const success = await executeH264Bootstrap({
          player,
          worker,
          topic,
          targetTime,
          liveEvents: h264BufferedLiveRef.current,
          signal: controller.signal,
          preserveFrame,
        });
        if (controller.signal.aborted || generation !== h264BootstrapGenerationRef.current) {
          return false;
        }
        h264BufferedLiveRef.current = [];
        return success;
      } catch (error) {
        if (controller.signal.aborted || generation !== h264BootstrapGenerationRef.current) {
          return false;
        }
        console.warn('ImagePanel: H.264 bootstrap failed', error);
        return false;
      } finally {
        if (generation === h264BootstrapGenerationRef.current) {
          h264BootstrapInFlightRef.current = false;
          h264BootstrapTargetTimeRef.current = null;
          h264BufferedLiveRef.current = [];
        }
        // The repair is over (done or given up): nothing it started may keep reading.
        controller.abort();
        if (h264SeekRepairAbortRef.current === controller) {
          h264SeekRepairAbortRef.current = null;
        }
      }
    };

    // The worker asks for this when it cannot resume from the frames it holds
    // (broken reference chain, decoder error, or discarded backlog). Recordings
    // with multi-second keyframe intervals — or a single IDR for the whole file —
    // would otherwise stay frozen waiting for a random-access point.
    requestH264BootstrapRef.current = () => {
      if (!h264OrderedModeRef.current || h264BootstrapInFlightRef.current) {
        return;
      }
      const currentTime = player.getCurrentTime();
      if (!currentTime) {
        return;
      }
      void runBootstrap(currentTime, true);
    };

    const activateH264OrderedMode = async (triggerMessage?: RosMessageEvent) => {
      if (h264OrderedModeRef.current) {
        if (triggerMessage) {
          handleH264Frame(triggerMessage);
        }
        return;
      }

      h264OrderedModeRef.current = true;
      if (triggerMessage) {
        pushH264LiveEvent(h264BufferedLiveRef.current, triggerMessage);
      }

      if (consumerModeRef.current !== 'all') {
        consumerModeRef.current = 'all';
        player.unregisterHighFrequencyConsumer(imageConsumerId);
        player.registerHighFrequencyConsumer(imageConsumerId, {
          topic,
          panelId,
          lane: 'video',
          mode: 'all',
          onMessageBatch: dispatchHighFrequencyBatch,
        });
      }

      const currentTime = player.getCurrentTime();
      if (currentTime) {
        await runBootstrap(currentTime, true);
      }
    };

    const handleMessage = (message: RosMessageEvent) => {
      if (isVideoMessageEvent(message)) {
        if (!h264OrderedModeRef.current) {
          void activateH264OrderedMode(message);
          return;
        }
        handleH264Frame(message);
        return;
      }
      postImageFrame(worker, message);
    };

    if (consumerModeRef.current === 'all') {
      player.registerHighFrequencyConsumer(imageConsumerId, {
        topic,
        panelId,
        lane: 'video',
        mode: 'all',
        onMessageBatch: dispatchHighFrequencyBatch,
      });
      const currentTime = player.getCurrentTime();
      if (currentTime) {
        void runBootstrap(currentTime, false);
      }
    } else {
      player.registerHighFrequencyConsumer(imageConsumerId, {
        topic,
        panelId,
        lane: 'video',
        mode: 'latest',
        onLatestMessage: handleMessage,
        onMessageBatch: (messages) => {
          if (h264OrderedModeRef.current) {
            return;
          }
          const latest = messages.at(-1);
          if (latest) {
            handleMessage(latest);
          }
        },
      });
    }

    return () => {
      h264BootstrapGenerationRef.current += 1;
      h264SeekRepairAbortRef.current?.abort();
      h264SeekRepairAbortRef.current = null;
      h264BufferedLiveRef.current = [];
      h264BootstrapInFlightRef.current = false;
      h264BootstrapTargetTimeRef.current = null;
      requestH264BootstrapRef.current = null;
      player.unregisterHighFrequencyConsumer(imageConsumerId);
      worker.postMessage({ type: 'reset' } satisfies ImageRenderWorkerRequest);
    };
  }, [imageConsumerId, panelId, player, topic, topicSchema]);

  useEffect(() => {
    return () => {
      h264SeekRepairAbortRef.current?.abort();
      h264SeekRepairAbortRef.current = null;
    };
  }, [player, topic]);

  // Keep the worker's media deadline current. On rewind, rebuild H.264 state
  // from the nearest complete random-access point.
  useEffect(() => {
    return player.subscribeCurrentTime((time) => {
      workerRef.current?.postMessage({
        type: 'playback',
        currentTime: time,
        isPlaying,
      } satisfies ImageRenderWorkerRequest);
      const nowNs = toNano(time);
      const previousNs = lastPlaybackTimeNsRef.current;
      if (previousNs != null && nowNs > previousNs + 1_000_000_000n && h264BootstrapInFlightRef.current) {
        // A forward seek supersedes any still-running bootstrap from before the jump
        // so it cannot keep swallowing live frames or block a new seek's recovery.
        h264BootstrapGenerationRef.current += 1;
        h264BootstrapInFlightRef.current = false;
        h264BootstrapTargetTimeRef.current = null;
        h264BufferedLiveRef.current = [];
        h264SeekRepairAbortRef.current?.abort();
        h264SeekRepairAbortRef.current = null;
      } else if (previousNs != null && nowNs + 5_000_000n < previousNs) {
        h264SeekRepairAbortRef.current?.abort();
        h264SeekRepairAbortRef.current = null;
        const worker = workerRef.current;
        if (worker && topic && h264OrderedModeRef.current) {
          h264BootstrapInFlightRef.current = true;
          h264BootstrapTargetTimeRef.current = time;
          h264BootstrapPreserveFrameRef.current = true;
          h264BufferedLiveRef.current = [];
          const generation = ++h264BootstrapGenerationRef.current;
          const controller = new AbortController();
          h264SeekRepairAbortRef.current = controller;
          void (async () => {
            try {
              await executeH264Bootstrap({
                player,
                worker,
                topic,
                targetTime: time,
                liveEvents: h264BufferedLiveRef.current,
                signal: controller.signal,
                preserveFrame: true,
              });
            } catch (error) {
              if (!controller.signal.aborted && generation === h264BootstrapGenerationRef.current) {
                console.warn('ImagePanel: H.264 seek bootstrap failed', error);
              }
            } finally {
              if (generation === h264BootstrapGenerationRef.current) {
                h264BootstrapInFlightRef.current = false;
                h264BootstrapTargetTimeRef.current = null;
                h264BufferedLiveRef.current = [];
              }
              // The repair is over (done or given up): nothing it started may keep reading.
              controller.abort();
              if (h264SeekRepairAbortRef.current === controller) {
                h264SeekRepairAbortRef.current = null;
              }
            }
          })();
        } else {
          // Keep the last rendered JPEG/PNG/raw frame visible while the rewind
          // backfill decodes, avoiding a black flash on every seek or step-back.
          workerRef.current?.postMessage({
            type: 'reset',
            preserveFrame: true,
          } satisfies ImageRenderWorkerRequest);
        }
      }
      lastPlaybackTimeNsRef.current = nowNs;
    });
  }, [isPlaying, player, topic]);

  // Send color/depth decode options when they change — triggers immediate redraw in worker
  useEffect(() => {
    const worker = workerRef.current;
    if (!worker) {
      return;
    }
    worker.postMessage({
      type: 'rawDecodeOptions',
      options: configToRawDecodeOptions({
        colorMode,
        colorMap,
        gradient,
        flatColor,
        explicitAlpha,
        minValue,
        maxValue,
      }),
    } satisfies ImageRenderWorkerRequest);
  }, [colorMode, colorMap, gradient, flatColor, explicitAlpha, minValue, maxValue]);

  // Send render options (flip/rotation/smoothing/fitMode) — triggers immediate redraw
  useEffect(() => {
    const worker = workerRef.current;
    if (!worker) {
      return;
    }
    const options: ImageRenderOptions = {
      backgroundColor,
      flipHorizontal,
      flipVertical,
      rotationDeg: rotation,
      smoothing,
      fitMode,
    };
    worker.postMessage({ type: 'renderOptions', options } satisfies ImageRenderWorkerRequest);
  }, [backgroundColor, flipHorizontal, flipVertical, rotation, smoothing, fitMode]);

  const statusText = getStatusText(status, formatMessage, readError);

  return (
    <div
      className="flex flex-col h-full overflow-hidden relative bg-background text-foreground"
      data-testid="image-panel"
      data-h264-pressure={metrics?.pressureMode}
      data-h264-queue-frames={metrics?.queueFrames}
      data-h264-dropped-frames={metrics?.droppedFrames}
      data-h264-decode-queue={metrics?.decodeQueueSize}
      data-h264-media-lag-ms={metrics?.mediaLagMs}
      data-h264-resync-count={metrics?.resyncCount}
      data-h264-rendered-frames={metrics?.renderedFrames}
      data-h264-waiting-for-idr={metrics ? String(metrics.waitingForIdr) : undefined}
    >
      <PanelTopicBar className="@container/topicbar bg-muted/20 border-border text-foreground">
        <TopicQuickPicker
          value={topic}
          onChange={(nextTopic) => setConfig((prev) => applyDepthTopicPreset(nextTopic, prev))}
          typeIncludes={[...IMAGE_PANEL_TOPIC_INCLUDES]}
          placeholder={formatMessage({ id: 'panels.framework.topicPicker.imagePlaceholder' })}
          className="min-w-0 flex-1"
          triggerClassName="h-8 text-xs px-2 hover:bg-muted/60"
        />
        {/* Frame details sit in the bar, never over the picture; a narrow bar keeps its room for the topic. */}
        {showStatusText && status.phase === 'ready' && status.width && status.height && (
          <span
            className="min-w-0 max-w-[45%] shrink truncate font-mono text-[10px] text-muted-foreground @max-[220px]/topicbar:hidden"
            title={`${status.width}x${status.height} ${status.encoding ?? ''}`.trim()}
            data-testid="image-panel-status"
          >
            {status.width}x{status.height} {status.encoding ?? ''}
          </span>
        )}
      </PanelTopicBar>
      <div
        ref={viewportRef}
        className="flex-1 relative min-h-0 min-w-0 flex items-center justify-center"
        style={{ background: backgroundColor }}
      >
        <canvas
          ref={canvasRef}
          className="w-full h-full block"
          data-testid="image-panel-canvas"
        />
        {showStatusText && statusText && (
          <div className="absolute inset-0 flex items-center justify-center pointer-events-none text-white/40 italic text-xs">
            {statusText}
          </div>
        )}
      </div>
    </div>
  );
};

function isUiStatusEqual(a: ImageSurfaceStatus, b: ImageSurfaceStatus): boolean {
  return (
    a.phase === b.phase &&
    a.width === b.width &&
    a.height === b.height &&
    a.encoding === b.encoding &&
    a.message === b.message
  );
}

function postImageFrame(worker: Worker, messageEvent: RosMessageEvent): void {
  // High-frequency consumers receive a payload dedicated to this consumer, so
  // a full-span ArrayBuffer can be handed directly to the render worker.
  const next = toWorkerFrame(messageEvent, { transferOwnership: true });
  if (!next) {
    return;
  }
  worker.postMessage(
    { type: 'frame', frame: next.frame } satisfies ImageRenderWorkerRequest,
    next.transfer,
  );
}
