import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { useIntl } from 'react-intl';
import { useShallow } from 'zustand/react/shallow';
import 'uplot/dist/uPlot.min.css';
import './uplot-theme.css';
import { messageBus } from '@/core/pipeline/messageBus';
import type { MessagePipelineState } from '@/core/pipeline/store';
import { useMessagePipeline } from '@/core/pipeline/useMessagePipeline';
import type { Player } from '@/core/types/player';
import { TopicQuickPicker } from '../framework';
import type { JointStateField, PlotConfig } from './defaults';
import { filterPlottableTopics, isPlottableTopic } from './plottableSchemas';
import { pickDefaultPlotTopic } from './pickDefaultPlotTopic';
import { secToTime } from './plotChart';
import {
  applyDetectedTopicToConfig,
  applyJointStateFieldsToConfig,
  pruneHiddenLegendKeysForDataset,
} from './plotConfigActions';
import { detectPlotSeriesForTopic } from './plotTopicService';
import {
  buildTopicByName,
  hasConfiguredPlotPaths,
  hasEnabledPlotPaths,
  isPrimaryJointState,
  selectActivePlotTopics,
  selectPrimarySeries,
} from './plotConfigSelectors';
import { hiddenSeriesIndices } from './plotLegendVisibility';
import {
  clearPlotLegendEntries,
  setPlotLegendEntries,
} from './plotPanelRuntimeStore';
import { PlotHeaderSettingsPopover } from './PlotHeaderSettingsPopover';
import { PlotJointFieldControl } from './PlotJointFieldControl';
import { PlotSeriesFilterDropdown } from './PlotSeriesFilterDropdown';
import { displaySeriesLabels } from './plotSeriesDisplay';
import { annotatePlotUnits } from './plotUnits';
import { formatPlotDatasetWarning } from './plotWarnings';
import { hasManualPlotViewport, usePlotChart, type PlotViewportState } from './usePlotChart';
import { usePlotPanelData } from './usePlotPanelData';
import { usePlotTopicDetection } from './usePlotTopicDetection';
import { timeToSec } from '@/core/analysis/timeSeries';
import { readErrorText } from '@/features/panels/common/readErrorText';
import { usePanelTopicReadError } from '@/features/panels/framework/panelReadErrors';

/** Stable empty array for activeTopics when no topics are configured. */
const EMPTY_TOPICS: string[] = [];

interface PlotPanelProps {
  player: Player;
  panelId: string;
  config: PlotConfig;
  setConfig: (next: PlotConfig | ((prev: PlotConfig) => PlotConfig)) => void;
}

/** The topic picker's floor: below it the topic is unreadable. */
const TOPIC_PICKER_MIN_WIDTH_PX = 120;
/** Space kept for the series filter + settings button + short status beside JointState field tabs. */
const TOOLBAR_CONTROLS_RESERVE_PX = 160;
/** The toolbar's `gap-1.5`. */
const TOOLBAR_GAP_PX = 6;
/** Toolbar width the field tabs leave to the topic picker, header controls, and status. */
const TOOLBAR_FIELD_TABS_RESERVE_PX = TOPIC_PICKER_MIN_WIDTH_PX + 3 * TOOLBAR_GAP_PX + TOOLBAR_CONTROLS_RESERVE_PX;

export const PlotPanel: React.FC<PlotPanelProps> = ({ player, panelId, config, setConfig }) => {
  const { formatMessage } = useIntl();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const autoTopicAppliedRef = useRef(false);
  const passiveDetectedRef = useRef<Set<string>>(new Set());
  const pointerDownRef = useRef<{ x: number; y: number } | null>(null);
  const [viewportState, setViewportState] = useState<PlotViewportState>({ x: false, y: false });
  const [highlightedKey, setHighlightedKey] = useState<string | null>(null);

  const { startTime, endTime, randomAccessByTopic, topics, remoteRangeBacked } = useMessagePipeline(
    useShallow((state: MessagePipelineState) => ({
      startTime: state.playerState.activeData?.startTime,
      endTime: state.playerState.activeData?.endTime,
      randomAccessByTopic: state.playerState.activeData?.randomAccessByTopic,
      remoteRangeBacked: state.playerState.activeData?.remoteRangeBacked,
      topics: state.playerState.activeData?.topics ?? [],
    })),
  );

  const plottableTopics = useMemo(() => filterPlottableTopics(topics), [topics]);
  const topicByName = useMemo(() => buildTopicByName(topics), [topics]);
  const activeTopicsKey = useMemo(
    () => selectActivePlotTopics(config, topicByName).join('\n'),
    [config, topicByName],
  );
  const activeTopics = useMemo(
    () => (activeTopicsKey === '' ? EMPTY_TOPICS : activeTopicsKey.split('\n')),
    [activeTopicsKey],
  );
  const hasPlotPaths = useMemo(() => hasConfiguredPlotPaths(config), [config]);
  const hasEnabledSeries = useMemo(() => hasEnabledPlotPaths(config), [config]);
  const primary = selectPrimarySeries(config);
  const showJointStateFields = isPrimaryJointState(config, topicByName);
  const primaryReadError = usePanelTopicReadError(primary?.topic);
  const isPassiveRemote = remoteRangeBacked === true;

  const { detectingTopic, applyTopicDetection } = usePlotTopicDetection({
    player,
    config,
    setConfig,
    topicByName,
    startTime,
    endTime,
    passiveRemote: isPassiveRemote,
  });

  // In passive remote mode, also subscribe to plottable series whose paths are awaiting
  // discovery from the first passively delivered message (zero extra Range scans).
  const subscribedTopicsKey = useMemo(() => {
    if (!isPassiveRemote) return activeTopicsKey;
    const topicsSet = new Set(activeTopics);
    for (const series of config.series) {
      if (!series.topic || series.path.trim().length > 0) continue;
      const info = topicByName.get(series.topic);
      if (info && isPlottableTopic(info)) topicsSet.add(series.topic);
    }
    return Array.from(topicsSet).sort().join('\n');
  }, [activeTopics, activeTopicsKey, config.series, isPassiveRemote, topicByName]);
  const subscribedTopics = useMemo(
    () => (subscribedTopicsKey === '' ? EMPTY_TOPICS : subscribedTopicsKey.split('\n')),
    [subscribedTopicsKey],
  );

  const {
    dataset: rawDataset,
    loading,
    progress,
    error,
    errorKind,
    hasReceivedMessages,
  } = usePlotPanelData({
    player,
    panelId,
    config,
    activeTopics,
    hasPlotPaths,
    startTime,
    endTime,
    randomAccessByTopic,
    passiveLive: isPassiveRemote,
  });

  // Always cover the full recording duration `[startTime, endTime]`.
  const xRange = useMemo(() => {
    if (!startTime || !endTime || config.xAxisMode !== 'timestamp') return undefined;
    return { min: timeToSec(startTime), max: timeToSec(endTime) };
  }, [config.xAxisMode, endTime, startTime]);

  const dataset = useMemo(
    () => annotatePlotUnits(rawDataset, config.series, topicByName),
    [rawDataset, config.series, topicByName],
  );

  // How evenly the points cover the full x range: the widest stretch without a point, as a fraction of
  // the range (1: nothing plotted). Shown as `data-x-gap` for the streaming tests.
  const xGap = useMemo(() => {
    const xs = dataset.data[0] as ArrayLike<number> | undefined;
    if (!xRange || !xs || xs.length === 0) return 1;
    const span = xRange.max - xRange.min;
    if (!(span > 0)) return 0;
    let gap = Math.max(0, xs[0] - xRange.min, xRange.max - xs[xs.length - 1]);
    for (let i = 1; i < xs.length; i++) gap = Math.max(gap, xs[i] - xs[i - 1]);
    return Math.min(1, gap / span);
  }, [dataset.data, xRange]);

  const hiddenSeries = useMemo(
    () => hiddenSeriesIndices(dataset.series, config.hiddenLegendKeys),
    [config.hiddenLegendKeys, dataset.series],
  );

  const handleViewportStateChange = useCallback((state: PlotViewportState) => {
    setViewportState((prev) => (prev.x === state.x && prev.y === state.y ? prev : state));
  }, []);

  const jointFieldLabels = useMemo(
    (): Record<JointStateField, string> => ({
      position: formatMessage({ id: 'panels.jointStatePlot.toolbar.field.position' }),
      velocity: formatMessage({ id: 'panels.jointStatePlot.toolbar.field.velocity' }),
      effort: formatMessage({ id: 'panels.jointStatePlot.toolbar.field.effort' }),
    }),
    [formatMessage],
  );

  const { chartRef: uplotRef, resetViewport } = usePlotChart({
    containerRef,
    player,
    panelId,
    config,
    dataset,
    hiddenSeries,
    highlightedKey,
    xRange,
    logStart: startTime,
    loading,
    breakTimeGaps: isPassiveRemote,
    onViewportStateChange: handleViewportStateChange,
    seriesFieldLabels: jointFieldLabels,
  });

  useEffect(() => {
    const subscriptions = subscribedTopics.map((topic) => ({ topic, subscriberId: panelId }));
    if (subscriptions.length > 0) {
      player.registerSubscriptions(panelId, subscriptions);
    } else {
      player.unregisterSubscriptions(panelId);
    }
  }, [player, panelId, subscribedTopics]);

  useEffect(() => () => player.unregisterSubscriptions(panelId), [player, panelId]);

  // Passive deferred field detection for custom/unknown schemas on remote recordings:
  // when a series has a topic but empty path, inspect the first live/backfilled message
  // on `messageBus` instead of issuing an extra HTTP Range scan.
  useEffect(() => {
    if (!isPassiveRemote) return;
    const pending = config.series.filter((series) => {
      if (!series.topic || series.path.trim().length > 0) return false;
      const info = topicByName.get(series.topic);
      if (!info || !isPlottableTopic(info)) return false;
      return !passiveDetectedRef.current.has(`${series.id}\0${series.topic}`);
    });
    if (pending.length === 0) return;

    const primaryId = config.series[0]?.id;
    const tryDetect = (seriesId: string, topic: string): boolean => {
      const sample = messageBus.getLastMessage(topic)?.message;
      if (sample === undefined) return false;
      const key = `${seriesId}\0${topic}`;
      passiveDetectedRef.current.add(key);
      const schemaName = topicByName.get(topic)?.type;
      const result = detectPlotSeriesForTopic({
        topic,
        schemaName,
        sample,
        existingSeriesId: seriesId,
      });
      if (result.series.some((entry) => entry.path.trim().length > 0)) {
        setConfig((prev) => applyDetectedTopicToConfig(prev, seriesId, result, seriesId === primaryId));
      }
      return true;
    };

    const unsubscribes: Array<() => void> = [];
    for (const series of pending) {
      if (tryDetect(series.id, series.topic)) continue;
      let done = false;
      const unsub = messageBus.subscribeTopic(series.topic, () => {
        if (done) return;
        if (tryDetect(series.id, series.topic)) {
          done = true;
          unsub();
        }
      });
      unsubscribes.push(unsub);
    }
    return () => {
      for (const unsub of unsubscribes) unsub();
    };
  }, [config.series, isPassiveRemote, setConfig, topicByName]);

  useEffect(() => {
    const displayLabels = displaySeriesLabels(
      dataset.series.map((series) => series.label),
      jointFieldLabels,
    );
    const entries = dataset.series.map((series, index) => ({
      key: series.key,
      label: displayLabels[index] ?? series.label,
      color: series.color,
    }));
    setPlotLegendEntries(panelId, entries);

    const keys = entries.map((entry) => entry.key);
    setConfig((prev) => pruneHiddenLegendKeysForDataset(prev, keys));
  }, [dataset.series, jointFieldLabels, panelId, setConfig]);

  useEffect(() => () => clearPlotLegendEntries(panelId), [panelId]);

  useEffect(() => {
    if (autoTopicAppliedRef.current || !startTime || !endTime) return;
    if (primary?.topic) {
      autoTopicAppliedRef.current = true;
      return;
    }
    const defaultTopic = pickDefaultPlotTopic(plottableTopics);
    if (!defaultTopic || !config.series[0]?.id) return;
    autoTopicAppliedRef.current = true;
    void applyTopicDetection(config.series[0].id, defaultTopic);
  }, [applyTopicDetection, config.series, endTime, plottableTopics, primary?.topic, startTime]);

  const updatePrimaryTopic = (topic: string) => {
    const primaryId = config.series[0]?.id;
    if (primaryId) void applyTopicDetection(primaryId, topic);
  };

  const handleJointStateFieldsChange = (fields: JointStateField[]) => {
    setConfig((prev) => applyJointStateFieldsToConfig(prev, topicByName, fields));
  };

  const primaryWarning = dataset.warnings[0];
  const warningText = primaryWarning
    ? formatPlotDatasetWarning(primaryWarning, formatMessage)
    : undefined;

  const hasSeries = activeTopics.length > 0 && hasEnabledSeries;
  const status = detectingTopic
    ? formatMessage({ id: 'panels.plot.status.detectingPaths' })
    : loading
      ? progress
        ? formatMessage(
            { id: 'panels.plot.status.loadingProgress' },
            { count: progress.messages },
          )
        : formatMessage({ id: 'panels.plot.status.loading' })
      : error
        ? readErrorText(formatMessage, error, errorKind)
        : null;

  const handleChartClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (event.detail > 1) return;
    const pointerDown = pointerDownRef.current;
    if (pointerDown) {
      const dx = event.clientX - pointerDown.x;
      const dy = event.clientY - pointerDown.y;
      if (Math.hypot(dx, dy) > 4) return;
    }
    const chart = uplotRef.current;
    if (!chart || config.xAxisMode !== 'timestamp') return;
    // posToVal expects a position relative to the plotting area (`over`).
    const rect = chart.over.getBoundingClientRect();
    const x = chart.posToVal(event.clientX - rect.left, 'x');
    if (Number.isFinite(x)) {
      player.seek(secToTime(x));
    }
  };

  const showLoadingOverlay = loading && dataset.pointCount === 0;
  const progressFraction =
    progress && progress.total > 0 ? Math.min(1, progress.completed / progress.total) : null;
  const showResetZoom = hasManualPlotViewport(viewportState);

  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-foreground" data-testid="plot-panel">
      {/* Compact header matching @ioai/lerobot-studio: Topic selector followed immediately by Series filter & Settings. */}
      <div
        ref={toolbarRef}
        className="@container/plottoolbar flex shrink-0 items-center gap-1 overflow-hidden border-b border-border bg-muted/20 px-1.5 py-1 @min-[260px]/plottoolbar:gap-1.5 @min-[260px]/plottoolbar:px-2.5"
        data-testid="plot-toolbar"
      >
        <div
          className={`${showJointStateFields ? 'min-w-[max(1.5rem,min(7.5rem,100%_-_12rem))]' : 'min-w-[3rem]'} flex-1 max-w-[220px]`}
        >
          <TopicQuickPicker
            value={primary?.topic ?? ''}
            onChange={updatePrimaryTopic}
            topics={plottableTopics}
            placeholder={formatMessage({ id: 'panels.plot.toolbar.selectTopic' })}
            triggerClassName="h-6 text-xs px-2 hover:bg-muted/60"
          />
        </div>
        <PlotSeriesFilterDropdown
          panelId={panelId}
          config={config}
          setConfig={setConfig}
          onHighlightKey={setHighlightedKey}
        />
        <PlotHeaderSettingsPopover
          panelId={panelId}
          player={player}
          config={config}
          setConfig={setConfig}
          startTime={startTime}
          endTime={endTime}
          randomAccessByTopic={randomAccessByTopic}
        />
        {showJointStateFields && (
          <PlotJointFieldControl
            fields={config.jointStateFields}
            fieldLabels={jointFieldLabels}
            onChange={handleJointStateFieldsChange}
            toolbarRef={toolbarRef}
            reservedWidth={TOOLBAR_FIELD_TABS_RESERVE_PX}
          />
        )}
        <div className="ml-auto flex min-w-0 items-center gap-1.5">
          {status && (
            <span
              className="hidden min-w-0 truncate whitespace-nowrap text-[10px] text-muted-foreground @min-[300px]/plottoolbar:inline"
              data-testid="plot-status"
              title={status}
            >
              {status}
            </span>
          )}
          {showResetZoom && (
            <button
              type="button"
              data-testid="plot-reset-zoom"
              className="inline-flex h-6 shrink-0 items-center gap-1 rounded px-1.5 text-[11px] text-foreground hover:bg-muted/60"
              onClick={(event) => {
                event.stopPropagation();
                resetViewport();
              }}
              title={formatMessage({ id: 'panels.plot.toolbar.resetZoom' })}
              aria-label={formatMessage({ id: 'panels.plot.toolbar.resetZoomAria' })}
            >
              <RotateCcw className="h-3 w-3" aria-hidden />
              <span className="hidden @min-[420px]/plottoolbar:inline">
                {formatMessage({ id: 'panels.plot.toolbar.resetZoom' })}
              </span>
            </button>
          )}
        </div>
      </div>
      <div className="relative flex min-h-0 flex-1 flex-col">
        {/* Slim progress bar that runs across the top while the range read streams in. */}
        {loading && (
          <div className="pointer-events-none absolute inset-x-0 top-0 z-10 h-0.5 bg-transparent">
            {progressFraction == null ? (
              <div className="h-full w-1/3 animate-pulse rounded-r-full bg-primary/60" />
            ) : (
              <div
                className="h-full bg-primary/70 transition-[width] duration-150 ease-linear"
                style={{ width: `${Math.round(progressFraction * 100)}%` }}
              />
            )}
          </div>
        )}
        <div
          ref={containerRef}
          data-testid="plot-chart"
          data-point-count={dataset.pointCount}
          data-x-gap={xGap.toFixed(3)}
          data-loading={loading}
          className="plot-uplot min-h-0 w-full flex-1 overflow-hidden"
          onPointerDown={(event) => {
            pointerDownRef.current = { x: event.clientX, y: event.clientY };
          }}
          onClick={handleChartClick}
        />
        {!hasSeries && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center px-4 text-center text-xs text-muted-foreground">
            {formatMessage({ id: 'panels.plot.empty.selectTopic' })}
          </div>
        )}
        {/* Centered overlay only on first paint; subsequent batches stream in on top of the chart. */}
        {showLoadingOverlay && hasSeries && !error && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center px-4 text-center text-xs text-muted-foreground">
            {progress
              ? formatMessage(
                  { id: 'panels.plot.status.loadingProgress' },
                  { count: progress.messages },
                )
              : formatMessage({ id: 'panels.plot.status.loading' })}
          </div>
        )}
        {hasSeries &&
          !loading &&
          !detectingTopic &&
          !error &&
          !primaryReadError &&
          (!isPassiveRemote || hasReceivedMessages) &&
          dataset.pointCount === 0 && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center px-4 text-center text-xs text-muted-foreground">
            {formatMessage({ id: 'panels.plot.empty.noNumericData' })}
          </div>
        )}
        {warningText && (
          <div className="absolute bottom-1 left-1 max-w-[70%] rounded border border-border bg-card/90 px-2 py-1 text-[10px] text-muted-foreground">
            {warningText}
          </div>
        )}
      </div>
    </div>
  );
};
