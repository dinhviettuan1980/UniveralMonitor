import { randomUUID } from 'node:crypto';
import type { PlaybackItem, PlaybackKind, PlaybackState, RequestSource } from '@birdmonitor/shared';
import { AppError, errorMessage } from '../util/errors.js';
import type { PlayableMedia, PlaybackSink } from './sinks.js';

export interface PlaybackRequest {
  kind: PlaybackKind;
  label: string;
  source: RequestSource;
  volumePercent: number;
  /** Lazily produce the media (transcode, etc.) once the item reaches the head of the queue. */
  prepare: () => Promise<PlayableMedia>;
  /** Called after playback (success or failure), e.g. to delete temp files. */
  cleanup?: () => Promise<void>;
}

interface Entry {
  item: PlaybackItem;
  req: PlaybackRequest;
  controller: AbortController;
  done: Promise<PlaybackItem>;
  resolve: (item: PlaybackItem) => void;
}

export type BackgroundOutcome = 'completed' | 'preempted' | 'stopped';

export interface BackgroundResult {
  outcome: BackgroundOutcome;
  /** Wall-clock interval the sink actually played (excludes waiting for the foreground). */
  playedFrom?: number;
  playedTo?: number;
}

interface BackgroundJob {
  controller: AbortController;
  preempted: boolean;
}

/**
 * Single-speaker playback coordinator.
 *
 *  - Exactly one foreground item plays at a time; up to `maxQueue` wait behind it.
 *    Further requests are rejected with QUEUE_FULL.
 *  - Background audio (scheduled ambient sound) only plays while the foreground is
 *    idle and is preempted immediately when a foreground request arrives.
 */
export class PlaybackQueue {
  private readonly queue: Entry[] = [];
  private current: Entry | undefined;
  private background: BackgroundJob | undefined;
  private readonly idleWaiters: (() => void)[] = [];
  private readonly history: PlaybackItem[] = [];
  /** Open holds (a video call): background audio waits until all are released. */
  private holds = 0;

  constructor(
    private readonly sink: PlaybackSink,
    private readonly maxQueue: number,
    private readonly onChange: (state: PlaybackState) => void,
    private readonly onFinished?: (item: PlaybackItem) => void,
  ) {}

  state(): PlaybackState {
    return {
      current: this.current ? { ...this.current.item } : undefined,
      queue: this.queue.map((e) => ({ ...e.item })),
      maxQueue: this.maxQueue,
    };
  }

  get isIdle(): boolean {
    return !this.current && this.queue.length === 0 && this.holds === 0;
  }

  /**
   * Keep the speaker for something outside the queue (the owner's video call):
   * background audio is stopped now and waits until the returned release runs.
   * Foreground items still play.
   */
  hold(): () => void {
    this.holds++;
    this.preemptBackground();
    this.emit();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.holds--;
      this.emit();
      void this.pump();
    };
  }

  get backgroundActive(): boolean {
    return this.background !== undefined;
  }

  find(id: string): PlaybackItem | undefined {
    if (this.current?.item.id === id) return { ...this.current.item };
    const q = this.queue.find((e) => e.item.id === id);
    if (q) return { ...q.item };
    return this.history.find((h) => h.id === id);
  }

  /**
   * Add a foreground request. Returns immediately with the queued item and a
   * promise that settles with its final state.
   */
  enqueue(req: PlaybackRequest): { item: PlaybackItem; done: Promise<PlaybackItem> } {
    const busy = this.current !== undefined;
    if (busy && this.queue.length >= this.maxQueue) {
      throw new AppError(
        'QUEUE_FULL',
        `Đang phát và đã có ${this.queue.length} yêu cầu chờ (tối đa ${this.maxQueue}). Thử lại sau ít giây.`,
        429,
      );
    }
    let resolve!: (item: PlaybackItem) => void;
    const done = new Promise<PlaybackItem>((r) => (resolve = r));
    const entry: Entry = {
      item: {
        id: randomUUID(),
        kind: req.kind,
        label: req.label,
        status: 'queued',
        source: req.source,
        createdAt: new Date().toISOString(),
      },
      req,
      controller: new AbortController(),
      done,
      resolve,
    };
    this.queue.push(entry);
    this.preemptBackground();
    this.emit();
    void this.pump();
    return { item: { ...entry.item }, done };
  }

  /** Cancel everything: current item, queue and background audio. */
  async stopAll(): Promise<void> {
    for (const e of this.queue.splice(0)) this.finish(e, 'cancelled');
    this.current?.controller.abort(new Error('stopped'));
    if (this.background) this.background.controller.abort(new Error('stopped'));
    await this.sink.stop().catch(() => undefined);
    this.emit();
  }

  cancel(id: string): boolean {
    const idx = this.queue.findIndex((e) => e.item.id === id);
    if (idx >= 0) {
      const [e] = this.queue.splice(idx, 1);
      this.finish(e!, 'cancelled');
      this.emit();
      return true;
    }
    if (this.current?.item.id === id) {
      this.current.controller.abort(new Error('cancelled'));
      return true;
    }
    return false;
  }

  /**
   * Play background media when the foreground is idle. Resolves with 'preempted'
   * if a foreground request interrupted it, 'stopped' if stopAll()/signal aborted.
   */
  async playBackground(
    media: PlayableMedia,
    volumePercent: number,
    signal: AbortSignal,
  ): Promise<BackgroundResult> {
    await this.waitIdle(signal);
    if (signal.aborted) return { outcome: 'stopped' };
    if (this.background) throw new Error('background playback already active');
    const job: BackgroundJob = { controller: new AbortController(), preempted: false };
    this.background = job;
    const combined = AbortSignal.any([signal, job.controller.signal]);
    const playedFrom = Date.now();
    try {
      await this.sink.play(media, volumePercent, combined);
      return { outcome: 'completed', playedFrom, playedTo: Date.now() };
    } catch (err) {
      if (job.preempted) return { outcome: 'preempted', playedFrom, playedTo: Date.now() };
      if (combined.aborted) return { outcome: 'stopped', playedFrom, playedTo: Date.now() };
      throw err;
    } finally {
      if (this.background === job) this.background = undefined;
      // Foreground work may have queued up while the background was stopping.
      void this.pump();
    }
  }

  private waitIdle(signal: AbortSignal): Promise<void> {
    if (this.isIdle) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        signal.removeEventListener('abort', done);
        resolve();
      };
      signal.addEventListener('abort', done, { once: true });
      this.idleWaiters.push(done);
    });
  }

  private preemptBackground(): void {
    if (this.background && !this.background.preempted) {
      this.background.preempted = true;
      this.background.controller.abort(new Error('preempted'));
    }
  }

  private pumping = false;

  private async pump(): Promise<void> {
    if (this.pumping || this.current || this.background) return;
    this.pumping = true;
    try {
      while (!this.background && this.queue.length > 0) {
        const entry = this.queue.shift()!;
        this.current = entry;
        await this.runEntry(entry);
        this.current = undefined;
        this.emit();
      }
    } finally {
      this.pumping = false;
    }
    if (this.isIdle) {
      for (const w of this.idleWaiters.splice(0)) w();
    }
  }

  private async runEntry(entry: Entry): Promise<void> {
    const signal = entry.controller.signal;
    try {
      entry.item.status = 'preparing';
      this.emit();
      const media = await entry.req.prepare();
      signal.throwIfAborted();
      entry.item.status = 'playing';
      entry.item.startedAt = new Date().toISOString();
      entry.item.durationSec = Math.round(media.durationSec * 10) / 10;
      this.emit();
      await this.sink.play(media, entry.req.volumePercent, signal);
      this.finish(entry, 'done');
    } catch (err) {
      if (signal.aborted) this.finish(entry, 'cancelled');
      else this.finish(entry, 'failed', errorMessage(err));
    } finally {
      await entry.req.cleanup?.().catch(() => undefined);
    }
  }

  private finish(entry: Entry, status: PlaybackItem['status'], error?: string): void {
    entry.item.status = status;
    entry.item.finishedAt = new Date().toISOString();
    if (error) entry.item.error = error;
    this.history.unshift({ ...entry.item });
    if (this.history.length > 50) this.history.length = 50;
    entry.resolve({ ...entry.item });
    this.onFinished?.({ ...entry.item });
  }

  private emit(): void {
    this.onChange(this.state());
  }
}
