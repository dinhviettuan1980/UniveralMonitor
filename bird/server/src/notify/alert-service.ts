import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { AlertEvent } from '@birdmonitor/shared';
import { runFfmpeg, type FfmpegBins } from '../capture/ffmpeg.js';
import type { EventBus } from '../events/bus.js';
import type { Logger } from '../logger.js';
import { JsonStore } from '../storage/json-store.js';
import type { DataPaths } from '../storage/paths.js';
import { errorMessage } from '../util/errors.js';
import type { AlertInput, AlertSink } from './types.js';

/** Files belonging to an alert, stored under data/alerts/. */
export interface AlertFiles {
  snapshot?: string;
  audioOgg?: string;
  audioM4a?: string;
  video?: string;
}

export interface AlertDelivery {
  alert: AlertEvent;
  files: AlertFiles;
  timeSensitive: boolean;
  category: NonNullable<AlertInput['category']>;
}

export interface AlertChannel {
  readonly name: string;
  send(delivery: AlertDelivery): Promise<void>;
}

const outboxSchema = z.object({
  entries: z.array(
    z.object({
      id: z.string(),
      channel: z.string(),
      alert: z.custom<AlertEvent>(),
      files: z.object({
        snapshot: z.string().optional(),
        audioOgg: z.string().optional(),
        audioM4a: z.string().optional(),
        video: z.string().optional(),
      }),
      timeSensitive: z.boolean(),
      category: z.enum(['CONTACT_CALL', 'NIGHT_FRIGHT', 'GENERIC']),
      attempts: z.number(),
      nextAt: z.number(),
    }),
  ),
});

const OUTBOX_MAX_AGE_MS = 24 * 60 * 60_000;
const OUTBOX_RETRY_MS = 60_000;

/**
 * Fan-out of alerts to every channel (WebSocket via the bus, APNs, Telegram).
 * A failing channel never blocks the others; important alerts that could not be
 * delivered are persisted to an outbox and retried every minute for 24 h.
 */
export class AlertService implements AlertSink {
  private readonly channels: AlertChannel[] = [];
  private readonly outbox: JsonStore<z.infer<typeof outboxSchema>>;
  private retryTimer: NodeJS.Timeout | undefined;
  private readonly recentAlerts: AlertEvent[] = [];

  constructor(
    private readonly paths: DataPaths,
    private readonly bins: FfmpegBins,
    private readonly bus: EventBus,
    private readonly log: Logger,
  ) {
    this.outbox = new JsonStore(paths.outboxFile, outboxSchema, () => ({ entries: [] }));
  }

  addChannel(channel: AlertChannel): void {
    this.channels.push(channel);
  }

  async start(): Promise<void> {
    await this.outbox.load();
    this.retryTimer = setInterval(() => void this.retryOutbox(), OUTBOX_RETRY_MS);
  }

  stop(): void {
    clearInterval(this.retryTimer);
  }

  recent(limit = 50): AlertEvent[] {
    return this.recentAlerts.slice(0, limit);
  }

  async raise(input: AlertInput): Promise<void> {
    const id = `${Date.now()}-${randomUUID().slice(0, 8)}`;
    const files = await this.storeFiles(id, input);
    const alert: AlertEvent = {
      id,
      type: input.type,
      severity: input.severity,
      title: input.title,
      body: input.body,
      at: new Date().toISOString(),
      snapshotPath: files.snapshot
        ? `/api/media/alerts/${path.basename(files.snapshot)}`
        : undefined,
      audioPath: files.audioM4a ? `/api/media/alerts/${path.basename(files.audioM4a)}` : undefined,
    };
    this.recentAlerts.unshift(alert);
    if (this.recentAlerts.length > 100) this.recentAlerts.length = 100;
    this.bus.emit('alert', alert);
    const delivery: AlertDelivery = {
      alert,
      files,
      timeSensitive: input.timeSensitive ?? false,
      category: input.category ?? 'GENERIC',
    };
    const targets = input.channels
      ? this.channels.filter((c) => (input.channels as string[]).includes(c.name))
      : this.channels;
    await Promise.all(
      targets.map(async (ch) => {
        try {
          await ch.send(delivery);
        } catch (err) {
          this.log.warn(
            { channel: ch.name, alert: alert.type, err: errorMessage(err) },
            'gửi cảnh báo thất bại',
          );
          if (input.important || input.severity === 'critical')
            await this.enqueue(ch.name, delivery);
        }
      }),
    );
  }

  private async storeFiles(id: string, input: AlertInput): Promise<AlertFiles> {
    const files: AlertFiles = { video: input.videoFile };
    if (input.snapshot) {
      files.snapshot = path.join(this.paths.alerts, `${id}.jpg`);
      await writeFile(files.snapshot, input.snapshot);
    }
    if (input.audioFile) {
      // One capture, two encodings: OGG/Opus for Telegram voice, AAC for iOS.
      try {
        files.audioOgg = path.join(this.paths.alerts, `${id}.ogg`);
        files.audioM4a = path.join(this.paths.alerts, `${id}.m4a`);
        await runFfmpeg(
          this.bins,
          [
            '-i',
            input.audioFile,
            '-map',
            '0:a',
            '-ac',
            '1',
            '-c:a',
            'libopus',
            '-b:a',
            '32k',
            files.audioOgg,
            '-map',
            '0:a',
            '-ac',
            '1',
            '-c:a',
            'aac',
            '-b:a',
            '64k',
            '-movflags',
            '+faststart',
            files.audioM4a,
          ],
          60_000,
        );
      } catch (err) {
        this.log.warn({ err: errorMessage(err) }, 'không chuyển được audio cảnh báo');
        files.audioOgg = undefined;
        files.audioM4a = undefined;
      } finally {
        await rm(input.audioFile, { force: true });
      }
    }
    return files;
  }

  private async enqueue(channel: string, d: AlertDelivery): Promise<void> {
    await this.outbox.update(({ entries }) => ({
      entries: [
        ...entries,
        {
          id: randomUUID(),
          channel,
          alert: d.alert,
          files: d.files,
          timeSensitive: d.timeSensitive,
          category: d.category,
          attempts: 1,
          nextAt: Date.now() + OUTBOX_RETRY_MS,
        },
      ].slice(-200),
    }));
  }

  private async retryOutbox(): Promise<void> {
    const now = Date.now();
    const due = this.outbox.get().entries.filter((e) => e.nextAt <= now);
    if (due.length === 0) return;
    const delivered = new Set<string>();
    const expired = new Set<string>();
    for (const e of due) {
      if (now - Date.parse(e.alert.at) > OUTBOX_MAX_AGE_MS) {
        expired.add(e.id);
        continue;
      }
      const ch = this.channels.find((c) => c.name === e.channel);
      if (!ch) {
        expired.add(e.id);
        continue;
      }
      try {
        await ch.send({
          alert: { ...e.alert, title: `[Gửi lại] ${e.alert.title}` },
          files: e.files,
          timeSensitive: e.timeSensitive,
          category: e.category,
        });
        delivered.add(e.id);
      } catch {
        // stays in the outbox
      }
    }
    await this.outbox.update(({ entries }) => ({
      entries: entries
        .filter((e) => !delivered.has(e.id) && !expired.has(e.id))
        .map((e) =>
          due.some((d) => d.id === e.id)
            ? {
                ...e,
                attempts: e.attempts + 1,
                nextAt: now + Math.min(15 * 60_000, OUTBOX_RETRY_MS * 2 ** e.attempts),
              }
            : e,
        ),
    }));
    if (delivered.size)
      this.log.info({ count: delivered.size }, 'đã gửi lại cảnh báo trong outbox');
  }
}
