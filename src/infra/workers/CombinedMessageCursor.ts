import type { MessageEvent, Time } from '@/core/types/ros';
import { toNano } from '@/shared/utils/time';
import type { CursorBatchResult, CursorBatchStatus, IMessageCursor } from './types';

const SOURCE_INDEX = Symbol('rosviewCombinedSourceIndex');

type TaggedMessageEvent = MessageEvent & { [SOURCE_INDEX]?: number };

/**
 * Stamp a message with the index of the member source (into
 * `CombinedSourceProxy`'s member list) that produced it. This is a
 * main-thread-only marker (never serialized across a Worker boundary) used
 * to route `resolveMessageBatch`/`resolveMessageForHighFrequencyLane` calls
 * back to the correct member — required because SharedArrayBuffer payload
 * rings are per-Worker.
 */
export function tagMessageSourceIndex<T extends MessageEvent>(message: T, sourceIndex: number): T {
  (message as TaggedMessageEvent)[SOURCE_INDEX] = sourceIndex;
  return message;
}

export function getMessageSourceIndex(message: MessageEvent): number | undefined {
  return (message as TaggedMessageEvent)[SOURCE_INDEX];
}

function receiveTimeNs(message: MessageEvent): bigint {
  return toNano(message.receiveTime);
}

function compareByReceiveTime(a: MessageEvent, b: MessageEvent): number {
  const diff = receiveTimeNs(a) - receiveTimeNs(b);
  if (diff < 0n) return -1;
  if (diff > 0n) return 1;
  return 0;
}

export interface CombinedCursorChild {
  cursor: IMessageCursor<unknown>;
  /** Index into `CombinedSourceProxy`'s member list. */
  sourceIndex: number;
}

/**
 * Merges N child cursors (one per member file/source) into a single
 * time-ordered stream. Batches are fetched from every child in parallel
 * (each child lives in its own Worker, so this overlaps I/O/decoding across
 * files) and merge-sorted by `receiveTime` before being handed back.
 */
export class CombinedMessageCursor implements IMessageCursor<unknown> {
  private _children: CombinedCursorChild[];
  private _pendingNext: Array<MessageEvent | undefined>;

  constructor(children: CombinedCursorChild[]) {
    this._children = children;
    this._pendingNext = children.map(() => undefined);
  }

  async next(): Promise<IteratorResult<MessageEvent>> {
    await Promise.all(
      this._children.map(async (child, i) => {
        if (this._pendingNext[i] !== undefined) return;
        const result = await child.cursor.next();
        if (!result.done) {
          this._pendingNext[i] = tagMessageSourceIndex(result.value, child.sourceIndex);
        }
      }),
    );

    let minIndex = -1;
    let minTimeNs: bigint | undefined;
    for (let i = 0; i < this._pendingNext.length; i++) {
      const msg = this._pendingNext[i];
      if (!msg) continue;
      const t = receiveTimeNs(msg);
      if (minTimeNs === undefined || t < minTimeNs) {
        minTimeNs = t;
        minIndex = i;
      }
    }
    if (minIndex === -1) {
      return { done: true, value: undefined };
    }
    const value = this._pendingNext[minIndex]!;
    this._pendingNext[minIndex] = undefined;
    return { done: false, value };
  }

  async nextBatch(
    durationMs: number,
    options?: { maxMessages?: number; maxWallTimeMs?: number; endTime?: Time; waitForData?: boolean },
  ): Promise<MessageEvent[]> {
    if (this._children.length === 0) {
      return [];
    }
    const batches = await Promise.all(
      this._children.map(async (child) => {
        const batch = await child.cursor.nextBatch(durationMs, options);
        for (const message of batch) {
          tagMessageSourceIndex(message, child.sourceIndex);
        }
        return batch;
      }),
    );
    if (batches.length === 1) {
      return batches[0];
    }
    return batches.flat().sort(compareByReceiveTime);
  }

  async nextBatchWithStatus(
    durationMs: number,
    options?: { maxMessages?: number; maxWallTimeMs?: number; endTime?: Time; waitForData?: boolean },
  ): Promise<CursorBatchResult<unknown>> {
    if (this._children.length === 0) {
      return {
        messages: [],
        status: 'exhausted',
        queuedDurationMs: 0,
        queuedMessages: 0,
      };
    }
    const results = await Promise.all(
      this._children.map(async (child) => {
        if (typeof child.cursor.nextBatchWithStatus === 'function') {
          const result = await child.cursor.nextBatchWithStatus(durationMs, options);
          for (const message of result.messages) {
            tagMessageSourceIndex(message, child.sourceIndex);
          }
          return result;
        }
        const messages = await child.cursor.nextBatch(durationMs, options);
        for (const message of messages) {
          tagMessageSourceIndex(message, child.sourceIndex);
        }
        return {
          messages,
          status: (messages.length > 0 ? 'data' : 'ahead') as CursorBatchStatus,
          readThroughTime: messages.length > 0 ? messages[messages.length - 1]?.receiveTime : undefined,
          queuedDurationMs: 0,
          queuedMessages: 0,
          truncated: false,
        };
      }),
    );
    const messages = results.length === 1
      ? results[0].messages
      : results.flatMap((r) => r.messages).sort(compareByReceiveTime);
    const hasStarvedChild = results.some((r) => r.status === 'starved' || r.hasStarvedChild === true);
    let status: CursorBatchStatus;
    if (messages.length > 0) {
      status = 'data';
    } else if (hasStarvedChild) {
      status = 'starved';
    } else if (results.every((r) => r.status === 'exhausted')) {
      status = 'exhausted';
    } else {
      status = 'ahead';
    }
    // Only advance the combined frontier when no active sibling is starved and every
    // non-exhausted sibling reported a concrete readThroughTime; take the minimum so
    // the playhead never outruns the slowest file.
    let readThroughTime: Time | undefined;
    if (!hasStarvedChild) {
      const activeResults = results.filter((r) => r.status !== 'exhausted');
      if (activeResults.length > 0 && activeResults.every((r) => r.readThroughTime != undefined)) {
        readThroughTime = activeResults
          .map((r) => r.readThroughTime!)
          .reduce((min, cur) => (toNano(cur) < toNano(min) ? cur : min));
      }
    }
    const nonExhaustedDurations = results
      .filter((r) => r.status !== 'exhausted')
      .map((r) => r.queuedDurationMs);
    return {
      messages,
      status,
      readThroughTime,
      queuedDurationMs: nonExhaustedDurations.length > 0 ? Math.min(...nonExhaustedDurations) : 0,
      queuedMessages: results.reduce((sum, r) => sum + r.queuedMessages, 0),
      truncated: !hasStarvedChild && results.some((r) => r.truncated === true),
      hasStarvedChild,
    };
  }

  async end(): Promise<void> {
    await Promise.all(this._children.map((child) => child.cursor.end()));
  }
}
