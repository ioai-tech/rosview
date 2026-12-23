import type {
  ConnectionStatus,
  GetMessagesInTimeRangeArgs,
  HighFrequencyConsumer,
  ReadErrorKind,
  TopicReadError,
  Player,
  PlayerState,
  StreamMessagesInTimeRangeArgs,
  Subscription,
} from '@/core/types/player';
import { MAX_PLAYBACK_SPEED } from '@/core/types/player';
import type { DataQualityReport, Initialization, MessageEvent, PlayerProblem, Time, TimeRange, TopicInfo } from '@/core/types/ros';
import { messageBus } from '@/core/pipeline/messageBus';
import { useMessagePipelineStore } from '@/core/pipeline/store';
import { BackgroundReadGate } from './backgroundReadGate';
import { readErrorKind } from './readErrorKind';
import type { ISourceHandle } from '@/infra/workers/ISourceHandle';
import type { CursorBatchResult, IMessageCursor, SourceInitProgress } from '@/infra/workers/types';
import { isTimeoutError, withTimeout } from '@/shared/utils/asyncTimeout';
import type { Range } from '@/shared/utils/ranges';
import { addMs, fromNano, toNano } from '@/shared/utils/time';
import { PlaybackClock } from './PlaybackClock';
import { PlaybackPacer } from './playbackPacer';
import {
  PLAYBACK_BUFFER_PREPARE_AHEAD_MS,
  PLAYBACK_CURSOR_CLOSE_TIMEOUT_MS,
  PLAYBACK_RPC_TIMEOUT_MS,
  PLAYBACK_SOURCE_FAILURE_THRESHOLD,
  type IterablePlayerWatchdogOptions,
} from './playbackWatchdog';

const PIPELINE_EMIT_INTERVAL_MS = 200;
const DEFAULT_SAMPLING_FPS = 30;
const MAX_SAMPLING_FPS = 60;
/** Absorbs sub-millisecond RAF cadence jitter on 60 Hz monitors so 30/60 FPS ticks never stutter. */
const RAF_TICK_TOLERANCE_MS = 2;
const LOAD_PROGRESS_POLL_INTERVAL_MS = 1000;
const TRANSPORT_DIAGNOSTICS_POLL_INTERVAL_MS = 2000;
const SLOW_DISTRIBUTION_MS = 16;
const RANGE_READ_MAX_MESSAGES = 80_000;
const RANGE_READ_BATCH_MESSAGES = 2048;
/** Window range scans (Plot, Align, Timeline windows, CSV export) reading at once, all panels together. */
const BACKGROUND_READ_SLOTS = 2;
const RANGE_READ_BATCH_WALL_MS = 16;
/** Tighter worker slice and inter-batch yield for background scans while playing video. */
const RANGE_READ_PLAYING_BATCH_WALL_MS = 4;
const RANGE_READ_PLAYING_YIELD_MS = 16;
const PLAYBACK_PREFETCH_LOW_WATER = 64;
const PLAYBACK_PREFETCH_AHEAD_MS = 300;
const PLAYBACK_PREFETCH_MAX_MESSAGES = 1024;
/** Maximum back-to-back worker queue pulls between animation frames when the worker already has buffered messages. */
const PLAYBACK_MAX_IMMEDIATE_REFILLS = 3;

function compareMessagesByReceiveTime(a: MessageEvent, b: MessageEvent): number {
  const diff = toNano(a.receiveTime) - toNano(b.receiveTime);
  return diff < 0n ? -1 : diff > 0n ? 1 : 0;
}

function isSameRanges(nextValue?: Range[], prevValue?: Range[]): boolean {
  if (nextValue === prevValue) {
    return true;
  }
  if (!nextValue || !prevValue || nextValue.length !== prevValue.length) {
    return false;
  }
  for (let i = 0; i < nextValue.length; i++) {
    const nextRange = nextValue[i];
    const prevRange = prevValue[i];
    if (!nextRange || !prevRange || nextRange.start !== prevRange.start || nextRange.end !== prevRange.end) {
      return false;
    }
  }
  return true;
}

function isSameTimeRanges(nextValue?: TimeRange[], prevValue?: TimeRange[]): boolean {
  if (nextValue === prevValue) {
    return true;
  }
  if (!nextValue || !prevValue || nextValue.length !== prevValue.length) {
    return false;
  }
  for (let i = 0; i < nextValue.length; i++) {
    const nextRange = nextValue[i];
    const prevRange = prevValue[i];
    if (
      !nextRange ||
      !prevRange ||
      nextRange.start.sec !== prevRange.start.sec ||
      nextRange.start.nsec !== prevRange.start.nsec ||
      nextRange.end.sec !== prevRange.end.sec ||
      nextRange.end.nsec !== prevRange.end.nsec
    ) {
      return false;
    }
  }
  return true;
}

function isSameTime(nextValue: Time | undefined, prevValue: Time | undefined): boolean {
  if (nextValue === prevValue) {
    return true;
  }
  if (!nextValue || !prevValue) {
    return false;
  }
  return nextValue.sec === prevValue.sec && nextValue.nsec === prevValue.nsec;
}

type SharedPayloadRingProgress = NonNullable<PlayerState["progress"]["sharedPayloadRing"]>;

function isSameSharedPayloadRing(
  nextValue?: SharedPayloadRingProgress,
  prevValue?: SharedPayloadRingProgress,
): boolean {
  if (nextValue === prevValue) {
    return true;
  }
  if (!nextValue || !prevValue) {
    return false;
  }
  return (
    nextValue.slotCount === prevValue.slotCount &&
    nextValue.slotSizeBytes === prevValue.slotSizeBytes &&
    nextValue.totalBytes === prevValue.totalBytes
  );
}

function deriveDurationSec(messageCount?: number, frequency?: number): number | undefined {
  if (
    typeof messageCount !== "number" ||
    typeof frequency !== "number" ||
    !Number.isFinite(messageCount) ||
    !Number.isFinite(frequency) ||
    messageCount <= 1 ||
    frequency <= 0
  ) {
    return undefined;
  }
  return (messageCount - 1) / frequency;
}

function isSameDataQualityReport(nextValue?: DataQualityReport, prevValue?: DataQualityReport): boolean {
  if (nextValue === prevValue) {
    return true;
  }
  if (!nextValue || !prevValue) {
    return false;
  }
  return (
    nextValue.status === prevValue.status &&
    nextValue.scannedMessages === prevValue.scannedMessages &&
    nextValue.totalMessages === prevValue.totalMessages &&
    nextValue.updatedAt === prevValue.updatedAt &&
    nextValue.ranges.length === prevValue.ranges.length &&
    nextValue.issues.length === prevValue.issues.length &&
    nextValue.issueCounts.timestamp_rollback === prevValue.issueCounts.timestamp_rollback &&
    nextValue.issueCounts.topic_frame_drop === prevValue.issueCounts.topic_frame_drop
  );
}

export class IterablePlayer implements Player {
  private _source: ISourceHandle;
  private _state: PlayerState = {
    presence: "preinit",
    progress: {},
  };
  private _listener?: (state: PlayerState) => void;
  private _subscriptionsByPanel = new Map<string, Subscription[]>();
  private _subscriptions: Subscription[] = [];
  private _subscriberIdsByTopic = new Map<string, string[]>();
  private _highFrequencyConsumersById = new Map<string, HighFrequencyConsumer>();
  private _highFrequencyConsumersByTopic = new Map<string, HighFrequencyConsumer[]>();
  private _isPlaying: boolean = false;
  private _isLooping: boolean = true;
  private _speed: number = 1.0;
  private _currentTime: Time = { sec: 0, nsec: 0 };
  private _initialization?: Initialization;
  private _cursor?: IMessageCursor<unknown>;
  private _playbackCursorCreationPromise?: Promise<IMessageCursor<unknown>>;
  private _playbackCursorCloseGate: Promise<void> = Promise.resolve();
  private _clock = new PlaybackClock(this._currentTime);
  private _prefetchedMessages: MessageEvent[] = [];
  private _prefetchPromise?: Promise<void>;
  private _prefetchStartedAtMs: number | undefined;
  private _prefetchRequestId = 0;
  private _immediateRefillCount = 0;
  private _shouldRefillImmediately = false;
  private _hasStarvedSibling = false;
  /**
   * Play was requested before initialization finished (the transport is
   * clickable under the loading overlay). Starting the clock then would anchor
   * it at time zero instead of the recording start, so playback is deferred.
   */
  private _playWhenReady = false;
  private _timeSubscribers = new Set<(time: Time) => void>();
  private _rafId: number | undefined;
  private _lastPipelineEmitMs = 0;
  private _loadProgressPollId: ReturnType<typeof globalThis.setInterval> | undefined;
  private _samplingFps = DEFAULT_SAMPLING_FPS;
  private _lastTransportDiagnosticsMs = 0;
  private _lastTickWallMs = 0;
  private _pageSuspended = false;
  private _emptyBatchStreak = 0;
  private _cursorRebuildCount = 0;
  private _fallbackBackfillCount = 0;
  private _unseenBackfillEpoch: number | undefined;
  private _isBuffering = false;
  private _pacer = new PlaybackPacer();
  private _loadProgressRefreshInFlight = false;
  private _preparePlaybackBufferInFlight = false;
  private _preparePlaybackBufferQueued = false;
  private _sourceFailureCount = 0;
  private _playbackProblems: PlayerProblem[] = [];
  /** Topics whose frame could not be read, with the reason (cleared when the topic delivers). */
  private _topicReadErrors = new Map<string, { message: string; kind?: ReadErrorKind }>();
  /** The viewer's network state: while it reconnects, a slow read is explained and never timed out. */
  private _connection?: ConnectionStatus;
  private _unsubscribeConnection?: () => void;
  private _retryCount = 0;
  private _backgroundReads = new BackgroundReadGate(BACKGROUND_READ_SLOTS);
  private _playbackProblemIsTimeout = false;
  private _rpcTimeoutMs = PLAYBACK_RPC_TIMEOUT_MS;
  private _cursorCloseTimeoutMs = PLAYBACK_CURSOR_CLOSE_TIMEOUT_MS;
  private _sourceFailureThreshold = PLAYBACK_SOURCE_FAILURE_THRESHOLD;
  private _highFrequencyConsumerSignature = "";
  private _playbackEpoch = 0;
  private _debugEnabled =
    typeof window !== "undefined" && new URLSearchParams(window.location.search).get("debugPlayback") === "1";

  constructor(source: ISourceHandle, options: IterablePlayerWatchdogOptions = {}) {
    this._source = source;
    if (options.rpcTimeoutMs != undefined) {
      this._rpcTimeoutMs = options.rpcTimeoutMs;
    }
    if (options.cursorCloseTimeoutMs != undefined) {
      this._cursorCloseTimeoutMs = options.cursorCloseTimeoutMs;
    }
    if (options.sourceFailureThreshold != undefined) {
      this._sourceFailureThreshold = options.sourceFailureThreshold;
    }
    if (options.connection) {
      this._connection = options.connection;
      this._unsubscribeConnection = options.connection.subscribe(this._handleConnectionChange);
    }
    this._attachPageLifecycleListeners();
  }

  /** The network dropped or came back: said in the progress (reads resume by themselves). */
  private _handleConnectionChange = (): void => {
    const reconnecting = this._connection?.reconnecting === true;
    if ((this._state.progress.reconnecting === true) === reconnecting) return;
    this._state.progress = { ...this._state.progress, reconnecting };
    if (!reconnecting && this._isPlaying && this._isBuffering) {
      // Back: playback goes on from where it waited (a slow read buffers again on the next tick).
      this._setBuffering(false);
      const now = performance.now();
      this._clock.seek(this._currentTime, now);
      this._lastTickWallMs = now;
    }
    if (this._state.presence !== "closed") this._emitState();
  };

  setListener(listener: (state: PlayerState) => void): void {
    this._listener = listener;
    this._emitState();
  }

  subscribeCurrentTime(cb: (time: Time) => void): () => void {
    this._timeSubscribers.add(cb);
    try {
      cb(this._currentTime);
    } catch (err) {
      console.warn("IterablePlayer: current-time subscriber failed", err);
    }
    return () => {
      this._timeSubscribers.delete(cb);
    };
  }

  getCurrentTime(): Time | undefined {
    return this._state.presence === "closed" ? undefined : this._currentTime;
  }

  registerSubscriptions(panelId: string, subscriptions: Subscription[]): void {
    this._subscriptionsByPanel.set(panelId, subscriptions);
    void this._rebuildSubscriptions();
    this._onReadersChanged();
  }

  unregisterSubscriptions(panelId: string): void {
    this._subscriptionsByPanel.delete(panelId);
    void this._rebuildSubscriptions();
    this._onReadersChanged();
  }

  registerHighFrequencyConsumer(consumerId: string, consumer: HighFrequencyConsumer): void {
    const prevTopics = new Set(this._currentTopics());
    const prevSignature = this._highFrequencyConsumerSignature;
    this._highFrequencyConsumersById.set(consumerId, consumer);
    this._rebuildHighFrequencyConsumerIndex();
    void this._handleHighFrequencyConsumerChange(prevTopics, prevSignature);
    this._onReadersChanged();
  }

  unregisterHighFrequencyConsumer(consumerId: string): void {
    const prevTopics = new Set(this._currentTopics());
    const prevSignature = this._highFrequencyConsumerSignature;
    this._highFrequencyConsumersById.delete(consumerId);
    this._rebuildHighFrequencyConsumerIndex();
    void this._handleHighFrequencyConsumerChange(prevTopics, prevSignature);
    this._onReadersChanged();
  }

  setSubscriptions(subscriptions: Subscription[]): void {
    this._subscriptionsByPanel.clear();
    this._subscriptionsByPanel.set("__legacy__", subscriptions);
    void this._rebuildSubscriptions();
  }

  private async _rebuildSubscriptions(): Promise<void> {
    const prevTopics = new Set(this._currentTopics());
    const oldPairs = new Set(this._subscriptions.map((s) => `${s.subscriberId}\0${s.topic}`));
    const merged = Array.from(this._subscriptionsByPanel.values()).flat();
    const newPairs = new Set(merged.map((s) => `${s.subscriberId}\0${s.topic}`));

    const subscriptionsChanged =
      oldPairs.size !== newPairs.size || Array.from(newPairs).some((pair) => !oldPairs.has(pair));
    const newlySubscribedTopics = Array.from(
      new Set(
        merged
          .filter((s) => !oldPairs.has(`${s.subscriberId}\0${s.topic}`))
          .map((s) => s.topic),
      ),
    );

    this._subscriptions = merged;
    this._subscriberIdsByTopic = this._buildSubscriberIndex(merged);
    const topicsChanged = await this._handleTopicSetChange(prevTopics);
    if (subscriptionsChanged && !topicsChanged) {
      const epoch = this._advancePlaybackEpoch();
      await this._closePlaybackCursor();
      if (!this._isPlaybackEpochCurrent(epoch)) {
        return;
      }
      this._scheduleNextTick();
    }

    // When subscriptions gain new (subscriber, topic) entries while paused and the player is ready,
    // backfill only the newly subscribed topics so untouched panels (especially video cameras) are
    // not re-read over remote links.
    if (newlySubscribedTopics.length > 0 && !this._isPlaying && this._initialization) {
      await this._backfillTopics(this._playbackEpoch, this._currentTime, newlySubscribedTopics);
    }
  }

  private _buildSubscriberIndex(subscriptions: Subscription[]): Map<string, string[]> {
    const index = new Map<string, string[]>();
    for (const sub of subscriptions) {
      let ids = index.get(sub.topic);
      if (!ids) {
        ids = [];
        index.set(sub.topic, ids);
      }
      if (!ids.includes(sub.subscriberId)) {
        ids.push(sub.subscriberId);
      }
    }
    return index;
  }

  private _rebuildHighFrequencyConsumerIndex(): void {
    const index = new Map<string, HighFrequencyConsumer[]>();
    for (const consumer of this._highFrequencyConsumersById.values()) {
      const consumers = index.get(consumer.topic) ?? [];
      consumers.push(consumer);
      index.set(consumer.topic, consumers);
    }
    this._highFrequencyConsumersByTopic = index;
    this._highFrequencyConsumerSignature = Array.from(this._highFrequencyConsumersById.entries())
      .map(([id, consumer]) => `${id}\0${consumer.topic}\0${consumer.lane}\0${consumer.mode ?? "latest"}`)
      .sort()
      .join("\n");
    this._syncBackgroundReadGate();
  }

  private _currentTopics(): string[] {
    return Array.from(new Set([...this._subscriberIdsByTopic.keys(), ...this._highFrequencyConsumersByTopic.keys()]));
  }

  private _hasVideoConsumers(): boolean {
    for (const consumer of this._highFrequencyConsumersById.values()) {
      if (consumer.lane === "video" || consumer.mode === "all") return true;
    }
    return false;
  }

  private _hasOrderedConsumers(): boolean {
    for (const consumer of this._highFrequencyConsumersById.values()) {
      if (consumer.mode === "all") return true;
    }
    return false;
  }

  private _syncBackgroundReadGate(): void {
    const playingVideo = this._isPlaying && !this._pageSuspended && this._hasVideoConsumers();
    this._backgroundReads.setPlaybackActive(playingVideo);
    this._backgroundReads.setPlaybackPriority(
      playingVideo &&
        (this._isBuffering ||
          this._pacer.pacing ||
          (this._prefetchPromise != undefined &&
            !this._pacer.cursorExhausted &&
            this._prefetchedMessages.length < PLAYBACK_PREFETCH_LOW_WATER)),
    );
  }

  private _isOrderedHighFrequencyTopic(topic: string): boolean {
    return this._highFrequencyConsumersByTopic.get(topic)?.some((consumer) => consumer.mode === "all") === true;
  }

  private _latestOnlyHighFrequencyTopics(): string[] {
    return Array.from(this._highFrequencyConsumersByTopic.keys()).filter((topic) => {
      const consumers = this._highFrequencyConsumersByTopic.get(topic);
      return (
        (this._subscriberIdsByTopic.get(topic)?.length ?? 0) === 0 &&
        consumers != undefined &&
        consumers.length > 0 &&
        consumers.every((consumer) => (consumer.mode ?? "latest") === "latest")
      );
    });
  }

  private async _handleTopicSetChange(previousTopics: ReadonlySet<string>): Promise<boolean> {
    const nextTopics = new Set(this._currentTopics());
    let topicsChanged = previousTopics.size !== nextTopics.size;
    if (!topicsChanged) {
      for (const topic of nextTopics) {
        if (!previousTopics.has(topic)) {
          topicsChanged = true;
          break;
        }
      }
    }
    if (!topicsChanged) {
      return false;
    }
    const epoch = this._advancePlaybackEpoch();
    await this._closePlaybackCursor();
    if (!this._isPlaybackEpochCurrent(epoch)) {
      return true;
    }
    this._scheduleNextTick();
    return true;
  }

  private async _handleHighFrequencyConsumerChange(
    previousTopics: ReadonlySet<string>,
    previousSignature: string,
  ): Promise<void> {
    const before = new Set(previousTopics);
    await this._handleTopicSetChange(before);
    if (previousSignature !== this._highFrequencyConsumerSignature) {
      const epoch = this._advancePlaybackEpoch();
      await this._closePlaybackCursor();
      if (!this._isPlaybackEpochCurrent(epoch)) {
        return;
      }
      this._scheduleNextTick();
    }
    if (!this._isPlaying && this._initialization) {
      await this._backfillCurrentTime();
    }
  }

  private async _backfillCurrentTime(): Promise<void> {
    const topics = this._currentTopics();
    if (topics.length === 0) return;
    await this._backfillTopics(this._playbackEpoch, this._currentTime, topics);
  }

  /**
   * Delivers the latest message of each topic at `time` (the frame a paused or seeking viewer
   * shows), in one source call. The frame a user waits for (Image, 3D) is asked for first, and
   * each topic is delivered as soon as the source has read it, so it never waits on another
   * panel's lookback or a large distant chunk. The call stops reading once `epoch` moves on.
   * The RPC deadline guards against a hung worker, not a slow link: what arrives after it is
   * still delivered while paused and `epoch` is current, since nothing else re-requests the frame
   * while paused; while playing, playback fills the panels by then and a late frame would be stale.
   */
  /** The frame at the playhead is read first: panels' window scans wait while it is read. */
  private async _backfillTopics(
    epoch: number,
    time: Time,
    topics: readonly string[],
    onFramesDelivered?: () => void,
  ): Promise<void> {
    if (topics.length === 0) return;
    // Only hold the foreground gate when this backfill actually includes frame topics
    // (or when no high-frequency consumers exist at all). A non-frame-only backfill
    // (e.g. a large map or newly switched Plot topic) must never starve other reads.
    const holdForeground =
      this._highFrequencyConsumersByTopic.size === 0
      || topics.some((topic) => this._highFrequencyConsumersByTopic.has(topic));
    const endForeground = holdForeground ? this._backgroundReads.beginForeground() : undefined;
    try {
      await this._backfillTopicsNow(epoch, time, topics, onFramesDelivered, endForeground);
    } finally {
      endForeground?.();
    }
  }

  /**
   * `endFramesRead` ends the frame's hold on window scans: once the playhead's images (and point
   * clouds) are delivered, or at the end when the panels read none. A large map or a latched topic
   * read after them does not hold the plots.
   */
  private async _backfillTopicsNow(
    epoch: number,
    time: Time,
    topics: readonly string[],
    onFramesDelivered?: () => void,
    endFramesRead?: () => void,
  ): Promise<void> {
    const isFrame = (topic: string): boolean => this._highFrequencyConsumersByTopic.has(topic);
    const ordered = [...topics.filter(isFrame), ...topics.filter((topic) => !isFrame(topic))];
    const pendingFrames = new Set(ordered.filter(isFrame));
    let framesDelivered = pendingFrames.size > 0 ? onFramesDelivered : undefined;
    const framesRead = pendingFrames.size > 0 ? endFramesRead : undefined;
    const delivered = new Set<string>();
    let late = false;
    // A new attempt at these topics' frame: their previous read errors no longer apply.
    if (this._clearTopicReadErrors(topics)) this._emitState();
    const deliver = (done: readonly string[], messages: MessageEvent[], error?: { name?: string; message: string }): boolean => {
      if (!this._isPlaybackEpochCurrent(epoch) || (late && this._isPlaying)) return false;
      for (const topic of done) {
        delivered.add(topic);
        pendingFrames.delete(topic);
      }
      if (pendingFrames.size === 0) framesRead?.();
      if (error) {
        // The panels of these topics show why their frame is missing instead of waiting forever.
        const kind = readErrorKind(error);
        for (const topic of done) this._topicReadErrors.set(topic, { message: error.message, ...(kind ? { kind } : {}) });
        this._syncProblems();
        this._emitState();
      } else {
        this._noteSourceSuccess();
      }
      if (messages.length > 0) {
        this._distributeMessages(messages, time, {
          enforceMonotonic: this._isPlaying,
          dropEqual: this._isPlaying,
        });
        this._lastPipelineEmitMs = 0;
        this._emitState();
      }
      if (framesDelivered && pendingFrames.size === 0) {
        framesDelivered();
        framesDelivered = undefined;
      }
      return true;
    };
    // A source that does not hand topics over one by one returns them all at the end.
    const deliverRest = (messages: MessageEvent[]): void => {
      deliver(
        ordered.filter((topic) => !delivered.has(topic)),
        messages.filter((message) => !delivered.has(message.topic)),
      );
    };
    // The whole call failed (a source without per-topic delivery, or a worker error): every topic
    // not delivered yet gets that error.
    const failRest = (err: Error): void => {
      deliver(ordered.filter((topic) => !delivered.has(topic)), [], { name: err.name, message: err.message });
    };
    try {
      deliverRest(
        await this._withSourceTimeout(
          this._source.getBackfillMessages({ time, topics: ordered }, (topic, messages, error) =>
            deliver([topic], messages, error),
          ),
          "playback backfill timed out",
          deliverRest,
          failRest,
        ),
      );
    } catch (err) {
      late = true;
      if (!this._isPlaybackEpochCurrent(epoch)) return;
      if (isTimeoutError(err)) {
        // A slow link, not an answer: each topic is shown, or its error, when it arrives.
        console.info("IterablePlayer: backfill is slow; each topic is shown when it arrives");
      } else {
        console.warn("IterablePlayer: backfill failed", err);
        late = false;
        failRest(err instanceof Error ? err : new Error(String(err)));
      }
    }
  }

  /** Drops the read errors of `topics`; true when one was dropped. */
  private _clearTopicReadErrors(topics: Iterable<string>): boolean {
    let changed = false;
    for (const topic of topics) changed = this._topicReadErrors.delete(topic) || changed;
    if (changed) this._syncProblems();
    return changed;
  }

  /**
   * Who reads what changed (a panel opened, closed or changed topics): an error of a topic no panel
   * reads any more is dropped, and the per-panel view of the errors is recomputed.
   */
  private _onReadersChanged(): void {
    if (this._topicReadErrors.size === 0 && !this._state.activeData?.panelReadErrors) return;
    const current = new Set(this._currentTopics());
    for (const topic of [...this._topicReadErrors.keys()]) {
      if (!current.has(topic)) this._topicReadErrors.delete(topic);
    }
    this._syncProblems();
    this._emitState();
  }

  /** Topics read by each panel: its subscriptions and its high-frequency consumers. */
  private _topicsByPanel(): Map<string, Set<string>> {
    const byPanel = new Map<string, Set<string>>();
    const add = (panelId: string, topic: string): void => {
      let topics = byPanel.get(panelId);
      if (!topics) byPanel.set(panelId, (topics = new Set()));
      topics.add(topic);
    };
    for (const [panelId, subscriptions] of this._subscriptionsByPanel) {
      for (const subscription of subscriptions) add(panelId, subscription.topic);
    }
    for (const [consumerId, consumer] of this._highFrequencyConsumersById) {
      add(consumer.panelId ?? consumerId.split(":")[0], consumer.topic);
    }
    return byPanel;
  }

  /** Publishes playback problems and per-topic read errors on the active data. */
  private _syncProblems(): void {
    if (!this._state.activeData) return;
    const topicErrors = Object.fromEntries([...this._topicReadErrors].map(([topic, { message }]) => [topic, message]));
    let panelReadErrors: Record<string, TopicReadError[]> | undefined;
    if (this._topicReadErrors.size > 0) {
      panelReadErrors = {};
      for (const [panelId, topics] of this._topicsByPanel()) {
        const failed = [...topics]
          .filter((topic) => this._topicReadErrors.has(topic))
          .map((topic) => ({ topic, ...this._topicReadErrors.get(topic)! }));
        if (failed.length > 0) panelReadErrors[panelId] = failed;
      }
    }
    this._state.activeData = {
      ...this._state.activeData,
      topicErrors,
      panelReadErrors,
      problems: [
        ...(this._initialization?.problems ?? []),
        ...this._playbackProblems,
        ...Object.entries(topicErrors).map(([topic, message]) => ({
          severity: "error" as const,
          message: `${topic}: ${message}`,
        })),
      ],
    };
  }

  async initialize(args: Record<string, unknown>): Promise<void> {
    this._state.presence = "initializing";
    this._state.progress = {};
    this._emitState();

    try {
      this._advancePlaybackEpoch({ clearDeliveredHistory: true });
      this._initialization = await this._source.initialize(args, (progress) => {
        this._applyInitProgress(progress);
      });
      this._pacer.resetEpoch(toNano(this._initialization.start), { clearDeliveredHistory: true });
      this._topicReadErrors.clear();
      this._currentTime = this._initialization.start;
      this._state.presence = "ready";

      // If the source suggests a natural sampling cadence (e.g. HDF5 at 10 Hz),
      // adopt it so the playback tick matches the data. Clamped to the same
      // range as user-facing setSamplingFps for consistency with the UI.
      const hinted = this._initialization.preferredSamplingFps;
      if (typeof hinted === "number" && Number.isFinite(hinted) && hinted > 0) {
        this._samplingFps = Math.max(1, Math.min(MAX_SAMPLING_FPS, Math.round(hinted)));
      }
      const publishersByTopic = new Map<string, Set<string>>(
        Object.entries(this._initialization.publishersByTopic).map(([k, v]) => [k, new Set(v)]),
      );
      const stats = this._initialization.topicStats;
      const mergedTopicsByName = new Map<string, TopicInfo>();
      for (const t of this._initialization.topics) {
        const existing = mergedTopicsByName.get(t.name);
        if (existing) {
          if (existing.type === "unknown" && t.type !== "unknown") {
            existing.type = t.type;
          }
          continue;
        }
        const s = stats[t.name];
        const messageCount = t.messageCount ?? s?.messageCount;
        const frequency = t.frequency ?? s?.frequency;
        mergedTopicsByName.set(t.name, {
          ...t,
          messageCount,
          frequency,
          durationSec: t.durationSec ?? s?.durationSec ?? deriveDurationSec(messageCount, frequency),
        });
      }
      const mergedTopics = Array.from(mergedTopicsByName.values());
      this._state.activeData = {
        topics: mergedTopics,
        datatypes: this._initialization.datatypes,
        publishersByTopic,
        startTime: this._initialization.start,
        endTime: this._initialization.end,
        currentTime: this._currentTime,
        isPlaying: this._isPlaying,
        isLooping: this._isLooping,
        speed: this._speed,
        problems: this._initialization.problems,
        randomAccessByTopic: this._initialization.randomAccessByTopic,
        remoteRangeBacked: this._initialization.remoteRangeBacked,
      };

      messageBus.reset();
      const transportInfo = await this._source.getTransportDiagnostics();
      const dataQualityReport = await this._source.getDataQualityReport?.();
      this._state.progress = {
        ...this._state.progress,
        downloadedByteRanges: [],
        parsedMessageRanges: [],
        transportMode: transportInfo.mode,
        transportFallbackReason: transportInfo.fallbackReason,
        crossOriginIsolated: transportInfo.crossOriginIsolated,
        binaryPayloadThresholdBytes: transportInfo.binaryPayloadThresholdBytes,
        sharedPayloadRing: transportInfo.sharedPayloadRing,
        droppedPayloads: transportInfo.droppedPayloads,
        stalePayloadRefs: transportInfo.stalePayloadRefs,
        samplingFps: this._samplingFps,
        emptyBatchStreak: this._emptyBatchStreak,
        cursorRebuildCount: this._cursorRebuildCount,
        fallbackBackfillCount: this._fallbackBackfillCount,
        buffering: this._isBuffering,
        dataQualityReport,
      };
      this._lastTransportDiagnosticsMs = performance.now();
      useMessagePipelineStore.getState().setPlayerState(this._state);
      this._emitState();
      this._startLoadProgressPolling();
      void this._refreshLoadProgress();
      if (this._playWhenReady) {
        this._playWhenReady = false;
        this.play();
      }
    } catch (err) {
      this._playWhenReady = false;
      // Matched by name: core must not import the worker implementation.
      if (err instanceof Error && err.name === "WorkerSourceCancelledError") {
        console.debug("IterablePlayer: initialization cancelled");
      } else {
        console.error("IterablePlayer: initialization failed", err);
      }
      this._state.presence = "closed";
      this._state.activeData = undefined;
      messageBus.reset();
      this._emitState();
      throw err;
    }
  }

  play(): void {
    if (this._isPlaying) return;
    if (this._state.presence !== "ready") {
      this._playWhenReady = true;
      return;
    }
    this._advancePlaybackEpoch();
    this._isPlaying = true;
    const now = performance.now();
    this._clock.play(this._currentTime, this._speed, now);
    this._lastTickWallMs = now;
    this._pageSuspended = typeof document !== "undefined" && document.hidden;
    if (this._pageSuspended) {
      this._clock.suspend(now);
    }
    if (this._state.presence === "ready") {
      this._startLoadProgressPolling();
      void this._refreshLoadProgress();
      void this._preparePlaybackBuffer();
    }
    this._sourceFailureCount = 0;
    this._setPlaybackProblem(undefined);
    this._playbackProblemIsTimeout = false;
    this._syncBackgroundReadGate();
    this._emitState();
    this._scheduleNextTick();
  }

  /**
   * Tries again what failed: playback when it stopped on an error, the frame of each topic that
   * could not be read (also while paused), and panels' own window reads (`progress.retryCount`).
   */
  retry(): void {
    if (this._state.presence === "closed") return;
    this._retryCount += 1;
    this._state.progress = { ...this._state.progress, retryCount: this._retryCount };
    const failedTopics = [...this._topicReadErrors.keys()];
    if (this._state.progress.playbackError) {
      // play() clears the error and reads again from the playhead; the panels' frames follow.
      this.play();
      if (failedTopics.length > 0 && this._initialization) {
        void this._backfillTopics(this._playbackEpoch, this._currentTime, failedTopics);
      }
      return;
    }
    if (failedTopics.length > 0 && this._initialization) {
      void this._backfillTopics(this._playbackEpoch, this._currentTime, failedTopics);
    }
    this._emitState();
  }

  pause(): void {
    this._playWhenReady = false;
    this._advancePlaybackEpoch();
    const now = performance.now();
    this._clock.pause(now);
    this._currentTime = this._clock.getTime(now);
    this._isPlaying = false;
    this._pageSuspended = false;
    this._syncBackgroundReadGate();
    this._cancelRaf();
    this._stopLoadProgressPolling();
    void this._closePlaybackCursor();
    this._emitState();
  }

  startDataQualityScan(): void {
    void (async () => {
      try {
        await this._source.startDataQualityScan();
        await this._refreshLoadProgress();
      } catch (err) {
        console.warn("IterablePlayer: startDataQualityScan failed", err);
      }
    })();
  }

  seek(time: Time): void {
    void this._seekAsync(time);
  }

  private async _seekAsync(time: Time): Promise<void> {
    const seekTime = this._clampToRange(time);
    const now = performance.now();
    this._cancelRaf();
    this._currentTime = seekTime;
    const epoch = this._advancePlaybackEpoch({ clearDeliveredHistory: true });
    this._clock.seek(seekTime, now);
    this._lastTickWallMs = now;
    this._notifyTimeSubscribers(seekTime);
    this._lastPipelineEmitMs = 0;
    // A paused seek reads only the frame at the new time; read-ahead belongs to playback.
    if (this._isPlaying) void this._preparePlaybackBuffer();
    this._emitState();

    try {
      await this._closePlaybackCursor();
      if (!this._isPlaybackEpochCurrent(epoch)) {
        return;
      }
      const topics = this._currentTopics();
      if (topics.length > 0) {
        // User-timing entries (click to frames delivered, click to everything delivered) for budgets and tests.
        await this._backfillTopics(epoch, seekTime, topics, () => {
          performance.measure("rosview:seek:frames", { start: now });
        });
        if (!this._isPlaybackEpochCurrent(epoch)) {
          return;
        }
        performance.measure("rosview:seek", { start: now });
      }
    } catch (err) {
      if (this._isPlaybackEpochCurrent(epoch)) {
        console.warn("IterablePlayer: seek failed", err);
      }
    } finally {
      if (this._isPlaybackEpochCurrent(epoch)) {
        if (this._isPlaying) {
          // No tick ran while the frame at the seek time was read (a slow link, or a network that
          // dropped meanwhile): playback goes on from there, not as far ahead as that took.
          const resumedAt = performance.now();
          this._clock.seek(this._currentTime, resumedAt);
          this._lastTickWallMs = resumedAt;
        }
        this._lastPipelineEmitMs = 0;
        this._emitState();
        this._scheduleNextTick();
      }
    }
  }

  stepBy(deltaMs: number): void {
    const next = addMs(this._currentTime, deltaMs);
    void this._seekAsync(next);
  }

  stepMessage(direction: -1 | 1): void {
    void this._stepMessageAsync(direction);
  }

  private async _stepMessageAsync(direction: -1 | 1): Promise<void> {
    const epoch = this._advancePlaybackEpoch();
    const referenceTime = this._currentTime;
    const topics = this._currentTopics();
    this._cancelRaf();
    if (topics.length === 0) {
      this._scheduleNextTick();
      return;
    }
    try {
      const msg = await this._source.getAdjacentMessage({
        time: referenceTime,
        topics,
        direction: direction === 1 ? "next" : "prev",
      });
      if (!this._isPlaybackEpochCurrent(epoch)) return;
      if (!msg) return;
      await this._closePlaybackCursor();
      if (!this._isPlaybackEpochCurrent(epoch)) return;
      this._currentTime = this._clampToRange(msg.receiveTime);
      this._clock.seek(this._currentTime, performance.now());
      this._pacer.resetEpoch(toNano(this._currentTime), { clearDeliveredHistory: true });
      // Announce the new time before delivering frames, as seek does: panels
      // clear on a rewind, and frames delivered first would be wiped.
      this._notifyTimeSubscribers(this._currentTime);
      // Refresh every subscribed topic at the new time, not only the topic of
      // the adjacent message, so a step back leaves no panel empty.
      let backfill: MessageEvent[] = [];
      try {
        backfill = await this._withSourceTimeout(
          this._source.getBackfillMessages({ time: this._currentTime, topics }),
          "playback backfill timed out",
        );
        this._noteSourceSuccess();
      } catch (err) {
        // Still show the stepped message; other panels refresh on the next step or play.
        console.warn("IterablePlayer: stepMessage backfill failed", err);
      }
      if (!this._isPlaybackEpochCurrent(epoch)) return;
      const hasSteppedMessage = backfill.some(
        (event) => event.topic === msg.topic && toNano(event.receiveTime) === toNano(msg.receiveTime),
      );
      this._distributeMessages(hasSteppedMessage ? backfill : [...backfill, msg], this._currentTime);
      this._lastPipelineEmitMs = 0;
      this._emitState();
      this._scheduleNextTick();
    } catch (err) {
      console.warn("IterablePlayer: stepMessage failed", err);
    } finally {
      if (this._isPlaybackEpochCurrent(epoch)) {
        this._scheduleNextTick();
      }
    }
  }

  setSpeed(speed: number): void {
    this._speed = Math.min(MAX_PLAYBACK_SPEED, Math.max(0.1, speed));
    this._clock.setSpeed(this._speed, performance.now());
    this._emitState();
  }

  setSamplingFps(fps: number): void {
    const clamped = Math.max(1, Math.min(MAX_SAMPLING_FPS, Math.round(fps)));
    this._samplingFps = clamped;
    this._state.progress = {
      ...this._state.progress,
      samplingFps: this._samplingFps,
    };
    this._emitState();
  }

  getSamplingFps(): number {
    return this._samplingFps;
  }

  setLooping(looping: boolean): void {
    this._isLooping = looping;
    this._emitState();
  }

  close(): void {
    this._unsubscribeConnection?.();
    this._unsubscribeConnection = undefined;
    this._playWhenReady = false;
    this._advancePlaybackEpoch();
    this._clock.pause(performance.now());
    this._isPlaying = false;
    this._pageSuspended = false;
    this._syncBackgroundReadGate();
    this._cancelRaf();
    this._detachPageLifecycleListeners();
    this._stopLoadProgressPolling();
    void this._closePlaybackCursor();
    this._source.terminate();
    this._state.presence = "closed";
    this._state.progress = {};
    this._state.activeData = undefined;
    this._initialization = undefined;
    this._clock = new PlaybackClock();
    this._pacer.resetEpoch(0n, { clearDeliveredHistory: true });
    this._highFrequencyConsumersById.clear();
    this._highFrequencyConsumersByTopic.clear();
    this._emitState();
  }

  private _cancelRaf(): void {
    if (this._rafId != undefined) {
      cancelAnimationFrame(this._rafId);
      this._rafId = undefined;
    }
  }

  private _advancePlaybackEpoch(options: { clearDeliveredHistory?: boolean } = {}): number {
    this._playbackEpoch += 1;
    this._prefetchRequestId += 1;
    this._prefetchPromise = undefined;
    this._prefetchStartedAtMs = undefined;
    this._immediateRefillCount = 0;
    this._shouldRefillImmediately = false;
    this._hasStarvedSibling = false;
    this._prefetchedMessages = [];
    this._emptyBatchStreak = 0;
    this._pacer.resetEpoch(toNano(this._currentTime), options);
    this._setBuffering(false);
    this._syncBackgroundReadGate();
    return this._playbackEpoch;
  }

  private _isPlaybackEpochCurrent(epoch: number): boolean {
    return epoch === this._playbackEpoch && this._state.presence !== "closed";
  }

  private _enqueuePlaybackCursorClose(cursor: IMessageCursor<unknown>): Promise<void> {
    if (cursor === this._cursor) {
      this._cursor = undefined;
    }
    this._playbackCursorCloseGate = this._playbackCursorCloseGate.then(async () => {
      try {
        await withTimeout(cursor.end(), this._cursorCloseTimeoutMs, "playback cursor close timed out");
      } catch (err) {
        console.warn("IterablePlayer: playback cursor close failed", err);
      }
    });
    return this._playbackCursorCloseGate;
  }

  private async _closePlaybackCursor(): Promise<void> {
    const pendingCreation = this._playbackCursorCreationPromise;
    if (pendingCreation) {
      try {
        await withTimeout(pendingCreation, this._rpcTimeoutMs, "playback cursor creation timed out");
      } catch {
        // Cursor creation errors are reported by the owning prefetch request.
      }
    }
    const cursor = this._cursor;
    if (!cursor) {
      await this._playbackCursorCloseGate;
      return;
    }
    await this._enqueuePlaybackCursorClose(cursor);
  }

  private _scheduleNextTick(): void {
    this._cancelRaf();
    if (this._isPlaying && !this._pageSuspended) {
      this._rafId = requestAnimationFrame(this._tickLoop);
    }
  }

  private _notifyTimeSubscribers(time: Time): void {
    for (const cb of this._timeSubscribers) {
      try {
        cb(time);
      } catch (err) {
        console.warn("IterablePlayer: current-time subscriber failed", err);
      }
    }
  }

  /**
   * Replace activeData only when slow metadata changes.
   *
   * Playback time itself is high-frequency and is delivered through
   * subscribeCurrentTime/getCurrentTime. Keeping it out of the periodic pipeline
   * emit prevents every useMessagePipeline selector from waking during playback.
   */
  private _syncActiveDataSlice(options: { includeCurrentTime?: boolean } = {}): boolean {
    const cur = this._state.activeData;
    if (!cur) return false;
    const nextCurrentTime = options.includeCurrentTime === true ? this._currentTime : cur.currentTime;
    const unchanged =
      isSameTime(cur.currentTime, nextCurrentTime) &&
      cur.isPlaying === this._isPlaying &&
      cur.isLooping === this._isLooping &&
      cur.speed === this._speed;
    if (unchanged) {
      return false;
    }
    this._state.activeData = {
      ...cur,
      currentTime: nextCurrentTime,
      isPlaying: this._isPlaying,
      isLooping: this._isLooping,
      speed: this._speed,
    };
    return true;
  }

  private _maybeEmitPipelineState(): void {
    const now = performance.now();
    if (now - this._lastPipelineEmitMs < PIPELINE_EMIT_INTERVAL_MS) return;
    this._lastPipelineEmitMs = now;
    if (this._syncActiveDataSlice({ includeCurrentTime: false })) {
      useMessagePipelineStore.getState().setPlayerState(this._state);
    }
  }

  private _emitState() {
    this._syncActiveDataSlice({ includeCurrentTime: true });

    if (this._listener) {
      try {
        this._listener(this._state);
      } catch (err) {
        console.warn("IterablePlayer: player listener failed", err);
      }
    }
    useMessagePipelineStore.getState().setPlayerState(this._state);
  }

  private _distributeMessages(
    messages: MessageEvent[],
    referenceTime?: Time,
    options?: { enforceMonotonic?: boolean; dropEqual?: boolean; exemptOrdered?: boolean },
  ) {
    if (messages.length === 0) return;
    if (options?.enforceMonotonic) {
      messages = this._pacer.filterMonotonic(messages, {
        dropEqual: options.dropEqual,
        exemptTopic: options.exemptOrdered ? (topic) => this._isOrderedHighFrequencyTopic(topic) : undefined,
      });
      if (messages.length === 0) return;
    }
    const startedAt = this._debugEnabled ? performance.now() : 0;
    const messagesForSubscribers: MessageEvent[] = [];
    const latestMessagesForHighFrequencyConsumers = new Map<string, MessageEvent>();
    const batchesForHighFrequencyConsumers = new Map<string, MessageEvent[]>();
    const topicsWithSubscribers = new Set<string>();

    if (this._topicReadErrors.size > 0) this._clearTopicReadErrors(new Set(messages.map((m) => m.topic)));
    this._pacer.recordDelivered(messages);
    for (const msg of messages) {
      const subscriberIds = this._subscriberIdsByTopic.get(msg.topic);
      if (subscriberIds && subscriberIds.length > 0) {
        messagesForSubscribers.push(msg);
        topicsWithSubscribers.add(msg.topic);
      }
      if (this._highFrequencyConsumersByTopic.has(msg.topic)) {
        latestMessagesForHighFrequencyConsumers.set(msg.topic, msg);
        const consumers = this._highFrequencyConsumersByTopic.get(msg.topic);
        if (consumers?.some((consumer) => consumer.mode === "all")) {
          const topicBatch = batchesForHighFrequencyConsumers.get(msg.topic) ?? [];
          topicBatch.push(msg);
          batchesForHighFrequencyConsumers.set(msg.topic, topicBatch);
        }
      }
    }

    // High-frequency lanes (video/3D) only need the latest frame per topic. Run
    // them before the full subscriber batch so a large normal batch cannot hold
    // the latest visual frame behind avoidable deserialization work.
    this._dispatchHighFrequencyMessages(
      latestMessagesForHighFrequencyConsumers,
      batchesForHighFrequencyConsumers,
      topicsWithSubscribers,
    );

    const resolvedMessages =
      messagesForSubscribers.length > 0
        ? this._source.resolveMessageBatch(messagesForSubscribers)
        : [];
    const messagesBySubscriber = new Map<string, MessageEvent[]>();
    const lastMessages = new Map<string, MessageEvent>();

    for (const msg of resolvedMessages) {
      const subscriberIds = this._subscriberIdsByTopic.get(msg.topic);
      if (subscriberIds && subscriberIds.length > 0) {
        lastMessages.set(msg.topic, msg);
        for (const subscriberId of subscriberIds) {
          if (!messagesBySubscriber.has(subscriberId)) {
            messagesBySubscriber.set(subscriberId, []);
          }
          messagesBySubscriber.get(subscriberId)!.push(msg);
        }
      }
    }

    messageBus.update(messagesBySubscriber, lastMessages);
    if (this._debugEnabled) {
      const elapsedMs = performance.now() - startedAt;
      if (elapsedMs >= SLOW_DISTRIBUTION_MS) {
        console.debug("[Playback] slow distribute " + JSON.stringify({
          elapsedMs,
          inputCount: messages.length,
          subscriberMessageCount: messagesForSubscribers.length,
          resolvedMessageCount: resolvedMessages.length,
          highFrequencyTopicCount: latestMessagesForHighFrequencyConsumers.size,
          highFrequencyBatchTopicCount: batchesForHighFrequencyConsumers.size,
          referenceTime,
        }));
      }
    }
    if (this._debugEnabled) {
      console.debug("[Playback] distribute " + JSON.stringify({
        messageCount: resolvedMessages.length,
        topicCount: lastMessages.size,
        highFrequencyTopicCount: latestMessagesForHighFrequencyConsumers.size,
        highFrequencyBatchTopicCount: batchesForHighFrequencyConsumers.size,
        referenceTime,
      }));
    }
  }

  private _dispatchHighFrequencyMessages(
    latestMessagesForHighFrequencyConsumers: Map<string, MessageEvent>,
    batchesForHighFrequencyConsumers: Map<string, MessageEvent[]>,
    topicsWithSubscribers: Set<string>,
  ): void {
    for (const [topic, latestMessage] of latestMessagesForHighFrequencyConsumers) {
      const consumers = this._highFrequencyConsumersByTopic.get(topic);
      if (!consumers) {
        continue;
      }
      const copyPayload = topicsWithSubscribers.has(topic) || consumers.length > 1;
      const topicBatch = batchesForHighFrequencyConsumers.get(topic);
      const sharedHighFrequencyMessage = copyPayload
        ? undefined
        : this._source.resolveMessageForHighFrequencyLane(latestMessage, {
            preferSharedView: true,
            copyPayload: false,
          });
      const sharedHighFrequencyBatch =
        !copyPayload && topicBatch
          ? topicBatch.map((message) =>
              this._source.resolveMessageForHighFrequencyLane(message, {
                preferSharedView: true,
                copyPayload: false,
              }),
            )
          : undefined;
      for (const consumer of consumers) {
        try {
          if (consumer.mode === "all" && consumer.onMessageBatch) {
            const highFrequencyBatch =
              sharedHighFrequencyBatch ??
              (topicBatch ?? [latestMessage]).map((message) =>
                this._source.resolveMessageForHighFrequencyLane(message, {
                  preferSharedView: false,
                  copyPayload: true,
                }),
              );
            consumer.onMessageBatch(highFrequencyBatch);
            continue;
          }
          const highFrequencyMessage =
            sharedHighFrequencyMessage ??
            this._source.resolveMessageForHighFrequencyLane(latestMessage, {
              preferSharedView: false,
              copyPayload: true,
            });
          consumer.onLatestMessage?.(highFrequencyMessage);
        } catch (error) {
          console.error('IterablePlayer: high-frequency consumer failed', error);
        }
      }
    }
  }

  private _tickLoop = (): void => {
    void this._tickAsync();
  };

  private _handleVisibilityChange = (): void => {
    if (typeof document === "undefined") return;
    if (document.hidden) {
      this._suspendForPageLifecycle();
    } else {
      this._resumeFromPageLifecycle();
    }
  };

  private _handlePageHide = (): void => {
    this._suspendForPageLifecycle();
  };

  private _handlePageShow = (): void => {
    if (typeof document !== "undefined" && document.hidden) return;
    this._resumeFromPageLifecycle();
  };

  private _attachPageLifecycleListeners(): void {
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this._handleVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", this._handlePageHide);
      window.addEventListener("pageshow", this._handlePageShow);
    }
  }

  private _detachPageLifecycleListeners(): void {
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this._handleVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("pagehide", this._handlePageHide);
      window.removeEventListener("pageshow", this._handlePageShow);
    }
  }

  private _suspendForPageLifecycle(): void {
    if (!this._isPlaying || this._pageSuspended) return;
    const now = performance.now();
    this._clock.suspend(now);
    this._currentTime = this._clock.getTime(now);
    this._lastTickWallMs = now;
    this._pageSuspended = true;
    this._syncBackgroundReadGate();
    this._cancelRaf();
    this._notifyTimeSubscribers(this._currentTime);
    this._maybeEmitPipelineState();
  }

  private _resumeFromPageLifecycle(): void {
    if (!this._isPlaying || !this._pageSuspended) return;
    const now = performance.now();
    this._clock.resume(now);
    this._lastTickWallMs = now;
    this._pageSuspended = false;
    this._syncBackgroundReadGate();
    this._scheduleNextTick();
  }

  private async _tickAsync(): Promise<void> {
    if (!this._isPlaying || this._pageSuspended) return;
    try {
      this._immediateRefillCount = 0;
      const now = performance.now();
      if (this._connection?.reconnecting) {
        // The network is gone: playback waits at the playhead (the frames it would show cannot be
        // read) and goes on from there once the network is back, instead of running on without them.
        this._setBuffering(true);
        this._clock.seek(this._currentTime, now);
        this._lastTickWallMs = now;
        return;
      }

      // Check buffering before the sampling-FPS RAF gate without mutating pacing
      // or fast-forward catch-up state, so stalls engage promptly at 500 ms.
      const preCheckCurrentNs = toNano(this._currentTime);
      if (
        this._pacer.shouldBufferNow({
          nowMs: now,
          currentTimeNs: preCheckCurrentNs,
          prefetchedCount: this._prefetchedMessages.length,
          prefetchStartedAtMs: this._prefetchStartedAtMs,
        })
      ) {
        this._setBuffering(true);
        this._clock.seek(this._currentTime, now);
        this._ensurePlaybackPrefetch(this._playbackEpoch, this._currentTime, 1);
        return;
      }
      if (this._isBuffering) {
        this._setBuffering(false);
        this._clock.seek(this._currentTime, now);
      }

      const tickDurationMs = Math.max(0, 1000 / this._samplingFps - RAF_TICK_TOLERANCE_MS);
      if (now - this._lastTickWallMs < tickDurationMs) {
        return;
      }

      const epoch = this._playbackEpoch;
      this._lastTickWallMs = now;
      const recordingEndNs = this._initialization ? toNano(this._initialization.end) : undefined;
      const currentNs = toNano(this._currentTime);
      const proposedNextTime = this._clampToRange(this._clock.getTime(now));
      const proposedNextNs = toNano(proposedNextTime);

      const decision = this._pacer.evaluateTick({
        nowMs: now,
        currentTimeNs: currentNs,
        proposedNextTimeNs: proposedNextNs,
        speed: this._speed,
        hasOrderedConsumers: this._hasOrderedConsumers(),
        prefetchedCount: this._prefetchedMessages.length,
        prefetchStartedAtMs: this._prefetchStartedAtMs,
        recordingEndNs,
      });
      this._syncBackgroundReadGate();

      if (decision.action === 'buffer') {
        this._setBuffering(true);
        this._clock.seek(this._currentTime, now);
        this._ensurePlaybackPrefetch(epoch, this._currentTime, 1);
        return;
      }

      const nextTime = fromNano(decision.nextTimeNs);
      const nextNs = decision.nextTimeNs;

      if (decision.action === 'pace') {
        if (nextNs > currentNs) {
          this._currentTime = nextTime;
          this._notifyTimeSubscribers(this._currentTime);
        }
        this._clock.seek(this._currentTime, now);
        this._drainPrefetchedMessages(this._currentTime);
        this._ensurePlaybackPrefetch(epoch, this._currentTime, Math.max(1, 1000 / this._samplingFps));
        this._maybeEmitPipelineState();
        return;
      }

      if (decision.action === 'catchup') {
        this._currentTime = nextTime;
        this._clock.seek(this._currentTime, now);
        this._drainPrefetchedMessages(this._currentTime);
        this._notifyTimeSubscribers(this._currentTime);
        await this._rebuildPlaybackCursorForward(epoch, this._currentTime);
        this._maybeEmitPipelineState();
        return;
      }

      if (nextNs <= currentNs) {
        this._ensurePlaybackPrefetch(epoch, this._currentTime, Math.max(1, 1000 / this._samplingFps));
        return;
      }
      const batchDurationMs = Math.max(1, Number(nextNs - currentNs) / 1e6);
      this._currentTime = nextTime;
      this._drainPrefetchedMessages(this._currentTime);
      this._scheduleUnseenTopicsInitialFill(epoch);

      if (this._initialization && toNano(this._currentTime) >= toNano(this._initialization.end)) {
        if (this._isLooping) {
          this._currentTime = this._initialization.start;
          const loopEpoch = this._advancePlaybackEpoch({ clearDeliveredHistory: true });
          this._clock.seek(this._currentTime, performance.now());
          await this._closePlaybackCursor();
          if (!this._isPlaybackEpochCurrent(loopEpoch)) {
            return;
          }
          // Match seek: notify rewind first so H264 panels can reset/wait for IDR
          // before backfill or live frames arrive after configure().
          this._notifyTimeSubscribers(this._currentTime);
          const topics = this._currentTopics();
          if (topics.length > 0) {
            const messages = await this._withSourceTimeout(
              this._source.getBackfillMessages({ time: this._currentTime, topics }),
              "playback backfill timed out",
            );
            if (!this._isPlaybackEpochCurrent(loopEpoch)) {
              return;
            }
            this._distributeMessages(messages, this._currentTime);
          }
          this._emitState();
          return;
        }
        this._currentTime = this._initialization.end;
        this._clock.seek(this._currentTime, performance.now());
        this.pause();
        this._notifyTimeSubscribers(this._currentTime);
        return;
      }

      this._ensurePlaybackPrefetch(epoch, nextTime, batchDurationMs);
      this._notifyTimeSubscribers(this._currentTime);
      this._maybeEmitPipelineState();
    } catch (err) {
      console.warn("IterablePlayer: playback tick failed", err);
      this._noteSourceFailure(err);
    } finally {
      if (this._isPlaying && !this._pageSuspended) {
        this._scheduleNextTick();
      }
    }
  }

  private async _rebuildPlaybackCursorForward(epoch: number, targetTime: Time): Promise<void> {
    if (!this._isPlaybackEpochCurrent(epoch)) return;
    this._prefetchRequestId += 1;
    this._prefetchPromise = undefined;
    this._prefetchStartedAtMs = undefined;
    this._immediateRefillCount = 0;
    this._shouldRefillImmediately = false;
    this._hasStarvedSibling = false;
    this._prefetchedMessages = [];
    this._emptyBatchStreak = 0;
    this._cursorRebuildCount += 1;
    this._syncBackgroundReadGate();
    await this._closePlaybackCursor();
    if (!this._isPlaybackEpochCurrent(epoch)) return;
    // Re-anchor clock after cursor teardown so slow closes at 4x-10x do not cause a leap.
    const resumedAt = performance.now();
    this._clock.seek(this._currentTime, resumedAt);
    this._lastTickWallMs = resumedAt;
    void this._preparePlaybackBuffer();
    this._ensurePlaybackPrefetch(epoch, targetTime, Math.max(1, 1000 / this._samplingFps));
  }

  private _ensurePlaybackPrefetch(epoch: number, nextTime: Time, batchDurationMs: number): void {
    const bufferFull = this._prefetchedMessages.length >= PLAYBACK_PREFETCH_MAX_MESSAGES;
    const mustPollSlowSibling = this._hasStarvedSibling || this._isBuffering || this._pacer.pacing;
    if (
      this._prefetchPromise ||
      this._pacer.cursorExhausted ||
      (bufferFull && !mustPollSlowSibling) ||
      this._currentTopics().length === 0
    ) {
      return;
    }
    const requestId = ++this._prefetchRequestId;
    const speedScale = Math.max(1, this._speed);
    // Do not expand lookahead via _emptyBatchStreak while buffering/pacing or holding on a
    // starved sibling (prevents a fast sibling in a combined session from filling the buffer).
    const streakScale = mustPollSlowSibling ? 1 : Math.min(4, Math.max(1, this._emptyBatchStreak + 1));
    const lookaheadMs = Math.round(PLAYBACK_PREFETCH_AHEAD_MS * speedScale * streakScale);
    // When the main-thread buffer is already full while polling a slow/starved sibling, clamp
    // endTime to the current playhead so fast siblings (already past playhead) return `ahead`
    // without adding more buffered messages while the lagging sibling catches up.
    const endTime = bufferFull ? nextTime : this._clampToRange(addMs(nextTime, lookaheadMs));
    const durationMs = bufferFull ? batchDurationMs : batchDurationMs + lookaheadMs;
    this._prefetchStartedAtMs = performance.now();
    const promise = this._prefetchPlaybackBatch(epoch, requestId, endTime, durationMs);
    this._prefetchPromise = promise;
    this._syncBackgroundReadGate();
    void promise.finally(() => {
      if (this._prefetchRequestId !== requestId) {
        return;
      }
      const refillNow =
        this._shouldRefillImmediately &&
        this._isPlaying &&
        !this._pageSuspended &&
        this._immediateRefillCount < PLAYBACK_MAX_IMMEDIATE_REFILLS &&
        this._prefetchedMessages.length < PLAYBACK_PREFETCH_LOW_WATER;
      this._shouldRefillImmediately = false;
      this._prefetchPromise = undefined;
      this._prefetchStartedAtMs = undefined;
      this._syncBackgroundReadGate();
      if (refillNow) {
        this._immediateRefillCount += 1;
        this._ensurePlaybackPrefetch(epoch, this._currentTime, Math.max(1, 1000 / this._samplingFps));
        return;
      }
      this._scheduleNextTick();
    });
  }

  private async _prefetchPlaybackBatch(
    epoch: number,
    requestId: number,
    endTime: Time,
    durationMs: number,
  ): Promise<void> {
    try {
      if (!this._cursor) {
        const pendingCreation = this._playbackCursorCreationPromise;
        if (pendingCreation) {
          try {
            await pendingCreation;
          } catch {
            // The request that created it reports the error.
          }
        }
        await this._playbackCursorCloseGate;
        if (!this._isPlaybackEpochCurrent(epoch) || this._prefetchRequestId !== requestId) {
          return;
        }
        if (!this._cursor) {
          const cursorStartTime = this._currentTime;
          const creationPromise = this._source.getMessageCursor({
            startTime: cursorStartTime,
            topics: this._currentTopics(),
            latestOnlyTopics: this._latestOnlyHighFrequencyTopics(),
          });
          this._playbackCursorCreationPromise = creationPromise;
          let cursor: IMessageCursor<unknown>;
          try {
            cursor = await this._withSourceTimeout(
              creationPromise,
              "playback cursor creation timed out",
              (lateCursor) => {
                void this._enqueuePlaybackCursorClose(lateCursor);
              },
            );
          } finally {
            if (this._playbackCursorCreationPromise === creationPromise) {
              this._playbackCursorCreationPromise = undefined;
            }
          }
          if (
            !this._isPlaybackEpochCurrent(epoch) ||
            this._prefetchRequestId !== requestId ||
            toNano(this._currentTime) < toNano(cursorStartTime)
          ) {
            await this._enqueuePlaybackCursorClose(cursor);
            return;
          }
          this._cursor = cursor;
        }
      }

      const cursor = this._cursor;
      const remainingCapacity = PLAYBACK_PREFETCH_MAX_MESSAGES - this._prefetchedMessages.length;
      // When polling a slow/starved sibling while the buffer is full, `endTime` is clamped to
      // `nextTime` so returned messages drain immediately without growing `_prefetchedMessages`.
      const capacity = remainingCapacity > 0 ? remainingCapacity : 256;
      const batchOptions = {
        endTime,
        maxMessages: capacity,
      };
      const onLateBatchError = (err: Error): void => {
        if (this._isPlaybackEpochCurrent(epoch) && cursor === this._cursor) this._noteSourceFailure(err);
        else if (this._playbackProblemIsTimeout) this._noteSourceFailure(err);
      };
      let messages: MessageEvent[];
      let batchStatus: CursorBatchResult["status"] | "unknown_empty";
      let readThroughTime: Time | undefined;
      let batchTruncated = false;
      let batchHasStarvedChild = false;
      if (typeof cursor.nextBatchWithStatus === "function") {
        const result = await this._withSourceTimeout(
          cursor.nextBatchWithStatus(durationMs, batchOptions),
          "playback nextBatch timed out",
          undefined,
          onLateBatchError,
        );
        messages = result.messages;
        batchStatus = result.status;
        readThroughTime = result.readThroughTime;
        batchTruncated = result.truncated === true;
        batchHasStarvedChild = result.hasStarvedChild === true;
      } else {
        messages = await this._withSourceTimeout(
          cursor.nextBatch(durationMs, batchOptions),
          "playback nextBatch timed out",
          undefined,
          onLateBatchError,
        );
        batchStatus = messages.length > 0 ? "data" : "unknown_empty";
      }
      if (
        !this._isPlaybackEpochCurrent(epoch) ||
        this._prefetchRequestId !== requestId ||
        cursor !== this._cursor
      ) {
        return;
      }
      const nowMs = performance.now();
      const recordingEndNs = this._initialization ? toNano(this._initialization.end) : undefined;
      this._hasStarvedSibling = batchHasStarvedChild;
      if (messages.length === 0) {
        this._pacer.onCursorFeedback({
          status: batchStatus,
          nowMs,
          readThroughNs: readThroughTime ? toNano(readThroughTime) : undefined,
          recordingEndNs,
          hasStarvedChild: batchHasStarvedChild,
        });
        if (batchStatus === "ahead" || batchStatus === "exhausted") {
          this._emptyBatchStreak = 0;
          if (this._isBuffering) {
            this._setBuffering(false);
            this._clock.seek(this._currentTime, nowMs);
          }
          this._syncBackgroundReadGate();
        } else {
          this._recordEmptyBatch();
        }
        return;
      }

      let maxMessageNs = toNano(messages[0].receiveTime);
      for (let i = 1; i < messages.length; i++) {
        const msgNs = toNano(messages[i].receiveTime);
        if (msgNs > maxMessageNs) maxMessageNs = msgNs;
      }
      this._pacer.onCursorFeedback({
        status: "data",
        nowMs,
        maxMessageNs,
        readThroughNs: readThroughTime ? toNano(readThroughTime) : undefined,
        recordingEndNs,
        hasStarvedChild: batchHasStarvedChild,
      });
      this._emptyBatchStreak = 0;
      this._prefetchedMessages.push(...messages);
      this._prefetchedMessages.sort(compareMessagesByReceiveTime);
      this._drainPrefetchedMessages(this._currentTime);
      this._shouldRefillImmediately =
        batchTruncated && !batchHasStarvedChild && this._prefetchedMessages.length < PLAYBACK_PREFETCH_LOW_WATER;
      this._noteSourceSuccess();
      if (this._isBuffering && !batchHasStarvedChild) {
        this._setBuffering(false);
        this._clock.seek(this._currentTime, nowMs);
      }
      this._syncBackgroundReadGate();
      if (this._debugEnabled) {
        console.debug("[Playback] nextBatch " + JSON.stringify({
          durationMs,
          count: messages.length,
          status: batchStatus,
          currentTime: this._currentTime,
          bufferedMessages: this._prefetchedMessages.length,
        }));
      }
    } catch (err) {
      if (this._isPlaybackEpochCurrent(epoch) && this._prefetchRequestId === requestId) {
        console.error("Failed to fetch messages", err);
        this._noteSourceFailure(err);
      }
    }
  }

  private _drainPrefetchedMessages(time: Time): void {
    if (this._prefetchedMessages.length === 0) {
      return;
    }
    const timeNs = toNano(time);
    let count = 0;
    while (
      count < this._prefetchedMessages.length &&
      toNano(this._prefetchedMessages[count].receiveTime) <= timeNs
    ) {
      count += 1;
    }
    if (count === 0) {
      return;
    }
    this._distributeMessages(this._prefetchedMessages.splice(0, count), undefined, {
      enforceMonotonic: true,
      exemptOrdered: true,
    });
    this._syncBackgroundReadGate();
  }

  private async _withSourceTimeout<T>(
    promise: Promise<T>,
    message: string,
    onLateValue?: (value: T) => void,
    onLateError?: (error: Error) => void,
  ): Promise<T> {
    // A read that waits for the network is explained: its deadline starts again once it is back.
    return withTimeout(promise, this._rpcTimeoutMs, message, onLateValue, onLateError, {
      holdWhile: () => this._connection?.reconnecting === true,
    });
  }

  private _noteSourceSuccess(): void {
    this._sourceFailureCount = 0;
  }

  private _noteSourceFailure(error: unknown): void {
    if (error instanceof Error && error.name === "AbortError") {
      return;
    }
    if (!isTimeoutError(error)) {
      // A real error from the source (for example a stalled or refused read) is the answer:
      // shown as it is, also when it replaces an earlier timeout.
      this._failPlayback(error instanceof Error ? error.message : String(error), false, readErrorKind(error));
      return;
    }
    this._sourceFailureCount += 1;
    if (this._sourceFailureCount < this._sourceFailureThreshold) {
      return;
    }
    this._failPlayback(
      `Reading the recording timed out: no answer within ${Math.round(this._rpcTimeoutMs / 1000)} s (${error.message}).`,
      true,
    );
  }

  private _failPlayback(message: string, timeout = false, kind?: ReadErrorKind): void {
    this._setBuffering(false);
    this._setPlaybackProblem({ severity: "error", message }, kind);
    // A timeout is a guess; the real error of the read it gave up on may still arrive and replace it.
    this._playbackProblemIsTimeout = timeout;
    if (this._isPlaying) this.pause();
    else this._emitState();
  }

  private _setPlaybackProblem(problem: PlayerProblem | undefined, kind?: ReadErrorKind): void {
    this._playbackProblems = problem ? [problem] : [];
    this._state.progress = {
      ...this._state.progress,
      playbackError: problem?.message,
      playbackErrorKind: problem ? kind : undefined,
    };
    this._syncProblems();
  }

  private async _preparePlaybackBuffer(): Promise<void> {
    if (this._state.presence !== "ready") {
      return;
    }
    if (this._preparePlaybackBufferInFlight) {
      this._preparePlaybackBufferQueued = true;
      return;
    }
    this._preparePlaybackBufferInFlight = true;
    this._preparePlaybackBufferQueued = false;
    try {
      if (typeof this._source.preparePlaybackBuffer !== "function") {
        return;
      }
      await this._source.preparePlaybackBuffer({
        time: this._currentTime,
        topics: this._currentTopics(),
        minAheadMs: PLAYBACK_BUFFER_PREPARE_AHEAD_MS,
      });
    } catch (err) {
      console.warn("IterablePlayer: preparePlaybackBuffer failed", err);
    } finally {
      this._preparePlaybackBufferInFlight = false;
      if (this._preparePlaybackBufferQueued && this._state.presence === "ready") {
        void this._preparePlaybackBuffer();
      }
    }
  }

  private _setBuffering(buffering: boolean): void {
    if (this._isBuffering === buffering) {
      return;
    }
    this._isBuffering = buffering;
    this._syncBackgroundReadGate();
    this._state.progress = {
      ...this._state.progress,
      buffering,
    };
    if (this._state.presence === "ready") {
      this._emitState();
    }
  }

  private _clampToRange(time: Time): Time {
    if (!this._initialization) return time;
    const t = toNano(time);
    const start = toNano(this._initialization.start);
    const end = toNano(this._initialization.end);
    if (t < start) return this._initialization.start;
    if (t > end) return this._initialization.end;
    return time;
  }

  private _applyInitProgress(progress: SourceInitProgress): void {
    if (this._state.presence !== "initializing") {
      return;
    }
    const percent =
      progress.totalBytes > 0
        ? Math.min(100, (progress.loadedBytes / progress.totalBytes) * 100)
        : undefined;
    this._state.progress = {
      ...this._state.progress,
      initPhase: progress.phase,
      loadedBytes: progress.loadedBytes,
      totalBytes: progress.totalBytes,
      transferredBytes: progress.transferredBytes,
      percent,
    };
    this._emitState();
  }

  private _startLoadProgressPolling(): void {
    this._stopLoadProgressPolling();
    this._loadProgressPollId = globalThis.setInterval(() => {
      void this._refreshLoadProgress();
    }, LOAD_PROGRESS_POLL_INTERVAL_MS);
  }

  private _stopLoadProgressPolling(): void {
    if (this._loadProgressPollId != undefined) {
      globalThis.clearInterval(this._loadProgressPollId);
      this._loadProgressPollId = undefined;
    }
  }

  private async _refreshLoadProgress(): Promise<void> {
    if (this._state.presence !== "ready" || this._loadProgressRefreshInFlight) return;
    this._loadProgressRefreshInFlight = true;
    try {
      const progress = await this._source.getLoadProgress();
      const now = performance.now();
      const shouldRefreshTransport =
        this._state.progress.transportMode == null ||
        now - this._lastTransportDiagnosticsMs >= TRANSPORT_DIAGNOSTICS_POLL_INTERVAL_MS;
      let transportMode = this._state.progress.transportMode;
      let transportFallbackReason = this._state.progress.transportFallbackReason;
      let crossOriginIsolated = this._state.progress.crossOriginIsolated;
      let binaryPayloadThresholdBytes = this._state.progress.binaryPayloadThresholdBytes;
      let sharedPayloadRing = this._state.progress.sharedPayloadRing;
      let droppedPayloads = this._state.progress.droppedPayloads;
      let stalePayloadRefs = this._state.progress.stalePayloadRefs;
      if (shouldRefreshTransport) {
        const transport = await this._source.getTransportDiagnostics();
        transportMode = transport.mode;
        transportFallbackReason = transport.fallbackReason;
        crossOriginIsolated = transport.crossOriginIsolated;
        binaryPayloadThresholdBytes = transport.binaryPayloadThresholdBytes;
        sharedPayloadRing = transport.sharedPayloadRing;
        droppedPayloads = transport.droppedPayloads;
        stalePayloadRefs = transport.stalePayloadRefs;
        this._lastTransportDiagnosticsMs = now;
      }
      const dataQualityReport = await this._source.getDataQualityReport?.();
      const nextProgress = {
        percent: progress.percent,
        downloadedByteRanges: progress.downloadedByteRanges,
        parsedMessageRanges: progress.parsedMessageRanges,
        totalBytes: progress.totalBytes,
        transportMode,
        transportFallbackReason,
        crossOriginIsolated,
        binaryPayloadThresholdBytes,
        sharedPayloadRing,
        droppedPayloads,
        stalePayloadRefs,
        samplingFps: this._samplingFps,
        emptyBatchStreak: this._emptyBatchStreak,
        cursorRebuildCount: this._cursorRebuildCount,
        fallbackBackfillCount: this._fallbackBackfillCount,
        buffering: this._isBuffering,
        bufferedAheadMs: progress.bufferedAheadMs,
        playbackError: this._state.progress.playbackError,
        playbackErrorKind: this._state.progress.playbackErrorKind,
        reconnecting: this._state.progress.reconnecting,
        retryCount: this._state.progress.retryCount,
        dataQualityReport,
      };
      const prevProgress = this._state.progress;
      const unchanged =
        nextProgress.percent === prevProgress.percent &&
        nextProgress.totalBytes === prevProgress.totalBytes &&
        nextProgress.transportMode === prevProgress.transportMode &&
        nextProgress.transportFallbackReason === prevProgress.transportFallbackReason &&
        nextProgress.crossOriginIsolated === prevProgress.crossOriginIsolated &&
        nextProgress.binaryPayloadThresholdBytes === prevProgress.binaryPayloadThresholdBytes &&
        isSameSharedPayloadRing(nextProgress.sharedPayloadRing, prevProgress.sharedPayloadRing) &&
        nextProgress.droppedPayloads === prevProgress.droppedPayloads &&
        nextProgress.stalePayloadRefs === prevProgress.stalePayloadRefs &&
        nextProgress.samplingFps === prevProgress.samplingFps &&
        nextProgress.emptyBatchStreak === prevProgress.emptyBatchStreak &&
        nextProgress.cursorRebuildCount === prevProgress.cursorRebuildCount &&
        nextProgress.fallbackBackfillCount === prevProgress.fallbackBackfillCount &&
        nextProgress.buffering === prevProgress.buffering &&
        nextProgress.bufferedAheadMs === prevProgress.bufferedAheadMs &&
        isSameDataQualityReport(nextProgress.dataQualityReport, prevProgress.dataQualityReport) &&
        isSameRanges(nextProgress.downloadedByteRanges, prevProgress.downloadedByteRanges) &&
        isSameTimeRanges(nextProgress.parsedMessageRanges, prevProgress.parsedMessageRanges);
      if (unchanged) {
        return;
      }
      this._state.progress = nextProgress;
      useMessagePipelineStore.getState().setPlayerState(this._state);
    } catch (err) {
      console.warn("IterablePlayer: load progress refresh failed", err);
    } finally {
      this._loadProgressRefreshInFlight = false;
    }
  }

  private _recordEmptyBatch(): void {
    this._emptyBatchStreak += 1;
    this._state.progress = {
      ...this._state.progress,
      emptyBatchStreak: this._emptyBatchStreak,
      cursorRebuildCount: this._cursorRebuildCount,
      fallbackBackfillCount: this._fallbackBackfillCount,
    };
  }

  /**
   * Performs at most one initial backfill per epoch for non-ordered topics that
   * have never received a message yet (e.g. a latched topic like `/tf_static`
   * when playback starts mid-recording without a prior paused backfill, or a
   * newly mounted panel). Never runs periodically during playback so it cannot
   * race with or contend against the forward playback cursor.
   */
  private _scheduleUnseenTopicsInitialFill(epoch: number): void {
    if (this._unseenBackfillEpoch === epoch || this._isBuffering || this._pacer.pacing) {
      return;
    }
    const topics = this._currentTopics();
    if (topics.length === 0) {
      return;
    }
    const unseenTopics = this._pacer.claimUnseenTopicsForInitialBackfill(topics, (topic) =>
      this._isOrderedHighFrequencyTopic(topic),
    );
    if (unseenTopics.length === 0) {
      return;
    }
    const referenceTime = this._currentTime;
    this._unseenBackfillEpoch = epoch;
    void (async () => {
      try {
        const messages = await this._withSourceTimeout(
          this._source.getBackfillMessages({
            time: referenceTime,
            topics: unseenTopics,
          }),
          "playback initial topic backfill timed out",
        );
        if (!this._isPlaybackEpochCurrent(epoch)) {
          return;
        }
        this._distributeMessages(messages, referenceTime, {
          enforceMonotonic: true,
          dropEqual: true,
        });
      } catch (err) {
        if (this._isPlaybackEpochCurrent(epoch)) {
          this._pacer.releaseInitialBackfillClaim(unseenTopics);
        }
        console.warn("IterablePlayer: unseen topic initial fill failed", err);
      } finally {
        if (this._unseenBackfillEpoch === epoch) {
          this._unseenBackfillEpoch = undefined;
        }
      }
    })();
  }

  /**
   * Independent range scan for diagnostics and panels. Uses a short-lived cursor;
   * does not replace the playback cursor. Batches are yielded as soon as the
   * worker cursor produces them so callers can render partial results.
   */
  async *streamMessagesInTimeRange(args: StreamMessagesInTimeRangeArgs): AsyncIterable<MessageEvent[]> {
    if (!this._initialization || args.topics.length === 0 || args.signal?.aborted) {
      return;
    }
    const start = this._clampToRange(args.start);
    const end = this._clampToRange(args.end);
    const startNs = toNano(start);
    const endNs = toNano(end);
    if (startNs > endNs) {
      return;
    }

    // A window scan takes its slot before its cursor exists (a worker cursor reads ahead from the
    // moment it is made) and keeps it until the cursor ends: at most two window scans read the link
    // at once, all panels together, and none starts while the frame at the playhead is read. A
    // frame-priority read (an H.264 keyframe after a seek) goes at once and holds window scans back.
    const frame = args.priority === 'frame';
    const release = frame ? this._backgroundReads.beginForeground() : await this._backgroundReads.acquire(args.signal);
    if (!release) return;
    try {
      yield* this._scanRange(args, start, end);
    } finally {
      release();
    }
  }

  private async *_scanRange(args: StreamMessagesInTimeRangeArgs, start: Time, end: Time): AsyncIterable<MessageEvent[]> {
    const startNs = toNano(start);
    const endNs = toNano(end);
    const cursor = await this._source.getMessageCursor({
      startTime: start,
      endTime: end,
      topics: args.topics,
    });
    const maxMessages =
      typeof args.maxMessages === "number" && Number.isFinite(args.maxMessages) && args.maxMessages > 0
        ? Math.floor(args.maxMessages)
        : RANGE_READ_MAX_MESSAGES;
    const batchSize =
      typeof args.batchSize === "number" && Number.isFinite(args.batchSize) && args.batchSize > 0
        ? Math.floor(args.batchSize)
        : RANGE_READ_BATCH_MESSAGES;
    const batchWallTimeMs =
      typeof args.batchWallTimeMs === "number" && Number.isFinite(args.batchWallTimeMs) && args.batchWallTimeMs > 0
        ? Math.floor(args.batchWallTimeMs)
        : RANGE_READ_BATCH_WALL_MS;
    let emitted = 0;
    let ended: Promise<void> | undefined;
    const endCursor = (): Promise<void> => (ended ??= cursor.end());
    // An abort ends the cursor, which releases a batch still waiting for data.
    const onAbort = (): void => void endCursor();
    args.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      for (;;) {
        if (args.signal?.aborted || emitted >= maxMessages) {
          break;
        }
        const isBackgroundScan = args.priority !== "frame";
        if (isBackgroundScan && this._backgroundReads.playbackActive) {
          const ok = await this._backgroundReads.waitForHeadroom(args.signal);
          if (!ok || args.signal?.aborted) break;
        }
        const effectiveWallMs =
          isBackgroundScan && this._backgroundReads.playbackActive
            ? Math.min(batchWallTimeMs, RANGE_READ_PLAYING_BATCH_WALL_MS)
            : batchWallTimeMs;
        // Waits for data: over a remote link the first chunk takes longer than a playback tick's
        // wait, and an empty batch must mean the range is exhausted, not "not read yet".
        const batch = await cursor.nextBatch(86_400_000, {
          maxMessages: Math.min(batchSize, maxMessages - emitted),
          maxWallTimeMs: effectiveWallMs,
          waitForData: true,
        });
        if (batch.length === 0) {
          break;
        }
        const resolved = this._source.resolveMessageBatch(batch);
        const out: MessageEvent[] = [];
        for (const m of resolved) {
          const t = toNano(m.receiveTime);
          if (t < startNs || t > endNs) {
            continue;
          }
          out.push(m);
          emitted++;
          if (emitted >= maxMessages) {
            break;
          }
        }
        if (out.length > 0) {
          yield out;
        }
        if (isBackgroundScan && this._backgroundReads.playbackActive && !args.signal?.aborted) {
          await new Promise<void>((resolve) => {
            const onAbort = (): void => {
              clearTimeout(timer);
              resolve();
            };
            const timer = globalThis.setTimeout(() => {
              args.signal?.removeEventListener("abort", onAbort);
              resolve();
            }, RANGE_READ_PLAYING_YIELD_MS);
            args.signal?.addEventListener("abort", onAbort, { once: true });
          });
        }
      }
    } finally {
      args.signal?.removeEventListener("abort", onAbort);
      await endCursor();
    }
  }

  async getReadBoundaries(args: { start: Time; end: Time; topics: string[] }): Promise<Time[] | undefined> {
    if (!this._initialization || args.topics.length === 0) return undefined;
    const start = this._clampToRange(args.start);
    const end = this._clampToRange(args.end);
    if (toNano(start) > toNano(end)) return undefined;
    return await this._source.getReadBoundaries({ start, end, topics: args.topics });
  }

  /**
   * Independent range scan for diagnostics (Align). Uses a short-lived cursor;
   * does not replace the playback cursor. Drains the iterator until an empty
   * batch; partial batches can still have more messages (MessageCursor caps batch size).
   */
  async getMessagesInTimeRange(args: GetMessagesInTimeRangeArgs): Promise<MessageEvent[]> {
    const out: MessageEvent[] = [];
    for await (const batch of this.streamMessagesInTimeRange(args)) {
      out.push(...batch);
    }
    return out;
  }
}
