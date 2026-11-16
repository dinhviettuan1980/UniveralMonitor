import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RUNTIME_SETTINGS, type RuntimeSettings, type Sound } from '@birdmonitor/shared';
import { Auth } from '../src/api/auth.js';
import { GUARDRAILS } from '../src/schedule/guardrails.js';
import { Scheduler, type SchedulerOptions } from '../src/schedule/scheduler.js';
import type { PersistentState } from '../src/storage/stores.js';
import { TalkbackService, type TalkbackOptions } from '../src/talkback/talkback-service.js';

const noop = () => undefined;
const log = { info: noop, warn: noop, error: noop, debug: noop } as never;
const events = { info: noop, warn: noop, error: noop } as never;

function fakeSettings(audio: Partial<RuntimeSettings['audio']> = {}) {
  let value: RuntimeSettings = structuredClone(DEFAULT_RUNTIME_SETTINGS);
  value.audio = { ...value.audio, ...audio };
  const listeners: ((s: RuntimeSettings) => void)[] = [];
  return {
    get: () => value,
    patch: async (p: { audio?: Partial<RuntimeSettings['audio']> }) => {
      value = { ...value, audio: { ...value.audio, ...p.audio } };
      for (const l of listeners) l(value);
      return value;
    },
    onChange: (l: (s: RuntimeSettings) => void) => {
      listeners.push(l);
      return noop;
    },
  };
}

function fakeState(initial: Partial<PersistentState> = {}) {
  let value: PersistentState = {
    mediaBudget: { day: '', usedSec: 0, runSec: 0 },
    lastTriggers: {},
    ...initial,
  };
  return {
    get: () => value,
    update: async (m: (s: PersistentState) => PersistentState) => (value = m(value)),
  };
}

const sound = (
  id: string,
  category: Sound['category'],
  containsBirdVideo = false,
  extra: Partial<Sound> = {},
): Sound => ({
  id,
  name: id,
  category,
  durationSec: 60,
  sizeBytes: 1,
  createdAt: '2026-10-01T00:00:00Z',
  containsBirdVideo,
  ...extra,
});

type PlayBackground = (m: unknown, v: number, signal: AbortSignal) => Promise<unknown>;

function talkback(opts: {
  sounds?: Sound[];
  audio?: Partial<RuntimeSettings['audio']>;
  state?: Partial<PersistentState>;
  playBackground?: PlayBackground;
  onAmbientError?: (message: string) => void;
  segments?: TalkbackOptions['segments'];
  supportsVideo?: boolean;
  onScreenEnd?: () => void;
}) {
  const sounds = opts.sounds ?? [];
  const settings = fakeSettings(opts.audio);
  const state = fakeState(opts.state);
  const queue = {
    // Never finishes on its own; aborted by stopAmbient.
    playBackground:
      opts.playBackground ??
      ((_m: unknown, _v: number, signal: AbortSignal) =>
        new Promise((resolve) =>
          signal.addEventListener('abort', () => resolve({ outcome: 'stopped' }), { once: true }),
        )),
  };
  const svc = new TalkbackService({
    queue,
    sink: { supportsVideo: opts.supportsVideo ?? false },
    library: {
      list: () => sounds,
      get: (id: string) => {
        const s = sounds.find((x) => x.id === id);
        if (!s) throw new Error('not found');
        return s;
      },
      media: (id: string) => {
        const video = sounds.find((x) => x.id === id)?.isVideo === true;
        return {
          file: `${id}.${video ? 'mp4' : 'mp3'}`,
          mimeType: video ? 'video/mp4' : 'audio/mpeg',
          durationSec: 60,
          isVideo: video,
        };
      },
    },
    device: {},
    settings,
    state,
    events,
    paths: {},
    bins: {},
    log,
    timezone: 'Asia/Saigon',
    talkMaxSeconds: 60,
    onAmbientError: opts.onAmbientError,
    segments: opts.segments,
    onScreenEnd: opts.onScreenEnd,
  } as unknown as TalkbackOptions);
  return { svc, settings, state };
}

describe('ambient music', () => {
  it('falls back to the first audio-only "ambient" sound when none is chosen', () => {
    const { svc } = talkback({
      sounds: [
        sound('vid', 'ambient', true),
        sound('whistle', 'whistle'),
        sound('rain', 'ambient'),
      ],
    });
    expect(svc.startAmbient('schedule', 'k').started).toBe(true);
    expect(svc.ambientStatus()).toMatchObject({ enabled: true, playing: true, soundName: 'rain' });
    svc.stopAmbient();
  });

  it('explains why it cannot start without an ambient sound', () => {
    const { svc } = talkback({ sounds: [sound('whistle', 'whistle')] });
    const r = svc.startAmbient('schedule', 'k');
    expect(r.started).toBe(false);
    expect(r.reason).toMatch(/Nhạc nền/);
  });

  it('does not start when the switch is off, and turning it off stops playback', async () => {
    const { svc, settings } = talkback({ sounds: [sound('rain', 'ambient')] });
    expect(svc.startAmbient('schedule', 'k').started).toBe(true);
    await settings.patch({ audio: { ambientEnabled: false } });
    expect(svc.ambientActive).toBe(false);
    expect(svc.startAmbient('schedule', 'k')).toEqual({
      started: false,
      reason: 'Nhạc nền đang tắt',
    });
  });

  it('caps each scheduled block at 2 h but lets the next block play', () => {
    const { svc } = talkback({
      sounds: [sound('rain', 'ambient')],
      state: {
        ambientBlock: { key: '2026-10-01-morning', usedSec: GUARDRAILS.MAX_AMBIENT_BLOCK_SEC },
      },
    });
    expect(svc.startAmbient('schedule', '2026-10-01-morning').started).toBe(false);
    expect(svc.startAmbient('schedule', '2026-10-01-afternoon').started).toBe(true);
    svc.stopAmbient();
  });

  describe('playback errors', () => {
    afterEach(() => vi.useRealTimers());

    it('keeps retrying drops that happen after minutes of playing, and counts that time', async () => {
      vi.useFakeTimers();
      let attempts = 0;
      // Every attempt plays 10 minutes, then the stream drops (old speaker page).
      const playBackground: PlayBackground = (_m, _v, signal) =>
        new Promise((resolve, reject) => {
          attempts++;
          const t = setTimeout(() => reject(new Error('không tải được âm thanh')), 600_000);
          signal.addEventListener(
            'abort',
            () => {
              clearTimeout(t);
              resolve({ outcome: 'stopped' });
            },
            { once: true },
          );
        });
      const onAmbientError = vi.fn();
      const { svc, state } = talkback({
        sounds: [sound('rain', 'ambient')],
        playBackground,
        onAmbientError,
      });
      expect(svc.startAmbient('schedule', 'k').started).toBe(true);
      await vi.advanceTimersByTimeAsync(4 * 620_000);
      expect(attempts).toBeGreaterThanOrEqual(4);
      expect(svc.ambientActive).toBe(true);
      expect(onAmbientError).not.toHaveBeenCalled();
      expect(state.get().ambientBlock?.usedSec).toBeGreaterThanOrEqual(4 * 600 - 1);
      svc.stopAmbient();
    });

    it('gives up and reports when playback fails right away', async () => {
      vi.useFakeTimers();
      const playBackground: PlayBackground = () => Promise.reject(new Error('NO_SPEAKER'));
      const onAmbientError = vi.fn();
      const { svc } = talkback({
        sounds: [sound('rain', 'ambient')],
        playBackground,
        onAmbientError,
      });
      svc.startAmbient('schedule', 'k');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(svc.ambientActive).toBe(false);
      expect(onAmbientError).toHaveBeenCalledWith('NO_SPEAKER');
    });
  });

  it('plays a split file piece by piece, wrapping around', async () => {
    vi.useFakeTimers();
    const played: string[] = [];
    const playBackground: PlayBackground = async (m) => {
      played.push((m as { file: string }).file);
      await new Promise((r) => setTimeout(r, 240_000));
      return { outcome: 'completed', playedFrom: 0, playedTo: 240_000 };
    };
    const piece = (file: string) => ({
      file,
      mimeType: 'audio/mpeg',
      durationSec: 240,
      isVideo: false,
      ephemeral: false,
    });
    const { svc } = talkback({
      sounds: [sound('rain', 'ambient')],
      playBackground,
      segments: { get: async () => [piece('000.mp3'), piece('001.mp3'), piece('002.mp3')] },
    });
    svc.startAmbient('schedule', 'k');
    await vi.advanceTimersByTimeAsync(4 * 240_000 + 1000);
    expect(played.slice(0, 5)).toEqual(['000.mp3', '001.mp3', '002.mp3', '000.mp3', '001.mp3']);
    svc.stopAmbient();
    vi.useRealTimers();
  });

  it('two blocks of 2 h fit the 4 h daily budget', () => {
    expect(2 * GUARDRAILS.MAX_AMBIENT_BLOCK_SEC).toBe(GUARDRAILS.DAILY_AUTOMATED_MEDIA_SEC);
  });
});

describe('Scheduler.currentAmbientBlock', () => {
  const scheduler = () => {
    const started: string[] = [];
    const s = new Scheduler({
      settings: fakeSettings(),
      talkback: {
        ambientActive: false,
        startAmbient: (_src: string, key: string) => {
          started.push(key);
          return { started: true };
        },
      },
      log,
      events,
      timezone: 'Asia/Saigon',
    } as unknown as SchedulerOptions);
    return { s, started };
  };
  // Asia/Saigon is UTC+7.
  const at = (hhmm: string) => new Date(`2026-10-01T${hhmm}:00+07:00`);

  it('maps the time of day onto the default routine', () => {
    const { s } = scheduler();
    expect(s.currentAmbientBlock(at('05:00'))).toBeUndefined();
    expect(s.currentAmbientBlock(at('06:30'))).toBe('2026-10-01-morning');
    expect(s.currentAmbientBlock(at('10:59'))).toBe('2026-10-01-morning');
    expect(s.currentAmbientBlock(at('12:00'))).toBeUndefined();
    expect(s.currentAmbientBlock(at('15:00'))).toBe('2026-10-01-afternoon');
    expect(s.currentAmbientBlock(at('19:30'))).toBeUndefined();
  });
});

describe('Auth without API_TOKEN', () => {
  it('accepts every request but still signs media tokens', () => {
    const auth = new Auth(undefined);
    expect(auth.required).toBe(false);
    expect(auth.verifyApiToken(undefined)).toBe(true);
    expect(auth.verifyMediaToken(auth.issueMediaToken(60).token)).toBe(true);
  });
});

describe('ambient rotation', () => {
  afterEach(() => vi.useRealTimers());
  const completing: (played: string[]) => PlayBackground = (played) => async (m) => {
    played.push((m as { file: string }).file);
    await new Promise((r) => setTimeout(r, 240_000));
    return { outcome: 'completed', playedFrom: 0, playedTo: 240_000 };
  };

  it('plays a different ambient sound each session, skipping paused sounds and videos', async () => {
    vi.useFakeTimers();
    const played: string[] = [];
    const { svc } = talkback({
      sounds: [
        sound('classical', 'ambient'),
        sound('forest', 'ambient'),
        sound('noisy', 'ambient', false, { paused: true }),
        sound('fish', 'ambient', false, { isVideo: true }),
      ],
      playBackground: completing(played),
    });
    expect(svc.startAmbient('schedule', 'k').started).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(svc.ambientStatus().soundName).toBe('classical');
    // 45 min session (the last 4-min piece runs to 48 min) + 15 min break, then the next sound.
    await vi.advanceTimersByTimeAsync(64 * 60_000);
    expect(svc.ambientStatus().soundName).toBe('forest');
    expect(new Set(played)).toEqual(new Set(['classical.mp3', 'forest.mp3']));
    svc.stopAmbient();
  });

  it('keeps playing the chosen sound when one is set in Cài đặt', async () => {
    vi.useFakeTimers();
    const played: string[] = [];
    const { svc } = talkback({
      sounds: [sound('classical', 'ambient'), sound('forest', 'ambient')],
      audio: { ambientSoundId: 'forest' },
      playBackground: completing(played),
    });
    svc.startAmbient('schedule', 'k');
    await vi.advanceTimersByTimeAsync(121 * 60_000);
    expect(new Set(played)).toEqual(new Set(['forest.mp3']));
    svc.stopAmbient();
  });
});

describe('screen time', () => {
  afterEach(() => vi.useRealTimers());
  const videos = [
    sound('aquarium', 'other', false, { isVideo: true }),
    sound('parrots', 'other', true, { isVideo: true }),
  ];

  it('needs a page that shows video and a video marked without birds', () => {
    vi.useFakeTimers({ now: new Date('2026-11-02T03:00:00Z') }); // 10:00 in Vietnam
    expect(
      talkback({ sounds: videos }).svc.startScreen('schedule', { maxSec: 600 }).reason,
    ).toMatch(/bản cũ/);
    const onlyBirds = talkback({ sounds: [videos[1]!], supportsVideo: true });
    expect(onlyBirds.svc.startScreen('schedule', { maxSec: 600 }).reason).toMatch(/không có chim/);
  });

  it('shows no-bird videos muted, pauses music and counts screen time', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-02T03:00:00Z') });
    const played: { file: string; muted?: boolean; volume: number }[] = [];
    const playBackground: PlayBackground = (m, v, signal) =>
      new Promise((resolve) => {
        played.push({ ...(m as { file: string; muted?: boolean }), volume: v });
        const from = Date.now();
        const t = setTimeout(
          () => resolve({ outcome: 'completed', playedFrom: from, playedTo: Date.now() }),
          60_000,
        );
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(t);
            resolve({ outcome: 'stopped', playedFrom: from, playedTo: Date.now() });
          },
          { once: true },
        );
      });
    const onScreenEnd = vi.fn();
    const { svc, state } = talkback({
      sounds: [...videos, sound('classical', 'ambient')],
      supportsVideo: true,
      playBackground,
      onScreenEnd,
    });
    svc.startAmbient('schedule', 'k');
    expect(svc.startScreen('schedule', { maxSec: 300 }).started).toBe(true);
    expect(svc.ambientActive).toBe(false);
    await vi.advanceTimersByTimeAsync(301_000);
    expect(played.every((p) => p.file === 'aquarium.mp4' && p.muted && p.volume === 0)).toBe(true);
    expect(onScreenEnd).toHaveBeenCalled();
    expect(svc.screenStatus().playing).toBe(false);
    expect(state.get().screenDay?.usedSec).toBeGreaterThanOrEqual(290);
  });

  it('stops at the daily limit and never shows video at night', () => {
    vi.useFakeTimers({ now: new Date('2026-11-02T03:00:00Z') });
    const used = talkback({
      sounds: videos,
      supportsVideo: true,
      state: { screenDay: { day: '2026-11-02', usedSec: GUARDRAILS.DAILY_AUTOMATED_SCREEN_SEC } },
    });
    expect(used.svc.startScreen('schedule', { maxSec: 600 }).reason).toMatch(/30 phút/);
    vi.setSystemTime(new Date('2026-11-02T13:00:00Z')); // 20:00
    const night = talkback({ sounds: videos, supportsVideo: true });
    expect(night.svc.startScreen('schedule', { maxSec: 600 }).reason).toMatch(/19:00/);
  });

  it('plays the cockatiel clips in turn with sound until the time is up, then stops', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-02T03:00:00Z') });
    const played: { file: string; muted?: boolean; volume: number }[] = [];
    const playBackground: PlayBackground = (m, v) => {
      played.push({ ...(m as { file: string; muted?: boolean }), volume: v });
      const from = Date.now();
      return new Promise((resolve) =>
        setTimeout(
          () => resolve({ outcome: 'completed', playedFrom: from, playedTo: Date.now() }),
          16_000,
        ),
      );
    };
    const onScreenEnd = vi.fn();
    const { svc } = talkback({
      sounds: [
        sound('aquarium', 'other', false, { isVideo: true }),
        sound('tiel', 'other', true, { isVideo: true, companion: true }),
        sound('tiel2', 'other', true, { isVideo: true, companion: true }),
      ],
      audio: { talkVolumePercent: 70 },
      supportsVideo: true,
      playBackground,
      onScreenEnd,
    });
    expect(svc.startScreen('schedule', { maxSec: 900 }).started).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(svc.screenAudible).toBe(true);
    await vi.advanceTimersByTimeAsync(900_000);
    expect(played.length).toBeGreaterThan(50);
    expect(played.slice(0, 3).map((p) => p.file)).toEqual(['tiel.mp4', 'tiel2.mp4', 'tiel.mp4']);
    expect(played.every((p) => !p.muted && p.volume === 70)).toBe(true);
    expect(svc.screenStatus().playing).toBe(false);
    expect(svc.screenAudible).toBe(false);
    expect(onScreenEnd).toHaveBeenCalled();
  });

  it('carries on with the next clip at the next screen time', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-02T03:00:00Z') });
    const played: string[] = [];
    const playBackground: PlayBackground = (m, _v, signal) =>
      new Promise((resolve) => {
        played.push((m as { file: string }).file);
        const from = Date.now();
        const done = (outcome: 'completed' | 'stopped') =>
          resolve({ outcome, playedFrom: from, playedTo: Date.now() });
        const t = setTimeout(() => done('completed'), 16_000);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(t);
            done('stopped');
          },
          { once: true },
        );
      });
    const { svc } = talkback({
      sounds: ['a', 'b', 'c'].map((n) =>
        sound(n, 'other', true, { isVideo: true, companion: true }),
      ),
      supportsVideo: true,
      playBackground,
    });
    svc.startScreen('schedule', { maxSec: 60 });
    await vi.advanceTimersByTimeAsync(20_000);
    svc.stopScreen();
    await vi.advanceTimersByTimeAsync(1000);
    expect(played).toEqual(['a.mp4', 'b.mp4']);
    svc.startScreen('schedule', { maxSec: 60 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(played[2]).toBe('c.mp4');
    svc.stopScreen();
    await vi.advanceTimersByTimeAsync(1000);
  });

  it('the button works after the automated limit, stops when asked and after its time', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-02T03:00:00Z') });
    const stopped: boolean[] = [];
    const playBackground: PlayBackground = (_m, _v, signal) =>
      new Promise((resolve) =>
        signal.addEventListener(
          'abort',
          () => {
            stopped.push(true);
            resolve({ outcome: 'stopped' });
          },
          { once: true },
        ),
      );
    const { svc, state } = talkback({
      sounds: [sound('tiel', 'other', true, { isVideo: true, companion: true })],
      state: { screenDay: { day: '2026-11-02', usedSec: 1800 } },
      supportsVideo: true,
      playBackground,
    });
    expect(svc.startScreen('schedule', { maxSec: 900 }).started).toBe(false);
    expect(svc.startScreen('ios', { maxSec: 900 }).started).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    svc.stopScreen();
    await vi.advanceTimersByTimeAsync(1000);
    expect(svc.screenStatus().playing).toBe(false);
    expect(stopped).toHaveLength(1);
    expect(state.get().screenDay?.usedSec).toBe(1800);
  });

  it('turns itself off when the time is up, even if a clip never ends', async () => {
    // Only the date is fake: the stop comes from a real AbortSignal.timeout.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-02T03:00:00Z') });
    const playBackground: PlayBackground = (_m, _v, signal) =>
      new Promise((resolve) =>
        signal.addEventListener('abort', () => resolve({ outcome: 'stopped' }), { once: true }),
      );
    const onScreenEnd = vi.fn();
    const { svc } = talkback({
      sounds: [sound('tiel', 'other', true, { isVideo: true, companion: true })],
      supportsVideo: true,
      playBackground,
      onScreenEnd,
    });
    expect(svc.startScreen('ios', { maxSec: 6 }).started).toBe(true);
    await vi.waitFor(() => expect(onScreenEnd).toHaveBeenCalled(), { timeout: 8000 });
    expect(svc.screenStatus().playing).toBe(false);
  }, 10_000);

  it('falls back to muted nature videos when the cockatiel clip is paused', () => {
    vi.useFakeTimers({ now: new Date('2026-11-02T03:00:00Z') });
    const { svc } = talkback({
      sounds: [
        sound('aquarium', 'other', false, { isVideo: true }),
        sound('tiel', 'other', true, { isVideo: true, companion: true, paused: true }),
      ],
      supportsVideo: true,
    });
    expect(svc.screenVideos().map((v) => v.id)).toEqual(['aquarium']);
    svc.stopScreen();
  });
});
