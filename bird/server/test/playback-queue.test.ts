import { describe, expect, it } from 'vitest';
import type { PlaybackState } from '@birdmonitor/shared';
import { PlaybackQueue } from '../src/talkback/playback-queue.js';
import type { PlayableMedia, PlaybackSink } from '../src/talkback/sinks.js';
import { AppError } from '../src/util/errors.js';

/** Sink whose playbacks finish only when the test says so. */
class FakeSink implements PlaybackSink {
  readonly name = 'fake';
  readonly supportsVideo = true;
  readonly played: string[] = [];
  private pending: { resolve: () => void; reject: (e: unknown) => void }[] = [];
  stopped = 0;

  play(media: PlayableMedia, _volume: number, signal: AbortSignal): Promise<void> {
    this.played.push(media.file);
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject };
      this.pending.push(entry);
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  }

  finishCurrent(): void {
    this.pending.shift()?.resolve();
  }

  failCurrent(msg: string): void {
    this.pending.shift()?.reject(new Error(msg));
  }

  async stop(): Promise<void> {
    this.stopped++;
  }
}

const media = (file: string): PlayableMedia => ({
  file,
  mimeType: 'audio/mpeg',
  durationSec: 1,
  isVideo: false,
  ephemeral: false,
});
const tick = () => new Promise((r) => setTimeout(r, 0));

function setup(maxQueue = 3) {
  const sink = new FakeSink();
  const states: PlaybackState[] = [];
  const q = new PlaybackQueue(sink, maxQueue, (s) => states.push(s));
  const req = (name: string) => ({
    kind: 'sound' as const,
    label: name,
    source: 'web' as const,
    volumePercent: 50,
    prepare: async () => media(name),
  });
  return { sink, q, req, states };
}

describe('PlaybackQueue', () => {
  it('plays one item at a time in FIFO order', async () => {
    const { sink, q, req } = setup();
    const a = q.enqueue(req('a'));
    const b = q.enqueue(req('b'));
    await tick();
    expect(sink.played).toEqual(['a']);
    expect(q.state().current?.label).toBe('a');
    expect(q.state().queue.map((i) => i.label)).toEqual(['b']);
    sink.finishCurrent();
    expect((await a.done).status).toBe('done');
    await tick();
    expect(sink.played).toEqual(['a', 'b']);
    sink.finishCurrent();
    expect((await b.done).status).toBe('done');
    await tick();
    expect(q.isIdle).toBe(true);
  });

  it('rejects requests beyond the queue limit', async () => {
    const { q, req } = setup(3);
    q.enqueue(req('playing'));
    await tick();
    q.enqueue(req('1'));
    q.enqueue(req('2'));
    q.enqueue(req('3'));
    expect(() => q.enqueue(req('4'))).toThrow(AppError);
    try {
      q.enqueue(req('4'));
    } catch (err) {
      expect((err as AppError).code).toBe('QUEUE_FULL');
      expect((err as AppError).status).toBe(429);
    }
  });

  it('reports failures without blocking the queue', async () => {
    const { sink, q, req } = setup();
    const a = q.enqueue(req('a'));
    const b = q.enqueue(req('b'));
    await tick();
    sink.failCurrent('player crashed');
    const ra = await a.done;
    expect(ra.status).toBe('failed');
    expect(ra.error).toBe('player crashed');
    await tick();
    sink.finishCurrent();
    expect((await b.done).status).toBe('done');
  });

  it('fails cleanly when preparation fails', async () => {
    const { q, req } = setup();
    const a = q.enqueue({
      ...req('a'),
      prepare: async () => Promise.reject(new Error('ffmpeg exploded')),
    });
    expect((await a.done).status).toBe('failed');
  });

  it('stopAll cancels current and queued items', async () => {
    const { sink, q, req } = setup();
    const a = q.enqueue(req('a'));
    const b = q.enqueue(req('b'));
    await tick();
    await q.stopAll();
    expect((await a.done).status).toBe('cancelled');
    expect((await b.done).status).toBe('cancelled');
    expect(sink.stopped).toBe(1);
  });

  it('cancels a single queued item', async () => {
    const { q, req } = setup();
    q.enqueue(req('a'));
    const b = q.enqueue(req('b'));
    await tick();
    expect(q.cancel(b.item.id)).toBe(true);
    expect((await b.done).status).toBe('cancelled');
    expect(q.cancel('nope')).toBe(false);
  });

  it('background audio yields to foreground requests', async () => {
    const { sink, q, req } = setup();
    const ac = new AbortController();
    const bg = q.playBackground(media('ambient'), 20, ac.signal);
    await tick();
    expect(sink.played).toEqual(['ambient']);
    expect(q.backgroundActive).toBe(true);
    const talk = q.enqueue(req('talk'));
    const result = await bg;
    expect(result.outcome).toBe('preempted');
    await tick();
    expect(sink.played).toEqual(['ambient', 'talk']);
    sink.finishCurrent(); // the abandoned ambient promise entry
    sink.finishCurrent();
    expect((await talk.done).status).toBe('done');
  });

  it('background waits until the foreground is idle', async () => {
    const { sink, q, req } = setup();
    q.enqueue(req('talk'));
    await tick();
    const ac = new AbortController();
    const bg = q.playBackground(media('ambient'), 20, ac.signal);
    await tick();
    expect(sink.played).toEqual(['talk']);
    sink.finishCurrent();
    await tick();
    await tick();
    expect(sink.played).toEqual(['talk', 'ambient']);
    ac.abort();
    expect((await bg).outcome).toBe('stopped');
  });
});
