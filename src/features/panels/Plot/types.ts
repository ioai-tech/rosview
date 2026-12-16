import type uPlot from 'uplot';
import type { Time } from '@/core/types/ros';
import type { PlotLineStyle } from './defaults';
import type { PlotDatasetWarning } from './plotWarnings';

export interface PlotTimeInterval {
  start: number;
  end: number;
}

export interface PlotRuntimeSeries {
  key: string;
  label: string;
  color: string;
  lineStyle: PlotLineStyle;
  lineSize: number;
  enabled: boolean;
  /** Owning PlotSeriesConfig.id (populated by accumulator for per-series metadata). */
  seriesConfigId?: string;
  /** Physical unit inferred from the message schema; undefined when unknown. */
  unit?: string;
}

export interface PlotDataset {
  xLabel: string;
  series: PlotRuntimeSeries[];
  data: uPlot.AlignedData;
  pointCount: number;
  /** Share of raw X-axis samples kept after downsampling; 1 when nothing was dropped. */
  sampleRatio: number;
  warnings: PlotDatasetWarning[];
  /** Y-axis unit shared by every series; undefined when unknown or mixed-with-unknown. */
  yUnit?: string;
  /**
   * Disjoint sorted time intervals continuously loaded for each runtime series
   * (aligned with `series`), populated in passive remote streaming mode so line
   * gaps match actual unloaded segments even across sparse seeks or mixed cadences.
   */
  loadedRangesBySeries?: ReadonlyArray<ReadonlyArray<PlotTimeInterval>>;
}

export interface BuildPlotDatasetOptions {
  /** When true, force downsampling regardless of config.downsampleMode. */
  forceDownsample?: boolean;
  /** Prepended warnings (e.g. non-indexed source notice). */
  extraWarnings?: PlotDatasetWarning[];
  /** Log bounds used to reject invalid header stamps for timestamp mode. */
  logStart?: Time;
  logEnd?: Time;
}

export interface PointBucket {
  series: PlotRuntimeSeries;
  points: import('@/core/analysis/timeSeries').NumericPoint[];
  /** Optional quantized-X index for O(1) in-place deduplication during looped playback. */
  pointIndexByX?: Map<number, number>;
  derivative: boolean;
  seriesConfigId: string;
}

export type PlotStatusKind =
  | { kind: 'detecting' }
  | { kind: 'loading'; messages?: number }
  | { kind: 'error'; message: string }
  | { kind: 'sampling'; percent: number }
  | { kind: 'idle' };
