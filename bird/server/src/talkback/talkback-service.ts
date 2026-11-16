import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  AmbientStatus,
  PlaybackItem,
  RequestSource,
  Sound,
  StatusResponse,
} from '@birdmonitor/shared';
import { probeDurationSec, runFfmpeg, type FfmpegBins } from '../capture/ffmpeg.js';
import type { AndroidDevice } from '../device/android-device.js';
import type { Logger } from '../logger.js';
import { GUARDRAILS, MediaBudget, screenOnBlockedReason } from '../schedule/guardrails.js';
import type { EventLog } from '../storage/event-log.js';
import type { DataPaths } from '../storage/paths.js';
import type { SettingsStore, StateStore } from '../storage/stores.js';
import { sleep } from '../util/backoff.js';
import { AppError, Errors, errorMessage } from '../util/errors.js';
import { localDate } from '../util/time.js';
import type { PlaybackQueue } from './playback-queue.js';
import type { SoundLibrary } from './sound-library.js';
import type { PlayableMedia, PlaybackSink } from './sinks.js';

export interface TalkbackOptions {
  queue: PlaybackQueue;
  sink: PlaybackSink;
  library: SoundLibrary;
  device: AndroidDevice;
  settings: SettingsStore;
  state: StateStore;
  events: EventLog;
  paths: DataPaths;
  bins: FfmpegBins;
  log: Logger;
  timezone: string;
  talkMaxSeconds: number;
  /** Ambient audio started or stopped (status push). */
  onAmbientChange?: () => void;
  /** Ambient audio stopped because playback kept failing. */
  onAmbientError?: (message: string) => void;
  /** Splits long ambient files into short pieces (see AmbientSegments). */
  segments?: { get(soundId: string, media: PlayableMedia): Promise<PlayableMedia[]> };
  /** Compares the bird's behaviour during each session with before (ReactionMeter). */
  reactions?: {
    begin(
      kind: 'ambient' | 'screen',
      name: string,
      soundId?: string,
      opts?: { audible?: boolean },
    ): string;
    end(token: string): Promise<unknown>;
  };
  /** A screen-time session ended (the scheduler resumes music). */
  onScreenEnd?: () => void;
}

/** What one screen session actually showed, for the log. */
interface ScreenStats {
  played: number;
  sec: number;
  errors: number;
}

/** Consecutive playback errors after which ambient audio gives up for this block. */
const AMBIENT_MAX_ERRORS = 3;
const AMBIENT_RETRY_MS = 20_000;
/** An attempt that played this long before failing is a mid-stream drop, not a dead speaker. */
const AMBIENT_HEALTHY_SEC = 60;

const ALLOWED_TALK_MIME =
  /^(audio\/(webm|ogg|mp4|m4a|x-m4a|aac|mpeg|mp3|wav|x-wav|wave)|video\/(webm|mp4))(;.*)?$/i;

/**
 * Everything that makes sound come out of the phone: push-to-talk, the sound
 * library, and the scheduler's ambient audio (with welfare guardrails).
 * Shared by the REST API, the Telegram bot and notification actions.
 */
export class TalkbackService {
  private readonly budget: MediaBudget;
  private ownerActionAt = 0;
  private ambient:
    | { controller: AbortController; soundId: string; blockKey: string; loop: Promise<void> }
    | undefined;
  private screen: { controller: AbortController; soundId?: string; audible?: boolean } | undefined;
  /** Where each ambient sound left off (piece index), so rotation resumes mid-file. */
  private readonly ambientPart = new Map<string, number>();
  private ambientTurn = 0;

  constructor(private readonly o: TalkbackOptions) {
    this.budget = new MediaBudget({ ...o.state.get().mediaBudget }, o.timezone);
    o.settings.onChange((s) => {
      if (!s.audio.ambientEnabled) this.stopAmbient('disabled');
    });
  }

  get mediaBudget(): MediaBudget {
    return this.budget;
  }

  /** Last time the owner talked or played something (not the schedule/system). */
  get lastOwnerActionAt(): number {
    return this.ownerActionAt;
  }

  /** The speaker can show a picture right now. */
  get canShowVideo(): boolean {
    return this.o.sink.supportsVideo;
  }

  /** A clip with sound is playing: what the microphone hears now is not the bird. */
  get screenAudible(): boolean {
    return this.screen?.audible === true;
  }

  get ambientActive(): boolean {
    return this.ambient !== undefined;
  }

  ambientStatus(): AmbientStatus {
    const block = this.o.state.get().ambientBlock;
    return {
      enabled: this.o.settings.get().audio.ambientEnabled,
      playing: this.ambient !== undefined,
      soundName: this.ambient ? this.soundName(this.ambient.soundId) : this.ambientSound()?.name,
      blockUsedSec: Math.round(
        this.ambient && block?.key === this.ambient.blockKey ? block.usedSec : 0,
      ),
      blockLimitSec: GUARDRAILS.MAX_AMBIENT_BLOCK_SEC,
    };
  }

  private soundName(id: string): string | undefined {
    try {
      return this.o.library.get(id).name;
    } catch {
      return undefined;
    }
  }

  /** Audio-only sounds of the "ambient" category that are not paused, in library order. */
  private ambientPool(): Sound[] {
    return this.o.library
      .list()
      .filter((s) => s.category === 'ambient' && !s.containsBirdVideo && !s.isVideo && !s.paused);
  }

  /**
   * The configured ambient sound, or (none configured) the next one in rotation:
   * each music session plays a different sound from the "ambient" category.
   */
  private ambientSound(advance = false): Sound | undefined {
    const id = this.o.settings.get().audio.ambientSoundId;
    if (id) {
      try {
        return this.o.library.get(id);
      } catch {
        return undefined;
      }
    }
    const pool = this.ambientPool();
    if (!pool.length) return undefined;
    const sound = pool[this.ambientTurn % pool.length];
    if (advance) this.ambientTurn++;
    return sound;
  }

  // ------------------------------------------------------------ screen time --

  screenStatus(): NonNullable<StatusResponse['screen']> {
    return {
      playing: this.screen !== undefined,
      ...(this.screen?.soundId ? { soundName: this.soundName(this.screen.soundId) } : {}),
      usedTodaySec: Math.round(this.screenUsedSec()),
      limitSec: GUARDRAILS.DAILY_AUTOMATED_SCREEN_SEC,
    };
  }

  private screenUsedSec(now = new Date()): number {
    const s = this.o.state.get().screenDay;
    return s?.day === localDate(now, this.o.timezone) ? s.usedSec : 0;
  }

  /** Videos the owner marked as showing no birds, not paused. */
  screenVideos(): Sound[] {
    const videos = this.o.library.list().filter((s) => s.isVideo && !s.paused);
    const companions = videos.filter((s) => s.companion);
    return companions.length ? companions : videos.filter((s) => !s.containsBirdVideo);
  }

  /**
   * Videos on the phone screen for up to `maxSec` (and the daily screen
   * guardrail): the owner's cockatiel clips with sound, or nature videos muted
   * when there are none left. Ambient music pauses meanwhile; onScreenEnd resumes it.
   * Pressing the button is the owner's choice: only the schedule uses up the
   * automated limits. The dark hours hold for everyone.
   */
  startScreen(
    source: RequestSource,
    opts: { soundId?: string | null; maxSec: number },
  ): { started: boolean; reason?: string } {
    if (this.screen) return { started: false, reason: 'Đang chiếu video' };
    const blocked = screenOnBlockedReason(new Date(), this.o.timezone);
    if (blocked) return { started: false, reason: blocked };
    if (!this.o.sink.supportsVideo)
      return {
        started: false,
        reason:
          'Loa trên điện thoại (app BirdMonitor) là bản cũ: cập nhật app BirdMonitor để chiếu video',
      };
    const automated = source === 'schedule';
    const left = automated
      ? GUARDRAILS.DAILY_AUTOMATED_SCREEN_SEC - this.screenUsedSec()
      : opts.maxSec;
    if (automated && left <= 30)
      return { started: false, reason: 'Đã chiếu đủ 30 phút video hôm nay' };
    let videos = this.screenVideos();
    if (opts.soundId) videos = videos.filter((v) => v.id === opts.soundId);
    if (!videos.length) {
      return {
        started: false,
        reason: opts.soundId
          ? 'Video trong lịch đã bị xoá, tạm bỏ hoặc chưa đánh dấu "không có chim"'
          : 'Chưa có video nào được đánh dấu "không có chim" trong thư viện',
      };
    }
    const decision = automated ? this.budget.check() : { ok: true as const, maxSec: opts.maxSec };
    if (!decision.ok) return { started: false, reason: decision.reason };
    this.stopAmbient('screen');
    const controller = new AbortController();
    this.screen = { controller };
    const maxSec = Math.min(opts.maxSec, left, decision.maxSec);
    this.o.events.info(
      'screen',
      `Bắt đầu chiếu video ${Math.round(maxSec / 60)} phút (${sourceLabel(source)})`,
    );
    const lastAt = videos.findIndex((v) => v.id === this.o.state.get().screenLastId);
    const order = [...videos.slice(lastAt + 1), ...videos.slice(0, lastAt + 1)];
    this.o.log.info({ source, maxSec, clips: order.map((v) => v.name) }, 'bắt đầu chiếu video');
    const stats: ScreenStats = { played: 0, sec: 0, errors: 0 };
    let failed = false;
    void this.screenLoop(order, automated, controller.signal, Date.now() + maxSec * 1000, stats)
      .catch((err: unknown) => {
        failed = true;
        this.o.log.warn({ err: errorMessage(err) }, 'chiếu video lỗi');
        this.o.events.warn('screen', `Chiếu video dừng do lỗi: ${errorMessage(err)}`);
      })
      .finally(() => {
        if (this.screen?.controller === controller) this.screen = undefined;
        this.o.onAmbientChange?.();
        const how = failed ? 'Dừng vì lỗi' : controller.signal.aborted ? 'Đã tắt video' : 'Hết giờ';
        this.o.log.info({ ...stats, how }, 'kết thúc chiếu video');
        this.o.events.info(
          'screen',
          `${how}: chiếu ${stats.played} clip trong ${Math.round(stats.sec / 60)} phút` +
            (stats.errors ? `, lỗi ${stats.errors} lần` : ''),
        );
        this.o.onScreenEnd?.();
      });
    this.o.onAmbientChange?.();
    return { started: true };
  }

  stopScreen(): void {
    this.screen?.controller.abort(new Error('stopped'));
  }

  private async screenLoop(
    videos: Sound[],
    automated: boolean,
    signal: AbortSignal,
    deadline: number,
    stats: ScreenStats,
  ): Promise<void> {
    let errors = 0;
    // One reaction session for all the clips, which are too short to judge one by one.
    let session: { key: string; token: string | undefined } | undefined;
    const endSession = async () => {
      if (session?.token) await this.o.reactions?.end(session.token).catch(() => undefined);
      session = undefined;
    };
    try {
      for (let i = 0; !signal.aborted && Date.now() < deadline - 5000; i++) {
        const video = videos[i % videos.length]!;
        const audible = video.companion === true;
        if (this.screen) {
          this.screen.soundId = video.id;
          this.screen.audible = audible;
        }
        this.o.onAmbientChange?.();
        await this.o.state.update((s) => ({ ...s, screenLastId: video.id }));
        const whole = { ...this.o.library.media(video.id), muted: !audible };
        const parts = (await this.o.segments?.get(video.id, whole)) ?? [whole];
        const key = audible ? 'companions' : video.id;
        if (session?.key !== key) {
          await endSession();
          const name = audible && videos.length > 1 ? `${videos.length} clip vẹt` : video.name;
          session = {
            key,
            token: this.o.reactions?.begin('screen', name, video.id, { audible }),
          };
        }
        const volume = audible ? this.o.settings.get().audio.talkVolumePercent : 0;
        for (let p = 0; p < parts.length && !signal.aborted && Date.now() < deadline - 5000;) {
          if (screenOnBlockedReason(new Date(), this.o.timezone)) return;
          const left = deadline - Date.now();
          const attempt = AbortSignal.any([signal, AbortSignal.timeout(left)]);
          const startedAt = Date.now();
          let result: Awaited<ReturnType<PlaybackQueue['playBackground']>>;
          try {
            result = await this.o.queue.playBackground(
              { ...parts[p]!, muted: !audible },
              volume,
              attempt,
            );
            errors = 0;
          } catch (err) {
            stats.errors++;
            this.o.log.warn(
              { clip: video.name, part: p, errors: errors + 1, err: errorMessage(err) },
              'clip không phát được',
            );
            if (automated) await this.recordScreen(startedAt, Date.now());
            if (++errors >= AMBIENT_MAX_ERRORS || signal.aborted) throw err;
            await sleep(AMBIENT_RETRY_MS, signal).catch(() => undefined);
            continue;
          }
          const playedMs =
            result.playedFrom && result.playedTo ? result.playedTo - result.playedFrom : 0;
          stats.sec += playedMs / 1000;
          if (result.outcome === 'completed' && p === parts.length - 1) stats.played++;
          this.o.log.info(
            {
              clip: video.name,
              part: p,
              parts: parts.length,
              outcome: result.outcome,
              sec: Math.round(playedMs / 1000),
              volume,
            },
            'clip đã phát',
          );
          if (automated && result.playedFrom && result.playedTo)
            await this.recordScreen(result.playedFrom, result.playedTo);
          if (result.outcome === 'stopped') return;
          if (result.outcome === 'completed') p++;
        }
      }
    } finally {
      await endSession();
    }
  }

  /** Screen time counts against the daily screen limit and the media budget. */
  private async recordScreen(from: number, to: number): Promise<void> {
    if (to - from < 1000) return;
    this.budget.record(from, to);
    const day = localDate(new Date(from), this.o.timezone);
    const sec = (to - from) / 1000;
    await this.o.state.update((s) => ({
      ...s,
      mediaBudget: this.budget.snapshot(),
      screenDay: { day, usedSec: (s.screenDay?.day === day ? s.screenDay.usedSec : 0) + sec },
    }));
  }

  /**
   * Push-to-talk: transcode the uploaded clip and queue it. Never limited by the
   * media budget — this is the owner actually talking to the bird.
   */
  async talk(
    audio: Buffer,
    mimeType: string,
    source: RequestSource,
  ): Promise<{ item: PlaybackItem; done: Promise<PlaybackItem> }> {
    if (!ALLOWED_TALK_MIME.test(mimeType)) {
      throw Errors.badRequest(`Định dạng âm thanh không hỗ trợ: ${mimeType}`);
    }
    if (audio.length < 512) throw Errors.badRequest('Đoạn ghi âm quá ngắn');
    const id = `talk-${Date.now()}-${randomUUID().slice(0, 6)}`;
    const input = path.join(this.o.paths.talk, `${id}.in`);
    const output = path.join(this.o.paths.talk, `${id}.mp3`);
    await writeFile(input, audio);
    const volume = this.o.settings.get().audio.talkVolumePercent;
    let result: ReturnType<PlaybackQueue['enqueue']>;
    try {
      result = this.enqueueTalk(input, output, volume, source);
    } catch (err) {
      await rm(input, { force: true });
      throw err;
    }
    this.ownerActionAt = Date.now();
    this.o.events.info('talk', `Bạn nói với vẹt qua ${sourceLabel(source)}`);
    return result;
  }

  private enqueueTalk(input: string, output: string, volume: number, source: RequestSource) {
    return this.o.queue.enqueue({
      kind: 'talk',
      label: 'Giọng nói',
      source,
      volumePercent: volume,
      prepare: async () => {
        try {
          await runFfmpeg(
            this.o.bins,
            [
              '-i',
              input,
              '-t',
              String(this.o.talkMaxSeconds),
              '-vn',
              '-ac',
              '1',
              // Gentle level boost: phone mics on iOS/web record quietly.
              '-af',
              'highpass=f=120,dynaudnorm=f=150:g=15',
              '-c:a',
              'libmp3lame',
              '-b:a',
              '96k',
              output,
            ],
            60_000,
          );
        } catch (err) {
          throw new AppError(
            'TRANSCODE_FAILED',
            `Không chuyển được định dạng ghi âm: ${errorMessage(err)}`,
            422,
          );
        }
        const durationSec = await probeDurationSec(this.o.bins, output);
        return {
          file: output,
          mimeType: 'audio/mpeg',
          durationSec,
          isVideo: false,
          ephemeral: true,
        };
      },
      cleanup: async () => {
        await rm(input, { force: true });
        await rm(output, { force: true });
      },
    });
  }

  /** Play a library sound on owner request (web/iOS/Telegram/notification action). */
  async playSound(
    soundId: string,
    source: RequestSource,
    opts: { confirmBirdVideo?: boolean } = {},
  ): Promise<{ item: PlaybackItem; done: Promise<PlaybackItem> }> {
    const sound = this.o.library.get(soundId);
    const media = this.o.library.media(soundId);
    if (media.isVideo) {
      if (!this.o.sink.supportsVideo) {
        throw Errors.badRequest(`Chế độ phát "${this.o.sink.name}" chỉ hỗ trợ âm thanh`);
      }
      const blocked = screenOnBlockedReason(new Date(), this.o.timezone);
      if (blocked) throw new AppError('SCREEN_BLOCKED', blocked, 409);
      const settings = this.o.settings.get();
      if (sound.containsBirdVideo && !settings.birdVideoWarningAcknowledged) {
        if (!opts.confirmBirdVideo) {
          throw Errors.conflict(
            'BIRD_VIDEO_WARNING',
            'Video có thể có hình vẹt khác. Cockatiel dễ coi con trong màn hình là bạn tình, gây hành vi hormone và stress vì không với tới được. Chỉ nên phát thỉnh thoảng. Xác nhận để phát (cảnh báo chỉ hiện một lần).',
          );
        }
        await this.o.settings.patch({ birdVideoWarningAcknowledged: true });
      }
    }
    const result = this.o.queue.enqueue({
      kind: 'sound',
      label: sound.name,
      source,
      volumePercent: this.o.settings.get().audio.talkVolumePercent,
      prepare: async () => media,
    });
    if (source !== 'system' && source !== 'schedule') this.ownerActionAt = Date.now();
    this.o.events.info('sound', `Phát "${sound.name}" (${sourceLabel(source)})`);
    return result;
  }

  /** Stop everything and turn the screen off ("/im"). */
  async stopAll(source: RequestSource): Promise<void> {
    this.stopAmbient('stopped');
    this.stopScreen();
    await this.o.queue.stopAll();
    await this.o.device
      .screenOff()
      .catch((err: unknown) =>
        this.o.log.warn({ err: errorMessage(err) }, 'không tắt được màn hình'),
      );
    this.o.events.info('playback', `Đã dừng phát và tắt màn hình (${sourceLabel(source)})`);
  }

  /**
   * Start scheduled ambient audio. Plays in sessions (ambientSessionMin on,
   * ambientBreakMin off), at most MAX_AMBIENT_BLOCK_SEC per scheduled block and
   * always within the hard daily media budget. `blockKey` identifies the block
   * (date + schedule entry) so stopping and restarting it does not reset its cap.
   */
  startAmbient(
    source: RequestSource = 'schedule',
    blockKey = `manual-${new Date().toISOString().slice(0, 10)}`,
    opts: { soundId?: string | null; maxSec?: number } = {},
  ): { started: boolean; reason?: string } {
    if (this.ambient) return { started: false, reason: 'Nhạc nền đang phát' };
    if (this.screen) return { started: false, reason: 'Đang chiếu video; nhạc chạy lại sau' };
    if (!this.o.settings.get().audio.ambientEnabled)
      return { started: false, reason: 'Nhạc nền đang tắt' };
    let sound: Sound | undefined;
    if (opts.soundId) {
      try {
        sound = this.o.library.get(opts.soundId);
      } catch {
        return { started: false, reason: 'Âm thanh trong lịch đã bị xoá' };
      }
    } else {
      sound = this.ambientSound();
    }
    if (!sound) {
      return {
        started: false,
        reason: this.o.settings.get().audio.ambientSoundId
          ? 'Âm thanh nhạc nền đã bị xoá'
          : 'Chưa có âm thanh loại "Nhạc nền" trong thư viện',
      };
    }
    if (sound.containsBirdVideo || sound.isVideo) {
      // Guardrail: music is audio only; videos go through screen time.
      return {
        started: false,
        reason: 'Nhạc nền chỉ phát âm thanh; video dùng mục "Chiếu video thiên nhiên"',
      };
    }
    if (this.blockLeftSec(blockKey) <= 0)
      return { started: false, reason: 'Đã phát đủ 2 giờ nhạc nền cho buổi này' };
    const decision = this.budget.check();
    if (!decision.ok) return { started: false, reason: decision.reason };
    const controller = new AbortController();
    const deadline = opts.maxSec ? Date.now() + opts.maxSec * 1000 : undefined;
    // A sound chosen in the schedule plays alone; otherwise sessions rotate.
    const fixed = opts.soundId ?? this.o.settings.get().audio.ambientSoundId ?? undefined;
    const loop = this.ambientLoop(fixed, blockKey, controller.signal, deadline)
      .catch((err: unknown) => {
        this.o.log.error({ err: errorMessage(err) }, 'ambient loop lỗi');
        this.o.events.error('ambient', `Nhạc nền dừng do lỗi: ${errorMessage(err)}`);
        this.o.onAmbientError?.(errorMessage(err));
      })
      .finally(() => {
        if (this.ambient?.controller === controller) {
          this.ambient = undefined;
          this.o.onAmbientChange?.();
        }
      });
    this.ambient = { controller, soundId: sound.id, blockKey, loop };
    this.o.onAmbientChange?.();
    this.o.events.info('ambient', `Bắt đầu nhạc nền "${sound.name}" (${sourceLabel(source)})`);
    return { started: true };
  }

  stopAmbient(reason = 'stopped'): void {
    if (!this.ambient) return;
    this.ambient.controller.abort(new Error(reason));
    this.ambient = undefined;
    this.o.onAmbientChange?.();
    this.o.events.info('ambient', 'Đã tắt nhạc nền');
  }

  /**
   * One automated playback (speech lessons): checked against and recorded in the
   * daily media budget; yields to the owner like ambient audio does.
   */
  async playAutomatedOnce(
    soundId: string,
    signal: AbortSignal,
    lessonVideo?: PlayableMedia,
  ): Promise<{ played: boolean; reason?: string; preempted?: boolean }> {
    const decision = this.budget.check();
    if (!decision.ok) return { played: false, reason: decision.reason };
    const media = lessonVideo ?? this.o.library.media(soundId);
    if (media.isVideo && !lessonVideo)
      return { played: false, reason: 'Chỉ dạy bằng âm thanh, không phát video' };
    const result = await this.o.queue.playBackground(
      media,
      this.o.settings.get().audio.talkVolumePercent,
      signal,
    );
    if (result.playedFrom && result.playedTo) {
      this.budget.record(result.playedFrom, result.playedTo);
      await this.o.state.update((s) => ({ ...s, mediaBudget: this.budget.snapshot() }));
    }
    if (result.outcome === 'preempted') return { played: false, preempted: true };
    if (result.outcome === 'stopped') return { played: false, reason: 'Đã dừng' };
    return { played: true };
  }

  private blockLeftSec(blockKey: string): number {
    const block = this.o.state.get().ambientBlock;
    const used = block?.key === blockKey ? block.usedSec : 0;
    return GUARDRAILS.MAX_AMBIENT_BLOCK_SEC - used;
  }

  private async ambientLoop(
    fixedSoundId: string | undefined,
    blockKey: string,
    signal: AbortSignal,
    deadline?: number,
  ): Promise<void> {
    let errors = 0;
    while (!signal.aborted) {
      if (deadline !== undefined && Date.now() >= deadline - 1000) {
        this.o.events.info('ambient', 'Hết thời lượng đã đặt trong lịch; dừng phát');
        return;
      }
      const decision = this.budget.check();
      if (!decision.ok) {
        if (decision.retryAt && decision.retryAt > Date.now()) {
          this.o.events.info('ambient', `${decision.reason}; tạm nghỉ`);
          await sleep(decision.retryAt - Date.now(), signal).catch(() => undefined);
          continue;
        }
        this.o.events.info('ambient', `${decision.reason}; dừng nhạc nền`);
        return;
      }
      const blockLeft = this.blockLeftSec(blockKey);
      if (blockLeft <= 1) {
        this.o.events.info('ambient', 'Đã phát đủ 2 giờ nhạc nền cho buổi này; dừng nhạc nền');
        return;
      }
      const audio = this.o.settings.get().audio;
      const untilDeadline = deadline === undefined ? Infinity : (deadline - Date.now()) / 1000;
      const sessionSec = Math.min(
        audio.ambientSessionMin * 60,
        decision.maxSec,
        blockLeft,
        untilDeadline,
      );
      const sessionEnd = Date.now() + sessionSec * 1000;
      const soundId = fixedSoundId ?? this.ambientSound(true)?.id;
      if (!soundId) {
        this.o.events.info('ambient', 'Không còn âm thanh nhạc nền nào để phát; dừng');
        return;
      }
      if (this.ambient) this.ambient.soundId = soundId;
      this.o.onAmbientChange?.();
      const token = this.o.reactions?.begin('ambient', this.soundName(soundId) ?? soundId, soundId);
      try {
        errors = await this.ambientSession(soundId, blockKey, signal, sessionEnd, errors);
      } finally {
        if (token) await this.o.reactions?.end(token).catch(() => undefined);
      }
      if (signal.aborted) return;
      await sleep(audio.ambientBreakMin * 60_000, signal).catch(() => undefined);
    }
  }

  /**
   * One ambient session: play `soundId` (piece by piece, resuming where it left
   * off) until sessionEnd. Returns the consecutive error count carried over.
   */
  private async ambientSession(
    soundId: string,
    blockKey: string,
    signal: AbortSignal,
    sessionEnd: number,
    errors: number,
  ): Promise<number> {
    const audio = this.o.settings.get().audio;
    // Position in the (possibly split) file; kept across sessions so music continues.
    let part = this.ambientPart.get(soundId) ?? 0;
    try {
      while (!signal.aborted && Date.now() < sessionEnd - 1000) {
        const whole = this.o.library.media(soundId);
        const parts = (await this.o.segments?.get(soundId, whole)) ?? [whole];
        if (signal.aborted) return errors;
        part %= parts.length;
        const media = parts[part]!;
        const sessionSignal = AbortSignal.any([
          signal,
          AbortSignal.timeout(sessionEnd - Date.now()),
        ]);
        let result: Awaited<ReturnType<PlaybackQueue['playBackground']>>;
        const attemptAt = Date.now();
        try {
          result = await this.o.queue.playBackground(
            media,
            audio.ambientVolumePercent,
            sessionSignal,
          );
          errors = 0;
        } catch (err) {
          // What played before the drop still counts against the welfare limits.
          const playedSec = (Date.now() - attemptAt) / 1000;
          if (playedSec >= 1) {
            this.budget.record(attemptAt, Date.now());
            await this.persistBudget(blockKey, playedSec);
          }
          // A long file can drop mid-stream (flaky Wi-Fi): keep retrying while each
          // attempt plays a while; give up on errors that come back right away.
          if (playedSec >= AMBIENT_HEALTHY_SEC) errors = 0;
          if (++errors >= AMBIENT_MAX_ERRORS || signal.aborted) throw err;
          this.o.events.warn('ambient', `Nhạc nền bị ngắt (${errorMessage(err)}), thử phát lại`);
          await sleep(AMBIENT_RETRY_MS, signal).catch(() => undefined);
          continue;
        }
        if (result.playedFrom && result.playedTo) {
          this.budget.record(result.playedFrom, result.playedTo);
          await this.persistBudget(blockKey, (result.playedTo - result.playedFrom) / 1000);
        }
        if (result.outcome === 'stopped') break;
        // Preempted (the owner talked): play the same piece again.
        if (result.outcome === 'completed') part = (part + 1) % parts.length;
      }
    } finally {
      this.ambientPart.set(soundId, part);
    }
    return errors;
  }

  private async persistBudget(blockKey: string, playedSec: number): Promise<void> {
    const snap = this.budget.snapshot();
    await this.o.state.update((s) => ({
      ...s,
      mediaBudget: snap,
      ambientBlock: {
        key: blockKey,
        usedSec: (s.ambientBlock?.key === blockKey ? s.ambientBlock.usedSec : 0) + playedSec,
      },
    }));
  }
}

function sourceLabel(source: RequestSource): string {
  switch (source) {
    case 'web':
      return 'web';
    case 'ios':
      return 'iPhone';
    case 'telegram':
      return 'Telegram';
    case 'schedule':
      return 'lịch';
    case 'notification':
      return 'thông báo';
    case 'system':
      return 'hệ thống';
  }
}
