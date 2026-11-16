import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { CameraRouter } from '../device/camera-router.js';
import type { AudioHub } from '../stream/audio-hub.js';
import type { MjpegHub } from '../stream/mjpeg-hub.js';
import { recordFromHub } from '../stream/audio-tap.js';
import type { Logger } from '../logger.js';
import type { DataPaths } from '../storage/paths.js';
import { AppError, errorMessage } from '../util/errors.js';
import { fileTimestamp } from '../util/time.js';
import { httpInputArgs, rtspInputArgs, runFfmpeg, type FfmpegBins } from './ffmpeg.js';

export type AudioFormat = 'ogg' | 'm4a' | 'mp3';

export interface CaptureOptions {
  camera: CameraRouter;
  audioHub: AudioHub;
  /** Live frames; clips from the phone app are made from these and the audio hub. */
  mjpegHub?: MjpegHub;
  paths: DataPaths;
  bins: FfmpegBins;
  log: Logger;
  timezone: string;
  /** Returns a reason when capture is not possible right now (thermal pause). */
  unavailableReason: () => string | undefined;
  /** Fresh frame from the live MJPEG stream, if someone is watching. */
  latestFrame?: () => Buffer | undefined;
}

const MAX_CONCURRENT_JOBS = 2;
export const MAX_CLIP_SECONDS = 120;
export const MAX_AUDIO_SECONDS = 120;

/** Snapshot / clip / audio capture from IP Webcam. */
export class CaptureService {
  private running = 0;

  constructor(private readonly o: CaptureOptions) {}

  async snapshot(opts: { autofocus?: boolean } = {}): Promise<Buffer> {
    this.assertAvailable();
    // Someone is watching: reuse the live frame instead of opening /shot.jpg.
    const live = opts.autofocus ? undefined : this.o.latestFrame?.();
    return live ?? this.o.camera.snapshot(opts);
  }

  /**
   * Record an H.264/AAC MP4 with faststart. Prefers stream-copy from RTSP (no
   * transcode, near-zero CPU); falls back to transcoding MJPEG+WAV over HTTP when
   * RTSP is unavailable.
   */
  async recordClip(seconds: number): Promise<{ file: string; durationSec: number }> {
    this.assertAvailable();
    const secs = clamp(Math.round(seconds), 1, MAX_CLIP_SECONDS);
    const file = path.join(
      this.o.paths.clips,
      `clip_${fileTimestamp(new Date(), this.o.timezone)}.mp4`,
    );
    return this.withSlot(async () => {
      const timeoutMs = (secs + 30) * 1000;
      if (this.o.camera.viaPhone) {
        await this.clipFromHubs(secs, file, timeoutMs);
        await assertNonEmpty(file);
        return { file, durationSec: secs };
      }
      try {
        await runFfmpeg(
          this.o.bins,
          [
            ...rtspInputArgs(this.o.camera.rtspUrl),
            '-t',
            String(secs),
            '-c:v',
            'copy',
            '-c:a',
            'aac',
            '-b:a',
            '64k',
            '-movflags',
            '+faststart',
            file,
          ],
          timeoutMs,
        );
      } catch (err) {
        this.o.log.warn({ err: errorMessage(err) }, 'clip RTSP thất bại, chuyển sang MJPEG');
        await rm(file, { force: true });
        await runFfmpeg(
          this.o.bins,
          [
            '-f',
            'mjpeg',
            ...httpInputArgs(this.o.camera.ffmpegVideoUrl),
            ...httpInputArgs(this.o.camera.ffmpegAudioUrl),
            '-t',
            String(secs),
            '-map',
            '0:v',
            '-map',
            '1:a?',
            '-c:v',
            'libx264',
            '-preset',
            'veryfast',
            '-crf',
            '26',
            '-pix_fmt',
            'yuv420p',
            '-c:a',
            'aac',
            '-b:a',
            '64k',
            '-movflags',
            '+faststart',
            file,
          ],
          timeoutMs + 30_000,
        );
      }
      await assertNonEmpty(file);
      return { file, durationSec: secs };
    });
  }

  /**
   * Record live audio from the shared audio upstream (no extra connection to the
   * phone). ogg = Opus for Telegram voice notes, m4a = AAC for iOS, wav = raw.
   */
  async recordAudio(
    seconds: number,
    format: AudioFormat | 'wav',
    targetDir = this.o.paths.tmp,
  ): Promise<string> {
    this.assertAvailable();
    const secs = clamp(Math.round(seconds), 1, MAX_AUDIO_SECONDS);
    const base = path.join(
      targetDir,
      `audio_${fileTimestamp(new Date(), this.o.timezone)}_${randomUUID().slice(0, 8)}`,
    );
    const wav = `${base}.wav`;
    await recordFromHub(this.o.audioHub, secs, wav);
    if (format === 'wav') return wav;
    const file = `${base}.${format}`;
    try {
      await runFfmpeg(this.o.bins, ['-i', wav, ...audioCodecArgs(format), file], 60_000);
      await assertNonEmpty(file);
      return file;
    } finally {
      await rm(wav, { force: true });
    }
  }

  /**
   * Phone app source: JPEG frames from the video hub piped into ffmpeg (H.264,
   * real arrival times) while the audio hub records the same seconds; then mux.
   */
  private async clipFromHubs(secs: number, file: string, timeoutMs: number): Promise<void> {
    const hub = this.o.mjpegHub;
    if (!hub) throw new AppError('CAPTURE_UNAVAILABLE', 'Không có luồng hình để ghi', 503);
    const base = file.replace(/\.mp4$/, '');
    const video = `${base}.video.mp4`;
    const wav = `${base}.wav`;
    try {
      const [, audioOk] = await Promise.all([
        this.framesToMp4(hub, secs, video, timeoutMs),
        recordFromHub(this.o.audioHub, secs, wav).then(
          () => true,
          (err: unknown) => {
            this.o.log.warn({ err: errorMessage(err) }, 'clip: không có âm thanh');
            return false;
          },
        ),
      ]);
      await runFfmpeg(
        this.o.bins,
        [
          '-i',
          video,
          ...(audioOk
            ? ['-i', wav, '-map', '0:v', '-map', '1:a', '-c:a', 'aac', '-b:a', '64k', '-shortest']
            : []),
          '-c:v',
          'copy',
          '-movflags',
          '+faststart',
          file,
        ],
        60_000,
      );
    } finally {
      await rm(video, { force: true });
      await rm(wav, { force: true });
    }
  }

  private framesToMp4(hub: MjpegHub, secs: number, out: string, timeoutMs: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const child = spawn(
        this.o.bins.ffmpeg,
        [
          '-hide_banner',
          '-nostdin',
          '-loglevel',
          'error',
          '-y',
          '-f',
          'mjpeg',
          '-use_wallclock_as_timestamps',
          '1',
          '-i',
          'pipe:0',
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '26',
          '-pix_fmt',
          'yuv420p',
          '-fps_mode',
          'vfr',
          '-movflags',
          '+faststart',
          out,
        ],
        { stdio: ['pipe', 'ignore', 'pipe'] },
      );
      let stderr = '';
      child.stderr?.on('data', (c: Buffer) => (stderr = (stderr + c.toString()).slice(-1000)));
      child.stdin?.on('error', () => undefined);
      let frames = 0;
      let firstAt = 0;
      let ended = false;
      const end = () => {
        if (ended) return;
        ended = true;
        clearTimeout(timer);
        unsubscribe();
        child.stdin?.end();
      };
      const timer = setTimeout(end, timeoutMs);
      const unsubscribe = hub.subscribe({
        deliver: (frame) => {
          if (ended) return;
          firstAt ||= Date.now();
          frames++;
          child.stdin?.write(frame);
          if (Date.now() - firstAt >= secs * 1000) end();
        },
        close: () => end(),
      });
      child.once('error', reject);
      child.once('exit', (code) => {
        end();
        if (code === 0 && frames > 0) resolve();
        else
          reject(
            new AppError(
              'CAPTURE_EMPTY',
              frames === 0 ? 'Điện thoại không gửi hình' : `ffmpeg lỗi: ${stderr.trim()}`,
              502,
            ),
          );
      });
    });
  }

  private assertAvailable(): void {
    const reason = this.o.unavailableReason();
    if (reason) throw new AppError('CAMERA_PAUSED', reason, 503);
  }

  private async withSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.running >= MAX_CONCURRENT_JOBS) {
      throw new AppError(
        'CAPTURE_BUSY',
        'Đang có quá nhiều tác vụ ghi hình, thử lại sau ít giây',
        429,
      );
    }
    this.running++;
    try {
      return await fn();
    } finally {
      this.running--;
    }
  }
}

export function audioCodecArgs(format: AudioFormat): string[] {
  switch (format) {
    case 'ogg':
      // Telegram voice notes must be OGG/Opus to render as a voice message.
      return ['-ac', '1', '-c:a', 'libopus', '-b:a', '32k', '-application', 'voip'];
    case 'm4a':
      return ['-ac', '1', '-c:a', 'aac', '-b:a', '64k', '-movflags', '+faststart'];
    case 'mp3':
      return ['-ac', '1', '-c:a', 'libmp3lame', '-b:a', '96k'];
  }
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

async function assertNonEmpty(file: string): Promise<void> {
  const s = await stat(file).catch(() => undefined);
  if (!s || s.size < 1024) {
    await rm(file, { force: true });
    throw new AppError('CAPTURE_EMPTY', 'ffmpeg không ghi được dữ liệu từ camera', 502);
  }
}
