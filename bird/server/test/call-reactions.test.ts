import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RUNTIME_SETTINGS, type Sound } from '@birdmonitor/shared';
import { PAUSE_AFTER_BAD, ReactionMeter, verdictOf } from '../src/detect/reactions.js';
import { PowerWatch } from '../src/device/power-watch.js';
import { EventBus } from '../src/events/bus.js';
import { DataPaths } from '../src/storage/paths.js';
import { CallHub } from '../src/talkback/call-hub.js';
import { PlaybackQueue } from '../src/talkback/playback-queue.js';
import type { PlaybackSink } from '../src/talkback/sinks.js';
import { CALL_FRAME_JPEG, CALL_FRAME_PCM, SpeakerHub } from '../src/talkback/speaker-hub.js';

const noop = () => undefined;
const log = { info: noop, warn: noop, error: noop, debug: noop } as never;
const events = { info: noop, warn: noop, error: noop } as never;

class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  json: Record<string, unknown>[] = [];
  binary: Buffer[] = [];
  send(data: string | Buffer) {
    if (Buffer.isBuffer(data)) this.binary.push(data);
    else this.json.push(JSON.parse(data) as Record<string, unknown>);
  }
  ping() {}
  close() {
    this.readyState = 3;
  }
  terminate() {}
}

/** A sink whose playback lasts until aborted. */
function endlessSink(): PlaybackSink {
  return {
    name: 'fake',
    supportsVideo: false,
    play: (_m, _v, signal) =>
      new Promise((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }),
      ),
    stop: async () => undefined,
  };
}

const media = {
  file: 'x.mp3',
  mimeType: 'audio/mpeg',
  durationSec: 60,
  isVideo: false,
  ephemeral: false,
};

describe('PlaybackQueue.hold', () => {
  it('stops background audio and keeps it waiting until released', async () => {
    const queue = new PlaybackQueue(endlessSink(), 3, noop);
    const first = queue.playBackground(media, 20, new AbortController().signal);
    await Promise.resolve();
    const release = queue.hold();
    expect((await first).outcome).toBe('preempted');
    expect(queue.isIdle).toBe(false);
    let started = false;
    const stop = new AbortController();
    const second = queue.playBackground(media, 20, stop.signal).then((r) => r);
    void second.then(() => (started = true));
    await new Promise((r) => setTimeout(r, 10));
    expect(started).toBe(false);
    release();
    release(); // twice is harmless
    expect(queue.isIdle).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    stop.abort();
    expect((await second).outcome).toBe('stopped');
  });
});

describe('CallHub', () => {
  afterEach(() => vi.useRealTimers());

  function setup(caps: string[]) {
    const bus = new EventBus();
    const speaker = new SpeakerHub(
      bus,
      new PowerWatch({ raise: async () => undefined } as never),
      log,
    );
    const page = new FakeSocket();
    speaker.accept(page as never);
    page.emit('message', JSON.stringify({ type: 'hello', caps }));
    const queue = new PlaybackQueue(endlessSink(), 3, noop);
    const settings = { get: () => DEFAULT_RUNTIME_SETTINGS };
    const calls = new CallHub({
      speaker,
      queue,
      settings: settings as never,
      events,
      bus,
      log,
      timezone: 'Asia/Saigon',
    });
    return { page, queue, calls, speaker };
  }

  it('tells the caller to reload an old speaker page', () => {
    const { calls } = setup([]);
    const caller = new FakeSocket();
    calls.accept(caller as never);
    expect(caller.json[0]).toMatchObject({ type: 'ended' });
    expect(String(caller.json[0]!.reason)).toMatch(/bản cũ/);
    expect(calls.status().active).toBe(false);
  });

  it('relays picture and voice, holds the speaker, and ends cleanly', () => {
    vi.useFakeTimers({ now: new Date('2026-11-02T03:00:00Z') }); // 10:00, screen allowed
    const { page, queue, calls } = setup(['video', 'picture', 'call']);
    const caller = new FakeSocket();
    calls.accept(caller as never);
    expect(caller.json[0]).toEqual({ type: 'ready', video: true });
    expect(page.json.at(-1)).toMatchObject({ type: 'call', on: true, video: true });
    expect(queue.isIdle).toBe(false);
    const jpeg = Buffer.from([CALL_FRAME_JPEG, 0xff, 0xd8]);
    const pcm = Buffer.from([CALL_FRAME_PCM, 1, 2, 3, 4]);
    caller.emit('message', jpeg, true);
    caller.emit('message', pcm, true);
    expect(page.binary).toEqual([jpeg, pcm]);
    // A slow page link drops pictures but keeps the voice.
    page.bufferedAmount = 10 * 1024 * 1024;
    caller.emit('message', jpeg, true);
    caller.emit('message', pcm, true);
    expect(page.binary).toEqual([jpeg, pcm, pcm]);
    caller.emit('close');
    expect(page.json.at(-1)).toEqual({ type: 'call', on: false });
    expect(queue.isIdle).toBe(true);
    expect(calls.status().active).toBe(false);
  });

  it('is voice only after 19:00', () => {
    vi.useFakeTimers({ now: new Date('2026-11-02T14:00:00Z') }); // 21:00
    const { page, calls } = setup(['call']);
    const caller = new FakeSocket();
    calls.accept(caller as never);
    expect(caller.json[0]).toEqual({ type: 'ready', video: false });
    caller.emit('message', Buffer.from([CALL_FRAME_JPEG, 1]), true);
    expect(page.binary).toHaveLength(0);
    calls.end();
  });

  it('ends the call when the speaker page goes away', () => {
    const { page, calls } = setup(['call']);
    const caller = new FakeSocket();
    calls.accept(caller as never);
    page.emit('close');
    expect(calls.status().active).toBe(false);
    expect(caller.json.at(-1)).toMatchObject({ type: 'ended' });
  });
});

describe('reactions', () => {
  const c = (calls: number, loudSec = 0) => ({ calls, loudSec, movingSec: 0, whistleSec: 0 });

  it('judges agitation from calls (and loudness, except during music)', () => {
    expect(verdictOf(c(3), c(0), 'screen')).toBe(1);
    expect(verdictOf(c(0), c(3), 'screen')).toBe(-1);
    expect(verdictOf(c(1, 10), c(1, 5), 'screen')).toBe(0);
    // Music reaches the microphone: loudness alone is not agitation.
    expect(verdictOf(c(0, 300), c(0, 0), 'ambient')).toBe(0);
    expect(verdictOf(c(0, 300), c(0, 0), 'screen')).toBe(1);
  });

  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('judges a clip with sound by the time just after it', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'reactions-'));
    vi.useFakeTimers({ now: new Date('2026-11-02T03:00:00Z') });
    try {
      const meter = new ReactionMeter({
        paths: new DataPaths(dir),
        library: { get: () => undefined, list: () => [], update: vi.fn() } as never,
        events,
        log,
      });
      await meter.load();
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      const token = meter.begin('screen', 'Vẹt mào', 'tiel', { audible: true });
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(await meter.end(token)).toBeUndefined();
      expect(meter.list(1)).toEqual([]);
      for (let i = 0; i < 4; i++) meter.signal('call');
      await vi.advanceTimersByTimeAsync(15 * 60_000 + 10);
      vi.useRealTimers();
      await vi.waitFor(() => expect(meter.list(1)).toHaveLength(1));
      const [session] = meter.list(1);
      expect(session).toMatchObject({ after: true, verdict: 1, durationSec: 900 });
      expect(session!.during.calls).toBe(4);
      expect(session!.summary).toMatch(/^sau clip 15 phút/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('compares with the time before and takes a sound out after repeated bad sessions', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'reactions-'));
    let now = Date.parse('2026-11-02T03:00:00Z');
    const sounds: Sound[] = [
      {
        id: 'jungle',
        name: 'Rừng',
        category: 'ambient',
        durationSec: 60,
        sizeBytes: 1,
        createdAt: '',
        containsBirdVideo: false,
      },
      {
        id: 'classical',
        name: 'Cổ điển',
        category: 'ambient',
        durationSec: 60,
        sizeBytes: 1,
        createdAt: '',
        containsBirdVideo: false,
      },
    ];
    const update = vi.fn(async (id: string, patch: Partial<Sound>) => {
      const s = sounds.find((x) => x.id === id)!;
      Object.assign(s, patch);
      return s;
    });
    const raised: string[] = [];
    const meter = new ReactionMeter({
      paths: new DataPaths(dir),
      library: {
        get: (id: string) => sounds.find((s) => s.id === id)!,
        list: () => sounds,
        update,
      } as never,
      events,
      alerts: { raise: async (a: { title: string }) => void raised.push(a.title) } as never,
      log,
      now: () => now,
    });
    await meter.load();
    // ReactionMeter ignores time before it was created: start the clock there.
    for (let i = 0; i < PAUSE_AFTER_BAD; i++) {
      now += 20 * 60_000; // 20 quiet minutes
      const t = meter.begin('ambient', 'Rừng', 'jungle');
      for (let k = 0; k < 4; k++) {
        now += 4 * 60_000;
        meter.signal('call');
      }
      now += 4 * 60_000;
      const s = await meter.end(t);
      expect(s).toMatchObject({ verdict: 1, during: { calls: 4 }, before: { calls: 0 } });
    }
    expect(update).toHaveBeenCalledWith('jungle', expect.objectContaining({ paused: true }));
    expect(raised).toContain('Đã tạm bỏ một âm thanh/video');
    expect(meter.list()).toHaveLength(PAUSE_AFTER_BAD);
    // Too short to say anything.
    const short = meter.begin('screen', 'Cá', 'fish');
    now += 30_000;
    expect(await meter.end(short)).toBeUndefined();
  });
});
