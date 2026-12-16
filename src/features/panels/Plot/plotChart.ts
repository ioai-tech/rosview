import uPlot from 'uplot';
import { timeToSec } from '@/core/analysis/timeSeries';
import type { Time } from '@/core/types/ros';
import { formatDurationNs } from '@/shared/utils/time';
import type { PlotDataset, PlotRuntimeSeries } from './datasets';
import type { PlotXAxisMode } from './defaults';
import type { PlotTimeInterval } from './types';
import { buildPlotTooltipRows, type PlotTooltipSeries } from './plotSeriesDisplay';
import { getRosViewAxisColors, getRosViewCssVarColor, getRosViewRoot } from './chartTheme';
import { nearestSampleIndex } from './plotDecimate';

export interface PlotChartColors {
  axisStroke: string;
  gridStroke: string;
  tickStroke: string;
  playheadStroke: string;
  cursorLabelText: string;
  cursorLabelMutedText: string;
  cursorLabelBg: string;
  cursorLabelBorder: string;
  cursorLabelHighlightBg: string;
}

export function readPlotChartColors(
  hintEl?: HTMLElement | null,
  resolvedTheme?: 'light' | 'dark',
): PlotChartColors {
  const root = getRosViewRoot(hintEl);
  const dark =
    resolvedTheme != null
      ? resolvedTheme === 'dark'
      : Boolean(root?.classList.contains('dark'));
  const { axisStroke, gridStroke, tickStroke } = getRosViewAxisColors(root, dark);

  return {
    axisStroke,
    gridStroke,
    tickStroke,
    playheadStroke: getRosViewCssVarColor(root, '--destructive', '#ef4444'),
    cursorLabelText: getRosViewCssVarColor(root, '--popover-foreground', dark ? '#fafafa' : '#18181b'),
    cursorLabelMutedText: getRosViewCssVarColor(root, '--muted-foreground', dark ? '#a1a1aa' : '#71717a'),
    cursorLabelBg: getRosViewCssVarColor(root, '--popover', dark ? 'rgb(28, 28, 28)' : 'rgb(255, 255, 255)'),
    cursorLabelBorder: getRosViewCssVarColor(
      root,
      '--border',
      dark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.1)',
    ),
    cursorLabelHighlightBg: getRosViewCssVarColor(
      root,
      '--muted',
      dark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.05)',
    ),
  };
}

export function secToTime(sec: number): Time {
  const nsec = BigInt(Math.round(sec * 1e9));
  return { sec: Number(nsec / 1_000_000_000n), nsec: Number(nsec % 1_000_000_000n) };
}

export function formatPlotYValue(value: number): string {
  if (!Number.isFinite(value)) return '';
  const abs = Math.abs(value);
  if (abs >= 10_000) return value.toFixed(0);
  if (abs >= 100) return value.toFixed(1);
  if (abs >= 1) return value.toFixed(3);
  if (abs >= 0.001) return value.toFixed(4);
  return value.toExponential(2);
}

export function formatPlotXValue(
  value: number,
  xAxisMode: PlotXAxisMode,
  logStart?: Time,
): string {
  if (!Number.isFinite(value)) return '';
  if (xAxisMode === 'timestamp') {
    if (logStart) {
      const deltaNs = BigInt(Math.round((value - timeToSec(logStart)) * 1e9));
      return formatDurationNs(deltaNs < 0n ? 0n : deltaNs);
    }
    return new Date(value * 1000).toLocaleTimeString(undefined, {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      fractionalSecondDigits: 3,
    });
  }
  if (Number.isInteger(value)) return String(value);
  return value.toFixed(3);
}

export interface PlotScaleRange {
  min: number;
  max: number;
}

export function clampScaleToRange(
  scale: PlotScaleRange,
  fullRange?: PlotScaleRange,
  minWidth = 1e-6,
): PlotScaleRange {
  let min = Math.min(scale.min, scale.max - minWidth);
  let max = Math.max(scale.max, min + minWidth);

  if (!fullRange) return { min, max };

  const fullWidth = fullRange.max - fullRange.min;
  const width = max - min;
  if (!Number.isFinite(fullWidth) || fullWidth <= 0 || width >= fullWidth) {
    return { ...fullRange };
  }

  if (min < fullRange.min) {
    max += fullRange.min - min;
    min = fullRange.min;
  }
  if (max > fullRange.max) {
    min -= max - fullRange.max;
    max = fullRange.max;
  }

  return {
    min: Math.max(fullRange.min, min),
    max: Math.min(fullRange.max, max),
  };
}

export function zoomScaleAroundCursor(
  scale: PlotScaleRange,
  cursorVal: number,
  factor: number,
  fullRange?: PlotScaleRange,
): PlotScaleRange {
  const width = scale.max - scale.min;
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(cursorVal)) return scale;
  const safeFactor = Math.min(100, Math.max(0.01, factor));
  const ratio = Math.min(1, Math.max(0, (cursorVal - scale.min) / width));
  const nextWidth = width * safeFactor;
  return clampScaleToRange({
    min: cursorVal - nextWidth * ratio,
    max: cursorVal + nextWidth * (1 - ratio),
  }, fullRange);
}

export function panScale(
  scale: PlotScaleRange,
  deltaPx: number,
  plotWidth: number,
  fullRange?: PlotScaleRange,
): PlotScaleRange {
  const width = scale.max - scale.min;
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(deltaPx) || plotWidth <= 0) {
    return scale;
  }
  const deltaVal = -(deltaPx / plotWidth) * width;
  return clampScaleToRange({
    min: scale.min + deltaVal,
    max: scale.max + deltaVal,
  }, fullRange);
}

/** uPlot X-axis tick labels; reuses formatPlotXValue so ticks match hover labels. */
export function formatPlotXAxisTicks(
  splits: number[],
  xAxisMode: PlotXAxisMode,
  logStart?: Time,
): string[] {
  return splits.map((value) => formatPlotXValue(value, xAxisMode, logStart));
}

const RELATIVE_TIME_INCRS_SEC = [
  0.001, 0.002, 0.005,
  0.01, 0.02, 0.05,
  0.1, 0.2, 0.5,
  1, 2, 5, 10, 15, 30,
  60, 120, 300, 600, 900, 1800, 3600,
  7200, 14_400, 21_600, 43_200,
] as const;

/** Pick a human-friendly tick step (seconds) for relative-time axes. */
export function pickRelativeTimeIncrement(rawStepSec: number): number {
  if (!Number.isFinite(rawStepSec) || rawStepSec <= 0) return 1;
  for (const step of RELATIVE_TIME_INCRS_SEC) {
    if (step >= rawStepSec) return step;
  }
  const magnitude = 10 ** Math.ceil(Math.log10(rawStepSec));
  return magnitude;
}

/**
 * Grid/tick positions aligned to log-relative time (0, step, 2*step, …),
 * returned as absolute epoch seconds for uPlot positioning.
 */
export function computeRelativeTimeSplits(
  scaleMin: number,
  scaleMax: number,
  originSec: number,
  minSpacePx: number,
  plotWidthPx: number,
): number[] {
  const relMin = scaleMin - originSec;
  const relMax = scaleMax - originSec;
  if (!Number.isFinite(relMin) || !Number.isFinite(relMax) || relMax <= relMin) {
    return [scaleMin];
  }

  const targetCount = Math.max(2, Math.floor(plotWidthPx / Math.max(minSpacePx, 30)));
  const incr = pickRelativeTimeIncrement((relMax - relMin) / targetCount);

  const splits: number[] = [];
  const firstIdx = Math.ceil(relMin / incr - 1e-12);
  const lastIdx = Math.floor(relMax / incr + 1e-12);
  for (let idx = firstIdx; idx <= lastIdx; idx++) {
    const rel = idx * incr;
    if (rel >= relMin - incr * 1e-9 && rel <= relMax + incr * 1e-9) {
      splits.push(originSec + rel);
    }
  }

  if (relMin <= 0 && relMax >= 0) {
    const zero = originSec;
    if (!splits.some((value) => Math.abs(value - zero) < incr * 1e-9)) {
      splits.push(zero);
      splits.sort((a, b) => a - b);
    }
  }

  return splits.length > 0 ? splits : [scaleMin];
}

interface CursorLabelElements {
  x: HTMLDivElement;
  y: HTMLDivElement;
  tip: HTMLDivElement;
}

const TOOLTIP_MAX_ROWS = 12;

const cursorLabelsByChart = new WeakMap<uPlot, CursorLabelElements>();

function applyCursorLabelStyle(el: HTMLDivElement, colors: PlotChartColors): void {
  el.style.position = 'absolute';
  el.style.display = 'none';
  el.style.font = '11px ui-sans-serif, system-ui, -apple-system, sans-serif';
  el.style.lineHeight = '1.3';
  el.style.padding = '2px 6px';
  el.style.borderRadius = '6px';
  el.style.background = colors.cursorLabelBg;
  el.style.color = colors.cursorLabelText;
  el.style.border = `1px solid ${colors.cursorLabelBorder}`;
  el.style.boxShadow = '0 6px 18px rgba(0, 0, 0, 0.18)';
  el.style.backdropFilter = 'blur(8px)';
  el.style.pointerEvents = 'none';
  el.style.whiteSpace = 'nowrap';
  el.style.zIndex = '20';
}

function initCursorLabels(u: uPlot, colors: PlotChartColors): void {
  if (cursorLabelsByChart.has(u)) return;

  const xLabel = document.createElement('div');
  const yLabel = document.createElement('div');
  applyCursorLabelStyle(xLabel, colors);
  applyCursorLabelStyle(yLabel, colors);
  xLabel.style.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
  yLabel.style.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';

  const tip = document.createElement('div');
  applyCursorLabelStyle(tip, colors);
  tip.style.padding = '6px 8px';
  tip.style.minWidth = '150px';
  tip.style.maxWidth = '300px';
  tip.dataset.testid = 'plot-hover-tooltip';

  u.over.appendChild(xLabel);
  u.over.appendChild(yLabel);
  u.over.appendChild(tip);
  cursorLabelsByChart.set(u, { x: xLabel, y: yLabel, tip });
}

function hideCursorLabels(u: uPlot): void {
  const labels = cursorLabelsByChart.get(u);
  if (!labels) return;
  labels.x.style.display = 'none';
  labels.y.style.display = 'none';
  labels.tip.style.display = 'none';
}

function updateCursorLabels(
  u: uPlot,
  xAxisMode: PlotXAxisMode,
  logStart: Time | undefined,
  colors: PlotChartColors,
  getTooltipSeries?: () => PlotTooltipSeries[],
  getFullData?: () => uPlot.AlignedData,
): void {
  const labels = cursorLabelsByChart.get(u);
  if (!labels) return;

  const cx = u.cursor.left ?? -1;
  const cy = u.cursor.top ?? -1;
  const plotW = u.bbox.width / (window.devicePixelRatio || 1);
  const plotH = u.bbox.height / (window.devicePixelRatio || 1);

  if (cx < 0 || cy < 0 || cx > plotW || cy > plotH) {
    hideCursorLabels(u);
    return;
  }

  const xVal = u.posToVal(cx, 'x');
  const yVal = u.posToVal(cy, 'y');

  labels.x.textContent = formatPlotXValue(xVal, xAxisMode, logStart);
  labels.x.style.display = 'block';
  labels.x.style.left = `${cx}px`;
  labels.x.style.top = `${plotH}px`;
  labels.x.style.transform = 'translate(-50%, calc(-100% - 4px))';

  labels.y.textContent = formatPlotYValue(yVal);
  labels.y.style.display = 'block';
  labels.y.style.left = '4px';
  labels.y.style.top = `${cy}px`;
  labels.y.style.transform = 'translateY(-50%)';

  updateHoverTooltip(u, labels.tip, cx, cy, plotW, plotH, xVal, xAxisMode, logStart, colors, getTooltipSeries, getFullData);
}

function updateHoverTooltip(
  u: uPlot,
  tip: HTMLDivElement,
  cx: number,
  cy: number,
  plotW: number,
  plotH: number,
  cursorXVal: number,
  xAxisMode: PlotXAxisMode,
  logStart: Time | undefined,
  colors: PlotChartColors,
  getTooltipSeries?: () => PlotTooltipSeries[],
  getFullData?: () => uPlot.AlignedData,
): void {
  if (!getTooltipSeries) {
    tip.style.display = 'none';
    return;
  }

  // Prefer full-resolution data for monotonic timestamp/index plots so hover values
  // stay exact even when the canvas renders min/max decimated buckets.
  const fullData = getFullData?.();
  let sourceData: ReadonlyArray<ArrayLike<number | null | undefined>> =
    u.data as ReadonlyArray<ArrayLike<number | null | undefined>>;
  let idx: number | null = u.cursor.idx ?? null;

  if (
    fullData &&
    (xAxisMode === 'timestamp' || xAxisMode === 'index') &&
    fullData[0] &&
    fullData[0].length > 0 &&
    Number.isFinite(cursorXVal)
  ) {
    const fullIdx = nearestSampleIndex(fullData[0], cursorXVal);
    if (fullIdx >= 0) {
      sourceData = fullData as ReadonlyArray<ArrayLike<number | null | undefined>>;
      idx = fullIdx;
    }
  }

  if (idx == null || idx < 0) {
    tip.style.display = 'none';
    return;
  }

  const meta = getTooltipSeries();
  const shown = meta.map((entry, i) => ({ ...entry, show: entry.show && u.series[i + 1]?.show !== false }));
  const rows = buildPlotTooltipRows(sourceData, idx, shown);
  if (rows.length === 0) {
    tip.style.display = 'none';
    return;
  }

  // Find the visible series closest vertically to the pointer for subtle emphasis.
  let closestIdx = -1;
  let closestDist = Infinity;
  rows.forEach((row, rIdx) => {
    const seriesIdx = meta.findIndex((m) => m.label === row.label && m.color === row.color);
    const numeric = seriesIdx >= 0 ? sourceData[seriesIdx + 1]?.[idx] : null;
    if (typeof numeric === 'number' && Number.isFinite(numeric)) {
      const yPx = u.valToPos(numeric, 'y');
      const dist = Math.abs(yPx - cy);
      if (dist < closestDist) {
        closestDist = dist;
        closestIdx = rIdx;
      }
    }
  });

  tip.replaceChildren();
  const xVal = sourceData[0]?.[idx];
  if (typeof xVal === 'number' && Number.isFinite(xVal)) {
    const head = document.createElement('div');
    head.style.color = colors.cursorLabelMutedText;
    head.style.fontFamily = 'ui-monospace, SFMono-Regular, Menlo, monospace';
    head.style.fontSize = '10px';
    head.style.marginBottom = '3px';
    head.textContent = formatPlotXValue(xVal, xAxisMode, logStart);
    tip.appendChild(head);
  }

  const visibleRows = rows.slice(0, TOOLTIP_MAX_ROWS);
  visibleRows.forEach((row, rIdx) => {
    const line = document.createElement('div');
    line.style.display = 'flex';
    line.style.alignItems = 'center';
    line.style.gap = '8px';
    line.style.padding = '1px 4px';
    line.style.margin = '0 -4px';
    line.style.borderRadius = '4px';
    if (rIdx === closestIdx) {
      line.style.background = colors.cursorLabelHighlightBg;
      line.style.fontWeight = '600';
    }
    const swatch = document.createElement('span');
    swatch.style.cssText = `display:inline-block;width:10px;height:0;border-top:2px solid ${row.color};flex:none;`;
    const name = document.createElement('span');
    name.textContent = row.label;
    name.style.flex = '1';
    name.style.minWidth = '0';
    name.style.overflow = 'hidden';
    name.style.textOverflow = 'ellipsis';
    const val = document.createElement('span');
    val.textContent = row.value;
    val.style.fontFamily = 'ui-monospace, SFMono-Regular, Menlo, monospace';
    val.style.fontVariantNumeric = 'tabular-nums';
    val.style.flexShrink = '0';
    line.append(swatch, name, val);
    tip.appendChild(line);
  });

  if (rows.length > TOOLTIP_MAX_ROWS) {
    const more = document.createElement('div');
    more.style.color = colors.cursorLabelMutedText;
    more.style.fontSize = '10px';
    more.style.marginTop = '2px';
    more.textContent = `+${rows.length - TOOLTIP_MAX_ROWS}`;
    tip.appendChild(more);
  }
  tip.style.display = 'block';

  // Flip to the left of the cursor when the right side would overflow the plot.
  const width = tip.offsetWidth;
  const flip = cx + 12 + width > plotW && cx - 12 - width > 0;
  tip.style.left = `${flip ? cx - 12 - width : cx + 12}px`;
  const maxTop = Math.max(0, plotH - tip.offsetHeight);
  tip.style.top = `${Math.min(Math.max(0, cy - tip.offsetHeight / 2), maxTop)}px`;
}

function destroyCursorLabels(u: uPlot): void {
  const labels = cursorLabelsByChart.get(u);
  if (!labels) return;
  labels.x.remove();
  labels.y.remove();
  labels.tip.remove();
  cursorLabelsByChart.delete(u);
}

function drawPlayhead(
  u: uPlot,
  getCurrentTimeSec: () => number | undefined,
  stroke: string,
): void {
  const timeSec = getCurrentTimeSec();
  if (timeSec == null || !Number.isFinite(timeSec)) return;

  const xPos = u.valToPos(timeSec, 'x', true);
  const { top, height, left, width } = u.bbox;
  if (xPos < left || xPos > left + width) return;

  const ctx = u.ctx;
  const dpr = window.devicePixelRatio || 1;
  ctx.save();
  ctx.strokeStyle = stroke;
  ctx.lineWidth = 1.5 * dpr;
  ctx.setLineDash([4 * dpr, 3 * dpr]);
  ctx.globalAlpha = 0.9;
  ctx.beginPath();
  ctx.moveTo(xPos, top);
  ctx.lineTo(xPos, top + height);
  ctx.stroke();
  ctx.restore();
}

export interface PlotChartBuildContext {
  panelId: string;
  xAxisMode: PlotXAxisMode;
  xRange?: { min: number; max: number };
  logStart?: Time;
  getCurrentTimeSec: () => number | undefined;
  colors: PlotChartColors;
  /**
   * When provided and returning true, the Y scale is *extended* across data
   * updates rather than recomputed — this prevents the chart from visibly
   * jumping while a range read is still streaming in. When the predicate
   * returns false (i.e. the data is no longer growing), normal auto-fit
   * behaviour resumes on the next setData/redraw.
   */
  isLoading?: () => boolean;
  /** Current series labels/colors/units for the hover tooltip (read on every cursor move). */
  getTooltipSeries?: () => PlotTooltipSeries[];
  /** Full-resolution aligned data used for accurate hover readouts when canvas is decimated. */
  getFullData?: () => uPlot.AlignedData;
  /**
   * When true (progressive/passive remote streaming), break lines across unloaded
   * time gaps and render crisp point markers for isolated single-sample segments
   * (e.g. paused open or right after a paused seek).
   */
  breakTimeGaps?: boolean;
  /**
   * Optional per-series loaded time intervals (uPlot 1-based `seriesIdx`).
   * When present and non-empty, gap detection uses exact loaded segments instead
   * of cadence heuristics.
   */
  getLoadedRanges?: (seriesIdx: number) => ReadonlyArray<PlotTimeInterval> | undefined;
}

export type PlotUplotOptions = Omit<uPlot.Options, 'width' | 'height'>;

const MIN_TIME_GAP_SEC = 0.75;
const TIME_GAP_MULTIPLIER = 6;
/**
 * Maximum inter-sample delta (seconds) treated as part of a continuous cadence
 * when estimating the fallback gap threshold. Ignoring larger jumps prevents
 * sparse paused seeks (e.g. 3+ seeks 30 s apart) from inflating the median and
 * falsely bridging unloaded gaps.
 */
const MAX_CONTINUOUS_CADENCE_SEC = 2.0;
const GAP_ESTIMATE_SAMPLE_LIMIT = 64;
const LOADED_RANGE_EPSILON_SEC = 1e-3;

/**
 * True when `[xA, xB]` lies within a single interval of sorted disjoint `ranges`.
 */
export function isSpanCoveredByLoadedRanges(
  xA: number,
  xB: number,
  ranges: ReadonlyArray<PlotTimeInterval>,
): boolean {
  const n = ranges.length;
  if (n === 0) return false;
  let lo = 0;
  let hi = n - 1;
  let candidate = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (ranges[mid].start <= xA + LOADED_RANGE_EPSILON_SEC) {
      candidate = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (candidate < 0) return false;
  return xB <= ranges[candidate].end + LOADED_RANGE_EPSILON_SEC;
}

function estimateGapThresholdFromNonNullSeries(
  xs: ArrayLike<number>,
  ys?: ArrayLike<number | null | undefined>,
): number {
  const n = xs.length;
  if (n < 3) return MIN_TIME_GAP_SEC;
  const deltas: number[] = [];
  if (!ys) {
    const step = Math.max(1, Math.floor((n - 1) / GAP_ESTIMATE_SAMPLE_LIMIT));
    for (let i = 1; i < n && deltas.length < GAP_ESTIMATE_SAMPLE_LIMIT; i += step) {
      const dt = xs[i] - xs[i - 1];
      if (Number.isFinite(dt) && dt > 1e-6 && dt <= MAX_CONTINUOUS_CADENCE_SEC) {
        deltas.push(dt);
      }
    }
  } else {
    // Scan per-series non-null consecutive samples so a slow (e.g. 1 Hz) series
    // sharing the X axis with a fast (100 Hz) series estimates its own cadence.
    let prevX: number | undefined;
    for (let i = 0; i < n && deltas.length < GAP_ESTIMATE_SAMPLE_LIMIT; i++) {
      const y = ys[i];
      if (typeof y !== 'number' || !Number.isFinite(y)) continue;
      const x = xs[i];
      if (prevX != null) {
        const dt = x - prevX;
        if (Number.isFinite(dt) && dt > 1e-6 && dt <= MAX_CONTINUOUS_CADENCE_SEC) {
          deltas.push(dt);
        }
      }
      prevX = x;
    }
  }
  if (deltas.length === 0) return MIN_TIME_GAP_SEC;
  deltas.sort((a, b) => a - b);
  const median = deltas[Math.floor(deltas.length / 2)] ?? 0;
  return Math.max(median * TIME_GAP_MULTIPLIER, MIN_TIME_GAP_SEC);
}

/**
 * Estimate the time delta (seconds) above which consecutive samples belong to
 * separate loaded playback segments rather than a continuous stream.
 */
export function estimateTimeGapThresholdSec(
  xs: ArrayLike<number>,
  ys?: ArrayLike<number | null | undefined>,
): number {
  return estimateGapThresholdFromNonNullSeries(xs, ys);
}

/**
 * Compute uPlot pixel gap intervals between consecutive non-null samples whose
 * timestamp jump crosses an unloaded segment, while still bridging minor
 * multi-series alignment nulls inside continuous segments.
 */
export function computePlotTimeGaps(
  u: uPlot,
  seriesIdx: number,
  idx0: number,
  idx1: number,
  loadedRanges?: ReadonlyArray<PlotTimeInterval>,
): uPlot.Series.Gaps {
  const xs = u.data[0];
  const ys = u.data[seriesIdx];
  if (!xs || !ys || xs.length < 2) return [];
  const useExactRanges = loadedRanges != null && loadedRanges.length > 0;
  const threshold = useExactRanges ? 0 : estimateGapThresholdFromNonNullSeries(xs, ys);
  const gaps: uPlot.Series.Gaps = [];
  const start = Math.max(0, idx0);
  const end = Math.min(xs.length - 1, idx1);
  let prevIdx = -1;
  for (let i = start; i <= end; i++) {
    const y = ys[i];
    if (typeof y !== 'number' || !Number.isFinite(y)) continue;
    if (prevIdx >= 0) {
      const isGap = useExactRanges
        ? !isSpanCoveredByLoadedRanges(xs[prevIdx], xs[i], loadedRanges)
        : xs[i] - xs[prevIdx] > threshold;
      if (isGap) {
        const fromPx = Math.round(u.valToPos(xs[prevIdx], 'x', true));
        const toPx = Math.round(u.valToPos(xs[i], 'x', true));
        if (toPx > fromPx) {
          uPlot.addGap(gaps, fromPx, toPx);
        }
      }
    }
    prevIdx = i;
  }
  return gaps;
}

/**
 * Return indices of isolated points (no adjacent non-null neighbor within the
 * same loaded segment) so single-sample paused/seek states remain visible
 * without adding dots to continuous curves.
 */
export function findIsolatedPointIndices(
  xs: ArrayLike<number>,
  ys: ArrayLike<number | null | undefined>,
  loadedRanges?: ReadonlyArray<PlotTimeInterval>,
): number[] | null {
  const n = xs.length;
  if (n === 0) return null;
  const useExactRanges = loadedRanges != null && loadedRanges.length > 0;
  const threshold = useExactRanges ? 0 : estimateGapThresholdFromNonNullSeries(xs, ys);
  const isGapBetween = (xA: number, xB: number): boolean =>
    useExactRanges
      ? !isSpanCoveredByLoadedRanges(xA, xB, loadedRanges)
      : xB - xA > threshold;
  const isolated: number[] = [];
  let prevIdx = -1;
  let currIdx = -1;
  for (let i = 0; i < n; i++) {
    const y = ys[i];
    if (typeof y !== 'number' || !Number.isFinite(y)) continue;
    if (currIdx >= 0) {
      const leftGap = prevIdx < 0 || isGapBetween(xs[prevIdx], xs[currIdx]);
      const rightGap = isGapBetween(xs[currIdx], xs[i]);
      if (leftGap && rightGap) isolated.push(currIdx);
    }
    prevIdx = currIdx;
    currIdx = i;
  }
  if (currIdx >= 0) {
    const leftGap = prevIdx < 0 || isGapBetween(xs[prevIdx], xs[currIdx]);
    if (leftGap) isolated.push(currIdx);
  }
  return isolated.length > 0 ? isolated : null;
}

interface CachedIsolatedPointsEntry {
  ranges: ReadonlyArray<PlotTimeInterval> | undefined;
  indices: number[] | null;
}

const isolatedPointCacheByData = new WeakMap<
  uPlot.AlignedData,
  Map<number, CachedIsolatedPointsEntry>
>();

function getCachedIsolatedPointIndices(
  data: uPlot.AlignedData,
  seriesIdx: number,
  loadedRanges?: ReadonlyArray<PlotTimeInterval>,
): number[] | null {
  const xs = data[0];
  const ys = data[seriesIdx];
  if (!xs || !ys) return null;
  let bySeries = isolatedPointCacheByData.get(data);
  if (!bySeries) {
    bySeries = new Map();
    isolatedPointCacheByData.set(data, bySeries);
  }
  const cached = bySeries.get(seriesIdx);
  if (cached && cached.ranges === loadedRanges) {
    return cached.indices;
  }
  const indices = findIsolatedPointIndices(xs, ys, loadedRanges);
  bySeries.set(seriesIdx, { ranges: loadedRanges, indices });
  return indices;
}

export function buildPlotSeriesOption(
  series: PlotRuntimeSeries,
  show: boolean,
  breakTimeGaps = false,
  getLoadedRanges?: (seriesIdx: number) => ReadonlyArray<PlotTimeInterval> | undefined,
): uPlot.Series {
  if (breakTimeGaps) {
    return {
      label: series.label,
      stroke: series.color,
      width: series.lineSize,
      show,
      points: {
        show: false,
        size: 5,
        fill: series.color,
        stroke: series.color,
        filter: (u, seriesIdx) =>
          getCachedIsolatedPointIndices(u.data, seriesIdx, getLoadedRanges?.(seriesIdx)),
      },
      dash: series.lineStyle === 'dashed' ? [6, 4] : undefined,
      spanGaps: false,
      gaps: (u, seriesIdx, idx0, idx1) =>
        computePlotTimeGaps(u, seriesIdx, idx0, idx1, getLoadedRanges?.(seriesIdx)),
    };
  }
  return {
    label: series.label,
    stroke: series.color,
    width: series.lineSize,
    show,
    points: { show: false },
    dash: series.lineStyle === 'dashed' ? [6, 4] : undefined,
    spanGaps: true,
  };
}

/**
 * State held outside the chart so the Y scale can extend smoothly across
 * incremental setData() calls during a range read instead of jittering as
 * each batch arrives.
 */
interface YScaleLockState {
  min: number;
  max: number;
}

const yScaleLockByChart = new WeakMap<uPlot, YScaleLockState>();

export function resetPlotYScaleLock(chart: uPlot): void {
  yScaleLockByChart.delete(chart);
}

function buildYScaleRange(
  ctx: PlotChartBuildContext,
): (u: uPlot, dataMin: number, dataMax: number) => uPlot.Range.MinMax {
  const isLoading = ctx.isLoading;
  return (u, dataMin, dataMax) => {
    const finite = Number.isFinite(dataMin) && Number.isFinite(dataMax) && dataMax >= dataMin;
    const fallback: uPlot.Range.MinMax = finite
      ? uPlot.rangeNum(dataMin, dataMax, 0.1, true)
      : [0, 1];

    if (!isLoading || !isLoading()) {
      yScaleLockByChart.delete(u);
      return fallback;
    }

    const next = yScaleLockByChart.get(u);
    if (!finite) {
      return next ? [next.min, next.max] : fallback;
    }
    const autoMin = fallback[0];
    const autoMax = fallback[1];
    if (autoMin == null || autoMax == null) {
      return next ? [next.min, next.max] : fallback;
    }
    if (!next) {
      yScaleLockByChart.set(u, { min: autoMin, max: autoMax });
      return [autoMin, autoMax];
    }
    const merged = {
      min: Math.min(next.min, autoMin),
      max: Math.max(next.max, autoMax),
    };
    yScaleLockByChart.set(u, merged);
    return [merged.min, merged.max];
  };
}

export function createPlotUplotOptions(
  dataset: PlotDataset,
  hiddenSeries: Set<number>,
  ctx: PlotChartBuildContext,
): PlotUplotOptions {
  const {
    colors,
    xAxisMode,
    xRange,
    logStart,
    getCurrentTimeSec,
    panelId,
    getTooltipSeries,
    getFullData,
    breakTimeGaps = false,
    getLoadedRanges,
  } = ctx;

  const useRelativeTimeAxis = xAxisMode === 'timestamp' && logStart != null;
  const logStartSec = useRelativeTimeAxis ? timeToSec(logStart) : undefined;
  const shouldBreakTimeGaps = breakTimeGaps && xAxisMode === 'timestamp';

  const xAxisValues =
    useRelativeTimeAxis
      ? (_u: uPlot, splits: number[]) => formatPlotXAxisTicks(splits, xAxisMode, logStart)
      : undefined;

  const xAxisSplits =
    useRelativeTimeAxis && logStartSec != null
      ? (u: uPlot, _axisIdx: number, scaleMin: number, scaleMax: number, _foundIncr: number, foundSpace: number) =>
          computeRelativeTimeSplits(scaleMin, scaleMax, logStartSec, foundSpace, u.bbox.width)
      : undefined;

  return {
    id: panelId,
    padding: [8, 12, 2, 4],
    series: [
      { label: dataset.xLabel },
      ...dataset.series.map((series, index) =>
        buildPlotSeriesOption(series, !hiddenSeries.has(index), shouldBreakTimeGaps, getLoadedRanges),
      ),
    ],
    axes: [
      {
        grid: { show: true, stroke: colors.gridStroke, width: 1 },
        ticks: { show: true, stroke: colors.tickStroke, width: 1 },
        stroke: colors.axisStroke,
        size: 24,
        font: '10px ui-sans-serif, system-ui, sans-serif',
        ...(xAxisValues ? { values: xAxisValues } : {}),
        ...(xAxisSplits ? { splits: xAxisSplits } : {}),
      },
      {
        grid: { show: true, stroke: colors.gridStroke, width: 1 },
        ticks: { show: true, stroke: colors.tickStroke, width: 1 },
        stroke: colors.axisStroke,
        size: 48,
        font: '10px ui-sans-serif, system-ui, sans-serif',
      },
    ],
    cursor: {
      drag: { setScale: false },
      x: true,
      y: true,
      points: { show: false },
    },
    legend: { show: false },
    scales: {
      x: {
        // Relative-time ticks are generated in computeRelativeTimeSplits; epoch alignment breaks at log start.
        time: xAxisMode === 'timestamp' && !useRelativeTimeAxis,
        ...(xRange ?? {}),
      },
      y: {
        range: buildYScaleRange(ctx),
      },
    },
    hooks: {
      ready: [(u) => initCursorLabels(u, colors)],
      setCursor: [(u) => updateCursorLabels(u, xAxisMode, logStart, colors, getTooltipSeries, getFullData)],
      destroy: [(u) => destroyCursorLabels(u)],
      draw: [(u) => drawPlayhead(u, getCurrentTimeSec, colors.playheadStroke)],
    },
  };
}

export function mountPlotChart(
  container: HTMLElement,
  data: uPlot.AlignedData,
  options: PlotUplotOptions,
  xRange?: { min: number; max: number },
): uPlot {
  const height = Math.max(container.offsetHeight || 200, 100);
  const width = container.offsetWidth || 400;
  const chart = new uPlot({ ...options, width, height }, data, container);
  if (xRange) {
    chart.setScale('x', xRange);
  }
  return chart;
}
