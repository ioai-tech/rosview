import { describe, expect, it } from 'vitest';
import type uPlot from 'uplot';
import { downsampleMinMaxLast } from '@/core/analysis/timeSeries';
import { decimateAlignedData, nearestSampleIndex, visibleSampleRange } from './plotDecimate';

describe('plotDecimate', () => {
  it('slices visible range with one neighbor on each side', () => {
    const x = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
    expect(visibleSampleRange(x, 3, 6)).toEqual([2, 8]);
    expect(visibleSampleRange(x, 0, 2)).toEqual([0, 4]);
    expect(visibleSampleRange(x, 7, 9)).toEqual([6, 10]);
  });

  it('finds nearest sample index accurately', () => {
    const x = [0, 1, 2, 3, 4];
    expect(nearestSampleIndex(x, -5)).toBe(0);
    expect(nearestSampleIndex(x, 1.4)).toBe(1);
    expect(nearestSampleIndex(x, 1.6)).toBe(2);
    expect(nearestSampleIndex(x, 10)).toBe(4);
    expect(nearestSampleIndex([], 1)).toBe(-1);
  });

  it('decimates large full-range series while preserving spikes and boundaries', () => {
    const n = 20_000;
    const x = Array.from({ length: n }, (_, i) => i * 0.01);
    const y = Array.from({ length: n }, (_, i) => (i === 5_000 ? 100 : i === 15_000 ? -100 : Math.sin(i * 0.01)));
    const data: uPlot.AlignedData = [x, y];

    const out = decimateAlignedData(data, 200);
    const outX = out[0] as number[];
    const outY = out[1] as Array<number | null>;

    expect(outX.length).toBeLessThanOrEqual(200 * 4);
    expect(outX[0]).toBe(0);
    expect(outX[outX.length - 1]).toBe(x[n - 1]);
    expect(outY).toContain(100);
    expect(outY).toContain(-100);
  });

  it('reveals lossless full detail when zoomed into a narrow window', () => {
    const n = 5_000;
    const x = Array.from({ length: n }, (_, i) => i);
    const y = Array.from({ length: n }, (_, i) => i * 2);
    const data: uPlot.AlignedData = [x, y];

    const zoomed = decimateAlignedData(data, 400, 100, 150);
    const outX = zoomed[0] as number[];
    expect(outX[0]).toBe(99);
    expect(outX[outX.length - 1]).toBe(151);
    expect(outX.length).toBe(53);
  });

  it('keeps discontinuous loaded segments cleanly separated across unloaded gaps', () => {
    const x: number[] = [];
    const y: number[] = [];
    for (let i = 0; i <= 1000; i++) {
      x.push(i * 0.01); // 0..10s
      y.push(1);
    }
    for (let i = 0; i <= 1000; i++) {
      x.push(60 + i * 0.01); // 60..70s
      y.push(5);
    }
    const out = decimateAlignedData([x, y], 200, 0, 100);
    const outX = out[0] as number[];
    const outY = out[1] as Array<number | null>;
    // Every point in the first segment stays <= 10s with value 1, and every point in the second >= 60s with value 5.
    for (let i = 0; i < outX.length; i++) {
      if (outX[i] <= 10.001) expect(outY[i]).toBe(1);
      else {
        expect(outX[i]).toBeGreaterThanOrEqual(59.999);
        expect(outY[i]).toBe(5);
      }
    }
  });
});

describe('downsampleMinMaxLast full-range preservation', () => {
  it('never drops the start of a recording when downsampling to maxPoints', () => {
    const points = Array.from({ length: 1_000 }, (_, i) => ({ x: i, y: Math.sin(i / 10) }));
    const out = downsampleMinMaxLast(points, 120);
    expect(out.length).toBeLessThanOrEqual(120);
    expect(out[0].x).toBeLessThan(10);
    expect(out[out.length - 1].x).toBe(999);
  });
});
