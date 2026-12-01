import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Player, ReadErrorKind } from '@/core/types/player';
import { readErrorKind } from '@/core/players/readErrorKind';
import { useReadRetry } from '@/features/panels/common/useReadRetry';
import type { Time } from '@/core/types/ros';
import { useMessagePipelineStore } from '@/core/pipeline/store';
import { fromNano, toNano } from '@/shared/utils/time';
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
const MIN_PLAYING_DATASET_FLUSH_MS = 400;

/** Remote range-backed sources: how much recording around the playhead a Plot reads. */
export const REMOTE_PLOT_WINDOW_SEC = 30;
/** The window recentres when the playhead gets this close to its edge (seconds). */
const REMOTE_PLOT_EDGE_SEC = 5;

function clampWindow(centerNs: bigint, start: Time, end: Time): { start: Time; end: Time } {
  const half = BigInt(REMOTE_PLOT_WINDOW_SEC) * 1_000_000_000n;
  const s = toNano(start);
  const e = toNano(end);
  let from = centerNs - half;
  let to = centerNs + half;
  if (from < s) from = s;
  if (to > e) to = e;
  return { start: fromNano(from), end: fromNano(to) };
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
  config: PlotConfig;
  activeTopics: string[];
  hasPlotPaths: boolean;
  startTime?: Time;
  endTime?: Time;
  randomAccessByTopic?: boolean;
  /**
   * Remote range-backed recording: read only a window (+/- {@link REMOTE_PLOT_WINDOW_SEC}) around
   * the playhead and recentre it as the playhead moves, instead of every chunk of the file.
   */
  windowed?: boolean;
}

export interface UsePlotPanelDataResult {
  dataset: PlotDataset;
  loading: boolean;
  progress: PlotRangeReadProgress | null;
  error: string | null;
  /** The known kind of `error`, for a localized message. */
  errorKind?: ReadErrorKind;
  /** The loaded window when `windowed` (the x axis follows it), else null. */
  window: { start: Time; end: Time } | null;
}

export function usePlotPanelData({
  player,
  config,
  activeTopics,
  hasPlotPaths,
  startTime,
  endTime,
  randomAccessByTopic,
  windowed = false,
}: UsePlotPanelDataArgs): UsePlotPanelDataResult {
  const [dataset, setDataset] = useState<PlotDataset>(EMPTY_DATASET);
  const [loading, setLoading] = useState(false);
  const [progress, setProgress] = useState<PlotRangeReadProgress | null>(null);
  const [error, setError] = useState<{ message: string; kind?: ReadErrorKind } | null>(null);
  // Retry (`Player.retry()`) reads a failed window again, without a seek.
  const readAttempt = useReadRetry(error != null);

  // Window of the recording that is loaded when `windowed`; recentred when the playhead nears its edge.
  const [windowRange, setWindowRange] = useState<{ start: Time; end: Time } | null>(null);
  useEffect(() => {
    if (!windowed || !startTime || !endTime) {
      setWindowRange(null);
      return;
    }
    const edge = BigInt(REMOTE_PLOT_EDGE_SEC) * 1_000_000_000n;
    const startNs = toNano(startTime);
    const endNs = toNano(endTime);
    let currentRange: { start: Time; end: Time } | null = null;
    const recentreAt = (current: Time): void => {
      const center = toNano(current);
      if (currentRange) {
        const prevStart = toNano(currentRange.start);
        const prevEnd = toNano(currentRange.end);
        const atStart = prevStart <= startNs;
        const atEnd = prevEnd >= endNs;
        const lowOk = atStart || center - prevStart > edge;
        const highOk = atEnd || prevEnd - center > edge;
        if (center >= prevStart && center <= prevEnd && lowOk && highOk) return;
      }
      currentRange = clampWindow(center, startTime, endTime);
      setWindowRange(currentRange);
    };
    const readCurrent = (): Time =>
      player.getCurrentTime?.() ?? useMessagePipelineStore.getState().playerState.activeData?.currentTime ?? startTime;
    recentreAt(readCurrent());
    if (typeof player.subscribeCurrentTime === 'function') {
      return player.subscribeCurrentTime(recentreAt);
    }
    return useMessagePipelineStore.subscribe(() => recentreAt(readCurrent()));
  }, [player, windowed, startTime, endTime]);

  const dataConfigKey = useMemo(() => plotDataConfigKey(config), [config]);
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
  const lastQueryIdentityRef = useRef<{
    player: Player;
    topicsKey: string;
    dataConfigKey: string;
  } | null>(null);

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
    if (!startTime || !endTime || activeTopics.length === 0 || !hasPlotPaths || (windowed && !windowRange)) {
      lastQueryIdentityRef.current = null;
      setDataset(EMPTY_DATASET);
      setLoading(false);
      setProgress(null);
      setError(null);
      return;
    }

    const controller = new AbortController();
    // On windowed recenters for the same recording/topic/config, keep the previous
    // chart visible until the new window streams in rather than flashing blank.
    // Switching topic, series config, or recording still clears immediately.
    const topicsKey = activeTopics.join('\n');
    const prevIdentity = lastQueryIdentityRef.current;
    const isWindowRecenterOnly =
      windowed &&
      prevIdentity != null &&
      prevIdentity.player === player &&
      prevIdentity.topicsKey === topicsKey &&
      prevIdentity.dataConfigKey === dataConfigKey;
    lastQueryIdentityRef.current = { player, topicsKey, dataConfigKey };
    if (!isWindowRecenterOnly) {
      setDataset(EMPTY_DATASET);
    }
    setLoading(true);
    setProgress(null);
    setError(null);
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

    void readPlotRangeIncremental({
      player,
      start: windowed && windowRange ? windowRange.start : startTime,
      end: windowed && windowRange ? windowRange.end : endTime,
      topics: activeTopics,
      signal: controller.signal,
      onProgress,
      maxMessages,
      // A remote window is read coarse to fine around the playhead: its whole shape shows early.
      focus: windowed
        ? (player.getCurrentTime?.() ?? useMessagePipelineStore.getState().playerState.activeData?.currentTime ?? startTime)
        : undefined,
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
          // What was read before the failure stays on the chart; the error says the rest is missing.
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
    activeTopics,
    dataConfigKey,
    endTime,
    hasPlotPaths,
    cancelDatasetFlush,
    onProgress,
    player,
    randomAccessByTopic,
    readAttempt,
    startTime,
    windowed,
    windowRange,
  ]);

  // Toggling series visibility (`series.enabled`) re-renders the dataset with
  // the new enabled filter but never re-ingests data, which keeps the chart
  // smooth and avoids the "loading" flash on every checkbox click.
  useEffect(() => {
    const accumulator = accumulatorRef.current;
    if (!accumulator) return;
    setDataset(accumulator.buildDataset(enabledSeriesIdsRef.current, configRef.current));
  }, [enabledSeriesKey]);

  // Changing a series' visual config (line style/size/color/label) rebuilds the
  // dataset with the live visuals overlaid — a cheap re-render that never
  // re-ingests data and lets the chart apply styles incrementally.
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
    window: windowed ? windowRange : null,
  };
}
