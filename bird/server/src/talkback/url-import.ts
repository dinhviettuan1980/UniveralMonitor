import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import type { SoundCategory, SoundImport } from '@birdmonitor/shared';
import type { EventBus } from '../events/bus.js';
import type { Logger } from '../logger.js';
import type { EventLog } from '../storage/event-log.js';
import { Errors, errorMessage } from '../util/errors.js';
import { runCommand } from '../util/process.js';
import type { SoundLibrary } from './sound-library.js';

export interface UrlImportRequest {
  url: string;
  name?: string;
  category: SoundCategory;
  /** Keep the picture (for the phone screen); otherwise audio only. */
  video: boolean;
  /** Videos only: the owner checked there are no birds in it. */
  noBirds?: boolean;
  /** Part of the video to keep, in seconds from its start. */
  startSec?: number;
  maxMin: number;
}

const MAX_JOBS_KEPT = 20;
const MAX_RUNNING = 2;

/**
 * Adds library sounds from a YouTube (or any yt-dlp supported) link. Downloads
 * run in the background — a 30-minute video takes a few minutes — and are
 * listed by `list()` until they finish.
 */
export class UrlImporter {
  private readonly jobs: SoundImport[] = [];

  constructor(
    private readonly o: {
      bin: string;
      tmpDir: string;
      library: SoundLibrary;
      events: EventLog;
      bus: EventBus;
      log: Logger;
    },
  ) {}

  list(): SoundImport[] {
    return this.jobs.map((j) => ({ ...j }));
  }

  start(req: UrlImportRequest): SoundImport {
    let url: URL;
    try {
      url = new URL(req.url.trim());
    } catch {
      throw Errors.badRequest('Link không hợp lệ');
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:')
      throw Errors.badRequest('Link phải bắt đầu bằng https://');
    if (
      this.jobs.filter((j) => j.status === 'downloading' || j.status === 'converting').length >=
      MAX_RUNNING
    )
      throw Errors.conflict('IMPORT_BUSY', 'Đang tải 2 link, đợi xong rồi thêm tiếp');
    const job: SoundImport = {
      id: randomUUID().slice(0, 8),
      url: url.toString(),
      name: req.name?.trim() || 'Đang lấy tên…',
      status: 'downloading',
      startedAt: new Date().toISOString(),
    };
    this.jobs.unshift(job);
    this.jobs.length = Math.min(this.jobs.length, MAX_JOBS_KEPT);
    this.changed();
    void this.run(job, req);
    return { ...job };
  }

  private async run(job: SoundImport, req: UrlImportRequest): Promise<void> {
    const dir = path.join(this.o.tmpDir, `import-${job.id}`);
    try {
      await mkdir(dir, { recursive: true });
      const info = await runCommand(
        this.o.bin,
        [
          '--no-playlist',
          '--no-warnings',
          '--skip-download',
          '--print',
          '%(title)s',
          '--',
          job.url,
        ],
        { timeoutMs: 60_000 },
      );
      const title = info.stdout.toString('utf8').trim().split('\n')[0] ?? '';
      if (!req.name?.trim()) job.name = title.slice(0, 80) || 'Không tên';
      this.changed();
      const start = Math.max(0, Math.round(req.startSec ?? 0));
      const end = start + Math.round(req.maxMin * 60);
      await runCommand(
        this.o.bin,
        [
          '--no-playlist',
          '--no-warnings',
          '--no-progress',
          '-f',
          req.video ? 'bv*+ba/b' : 'ba/b',
          ...(req.video ? ['-S', 'res:480'] : []),
          '--download-sections',
          `*${start}-${end}`,
          '-o',
          path.join(dir, 'media.%(ext)s'),
          '--',
          job.url,
        ],
        { timeoutMs: 30 * 60_000 },
      );
      const file = (await readdir(dir)).find((f) => f.startsWith('media.'));
      if (!file) throw new Error('yt-dlp không tạo ra file');
      job.status = 'converting';
      this.changed();
      const sound = await this.o.library.add(path.join(dir, file), {
        name: job.name,
        category: req.category,
        sourceUrl: job.url,
        noBirds: req.video && req.noBirds === true,
        small: req.video,
      });
      job.status = 'done';
      job.soundId = sound.id;
      this.o.events.info(
        'sound',
        `Đã thêm "${sound.name}" từ link (${Math.round(sound.durationSec / 60)} phút)`,
      );
    } catch (err) {
      job.status = 'failed';
      job.error = friendlyError(errorMessage(err));
      this.o.log.warn({ url: job.url, err: errorMessage(err) }, 'tải từ link lỗi');
      this.o.events.warn('sound', `Không thêm được "${job.name}" từ link: ${job.error}`);
    } finally {
      await rm(dir, { recursive: true, force: true });
      this.changed();
    }
  }

  private changed(): void {
    this.o.bus.emit('status.changed', 'sounds');
  }
}

function friendlyError(message: string): string {
  if (/ENOENT/.test(message)) return 'Server chưa cài yt-dlp';
  if (/Sign in to confirm|bot/i.test(message))
    return 'YouTube chặn tải từ server; tải về máy rồi thêm bằng file';
  if (/Private video|Video unavailable|not available/i.test(message))
    return 'Video riêng tư hoặc không còn trên YouTube';
  return (
    message
      .split('\n')
      .find((l) => /ERROR/.test(l))
      ?.slice(0, 200) ?? message.slice(0, 200)
  );
}
