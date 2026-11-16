import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { PowerWatch, UNPLUGGED_ALERT_MS } from '../src/device/power-watch.js';
import { EventBus } from '../src/events/bus.js';
import type { SpeakerSink } from '../src/talkback/speaker-hub.js';
import { AutoSink, SpeakerHub } from '../src/talkback/speaker-hub.js';
import type { PlayableMedia, PlaybackSink } from '../src/talkback/sinks.js';

const noop = () => undefined;
const log = { info: noop, warn: noop, error: noop, debug: noop } as never;
const media: PlayableMedia = {
  file: '/tmp/x.mp3',
  mimeType: 'audio/mpeg',
  durationSec: 1,
  isVideo: false,
  ephemeral: true,
};

class FakeSocket extends EventEmitter {
  sent: Record<string, unknown>[] = [];
  send(s: string) {
    this.sent.push(JSON.parse(s) as Record<string, unknown>);
  }
  ping() {}
  close() {}
  terminate() {}
}

function alertsSpy() {
  const raised: { title: string; severity: string }[] = [];
  return {
    raised,
    sink: { raise: async (a: { title: string; severity: string }) => void raised.push(a) },
  };
}

describe('PowerWatch', () => {
  it('warns once when unplugged for 5 minutes, once when low, and when charging again', () => {
    const { raised, sink } = alertsSpy();
    const w = new PowerWatch(sink as never);
    w.feed({ level: 60, charging: false, at: 0 });
    w.feed({ level: 59, charging: false, at: UNPLUGGED_ALERT_MS - 1 });
    expect(raised).toHaveLength(0);
    w.feed({ level: 58, charging: false, at: UNPLUGGED_ALERT_MS });
    w.feed({ level: 57, charging: false, at: UNPLUGGED_ALERT_MS + 60_000 });
    expect(raised.map((a) => a.severity)).toEqual(['warning']);
    w.feed({ level: 19, charging: false, at: UNPLUGGED_ALERT_MS + 120_000 });
    expect(raised.map((a) => a.severity)).toEqual(['warning', 'critical']);
    w.feed({ level: 19, charging: true, at: UNPLUGGED_ALERT_MS + 180_000 });
    expect(raised).toHaveLength(3);
  });
});

describe('SpeakerHub', () => {
  it('sends play to the page and resolves on its ended ack; feeds battery', async () => {
    const { sink } = alertsSpy();
    const power = new PowerWatch(sink as never);
    const hub = new SpeakerHub(new EventBus(), power, log);
    const sock = new FakeSocket();
    hub.accept(sock as never);
    expect(hub.connected).toBe(true);

    const p = hub.play(media, 80, new AbortController().signal);
    const msg = sock.sent[0]!;
    expect(msg).toMatchObject({ type: 'play', volume: 0.8 });
    const token = String(msg.url).split('/').pop()!;
    expect(hub.file(token)?.path).toBe('/tmp/x.mp3');
    sock.emit('message', JSON.stringify({ type: 'ended', id: msg.id }));
    await p;
    expect(hub.file(token)).toBeUndefined();

    sock.emit('message', JSON.stringify({ type: 'battery', level: 42.4, charging: true }));
    expect(power.latest).toMatchObject({ level: 42, charging: true });

    sock.emit('close');
    expect(hub.connected).toBe(false);
  });

  it('rejects when the page reports an error', async () => {
    const hub = new SpeakerHub(new EventBus(), new PowerWatch(alertsSpy().sink as never), log);
    const sock = new FakeSocket();
    hub.accept(sock as never);
    const p = hub.play(media, 50, new AbortController().signal);
    sock.emit(
      'message',
      JSON.stringify({ type: 'error', id: sock.sent[0]!.id, message: 'autoplay' }),
    );
    await expect(p).rejects.toThrow('autoplay');
  });
});

describe('AutoSink', () => {
  const rec = (name: string) => {
    const s: Omit<PlaybackSink, 'supportsVideo'> & { n: number; supportsVideo: boolean } = {
      name,
      supportsVideo: true,
      n: 0,
      async play() {
        s.n++;
      },
      async stop() {},
    };
    return s;
  };

  it('prefers the speaker page, falls back to ADB, and fails clearly without either', async () => {
    let speakerUp = true;
    let adbUp = true;
    const speaker = rec('speaker');
    speaker.supportsVideo = false; // an old page: audio only
    const adb = rec('adb');
    const auto = new AutoSink(
      speaker as unknown as SpeakerSink,
      () => speakerUp,
      adb,
      () => adbUp,
    );
    const signal = new AbortController().signal;
    await auto.play(media, 50, signal);
    await auto.play({ ...media, isVideo: true }, 50, signal);
    speakerUp = false;
    await auto.play(media, 50, signal);
    expect([speaker.n, adb.n]).toEqual([1, 2]);
    adbUp = false;
    await expect(auto.play(media, 50, signal)).rejects.toThrow(/BirdMonitor/);
    expect(auto.route()).toBeUndefined();
  });

  it('sends video to a page that can show it', () => {
    const speaker = rec('speaker');
    const auto = new AutoSink(
      speaker as unknown as SpeakerSink,
      () => true,
      rec('adb'),
      () => false,
    );
    expect(auto.route(true)).toBe('speaker');
    expect(auto.supportsVideo).toBe(true);
    speaker.supportsVideo = false;
    expect(auto.route(true)).toBeUndefined();
    expect(auto.supportsVideo).toBe(false);
  });
});

describe('SpeakerHub gone alert', () => {
  it('warns when the page stays away for 2 minutes, and when it comes back', async () => {
    const { vi } = await import('vitest');
    vi.useFakeTimers();
    try {
      const { raised, sink } = alertsSpy();
      const hub = new SpeakerHub(
        new EventBus(),
        new PowerWatch(sink as never),
        log,
        sink as never,
        () => false,
      );
      const a = new FakeSocket();
      hub.accept(a as never);
      a.emit('close');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(raised).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(raised.map((r) => r.severity)).toEqual(['warning']);
      hub.accept(new FakeSocket() as never);
      expect(raised.map((r) => r.severity)).toEqual(['warning', 'info']);
    } finally {
      vi.useRealTimers();
    }
  });
});
