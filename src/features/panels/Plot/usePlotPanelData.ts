import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { resolvePlotEventTimestamp, timeToSec } from '@/core/analysis/timeSeries';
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
import { isConfiguredSeries, quantizePlotX } from './plotPointCollector';
import { readPlotRangeIncremental, type PlotRangeReadProgress } from './rangeReader';
import type { PlotDatasetWarning } from './plotWarnings';
import type { PlotTimeInterval } from './types';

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
/** Tolerance when bridging a paused frame at the playhead into the run that starts playing from it. */
const PLAY_START_ANCHOR_TOLERANCE_SEC = 0.5;
const INTERVAL_MERGE_EPSILON_SEC = 1e-3;

interface PassiveCachedEntry {
  event: MessageEvent;
  /** Continuous-playback run id; paused backfills each get a fresh id so sparse seeks never bridge. */
  runId: number;
  receiveSec: number;
}

interface PassivePlayerHistory {
  byTopic: Map<string, Map<string, PassiveCachedEntry>>;
  nextRunId: number;
  activePlayRunId: number | null;
  lastPlayTimeSec: number | null;
  playRunStartSec: number | null;
}

const passiveHistoryByPlayer = new WeakMap<Player, PassivePlayerHistory>();

function getPassivePlayerHistory(player: Player): PassivePlayerHistory {
  let history = passiveHistoryByPlayer.get(player);
  if (!history) {
    history = {
      byTopic: new Map(),
      nextRunId: 0,
      activePlayRunId: null,
      lastPlayTimeSec: null,
      playRunStartSec: null,
    };
    passiveHistoryByPlayer.set(player, history);
  }
  return history;
}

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

function getPassiveTopicCache(player: Player, topic: string): Map<string, PassiveCachedEntry> {
  const history = getPassivePlayerHistory(player);
  let messages = history.byTopic.get(topic);
  if (!messages) {
    messages = new Map();
    history.byTopic.set(topic, messages);
  }
  return messages;
}

/** Return the most recently cached passive message payload for `topic`, if any. */
export function getLatestPassiveCachedMessage(player: Player, topic: string): unknown {
  const cache = passiveHistoryByPlayer.get(player)?.byTopic.get(topic);
  if (!cache || cache.size === 0) return undefined;
  let latest: PassiveCachedEntry | undefined;
  for (const entry of cache.values()) {
    latest = entry;
  }
  return latest?.event.message;
}

/** Merge overlapping or touching `[start, end]` intervals into sorted disjoint ranges. */
export function mergePlotTimeIntervals(intervals: ReadonlyArray<PlotTimeInterval>): PlotTimeInterval[] {
  if (intervals.length === 0) return [];
  const sorted = [...intervals].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: PlotTimeInterval[] = [{ start: sorted[0].start, end: sorted[0].end }];
  for (let i = 1; i < sorted.length; i++) {
    const next = sorted[i];
    const last = merged[merged.length - 1];
    if (next.start <= last.end + INTERVAL_MERGE_EPSILON_SEC) {
      if (next.end > last.end) last.end = next.end;
    } else {
      merged.push({ start: next.start, end: next.end });
    }
  }
  return merged;
}

function recordPassiveEntry(
  player: Player,
  event: MessageEvent,
  runId: number,
  receiveSec: number,
  promoteExistingRun: boolean,
): PassiveCachedEntry {
  const entry: PassiveCachedEntry = { event, runId, receiveSec };
  if (hasLargeBinaryPayload(event.message)) return entry;
  const cache = getPassiveTopicCache(player, event.topic);
  const key = passiveMessageKey(event);
  const existing = cache.get(key);
  if (existing) {
    // Re-observing a message during an active continuous playback run bridges it
    // with the new run; paused backfills never overwrite an existing continuous run.
    if (promoteExistingRun) {
      existing.runId = runId;
    }
    return existing;
  }
  if (cache.size >= MAX_PASSIVE_CACHED_MESSAGES_PER_TOPIC) {
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
  cache.set(key, entry);
  return entry;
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
  const buildDatasetSnapshotRef = useRef<(() => PlotDataset) | null>(null);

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

      const history = getPassivePlayerHistory(player);
      const activeTopicSet = new Set(stableActiveTopics);
      const configuredSeries = config.series.filter(isConfiguredSeries);
      const accumulator = new PlotDatasetAccumulator(config, {
        forceDownsample: false,
        logStart: startTime,
        logEnd: endTime,
      });
      accumulatorRef.current = accumulator;

      let disposed = false;
      let hasFlushedData = false;
      const seenKeys = new Set<string>();
      const maxSeenKeys = MAX_PASSIVE_CACHED_MESSAGES_PER_TOPIC * Math.max(1, stableActiveTopics.length);
      const runBoundsBySeriesId = new Map<string, Map<number, PlotTimeInterval>>();
      const anchoredTopicsByRunId = new Map<number, Set<string>>();

      const recordRunBoundForEvent = (event: MessageEvent, runId: number): void => {
        if (config.xAxisMode !== 'timestamp') return;
        for (const series of configuredSeries) {
          if (series.topic !== event.topic) continue;
          const x = quantizePlotX(
            timeToSec(
              resolvePlotEventTimestamp(event, series.timestampMode, startTime, endTime).time,
            ),
          );
          if (!Number.isFinite(x)) continue;
          let byRun = runBoundsBySeriesId.get(series.id);
          if (!byRun) {
            byRun = new Map();
            runBoundsBySeriesId.set(series.id, byRun);
          }
          const existing = byRun.get(runId);
          if (!existing) {
            byRun.set(runId, { start: x, end: x });
          } else {
            if (x < existing.start) existing.start = x;
            if (x > existing.end) existing.end = x;
          }
        }
      };

      const bridgePlayStartAnchor = (topic: string, runId: number): void => {
        const anchorSec = history.playRunStartSec;
        if (anchorSec == null) return;
        let anchored = anchoredTopicsByRunId.get(runId);
        if (!anchored) {
          anchored = new Set();
          anchoredTopicsByRunId.set(runId, anchored);
        }
        if (anchored.has(topic)) return;
        anchored.add(topic);
        const cache = history.byTopic.get(topic);
        if (!cache) return;
        for (const cached of cache.values()) {
          if (Math.abs(cached.receiveSec - anchorSec) <= PLAY_START_ANCHOR_TOLERANCE_SEC) {
            recordRunBoundForEvent(cached.event, runId);
          }
        }
      };

      const buildPassiveDataset = (): PlotDataset => {
        const base = accumulator.buildDataset(enabledSeriesIdsRef.current, configRef.current);
        if (configRef.current.xAxisMode !== 'timestamp' || base.series.length === 0) {
          return base;
        }
        const mergedBySeriesId = new Map<string, PlotTimeInterval[]>();
        for (const [seriesId, byRun] of runBoundsBySeriesId) {
          mergedBySeriesId.set(seriesId, mergePlotTimeIntervals(Array.from(byRun.values())));
        }
        const loadedRangesBySeries = base.series.map((runtimeSeries) => {
          const id = runtimeSeries.seriesConfigId ?? runtimeSeries.key.split(':')[0] ?? '';
          return mergedBySeriesId.get(id) ?? [];
        });
        return { ...base, loadedRangesBySeries };
      };
      buildDatasetSnapshotRef.current = buildPassiveDataset;

      const rememberSeenKey = (key: string): boolean => {
        if (seenKeys.has(key)) return false;
        if (seenKeys.size >= maxSeenKeys) {
          const oldest = seenKeys.keys().next();
          if (!oldest.done) seenKeys.delete(oldest.value);
        }
        seenKeys.add(key);
        return true;
      };

      const ingestSeedEntries = (entries: PassiveCachedEntry[]): boolean => {
        const fresh: MessageEvent[] = [];
        for (const entry of entries) {
          if (!activeTopicSet.has(entry.event.topic)) continue;
          recordRunBoundForEvent(entry.event, entry.runId);
          const key = `${entry.event.topic}|${passiveMessageKey(entry.event)}`;
          if (!rememberSeenKey(key)) continue;
          fresh.push(entry.event);
        }
        if (fresh.length === 0) return false;
        accumulator.append(fresh);
        return true;
      };

      const ingestBatch = (events: MessageEvent[]): boolean => {
        const activeData = useMessagePipelineStore.getState().playerState.activeData;
        const isPlaying = activeData?.isPlaying === true;
        const speed = activeData?.speed ?? 1;
        const maxContinuousStepSec = Math.max(1.5, Math.abs(speed) * 0.75);
        const fresh: MessageEvent[] = [];
        let updatedBounds = false;
        for (const event of events) {
          if (!activeTopicSet.has(event.topic)) continue;
          const receiveSec = timeToSec(event.receiveTime);
          let runId: number;
          if (!isPlaying) {
            runId = ++history.nextRunId;
          } else {
            if (
              history.activePlayRunId == null
              || (history.lastPlayTimeSec != null
                && (receiveSec < history.lastPlayTimeSec - maxContinuousStepSec
                  || receiveSec - history.lastPlayTimeSec > maxContinuousStepSec))
            ) {
              history.activePlayRunId = ++history.nextRunId;
              history.playRunStartSec = receiveSec;
            }
            if (history.lastPlayTimeSec == null || receiveSec > history.lastPlayTimeSec) {
              history.lastPlayTimeSec = receiveSec;
            }
            runId = history.activePlayRunId;
            bridgePlayStartAnchor(event.topic, runId);
          }
          const stored = recordPassiveEntry(player, event, runId, receiveSec, isPlaying);
          recordRunBoundForEvent(event, isPlaying ? runId : stored.runId);
          updatedBounds = true;
          const key = `${event.topic}|${passiveMessageKey(event)}`;
          if (!rememberSeenKey(key)) continue;
          fresh.push(event);
        }
        if (fresh.length > 0) {
          accumulator.append(fresh);
          return true;
        }
        return updatedBounds && isPlaying && accumulator.getMessageCount() > 0;
      };

      const flushPassiveDataset = () => {
        datasetFrameRef.current = null;
        datasetTimeoutRef.current = null;
        if (disposed) return;
        lastDatasetFlushMsRef.current = performance.now();
        hasFlushedData = accumulator.getMessageCount() > 0;
        setHasReceivedMessages(hasFlushedData);
        setDataset(buildPassiveDataset());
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
      const seedEntries: PassiveCachedEntry[] = [];
      for (const topic of stableActiveTopics) {
        const cached = history.byTopic.get(topic);
        if (cached) {
          for (const entry of cached.values()) seedEntries.push(entry);
        }
      }
      const seededFromCache = ingestSeedEntries(seedEntries);
      const busSeed: MessageEvent[] = [];
      if (panelId) {
        const subBatch = messageBus.getSubscriberMessages(panelId);
        if (subBatch) busSeed.push(...subBatch);
      }
      for (const topic of stableActiveTopics) {
        const last = messageBus.getLastMessage(topic);
        if (last) busSeed.push(last);
      }
      const seededFromBus = busSeed.length > 0 ? ingestBatch(busSeed) : false;
      if (seededFromCache || seededFromBus) {
        flushPassiveDataset();
      } else {
        setHasReceivedMessages(false);
        setDataset(EMPTY_DATASET);
      }

      const unsubscribes: Array<() => void> = [];
      if (typeof player.subscribeCurrentTime === 'function') {
        unsubscribes.push(
          player.subscribeCurrentTime((time) => {
            const activeData = useMessagePipelineStore.getState().playerState.activeData;
            const isPlaying = activeData?.isPlaying === true;
            const tSec = timeToSec(time);
            if (!isPlaying) {
              history.activePlayRunId = null;
              history.lastPlayTimeSec = null;
              history.playRunStartSec = null;
              return;
            }
            const speed = activeData?.speed ?? 1;
            const maxContinuousStepSec = Math.max(1.5, Math.abs(speed) * 0.75);
            if (
              history.activePlayRunId == null
              || history.lastPlayTimeSec == null
              || tSec < history.lastPlayTimeSec - 0.05
              || tSec - history.lastPlayTimeSec > maxContinuousStepSec
            ) {
              history.activePlayRunId = ++history.nextRunId;
              history.playRunStartSec = tSec;
            }
            history.lastPlayTimeSec = tSec;
          }),
        );
      }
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
        buildDatasetSnapshotRef.current = null;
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
    buildDatasetSnapshotRef.current = () =>
      accumulator.buildDataset(enabledSeriesIdsRef.current, configRef.current);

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
      buildDatasetSnapshotRef.current = null;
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
    const buildSnapshot = buildDatasetSnapshotRef.current;
    if (!buildSnapshot) return;
    setDataset(buildSnapshot());
  }, [enabledSeriesKey]);

  // Changing a series' visual config (line style/size/color/label) rebuilds the
  // dataset with the live visuals overlaid without re-ingesting data.
  useEffect(() => {
    const buildSnapshot = buildDatasetSnapshotRef.current;
    if (!buildSnapshot) return;
    setDataset(buildSnapshot());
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
