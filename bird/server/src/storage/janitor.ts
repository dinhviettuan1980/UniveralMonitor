import { statfs } from 'node:fs/promises';
import type { DiskStatus } from '@birdmonitor/shared';
import type { Logger } from '../logger.js';
import type { DataPaths } from './paths.js';
import { applyRetention, dirSize, formatBytes, listFiles, planRetention } from './retention.js';
import { rm } from 'node:fs/promises';

export interface JanitorOptions {
  paths: DataPaths;
  log: Logger;
  recordingsRetentionMs: number;
  recordingsMaxBytes: number;
  /** Hard cap for everything BirdMonitor stores (clips, alerts, timelapse, recordings). */
  dataMaxBytes: number;
  timelapseRetentionMs: number;
  /** Protect the segment the rolling recorder is currently writing. */
  activeRecording?: () => string | undefined;
}

const DAY = 86_400_000;

/** Retention for every media directory plus a global byte cap. */
export class StorageJanitor {
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly o: JanitorOptions) {}

  start(): void {
    void this.run().catch((err: unknown) => this.o.log.warn({ err }, 'janitor lỗi'));
    this.timer = setInterval(
      () => void this.run().catch((err: unknown) => this.o.log.warn({ err }, 'janitor lỗi')),
      60 * 60_000,
    );
  }

  stop(): void {
    clearInterval(this.timer);
  }

  async run(): Promise<{ deleted: number; freedBytes: number }> {
    const p = this.o.paths;
    const results = await Promise.all([
      applyRetention(p.recordings, {
        maxAgeMs: this.o.recordingsRetentionMs,
        maxBytes: this.o.recordingsMaxBytes,
      }),
      applyRetention(p.clips, { maxAgeMs: 3 * DAY }),
      applyRetention(p.alerts, { maxAgeMs: 7 * DAY }),
      applyRetention(p.training, { maxAgeMs: 30 * DAY }),
      applyRetention(p.tmp, { maxAgeMs: DAY }),
      applyRetention(p.talk, { maxAgeMs: DAY }),
      applyRetention(p.timelapse, { maxAgeMs: this.o.timelapseRetentionMs, recursive: true }),
    ]);
    let deleted = results.reduce((n, r) => n + r.deleted, 0);
    let freed = results.reduce((n, r) => n + r.freedBytes, 0);

    // Global cap across all media, oldest first. Sounds/settings are never touched.
    const media = (
      await Promise.all(
        [p.recordings, p.clips, p.alerts, p.timelapse, p.training].map((d) => listFiles(d, true)),
      )
    ).flat();
    const active = this.o.activeRecording?.();
    const doomed = planRetention(media, {
      now: Date.now(),
      maxBytes: this.o.dataMaxBytes,
      protect: active ? new Set([active]) : undefined,
    });
    for (const f of doomed) {
      await rm(f.path, { force: true });
      freed += f.size;
      deleted++;
    }
    if (deleted) this.o.log.info({ deleted, freed: formatBytes(freed) }, 'đã dọn dữ liệu cũ');
    return { deleted, freedBytes: freed };
  }

  async disk(): Promise<DiskStatus> {
    const s = await statfs(this.o.paths.root);
    return {
      totalBytes: s.blocks * s.bsize,
      freeBytes: s.bavail * s.bsize,
      recordingsBytes: await dirSize(this.o.paths.root),
      recordingsCapBytes: this.o.dataMaxBytes,
    };
  }
}
