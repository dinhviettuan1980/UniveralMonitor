import type { ChildProcess } from 'node:child_process';
import path from 'node:path';
import type { CameraRouter } from '../device/camera-router.js';
import type { Logger } from '../logger.js';
import { applyRetention, listFiles } from '../storage/retention.js';
import { backoffDelay, sleep } from '../util/backoff.js';
import { ProcessRegistry, ffmpegGracefulStop } from '../util/process.js';
import { rtspInputArgs, type FfmpegBins } from './ffmpeg.js';

export interface RollingRecorderOptions {
  camera: CameraRouter;
  dir: string;
  bins: FfmpegBins;
  processes: ProcessRegistry;
  log: Logger;
  segmentSec: number;
  retentionMs: number;
  maxBytes: number;
  pausedReason: () => string | undefined;
}

/**
 * Continuous RTSP recording into fixed-length MP4 segments (stream copy, no
 * transcode). Enforces both the age limit and a hard byte cap after every
 * segment so the server disk can never fill up.
 */
export class RollingRecorder {
  private child: ChildProcess | undefined;
  private controller: AbortController | undefined;
  private loop: Promise<void> | undefined;

  constructor(private readonly o: RollingRecorderOptions) {}

  start(): void {
    if (this.loop) return;
    this.controller = new AbortController();
    this.loop = this.run(this.controller.signal);
  }

  async stop(): Promise<void> {
    this.controller?.abort();
    if (this.child) await ProcessRegistry.stop(this.child, 5000, ffmpegGracefulStop);
    await this.loop;
    this.loop = undefined;
  }

  async enforce(): Promise<{ deleted: number; freedBytes: number }> {
    const files = await listFiles(this.o.dir);
    // Never delete the newest file: it is the segment being written.
    const newest = files.sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
    return applyRetention(this.o.dir, {
      maxAgeMs: this.o.retentionMs,
      maxBytes: this.o.maxBytes,
      protect: newest && this.child ? new Set([newest.path]) : undefined,
    });
  }

  private async run(signal: AbortSignal): Promise<void> {
    let attempt = 0;
    const enforceTimer = setInterval(() => void this.enforce().catch(() => undefined), 60_000);
    try {
      while (!signal.aborted) {
        // Continuous recording needs IP Webcam's RTSP; the phone app streams on demand only.
        const paused =
          this.o.pausedReason() ??
          (this.o.camera.viaPhone ? 'ghi liên tục chỉ chạy với IP Webcam (RTSP)' : undefined);
        if (paused) {
          await sleep(30_000, signal).catch(() => undefined);
          continue;
        }
        const started = Date.now();
        await this.runOnce(signal);
        if (signal.aborted) break;
        attempt = Date.now() - started > 60_000 ? 0 : attempt + 1;
        await sleep(backoffDelay(attempt, { initialMs: 2000, maxMs: 60_000 }), signal).catch(
          () => undefined,
        );
      }
    } finally {
      clearInterval(enforceTimer);
    }
  }

  private runOnce(signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const pattern = path.join(this.o.dir, 'rec_%Y-%m-%d_%H-%M-%S.mp4');
      const child = this.o.processes.spawn(
        'rolling-recorder',
        this.o.bins.ffmpeg,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          ...rtspInputArgs(this.o.camera.rtspUrl),
          '-map',
          '0:v',
          '-map',
          '0:a?',
          '-c:v',
          'copy',
          '-c:a',
          'aac',
          '-b:a',
          '48k',
          '-f',
          'segment',
          '-segment_time',
          String(this.o.segmentSec),
          '-segment_format',
          'mp4',
          '-segment_format_options',
          'movflags=+faststart',
          '-reset_timestamps',
          '1',
          '-strftime',
          '1',
          pattern,
        ],
        { gracefulStop: ffmpegGracefulStop },
      );
      this.child = child;
      let stderr = '';
      child.stderr?.on('data', (c: Buffer) => {
        stderr = (stderr + c.toString()).slice(-2000);
      });
      const onAbort = () => void ProcessRegistry.stop(child, 5000, ffmpegGracefulStop);
      signal.addEventListener('abort', onAbort, { once: true });
      child.once('exit', (code) => {
        signal.removeEventListener('abort', onAbort);
        this.child = undefined;
        if (!signal.aborted)
          this.o.log.warn({ code, stderr: stderr.trim() }, 'rolling recorder dừng, sẽ chạy lại');
        void this.enforce().catch(() => undefined);
        resolve();
      });
    });
  }
}
