import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { RequestSource, Sound, TrainingSession } from '@birdmonitor/shared';
import { runFfmpeg, type FfmpegBins } from '../capture/ffmpeg.js';
import { LevelMeter } from '../detect/levels.js';
import type { EventBus } from '../events/bus.js';
import type { Logger } from '../logger.js';
import { isQuietHours } from '../schedule/guardrails.js';
import { describeMatches } from '../detect/whistle.js';
import type { EventLog } from '../storage/event-log.js';
import { JsonStore } from '../storage/json-store.js';
import type { DataPaths } from '../storage/paths.js';
import type { SettingsStore } from '../storage/stores.js';
import type { AudioHub } from '../stream/audio-hub.js';
import { recordFromHub } from '../stream/audio-tap.js';
import { parseWavHeader } from '../stream/wav.js';
import type { PlayableMedia } from '../talkback/sinks.js';
import type { SoundLibrary } from '../talkback/sound-library.js';
import type { TalkbackService } from '../talkback/talkback-service.js';
import { sleep } from '../util/backoff.js';
import { AppError, errorMessage } from '../util/errors.js';
import { localDate } from '../util/time.js';
import { composeLessonVideo, prepareLessonClip } from './lesson-video.js';
import type { MelodyLibrary } from './melodies.js';

export interface TrainingOptions {
  talkback: TalkbackService;
  library: SoundLibrary;
  audioHub: AudioHub;
  settings: SettingsStore;
  paths: DataPaths;
  bins: FfmpegBins;
  events: EventLog;
  bus: EventBus;
  log: Logger;
  timezone: string;
  /** Labels the bird's answers with the library whistle they sound like. */
  melodies?: MelodyLibrary;
  /** A lesson could not play anything (speaker page closed, ADB down…). */
  onPlaybackFailed?: (reason: string) => void;
  /** Called before a lesson (pause ambient music) and after it (resume). */
  beforeSession?: () => void;
  afterSession?: () => void;
}

/** Loud time in a pause that counts as the bird answering. */
export const MIN_RESPONSE_SEC = 0.6;
/** Whistled time in a pause that counts as an answer. */
export const MIN_WHISTLE_SEC = 0.3;
/**
 * Start of each pause that is ignored: the speaker plays a second or so behind
 * the server (stream latency), so the phrase's own tail lands in the recording.
 */
export const ECHO_SKIP_SEC = 1.5;
const LEVEL_WINDOW_MS = 200;
const MAX_SESSIONS = 90;

const storeSchema = z.object({ sessions: z.array(z.custom<TrainingSession>()) });

/**
 * Seconds of a WAV recording louder than `thresholdDb` (RMS over 200 ms windows).
 * Used to tell whether the bird made a sound during a lesson pause.
 */
export function loudSeconds(wav: Buffer, thresholdDb: number, skipSec = 0): number {
  const parsed = parseWavHeader(wav);
  if (!parsed) return 0;
  const { format } = parsed;
  const skip = Math.round(skipSec * format.sampleRate) * format.blockAlign;
  let loud = 0;
  const meter = new LevelMeter(parsed.format, LEVEL_WINDOW_MS, (w) => {
    if (w.rmsDb >= thresholdDb) loud++;
  });
  meter.push(wav.subarray(Math.min(wav.length, parsed.dataOffset + skip)));
  return (loud * LEVEL_WINDOW_MS) / 1000;
}

/**
 * Speech lessons. A lesson repeats one phrase (ideally recorded in the owner's
 * voice) for a few minutes, listening in the pause after each repetition; pauses
 * where the bird made a sound are kept as clips the owner can listen to later.
 * Playback counts against the daily media budget and yields to the owner.
 */
export class TrainingService {
  private readonly store: JsonStore<z.infer<typeof storeSchema>>;
  private current: { controller: AbortController; session: TrainingSession } | undefined;

  constructor(private readonly o: TrainingOptions) {
    this.store = new JsonStore(o.paths.trainingFile, storeSchema, () => ({ sessions: [] }));
  }

  async load(): Promise<void> {
    await this.store.load();
  }

  get running(): TrainingSession | undefined {
    return this.current?.session;
  }

  list(limit = 30): TrainingSession[] {
    return this.store.get().sessions.slice(0, limit);
  }

  /** Lessons that started today (local day). */
  today(now = new Date()): TrainingSession[] {
    const day = localDate(now, this.o.timezone);
    return this.store
      .get()
      .sessions.filter((s) => localDate(new Date(s.startedAt), this.o.timezone) === day);
  }

  /** The phrase being taught: curriculum[stage], else soundId, else the first "voice" sound. */
  phrase(): Sound | undefined {
    const t = this.o.settings.get().training;
    if (t.curriculum.length) {
      const id = t.curriculum[Math.min(t.stage, t.curriculum.length - 1)]!;
      try {
        return this.o.library.get(id);
      } catch {
        // deleted from the library: fall through to the single-phrase setting
      }
    }
    const id = t.soundId;
    if (id) {
      try {
        return this.o.library.get(id);
      } catch {
        return undefined;
      }
    }
    return this.o.library.list().find((s) => s.category === 'voice' && !s.containsBirdVideo);
  }

  /** Phrases before the current stage, i.e. already learned (for review). */
  learned(): Sound[] {
    const t = this.o.settings.get().training;
    return t.curriculum
      .slice(0, Math.min(t.stage, t.curriculum.length))
      .flatMap((id) => this.o.library.list().filter((s) => s.id === id && !s.containsBirdVideo));
  }

  /** "Bé đã thuộc" (+1) / back (-1): move through the curriculum. */
  async advance(delta: 1 | -1): Promise<Sound | undefined> {
    const t = this.o.settings.get().training;
    if (!t.curriculum.length) return this.phrase();
    const stage = Math.max(0, Math.min(t.curriculum.length - 1, t.stage + delta));
    await this.o.settings.patch({ training: { stage } });
    const next = this.phrase();
    this.o.events.info(
      'training',
      delta > 0 ? `Bé đã thuộc, chuyển sang câu "${next?.name}"` : `Quay lại câu "${next?.name}"`,
    );
    return next;
  }

  stop(): void {
    this.current?.controller.abort(new Error('stopped'));
  }

  /** Run one lesson now. Resolves when it is over. */
  async runSession(source: RequestSource): Promise<TrainingSession> {
    if (this.current) throw new AppError('TRAINING_RUNNING', 'Đang có một buổi học', 409);
    if (isQuietHours(new Date(), this.o.timezone)) {
      throw new AppError('TRAINING_NIGHT', 'Không dạy nói từ 19:00 đến 06:00: vẹt cần ngủ', 409);
    }
    const sound = this.phrase();
    if (!sound) {
      throw new AppError(
        'NO_PHRASE',
        'Chưa có câu mẫu: ghi âm hoặc tải lên một âm thanh loại "Giọng nói"',
        409,
      );
    }
    const cfg = this.o.settings.get().training;
    const thresholdDb = this.o.settings.get().detection.contactCall.thresholdDb;
    const session: TrainingSession = {
      id: `${Date.now()}-${randomUUID().slice(0, 6)}`,
      startedAt: new Date().toISOString(),
      soundName: sound.name,
      plays: 0,
      reviews: 0,
      imitations: 0,
      responses: [],
    };
    const learned = this.learned();
    const controller = new AbortController();
    this.current = { controller, session };
    this.o.bus.emit('status.changed', 'training');
    this.o.events.info(
      'training',
      `Bắt đầu buổi học nói "${sound.name}" (${cfg.sessionMin} phút, ${source})`,
    );
    this.o.log.info(
      {
        source,
        phrase: sound.name,
        clips: this.lessonClips(sound).length,
        canShowVideo: this.o.talkback.canShowVideo,
      },
      'bắt đầu buổi học',
    );
    this.o.beforeSession?.();
    const deadline = Date.now() + cfg.sessionMin * 60_000;
    let pictured = 0;
    try {
      let n = 0;
      while (!controller.signal.aborted && Date.now() < deadline) {
        n++;
        // Every Nth repetition reviews a phrase the bird already learned.
        const review =
          cfg.reviewEvery > 0 && learned.length > 0 && n % cfg.reviewEvery === 0
            ? learned[Math.floor(Math.random() * learned.length)]
            : undefined;
        const current = review ?? sound;
        const video = await this.lessonVideo(current, cfg.gapSec, session.id, n);
        const withPicture = video
          ? await this.playWithPicture(
              video,
              session,
              cfg.gapSec,
              thresholdDb,
              current,
              n,
              controller.signal,
            ).catch((err: unknown) => {
              // A phone waking from sleep can lose the video surface: say this one without.
              this.o.log.warn({ n, err: errorMessage(err) }, 'lượt học không có hình được');
              return undefined;
            })
          : undefined;
        const r =
          withPicture ?? (await this.o.talkback.playAutomatedOnce(current.id, controller.signal));
        this.o.log.info(
          { n, phrase: current.name, picture: !!withPicture, played: r.played, reason: r.reason },
          'lượt học',
        );
        if (!r.played) {
          session.note = r.preempted ? 'Bạn đang nói với vẹt nên dừng buổi học' : r.reason;
          if (!r.preempted && session.plays === 0 && r.reason !== 'Đã dừng')
            this.o.onPlaybackFailed?.(r.reason ?? 'không rõ lý do');
          break;
        }
        if (review) session.reviews = (session.reviews ?? 0) + 1;
        else session.plays++;
        // With a picture, the pause was already listened to while the clip played on.
        if (withPicture) {
          pictured++;
          continue;
        }
        await sleep(500, controller.signal).catch(() => undefined);
        if (controller.signal.aborted) break;
        await this.listen(session, cfg.gapSec, thresholdDb, current, n);
      }
      if (controller.signal.aborted) session.note ??= 'Đã dừng';
    } catch (err) {
      session.note = `Lỗi: ${errorMessage(err)}`;
      if (session.plays === 0) this.o.onPlaybackFailed?.(errorMessage(err));
      this.o.log.warn({ err: errorMessage(err) }, 'buổi học nói lỗi');
    } finally {
      session.endedAt = new Date().toISOString();
      this.current = undefined;
      await this.save(session);
      this.o.bus.emit('status.changed', 'training');
      this.o.log.info(
        {
          plays: session.plays,
          reviews: session.reviews,
          pictured,
          responses: session.responses.length,
          note: session.note,
        },
        'kết thúc buổi học',
      );
      this.o.events.info(
        'training',
        `Xong buổi học: phát ${session.plays} lần (${pictured} lượt có hình), ` +
          `vẹt đáp ${session.responses.length} lần` +
          (session.imitations ? `, huýt giống câu mẫu ${session.imitations} lần` : '') +
          (session.note ? ` (${session.note})` : ''),
      );
      this.o.afterSession?.();
    }
    return session;
  }

  private lessonClips(phrase: Sound): Sound[] {
    return this.o.library.list().filter((s) => s.isVideo && s.lessonOf === phrase.id && !s.paused);
  }

  /**
   * This repetition as a video, when the phrase has clips and the phone can show
   * them. Any problem means a plain audio repetition: a lesson never fails for
   * want of a picture.
   */
  private async lessonVideo(
    phrase: Sound,
    gapSec: number,
    sessionId: string,
    n: number,
  ): Promise<PlayableMedia | undefined> {
    const clips = this.lessonClips(phrase);
    if (!clips.length || !this.o.talkback.canShowVideo) return undefined;
    const clip = clips[n % clips.length]!;
    const durationSec = phrase.durationSec + 0.5 + gapSec;
    const out = path.join(this.o.paths.tmp, `lesson-${sessionId}-${n}.mp4`);
    try {
      const prepared = path.join(this.o.paths.training, `clip-${clip.id}.mp4`);
      const preparedSec = await prepareLessonClip(this.o.bins, {
        clip: this.o.library.media(clip.id).file,
        clipSec: clip.durationSec,
        out: prepared,
      });
      await composeLessonVideo(this.o.bins, {
        clip: prepared,
        offsetSec: Math.random() * Math.max(0, preparedSec - durationSec),
        phrase: this.o.library.media(phrase.id).file,
        durationSec,
        out,
      });
      this.o.log.info({ n, clip: clip.name }, 'lượt học dùng clip');
      return { file: out, mimeType: 'video/mp4', durationSec, isVideo: true, ephemeral: false };
    } catch (err) {
      this.o.log.warn({ err: errorMessage(err) }, 'không ghép được clip cho bài học');
      await rm(out, { force: true });
      return undefined;
    }
  }

  /** Play a repetition video and listen in its silent part, once the phone has begun it. */
  private async playWithPicture(
    video: PlayableMedia,
    session: TrainingSession,
    gapSec: number,
    thresholdDb: number,
    phrase: Sound,
    n: number,
    signal: AbortSignal,
  ) {
    let began = () => {};
    const started = new Promise<true>((resolve) => (began = () => resolve(true)));
    const playing = this.o.talkback.playAutomatedOnce(phrase.id, signal, {
      ...video,
      onStarted: () => began(),
    });
    try {
      const beganFirst = await Promise.race([
        started,
        playing.then(() => false).catch(() => false),
      ]);
      if (beganFirst) {
        await sleep(phrase.durationSec * 1000 + 500, signal).catch(() => undefined);
        if (!signal.aborted) await this.listen(session, gapSec, thresholdDb, phrase, n);
      }
      return await playing;
    } finally {
      playing.catch(() => undefined);
      await rm(video.file, { force: true });
    }
  }

  /** Record the pause; keep it as a clip when the bird made a sound. */
  private async listen(
    session: TrainingSession,
    gapSec: number,
    thresholdDb: number,
    phrase: Sound,
    n: number,
  ) {
    const wav = path.join(this.o.paths.tmp, `training-${session.id}-${n}.wav`);
    try {
      await recordFromHub(this.o.audioHub, gapSec, wav);
      const buf = await readFile(wav);
      const loud = loudSeconds(buf, thresholdDb, ECHO_SKIP_SEC);
      const whistle = await this.o.melodies?.analyzeWav(buf, ECHO_SKIP_SEC).catch((err) => {
        this.o.log.warn({ err: errorMessage(err) }, 'không phân tích được tiếng huýt');
        return undefined;
      });
      const whistleSec = whistle?.whistleSec ?? 0;
      if (loud < MIN_RESPONSE_SEC && whistleSec < MIN_WHISTLE_SEC) return;
      const imitated = whistle?.matches.some((m) => m.soundId === phrase.id) ?? false;
      if (imitated) session.imitations = (session.imitations ?? 0) + 1;
      const name = `${session.id}-${n}.m4a`;
      await runFfmpeg(
        this.o.bins,
        [
          // The kept clip starts after the phrase's echo, like the analysis.
          '-ss',
          String(ECHO_SKIP_SEC),
          '-i',
          wav,
          '-ac',
          '1',
          '-c:a',
          'aac',
          '-b:a',
          '48k',
          path.join(this.o.paths.training, name),
        ],
        30_000,
      );
      session.responses.push({
        path: `/api/media/training/${name}`,
        at: new Date().toISOString(),
        loudSec: Math.round(loud * 10) / 10,
        phrase: phrase.name,
        ...(whistle && whistleSec >= MIN_WHISTLE_SEC
          ? { whistleSec, melody: describeMatches(whistle), imitated }
          : {}),
      });
      this.o.bus.emit('status.changed', 'training');
    } finally {
      await rm(wav, { force: true });
    }
  }

  private async save(session: TrainingSession): Promise<void> {
    await this.store.update(({ sessions }) => ({
      sessions: [session, ...sessions.filter((s) => s.id !== session.id)].slice(0, MAX_SESSIONS),
    }));
  }
}
