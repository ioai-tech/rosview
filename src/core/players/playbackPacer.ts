import type { CursorBatchStatus } from '@/infra/workers/types';
import type { MessageEvent } from '@/core/types/ros';
import { toNano } from '@/shared/utils/time';

/** Wall-clock stall duration before playback enters the visible buffering state. */
export const PLAYBACK_BUFFERING_DELAY_MS = 500;

/**
 * Maximum lead the playhead is allowed to open ahead of the cursor's read
 * frontier when data is actively streaming slower than target speed. Absorbs
 * normal chunk-arrival jitter without engaging pacing, while keeping timeline
 * and rendered frames tightly synchronized during sustained sub-1x reads.
 */
export const PLAYBACK_SOFT_LEAD_TOLERANCE_MS = 250;

/**
 * Sustained lag threshold for strictly-forward cursor catch-up during
 * fast-forward (`speed > 1`) on keyframe-independent (non-ordered) streams.
 */
export const PLAYBACK_FAST_FORWARD_CATCHUP_LAG_MS = 1_500;

/** Minimum wall time between consecutive fast-forward catch-up cursor rebuilds. */
export const PLAYBACK_FAST_FORWARD_CATCHUP_COOLDOWN_MS = 750;

const NS_PER_MS = 1_000_000n;
const SOFT_LEAD_TOLERANCE_NS = BigInt(PLAYBACK_SOFT_LEAD_TOLERANCE_MS) * NS_PER_MS;
const FAST_FORWARD_CATCHUP_LAG_NS = BigInt(PLAYBACK_FAST_FORWARD_CATCHUP_LAG_MS) * NS_PER_MS;

export type PlaybackCursorFeedbackStatus = CursorBatchStatus | 'unknown_empty';

export interface PlaybackCursorFeedback {
  status: PlaybackCursorFeedbackStatus;
  nowMs: number;
  maxMessageNs?: bigint;
  readThroughNs?: bigint;
  recordingEndNs?: bigint;
  /** True for multi-file combined cursors when at least one sibling is starved. */
  hasStarvedChild?: boolean;
}

export interface PlaybackBufferingCheckInput {
  nowMs: number;
  currentTimeNs: bigint;
  prefetchedCount: number;
  prefetchStartedAtMs?: number;
}

export interface PlaybackTickInput {
  nowMs: number;
  currentTimeNs: bigint;
  proposedNextTimeNs: bigint;
  speed: number;
  hasOrderedConsumers: boolean;
  prefetchedCount: number;
  prefetchStartedAtMs?: number;
  recordingEndNs?: bigint;
}

export type PlaybackTickAction = 'buffer' | 'advance' | 'pace' | 'catchup';

export interface PlaybackTickDecision {
  action: PlaybackTickAction;
  nextTimeNs: bigint;
  buffering: boolean;
  pacing: boolean;
}

/**
 * Pure playback pacing, buffering, catch-up, and monotonicity state machine.
 *
 * Unifies low-FPS / sparse recordings, high-FPS / high-bitrate streams, and
 * variable-speed network links under a single set of invariants:
 * - Low-FPS gaps (`ahead`) and empty tails (`exhausted`) advance smoothly at
 *   exact playback speed with zero false buffering.
 * - Genuine I/O stalls (`starved` or long-running RPCs) enter buffering after
 *   `PLAYBACK_BUFFERING_DELAY_MS` and hold the clock cleanly until real
 *   progress arrives.
 * - Sustained sub-1x throughput (or ordered video streams like H.264/H.265)
 *   smoothly paces the playhead to the cursor frontier instead of running
 *   seconds ahead or triggering competing backfills.
 * - Fast-forward (`speed > 1`) on non-ordered streams performs strictly-forward
 *   cursor catch-up leaps when sustained lag exceeds the catch-up threshold
 *   (yielding cleanly to end-of-recording loop/pause).
 * - Within a playback epoch, delivered timestamps per topic are strictly
 *   non-decreasing (except ordered GOP streams which are never dropped mid-GOP).
 */
export class PlaybackPacer {
  private _cursorFrontierNs = 0n;
  private _cursorExhausted = false;
  private _hasCursorFeedback = false;
  private _starvedSinceMs: number | undefined;
  private _buffering = false;
  private _pacing = false;
  private _lastCatchUpWallMs = -Infinity;
  private _lastDeliveredNs = new Map<string, bigint>();
  private _initialBackfillAttempted = new Set<string>();

  get buffering(): boolean {
    return this._buffering;
  }

  get pacing(): boolean {
    return this._pacing;
  }

  get cursorFrontierNs(): bigint {
    return this._cursorFrontierNs;
  }

  get cursorExhausted(): boolean {
    return this._cursorExhausted;
  }

  /** Resets pacing and buffering state for a new epoch (play, seek, loop, cursor reset). */
  resetEpoch(anchorNs: bigint, options: { clearDeliveredHistory?: boolean } = {}): void {
    this._cursorFrontierNs = anchorNs;
    this._cursorExhausted = false;
    this._hasCursorFeedback = false;
    this._starvedSinceMs = undefined;
    this._buffering = false;
    this._pacing = false;
    // Always allow unseen topics whose previous epoch's fill was cancelled to be retried;
    // topics that already delivered remain excluded via `_lastDeliveredNs`.
    this._initialBackfillAttempted.clear();
    if (options.clearDeliveredHistory) {
      this._lastDeliveredNs.clear();
      this._lastCatchUpWallMs = -Infinity;
    }
  }

  /** Clears delivered history explicitly (e.g. initialize, seek, step, close). */
  clearDeliveredHistory(): void {
    this._lastDeliveredNs.clear();
    this._initialBackfillAttempted.clear();
    this._lastCatchUpWallMs = -Infinity;
  }

  /** Records cursor batch outcome from the worker. */
  onCursorFeedback(feedback: PlaybackCursorFeedback): void {
    const { status, nowMs, maxMessageNs, readThroughNs, recordingEndNs, hasStarvedChild } = feedback;
    switch (status) {
      case 'data': {
        this._hasCursorFeedback = true;
        if (hasStarvedChild) {
          // A sibling source in a combined session is still starved: preserve starvation
          // tracking and do not advance frontier beyond an explicit combined readThroughNs.
          this._starvedSinceMs ??= nowMs;
          if (readThroughNs != undefined && readThroughNs > this._cursorFrontierNs) {
            this._cursorFrontierNs = readThroughNs;
          }
          break;
        }
        this._starvedSinceMs = undefined;
        this._buffering = false;
        // Authoritative readThroughNs (e.g. min across combined files) takes precedence over
        // maxMessageNs so a fast sibling cannot pull the frontier past a slow sibling.
        const frontierNs = readThroughNs ?? maxMessageNs;
        if (frontierNs != undefined && frontierNs > this._cursorFrontierNs) {
          this._cursorFrontierNs = frontierNs;
        }
        break;
      }
      case 'ahead': {
        this._hasCursorFeedback = true;
        this._starvedSinceMs = undefined;
        this._pacing = false;
        this._buffering = false;
        if (readThroughNs != undefined && readThroughNs > this._cursorFrontierNs) {
          this._cursorFrontierNs = readThroughNs;
        }
        break;
      }
      case 'exhausted': {
        this._hasCursorFeedback = true;
        this._cursorExhausted = true;
        this._starvedSinceMs = undefined;
        this._pacing = false;
        this._buffering = false;
        if (recordingEndNs != undefined && recordingEndNs > this._cursorFrontierNs) {
          this._cursorFrontierNs = recordingEndNs;
        }
        break;
      }
      case 'starved': {
        this._hasCursorFeedback = true;
        this._starvedSinceMs ??= nowMs;
        break;
      }
      case 'unknown_empty': {
        // Legacy mock cursor without status reporting: do not fabricate a stall
        // so sparse-gap and empty-tail mocks advance normally, while slow RPCs
        // are still detected via prefetchStartedAtMs.
        break;
      }
    }
  }

  /**
   * Checks whether playback must hold at the playhead and buffer right now.
   * Safe to invoke before the sampling-FPS RAF gate: it never mutates pacing or
   * fast-forward catch-up state.
   */
  shouldBufferNow(input: PlaybackBufferingCheckInput): boolean {
    const { nowMs, currentTimeNs, prefetchedCount, prefetchStartedAtMs } = input;
    const hasPlayablePrefetch =
      prefetchedCount > 0 && (!this._hasCursorFeedback || currentTimeNs < this._cursorFrontierNs);
    if (this._cursorExhausted || hasPlayablePrefetch) {
      this._buffering = false;
      return false;
    }
    const pendingSlow =
      prefetchStartedAtMs != undefined && nowMs - prefetchStartedAtMs >= PLAYBACK_BUFFERING_DELAY_MS;
    const starvedSlow =
      this._starvedSinceMs != undefined && nowMs - this._starvedSinceMs >= PLAYBACK_BUFFERING_DELAY_MS;
    if (pendingSlow || starvedSlow) {
      this._buffering = true;
      this._pacing = false;
      return true;
    }
    // Once buffering has engaged, stay buffering until real progress arrives
    // (`data`, `ahead`, `exhausted`, playable prefetch headroom, or epoch reset) so
    // transient retries / empty legacy batches do not flicker the spinner.
    return this._buffering;
  }

  /**
   * Evaluates how the playhead should move on an active playback tick.
   * Must be called ONLY when the tick will actually be executed (i.e. after
   * the sampling-FPS RAF throttle gate).
   */
  evaluateTick(input: PlaybackTickInput): PlaybackTickDecision {
    const {
      nowMs,
      currentTimeNs,
      proposedNextTimeNs,
      speed,
      hasOrderedConsumers,
      prefetchedCount,
      prefetchStartedAtMs,
      recordingEndNs,
    } = input;

    if (this.shouldBufferNow({ nowMs, currentTimeNs, prefetchedCount, prefetchStartedAtMs })) {
      return {
        action: 'buffer',
        nextTimeNs: currentTimeNs,
        buffering: true,
        pacing: false,
      };
    }

    if (this._hasCursorFeedback && !this._cursorExhausted) {
      const leadNs = proposedNextTimeNs - this._cursorFrontierNs;
      if (leadNs > SOFT_LEAD_TOLERANCE_NS) {
        if (speed > 1 && !hasOrderedConsumers) {
          // If the proposed time already reached recording end, let the caller's
          // normal loop/pause path handle it instead of rebuilding a cursor at end.
          const atRecordingEnd = recordingEndNs != undefined && proposedNextTimeNs >= recordingEndNs;
          if (
            !atRecordingEnd &&
            leadNs >= FAST_FORWARD_CATCHUP_LAG_NS &&
            nowMs - this._lastCatchUpWallMs >= PLAYBACK_FAST_FORWARD_CATCHUP_COOLDOWN_MS
          ) {
            this._lastCatchUpWallMs = nowMs;
            this._cursorFrontierNs = proposedNextTimeNs;
            this._starvedSinceMs = undefined;
            this._pacing = false;
            return {
              action: 'catchup',
              nextTimeNs: proposedNextTimeNs,
              buffering: false,
              pacing: false,
            };
          }
          this._pacing = false;
          return {
            action: 'advance',
            nextTimeNs: proposedNextTimeNs,
            buffering: false,
            pacing: false,
          };
        }

        let pacedNs = this._cursorFrontierNs + SOFT_LEAD_TOLERANCE_NS;
        if (pacedNs < currentTimeNs) {
          pacedNs = currentTimeNs;
        }
        if (recordingEndNs != undefined && pacedNs > recordingEndNs) {
          pacedNs = recordingEndNs;
        }
        this._pacing = true;
        return {
          action: 'pace',
          nextTimeNs: pacedNs,
          buffering: false,
          pacing: true,
        };
      }
    }

    this._pacing = false;
    return {
      action: 'advance',
      nextTimeNs: proposedNextTimeNs,
      buffering: false,
      pacing: false,
    };
  }

  /**
   * Filters messages during continuous forward playback so no topic ever
   * delivers a timestamp earlier than its last delivered message in this epoch.
   *
   * Equal timestamps (`===`) are preserved for live cursor batches (e.g.
   * multi-transform `/tf` bursts); `dropEqual: true` is used for async
   * backfills so latched messages are never re-delivered. Ordered GOP video
   * topics (`exemptTopic`) are never dropped from live cursor batches so
   * minor chunk-boundary rollbacks cannot break H.264/H.265 reference chains.
   */
  filterMonotonic(
    messages: MessageEvent[],
    options: { dropEqual?: boolean; exemptTopic?: (topic: string) => boolean } = {},
  ): MessageEvent[] {
    if (messages.length === 0) return messages;
    const dropEqual = options.dropEqual === true;
    const exemptTopic = options.exemptTopic;
    const highestInBatch = new Map<string, bigint>();
    const out: MessageEvent[] = [];
    for (const msg of messages) {
      if (exemptTopic?.(msg.topic)) {
        out.push(msg);
        continue;
      }
      const msgNs = toNano(msg.receiveTime);
      const priorNs = this._lastDeliveredNs.get(msg.topic);
      if (priorNs != undefined && (dropEqual ? msgNs <= priorNs : msgNs < priorNs)) {
        continue;
      }
      const batchNs = highestInBatch.get(msg.topic);
      if (batchNs != undefined && msgNs < batchNs) {
        continue;
      }
      out.push(msg);
      if (batchNs == undefined || msgNs > batchNs) {
        highestInBatch.set(msg.topic, msgNs);
      }
    }
    return out;
  }

  /**
   * Records delivered timestamps monotonically within the current epoch.
   * Never moves a topic's watermark backward.
   */
  recordDelivered(messages: readonly MessageEvent[]): void {
    for (const msg of messages) {
      const msgNs = toNano(msg.receiveTime);
      const prevNs = this._lastDeliveredNs.get(msg.topic);
      if (prevNs == undefined || msgNs > prevNs) {
        this._lastDeliveredNs.set(msg.topic, msgNs);
      }
    }
  }

  /**
   * Returns topics that have never received a message and have not yet had a
   * one-shot initial backfill attempted in the current epoch, marking them
   * attempted so they are never queried repeatedly during playback.
   */
  claimUnseenTopicsForInitialBackfill(
    topics: readonly string[],
    isExcluded: (topic: string) => boolean,
  ): string[] {
    const unseen: string[] = [];
    for (const topic of topics) {
      if (isExcluded(topic)) continue;
      if (this._lastDeliveredNs.has(topic)) continue;
      if (this._initialBackfillAttempted.has(topic)) continue;
      this._initialBackfillAttempted.add(topic);
      unseen.push(topic);
    }
    return unseen;
  }

  /** Releases a prior initial-backfill claim after a transient error or cancelled epoch. */
  releaseInitialBackfillClaim(topics: readonly string[]): void {
    for (const topic of topics) {
      this._initialBackfillAttempted.delete(topic);
    }
  }

  lastDeliveredNs(topic: string): bigint | undefined {
    return this._lastDeliveredNs.get(topic);
  }
}
