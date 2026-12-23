/**
 * Streaming byte-range reader for one remote recording (main thread).
 *
 * Reads only the 512 KiB blocks a caller needs, as small parallel Range requests, and commits
 * each block to the in-memory page-lifetime cache the moment it has arrived, so the first chunk
 * of an indexed MCAP is usable after a few hundred milliseconds rather than after a 50 MiB
 * transfer. Demand reads (a decoder waiting for a chunk) pre-empt read-ahead; read-ahead that
 * no longer matches the playhead is aborted. URLs may be renewed mid-session (see `UrlRenewal`).
 * A read the network drops after the server has answered once waits for the network and is asked
 * again by itself (see `ConnectionMonitor`); what arrived before is kept.
 */
import type { Range } from '@/shared/utils/ranges';
import { RANGE_BLOCK_BYTES as B, rangeBlockCache, type RangeBlockCache, type RangeStore } from './rangeCache';
import type { RenewableUrl, UrlRenewal } from './urlRenewal';
import { ConnectionMonitor } from './connection';

export class RangeHttpError extends Error {
  readonly status: number;
  /** The URL that was refused (not logged: it may be a signed URL). */
  readonly url: string;
  constructor(message: string, status: number, url = '') {
    super(message);
    this.name = 'RangeHttpError';
    this.status = status;
    this.url = url;
  }
}

/** The server answered a range request with different bytes than were asked for. */
export class RangeMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RangeMismatchError';
  }
}

/**
 * The server accepted a range request and then sent nothing for too long (a stalled body or no
 * response at all), also on one retry. Reads fail with this instead of waiting forever.
 */
export class RangeStallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RangeStallError';
  }
}

/**
 * A request got no response at all (the network is down, the host unreachable, or a refusal
 * without CORS headers): the browser's own text ("Failed to fetch") is only the `detail`.
 */
export class RangeNetworkError extends Error {
  /** The browser's message for the failure, for diagnostics. */
  readonly detail: string;
  constructor(what: string, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`Could not reach the server while ${what} (${detail}).`, { cause });
    this.name = 'RangeNetworkError';
    this.detail = detail;
  }
}

export type RangeProgress = { loadedBytes: number; totalBytes: number; transferredBytes: number };

export interface RangeSourceOptions {
  /** The URL exactly as the host passed it; this is what `refreshUrls` receives back. */
  url: string;
  /** Maps the host URL to what `fetch` should request (for example root-relative to absolute). */
  resolveUrl?: (url: string) => string;
  /** Host-stable identity of the recording (never the signed URL). Enables cache reuse across opens. */
  sourceKey?: string;
  knownTotalBytes?: number;
  renewal?: UrlRenewal;
  cache?: RangeBlockCache;
  fetchImpl?: typeof fetch;
  /**
   * The viewer's network state, shared by its sources: a read the network dropped waits there and
   * the viewer shows that it is reconnecting. Default: one of its own.
   */
  connection?: ConnectionMonitor;
  /**
   * A request that receives no bytes for this long is stalled: it is aborted and asked again once,
   * then the read fails with `RangeStallError`. Waiting for the response headers may take three
   * times as long (the browser may queue the request for a connection). Default 20 s.
   */
  stallTimeoutMs?: number;
}

const MAX_RUN_BLOCKS = 8; // 4 MiB per request
const MAX_PARALLEL = 6;
const PREFETCH_PARALLEL = 3;
const PREFETCH_RUN_BLOCKS = 4; // 2 MiB: bounds what an abort wastes
/** Active prefetch runs behind a demand read by more than this distance are stale and aborted. */
const NEAR_PREFETCH_DISTANCE_BLOCKS = 16; // 8 MiB
/** Forward sequential prefetch runs up to the read-ahead cache horizon are preserved unless slots overflow. */
const FORWARD_PREFETCH_KEEP_BLOCKS = 512; // 256 MiB
/** Read-ahead pauses briefly after an anchor replacement (`replace: true`), so a seek owns the link. */
const PREFETCH_QUIET_MS = 120;
const MAX_ATTEMPTS = 4;
const DEFAULT_STALL_TIMEOUT_MS = 20_000;
const HEADER_STALL_FACTOR = 3;
const STALL_RETRIES = 1;
const RETRYABLE = new Set([408, 429, 500, 502, 503, 504]);

/** Lets a request attempt see bytes arrive, and end the body when it stalls. */
interface BodyWatch {
  onBytes: () => void;
  signal: AbortSignal;
}

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
  reject: (e: unknown) => void;
}

interface Run {
  first: number;
  last: number;
  kind: 'demand' | 'prefetch';
  controller: AbortController;
  deferreds: Map<number, Deferred>;
}

function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  promise.catch(() => undefined); // background read-ahead failures are not unhandled rejections
  return { promise, resolve, reject };
}

function deferredVoid(): { promise: Promise<void>; resolve: () => void; reject: (e: unknown) => void } {
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  promise.catch(() => undefined);
  return { promise, resolve, reject };
}

/** Another request already runs against a server that ignores Range; wait for its whole-file response. */
class WholeFileInFlight extends Error {}

/** The server's response ended before the requested bytes. */
class ShortReadError extends Error {
  constructor() {
    super('Short read from the range server');
    this.name = 'ShortReadError';
  }
}

function abortError(): Error {
  const e = new Error('Aborted');
  e.name = 'AbortError';
  return e;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(abortError());
    const t = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        reject(abortError());
      },
      { once: true },
    );
  });
}

let anonymousCounter = 0;

export class RangeSource implements RenewableUrl {
  #url: string;
  #resolve: (url: string) => string;
  #sourceKey?: string;
  #known?: number;
  #renewal?: UrlRenewal;
  #cache: RangeBlockCache;
  #fetch: typeof fetch;
  #stallMs: number;
  #connection: ConnectionMonitor;
  /** The server answered a request of this source (any status): a later network error is an outage, not a wrong URL. */
  #reached = false;
  #anonId = `anon:${++anonymousCounter}`;

  #size = 0;
  #etag?: string;
  #storeKey = '';
  #opening?: Promise<number>;
  #disposed = false;
  #unregister?: () => void;
  #unlistenClear: () => void;

  #queue: Run[] = [];
  #active = new Set<Run>();
  #blockRun = new Map<number, Run>();
  #transferred = 0;
  #progress?: (p: RangeProgress) => void;
  #progressTimer?: ReturnType<typeof setTimeout>;
  #lastProgressAt = 0;
  #prefetchPausedUntil = 0;
  #probe?: AbortController;
  #rangeSupported = false;
  /** Set when a 200 answered a ranged request: that one response fills the cache. */
  #wholeFile?: { promise: Promise<void>; resolve: () => void; reject: (e: unknown) => void };
  /** The first request goes alone, so a server that ignores Range is noticed before six runs hit it. */
  #gate?: { promise: Promise<void>; resolve: () => void };
  #pumpTimer?: ReturnType<typeof setTimeout>;

  constructor(options: RangeSourceOptions) {
    this.#url = options.url;
    this.#resolve = options.resolveUrl ?? ((u) => u);
    this.#sourceKey = options.sourceKey || undefined;
    this.#known =
      typeof options.knownTotalBytes === 'number' && Number.isFinite(options.knownTotalBytes) && options.knownTotalBytes > 0
        ? Math.floor(options.knownTotalBytes)
        : undefined;
    this.#renewal = options.renewal;
    this.#cache = options.cache ?? rangeBlockCache;
    this.#fetch = options.fetchImpl ?? ((...a) => fetch(...a));
    this.#stallMs =
      typeof options.stallTimeoutMs === 'number' && options.stallTimeoutMs > 0
        ? options.stallTimeoutMs
        : DEFAULT_STALL_TIMEOUT_MS;
    this.#connection = options.connection ?? new ConnectionMonitor();
    this.#unregister = this.#renewal?.register(this);
    this.#unlistenClear = this.#cache.onClear(() => this.#abortAll());
  }

  getUrl(): string {
    return this.#url;
  }

  setUrl(url: string): void {
    this.#url = url;
  }

  setProgressListener(listener: ((p: RangeProgress) => void) | undefined): void {
    this.#progress = listener;
  }

  /** Resolves the file size (one request unless the host passed it). */
  open(): Promise<number> {
    this.#opening ??= this.#open().catch((err: unknown) => {
      this.#opening = undefined; // a later read may open again (for example after clearCache)
      throw err;
    });
    return this.#opening;
  }

  async #open(): Promise<number> {
    if (this.#known != undefined) {
      this.#attachStore(this.#known);
      return this.#size;
    }
    const controller = new AbortController();
    this.#probe = controller;
    if (this.#disposed) controller.abort();
    // A reopen of a recording whose first block this page still holds asks for one byte: enough to
    // learn the size and the version (ETag) without downloading the block again.
    const revalidate = this.#sourceKey != undefined && this.#cache.cachedSize(this.#sourceKey) != undefined;
    let stalls = 0;
    try {
      for (;;) {
        // The first request is where a dead server is met most often: it has the same stall
        // detection as every other request.
        const watch = this.#watch(controller.signal);
        try {
          return await this.#probeOnce(revalidate, controller, watch);
        } catch (err) {
          // A response that stalls or ends early is asked for once more, like any other read.
          if (!watch.stalled && !(err instanceof ShortReadError)) throw err;
          if (++stalls > STALL_RETRIES) {
            throw watch.stalled ? this.#stallError(`opening ${this.#describe()}`) : err;
          }
        } finally {
          watch.dispose();
        }
      }
    } finally {
      this.#probe = undefined;
    }
  }

  async #probeOnce(
    revalidate: boolean,
    controller: AbortController,
    watch: { signal: AbortSignal; touch: () => void },
  ): Promise<number> {
    const res = await this.#request(0, revalidate ? 0 : B - 1, watch.signal);
    watch.touch();
    const total = this.#parseTotal(res);
    if (!(total > 0)) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(
        `Could not determine the file size of ${this.#describe()} (no Content-Range or Content-Length). ` +
          'The server or bucket CORS rule must expose Content-Range, Content-Length and Accept-Ranges.',
      );
    }
    this.#etag = res.headers.get('ETag') ?? undefined;
    this.#attachStore(total);
    if (revalidate && res.status === 206) {
      await res.body?.cancel().catch(() => undefined);
      const store = this.#store;
      // Another version cached under the same key is never served (a changed size is another store).
      if (this.#etag && store.etag && store.etag !== this.#etag) this.#cache.dropStore(store);
      if (this.#etag) this.#store.etag ??= this.#etag;
      return this.#size;
    }
    const run: Run = { first: 0, last: 0, kind: 'demand', controller, deferreds: new Map() };
    await this.#consume(res, run, 0, { onBytes: watch.touch, signal: watch.signal });
    if (!this.#store.has(0)) throw new ShortReadError();
    return this.#size;
  }

  #stallError(what: string): RangeStallError {
    return new RangeStallError(
      `No data arrived from the server for ${Math.round(this.#stallMs / 1000)} s while ${what}, also after a retry.`,
    );
  }

  #describe(): string {
    return this.#sourceKey ?? 'the recording URL';
  }

  #parseTotal(res: Response): number {
    if (res.status === 206) {
      const m = /\/(\d+)\s*$/.exec(res.headers.get('Content-Range') ?? '');
      return m ? parseInt(m[1], 10) : 0;
    }
    const cl = Number(res.headers.get('Content-Length') ?? '');
    return Number.isFinite(cl) ? cl : 0;
  }

  #attachStore(size: number): void {
    this.#size = size;
    this.#storeKey = this.#sourceKey ? `${this.#sourceKey}|${size}` : this.#anonId;
  }

  get #store(): RangeStore {
    return this.#cache.store(this.#storeKey, this.#size);
  }

  size(): number {
    return this.#size;
  }

  /** Cached byte ranges of this source. */
  downloadedRanges(): Range[] {
    return this.#size > 0 ? this.#store.ranges() : [];
  }

  /** Bytes currently held for this source. */
  cachedBytes(): number {
    return this.#size > 0 ? this.#store.cachedBytes() : 0;
  }

  get transferredBytes(): number {
    return this.#transferred;
  }

  async read(offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array> {
    if (length <= 0) return new Uint8Array(0);
    if (!Number.isInteger(offset) || !Number.isInteger(length) || offset < 0) {
      throw new Error(`RangeSource#read invalid input: offset=${offset}, length=${length}`);
    }
    await this.open();
    if (offset + length > this.#size) throw new Error('RangeSource#read past the end of the file');
    const first = Math.floor(offset / B);
    const last = Math.floor((offset + length - 1) / B);
    for (let attempt = 0; attempt < 3; attempt++) {
      if (signal?.aborted) throw abortError();
      const waits = this.#ensure(first, last, 'demand');
      if (waits.length > 0) {
        const all = Promise.all(waits);
        if (!signal) {
          await all;
        } else {
          let onAbort: (() => void) | undefined;
          const aborted = new Promise<never>((_, reject) => {
            onAbort = () => reject(abortError());
            signal.addEventListener('abort', onAbort, { once: true });
          });
          try {
            await Promise.race([all, aborted]);
          } finally {
            if (onAbort) signal.removeEventListener('abort', onAbort);
          }
        }
      }
      const out = this.#assemble(offset, length, first, last);
      if (out) return out;
      // A block was evicted between arrival and assembly (tiny cache): fetch again.
    }
    throw new Error('RangeSource#read: the cache budget is too small for this read');
  }

  #assemble(offset: number, length: number, first: number, last: number): Uint8Array | undefined {
    const store = this.#store;
    const out = new Uint8Array(length);
    let at = 0;
    for (let i = first; i <= last; i++) {
      const block = store.get(i);
      if (!block) return undefined;
      const blockStart = i * B;
      const from = Math.max(offset, blockStart) - blockStart;
      const to = Math.min(offset + length, blockStart + block.byteLength) - blockStart;
      out.set(block.subarray(from, to), at);
      at += to - from;
    }
    return out;
  }

  /**
   * Read-ahead of `ranges` (byte ranges, in the order they should arrive). `replace` drops queued /
   * in-flight read-ahead that no longer matches the playhead. At most half the cache is read ahead.
   */
  prefetch(ranges: readonly Range[], options?: { replace?: boolean }): void {
    if (this.#disposed || this.#size <= 0) return;
    const blocks: Array<[number, number]> = [];
    let budget = this.#cache.maxBytes / 2;
    for (const range of ranges) {
      const end = Math.min(this.#size, range.end, range.start + budget);
      if (range.start >= end) continue;
      blocks.push([Math.floor(range.start / B), Math.floor((end - 1) / B)]);
      budget -= end - range.start;
      if (budget <= 0) break;
    }
    if (options?.replace) {
      // A moved read-ahead anchor means a seek or a cursor restart: its demand reads follow
      // within milliseconds and must own the link, so read-ahead starts only after a quiet gap.
      this.#prefetchPausedUntil = Date.now() + PREFETCH_QUIET_MS;
      this.#queue = this.#queue.filter((run) => {
        if (run.kind !== 'prefetch') return true;
        this.#dropRun(run, abortError());
        return false;
      });
      for (const run of [...this.#active]) {
        if (run.kind === 'prefetch' && !blocks.some(([first, last]) => run.last >= first && run.first <= last)) {
          this.#abortRun(run);
        }
      }
    }
    for (const [first, last] of blocks) void this.#ensure(first, last, 'prefetch');
  }

  /** Returns the promises a caller must await; empty when everything is cached. */
  #ensure(first: number, last: number, kind: 'demand' | 'prefetch'): Promise<void>[] {
    const store = this.#store;
    const waits: Promise<void>[] = [];
    const missing: number[] = [];
    for (let i = first; i <= last; i++) {
      if (store.has(i)) continue;
      const run = this.#blockRun.get(i);
      if (run) {
        if (kind === 'demand' && run.kind === 'prefetch') this.#promote(run);
        waits.push(run.deferreds.get(i)!.promise);
      } else {
        missing.push(i);
      }
    }
    let created = false;
    const maxRun = kind === 'prefetch' ? PREFETCH_RUN_BLOCKS : MAX_RUN_BLOCKS;
    for (let k = 0; k < missing.length; ) {
      let j = k;
      while (j + 1 < missing.length && missing[j + 1] === missing[j] + 1 && j + 1 - k < maxRun) j++;
      const run: Run = { first: missing[k], last: missing[j], kind, controller: new AbortController(), deferreds: new Map() };
      for (let i = run.first; i <= run.last; i++) {
        const d = deferred();
        run.deferreds.set(i, d);
        this.#blockRun.set(i, run);
        waits.push(d.promise);
      }
      if (kind === 'demand') {
        const firstPrefetch = this.#queue.findIndex((r) => r.kind === 'prefetch');
        this.#queue.splice(firstPrefetch < 0 ? this.#queue.length : firstPrefetch, 0, run);
      } else {
        this.#queue.push(run);
      }
      created = true;
      k = j + 1;
    }
    if (created && kind === 'demand') {
      // Drop/abort stale prefetch runs that are far behind or beyond the forward horizon of this
      // demand read (e.g. a seek while paused), and only abort healthy near sequential prefetches
      // if live active + queued demand runs would otherwise overflow MAX_PARALLEL.
      const distanceFromDemand = (run: Run): number => {
        if (run.last < first) return first - run.last;
        if (run.first > last) return run.first - last;
        return 0;
      };
      const hasUncachedGap = (fromBlock: number, toBlock: number): boolean => {
        for (let b = fromBlock; b <= toBlock; b++) {
          if (!store.has(b) && !this.#blockRun.has(b)) return true;
        }
        return false;
      };
      const isStalePrefetch = (run: Run): boolean => {
        if (run.last < first - NEAR_PREFETCH_DISTANCE_BLOCKS) return true;
        if (run.first > last + FORWARD_PREFETCH_KEEP_BLOCKS) return true;
        // A forward prefetch beyond NEAR_PREFETCH_DISTANCE_BLOCKS with uncached gap blocks in
        // between belongs to a different region (e.g. a paused backward seek), not contiguous
        // sequential read-ahead.
        if (run.first > last + NEAR_PREFETCH_DISTANCE_BLOCKS && hasUncachedGap(last + 1, run.first - 1)) {
          return true;
        }
        return false;
      };
      let purgedStale = false;
      this.#queue = this.#queue.filter((run) => {
        if (run.kind !== 'prefetch' || !isStalePrefetch(run)) return true;
        this.#dropRun(run, abortError());
        purgedStale = true;
        return false;
      });
      const activePrefetches = [...this.#active]
        .filter((run) => run.kind === 'prefetch' && !run.controller.signal.aborted)
        .sort((a, b) => distanceFromDemand(b) - distanceFromDemand(a));
      const keptPrefetches: Run[] = [];
      for (const run of activePrefetches) {
        if (isStalePrefetch(run)) {
          this.#abortRun(run);
          purgedStale = true;
        } else {
          keptPrefetches.push(run);
        }
      }
      if (purgedStale) {
        this.#prefetchPausedUntil = Math.max(this.#prefetchPausedUntil, Date.now() + PREFETCH_QUIET_MS);
      }
      const liveActiveCount = [...this.#active].filter((run) => !run.controller.signal.aborted).length;
      const queuedDemand = this.#queue.filter((r) => r.kind === 'demand').length;
      let overflow = liveActiveCount + queuedDemand - MAX_PARALLEL;
      for (const run of keptPrefetches) {
        if (overflow <= 0) break;
        this.#abortRun(run);
        overflow -= 1;
      }
    }
    this.#pump();
    return waits;
  }

  #promote(run: Run): void {
    run.kind = 'demand';
    const at = this.#queue.indexOf(run);
    if (at >= 0) {
      this.#queue.splice(at, 1);
      const firstPrefetch = this.#queue.findIndex((r) => r.kind === 'prefetch');
      this.#queue.splice(firstPrefetch < 0 ? this.#queue.length : firstPrefetch, 0, run);
    }
  }

  #pump(): void {
    if (this.#disposed) return;
    for (;;) {
      if (this.#active.size >= MAX_PARALLEL) return;
      const demandQueued = this.#queue.some((r) => r.kind === 'demand');
      let next: Run | undefined;
      if (demandQueued) {
        next = this.#queue.find((r) => r.kind === 'demand');
      } else if (this.#queue.length > 0) {
        const pauseRemaining = this.#prefetchPausedUntil - Date.now();
        if (pauseRemaining > 0) {
          this.#pumpTimer ??= setTimeout(() => {
            this.#pumpTimer = undefined;
            this.#pump();
          }, Math.max(20, pauseRemaining));
          return;
        }
        const demandActive = [...this.#active].filter((r) => r.kind === 'demand').length;
        const prefetchActive = [...this.#active].filter((r) => r.kind === 'prefetch').length;
        const prefetchCap = demandActive > 0 ? Math.min(2, MAX_PARALLEL - demandActive) : PREFETCH_PARALLEL;
        if (prefetchActive < prefetchCap) next = this.#queue.find((r) => r.kind === 'prefetch');
      }
      if (!next) return;
      this.#queue.splice(this.#queue.indexOf(next), 1);
      this.#active.add(next);
      void this.#execute(next);
    }
  }

  #abortRun(run: Run): void {
    run.controller.abort();
    this.#dropRun(run, abortError());
  }

  #dropRun(run: Run, reason: unknown): void {
    for (const [i, d] of run.deferreds) {
      if (this.#blockRun.get(i) === run) this.#blockRun.delete(i);
      d.reject(reason);
    }
    run.deferreds.clear();
  }

  #abortAll(): void {
    this.#probe?.abort();
    if (!this.#rangeSupported) this.#gate = undefined; // after clearCache the next request goes alone again
    for (const run of [...this.#active]) this.#abortRun(run);
    for (const run of this.#queue) this.#dropRun(run, abortError());
    this.#queue = [];
  }

  async #execute(run: Run): Promise<void> {
    let next = run.first;
    let attempt = 0;
    let stalls = 0;
    let outageRetries = 0;
    try {
      for (;;) {
        const watch = this.#watch(run.controller.signal);
        try {
          const end = Math.min(this.#size, (run.last + 1) * B) - 1;
          const res = await this.#request(next * B, end, watch.signal);
          this.#connection.release(run);
          outageRetries = 0;
          watch.touch();
          next = await this.#consume(res, run, next, { onBytes: watch.touch, signal: watch.signal });
          if (next > run.last) break;
          throw new ShortReadError();
        } catch (err) {
          if (run.controller.signal.aborted) throw abortError();
          if (watch.stalled) {
            // What arrived before the stall is kept; ask for the rest.
            while (next <= run.last && this.#store.has(next)) next++;
            if (next > run.last) break;
            if (++stalls > STALL_RETRIES) {
              throw this.#stallError(
                `reading ${this.#describe()} (bytes ${next * B}–${Math.min(this.#size, (run.last + 1) * B) - 1})`,
              );
            }
            continue;
          }
          if (err instanceof RangeMismatchError) throw err; // wrong bytes are never retried
          if (err instanceof RangeNetworkError && this.#reached) {
            // Read-ahead is asked for again by the next prefetch; it does not hold a slot through an outage.
            if (run.kind === 'prefetch') throw err;
            // The server answered before, so the network dropped: wait for it however long it takes
            // (the viewer says it is reconnecting) and ask for the blocks that have not arrived.
            await this.#connection.waitToRetry(run, outageRetries++, run.controller.signal);
            while (next <= run.last && this.#store.has(next)) next++;
            if (next > run.last) break;
            continue;
          }
          if (err instanceof WholeFileInFlight) {
            await this.#wholeFile?.promise.catch(() => undefined);
            while (next <= run.last && this.#store.has(next)) next++;
            if (next > run.last) {
              for (const [i, d] of run.deferreds) if (this.#store.has(i)) d.resolve();
              break;
            }
            // That download ended without our bytes (cleared, evicted or failed): ask again.
            if (++attempt >= MAX_ATTEMPTS) throw new RangeMismatchError('The whole-file response did not contain the requested bytes.');
            continue;
          }
          const status = err instanceof RangeHttpError ? err.status : 0;
          if (status !== 0 && !RETRYABLE.has(status)) throw err;
          if (++attempt >= MAX_ATTEMPTS) {
            // A body the network cut on every attempt is a network failure, said as one.
            throw err instanceof TypeError ? new RangeNetworkError(`reading ${this.#describe()}`, err) : err;
          }
          await sleep(300 * 2 ** (attempt - 1), run.controller.signal);
          // resume from the first block not yet committed
          while (next <= run.last && this.#store.has(next)) next++;
          if (next > run.last) break;
        } finally {
          watch.dispose();
        }
      }
    } catch (err) {
      this.#dropRun(run, err);
    } finally {
      this.#connection.release(run);
      this.#active.delete(run);
      this.#dropRun(run, new Error('Range request ended early'));
      this.#pump();
    }
  }

  /**
   * Aborts one request attempt when it receives nothing for too long. Until `touch()` (headers or
   * bytes arrived) it allows `HEADER_STALL_FACTOR` times the stall timeout; afterwards each
   * `touch()` restarts the stall timeout. Aborting `parent` aborts the attempt.
   */
  #watch(parent: AbortSignal): { signal: AbortSignal; stalled: boolean; touch: () => void; dispose: () => void } {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = (ms: number): void => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        watch.stalled = true;
        controller.abort();
      }, ms);
    };
    const onParentAbort = (): void => controller.abort();
    parent.addEventListener('abort', onParentAbort, { once: true });
    const watch = {
      signal: controller.signal,
      stalled: false,
      touch: () => arm(this.#stallMs),
      dispose: () => {
        clearTimeout(timer);
        parent.removeEventListener('abort', onParentAbort);
      },
    };
    if (parent.aborted) controller.abort();
    else arm(this.#stallMs * HEADER_STALL_FACTOR);
    return watch;
  }

  /**
   * One ranged GET. A 401 / 403 asks the renewal for fresh URLs and retries once; every other
   * failure throws `RangeHttpError` (the caller decides about retrying transient statuses).
   */
  async #request(start: number, end: number, signal: AbortSignal): Promise<Response> {
    if (this.#renewal?.expiringSoon()) await this.#renewal.renew(this, this.#url);
    if (!this.#rangeSupported && !this.#wholeFile) {
      if (this.#gate) await this.#gate.promise;
      else this.#gate = deferredVoid();
    }
    if (this.#wholeFile) throw new WholeFileInFlight();
    try {
      return await this.#requestLoop(start, end, signal);
    } finally {
      this.#gate?.resolve(); // whatever the first outcome was, other runs may go on
    }
  }

  async #requestLoop(start: number, end: number, signal: AbortSignal): Promise<Response> {
    for (let renewed = false; ; ) {
      const current = this.#url;
      let res: Response;
      try {
        res = await this.#fetch(this.#resolve(current), { headers: { Range: `bytes=${start}-${end}` }, signal });
      } catch (err) {
        if (signal.aborted) throw abortError();
        // A refused request without CORS headers on the error response surfaces as a network
        // error; past the declared expiry that is an expired URL.
        if (!renewed && this.#renewal?.pastExpiry()) {
          renewed = true;
          if (await this.#renewal.renew(this, current)) continue;
        }
        throw new RangeNetworkError(`reading ${this.#describe()}`, err);
      }
      // A response, whatever its status: the network works. Reads waiting for it ask again now, and
      // a renewal that failed during an outage (the host was unreachable too) is not a refusal.
      this.#reached = true;
      if (this.#connection.reconnecting) this.#renewal?.forgiveBackoff();
      this.#connection.responded();
      if (signal.aborted) {
        await res.body?.cancel().catch(() => undefined);
        throw abortError();
      }
      if (res.status === 206) {
        const bad = this.#contentRangeMismatch(res, start, end);
        if (bad) {
          await res.body?.cancel().catch(() => undefined);
          throw new RangeMismatchError(bad);
        }
        this.#rangeSupported = true;
        this.#gate?.resolve();
        return res;
      }
      if (res.status === 200) {
        const cl = Number(res.headers.get('Content-Length') ?? '');
        if (this.#size > 0 && Number.isFinite(cl) && cl > 0 && cl !== this.#size) {
          await res.body?.cancel().catch(() => undefined);
          throw new RangeMismatchError(`The server returned ${cl} bytes but the recording is ${this.#size} bytes.`);
        }
        // The server ignored Range: this one response carries the whole file for every reader.
        const whole = deferredVoid();
        this.#wholeFile = whole;
        this.#gate?.resolve();
        return res;
      }
      await res.body?.cancel().catch(() => undefined);
      if ((res.status === 401 || res.status === 403) && this.#renewal && !renewed) {
        renewed = true;
        if (await this.#renewal.renew(this, current)) continue;
      }
      this.#gate?.resolve();
      if (res.status === 416) throw new RangeHttpError('Requested range not satisfiable', 416, current);
      throw new RangeHttpError(`Failed to read bytes ${start}-${end}: ${res.status} ${res.statusText}`.trim(), res.status, current);
    }
  }

  /** Non-empty message when a 206 does not describe the bytes that were requested. */
  #contentRangeMismatch(res: Response, start: number, end: number): string | undefined {
    const header = res.headers.get('Content-Range');
    if (!header) return undefined; // not exposed by CORS: nothing to validate against
    const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)\s*$/i.exec(header);
    if (!m) return `Unreadable Content-Range "${header}".`;
    const from = Number(m[1]);
    const to = Number(m[2]);
    if (from !== start || to > end) return `Asked for bytes ${start}-${end} but the server sent ${from}-${to}.`;
    if (m[3] !== '*' && this.#size > 0 && Number(m[3]) !== this.#size) {
      return `The recording is ${this.#size} bytes but the server reports ${m[3]}.`;
    }
    return undefined;
  }

  /** Streams a response into the cache block by block; returns the next uncommitted block index. */
  async #consume(res: Response, run: Run, firstBlock: number, body?: BodyWatch): Promise<number> {
    const etag = res.headers.get('ETag') ?? undefined;
    if (etag) {
      if (this.#etag && etag !== this.#etag) {
        // The recording changed while this viewer had it open: never mix versions.
        this.#cache.dropStore(this.#store);
        throw new Error('The recording changed on the server while it was open (ETag mismatch).');
      }
      this.#etag = etag;
      const known = this.#store;
      if (known.etag && known.etag !== etag) {
        // A previous open cached another version under the same key: start clean.
        this.#cache.dropStore(known);
      }
      this.#store.etag = etag;
    }
    const whole = res.status === 200;
    if (whole) {
      try {
        return await this.#consumeBody(res, run, firstBlock, whole, body);
      } catch (err) {
        this.#wholeFile?.reject(err);
        throw err;
      } finally {
        // Done (blocks are stored) or failed: later reads may start a new whole-file download,
        // for example after clearCache() or eviction.
        const done = this.#wholeFile;
        done?.resolve();
        if (this.#wholeFile === done) {
          this.#wholeFile = undefined;
          this.#gate = undefined; // the next request after this download probes alone again
        }
      }
    }
    return await this.#consumeBody(res, run, firstBlock, whole, body);
  }

  async #consumeBody(
    res: Response,
    run: Run,
    firstBlock: number,
    whole: boolean,
    watch?: BodyWatch,
  ): Promise<number> {
    if (whole && this.#size > this.#cache.maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error('The server ignored the Range header and the recording is larger than the cache budget.');
    }
    // A 200 carries the whole file from byte 0; a 206 starts at the requested block.
    let blockIndex = whole ? 0 : firstBlock;
    const store = this.#store;
    const limitBlock = whole ? store.blockCount - 1 : Math.max(run.last, firstBlock);
    const buf = new Uint8Array(B);
    let filled = 0;
    const push = (chunk: Uint8Array): void => {
      let at = 0;
      while (at < chunk.byteLength && blockIndex <= limitBlock) {
        const want = Math.min(B, this.#size - blockIndex * B);
        const take = Math.min(want - filled, chunk.byteLength - at);
        buf.set(chunk.subarray(at, at + take), filled);
        filled += take;
        at += take;
        if (filled === want) {
          store.set(blockIndex, buf.slice(0, want));
          run.deferreds.get(blockIndex)?.resolve();
          if (this.#blockRun.get(blockIndex) === run) this.#blockRun.delete(blockIndex);
          blockIndex++;
          filled = 0;
          this.#emitProgress();
        }
      }
    };
    const body = res.body;
    if (!body) {
      const all = new Uint8Array(await res.arrayBuffer());
      this.#transferred += all.byteLength;
      push(all);
      return blockIndex;
    }
    const reader = body.getReader();
    // A stalled attempt ends its body here too (a fetch abort does that in browsers, not every stream).
    const onAbort = (): void => void reader.cancel().catch(() => undefined);
    watch?.signal.addEventListener('abort', onAbort, { once: true });
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        watch?.onBytes();
        this.#transferred += value.byteLength;
        push(value);
        if (blockIndex > limitBlock) {
          await reader.cancel().catch(() => undefined);
          break;
        }
      }
    } finally {
      watch?.signal.removeEventListener('abort', onAbort);
      reader.releaseLock();
    }
    return blockIndex;
  }

  #emitProgress(): void {
    if (!this.#progress) return;
    const now = Date.now();
    const emit = (): void => {
      this.#progressTimer = undefined;
      this.#lastProgressAt = Date.now();
      this.#progress?.({ loadedBytes: this.cachedBytes(), totalBytes: this.#size, transferredBytes: this.#transferred });
    };
    if (now - this.#lastProgressAt >= 150) emit();
    else this.#progressTimer ??= setTimeout(emit, 150);
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#abortAll();
    clearTimeout(this.#progressTimer);
    clearTimeout(this.#pumpTimer);
    this.#unregister?.();
    this.#unlistenClear();
    if (!this.#sourceKey && this.#size > 0) this.#cache.dropStore(this.#store);
  }
}
