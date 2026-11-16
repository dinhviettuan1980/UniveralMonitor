import type { EventBus } from '../events/bus.js';
import type { Logger } from '../logger.js';
import { backoffDelay, sleep } from '../util/backoff.js';
import { errorMessage } from '../util/errors.js';

export interface HubSubscriber<T> {
  /** Return false when the subscriber is congested; the hub may drop data for it. */
  deliver(item: T): void;
  close(reason?: string): void;
}

export interface HubOptions {
  name: string;
  log: Logger;
  bus: EventBus;
  /** Keep the upstream open even without subscribers (used by the audio monitor). */
  keepAlive?: boolean;
  /** Reason the upstream must not be opened right now (thermal pause). */
  pausedReason?: () => string | undefined;
  onUpstreamError?: (err: unknown) => void;
  /** Delay before closing an idle upstream, to absorb quick reconnects (ms). */
  idleCloseMs?: number;
}

/**
 * Fan-out of one upstream connection to many subscribers. The upstream is opened
 * lazily on the first subscriber and closed after the last leaves, so the phone
 * never serves more than one connection per stream type.
 */
export abstract class StreamHub<T> {
  private readonly subscribers = new Set<HubSubscriber<T>>();
  private controller: AbortController | undefined;
  private loop: Promise<void> | undefined;
  private failingSince: number | undefined;
  private idleTimer: NodeJS.Timeout | undefined;
  private keepAliveFlag: boolean;
  private skipBackoff = false;
  private backoffWake: AbortController | undefined;
  protected connected = false;

  constructor(protected readonly o: HubOptions) {
    this.keepAliveFlag = o.keepAlive ?? false;
  }

  /** Open the upstream and push items through `emit` until the signal aborts or the stream ends. */
  protected abstract pump(signal: AbortSignal, emit: (item: T) => void): Promise<void>;

  /** Called for every new subscriber before live data (e.g. latest frame, WAV header). */
  protected primer(): T[] {
    return [];
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  get upstreamOpen(): boolean {
    return this.connected;
  }

  setKeepAlive(on: boolean): void {
    this.keepAliveFlag = on;
    if (on) this.ensureRunning();
    else this.scheduleIdleClose();
  }

  subscribe(sub: HubSubscriber<T>): () => void {
    const paused = this.o.pausedReason?.();
    if (paused) {
      sub.close(paused);
      return () => undefined;
    }
    clearTimeout(this.idleTimer);
    this.subscribers.add(sub);
    for (const item of this.primer()) sub.deliver(item);
    this.ensureRunning();
    this.o.bus.emit('status.changed', `${this.o.name}:clients`);
    return () => {
      if (this.subscribers.delete(sub)) {
        this.o.bus.emit('status.changed', `${this.o.name}:clients`);
        this.scheduleIdleClose();
      }
    };
  }

  /**
   * Reopen the upstream now (the source changed, e.g. the phone app connected):
   * subscribers stay, the next attempt starts without waiting for the backoff.
   */
  restartUpstream(): void {
    this.skipBackoff = true;
    this.backoffWake?.abort();
    this.controller?.abort();
  }

  /** Close the upstream and disconnect all subscribers (thermal pause, shutdown). */
  stopAll(reason: string): void {
    for (const s of this.subscribers) s.close(reason);
    this.subscribers.clear();
    this.controller?.abort();
  }

  async shutdown(): Promise<void> {
    this.keepAliveFlag = false;
    this.stopAll('server shutting down');
    await this.loop;
  }

  private get wanted(): boolean {
    return (this.keepAliveFlag || this.subscribers.size > 0) && !this.o.pausedReason?.();
  }

  private scheduleIdleClose(): void {
    if (this.wanted) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (!this.wanted) this.controller?.abort();
    }, this.o.idleCloseMs ?? 3000);
  }

  private ensureRunning(): void {
    if (this.loop) return;
    this.loop = this.run().finally(() => {
      this.loop = undefined;
      // A subscriber may have arrived during teardown.
      if (this.wanted) this.ensureRunning();
    });
  }

  private async run(): Promise<void> {
    let attempt = 0;
    while (this.wanted) {
      this.controller = new AbortController();
      const signal = this.controller.signal;
      const startedAt = Date.now();
      try {
        this.o.log.debug({ hub: this.o.name }, 'mở upstream');
        await this.pump(signal, (item) => {
          if (!this.connected) {
            this.connected = true;
            if (this.failingSince !== undefined) {
              this.o.log.info({ hub: this.o.name }, 'upstream đã kết nối lại');
              this.failingSince = undefined;
            }
            this.o.bus.emit('status.changed', `${this.o.name}:upstream`);
          }
          for (const s of this.subscribers) s.deliver(item);
        });
      } catch (err) {
        if (!signal.aborted) {
          // Warn once per outage; repeats go to debug so a powered-off phone
          // does not flood the journal.
          const level = this.failingSince === undefined ? 'warn' : 'debug';
          this.failingSince ??= Date.now();
          this.o.log[level]({ hub: this.o.name, err: errorMessage(err) }, 'upstream lỗi');
          this.o.onUpstreamError?.(err);
        }
      } finally {
        if (this.connected) {
          this.connected = false;
          this.o.bus.emit('status.changed', `${this.o.name}:upstream`);
        }
      }
      if (!this.wanted) break;
      if (this.skipBackoff) {
        this.skipBackoff = false;
        attempt = 0;
        continue;
      }
      // Reset backoff after a stream that stayed healthy for a while.
      attempt = Date.now() - startedAt > 30_000 ? 0 : attempt + 1;
      this.backoffWake = new AbortController();
      await sleep(
        backoffDelay(attempt, { initialMs: 1000, maxMs: 30_000 }),
        this.backoffWake.signal,
      ).catch(() => undefined);
      this.backoffWake = undefined;
      if (this.skipBackoff) {
        this.skipBackoff = false;
        attempt = 0;
      }
    }
    this.o.log.debug({ hub: this.o.name }, 'đóng upstream');
  }
}

/** Read a fetch Response body as Node Buffers until the signal aborts or the body ends. */
export async function* readBody(res: Response, signal: AbortSignal): AsyncGenerator<Buffer> {
  if (!res.body) throw new Error('upstream không có body');
  const reader = res.body.getReader();
  const onAbort = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || signal.aborted) return;
      yield Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
}

/**
 * Run until the signal aborts, `stalled` fires (no data for stallMs) or the
 * returned `fail` is called. Used by the phone-app sources, which push data
 * through callbacks instead of a response body.
 */
export function untilDone(
  signal: AbortSignal,
  stallMs: number,
  setup: (feed: () => void, fail: (err: Error) => void) => () => void,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let stall: NodeJS.Timeout | undefined;
    const teardown: { fn?: () => void } = {};
    let done = false;
    const finish = (err?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(stall);
      signal.removeEventListener('abort', onAbort);
      teardown.fn?.();
      if (err) reject(err);
      else resolve();
    };
    const onAbort = () => finish();
    const feed = () => {
      clearTimeout(stall);
      stall = setTimeout(() => finish(new Error('điện thoại ngừng gửi dữ liệu')), stallMs);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    feed();
    teardown.fn = setup(feed, finish);
    if (done) teardown.fn();
  });
}
