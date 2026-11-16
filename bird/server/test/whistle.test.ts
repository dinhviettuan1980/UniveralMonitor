import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  analyzeWhistles,
  describeMatches,
  melodyScore,
  partialScore,
  PitchTracker,
  templateFrom,
  wavPitchFrames,
  type PitchFrame,
} from '../src/detect/whistle.js';
import { DataPaths } from '../src/storage/paths.js';
import type { AudioChunk } from '../src/stream/audio-hub.js';
import { streamingWavHeader, type WavFormat } from '../src/stream/wav.js';
import type { MelodyLibrary } from '../src/training/melodies.js';
import { loudSeconds } from '../src/training/training-service.js';
import { WhistleWatch } from '../src/training/whistle-watch.js';

const RATE = 44100;
const FORMAT: WavFormat = {
  audioFormat: 1,
  channels: 1,
  sampleRate: RATE,
  bitsPerSample: 16,
  blockAlign: 2,
};

type Part = { hz: number | number[] | null; sec: number; harmonics?: boolean; noise?: boolean };

/** Synthesize notes: fixed pitch, a glide [from, to], a harmonic stack, noise or silence. */
function synth(parts: Part[]): Float32Array {
  const total = Math.round(parts.reduce((s, p) => s + p.sec, 0) * RATE);
  const out = new Float32Array(total);
  let i = 0;
  let phase = 0;
  for (const p of parts) {
    const n = Math.round(p.sec * RATE);
    for (let k = 0; k < n; k++, i++) {
      if (p.noise) {
        out[i] = (Math.random() * 2 - 1) * 0.3;
        continue;
      }
      if (p.hz === null) continue;
      const hz = Array.isArray(p.hz) ? p.hz[0]! + ((p.hz[1]! - p.hz[0]!) * k) / n : p.hz;
      phase += (2 * Math.PI * hz) / RATE;
      out[i] = p.harmonics
        ? [1, 0.8, 0.6, 0.5, 0.4, 0.3].reduce(
            (s, a, h) => s + 0.1 * a * Math.sin(phase * (h + 1)),
            0,
          )
        : 0.4 * Math.sin(phase);
    }
  }
  return out;
}

function track(samples: Float32Array): { frames: PitchFrame[]; frameSec: number } {
  const frames: PitchFrame[] = [];
  const t = new PitchTracker(RATE, (f) => frames.push(f));
  t.push(samples);
  return { frames, frameSec: t.frameSec };
}

function toWav(samples: Float32Array): Buffer {
  const pcm = Buffer.alloc(samples.length * 2);
  samples.forEach((v, i) => pcm.writeInt16LE(Math.round(v * 32767), i * 2));
  return Buffer.concat([streamingWavHeader(FORMAT), pcm]);
}

const semi = (n: number) => 2093 * 2 ** (n / 12); // C7 + n semitones
/** "Kìa con bướm vàng": C D E C, C D E C. */
const BUTTERFLY: Part[] = [0, 2, 4, 0, 0, 2, 4, 0].map((n) => ({ hz: semi(n), sec: 0.35 }));
/** Rising three-step call. */
const CALL: Part[] = [
  { hz: semi(1), sec: 0.25 },
  { hz: semi(4), sec: 0.25 },
  { hz: [semi(6), semi(7)], sec: 0.5 },
];

function template(id: string, parts: Part[]) {
  return templateFrom(id, id, track(synth(parts)).frames)!;
}

describe('PitchTracker', () => {
  it('finds a pure whistle and its pitch', () => {
    const { frames } = track(synth([{ hz: 2500, sec: 1 }]));
    const voiced = frames.filter((f) => f.hz !== null);
    expect(voiced.length).toBeGreaterThan(frames.length * 0.8);
    for (const f of voiced) expect(f.hz!).toBeCloseTo(2500, -1);
  });

  it('ignores silence, noise and voice-like harmonic stacks', () => {
    const { frames } = track(
      synth([
        { hz: null, sec: 0.5 },
        { noise: true, hz: 0, sec: 1 },
        { hz: 600, sec: 1, harmonics: true },
      ]),
    );
    expect(frames.filter((f) => f.hz !== null).length).toBe(0);
  });
});

describe('melody matching', () => {
  const butterfly = template('butterfly', BUTTERFLY);
  const call = template('call', CALL);

  it('recognises a tune whistled in another key and tempo', () => {
    const lower = [-3, -1, 1, -3, -3, -1, 1, -3].map((n) => ({ hz: semi(n), sec: 0.45 }));
    const { frames } = track(synth(lower));
    const semis = frames.flatMap((f) => (f.hz ? [69 + 12 * Math.log2(f.hz / 440)] : []));
    expect(melodyScore(semis, butterfly.contour)).toBeGreaterThan(0.8);
    expect(melodyScore(semis, call.contour)).toBeLessThan(0.6);
  });

  it('does not match a flat whistle to a moving tune', () => {
    const { frames } = track(synth([{ hz: 2400, sec: 2 }]));
    const semis = frames.flatMap((f) => (f.hz ? [69 + 12 * Math.log2(f.hz / 440)] : []));
    expect(melodyScore(semis, butterfly.contour)).toBeLessThan(0.3);
    expect(partialScore(semis, butterfly.contour)).toBeLessThan(0.7);
  });

  it('recognises a fragment: the rising end of the call', () => {
    const swoop = track(synth([{ hz: [semi(4), semi(7)], sec: 0.3 }]));
    const semis = swoop.frames.flatMap((f) => (f.hz ? [69 + 12 * Math.log2(f.hz / 440)] : []));
    expect(partialScore(semis, call.contour)).toBeGreaterThanOrEqual(0.7);
  });

  it('counts phrases per tune in a recording', () => {
    const gap = { hz: null, sec: 0.6 };
    const { frames, frameSec } = track(
      synth([...CALL, gap, ...CALL, gap, ...BUTTERFLY, gap, { hz: 2600, sec: 1 }]),
    );
    const a = analyzeWhistles(frames, frameSec, [butterfly, call]);
    expect(a.phrases).toBe(4);
    expect(a.matches.map((m) => [m.name, m.count])).toEqual([
      ['call', 2],
      ['butterfly', 1],
    ]);
    expect(a.unmatched).toBe(1);
    expect(describeMatches(a)).toContain('“call” 2 lần');
  });

  it('reads WAV files and can skip the echo at the start', () => {
    const wav = toWav(
      synth([
        { hz: 3000, sec: 0.5 },
        { hz: null, sec: 2 },
      ]),
    );
    expect(wavPitchFrames(wav).frames.some((f) => f.hz !== null)).toBe(true);
    expect(wavPitchFrames(wav, 1.5).frames.some((f) => f.hz !== null)).toBe(false);
    expect(loudSeconds(wav, -30)).toBeGreaterThan(0.3);
    expect(loudSeconds(wav, -30, 1.5)).toBe(0);
  });
});

describe('WhistleWatch', () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  async function setup(busy = false) {
    dir = await mkdtemp(path.join(os.tmpdir(), 'whistle-'));
    const paths = new DataPaths(dir);
    await paths.ensure();
    let deliver: (c: AudioChunk) => void = () => undefined;
    const hub = {
      subscribe: (s: { deliver: (c: AudioChunk) => void }) => {
        deliver = s.deliver;
        return () => undefined;
      },
    };
    const events = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const noop = () => undefined;
    const watch = new WhistleWatch({
      audioHub: hub as never,
      melodies: { templates: async () => [] } as unknown as MelodyLibrary,
      speakerBusy: () => busy,
      ambientPlaying: () => false,
      paths,
      bins: { ffmpeg: 'false', ffprobe: 'false' } as never,
      events: events as never,
      log: { info: noop, warn: noop, error: noop, debug: noop } as never,
      timezone: 'Asia/Ho_Chi_Minh',
    });
    await watch.load();
    watch.start();
    deliver({ kind: 'header', data: streamingWavHeader(FORMAT), format: FORMAT });
    const feed = (samples: Float32Array) => {
      const wav = toWav(samples);
      // Deliver in 0.1 s chunks like the live stream.
      const pcm = wav.subarray(44);
      for (let i = 0; i < pcm.length; i += RATE / 5) {
        deliver({ kind: 'pcm', data: Buffer.from(pcm.subarray(i, i + RATE / 5)) });
      }
    };
    return { watch, feed, paths };
  }

  it('starts recording after a few seconds of whistling', async () => {
    const { watch, feed } = await setup();
    feed(
      synth([
        { hz: null, sec: 2 },
        { hz: 2500, sec: 2 },
      ]),
    );
    expect(watch.recording).toBe(false);
    feed(synth([{ hz: 2500, sec: 3 }]));
    expect(watch.recording).toBe(true);
    await watch.stop();
  });

  it('ignores whistles while our own sound is playing', async () => {
    const { watch, feed } = await setup(true);
    feed(synth([{ hz: 2500, sec: 8 }]));
    expect(watch.recording).toBe(false);
    await watch.stop();
  });

  it('ends after a minute of silence and drops bouts with too little whistling', async () => {
    const { watch, feed, paths } = await setup();
    feed(synth([{ hz: 2500, sec: 5 }]));
    expect(watch.recording).toBe(true);
    feed(synth([{ hz: null, sec: 62 }]));
    expect(watch.recording).toBe(false);
    await vi.waitFor(async () => expect(await readdir(paths.tmp)).toEqual([]));
    expect(watch.list()).toEqual([]);
  });
});
