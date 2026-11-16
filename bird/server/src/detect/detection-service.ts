import type { ActivityToday, CalibrationResult, RuntimeSettings } from '@birdmonitor/shared';
import type { CaptureService } from '../capture/capture-service.js';
import type { FfmpegBins } from '../capture/ffmpeg.js';
import type { CameraRouter } from '../device/camera-router.js';
import type { EventBus } from '../events/bus.js';
import type { Logger } from '../logger.js';
import type { AlertSink } from '../notify/types.js';
import type { LightService } from '../plug/light-service.js';
import type { EventLog } from '../storage/event-log.js';
import type { SettingsStore, StateStore } from '../storage/stores.js';
import type { AudioHub } from '../stream/audio-hub.js';
import { sleep } from '../util/backoff.js';
import { AppError, errorMessage } from '../util/errors.js';
import { isWithinWindow, localDate, localParts } from '../util/time.js';
import { isQuietHours } from '../schedule/guardrails.js';
import { ContactCallDetector, suggestThreshold } from './contact-call.js';
import { NightFrightDetector } from './night-fright.js';
import { LevelMeter, type LevelWindow } from './levels.js';
import { changeMask, frameDifference, jpegToGray, zoneFraction } from './motion.js';

export interface DetectionOptions {
  audioHub: AudioHub;
  camera: CameraRouter;
  capture: CaptureService;
  light: LightService;
  alerts: AlertSink;
  settings: SettingsStore;
  state: StateStore;
  bus: EventBus;
  events: EventLog;
  bins: FfmpegBins;
  log: Logger;
  timezone: string;
  /** Called after a contact-call alert (automatic reply). */
  onContactCall?: () => void;
  /** Something worth a short clip happened. */
  onHighlight?: (reason: 'call' | 'motion') => void;
  /** Activity snapshot: every few minutes (final = false) and at day end (true). */
  onActivity?: (activity: ActivityToday, final: boolean) => void;
  /** Live activity for the reaction meter: loud seconds, contact calls, seconds moving. */
  onSignal?: (kind: 'loud' | 'call' | 'moving', weight: number) => void;
  /** Our own clip is playing out loud: sound levels say nothing about the bird. */
  ownSoundPlaying?: () => boolean;
  /** Interval for daytime activity sampling (tests). */
  dayMotionIntervalMs?: number;
  /** Snapshot interval for night motion detection. */
  motionIntervalMs?: number;
}

const VU_WINDOW_MS = 200;
const DAY_MOTION_INTERVAL_MS = 15_000;
const DAY_MOTION_W = 160;
const DAY_MOTION_H = 120;
/** Share of the 160×120 frame that must change: ~20 px, a small bird moving. */
export const DAY_MOTION_THRESHOLD = 0.001;
/** Big movement (flapping, flying around): worth a highlight clip. */
export const HIGHLIGHT_MOTION_THRESHOLD = 0.02;
/** Share of a zone that must change for the bird to be "there". */
export const ZONE_ACTIVE_FRACTION = 0.05;
export const ZONE_VISIT_GAP_MS = 60_000;
const ALERT_AUDIO_SEC = 10;
export const CALIBRATION_SEC = 60;

/**
 * Audio + motion detectors.
 *  - Contact call: sustained loud calling (N loud seconds within M) → push +
 *    Telegram with snapshot and a 10 s voice clip, with a cooldown.
 *  - Night fright (22:00–05:00 by default): a sudden loud sound or strong motion →
 *    night light on immediately, then a time-sensitive alert.
 */
export class DetectionService {
  private readonly contactCall: ContactCallDetector;
  private readonly nightFright: NightFrightDetector;
  private meter: LevelMeter | undefined;
  private secondAcc: { sumPow: number; n: number; peak: number; startedAt: number } | undefined;
  private unsubscribeAudio: (() => void) | undefined;
  private motionController: AbortController | undefined;
  private nightCooldownUntil = 0;
  private calibration: number[] | undefined;
  private lastLevel: LevelWindow | undefined;
  private activity: ActivityToday | undefined;
  private readonly zoneActiveAt = new Map<string, number>();
  private activityDirty = false;
  private activityTimer: NodeJS.Timeout | undefined;

  constructor(private readonly o: DetectionOptions) {
    this.contactCall = new ContactCallDetector(o.settings.get().detection.contactCall);
    this.nightFright = new NightFrightDetector(o.settings.get().detection.nightFright);
    o.settings.onChange((s) => {
      this.contactCall.configure(s.detection.contactCall);
      this.nightFright.configure(s.detection.nightFright);
    });
  }

  get currentLevel(): LevelWindow | undefined {
    return this.lastLevel;
  }

  /** Vocal activity per hour for today. */
  activityToday(now = new Date()): ActivityToday {
    return structuredClone(this.activityFor(now));
  }

  private activityFor(now: Date): ActivityToday {
    const day = localDate(now, this.o.timezone);
    if (this.activity?.day !== day) {
      if (this.activity) this.o.onActivity?.(structuredClone(this.activity), true);
      const saved = this.o.state.get().activity;
      const zeros = () => Array<number>(24).fill(0);
      this.activity =
        saved?.day === day
          ? {
              ...structuredClone(saved),
              motionSamplesByHour: saved.motionSamplesByHour ?? zeros(),
              movingByHour: saved.movingByHour ?? zeros(),
              zoneVisits: saved.zoneVisits ?? {},
              zoneLastAt: saved.zoneLastAt ?? {},
            }
          : {
              day,
              loudSecByHour: zeros(),
              contactCallsByHour: zeros(),
              motionSamplesByHour: zeros(),
              movingByHour: zeros(),
              zoneVisits: {},
              zoneLastAt: {},
            };
    }
    return this.activity;
  }

  private bumpActivity(
    key: 'loudSecByHour' | 'contactCallsByHour' | 'motionSamplesByHour' | 'movingByHour',
    at = new Date(),
  ): void {
    const a = this.activityFor(at);
    a[key][localParts(at, this.o.timezone).hour]! += 1;
    this.activityDirty = true;
    if (key === 'loudSecByHour') this.o.onSignal?.('loud', 1);
    else if (key === 'contactCallsByHour') this.o.onSignal?.('call', 1);
    else if (key === 'movingByHour')
      this.o.onSignal?.('moving', (this.o.dayMotionIntervalMs ?? DAY_MOTION_INTERVAL_MS) / 1000);
  }

  private async persistActivity(): Promise<void> {
    if (!this.activityDirty || !this.activity) return;
    this.activityDirty = false;
    const activity = structuredClone(this.activity);
    this.o.onActivity?.(structuredClone(activity), false);
    await this.o.state.update((s) => ({ ...s, activity }));
  }

  start(): void {
    this.activityTimer = setInterval(() => void this.persistActivity(), 5 * 60_000);
    // The audio monitor is the one stream we keep open permanently.
    this.o.audioHub.setKeepAlive(true);
    this.unsubscribeAudio = this.o.audioHub.subscribe({
      deliver: (chunk) => {
        if (chunk.kind === 'header') {
          this.meter = new LevelMeter(chunk.format, VU_WINDOW_MS, (w) => this.onWindow(w));
          this.secondAcc = undefined;
        } else {
          this.meter?.push(chunk.data);
        }
      },
      close: () => {
        // Hub will reopen; the subscription stays registered.
      },
    });
    this.motionController = new AbortController();
    void this.motionLoop(this.motionController.signal);
    void this.dayMotionLoop(this.motionController.signal);
  }

  stop(): void {
    clearInterval(this.activityTimer);
    void this.persistActivity();
    this.unsubscribeAudio?.();
    this.o.audioHub.setKeepAlive(false);
    this.motionController?.abort();
  }

  /** Record CALIBRATION_SEC seconds of background noise and suggest a threshold. */
  async calibrate(apply: boolean): Promise<CalibrationResult & { applied: boolean }> {
    if (this.calibration)
      throw new AppError('CALIBRATION_RUNNING', 'Đang hiệu chỉnh, vui lòng đợi', 409);
    this.calibration = [];
    try {
      const deadline = Date.now() + CALIBRATION_SEC * 1000;
      while (Date.now() < deadline) await sleep(500);
      const levels = this.calibration;
      if (levels.length < CALIBRATION_SEC / 2) {
        throw new AppError(
          'CALIBRATION_NO_AUDIO',
          'Không nhận đủ âm thanh từ điện thoại để hiệu chỉnh',
          502,
        );
      }
      const r = suggestThreshold(levels);
      if (apply) {
        await this.o.settings.patch({
          detection: { contactCall: { thresholdDb: r.suggestedThresholdDb } },
        });
        this.o.events.info(
          'calibrate',
          `Đã hiệu chỉnh ngưỡng tiếng gọi: ${r.suggestedThresholdDb} dBFS (nền ${r.noiseFloorDb} dBFS)`,
        );
      }
      return { durationSec: CALIBRATION_SEC, ...r, applied: apply };
    } finally {
      this.calibration = undefined;
    }
  }

  private onWindow(w: LevelWindow): void {
    this.lastLevel = w;
    this.o.bus.emit('audio.level', w);
    // Aggregate 200 ms windows into 1 s RMS (power average) for the detectors.
    const pow = 10 ** (w.rmsDb / 10);
    if (!this.secondAcc)
      this.secondAcc = { sumPow: 0, n: 0, peak: -100, startedAt: w.at - VU_WINDOW_MS };
    this.secondAcc.sumPow += pow;
    this.secondAcc.n++;
    this.secondAcc.peak = Math.max(this.secondAcc.peak, w.peakDb);
    if (w.at - this.secondAcc.startedAt >= 1000) {
      const rmsDb = 10 * Math.log10(this.secondAcc.sumPow / this.secondAcc.n);
      const peakDb = this.secondAcc.peak;
      this.secondAcc = undefined;
      this.onSecond(rmsDb, peakDb, w.at);
    }
  }

  private onSecond(rmsDb: number, peakDb: number, at: number): void {
    this.calibration?.push(rmsDb);
    if (this.o.ownSoundPlaying?.()) return;
    const settings = this.o.settings.get().detection;
    if (rmsDb >= settings.contactCall.thresholdDb) this.bumpActivity('loudSecByHour', new Date(at));
    const night = this.isNight(settings);

    if (night && settings.nightFright.enabled) {
      const loud = peakDb >= settings.nightFright.audioThresholdDb;
      if (this.nightFright.pushSecond(loud, at)) {
        void this.onNightFright(
          `ồn liên tục ${settings.nightFright.minLoudSec} giây trong ${settings.nightFright.windowSec} giây, đỉnh ${peakDb.toFixed(0)} dBFS`,
        );
      }
    }
    if (settings.contactCall.enabled && !night && this.contactCall.push(rmsDb, at)) {
      void this.onContactCall();
    }
  }

  private isNight(settings: RuntimeSettings['detection']): boolean {
    return isWithinWindow(
      new Date(),
      this.o.timezone,
      settings.nightFright.start,
      settings.nightFright.end,
    );
  }

  private async onContactCall(): Promise<void> {
    this.o.log.info('phát hiện tiếng gọi bạn');
    this.o.events.warn('detect', 'Vẹt đang kêu gọi (contact call)');
    this.bumpActivity('contactCallsByHour');
    await this.o.state.update((s) => ({
      ...s,
      lastTriggers: { ...s.lastTriggers, contactCall: new Date().toISOString() },
    }));
    this.o.bus.emit('status.changed', 'trigger');
    const [snapshot, audioFile] = await Promise.all([
      this.o.capture.snapshot().catch(() => undefined),
      this.o.capture.recordAudio(ALERT_AUDIO_SEC, 'wav').catch((err: unknown) => {
        this.o.log.warn({ err: errorMessage(err) }, 'không ghi được âm thanh cảnh báo');
        return undefined;
      }),
    ]);
    await this.o.alerts.raise({
      type: 'contact_call',
      severity: 'warning',
      title: 'Vẹt đang gọi bạn 🐦',
      body: 'Nhấn "Phát tiếng huýt sáo" để trả lời ngay.',
      snapshot,
      audioFile,
      category: 'CONTACT_CALL',
    });
    this.o.onContactCall?.();
    this.o.onHighlight?.('call');
  }

  private async onNightFright(reason: string): Promise<void> {
    const now = Date.now();
    const settings = this.o.settings.get().detection.nightFright;
    if (now < this.nightCooldownUntil) {
      // Still agitated: keep the light on longer.
      if (this.o.light.available) this.o.light.extendAutoOff(settings.lightAutoOffMin);
      return;
    }
    this.nightCooldownUntil = now + settings.cooldownMin * 60_000;
    this.o.log.warn({ reason }, 'night fright');
    // Light first — every second counts when a bird is thrashing in the dark.
    let lightNote = 'Chưa có smart plug để bật đèn ngủ.';
    if (this.o.light.available) {
      try {
        await this.o.light.set(true, 'system', settings.lightAutoOffMin);
        lightNote = `Đã bật đèn ngủ, tự tắt sau ${settings.lightAutoOffMin} phút nếu yên.`;
      } catch (err) {
        lightNote = `Không bật được đèn: ${errorMessage(err)}`;
      }
    }
    this.o.events.error('detect', `Nghi vẹt hoảng ban đêm (${reason}). ${lightNote}`);
    await this.o.state.update((s) => ({
      ...s,
      lastTriggers: { ...s.lastTriggers, nightFright: new Date().toISOString() },
    }));
    this.o.bus.emit('status.changed', 'trigger');
    const snapshot = await this.o.capture.snapshot().catch(() => undefined);
    await this.o.alerts.raise({
      type: 'night_fright',
      severity: 'critical',
      title: 'Vẹt có thể đang hoảng loạn ban đêm',
      body: `Phát hiện ${reason}. ${lightNote}`,
      snapshot,
      timeSensitive: true,
      category: 'NIGHT_FRIGHT',
      important: true,
    });
  }

  /**
   * Daytime activity: one frame every 15 s (06:00–19:00), compared with the
   * previous one at 160×120 so a small bird far from the phone still counts.
   * Reuses the live frame when someone is watching (CaptureService.snapshot).
   */
  private async dayMotionLoop(signal: AbortSignal): Promise<void> {
    let previous: Buffer | undefined;
    while (!signal.aborted) {
      await sleep(this.o.dayMotionIntervalMs ?? DAY_MOTION_INTERVAL_MS, signal).catch(
        () => undefined,
      );
      if (signal.aborted) return;
      if (isQuietHours(new Date(), this.o.timezone)) {
        previous = undefined;
        continue;
      }
      try {
        const gray = await jpegToGray(
          this.o.bins,
          await this.o.capture.snapshot(),
          DAY_MOTION_W,
          DAY_MOTION_H,
        );
        if (previous) {
          const mask = changeMask(previous, gray, 20);
          const changed = mask.reduce((n, m) => n + m, 0) / mask.length;
          this.bumpActivity('motionSamplesByHour');
          if (changed >= DAY_MOTION_THRESHOLD) this.bumpActivity('movingByHour');
          if (changed >= HIGHLIGHT_MOTION_THRESHOLD) this.o.onHighlight?.('motion');
          this.countZoneVisits(mask);
        }
        previous = gray;
      } catch (err) {
        previous = undefined;
        this.o.log.debug({ err: errorMessage(err) }, 'day motion snapshot lỗi');
      }
    }
  }

  /**
   * A zone (food cup, water…) counts a visit when enough of it changes; visits
   * closer than ZONE_VISIT_GAP_MS to the previous activity there are the same
   * visit (a bird eating moves for minutes).
   */
  private countZoneVisits(mask: Uint8Array): void {
    const now = Date.now();
    for (const zone of this.o.settings.get().zones) {
      if (zoneFraction(mask, DAY_MOTION_W, DAY_MOTION_H, zone) < ZONE_ACTIVE_FRACTION) continue;
      const last = this.zoneActiveAt.get(zone.id) ?? 0;
      this.zoneActiveAt.set(zone.id, now);
      if (now - last < ZONE_VISIT_GAP_MS) continue;
      const a = this.activityFor(new Date(now));
      a.zoneVisits![zone.id] = (a.zoneVisits![zone.id] ?? 0) + 1;
      a.zoneLastAt![zone.id] = new Date(now).toISOString();
      this.activityDirty = true;
    }
  }

  private async motionLoop(signal: AbortSignal): Promise<void> {
    const interval = this.o.motionIntervalMs ?? 2000;
    let previous: Buffer | undefined;
    while (!signal.aborted) {
      await sleep(interval, signal).catch(() => undefined);
      if (signal.aborted) return;
      const settings = this.o.settings.get().detection;
      if (!settings.nightFright.enabled || !this.isNight(settings)) {
        previous = undefined;
        continue;
      }
      try {
        const gray = await jpegToGray(
          this.o.bins,
          await this.o.camera.snapshot({ timeoutMs: 5000 }),
        );
        if (previous) {
          const diff = frameDifference(previous, gray);
          if (this.nightFright.pushMotion(diff >= settings.nightFright.motionThreshold)) {
            void this.onNightFright(
              `chuyển động mạnh liên tục (${Math.round(diff * 100)}% khung hình)`,
            );
          }
        }
        previous = gray;
      } catch (err) {
        previous = undefined;
        this.o.log.debug({ err: errorMessage(err) }, 'motion snapshot lỗi');
        await sleep(10_000, signal).catch(() => undefined);
      }
    }
  }
}
