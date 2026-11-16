import type { ChargerStatus, StatusResponse } from '@birdmonitor/shared';
import type { DeviceMonitor } from '../device/device-monitor.js';
import type { Banners } from '../device/banners.js';
import type { LightService } from '../plug/light-service.js';
import { GUARDRAILS } from '../schedule/guardrails.js';
import type { StorageJanitor } from '../storage/janitor.js';
import type { StateStore } from '../storage/stores.js';
import type { AudioHub } from '../stream/audio-hub.js';
import type { MjpegHub } from '../stream/mjpeg-hub.js';
import type { PlaybackQueue } from '../talkback/playback-queue.js';
import type { TalkbackService } from '../talkback/talkback-service.js';

const DISK_CACHE_MS = 60_000;

/** Aggregated health for GET /api/status, WebSocket pushes, Telegram /trangthai. */
export class StatusService {
  private disk: { value: StatusResponse['disk']; at: number } | undefined;
  private readonly startedAt = Date.now();

  constructor(
    private readonly deps: {
      monitor: DeviceMonitor;
      banners: Banners;
      light: LightService;
      janitor: StorageJanitor;
      state: StateStore;
      mjpeg: MjpegHub;
      audio: AudioHub;
      queue: PlaybackQueue;
      talkback: TalkbackService;
      training: { running: unknown };
      speakerHub: { connected: boolean; caps: string[] };
      calls: { status(): NonNullable<StatusResponse['call']> };
      power: { latest?: { level: number; charging: boolean; at: number } };
      charger?: { status(): ChargerStatus };
      sink: { name: string; route?: () => 'speaker' | 'adb' | undefined };
    },
  ) {}

  async get(): Promise<StatusResponse> {
    const d = this.deps;
    if (!this.disk || Date.now() - this.disk.at > DISK_CACHE_MS) {
      this.disk = { value: await d.janitor.disk(), at: Date.now() };
    }
    const device = d.monitor.status();
    const budget = d.talkback.mediaBudget.snapshot();
    // ADB matters only as a route for sound: with the speaker page open there is
    // nothing to fix, and without either the owner needs a plain instruction.
    const banners = d.banners.list().flatMap((b) =>
      b.id !== 'adb'
        ? [b]
        : d.speakerHub.connected
          ? []
          : [
              {
                ...b,
                message:
                  'Chưa phát được tiếng tới vẹt: app BirdMonitor trên điện thoại cạnh lồng chưa kết nối',
              },
            ],
    );
    const diskLow = this.disk.value.freeBytes < 512 * 1024 ** 2;
    if (diskLow) {
      banners.push({
        id: 'disk',
        severity: 'warning',
        message: 'Ổ đĩa server sắp đầy',
        since: new Date().toISOString(),
      });
    }
    return {
      ok:
        (device.adb.connected || device.phone?.connected === true) &&
        device.camera.alive &&
        !banners.some((b) => b.severity === 'critical'),
      serverTime: new Date().toISOString(),
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
      device,
      disk: this.disk.value,
      light: d.light.status(),
      charger: d.charger?.status(),
      playback: d.queue.state(),
      mediaBudget: {
        usedTodaySec: Math.round(budget.usedSec),
        dailyLimitSec: GUARDRAILS.DAILY_AUTOMATED_MEDIA_SEC,
        continuousSec: Math.round(budget.runSec),
        continuousLimitSec: GUARDRAILS.MAX_CONTINUOUS_AUTOMATED_SEC,
      },
      ambient: d.talkback.ambientStatus(),
      trainingRunning: d.training.running !== undefined,
      speaker: {
        connected: d.speakerHub.connected,
        battery: d.power.latest && {
          level: d.power.latest.level,
          charging: d.power.latest.charging,
          at: new Date(d.power.latest.at).toISOString(),
        },
        caps: d.speakerHub.caps,
      },
      call: d.calls.status(),
      screen: d.talkback.screenStatus(),
      talkRoute: d.sink.route
        ? (d.sink.route() ?? 'none')
        : d.sink.name === 'audioin'
          ? 'audioin'
          : 'adb',
      lastTriggers: d.state.get().lastTriggers,
      streams: {
        videoClients: d.mjpeg.subscriberCount,
        audioClients: Math.max(0, d.audio.subscriberCount - 1), // minus the always-on detector
        videoUpstream: d.mjpeg.upstreamOpen,
      },
      banners,
    };
  }
}
