import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { MediaFile, TimelapseDay } from '@birdmonitor/shared';
import type { Logger } from '../logger.js';
import type { DataPaths } from '../storage/paths.js';
import { applyRetention } from '../storage/retention.js';
import { AppError } from '../util/errors.js';
import { fileTimestamp, localDate } from '../util/time.js';
import type { CaptureService } from './capture-service.js';
import { runFfmpeg, type FfmpegBins } from './ffmpeg.js';

/** Frame rate for the assembled clip, chosen so a full day lands near the target length. */
export function timelapseFps(frames: number, targetSec: number): number {
  if (frames <= 0) return 1;
  return Math.min(30, Math.max(1, Math.round(frames / targetSec)));
}

/**
 * Daily timelapse: one frame every TIMELAPSE_INTERVAL_MIN into
 * data/timelapse/YYYY-MM-DD/, assembled at 20:00 into timelapse.mp4.
 * Frames are deleted once the video exists, to save disk.
 */
export class Timelapse {
  constructor(
    private readonly capture: CaptureService,
    private readonly paths: DataPaths,
    private readonly bins: FfmpegBins,
    private readonly log: Logger,
    private readonly timezone: string,
    private readonly targetSec: number,
    private readonly retentionDays: number,
  ) {}

  async captureFrame(): Promise<string> {
    const now = new Date();
    const dir = this.paths.timelapseDay(localDate(now, this.timezone));
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, `frame_${fileTimestamp(now, this.timezone)}.jpg`);
    await writeFile(file, await this.capture.snapshot());
    return file;
  }

  /** Assemble the given day's frames (default: today). Returns the video path. */
  async assemble(date = localDate(new Date(), this.timezone)): Promise<string> {
    const dir = this.paths.timelapseDay(date);
    const frames = (await readdir(dir).catch(() => [] as string[]))
      .filter((f) => f.endsWith('.jpg'))
      .sort();
    if (frames.length < 2) {
      throw new AppError(
        'TIMELAPSE_EMPTY',
        `Ngày ${date} chưa đủ ảnh để ghép timelapse (${frames.length} ảnh)`,
        409,
      );
    }
    const listFile = path.join(dir, 'frames.txt');
    await writeFile(listFile, frames.map((f) => `file '${f}'`).join('\n'));
    const out = path.join(dir, 'timelapse.mp4');
    const fps = timelapseFps(frames.length, this.targetSec);
    await runFfmpeg(
      this.bins,
      [
        '-f',
        'concat',
        '-safe',
        '0',
        '-r',
        String(fps),
        '-i',
        listFile,
        '-vf',
        'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p',
        '-c:v',
        'libx264',
        '-preset',
        'medium',
        '-crf',
        '24',
        '-r',
        '30',
        '-movflags',
        '+faststart',
        out,
      ],
      10 * 60_000,
    );
    await rm(listFile, { force: true });
    for (const f of frames) await rm(path.join(dir, f), { force: true });
    this.log.info({ date, frames: frames.length, fps }, 'đã ghép timelapse');
    return out;
  }

  async list(): Promise<TimelapseDay[]> {
    const days = (await readdir(this.paths.timelapse).catch(() => [] as string[]))
      .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
      .sort()
      .reverse();
    const out: TimelapseDay[] = [];
    for (const date of days) {
      const dir = this.paths.timelapseDay(date);
      const files = await readdir(dir).catch(() => [] as string[]);
      let video: MediaFile | undefined;
      if (files.includes('timelapse.mp4')) {
        const s = await stat(path.join(dir, 'timelapse.mp4'));
        video = {
          name: `timelapse-${date}.mp4`,
          path: `/api/media/timelapse/${date}/timelapse.mp4`,
          sizeBytes: s.size,
          createdAt: s.mtime.toISOString(),
          durationSec: this.targetSec,
        };
      }
      out.push({ date, frames: files.filter((f) => f.endsWith('.jpg')).length, video });
    }
    return out;
  }

  async cleanup(): Promise<{ deleted: number; freedBytes: number }> {
    return applyRetention(this.paths.timelapse, {
      maxAgeMs: this.retentionDays * 86_400_000,
      recursive: true,
    });
  }
}
