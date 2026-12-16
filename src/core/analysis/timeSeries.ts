import type { MessageEvent, Time } from '@/core/types/ros';

export type TimestampMode = 'receiveTime' | 'headerStamp' | 'publishTime';
export type DownsampleMode = 'none' | 'minMaxLast';
export type TimestampFallbackReason =
  | 'missingHeaderStamp'
  | 'missingPublishTime'
  | 'missingCustomPath'
  | 'invalidCustomPath';

export interface NumericPoint {
  x: number;
  y: number | null;
}

export interface TimestampResolution {
  time: Time;
  source: TimestampMode | 'customField';
  fallbackReason?: TimestampFallbackReason;
}

/** Convert a ROS `Time` to fractional seconds. */
export function timeToSec(time: Time): number {
  return time.sec + time.nsec / 1e9;
}

/** Convert a ROS `Time` to nanoseconds as a bigint for lossless comparison. */
export function timeToNs(time: Time): bigint {
  return BigInt(time.sec) * 1_000_000_000n + BigInt(time.nsec);
}

/** Extract `header.stamp` from a message, returning undefined if absent. */
export function readHeaderStamp(message: unknown): Time | undefined {
  if (!message || typeof message !== 'object') return undefined;
  const header = (message as Record<string, unknown>).header;
  if (!header || typeof header !== 'object') return undefined;
  const stamp = (header as Record<string, unknown>).stamp;
  if (!stamp || typeof stamp !== 'object') return undefined;
  const sec = (stamp as Record<string, unknown>).sec;
  const nsec = (stamp as Record<string, unknown>).nsec ?? (stamp as Record<string, unknown>).nanosec;
  if (typeof sec === 'number' && typeof nsec === 'number') {
    return { sec, nsec };
  }
  return undefined;
}

/** True when a header stamp is present and plausibly within the log time window. */
export function isHeaderStampInLogRange(
  stamp: Time,
  logStart: Time,
  logEnd: Time,
): boolean {
  const stampSec = timeToSec(stamp);
  if (!Number.isFinite(stampSec)) return false;
  const startSec = timeToSec(logStart);
  const endSec = timeToSec(logEnd);
  const span = Math.max(endSec - startSec, 1);
  const margin = span * 0.05;
  return stampSec >= startSec - margin && stampSec <= endSec + margin;
}

/**
 * Maximum plausible difference between `header.stamp` and `receiveTime` before
 * treating `header.stamp` as belonging to an unsynchronized clock (e.g. a robot
 * controller clock skewed by several seconds from the recorder). Checking skew
 * per-message against `receiveTime` prevents mid-recording flips where early
 * messages fall back to `receiveTime` and later messages jump backward onto a
 * skewed `header.stamp`.
 */
const MAX_HEADER_STAMP_SKEW_SEC = 1.5;

/**
 * Resolve the timestamp used for plotting. When header stamps fall outside the
 * log window (common for unset `{sec:0,nsec:0}` stamps) or diverge sharply from
 * `receiveTime` due to an unsynchronized clock, fall back to `receiveTime`.
 */
export function resolvePlotEventTimestamp(
  event: MessageEvent,
  mode: TimestampMode,
  logStart?: Time,
  logEnd?: Time,
): TimestampResolution {
  const resolution = resolveEventTimestamp(event, mode);
  if (
    mode !== 'headerStamp' ||
    resolution.source !== 'headerStamp' ||
    logStart == null ||
    logEnd == null
  ) {
    return resolution;
  }
  const skewSec = Math.abs(timeToSec(resolution.time) - timeToSec(event.receiveTime));
  if (
    isHeaderStampInLogRange(resolution.time, logStart, logEnd) &&
    Number.isFinite(skewSec) &&
    skewSec <= MAX_HEADER_STAMP_SKEW_SEC
  ) {
    return resolution;
  }
  return {
    time: event.receiveTime,
    source: 'receiveTime',
    fallbackReason: 'missingHeaderStamp',
  };
}

export function getEventTimestamp(event: MessageEvent, mode: TimestampMode): Time {
  if (mode === 'publishTime') {
    return event.publishTime ?? event.receiveTime;
  }
  if (mode === 'headerStamp') {
    return readHeaderStamp(event.message) ?? event.receiveTime;
  }
  return event.receiveTime;
}

function readPathValue(input: unknown, path: string): unknown {
  if (!input || typeof input !== 'object' || !path) return undefined;
  let current: unknown = input;
  for (const segment of path.split('.')) {
    if (!segment) continue;
    if (current == null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

export function readCustomTimestamp(message: unknown, path: string): Time | undefined {
  if (!path) return undefined;
  const value = readPathValue(message, path);
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const sec = record.sec;
  const nsec = record.nsec ?? record.nanosec;
  return typeof sec === 'number' && typeof nsec === 'number' ? { sec, nsec } : undefined;
}

/**
 * Resolve the effective timestamp for a message event, following the priority:
 * custom field path → requested mode → receiveTime fallback.
 * Sets `fallbackReason` when the preferred source was unavailable.
 */
export function resolveEventTimestamp(
  event: MessageEvent,
  mode: TimestampMode,
  customFieldPath?: string,
): TimestampResolution {
  if (customFieldPath && customFieldPath.length > 0) {
    const custom = readCustomTimestamp(event.message, customFieldPath);
    if (custom) {
      return { time: custom, source: 'customField' };
    }
    return { time: event.receiveTime, source: 'receiveTime', fallbackReason: 'missingCustomPath' };
  }
  if (mode === 'headerStamp') {
    const headerStamp = readHeaderStamp(event.message);
    if (headerStamp) {
      return { time: headerStamp, source: 'headerStamp' };
    }
    return { time: event.receiveTime, source: 'receiveTime', fallbackReason: 'missingHeaderStamp' };
  }
  if (mode === 'publishTime') {
    if (event.publishTime) {
      return { time: event.publishTime, source: 'publishTime' };
    }
    return { time: event.receiveTime, source: 'receiveTime', fallbackReason: 'missingPublishTime' };
  }
  return { time: event.receiveTime, source: 'receiveTime' };
}

/**
 * Downsample `points` to at most `maxPoints` using a min/max/last strategy:
 * each bucket contributes up to three representative points (minimum, maximum,
 * and the last value) so the full-range envelope shape of the series is preserved
 * without truncating the start or end of the recording.
 */
export function downsampleMinMaxLast(points: NumericPoint[], maxPoints: number): NumericPoint[] {
  if (maxPoints <= 0 || points.length <= maxPoints) return points;
  const bucketCount = Math.max(1, Math.floor(maxPoints / 3));
  const out: NumericPoint[] = [];
  for (let b = 0; b < bucketCount; b++) {
    const start = Math.floor((b * points.length) / bucketCount);
    const end = Math.floor(((b + 1) * points.length) / bucketCount);
    if (end <= start) continue;
    let min: NumericPoint | undefined;
    let max: NumericPoint | undefined;
    let last: NumericPoint | undefined;
    for (let i = start; i < end; i++) {
      const point = points[i];
      if (point.y == null) continue;
      if (!min || point.y < (min.y as number)) min = point;
      if (!max || point.y > (max.y as number)) max = point;
      last = point;
    }
    if (!min || !max || !last) continue;
    for (const point of [min, max, last].sort((a, b) => a.x - b.x)) {
      const previous = out[out.length - 1];
      if (!previous || previous.x !== point.x || previous.y !== point.y) {
        out.push(point);
      }
    }
  }
  return out;
}
