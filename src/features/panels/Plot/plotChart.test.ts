import { describe, expect, it } from 'vitest';
import type uPlot from 'uplot';
import {
  clampScaleToRange,
  computePlotTimeGaps,
  computeRelativeTimeSplits,
  createPlotUplotOptions,
  estimateTimeGapThresholdSec,
  findIsolatedPointIndices,
  formatPlotXAxisTicks,
  formatPlotXValue,
  formatPlotYValue,
  isSpanCoveredByLoadedRanges,
  panScale,
  pickRelativeTimeIncrement,
  zoomScaleAroundCursor,
  type PlotChartColors,
} from './plotChart';

describe('plotChart formatting', () => {
  it('formats Y values with adaptive precision', () => {
    expect(formatPlotYValue(12345)).toBe('12345');
    expect(formatPlotYValue(1.23456)).toBe('1.235');
    expect(formatPlotYValue(0.00012)).toBe('1.20e-4');
  });

  it('formats timestamp X values as relative time when log start is known', () => {
    const logStart = { sec: 1_735_689_600, nsec: 0 };
    expect(formatPlotXValue(1_735_689_610.5, 'timestamp', logStart)).toBe('00:10.500');
  });

  it('formats X axis ticks with the same relative time as hover labels', () => {
    const logStart = { sec: 1_735_689_600, nsec: 0 };
    const splits = [1_735_689_600, 1_735_689_610, 1_735_689_620];
    expect(formatPlotXAxisTicks(splits, 'timestamp', logStart)).toEqual([
      '00:00.000',
      '00:10.000',
      '00:20.000',
    ]);
  });

  it('formats index X values', () => {
    expect(formatPlotXValue(3, 'index')).toBe('3');
    expect(formatPlotXValue(1.25, 'index')).toBe('1.250');
  });
});

describe('relative time axis splits', () => {
  it('picks increasing human-friendly increments', () => {
    expect(pickRelativeTimeIncrement(0.3)).toBe(0.5);
    expect(pickRelativeTimeIncrement(3)).toBe(5);
    expect(pickRelativeTimeIncrement(40)).toBe(60);
  });

  it('aligns the first grid line to relative 0 when the view starts at log start', () => {
    const origin = 1_735_689_600.529;
    const splits = computeRelativeTimeSplits(origin, origin + 10, origin, 40, 400);
    expect(splits[0]).toBeCloseTo(origin, 9);
    expect(splits[1]).toBeCloseTo(origin + 1, 9);
    expect(splits[2]).toBeCloseTo(origin + 2, 9);
  });

  it('labels splits from relative 0 even when log start has sub-second offset', () => {
    const logStart = { sec: 1_735_689_600, nsec: 529_000_000 };
    const origin = 1_735_689_600.529;
    const splits = computeRelativeTimeSplits(origin, origin + 10, origin, 40, 400);
    expect(formatPlotXAxisTicks(splits.slice(0, 3), 'timestamp', logStart)).toEqual([
      '00:00.000',
      '00:01.000',
      '00:02.000',
    ]);
  });
});

describe('plot chart viewport helpers', () => {
  it('zooms around the cursor value', () => {
    expect(zoomScaleAroundCursor({ min: 0, max: 10 }, 2.5, 0.5)).toEqual({
      min: 1.25,
      max: 6.25,
    });
  });

  it('zooms Y ranges around the cursor value without requiring a full range', () => {
    expect(zoomScaleAroundCursor({ min: -10, max: 10 }, 5, 0.5)).toEqual({
      min: -2.5,
      max: 7.5,
    });
  });

  it('pans with pixel deltas and clamps to the full range', () => {
    expect(panScale({ min: 20, max: 40 }, 50, 100, { min: 0, max: 100 })).toEqual({
      min: 10,
      max: 30,
    });
    expect(panScale({ min: 0, max: 20 }, 50, 100, { min: 0, max: 100 })).toEqual({
      min: 0,
      max: 20,
    });
  });

  it('pans Y ranges without full-range clamping', () => {
    expect(panScale({ min: -10, max: 10 }, -25, 100)).toEqual({
      min: -5,
      max: 15,
    });
  });

  it('clamps oversized views to the full range', () => {
    expect(clampScaleToRange({ min: -10, max: 120 }, { min: 0, max: 100 })).toEqual({
      min: 0,
      max: 100,
    });
  });
});

describe('plotChart axis and gap helpers', () => {
  const colors: PlotChartColors = {
    axisStroke: '#666',
    gridStroke: '#eee',
    tickStroke: '#ccc',
    playheadStroke: '#f00',
    cursorLabelText: '#000',
    cursorLabelMutedText: '#666',
    cursorLabelBg: '#fff',
    cursorLabelBorder: '#ddd',
    cursorLabelHighlightBg: '#f5f5f5',
  };

  it('omits rotated Y-axis unit label to avoid vertical text clutter and wasted horizontal width', () => {
    const opts = createPlotUplotOptions(
      {
        xLabel: 'time',
        yUnit: 'rad',
        series: [
          {
            key: 's1:pos[0]',
            label: 'joint_0',
            color: '#3b82f6',
            lineStyle: 'solid',
            lineSize: 1.5,
            enabled: true,
            unit: 'rad',
          },
        ],
        data: [[0, 1], [0.1, 0.2]],
        pointCount: 2,
        sampleRatio: 1,
        warnings: [],
      },
      new Set(),
      {
        panelId: 'plot-1',
        xAxisMode: 'timestamp',
        getCurrentTimeSec: () => 0,
        colors,
      },
    );

    const yAxis = opts.axes?.[1];
    expect(yAxis?.label).toBeUndefined();
    expect(yAxis?.size).toBe(48);
  });

  it('estimates gap threshold from sample cadence and flags only isolated single-point segments', () => {
    // 100 Hz continuous segment + isolated seek point at 60s
    const xs = [0, 0.01, 0.02, 0.03, 0.04, 60];
    const ys = [1, 1.1, 1.2, 1.3, 1.4, 2.0];
    expect(estimateTimeGapThresholdSec(xs)).toBeCloseTo(0.75, 5);
    expect(findIsolatedPointIndices(xs, ys)).toEqual([5]);

    // Single paused-open point is flagged so it renders visibly
    expect(findIsolatedPointIndices([0], [1.5])).toEqual([0]);

    // Pure continuous segment has no isolated points
    expect(findIsolatedPointIndices([0, 0.01, 0.02], [1, 1.1, 1.2])).toBeNull();
  });

  it('never bridges 3+ sparse paused seeks across unloaded time (heuristic & exact loadedRanges)', () => {
    const xs = [0, 36, 73, 109];
    const ys = [1.0, 1.2, 0.9, 1.4];
    const mockUplot = {
      data: [xs, ys],
      valToPos: (val: number) => val * 10,
    } as unknown as uPlot;

    // Fallback heuristic must ignore sparse seek jumps (>2s) so every seek stays separated.
    expect(estimateTimeGapThresholdSec(xs, ys)).toBeCloseTo(0.75, 5);
    expect(computePlotTimeGaps(mockUplot, 1, 0, xs.length - 1)).toHaveLength(3);
    expect(findIsolatedPointIndices(xs, ys)).toEqual([0, 1, 2, 3]);

    // Exact loadedRanges (4 isolated zero-width paused seeks) produces identical clean separation.
    const pointRanges = [
      { start: 0, end: 0 },
      { start: 36, end: 36 },
      { start: 73, end: 73 },
      { start: 109, end: 109 },
    ];
    expect(computePlotTimeGaps(mockUplot, 1, 0, xs.length - 1, pointRanges)).toHaveLength(3);
    expect(findIsolatedPointIndices(xs, ys, pointRanges)).toEqual([0, 1, 2, 3]);
  });

  it('keeps slower 1 Hz series continuous when combined with a 100 Hz series in the same plot', () => {
    // 100 Hz fast series + 1 Hz slow series continuously played across [0, 5s]
    const xs: number[] = [];
    const fastYs: number[] = [];
    const slowYs: Array<number | null> = [];
    for (let i = 0; i <= 500; i++) {
      const t = i / 100;
      xs.push(t);
      fastYs.push(Math.sin(t));
      slowYs.push(i % 100 === 0 ? i / 100 : null);
    }
    const mockUplot = {
      data: [xs, fastYs, slowYs],
      valToPos: (val: number) => val * 100,
    } as unknown as uPlot;

    // Per-series fallback heuristic estimates the 1 Hz series's own cadence (~1s -> 6s threshold).
    expect(computePlotTimeGaps(mockUplot, 2, 0, xs.length - 1)).toEqual([]);
    expect(findIsolatedPointIndices(xs, slowYs)).toBeNull();

    // Exact loadedRanges covers [0, 5] for both series, and breaks across an unloaded gap to t=30.
    const loadedRanges = [{ start: 0, end: 5 }, { start: 30, end: 30 }];
    expect(isSpanCoveredByLoadedRanges(0, 1, loadedRanges)).toBe(true);
    expect(isSpanCoveredByLoadedRanges(5, 30, loadedRanges)).toBe(false);
    xs.push(30);
    fastYs.push(0);
    slowYs.push(9.9);
    expect(computePlotTimeGaps(mockUplot, 2, 0, xs.length - 1, loadedRanges)).toHaveLength(1);
    expect(findIsolatedPointIndices(xs, slowYs, loadedRanges)).toEqual([xs.length - 1]);
  });
});
