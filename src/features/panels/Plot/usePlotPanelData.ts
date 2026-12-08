import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { timeToSec } from '@/core/analysis/timeSeries';
import type { Player, ReadErrorKind } from '@/core/types/player';
import { readErrorKind } from '@/core/players/readErrorKind';
import { useReadRetry } from '@/features/panels/common/useReadRetry';
import type { Time } from '@/core/types/ros';
import { useMessagePipelineStore } from '@/core/pipeline/store';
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
/**
 * Remote recordings longer than this duration (seconds) sample evenly-spaced single chunks
 * across `[startTime, endTime]` instead of downloading 100% of interleaved multi-camera chunks.
 * Shorter recordings (`<= 60s`) coalesce adjacent chunks into coarse contiguous reads so full
 * fidelity is preserved with very few HTTP Range requests.
 */
const REMOTE_SAMPLE_DURATION_THRESHOLD_SEC = 60;
/**
 * Maximum number of evenly-spaced single chunks sampled across `[startTime, endTime]`
 * for long remote range-backed recordings (`spreadFocus` with duration > 60 s).
 * Kept low so remote plots never trigger frequent Range request storms.
 */
const MAX_REMOTE_SAMPLE_PIECES = 16;
/**
 * Maximum number of coarse contiguous pieces for short (`<= 60 s`) remote recordings.
 * Groups adjacent chunks into larger sequential reads (~2+ chunks per piece) so RangeSource
 * coalesces transfers instead of issuing fragmented per-chunk Range request storms while
 * still covering the full timeline cleanly within the first 25% of bytes.
 */
const MAX_REMOTE_CONTIGUOUS_PIECES = 24;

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
   * When true (remote range-backed recording), read the full `[startTime, endTime]`
   * coarse-to-fine around the playhead (`readSpread`) so the full timeline takes
   * shape after a fraction of the bytes and refines progressively.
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
}

export function usePlotPanelData({
  player,
  config,
  activeTopics,
  hasPlotPaths,
  startTime,
  endTime,
  randomAccessByTopic,
  spreadFocus = false,
}: UsePlotPanelDataArgs): UsePlotPanelDataResult {
  const [dataset, setDataset] = useState<PlotDataset>(EMPTY_DATASET);
  const [loading, setLoading] = useState(false);
  const [progress, setProgress] = useState<PlotRangeReadProgress | null>(null);
  const [error, setError] = useState<{ message: string; kind?: ReadErrorKind } | null>(null);
  // Retry (`Player.retry()`) reads the recording again without a seek.
  const readAttempt = useReadRetry(error != null);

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
    if (!startTime || !endTime || activeTopics.length === 0 || !hasPlotPaths) {
      setDataset(EMPTY_DATASET);
      setLoading(false);
      setProgress(null);
      setError(null);
      return;
    }

    const controller = new AbortController();
    setDataset(EMPTY_DATASET);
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

    const durationSec = timeToSec(endTime) - timeToSec(startTime);

    void readPlotRangeIncremental({
      player,
      start: startTime,
      end: endTime,
      topics: activeTopics,
      signal: controller.signal,
      onProgress,
      maxMessages,
      // Remote range-backed recordings load calmly in a single lane with coarse coalesced
      // pieces (<= 60s) or 16 evenly-spaced sampled chunks (> 60s) to avoid Range request storms.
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
    activeTopics,
    dataConfigKey,
    endTime,
    hasPlotPaths,
    cancelDatasetFlush,
    onProgress,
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
  };
}
