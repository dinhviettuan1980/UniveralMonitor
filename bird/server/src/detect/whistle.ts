import type { WavFormat } from '../stream/wav.js';
import { parseWavHeader } from '../stream/wav.js';

/**
 * Whistle analysis: a pitch tracker for pure-tone whistles and a melody matcher
 * that tells which library whistle a recording sounds like.
 *
 * Cockatiel whistles (and the library's synthesized whistles) are nearly pure
 * tones between ~1.5 and 4 kHz. Speech, chatter and music are harmonic stacks
 * with most energy below that, so a frame counts as a whistle only when one
 * peak in the band dominates both the rest of the band and everything below it.
 */

export const WHISTLE_BAND_HZ = { min: 1400, max: 4500 } as const;
/** Frames quieter than this are never whistles. */
const MIN_FRAME_DB = -50;
/** Peak vs median magnitude in the band. */
const MIN_PEAK_TO_MEDIAN = 20;
/** Peak vs the strongest component between 300 Hz and 0.8 × the peak (rejects harmonics). */
const MIN_PEAK_TO_LOW = 2;
/** Shorter tonal runs are clicks, not notes. */
const MIN_NOTE_SEC = 0.08;
/** Notes closer than this belong to the same phrase. */
const MAX_PHRASE_GAP_SEC = 0.3;
const MAX_PHRASE_SEC = 8;
/** A phrase must be at least this share of a melody's length to be compared with it. */
const MIN_LENGTH_RATIO = 0.4;
/** DTW penalty (semitones) for stretching one side, so a single note cannot absorb a melody. */
const STRETCH_PENALTY = 0.5;
const MAX_FRAME_COST = 6;
/** Phrase-to-melody score counted as "sounds like it". */
export const MATCH_MIN_SCORE = 0.6;

export interface PitchFrame {
  /** Frame start, seconds from the start of the input. */
  t: number;
  /** Whistle pitch in Hz, or null when the frame is not a whistle. */
  hz: number | null;
}

/** Streaming whistle pitch tracker (Hann-windowed FFT, ~46 ms frames, 50 % overlap). */
export class PitchTracker {
  readonly size: number;
  readonly hop: number;
  readonly frameSec: number;
  private readonly buf: Float64Array;
  private readonly window: Float64Array;
  private readonly re: Float64Array;
  private readonly im: Float64Array;
  private fill = 0;
  private consumed = 0;

  constructor(
    readonly sampleRate: number,
    private readonly onFrame: (f: PitchFrame) => void,
  ) {
    let n = 256;
    while (n < sampleRate * 0.04) n *= 2;
    this.size = n;
    this.hop = n / 2;
    this.frameSec = this.hop / sampleRate;
    this.buf = new Float64Array(n);
    this.re = new Float64Array(n);
    this.im = new Float64Array(n);
    this.window = new Float64Array(n);
    for (let i = 0; i < n; i++) this.window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
  }

  push(samples: Float32Array | Float64Array): void {
    for (let i = 0; i < samples.length; i++) {
      this.buf[this.fill++] = samples[i]!;
      if (this.fill === this.size) {
        this.onFrame({ t: this.consumed / this.sampleRate, hz: this.analyze() });
        this.buf.copyWithin(0, this.hop);
        this.fill = this.size - this.hop;
        this.consumed += this.hop;
      }
    }
  }

  private analyze(): number | null {
    const n = this.size;
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const v = this.buf[i]!;
      sum += v * v;
      this.re[i] = v * this.window[i]!;
      this.im[i] = 0;
    }
    if (10 * Math.log10(sum / n + 1e-12) < MIN_FRAME_DB) return null;
    fft(this.re, this.im);
    const binHz = this.sampleRate / n;
    const mag = (k: number) => Math.hypot(this.re[k]!, this.im[k]!);
    const kMin = Math.ceil(WHISTLE_BAND_HZ.min / binHz);
    const kMax = Math.min(n / 2 - 2, Math.floor(WHISTLE_BAND_HZ.max / binHz));
    if (kMax <= kMin + 4) return null;
    const band: number[] = [];
    let peakK = kMin;
    for (let k = kMin; k <= kMax; k++) {
      const m = mag(k);
      band.push(m);
      if (m > band[peakK - kMin]!) peakK = k;
    }
    const peak = band[peakK - kMin]!;
    const median = [...band].sort((a, b) => a - b)[band.length >> 1]!;
    if (peak < MIN_PEAK_TO_MEDIAN * (median + 1e-12)) return null;
    let low = 0;
    for (let k = Math.ceil(300 / binHz); k < peakK * 0.8; k++) low = Math.max(low, mag(k));
    if (peak < MIN_PEAK_TO_LOW * low) return null;
    // Parabolic interpolation around the peak bin.
    const a = mag(peakK - 1);
    const c = mag(peakK + 1);
    const d = a - 2 * peak + c;
    const offset = d === 0 ? 0 : (0.5 * (a - c)) / d;
    return (peakK + offset) * binHz;
  }
}

/** In-place iterative radix-2 FFT. */
function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j]!, re[i]!];
      [im[i], im[j]] = [im[j]!, im[i]!];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k;
        const b = a + len / 2;
        const xr = re[b]! * cr - im[b]! * ci;
        const xi = re[b]! * ci + im[b]! * cr;
        re[b] = re[a]! - xr;
        im[b] = im[a]! - xi;
        re[a] = re[a]! + xr;
        im[a] = im[a]! + xi;
        const t = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = t;
      }
    }
  }
}

/** Interleaved integer PCM → mono float samples in [-1, 1]. */
export function pcmToMono(pcm: Buffer, format: WavFormat): Float32Array {
  const bytes = format.bitsPerSample / 8;
  const ch = Math.max(1, format.channels);
  const frames = Math.floor(pcm.length / (bytes * ch));
  const out = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let s = 0;
    for (let c = 0; c < ch; c++) {
      const i = (f * ch + c) * bytes;
      s +=
        bytes === 1
          ? (pcm.readUInt8(i) - 128) / 128
          : bytes === 2
            ? pcm.readInt16LE(i) / 32768
            : pcm.readInt32LE(i) / 2147483648;
    }
    out[f] = s / ch;
  }
  return out;
}

/** Pitch frames of a whole WAV file, optionally skipping its first `skipSec` seconds. */
export function wavPitchFrames(
  wav: Buffer,
  skipSec = 0,
): { frames: PitchFrame[]; frameSec: number } {
  const parsed = parseWavHeader(wav);
  if (!parsed || parsed.format.audioFormat !== 1) return { frames: [], frameSec: 0.023 };
  const samples = pcmToMono(wav.subarray(parsed.dataOffset), parsed.format);
  const skip = Math.min(samples.length, Math.round(skipSec * parsed.format.sampleRate));
  const frames: PitchFrame[] = [];
  const tracker = new PitchTracker(parsed.format.sampleRate, (f) => frames.push(f));
  tracker.push(samples.subarray(skip));
  return { frames, frameSec: tracker.frameSec };
}

export function hzToSemitone(hz: number): number {
  return 69 + 12 * Math.log2(hz / 440);
}

/** A run of whistled notes; `semis` holds one pitch (semitones) per voiced frame. */
export interface Phrase {
  start: number;
  end: number;
  semis: number[];
}

/** Group voiced frames into notes (one-frame dropouts bridged) and notes into phrases. */
export function toPhrases(frames: PitchFrame[], frameSec: number): Phrase[] {
  const notes: { start: number; end: number; semis: number[] }[] = [];
  let cur: { start: number; end: number; semis: number[] } | undefined;
  let misses = 0;
  const close = () => {
    if (cur && cur.end - cur.start >= MIN_NOTE_SEC) notes.push(cur);
    cur = undefined;
  };
  for (const f of frames) {
    if (f.hz !== null) {
      cur ??= { start: f.t, end: f.t, semis: [] };
      cur.semis.push(hzToSemitone(f.hz));
      cur.end = f.t + frameSec;
      misses = 0;
    } else if (cur && ++misses > 1) {
      close();
    }
  }
  close();
  const phrases: Phrase[] = [];
  for (const n of notes) {
    const last = phrases[phrases.length - 1];
    if (last && n.start - last.end <= MAX_PHRASE_GAP_SEC && n.end - last.start <= MAX_PHRASE_SEC) {
      last.end = n.end;
      last.semis.push(...n.semis);
    } else {
      phrases.push({ start: n.start, end: n.end, semis: [...n.semis] });
    }
  }
  return phrases;
}

/** Seconds of whistling among the frames. */
export function whistleSeconds(frames: PitchFrame[], frameSec: number): number {
  return frames.filter((f) => f.hz !== null).length * frameSec;
}

/** A library whistle reduced to its pitch contour, relative to its own median. */
export interface MelodyTemplate {
  soundId: string;
  name: string;
  contour: number[];
}

export function templateFrom(
  soundId: string,
  name: string,
  frames: PitchFrame[],
): MelodyTemplate | undefined {
  const semis = frames.flatMap((f) => (f.hz === null ? [] : [hzToSemitone(f.hz)]));
  if (semis.length < 4) return undefined;
  return { soundId, name, contour: centered(semis) };
}

function median(values: number[]): number {
  return [...values].sort((a, b) => a - b)[values.length >> 1]!;
}

function centered(values: number[]): number[] {
  const m = median(values);
  return values.map((v) => v - m);
}

/**
 * How much `semis` (a phrase) sounds like `template`, 0..1. Key-invariant (both
 * are centred on their median) and tempo-tolerant (subsequence DTW: the whole
 * melody must be traced somewhere inside the phrase). 1 = same tune; a flat
 * whistle scores ~0 against any melody that moves.
 */
export function melodyScore(semis: number[], template: number[]): number {
  const m = template.length;
  const n = semis.length;
  if (m === 0 || n < m * MIN_LENGTH_RATIO) return 0;
  const x = centered(semis);
  const cost = (i: number, j: number) => Math.min(MAX_FRAME_COST, Math.abs(template[i]! - x[j]!));
  // D[i][j]: best cost aligning template[0..i] ending at phrase[j]; L: path length.
  let prevD = new Float64Array(n);
  let prevL = new Float64Array(n);
  for (let j = 0; j < n; j++) {
    prevD[j] = cost(0, j);
    prevL[j] = 1;
  }
  for (let i = 1; i < m; i++) {
    const D = new Float64Array(n);
    const L = new Float64Array(n);
    for (let j = 0; j < n; j++) {
      const c = cost(i, j);
      let best = prevD[j]! + c + STRETCH_PENALTY; // template advances, phrase holds
      let len = prevL[j]! + 1;
      if (j > 0) {
        const diag = prevD[j - 1]! + c;
        if (diag < best) {
          best = diag;
          len = prevL[j - 1]! + 1;
        }
        const left = D[j - 1]! + c + STRETCH_PENALTY; // phrase advances, template holds
        if (left < best) {
          best = left;
          len = L[j - 1]! + 1;
        }
      }
      D[j] = best;
      L[j] = len;
    }
    prevD = D;
    prevL = L;
  }
  let avg = Infinity;
  for (let j = 0; j < n; j++) avg = Math.min(avg, prevD[j]! / prevL[j]!);
  const spread = Math.max(1.5, template.reduce((s, v) => s + Math.abs(v), 0) / m);
  return Math.max(0, Math.min(1, 1 - avg / spread));
}

/** Window sizes (share of the melody) tried when looking for a partial imitation. */
const PARTIAL_WINDOWS = [0.3, 0.45, 0.6];
/** A window must span at least this many semitones to be worth imitating. */
const PARTIAL_MIN_RANGE = 2;
/**
 * The phrase itself must move (mean distance from its median, semitones): a
 * steady one-note whistle would otherwise fit any window that is mostly one note.
 */
const PARTIAL_MIN_MOTION = 0.5;
export const PARTIAL_MIN_SCORE = 0.7;

/**
 * How well `semis` imitates some part (30–60 %) of `template`, 0..1. Birds often
 * pick up only a fragment first, e.g. the rising end of a call.
 */
export function partialScore(semis: number[], template: number[]): number {
  const m = template.length;
  const x = centered(semis);
  if (x.reduce((sum, v) => sum + Math.abs(v), 0) / x.length < PARTIAL_MIN_MOTION) return 0;
  let best = 0;
  for (const share of PARTIAL_WINDOWS) {
    const len = Math.max(4, Math.round(m * share));
    const step = Math.max(1, Math.floor(m / 20));
    for (let s = 0; s + len <= m; s += step) {
      const w = template.slice(s, s + len);
      if (Math.max(...w) - Math.min(...w) < PARTIAL_MIN_RANGE) continue;
      best = Math.max(best, melodyScore(semis, centered(w)));
    }
  }
  return best;
}

export interface MelodyCount {
  soundId: string;
  name: string;
  /** Phrases that sounded most like this melody (whole melody or a fragment). */
  count: number;
  /** Of `count`, phrases that imitated only a fragment. */
  partial: number;
  bestScore: number;
}

export interface WhistleAnalysis {
  whistleSec: number;
  phrases: number;
  /** Phrases that sounded like no library whistle. */
  unmatched: number;
  /** Per melody, most frequent first; only melodies matched at least once. */
  matches: MelodyCount[];
  /** Median pitch of the phrases (Hz), e.g. ~3100 when the bird repeats one high note. */
  typicalHz?: number;
}

/** Which library whistles the phrases in a recording sound like. */
export function analyzeWhistles(
  frames: PitchFrame[],
  frameSec: number,
  templates: MelodyTemplate[],
): WhistleAnalysis {
  const phrases = toPhrases(frames, frameSec).filter((p) => p.end - p.start >= 0.25);
  const counts = new Map<string, MelodyCount>();
  let unmatched = 0;
  const pick = (score: (t: MelodyTemplate) => number) => {
    let best: { t: MelodyTemplate; score: number } | undefined;
    for (const t of templates) {
      const s = score(t);
      if (!best || s > best.score) best = { t, score: s };
    }
    return best;
  };
  for (const p of phrases) {
    let best = pick((t) => melodyScore(p.semis, t.contour));
    let partial = false;
    if (!best || best.score < MATCH_MIN_SCORE) {
      best = pick((t) => partialScore(p.semis, t.contour));
      partial = true;
      if (!best || best.score < PARTIAL_MIN_SCORE) {
        unmatched++;
        continue;
      }
    }
    const c = counts.get(best.t.soundId) ?? {
      soundId: best.t.soundId,
      name: best.t.name,
      count: 0,
      partial: 0,
      bestScore: 0,
    };
    c.count++;
    if (partial) c.partial++;
    else c.bestScore = Math.max(c.bestScore, Math.round(best.score * 100) / 100);
    counts.set(best.t.soundId, c);
  }
  const medians = phrases.map((p) => median(p.semis)).sort((a, b) => a - b);
  return {
    whistleSec: Math.round(whistleSeconds(frames, frameSec) * 10) / 10,
    phrases: phrases.length,
    unmatched,
    ...(medians.length
      ? { typicalHz: Math.round((440 * 2 ** ((median(medians) - 69) / 12)) / 10) * 10 }
      : {}),
    matches: [...counts.values()].sort((a, b) => b.count - a.count || b.bestScore - a.bestScore),
  };
}

/** "giống “Huýt sáo gọi nhau” 12 lần, “Kìa con bướm vàng” 2 lần" (Vietnamese summary). */
export function describeMatches(a: WhistleAnalysis): string {
  if (a.phrases === 0) return 'không có tiếng huýt rõ';
  const parts = a.matches.map(
    (m) =>
      `“${m.name}” ${m.count} lần` +
      (m.partial === m.count ? ' (một đoạn)' : m.partial ? ` (${m.partial} lần chỉ một đoạn)` : ''),
  );
  const pitch = a.typicalHz ? `; cao độ hay gặp ~${(a.typicalHz / 1000).toFixed(1)} kHz` : '';
  if (!parts.length) return `${a.phrases} câu huýt, chưa giống câu mẫu nào${pitch}`;
  return (
    `giống ${parts.join(', ')}` +
    (a.unmatched ? `; ${a.unmatched}/${a.phrases} câu không giống câu mẫu nào` : '') +
    pitch
  );
}
