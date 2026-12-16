import type uPlot from 'uplot';

/**
 * Index range `[from, to)` of samples covering `[min, max]` in an ascending `x`
 * array, plus one neighbor on each side so lines entering/leaving the viewport
 * remain continuous without clipped edges.
 */
export function visibleSampleRange(
  x: ArrayLike<number>,
  min: number,
  max: number,
): [number, number] {
  const n = x.length;
  if (n === 0) return [0, 0];

  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (x[mid] < min) lo = mid + 1;
    else hi = mid;
  }
  const from = Math.max(0, lo - 1);

  lo = 0;
  hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (x[mid] <= max) lo = mid + 1;
    else hi = mid;
  }
  const to = Math.min(n, lo + 1);

  return from < to ? [from, to] : [0, 0];
}

/**
 * Index of the sample nearest to `target` in an ascending numeric array.
 * Returns `-1` for empty input.
 */
export function nearestSampleIndex(xs: ArrayLike<number>, target: number): number {
  const n = xs.length;
  if (n === 0) return -1;
  if (target <= xs[0]) return 0;
  if (target >= xs[n - 1]) return n - 1;
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] <= target) lo = mid;
    else hi = mid;
  }
  return target - xs[lo] <= xs[hi] - target ? lo : hi;
}

/**
 * Viewport-aware min/max bucket decimation for aligned uPlot data.
 *
 * Slices the visible `[xMin, xMax]` window (or the full series when omitted) and
 * emits at most 4 points per pixel column (first, min, max, last in time order)
 * per series, so the rendered envelope matches drawing every point while keeping
 * large full-range recordings fast and revealing full detail when zoomed in.
 */
export function decimateAlignedData(
  data: uPlot.AlignedData,
  pixelWidth: number,
  xMin?: number,
  xMax?: number,
): uPlot.AlignedData {
  const x = data[0] as ArrayLike<number> | undefined;
  if (!x || x.length === 0) return data;

  const seriesCount = data.length - 1;
  const [from, to] =
    xMin != null && xMax != null && Number.isFinite(xMin) && Number.isFinite(xMax) && xMax >= xMin
      ? visibleSampleRange(x, xMin, xMax)
      : [0, x.length];

  const sliceLen = to - from;
  if (sliceLen <= 0) {
    return [[], ...Array.from({ length: seriesCount }, () => [])] as uPlot.AlignedData;
  }

  const safeWidth = Number.isFinite(pixelWidth) ? pixelWidth : 1;
  const buckets = Math.max(1, Math.floor(safeWidth));
  if (sliceLen <= buckets * 4) {
    if (from === 0 && to === x.length) return data;
    const slicedX = new Array<number>(sliceLen);
    for (let i = 0; i < sliceLen; i++) slicedX[i] = x[from + i];
    const slicedYs = new Array<Array<number | null>>(seriesCount);
    for (let s = 0; s < seriesCount; s++) {
      const src = data[s + 1] as ArrayLike<number | null | undefined>;
      const dst = new Array<number | null>(sliceLen);
      for (let i = 0; i < sliceLen; i++) {
        const v = src[from + i];
        dst[i] = typeof v === 'number' && Number.isFinite(v) ? v : null;
      }
      slicedYs[s] = dst;
    }
    return [slicedX, ...slicedYs] as uPlot.AlignedData;
  }

  const outX: number[] = [];
  const outYs: Array<Array<number | null>> = Array.from({ length: seriesCount }, () => []);

  const dataStart = x[from];
  const dataEnd = x[to - 1];
  const xStart = xMin != null && Number.isFinite(xMin) ? xMin : dataStart;
  const xEnd = xMax != null && Number.isFinite(xMax) ? xMax : dataEnd;
  const xSpan = xEnd > xStart ? xEnd - xStart : dataEnd - dataStart;
  const originX = xEnd > xStart ? xStart : dataStart;

  const emitBucket = (bFrom: number, bTo: number): void => {
    const count = bTo - bFrom;
    if (count <= 0) return;
    if (count <= 4) {
      for (let i = bFrom; i < bTo; i++) {
        outX.push(x[i]);
        for (let s = 0; s < seriesCount; s++) {
          const v = (data[s + 1] as ArrayLike<number | null | undefined>)[i];
          outYs[s].push(typeof v === 'number' && Number.isFinite(v) ? v : null);
        }
      }
      return;
    }

    const bLast = bTo - 1;
    const x0 = x[bFrom];
    const x1 = x[bFrom + Math.floor((bLast - bFrom) / 3)];
    const x2 = x[bFrom + Math.floor((2 * (bLast - bFrom)) / 3)];
    const x3 = x[bLast];
    outX.push(x0, x1, x2, x3);

    for (let s = 0; s < seriesCount; s++) {
      const src = data[s + 1] as ArrayLike<number | null | undefined>;
      let min = Infinity;
      let max = -Infinity;
      let minAt = -1;
      let maxAt = -1;
      for (let i = bFrom; i < bTo; i++) {
        const v = src[i];
        if (typeof v !== 'number' || !Number.isFinite(v)) continue;
        if (v < min) {
          min = v;
          minAt = i;
        }
        if (v > max) {
          max = v;
          maxAt = i;
        }
      }
      if (minAt < 0) {
        outYs[s].push(null, null, null, null);
        continue;
      }
      const firstRaw = src[bFrom];
      const lastRaw = src[bLast];
      const firstVal = typeof firstRaw === 'number' && Number.isFinite(firstRaw) ? firstRaw : null;
      const lastVal = typeof lastRaw === 'number' && Number.isFinite(lastRaw) ? lastRaw : null;
      const [loVal, hiVal] = minAt <= maxAt ? [min, max] : [max, min];
      outYs[s].push(firstVal, loVal, hiVal, lastVal);
    }
  };

  if (xSpan > 0 && Number.isFinite(xSpan)) {
    // Group samples by viewport pixel column so discontinuous loaded segments separated
    // by an unloaded gap never share a bucket or smear values across the gap.
    let i = from;
    while (i < to) {
      const bucketIdx = Math.min(
        buckets - 1,
        Math.max(0, Math.floor(((x[i] - originX) / xSpan) * buckets)),
      );
      let j = i + 1;
      while (j < to) {
        const nextIdx = Math.min(
          buckets - 1,
          Math.max(0, Math.floor(((x[j] - originX) / xSpan) * buckets)),
        );
        if (nextIdx !== bucketIdx) break;
        j++;
      }
      emitBucket(i, j);
      i = j;
    }
  } else {
    for (let b = 0; b < buckets; b++) {
      const bFrom = from + Math.floor((b * sliceLen) / buckets);
      const bTo = from + Math.floor(((b + 1) * sliceLen) / buckets);
      emitBucket(bFrom, bTo);
    }
  }

  return [outX, ...outYs] as uPlot.AlignedData;
}
