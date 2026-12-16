import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { timeToSec } from '@/core/analysis/timeSeries';
import { messageBus } from '@/core/pipeline/messageBus';
import type { Player, ReadErrorKind } from '@/core/types/player';
import { readErrorKind } from '@/core/players/readErrorKind';
import { useReadRetry } from '@/features/panels/common/useReadRetry';
import type { MessageEvent, Time } from '@/core/types/ros';
import { useMessagePipelineStore } from '@/core/pipeline/store';
import { toNano } from '@/shared/utils/time';
import type { PlotDataset } from './datasets';
import type { PlotConfig } from './defaults';
import { PlotDatasetAccumulator } from './plotDatasetAccumulator';
import {
  plotDataConfigKey,
  plotEnabledSeriesIds,
  plotEnabledSeriesKey,
  plotSeriesVisualKey,
} from './plotConfigSelectors';
import { readPlotRangeIncremental, type PlotRangeReadProgress } from './rangeReader';
import type { PlotDatasetWarning } from './plotWarnings';

const MIN_DATASET_FLUSH_MS = 150;
/** Coarser chart rebuild interval while playing so Plot updates never jank multi-camera video. */
const MIN_PLAYING_DATASET_FLUSH_MS = 250;
/**
 * Remote recordings longer than this duration (seconds) sample evenly-spaced single chunks
 * across `[startTime, endTime]` instead of downloading 100% of interleaved multi-camera chunks.
 * Shorter recordings (`<= 60s`) coalesce adjacent chunks into coarse contiguous reads so full
 * fidelity is preserved with very few HTTP Range requests.
 */
const REMOTE_SAMPLE_DURATION_THRESHOLD_SEC = 60;
const MAX_REMOTE_SAMPLE_PIECES = 16;
const MAX_REMOTE_CONTIGUOUS_PIECES = 24;
/** Bounded per-topic cache of passively observed playback messages for instant field/topic toggles. */
const MAX_PASSIVE_CACHED_MESSAGES_PER_TOPIC = 20_000;
const MAX_PASSIVE_CACHED_BINARY_BYTES = 4_096;

const passiveHistoryByPlayer = new WeakMap<Player, Map<string, Map<string, MessageEvent>>>();

function passiveMessageKey(event: MessageEvent): string {
  const receive = toNano(event.receiveTime).toString();
  const publish = event.publishTime ? toNano(event.publishTime).toString() : '';
  return `${receive}|${publish}`;
}

function hasLargeBinaryPayload(value: unknown, depth = 0): boolean {
  if (depth > 3 || value == null || typeof value !== 'object') return false;
  if (ArrayBuffer.isView(value)) {
    return value.byteLength > MAX_PASSIVE_CACHED_BINARY_BYTES;
  }
  if (value instanceof ArrayBuffer) {
    return value.byteLength > MAX_PASSIVE_CACHED_BINARY_BYTES;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < Math.min(value.length, 4); i++) {
      if (hasLargeBinaryPayload(value[i], depth + 1)) return true;
    }
    return false;
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (hasLargeBinaryPayload(record[key], depth + 1)) return true;
  }
  return false;
}

function getPassiveTopicCache(player: Player, topic: string): Map<string, MessageEvent> {
  let byTopic = passiveHistoryByPlayer.get(player);
  if (!byTopic) {
    byTopic = new Map();
    passiveHistoryByPlayer.set(player, byTopic);
  }
  let messages = byTopic.get(topic);
  if (!messages) {
    messages = new Map();
    byTopic.set(topic, messages);
  }
  return messages;
}

function recordPassiveMessage(player: Player, event: MessageEvent): void {
  if (hasLargeBinaryPayload(event.message)) return;
  const cache = getPassiveTopicCache(player, event.topic);
  const key = passiveMessageKey(event);
  if (cache.has(key)) return;
  if (cache.size >= MAX_PASSIVE_CACHED_MESSAGES_PER_TOPIC) {
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
  cache.set(key, event);
}

const EMPTY_DATASET: PlotDataset = {
  xLabel: 'time',
  series: [],
  data: [[]],
  pointCount: 0,
  sampleRatio: 1,
  warnings: [],
};

function isAbortError(error: unknown): boolean {
  return (error instanceof DOMException || error instanceof Error) && error.name === 'AbortError';
}

export interface UsePlotPanelDataArgs {
  player: Player;
  panelId?: string;
  config: PlotConfig;
  activeTopics: string[];
  hasPlotPaths: boolean;
  startTime?: Time;
  endTime?: Time;
  randomAccessByTopic?: boolean;
  /**
   * When true (remote HTTP Range-backed recording), never issue background range scans
   * for the Plot panel. Instead, passively accumulate and render only messages already
   * loaded and delivered by normal playback, open backfill, and seeks so playback stays
   * uninterrupted with zero extra Range requests.
   */
  passiveLive?: boolean;
  /**
   * When true (and `passiveLive` is false), read `[startTime, endTime]` coarse-to-fine
   * around the playhead (`readSpread`).
   */
  spreadFocus?: boolean;
}

export interface UsePlotPanelDataResult {
  dataset: PlotDataset;
  loading: boolean;
  progress: PlotRangeReadProgress | null;
  error: string | null;
  /** The known kind of `error`, for a localized message. */
  errorKind?: ReadErrorKind;
  /** True once at least one message has been ingested for the current query. */
  hasReceivedMessages: boolean;
}

export function usePlotPanelData({
  player,
  panelId,
  config,
  activeTopics,
  hasPlotPaths,
  startTime,
  endTime,
  randomAccessByTopic,
  passiveLive = false,
  spreadFocus = false,
}: UsePlotPanelDataArgs): UsePlotPanelDataResult {
  const [dataset, setDataset] = useState<PlotDataset>(EMPTY_DATASET);
  const [loading, setLoading] = useState(false);
  const [progress, setProgress] = useState<PlotRangeReadProgress | null>(null);
  const [error, setError] = useState<{ message: string; kind?: ReadErrorKind } | null>(null);
  const [hasReceivedMessages, setHasReceivedMessages] = useState(false);
  // Retry (`Player.retry()`) reads the recording again without a seek.
  const readAttempt = useReadRetry(error != null);

  const dataConfigKey = useMemo(() => plotDataConfigKey(config), [config]);
  const activeTopicsKey = activeTopics.join('\0');
  const stableActiveTopics = useMemo(
    () => (activeTopicsKey === '' ? [] : activeTopicsKey.split('\0')),
    [activeTopicsKey],
  );
  const enabledSeriesKey = useMemo(() => plotEnabledSeriesKey(config), [config]);
  const seriesVisualKey = useMemo(() => plotSeriesVisualKey(config), [config]);
  const enabledSeriesIds = useMemo(() => plotEnabledSeriesIds(config), [config]);
  const enabledSeriesIdsRef = useRef(enabledSeriesIds);
  useEffect(() => {
    enabledSeriesIdsRef.current = enabledSeriesIds;
  }, [enabledSeriesIds]);
  // Latest config for live visual overlays (line style/size/color) applied at
  // dataset build time without re-ingesting data.
  const configRef = useRef(config);
  useEffect(() => {
    configRef.current = config;
  }, [config]);
  const accumulatorRef = useRef<PlotDatasetAccumulator | null>(null);

  const progressRef = useRef<PlotRangeReadProgress | null>(null);
  const progressFrameRef = useRef<number | null>(null);
  const datasetFrameRef = useRef<number | null>(null);
  const datasetTimeoutRef = useRef<ReturnType<typeof globalThis.setTimeout> | null>(null);
  const lastDatasetFlushMsRef = useRef(0);

  const flushProgress = useCallback(() => {
    progressFrameRef.current = null;
    if (progressRef.current) {
      setProgress(progressRef.current);
    }
  }, []);

  const onProgress = useCallback(
    (next: PlotRangeReadProgress) => {
      progressRef.current = next;
      if (progressFrameRef.current != null) return;
      progressFrameRef.current = requestAnimationFrame(flushProgress);
    },
    [flushProgress],
  );

  const cancelDatasetFlush = useCallback(() => {
    if (datasetFrameRef.current != null) {
      cancelAnimationFrame(datasetFrameRef.current);
      datasetFrameRef.current = null;
    }
    if (datasetTimeoutRef.current != null) {
      globalThis.clearTimeout(datasetTimeoutRef.current);
      datasetTimeoutRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!startTime || !endTime || stableActiveTopics.length === 0 || !hasPlotPaths) {
      setDataset(EMPTY_DATASET);
      setLoading(false);
      setProgress(null);
      setError(null);
      setHasReceivedMessages(false);
      return;
    }

    if (passiveLive) {
      // Passive mode for remote range-backed recordings: zero extra HTTP Range scans.
      // Accumulate whatever playback / backfill / seeks load and render those segments.
      setLoading(false);
      setProgress(null);
      setError(null);
      lastDatasetFlushMsRef.current = 0;

      const activeTopicSet = new Set(stableActiveTopics);
      const accumulator = new PlotDatasetAccumulator(config, {
        forceDownsample: false,
        logStart: startTime,
        logEnd: endTime,
      });
      accumulatorRef.current = accumulator;

      let disposed = false;
      let hasFlushedData = false;
      const seenKeys = new Set<string>();

      const ingestBatch = (events: MessageEvent[]): boolean => {
        const fresh: MessageEvent[] = [];
        for (const event of events) {
          if (!activeTopicSet.has(event.topic)) continue;
          recordPassiveMessage(player, event);
          const key = `${event.topic}|${passiveMessageKey(event)}`;
          if (seenKeys.has(key)) continue;
          seenKeys.add(key);
          fresh.push(event);
        }
        if (fresh.length === 0) return false;
        accumulator.append(fresh);
        return true;
      };

      const flushPassiveDataset = () => {
        datasetFrameRef.current = null;
        datasetTimeoutRef.current = null;
        if (disposed) return;
        lastDatasetFlushMsRef.current = performance.now();
        hasFlushedData = accumulator.getMessageCount() > 0;
        setHasReceivedMessages(hasFlushedData);
        setDataset(accumulator.buildDataset(enabledSeriesIdsRef.current, configRef.current));
      };

      const schedulePassiveFlush = () => {
        if (disposed || datasetFrameRef.current != null || datasetTimeoutRef.current != null) return;
        const isPlaying = useMessagePipelineStore.getState().playerState.activeData?.isPlaying === true;
        if (!hasFlushedData || !isPlaying) {
          datasetFrameRef.current = requestAnimationFrame(flushPassiveDataset);
          return;
        }
        const elapsedMs = performance.now() - lastDatasetFlushMsRef.current;
        const delayMs = Math.max(0, MIN_PLAYING_DATASET_FLUSH_MS - elapsedMs);
        datasetTimeoutRef.current = globalThis.setTimeout(() => {
          datasetTimeoutRef.current = null;
          datasetFrameRef.current = requestAnimationFrame(flushPassiveDataset);
        }, delayMs);
      };

      // Seed from bounded per-player history + any message already sitting on messageBus.
      const seed: MessageEvent[] = [];
      for (const topic of stableActiveTopics) {
        const cached = passiveHistoryByPlayer.get(player)?.get(topic);
        if (cached) {
          for (const event of cached.values()) seed.push(event);
        }
      }
      if (panelId) {
        const subBatch = messageBus.getSubscriberMessages(panelId);
        if (subBatch) seed.push(...subBatch);
      }
      for (const topic of stableActiveTopics) {
        const last = messageBus.getLastMessage(topic);
        if (last) seed.push(last);
      }
      if (ingestBatch(seed)) {
        flushPassiveDataset();
      } else {
        setHasReceivedMessages(false);
        setDataset(EMPTY_DATASET);
      }

      const unsubscribes: Array<() => void> = [];
      if (panelId) {
        unsubscribes.push(
          messageBus.subscribeToMessages(panelId, () => {
            const batch = messageBus.getSubscriberMessages(panelId);
            if (batch && batch.length > 0 && ingestBatch(batch)) {
              schedulePassiveFlush();
            }
          }),
        );
      } else {
        for (const topic of stableActiveTopics) {
          unsubscribes.push(
            messageBus.subscribeTopic(topic, () => {
              const last = messageBus.getLastMessage(topic);
              if (last && ingestBatch([last])) {
                schedulePassiveFlush();
              }
            }),
          );
        }
      }

      return () => {
        disposed = true;
        for (const unsub of unsubscribes) unsub();
        cancelDatasetFlush();
        accumulatorRef.current = null;
      };
    }

    const controller = new AbortController();
    setDataset(EMPTY_DATASET);
    setLoading(true);
    setProgress(null);
    setError(null);
    setHasReceivedMessages(false);
    lastDatasetFlushMsRef.current = 0;

    const isIndexed = randomAccessByTopic !== false;
    const maxMessages = isIndexed ? undefined : config.nonIndexedMaxMessages;
    const extraWarnings: PlotDatasetWarning[] = isIndexed
      ? []
      : [{ kind: 'nonIndexedSource' }];
    const accumulator = new PlotDatasetAccumulator(config, {
      forceDownsample: !isIndexed,
      extraWarnings,
      logStart: startTime,
      logEnd: endTime,
    });
    accumulatorRef.current = accumulator;

    const flushDataset = () => {
      datasetFrameRef.current = null;
      datasetTimeoutRef.current = null;
      if (controller.signal.aborted) return;
      lastDatasetFlushMsRef.current = performance.now();
      setHasReceivedMessages(accumulator.getMessageCount() > 0);
      setDataset(accumulator.buildDataset(enabledSeriesIdsRef.current, configRef.current));
    };

    const scheduleDatasetFlush = () => {
      if (datasetFrameRef.current != null || datasetTimeoutRef.current != null) return;
      const isPlaying = useMessagePipelineStore.getState().playerState.activeData?.isPlaying === true;
      const minIntervalMs = isPlaying ? MIN_PLAYING_DATASET_FLUSH_MS : MIN_DATASET_FLUSH_MS;
      const elapsedMs = performance.now() - lastDatasetFlushMsRef.current;
      const delayMs = Math.max(0, minIntervalMs - elapsedMs);
      datasetTimeoutRef.current = globalThis.setTimeout(() => {
        datasetTimeoutRef.current = null;
        datasetFrameRef.current = requestAnimationFrame(flushDataset);
      }, delayMs);
    };

    const durationSec = timeToSec(endTime) - timeToSec(startTime);

    void readPlotRangeIncremental({
      player,
      start: startTime,
      end: endTime,
      topics: stableActiveTopics,
      signal: controller.signal,
      onProgress,
      maxMessages,
      focus: spreadFocus
        ? (player.getCurrentTime?.() ?? useMessagePipelineStore.getState().playerState.activeData?.currentTime ?? startTime)
        : undefined,
      maxPieces: spreadFocus && durationSec > REMOTE_SAMPLE_DURATION_THRESHOLD_SEC ? MAX_REMOTE_SAMPLE_PIECES : undefined,
      maxContiguousPieces: spreadFocus ? MAX_REMOTE_CONTIGUOUS_PIECES : undefined,
      concurrency: spreadFocus ? 1 : undefined,
      onBatch: ({ messages }) => {
        accumulator.append(messages);
        scheduleDatasetFlush();
      },
    })
      .then(() => {
        if (controller.signal.aborted) return;
        cancelDatasetFlush();
        flushDataset();
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted && !isAbortError(err)) {
          cancelDatasetFlush();
          flushDataset();
          setError({ message: err instanceof Error ? err.message : String(err), kind: readErrorKind(err) });
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoading(false);
          if (progressFrameRef.current != null) {
            cancelAnimationFrame(progressFrameRef.current);
            progressFrameRef.current = null;
          }
          cancelDatasetFlush();
        }
      });

    return () => {
      controller.abort();
      if (progressFrameRef.current != null) {
        cancelAnimationFrame(progressFrameRef.current);
        progressFrameRef.current = null;
      }
      cancelDatasetFlush();
      accumulatorRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- dataConfigKey captures data-affecting config fields
  }, [
    stableActiveTopics,
    dataConfigKey,
    endTime,
    hasPlotPaths,
    cancelDatasetFlush,
    onProgress,
    panelId,
    passiveLive,
    player,
    randomAccessByTopic,
    readAttempt,
    spreadFocus,
    startTime,
  ]);

  // Toggling series visibility (`series.enabled`) re-renders the dataset with
  // the new enabled filter without re-ingesting data.
  useEffect(() => {
    const accumulator = accumulatorRef.current;
    if (!accumulator) return;
    setDataset(accumulator.buildDataset(enabledSeriesIdsRef.current, configRef.current));
  }, [enabledSeriesKey]);

  // Changing a series' visual config (line style/size/color/label) rebuilds the
  // dataset with the live visuals overlaid without re-ingesting data.
  useEffect(() => {
    const accumulator = accumulatorRef.current;
    if (!accumulator) return;
    setDataset(accumulator.buildDataset(enabledSeriesIdsRef.current, configRef.current));
  }, [seriesVisualKey]);

  return {
    dataset,
    loading,
    progress,
    error: error?.message ?? null,
    errorKind: error?.kind,
    hasReceivedMessages,
  };
}
