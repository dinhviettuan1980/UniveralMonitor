import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RUNTIME_SETTINGS, type RuntimeSettings } from '@birdmonitor/shared';
import { buildDailyReport, sparkline } from '../src/app/daily-report.js';
import { probeDurationSec, runFfmpeg } from '../src/capture/ffmpeg.js';
import { AutoReply } from '../src/detect/auto-reply.js';
import { Scheduler, type SchedulerOptions } from '../src/schedule/scheduler.js';
import { streamingWavHeader } from '../src/stream/wav.js';
import { loudSeconds } from '../src/training/training-service.js';

const noop = () => undefined;
const log = { info: noop, warn: noop, error: noop, debug: noop } as never;

function wav(seconds: { loud: boolean; sec: number }[]): Buffer {
  const rate = 8000;
  const pcm: Buffer[] = seconds.map(({ loud, sec }) => {
    const b = Buffer.alloc(rate * sec * 2);
    for (let i = 0; i < rate * sec; i++) {
      const v = loud ? Math.round(16000 * Math.sin((2 * Math.PI * 2000 * i) / rate)) : 0;
      b.writeInt16LE(v, i * 2);
    }
    return b;
  });
  const header = streamingWavHeader({
    audioFormat: 1,
    channels: 1,
    sampleRate: rate,
    bitsPerSample: 16,
    blockAlign: 2,
  });
  return Buffer.concat([header, ...pcm]);
}

describe('loudSeconds', () => {
  it('measures only the part above the threshold', () => {
    const w = wav([
      { loud: false, sec: 2 },
      { loud: true, sec: 1 },
      { loud: false, sec: 2 },
    ]);
    expect(loudSeconds(w, -30)).toBeCloseTo(1, 1);
    expect(loudSeconds(wav([{ loud: false, sec: 3 }]), -30)).toBe(0);
  });
});

describe('daily report', () => {
  const activity = {
    day: '2026-10-01',
    loudSecByHour: Array(24).fill(0),
    contactCallsByHour: Array(24).fill(0),
    motionSamplesByHour: Array(24).fill(0),
    movingByHour: Array(24).fill(0),
  };
  activity.motionSamplesByHour[10] = 240;
  activity.movingByHour[10] = 60;
  activity.motionSamplesByHour[11] = 240;
  activity.movingByHour[11] = 12;
  activity.loudSecByHour[8] = 300;
  activity.contactCallsByHour[9] = 3;
  activity.contactCallsByHour[16] = 1;

  it('summarises calls, lessons and media', () => {
    const text = buildDailyReport({
      activity,
      training: [
        {
          id: '1',
          startedAt: '2026-10-01T00:00:00Z',
          soundName: 'hello',
          plays: 12,
          responses: [{ path: '/x', at: '2026-10-01T00:01:00Z', loudSec: 1 }],
        },
      ],
      automatedMediaSec: 3600,
      dailyLimitSec: 14_400,
      nightFrights: 0,
    });
    expect(text).toContain('Gọi bạn: 4 lần (nhiều nhất lúc 9h)');
    expect(text).toContain('sôi nổi nhất 8h–9h');
    expect(text).toContain('1 buổi, phát câu mẫu 12 lần, vẹt đáp 1 lần');
    expect(text).not.toContain('hoảng đêm');
    expect(text).toContain('Cử động: 15% thời gian quan sát, nhiều nhất lúc 10h');
  });

  it('draws a flat sparkline for a silent day', () => {
    expect(sparkline([0, 0, 0])).toBe('▁▁▁');
    expect(sparkline([0, 5, 10])).toBe('▁▅█');
  });
});

describe('AutoReply', () => {
  afterEach(() => vi.useRealTimers());

  function setup(ownerActsAfterCall = false) {
    vi.useFakeTimers();
    const settings: RuntimeSettings = structuredClone(DEFAULT_RUNTIME_SETTINGS);
    settings.detection.contactCall.autoReplyEnabled = true;
    const played: string[] = [];
    let ownerAt = 0;
    const reply = new AutoReply({
      settings: { get: () => settings },
      talkback: {
        get lastOwnerActionAt() {
          return ownerAt;
        },
        playSound: async (id: string) => {
          played.push(id);
          return {} as never;
        },
      },
      library: { list: () => [{ id: 'w', category: 'whistle' }] as never },
      events: { info: noop } as never,
      log,
    });
    const owner = () => (ownerAt = Date.now());
    return { reply, played, owner, ownerActsAfterCall };
  }

  it('whistles back after the delay when the owner did not react', async () => {
    const { reply, played } = setup();
    reply.onContactCall();
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(played).toEqual(['w']);
  });

  it('stays quiet when the owner answered, and rate-limits', async () => {
    const { reply, played, owner } = setup();
    reply.onContactCall();
    await vi.advanceTimersByTimeAsync(60_000);
    owner();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(played).toEqual([]);

    reply.onContactCall();
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(played).toEqual(['w']);
    reply.onContactCall(); // within 30 min of the last reply
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(played).toEqual(['w']);
  });
});

describe('Scheduler play_sound', () => {
  it('plays the entry sound for its duration, replacing ambient audio', async () => {
    const settings: RuntimeSettings = structuredClone(DEFAULT_RUNTIME_SETTINGS);
    settings.schedule.entries.push({
      id: 'jazz',
      time: '09:00',
      action: 'play_sound',
      enabled: true,
      soundId: 'jazz-1',
      durationMin: 20,
    });
    const calls: unknown[] = [];
    const s = new Scheduler({
      settings: { get: () => settings, onChange: () => noop },
      talkback: {
        stopAmbient: (r: string) => calls.push(['stop', r]),
        startAmbient: (_src: string, key: string, opts: unknown) => {
          calls.push(['start', key.slice(-4), opts]);
          return { started: true };
        },
      },
      events: { info: noop, error: noop },
      log,
      timezone: 'Asia/Saigon',
    } as unknown as SchedulerOptions);
    await s.runEntryNow('jazz');
    expect(calls).toEqual([
      ['stop', 'schedule'],
      ['start', 'jazz', { soundId: 'jazz-1', maxSec: 1200 }],
    ]);
  });
});

describe('TrainingService curriculum', () => {
  async function setup(training: Partial<RuntimeSettings['training']>) {
    const { TrainingService } = await import('../src/training/training-service.js');
    let settings: RuntimeSettings = structuredClone(DEFAULT_RUNTIME_SETTINGS);
    settings.training = { ...settings.training, ...training };
    const sounds = ['ten', 'hello', 'chao', 'bye'].map((id) => ({
      id,
      name: id,
      category: 'voice',
      containsBirdVideo: false,
    }));
    const svc = new TrainingService({
      settings: {
        get: () => settings,
        patch: async (p: { training: Partial<RuntimeSettings['training']> }) => {
          settings = { ...settings, training: { ...settings.training, ...p.training } };
          return settings;
        },
      },
      library: {
        list: () => sounds,
        get: (id: string) => {
          const s = sounds.find((x) => x.id === id);
          if (!s) throw new Error('missing');
          return s;
        },
      },
      paths: { trainingFile: '/dev/null' },
      events: { info: noop },
    } as never);
    return svc;
  }

  it('teaches curriculum[stage] and reviews the phrases before it', async () => {
    const svc = await setup({ curriculum: ['ten', 'hello', 'chao'], stage: 1 });
    expect(svc.phrase()?.name).toBe('hello');
    expect(svc.learned().map((s) => s.name)).toEqual(['ten']);
  });

  it('moves forward when the bird learned a phrase, never past the end', async () => {
    const svc = await setup({ curriculum: ['ten', 'hello'], stage: 0 });
    expect((await svc.advance(1))?.name).toBe('hello');
    expect((await svc.advance(1))?.name).toBe('hello');
    expect((await svc.advance(-1))?.name).toBe('ten');
  });

  it('falls back to the single phrase without a curriculum', async () => {
    const svc = await setup({ curriculum: [], soundId: 'bye' });
    expect(svc.phrase()?.name).toBe('bye');
    expect(svc.learned()).toEqual([]);
  });
});

describe('lessons with a picture', () => {
  const bins = { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' };
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'lesson-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function setup(o: { clips: boolean; canShowVideo?: boolean }) {
    const { TrainingService } = await import('../src/training/training-service.js');
    const phrase = path.join(dir, 'phrase.mp3');
    const clip = path.join(dir, 'clip.mp4');
    await runFfmpeg(bins, ['-f', 'lavfi', '-i', 'sine=1200:d=1', phrase], 30_000);
    await runFfmpeg(
      bins,
      ['-f', 'lavfi', '-i', 'testsrc=s=160x284:r=10:d=2', '-pix_fmt', 'yuv420p', clip],
      30_000,
    );
    const sounds = [
      { id: 'call', name: 'Gọi nhau', category: 'whistle', durationSec: 1 },
      ...(o.clips
        ? [
            {
              id: 'c1',
              name: 'Clip',
              category: 'other',
              durationSec: 2,
              isVideo: true,
              lessonOf: 'call',
            },
          ]
        : []),
    ];
    const media: { lessonVideo?: { file: string; durationSec: number } }[] = [];
    const settings = structuredClone(DEFAULT_RUNTIME_SETTINGS);
    settings.training = { ...settings.training, curriculum: ['call'], sessionMin: 1, gapSec: 1 };
    const talkback = {
      canShowVideo: o.canShowVideo ?? true,
      playAutomatedOnce: async (
        _id: string,
        _signal: AbortSignal,
        lessonVideo?: { file: string; durationSec: number; onStarted?: () => void },
      ) => {
        media.push({ lessonVideo });
        lessonVideo?.onStarted?.();
        await new Promise((r) => setTimeout(r, 1700));
        if (media.length >= 2) svc.stop();
        return { played: true };
      },
    };
    const svc = new TrainingService({
      settings: { get: () => settings },
      library: {
        list: () => sounds,
        get: (id: string) => sounds.find((s) => s.id === id),
        media: (id: string) => ({ file: id === 'call' ? phrase : clip }),
      },
      talkback,
      bins,
      paths: { trainingFile: path.join(dir, 'training.json'), training: dir, tmp: dir },
      events: { info: noop },
      bus: { emit: noop },
      log: { warn: noop, info: noop },
      timezone: 'Asia/Saigon',
    } as never);
    await svc.load();
    const listen = vi.fn(async () => undefined);
    (svc as unknown as { listen: typeof listen }).listen = listen;
    return { svc, media, listen };
  }

  it('plays a video of phrase + silence and listens while the clip plays on', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-02T03:00:00Z') });
    const { svc, media, listen } = await setup({ clips: true });
    const session = await svc.runSession('schedule');
    expect(session.plays).toBe(2);
    expect(listen).toHaveBeenCalledTimes(2);
    expect(media[0]!.lessonVideo?.durationSec).toBe(2.5);
    // Each repetition's file is gone after playing; the prepared clip stays for next time.
    const left = await readdir(dir);
    expect(left.filter((f) => f.startsWith('lesson-'))).toEqual([]);
    expect(left).toContain('clip-c1.mp4');
    vi.useRealTimers();
  }, 30_000);

  it('stays an audio lesson without clips or on a phone that cannot show them', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-02T03:00:00Z') });
    const none = await setup({ clips: false });
    (
      none.svc as unknown as { o: { talkback: { playAutomatedOnce: unknown } } }
    ).o.talkback.playAutomatedOnce = async () => {
      none.media.push({});
      none.svc.stop();
      return { played: true };
    };
    await none.svc.runSession('schedule');
    expect(none.media[0]!.lessonVideo).toBeUndefined();
    const old = await setup({ clips: true, canShowVideo: false });
    (
      old.svc as unknown as { o: { talkback: { playAutomatedOnce: unknown } } }
    ).o.talkback.playAutomatedOnce = async () => {
      old.media.push({});
      old.svc.stop();
      return { played: true };
    };
    await old.svc.runSession('schedule');
    expect(old.media[0]!.lessonVideo).toBeUndefined();
    vi.useRealTimers();
  }, 30_000);

  it('says the repetition without a picture when the phone cannot show it', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-02T03:00:00Z') });
    const { svc, media, listen } = await setup({ clips: true });
    (
      svc as unknown as { o: { talkback: { playAutomatedOnce: unknown } } }
    ).o.talkback.playAutomatedOnce = async (
      _id: string,
      _signal: AbortSignal,
      lessonVideo?: { file: string; durationSec: number },
    ) => {
      media.push({ lessonVideo });
      if (lessonVideo) throw new Error('không phát được âm thanh: The surface has been released');
      svc.stop();
      return { played: true };
    };
    const session = await svc.runSession('schedule');
    expect(media.map((m) => !!m.lessonVideo)).toEqual([true, false]);
    expect(session.plays).toBe(1);
    expect(session.note).toBe('Đã dừng');
    expect(listen).toHaveBeenCalledTimes(0);
    expect((await readdir(dir)).filter((f) => f.startsWith('lesson-'))).toEqual([]);
    vi.useRealTimers();
  }, 30_000);

  it('makes a clean repetition video: phrase first, then silence', async () => {
    const { composeLessonVideo, prepareLessonClip } =
      await import('../src/training/lesson-video.js');
    const clip = path.join(dir, 'clip.mp4');
    const phrase = path.join(dir, 'phrase.mp3');
    await runFfmpeg(bins, ['-f', 'lavfi', '-i', 'sine=1200:d=1', phrase], 30_000);
    await runFfmpeg(
      bins,
      ['-f', 'lavfi', '-i', 'testsrc=s=160x284:r=10:d=2', '-pix_fmt', 'yuv420p', clip],
      30_000,
    );
    const prepared = path.join(dir, 'prepared.mp4');
    const sec = await prepareLessonClip(bins, { clip, clipSec: 2, out: prepared });
    expect(sec).toBe(90);
    expect(await probeDurationSec(bins, prepared)).toBeCloseTo(90, 0);
    const out = path.join(dir, 'rep.mp4');
    await composeLessonVideo(bins, { clip: prepared, offsetSec: 30, phrase, durationSec: 5, out });
    expect(await probeDurationSec(bins, out)).toBeCloseTo(5, 0);
  }, 60_000);
});
