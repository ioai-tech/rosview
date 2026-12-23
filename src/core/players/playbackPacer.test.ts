import { describe, expect, it } from 'vitest';
import type { MessageEvent } from '@/core/types/ros';
import {
  PLAYBACK_BUFFERING_DELAY_MS,
  PLAYBACK_FAST_FORWARD_CATCHUP_COOLDOWN_MS,
  PLAYBACK_FAST_FORWARD_CATCHUP_LAG_MS,
  PLAYBACK_SOFT_LEAD_TOLERANCE_MS,
  PlaybackPacer,
} from './playbackPacer';

const MS = 1_000_000n;
const S = 1_000_000_000n;

function msg(topic: string, ms: number): MessageEvent {
  const sec = Math.floor(ms / 1000);
  const nsec = (ms % 1000) * 1_000_000;
  return {
    topic,
    schemaName: 'test/Msg',
    receiveTime: { sec, nsec },
    publishTime: { sec, nsec },
    message: { ms },
  };
}

describe('PlaybackPacer', () => {
  it('advances smoothly at 1.0x across low-FPS sparse gaps (ahead) and empty tails (exhausted) with zero buffering', () => {
    const pacer = new PlaybackPacer();
    pacer.resetEpoch(0n);

    // Cursor reports no messages between 0 and 2.5s (sparse 0.4 Hz topic).
    pacer.onCursorFeedback({ status: 'ahead', nowMs: 100, readThroughNs: 2500n * MS });
    const midGap = pacer.evaluateTick({
      nowMs: 1000,
      currentTimeNs: 0n,
      proposedNextTimeNs: 1000n * MS,
      speed: 1,
      hasOrderedConsumers: false,
      prefetchedCount: 0,
      recordingEndNs: 10n * S,
    });
    expect(midGap).toEqual({
      action: 'advance',
      nextTimeNs: 1000n * MS,
      buffering: false,
      pacing: false,
    });

    // Cursor reaches end of recording before recordingEndNs (empty tail).
    pacer.onCursorFeedback({ status: 'exhausted', nowMs: 3000, recordingEndNs: 10n * S });
    const tail = pacer.evaluateTick({
      nowMs: 9000,
      currentTimeNs: 3000n * MS,
      proposedNextTimeNs: 9000n * MS,
      speed: 1,
      hasOrderedConsumers: false,
      prefetchedCount: 0,
      prefetchStartedAtMs: 0, // even if an old prefetch timestamp existed, exhausted never buffers
      recordingEndNs: 10n * S,
    });
    expect(tail).toEqual({
      action: 'advance',
      nextTimeNs: 9000n * MS,
      buffering: false,
      pacing: false,
    });
  });

  it('detects sustained 50 ms starved empty batches and enters buffering at PLAYBACK_BUFFERING_DELAY_MS', () => {
    const pacer = new PlaybackPacer();
    pacer.resetEpoch(0n);

    // Simulate repeated 50 ms MessageCursor.EMPTY_QUEUE_WAIT_MS timeouts returning `starved`.
    for (let wallMs = 50; wallMs < PLAYBACK_BUFFERING_DELAY_MS + 50; wallMs += 50) {
      pacer.onCursorFeedback({ status: 'starved', nowMs: wallMs });
      const decision = pacer.evaluateTick({
        nowMs: wallMs,
        currentTimeNs: 100n * MS,
        proposedNextTimeNs: BigInt(wallMs) * MS,
        speed: 1,
        hasOrderedConsumers: false,
        prefetchedCount: 0,
        // Each 50 ms batch finished and cleared prefetchStartedAtMs; starvation must still be tracked!
        prefetchStartedAtMs: undefined,
        recordingEndNs: 10n * S,
      });
      expect(decision.buffering).toBe(false);
    }

    // At 550 ms (500 ms since first starved at 50 ms), buffering MUST engage.
    const stalled = pacer.evaluateTick({
      nowMs: 550,
      currentTimeNs: 250n * MS,
      proposedNextTimeNs: 550n * MS,
      speed: 1,
      hasOrderedConsumers: false,
      prefetchedCount: 0,
      prefetchStartedAtMs: undefined,
      recordingEndNs: 10n * S,
    });
    expect(stalled).toEqual({
      action: 'buffer',
      nextTimeNs: 250n * MS,
      buffering: true,
      pacing: false,
    });

    // Real data arrives -> exits buffering cleanly.
    pacer.onCursorFeedback({ status: 'data', nowMs: 700, maxMessageNs: 300n * MS });
    const recovered = pacer.evaluateTick({
      nowMs: 720,
      currentTimeNs: 250n * MS,
      proposedNextTimeNs: 300n * MS,
      speed: 1,
      hasOrderedConsumers: false,
      prefetchedCount: 1,
      recordingEndNs: 10n * S,
    });
    expect(recovered.buffering).toBe(false);
    expect(recovered.action).toBe('advance');
  });

  it('smoothly paces playhead to cursor frontier on sub-1x streaming throughput without buffering flicker', () => {
    const pacer = new PlaybackPacer();
    pacer.resetEpoch(0n);

    // Cursor delivers data up to 200 ms while wall clock tries to jump to 1000 ms.
    pacer.onCursorFeedback({ status: 'data', nowMs: 950, maxMessageNs: 200n * MS });
    const paced = pacer.evaluateTick({
      nowMs: 1000,
      currentTimeNs: 200n * MS,
      proposedNextTimeNs: 1000n * MS,
      speed: 1,
      hasOrderedConsumers: false,
      prefetchedCount: 0,
      recordingEndNs: 60n * S,
    });
    expect(paced).toEqual({
      action: 'pace',
      nextTimeNs: (200n + BigInt(PLAYBACK_SOFT_LEAD_TOLERANCE_MS)) * MS,
      buffering: false,
      pacing: true,
    });

    // Next chunk advances frontier to 230 ms -> playhead advances smoothly by +30 ms.
    pacer.onCursorFeedback({ status: 'data', nowMs: 1040, maxMessageNs: 230n * MS });
    const pacedNext = pacer.evaluateTick({
      nowMs: 1050,
      currentTimeNs: paced.nextTimeNs,
      proposedNextTimeNs: paced.nextTimeNs + 50n * MS,
      speed: 1,
      hasOrderedConsumers: false,
      prefetchedCount: 0,
      recordingEndNs: 60n * S,
    });
    expect(pacedNext.action).toBe('pace');
    expect(pacedNext.nextTimeNs).toBe((230n + BigInt(PLAYBACK_SOFT_LEAD_TOLERANCE_MS)) * MS);
    expect(pacedNext.buffering).toBe(false);
  });

  it('uses monotonic forward catch-up on speed > 1 for non-ordered streams, but always paces ordered H.264 streams', () => {
    const pacer = new PlaybackPacer();
    pacer.resetEpoch(0n);
    pacer.onCursorFeedback({ status: 'data', nowMs: 100, maxMessageNs: 500n * MS });

    // Ordered H.264 at 4x must pace instead of breaking GOP continuity.
    const orderedDecision = pacer.evaluateTick({
      nowMs: 1000,
      currentTimeNs: 500n * MS,
      proposedNextTimeNs: 500n * MS + BigInt(PLAYBACK_FAST_FORWARD_CATCHUP_LAG_MS + 500) * MS,
      speed: 4,
      hasOrderedConsumers: true,
      prefetchedCount: 0,
      recordingEndNs: 60n * S,
    });
    expect(orderedDecision.action).toBe('pace');

    // Non-ordered JPEG/raw at 4x triggers forward catch-up leap when lag >= threshold.
    const targetNs = 500n * MS + BigInt(PLAYBACK_FAST_FORWARD_CATCHUP_LAG_MS + 500) * MS;
    const catchup = pacer.evaluateTick({
      nowMs: 1000,
      currentTimeNs: 500n * MS,
      proposedNextTimeNs: targetNs,
      speed: 4,
      hasOrderedConsumers: false,
      prefetchedCount: 0,
      recordingEndNs: 60n * S,
    });
    expect(catchup).toEqual({
      action: 'catchup',
      nextTimeNs: targetNs,
      buffering: false,
      pacing: false,
    });
    expect(pacer.cursorFrontierNs).toBe(targetNs);

    // Cooldown prevents thrashing on immediate subsequent lag.
    const duringCooldown = pacer.evaluateTick({
      nowMs: 1000 + PLAYBACK_FAST_FORWARD_CATCHUP_COOLDOWN_MS - 50,
      currentTimeNs: targetNs,
      proposedNextTimeNs: targetNs + BigInt(PLAYBACK_FAST_FORWARD_CATCHUP_LAG_MS + 500) * MS,
      speed: 4,
      hasOrderedConsumers: false,
      prefetchedCount: 0,
      recordingEndNs: 60n * S,
    });
    expect(duringCooldown.action).toBe('advance');
  });

  it('enforces strict monotonicity per topic and never overwrites watermarks backward', () => {
    const pacer = new PlaybackPacer();
    pacer.resetEpoch(0n, { clearDeliveredHistory: true });

    pacer.recordDelivered([msg('/cam', 5000), msg('/tf', 5000)]);
    // Recording an older message must never move watermark backward.
    pacer.recordDelivered([msg('/cam', 1000)]);
    expect(pacer.lastDeliveredNs('/cam')).toBe(5000n * MS);

    // Live playback filter drops backward (<) but preserves equal-timestamp bursts (===).
    const liveFiltered = pacer.filterMonotonic([
      msg('/cam', 1000),
      msg('/tf', 5000),
      msg('/tf', 5000),
      msg('/cam', 5100),
      msg('/cam', 5050),
    ]);
    expect(liveFiltered.map((m) => [m.topic, (m.message as { ms: number }).ms])).toEqual([
      ['/tf', 5000],
      ['/tf', 5000],
      ['/cam', 5100],
    ]);

    // Backfill filter with dropEqual drops already-delivered latched messages (<=)
    // while preserving same-timestamp multi-message bursts within a new batch.
    const backfillFiltered = pacer.filterMonotonic(
      [msg('/tf', 5000), msg('/cam', 5200), msg('/cam', 5200)],
      { dropEqual: true },
    );
    expect(backfillFiltered.map((m) => m.topic)).toEqual(['/cam', '/cam']);
  });

  it('claims unseen non-ordered topics for initial backfill at most once per epoch', () => {
    const pacer = new PlaybackPacer();
    pacer.resetEpoch(0n, { clearDeliveredHistory: true });
    pacer.recordDelivered([msg('/tf_static', 0)]);

    const firstClaim = pacer.claimUnseenTopicsForInitialBackfill(
      ['/tf_static', '/cam_h264', '/cam_jpeg', '/joint_states'],
      (topic) => topic === '/cam_h264',
    );
    expect(firstClaim).toEqual(['/cam_jpeg', '/joint_states']);

    // Second claim in the same epoch returns empty even if nothing arrived yet.
    const secondClaim = pacer.claimUnseenTopicsForInitialBackfill(
      ['/tf_static', '/cam_h264', '/cam_jpeg', '/joint_states'],
      (topic) => topic === '/cam_h264',
    );
    expect(secondClaim).toEqual([]);

    // After epoch reset with clearDeliveredHistory (e.g. seek), unseen topics can be claimed again.
    pacer.resetEpoch(5n * S, { clearDeliveredHistory: true });
    const afterSeek = pacer.claimUnseenTopicsForInitialBackfill(['/tf_static'], () => false);
    expect(afterSeek).toEqual(['/tf_static']);
  });

  it('respects authoritative readThroughNs over larger maxMessageNs and preserves hasStarvedChild', () => {
    const pacer = new PlaybackPacer();
    pacer.resetEpoch(0n);

    // Combined cursor: slow file readThrough=1s, fast file delivered up to 2.5s.
    pacer.onCursorFeedback({
      status: 'data',
      nowMs: 100,
      maxMessageNs: 2500n * MS,
      readThroughNs: 1000n * MS,
    });
    expect(pacer.cursorFrontierNs).toBe(1000n * MS);

    // Sibling starved while fast sibling delivered data -> starvation clock keeps ticking.
    pacer.onCursorFeedback({
      status: 'data',
      nowMs: 200,
      maxMessageNs: 3000n * MS,
      readThroughNs: undefined,
      hasStarvedChild: true,
    });
    expect(pacer.cursorFrontierNs).toBe(1000n * MS);
    expect(pacer.shouldBufferNow({ nowMs: 750, currentTimeNs: 1000n * MS, prefetchedCount: 10 })).toBe(true);
  });

  it('keeps buffering across transient unknown_empty retries until real progress arrives and yields catchup at recordingEnd', () => {
    const pacer = new PlaybackPacer();
    pacer.resetEpoch(0n);

    // Pending slow RPC engages buffering at 500 ms.
    expect(pacer.shouldBufferNow({ nowMs: 600, currentTimeNs: 0n, prefetchedCount: 0, prefetchStartedAtMs: 50 })).toBe(true);
    // Transient empty legacy batch clears prefetchStartedAtMs: must NOT flicker buffering off!
    pacer.onCursorFeedback({ status: 'unknown_empty', nowMs: 610 });
    expect(pacer.shouldBufferNow({ nowMs: 620, currentTimeNs: 0n, prefetchedCount: 0, prefetchStartedAtMs: undefined })).toBe(true);

    // Real data arrives -> clears buffering.
    pacer.onCursorFeedback({ status: 'data', nowMs: 700, maxMessageNs: 500n * MS });
    expect(pacer.shouldBufferNow({ nowMs: 710, currentTimeNs: 0n, prefetchedCount: 0 })).toBe(false);

    // Fast-forward reaching recordingEnd must return 'advance' (not 'catchup') so loop/pause runs.
    const atEnd = pacer.evaluateTick({
      nowMs: 2000,
      currentTimeNs: 8n * S,
      proposedNextTimeNs: 10n * S,
      speed: 4,
      hasOrderedConsumers: false,
      prefetchedCount: 0,
      recordingEndNs: 10n * S,
    });
    expect(atEnd.action).toBe('advance');
  });

  it('exempts ordered GOP topics from live monotonic drops and resets unseen claims across non-clearing epoch bumps', () => {
    const pacer = new PlaybackPacer();
    pacer.resetEpoch(0n, { clearDeliveredHistory: true });
    pacer.recordDelivered([msg('/h264', 2000), msg('/jpeg', 2000)]);

    const filtered = pacer.filterMonotonic([msg('/h264', 1990), msg('/jpeg', 1990)], {
      exemptTopic: (topic) => topic === '/h264',
    });
    expect(filtered.map((m) => m.topic)).toEqual(['/h264']);

    // Unseen claim cancelled by a non-clearing epoch bump can be retried, while delivered /jpeg stays skipped.
    expect(pacer.claimUnseenTopicsForInitialBackfill(['/jpeg', '/tf_static'], () => false)).toEqual(['/tf_static']);
    pacer.resetEpoch(2n * S);
    expect(pacer.claimUnseenTopicsForInitialBackfill(['/jpeg', '/tf_static'], () => false)).toEqual(['/tf_static']);
    pacer.releaseInitialBackfillClaim(['/tf_static']);
    expect(pacer.claimUnseenTopicsForInitialBackfill(['/tf_static'], () => false)).toEqual(['/tf_static']);
  });
});
