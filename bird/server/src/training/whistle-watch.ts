import { randomUUID } from 'node:crypto';
import { createWriteStream, type WriteStream } from 'node:fs';
import { copyFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { WhistleBout } from '@birdmonitor/shared';
import { runFfmpeg, type FfmpegBins } from '../capture/ffmpeg.js';
import {
  analyzeWhistles,
  describeMatches,
  PitchTracker,
  pcmToMono,
  type PitchFrame,
} from '../detect/whistle.js';
import type { EventBus } from '../events/bus.js';
import type { Logger } from '../logger.js';
import type { AlertSink } from '../notify/types.js';
import type { EventLog } from '../storage/event-log.js';
import { JsonStore } from '../storage/json-store.js';
import type { DataPaths } from '../storage/paths.js';
import type { AudioHub } from '../stream/audio-hub.js';
import type { WavFormat } from '../stream/wav.js';
import { errorMessage } from '../util/errors.js';
import { localDate } from '../util/time.js';
import type { MelodyLibrary } from './melodies.js';

export interface WhistleWatchOptions {
  audioHub: AudioHub;
  melodies: MelodyLibrary;
  /** The phone is playing something we sent (sound, talk, lesson); ambient music excluded. */
  speakerBusy: () => boolean;
  ambientPlaying: () => boolean;
  paths: DataPaths;
  bins: FfmpegBins;
  events: EventLog;
  alerts?: AlertSink;
  bus?: EventBus;
  log: Logger;
  timezone: string;
  /** Each whistled frame (seconds), for the reaction meter. */
  onWhistle?: (sec: number) => void;
}

/** Whistled seconds within WINDOW_SEC that start a recording. */
export const START_WHISTLE_SEC = 4;
const WINDOW_SEC = 30;
/** Audio kept from before the start, so the first phrases are not lost. */
const PREROLL_SEC = 15;
/** A bout ends after this long without whistling … */
export const END_SILENCE_SEC = 60;
/** … or at this length. */
export const MAX_BOUT_SEC = 10 * 60;
/** Bouts with less whistling are dropped (noise, a single burst). */
const MIN_KEEP_WHISTLE_SEC = 8;
/** Our own playback reaches the microphone a few seconds late (stream latency). */
const BUSY_TAIL_SEC = 4;
const MAX_BOUTS = 60;
const ALERT_MIN_WHISTLE_SEC = 20;
const MAX_ALERTS_PER_DAY = 4;

const storeSchema = z.object({ bouts: z.array(z.custom<WhistleBout>()) });

interface Bout {
  id: string;
  startedAt: number;
  startT: number;
  lastVoicedT: number;
  frames: PitchFrame[];
  raw: string;
  stream: WriteStream;
  duringAmbient: boolean;
}

/**
 * Listens to the shared microphone stream for sustained whistling outside
 * lessons. When the bird whistles for a while, records from a little before the
 * start until it has been quiet for a minute (max 10 minutes), then compares the
 * phrases with the library whistles and logs which tune it was.
 */
export class WhistleWatch {
  private readonly store: JsonStore<z.infer<typeof storeSchema>>;
  private unsubscribe: (() => void) | undefined;
  private format: WavFormat | undefined;
  private tracker: PitchTracker | undefined;
  private voiced: number[] = [];
  private recent: PitchFrame[] = [];
  private preroll: Buffer[] = [];
  private prerollBytes = 0;
  private busyUntilT = -Infinity;
  private bout: Bout | undefined;
  private startPending = false;
  private readonly alertedDays = new Map<string, number>();

  constructor(private readonly o: WhistleWatchOptions) {
    this.store = new JsonStore(o.paths.whistlesFile, storeSchema, () => ({ bouts: [] }));
  }

  async load(): Promise<void> {
    await this.store.load();
  }

  list(limit = 30): WhistleBout[] {
    return this.store.get().bouts.slice(0, limit);
  }

  get recording(): boolean {
    return this.bout !== undefined;
  }

  start(): void {
    this.unsubscribe = this.o.audioHub.subscribe({
      deliver: (c) => {
        if (c.kind === 'header') this.reset(c.format);
        else this.onPcm(c.data);
      },
      close: () => undefined,
    });
  }

  async stop(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    await this.finishBout();
  }

  private reset(format: WavFormat): void {
    void this.finishBout();
    if (format.audioFormat !== 1 || ![8, 16, 32].includes(format.bitsPerSample)) {
      this.format = undefined;
      this.tracker = undefined;
      return;
    }
    this.format = format;
    this.tracker = new PitchTracker(format.sampleRate, (f) => this.onFrame(f));
    this.voiced = [];
    this.recent = [];
    this.preroll = [];
    this.prerollBytes = 0;
    this.busyUntilT = -Infinity;
  }

  private onPcm(pcm: Buffer): void {
    const format = this.format;
    if (!format || !this.tracker) return;
    this.tracker.push(pcmToMono(pcm, format));
    if (this.startPending && !this.bout) this.startBout();
    this.startPending = false;
    if (this.bout) {
      this.bout.stream.write(pcm);
      return;
    }
    this.preroll.push(pcm);
    this.prerollBytes += pcm.length;
    const max = PREROLL_SEC * format.sampleRate * format.blockAlign;
    while (this.prerollBytes - this.preroll[0]!.length > max) {
      this.prerollBytes -= this.preroll.shift()!.length;
    }
  }

  private onFrame(frame: PitchFrame): void {
    if (this.o.speakerBusy()) this.busyUntilT = frame.t + BUSY_TAIL_SEC;
    const f: PitchFrame = frame.t < this.busyUntilT ? { t: frame.t, hz: null } : frame;
    if (f.hz !== null) this.o.onWhistle?.(this.tracker?.frameSec ?? 0.023);
    const bout = this.bout;
    if (bout) {
      // A lesson or our own sound started: whatever follows is not the bird alone.
      if (f.t < this.busyUntilT) {
        void this.finishBout();
        return;
      }
      bout.frames.push(f);
      if (f.hz !== null) bout.lastVoicedT = f.t;
      if (f.t - bout.lastVoicedT > END_SILENCE_SEC || f.t - bout.startT > MAX_BOUT_SEC) {
        void this.finishBout();
      }
      return;
    }
    this.recent.push(f);
    while (this.recent.length && this.recent[0]!.t < f.t - PREROLL_SEC) this.recent.shift();
    if (f.hz !== null) this.voiced.push(f.t);
    while (this.voiced.length && this.voiced[0]! < f.t - WINDOW_SEC) this.voiced.shift();
    const frameSec = this.tracker?.frameSec ?? 0.023;
    if (this.voiced.length * frameSec >= START_WHISTLE_SEC) this.startPending = true;
  }

  private startBout(): void {
    const id = `${Date.now()}-${randomUUID().slice(0, 6)}`;
    const raw = path.join(this.o.paths.tmp, `whistle-${id}.pcm`);
    const stream = createWriteStream(raw);
    stream.on('error', (err) => this.o.log.warn({ err: errorMessage(err) }, 'ghi tiếng huýt lỗi'));
    for (const b of this.preroll) stream.write(b);
    const fmt = this.format!;
    const prerollSec = this.prerollBytes / (fmt.sampleRate * fmt.blockAlign);
    const frames = [...this.recent];
    const startT = frames[0]?.t ?? 0;
    this.bout = {
      id,
      startedAt: Date.now() - prerollSec * 1000,
      startT,
      lastVoicedT: this.voiced[this.voiced.length - 1] ?? startT,
      frames,
      raw,
      stream,
      duringAmbient: this.o.ambientPlaying(),
    };
    this.preroll = [];
    this.prerollBytes = 0;
    this.recent = [];
    this.voiced = [];
    this.o.log.info({ id }, 'vẹt đang huýt sáo, bắt đầu ghi');
    this.o.bus?.emit('status.changed', 'whistle');
  }

  private async finishBout(): Promise<void> {
    const bout = this.bout;
    const format = this.format;
    if (!bout) return;
    this.bout = undefined;
    this.o.bus?.emit('status.changed', 'whistle');
    await new Promise<void>((r) => bout.stream.end(r));
    try {
      if (!format) return;
      const frameSec = this.tracker?.frameSec ?? 0.023;
      const frames = bout.frames.map((f) => ({ t: f.t - bout.startT, hz: f.hz }));
      const analysis = analyzeWhistles(frames, frameSec, await this.o.melodies.templates());
      if (analysis.whistleSec < MIN_KEEP_WHISTLE_SEC) {
        this.o.log.info({ whistleSec: analysis.whistleSec }, 'tiếng huýt quá ngắn, bỏ bản ghi');
        return;
      }
      const name = `${bout.id}.m4a`;
      const out = path.join(this.o.paths.whistles, name);
      const sampleFmt = { 8: 'u8', 16: 's16le', 32: 's32le' }[format.bitsPerSample]!;
      await runFfmpeg(
        this.o.bins,
        [
          '-f',
          sampleFmt,
          '-ar',
          String(format.sampleRate),
          '-ac',
          String(format.channels),
          '-i',
          bout.raw,
          '-ac',
          '1',
          '-c:a',
          'aac',
          '-b:a',
          '48k',
          out,
        ],
        120_000,
      );
      const durationSec = Math.round(frames[frames.length - 1]?.t ?? 0);
      const record: WhistleBout = {
        id: bout.id,
        startedAt: new Date(bout.startedAt).toISOString(),
        endedAt: new Date(bout.startedAt + durationSec * 1000).toISOString(),
        durationSec,
        whistleSec: analysis.whistleSec,
        path: `/api/media/whistles/${name}`,
        phrases: analysis.phrases,
        unmatched: analysis.unmatched,
        matches: analysis.matches,
        ...(analysis.typicalHz ? { typicalHz: analysis.typicalHz } : {}),
        summary: describeMatches(analysis),
        duringAmbient: bout.duringAmbient,
      };
      await this.save(record);
      const text =
        `Bé huýt sáo ${formatDuration(durationSec)} (huýt thật ${formatDuration(analysis.whistleSec)}): ` +
        record.summary +
        (bout.duringAmbient ? ' — lúc đang có nhạc nền' : '');
      this.o.events.info('whistle', text);
      this.o.bus?.emit('status.changed', 'whistle');
      await this.alert(record, text, out);
    } catch (err) {
      this.o.log.warn({ err: errorMessage(err) }, 'không lưu được bản ghi tiếng huýt');
    } finally {
      await rm(bout.raw, { force: true });
    }
  }

  private async alert(record: WhistleBout, text: string, file: string): Promise<void> {
    if (!this.o.alerts || record.whistleSec < ALERT_MIN_WHISTLE_SEC) return;
    const day = localDate(new Date(record.startedAt), this.o.timezone);
    const sent = this.alertedDays.get(day) ?? 0;
    if (sent >= MAX_ALERTS_PER_DAY) return;
    this.alertedDays.clear();
    this.alertedDays.set(day, sent + 1);
    // The alert service consumes (deletes) the file it is given.
    const copy = path.join(this.o.paths.tmp, `whistle-alert-${record.id}.m4a`);
    await copyFile(file, copy);
    await this.o.alerts.raise({
      type: 'info',
      severity: 'info',
      title: 'Bé đang huýt sáo',
      body: text,
      audioFile: copy,
      channels: ['telegram'],
    });
  }

  private async save(record: WhistleBout): Promise<void> {
    let dropped: WhistleBout[] = [];
    await this.store.update(({ bouts }) => {
      const all = [record, ...bouts.filter((b) => b.id !== record.id)];
      dropped = all.slice(MAX_BOUTS);
      return { bouts: all.slice(0, MAX_BOUTS) };
    });
    for (const b of dropped) {
      await rm(path.join(this.o.paths.whistles, path.basename(b.path)), { force: true });
    }
  }
}

function formatDuration(sec: number): string {
  const s = Math.round(sec);
  if (s < 60) return `${s} giây`;
  const m = Math.floor(s / 60);
  return s % 60 ? `${m} phút ${s % 60} giây` : `${m} phút`;
}
