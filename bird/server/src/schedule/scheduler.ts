import cron, { type ScheduledTask } from 'node-cron';
import type { RuntimeSettings, ScheduleAction, ScheduleEntry } from '@birdmonitor/shared';
import { SCHEDULE_ACTION_LABELS } from '@birdmonitor/shared';
import type { Timelapse } from '../capture/timelapse.js';
import type { AndroidDevice } from '../device/android-device.js';
import type { Logger } from '../logger.js';
import type { AlertSink } from '../notify/types.js';
import type { LightService } from '../plug/light-service.js';
import type { EventLog } from '../storage/event-log.js';
import type { StorageJanitor } from '../storage/janitor.js';
import { formatBytes } from '../storage/retention.js';
import type { SettingsStore } from '../storage/stores.js';
import type { TalkbackService } from '../talkback/talkback-service.js';
import { errorMessage } from '../util/errors.js';
import { isWithinWindow, localDate, localMinuteOfDay, parseHHMM } from '../util/time.js';

export interface SchedulerOptions {
  settings: SettingsStore;
  talkback: TalkbackService;
  light: LightService;
  device: AndroidDevice;
  timelapse: Timelapse;
  janitor: StorageJanitor;
  alerts: AlertSink;
  events: EventLog;
  log: Logger;
  timezone: string;
  timelapseIntervalMin: number;
  /** Speech lessons run at settings.training.times. */
  training?: { runSession(source: 'schedule'): Promise<unknown> };
  /** Daily summary text, sent with the 20:00 timelapse. */
  dailyReport?: () => string;
  /** Unusual-inactivity / not-eating check, run at 13:00 and 18:00. */
  healthCheck?: () => Promise<void>;
}

/** How each routine action affects ambient audio. */
const AMBIENT_EFFECT: Partial<Record<ScheduleAction, 'start' | 'stop'>> = {
  morning: 'start',
  resume_ambient: 'start',
  rest: 'stop',
  evening: 'stop',
};

/** Daylight window for timelapse frames (night frames are just black). */
const TIMELAPSE_WINDOW = { start: '05:30', end: '20:00' };

/** Converts "HH:MM" into a daily cron expression. */
export function dailyCron(time: string): string {
  const [h, m] = time.split(':').map(Number);
  return `${m} ${h} * * *`;
}

/**
 * Runs the user's daily routine (editable in Cài đặt) plus fixed housekeeping
 * jobs. Welfare guardrails are enforced by TalkbackService/MediaBudget and the
 * device screen guard, so a misconfigured schedule cannot bypass them.
 */
export class Scheduler {
  private routine: ScheduledTask[] = [];
  private fixed: ScheduledTask[] = [];
  private unsubscribe: (() => void) | undefined;

  constructor(private readonly o: SchedulerOptions) {}

  start(): void {
    this.applyRoutine(this.o.settings.get());
    this.unsubscribe = this.o.settings.onChange((s) => this.applyRoutine(s));
    const tz = { timezone: this.o.timezone, noOverlap: true };
    if (this.o.healthCheck) {
      const check = this.o.healthCheck;
      this.fixed.push(
        cron.schedule('0 13,18 * * *', () => this.safe('health-check', check), {
          ...tz,
          name: 'health-check',
        }),
      );
    }
    this.fixed.push(
      cron.schedule(
        `*/${this.o.timelapseIntervalMin} * * * *`,
        () => this.safe('timelapse-frame', () => this.timelapseFrame(), { quiet: true }),
        { ...tz, name: 'timelapse-frame' },
      ),
    );
  }

  async stop(): Promise<void> {
    this.unsubscribe?.();
    await Promise.all([...this.routine, ...this.fixed].map((t) => t.destroy()));
    this.routine = [];
    this.fixed = [];
  }

  /** Run an action immediately (UI "chạy thử" button). */
  runNow(action: ScheduleAction): Promise<void> {
    return this.run(action);
  }

  /** Run one schedule entry now (needed for play_sound, which carries its sound). */
  runEntryNow(id: string): Promise<void> {
    const entry = this.o.settings.get().schedule.entries.find((e) => e.id === id);
    if (!entry) throw new Error(`Không có dòng lịch "${id}"`);
    return this.run(entry.action, entry);
  }

  /**
   * The scheduled ambient block in effect right now: the latest enabled entry of
   * today that starts or stops ambient audio, if it is a start. Returns its block
   * key (date + entry id), or undefined outside music hours.
   */
  currentAmbientBlock(now = new Date()): string | undefined {
    const settings = this.o.settings.get().schedule;
    if (!settings.enabled) return undefined;
    const minute = localMinuteOfDay(now, this.o.timezone);
    const last = settings.entries
      .filter((e) => e.enabled && AMBIENT_EFFECT[e.action] !== undefined)
      .filter((e) => parseHHMM(e.time) <= minute)
      .sort((a, b) => parseHHMM(b.time) - parseHHMM(a.time))[0];
    if (!last || AMBIENT_EFFECT[last.action] !== 'start') return undefined;
    return this.blockKey(last.id, now);
  }

  /** Switch turned on: resume music right away if we are inside a music block. */
  resumeAmbientIfDue(): { started: boolean; reason?: string } {
    const key = this.currentAmbientBlock();
    if (!key) return { started: false, reason: 'Ngoài giờ nhạc nền theo lịch' };
    return this.o.talkback.startAmbient('schedule', key);
  }

  /**
   * The ambient music switch (web, iOS, Telegram). Off stops music now and keeps
   * the schedule from starting it; on resumes immediately inside a music block.
   */
  async setAmbientEnabled(on: boolean): Promise<{ started: boolean; reason?: string }> {
    const wasOn = this.o.settings.get().audio.ambientEnabled;
    if (wasOn !== on) await this.o.settings.patch({ audio: { ambientEnabled: on } });
    if (!on) return { started: false };
    if (this.o.talkback.ambientActive) return { started: true };
    return this.resumeAmbientIfDue();
  }

  private blockKey(entryId: string, now = new Date()): string {
    return `${localDate(now, this.o.timezone)}-${entryId}`;
  }

  private applyRoutine(settings: RuntimeSettings): void {
    for (const t of this.routine) void t.destroy();
    this.routine = [];
    if (!settings.schedule.enabled) {
      this.o.log.info('lịch tự động đang tắt');
      return;
    }
    if (settings.training.enabled && this.o.training) {
      const training = this.o.training;
      for (const time of settings.training.times) {
        this.routine.push(
          cron.schedule(
            dailyCron(time),
            () => this.safe('training', async () => void (await training.runSession('schedule'))),
            { timezone: this.o.timezone, name: `training-${time}`, noOverlap: true },
          ),
        );
      }
    }
    for (const entry of settings.schedule.entries) {
      if (!entry.enabled) continue;
      this.routine.push(
        cron.schedule(
          dailyCron(entry.time),
          () => this.safe(entry.action, () => this.run(entry.action, entry)),
          {
            timezone: this.o.timezone,
            name: `routine-${entry.id}`,
            noOverlap: true,
          },
        ),
      );
    }
    const lessons = settings.training.enabled && this.o.training ? settings.training.times : [];
    this.o.log.info(
      {
        jobs: this.routine.length,
        plan: [
          ...lessons.map((time) => `${time} training`),
          ...settings.schedule.entries.filter((e) => e.enabled).map((e) => `${e.time} ${e.action}`),
        ].sort(),
      },
      'đã nạp lịch',
    );
  }

  /** Every due job leaves a start and an end line, so the day can be checked from the log. */
  private async safe(
    name: string,
    fn: () => Promise<void>,
    opts: { quiet?: boolean } = {},
  ): Promise<void> {
    const startedAt = Date.now();
    const local = new Date(startedAt).toLocaleTimeString('en-GB', { timeZone: this.o.timezone });
    if (!opts.quiet) this.o.log.info({ job: name, local }, 'tác vụ lịch bắt đầu');
    try {
      await fn();
      if (!opts.quiet)
        this.o.log.info(
          { job: name, sec: Math.round((Date.now() - startedAt) / 1000) },
          'tác vụ lịch xong',
        );
    } catch (err) {
      this.o.log.error({ job: name, err: errorMessage(err) }, 'tác vụ lịch thất bại');
      this.o.events.error('schedule', `Tác vụ "${name}" thất bại: ${errorMessage(err)}`);
    }
  }

  private async run(action: ScheduleAction, entry?: ScheduleEntry): Promise<void> {
    const entryId = entry?.id ?? action;
    this.o.events.info('schedule', `Lịch: ${SCHEDULE_ACTION_LABELS[action]}`);
    switch (action) {
      case 'play_sound': {
        // Replaces whatever ambient audio is playing, within the same guardrails.
        this.o.talkback.stopAmbient('schedule');
        this.reportAmbient(
          this.o.talkback.startAmbient('schedule', this.blockKey(entryId), {
            soundId: entry?.soundId,
            maxSec: (entry?.durationMin ?? 30) * 60,
          }),
        );
        return;
      }
      case 'screen_time': {
        const r = this.o.talkback.startScreen('schedule', {
          soundId: entry?.soundId,
          maxSec: Math.min(entry?.durationMin ?? 15, 30) * 60,
        });
        this.o.log.info({ ...r, durationMin: entry?.durationMin }, 'lịch chiếu video');
        if (!r.started && r.reason)
          this.o.events.info('schedule', `Không chiếu video: ${r.reason}`);
        return;
      }
      case 'morning': {
        if (this.o.light.available)
          await this.o.light.set(true, 'schedule').catch((e: unknown) => this.warn(e));
        this.reportAmbient(this.o.talkback.startAmbient('schedule', this.blockKey(entryId)));
        return;
      }
      case 'rest': {
        this.o.talkback.stopAmbient('rest');
        await this.o.device.screenOff().catch((e: unknown) => this.warn(e));
        return;
      }
      case 'resume_ambient': {
        this.reportAmbient(this.o.talkback.startAmbient('schedule', this.blockKey(entryId)));
        return;
      }
      case 'evening': {
        this.o.talkback.stopAmbient('evening');
        if (this.o.light.available)
          await this.o.light.set(false, 'schedule').catch((e: unknown) => this.warn(e));
        await this.o.device.screenOff().catch((e: unknown) => this.warn(e));
        await this.o.alerts.raise({
          type: 'reminder',
          severity: 'info',
          title: 'Đến giờ đi ngủ 🌙',
          body: 'Đã tắt nhạc, đèn và màn hình. Nhớ phủ lồng cho vẹt nhé.',
        });
        return;
      }
      case 'timelapse': {
        if (this.o.dailyReport) {
          await this.o.alerts.raise({
            type: 'info',
            severity: 'info',
            title: 'Báo cáo ngày của vẹt',
            body: this.o.dailyReport(),
          });
        }
        const file = await this.o.timelapse.assemble();
        await this.o.alerts.raise({
          type: 'timelapse',
          severity: 'info',
          title: 'Timelapse hôm nay',
          body: 'Một ngày của vẹt trong 20 giây.',
          videoFile: file,
          channels: ['telegram'],
        });
        return;
      }
      case 'cleanup': {
        const r = await this.o.janitor.run();
        await this.o.timelapse.cleanup();
        const disk = await this.o.janitor.disk();
        await this.o.alerts.raise({
          type: 'disk',
          severity: disk.freeBytes < 1024 ** 3 ? 'warning' : 'info',
          title: 'Báo cáo dung lượng',
          body:
            `Đã xoá ${r.deleted} file (${formatBytes(r.freedBytes)}). ` +
            `BirdMonitor dùng ${formatBytes(disk.recordingsBytes)}/${formatBytes(disk.recordingsCapBytes)}, ` +
            `ổ đĩa còn trống ${formatBytes(disk.freeBytes)}/${formatBytes(disk.totalBytes)}.`,
          channels: ['telegram'],
        });
        return;
      }
    }
  }

  private reportAmbient(result: { started: boolean; reason?: string }): void {
    this.o.log.info(result, 'lịch nhạc nền');
    if (!result.started && result.reason)
      this.o.events.info('schedule', `Không bật nhạc nền: ${result.reason}`);
  }

  private async timelapseFrame(): Promise<void> {
    if (!isWithinWindow(new Date(), this.o.timezone, TIMELAPSE_WINDOW.start, TIMELAPSE_WINDOW.end))
      return;
    await this.o.timelapse.captureFrame();
  }

  private warn(err: unknown): void {
    this.o.log.warn({ err: errorMessage(err) }, 'bước lịch không thành công');
  }
}
