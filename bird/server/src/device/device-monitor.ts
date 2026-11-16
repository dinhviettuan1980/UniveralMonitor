import type { BatteryInfo, DeviceStatus, ThermalState } from '@birdmonitor/shared';
import type { EventBus } from '../events/bus.js';
import type { Logger } from '../logger.js';
import type { AlertSink } from '../notify/types.js';
import type { EventLog } from '../storage/event-log.js';
import { errorMessage } from '../util/errors.js';
import type { AndroidDevice } from './android-device.js';
import type { Banners } from './banners.js';
import type { CameraRouter } from './camera-router.js';

export interface DeviceMonitorOptions {
  device: AndroidDevice;
  camera: CameraRouter;
  /** ADB is configured (ANDROID_HOST set); without it only the phone app is used. */
  adbEnabled: boolean;
  bus: EventBus;
  banners: Banners;
  alerts: AlertSink;
  events: EventLog;
  log: Logger;
  watchdogIntervalSec: number;
  failsBeforeRestart: number;
  thermalPollSec: number;
  thermalWarnC: number;
  thermalCriticalC: number;
  thermalPauseMin: number;
  /** Gets every battery reading (charger-unplugged / low-battery alerts). */
  power?: { feed(r: { level: number; charging: boolean; at: number }): void };
  resolution: string;
  degradedResolution: string;
  /** Desired camera; read on every (re)start so the app's choice survives restarts. */
  cameraFacing: () => 'front' | 'back';
  /** Desired zoom (100 = 1x), re-applied when IP Webcam restarts. */
  cameraZoom?: () => number;
}

/** Hysteresis so the resolution does not flap around the threshold. */
const THERMAL_RECOVERY_MARGIN_C = 2;

/**
 * Watchdog + thermal guard for the phone.
 *  - Every WATCHDOG_INTERVAL_SEC: probe /status.json; after N consecutive failures
 *    restart IP Webcam via ADB; if it still fails, alert (Telegram + APNs + banner).
 *  - Every THERMAL_POLL_SEC: read battery temperature; above WARN degrade resolution,
 *    above CRITICAL stop IP Webcam entirely for THERMAL_PAUSE_MIN minutes.
 */
export class DeviceMonitor {
  private watchdogTimer: NodeJS.Timeout | undefined;
  private thermalTimer: NodeJS.Timeout | undefined;
  private resumeTimer: NodeJS.Timeout | undefined;
  private consecutiveFailures = 0;
  private restartAttempted = false;
  /** Why the automatic restart failed (e.g. IP Webcam refuses ADB starts). */
  private restartError: string | undefined;
  private cameraDownAlerted = false;
  private cameraAlive = false;
  private lastOkAt: string | undefined;
  private restarting = false;
  private thermalState: ThermalState = 'normal';
  private degraded = false;
  private streamPausedUntil: Date | undefined;
  private screenOn: boolean | undefined;
  private adbAlerted = false;
  private stopped = false;

  constructor(private readonly o: DeviceMonitorOptions) {}

  get isStreamPaused(): boolean {
    return this.streamPausedUntil !== undefined && this.streamPausedUntil > new Date();
  }

  get isCameraAlive(): boolean {
    return this.cameraAlive;
  }

  /** The phone app reports battery itself; ADB only when the app is not there. */
  private get phoneBattery(): BatteryInfo | undefined {
    const s = this.o.camera.phone.status;
    if (!s || s.level === undefined || Date.now() - s.at > 5 * 60_000) return undefined;
    return {
      level: s.level,
      temperatureC: s.tempC ?? 0,
      charging: s.charging ?? false,
      plugged: s.charging ? 'ac' : 'none',
      health: 'unknown',
      updatedAt: new Date(s.at).toISOString(),
    };
  }

  /** ADB is worth checking: configured, and the phone app is not doing its job. */
  private get adbNeeded(): boolean {
    return this.o.adbEnabled && !this.o.camera.phone.connected;
  }

  status(): DeviceStatus {
    const phone = this.o.camera.phone;
    const info = phone.info;
    return {
      adb: {
        connected: this.o.adbEnabled && this.o.device.adb.connected,
        target: this.o.adbEnabled ? this.o.device.adb.target : '',
        lastError: this.o.adbEnabled ? this.o.device.adb.lastError : undefined,
      },
      phone: {
        connected: phone.connected,
        model: info?.model,
        android: info?.android,
        app: info?.ver,
        appName: info?.app,
        versionCode: info?.versionCode,
        rooted: info?.rooted,
        since: info?.connectedAt,
        cameraError: phone.lastCameraError,
      },
      source: this.o.camera.viaPhone ? 'app' : 'ipwebcam',
      camera: {
        alive: this.cameraAlive,
        consecutiveFailures: this.consecutiveFailures,
        lastOkAt: this.lastOkAt,
        restarting: this.restarting,
        facing: this.o.cameraFacing(),
        zoom: this.o.cameraZoom?.() ?? 100,
      },
      battery: this.phoneBattery ?? this.o.device.lastBattery,
      thermal: {
        state: this.thermalState,
        streamPausedUntil: this.isStreamPaused ? this.streamPausedUntil?.toISOString() : undefined,
        degradedResolution: this.degraded,
      },
      screenOn: phone.connected ? phone.status?.screenOn : this.screenOn,
    };
  }

  async start(): Promise<void> {
    // First pass synchronously so /api/status is meaningful right after boot.
    // Probe the camera first: it does not depend on ADB, and a slow/absent ADB
    // must not delay the first health check.
    await this.watchdogTick();
    await this.applyCameraDefaults();
    await this.thermalTick();
    this.watchdogTimer = setInterval(
      () => void this.watchdogTick(),
      this.o.watchdogIntervalSec * 1000,
    );
    this.thermalTimer = setInterval(() => void this.thermalTick(), this.o.thermalPollSec * 1000);
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.watchdogTimer);
    clearInterval(this.thermalTimer);
    clearTimeout(this.resumeTimer);
  }

  /** Probe camera, ADB and battery now and wait for the result ("Kiểm tra lại ngay"). */
  async checkNow(): Promise<void> {
    await this.watchdogTick();
    await this.thermalTick();
  }

  /** Ask for an immediate probe (e.g. after a stream error). */
  poke(): void {
    void this.watchdogTick();
  }

  private async applyCameraDefaults(): Promise<void> {
    try {
      const caps = await this.o.camera.capabilities();
      const facing = this.o.cameraFacing();
      if (!caps) {
        // Phone app: settings are messages it applies on its next frame.
        await this.o.camera.switchCamera(facing);
        await this.o.camera.setZoom(this.o.cameraZoom?.() ?? 100);
        await this.o.camera.setResolution(
          this.degraded ? this.o.degradedResolution : this.o.resolution,
        );
        return;
      }
      if (caps.hasFrontCamera && caps.frontCameraActive !== (facing === 'front')) {
        await this.o.camera.switchCamera(facing);
      }
      const zoom = this.o.cameraZoom?.() ?? 100;
      if (zoom !== 100) await this.o.camera.setZoom(zoom);
      if (caps.currentResolution && caps.currentResolution !== this.o.resolution) {
        if (caps.resolutions.length === 0 || caps.resolutions.includes(this.o.resolution)) {
          await this.o.camera.setResolution(this.o.resolution);
        }
      }
    } catch (err) {
      this.o.log.debug({ err: errorMessage(err) }, 'không áp được cấu hình camera mặc định');
    }
  }

  private async watchdogTick(): Promise<void> {
    if (this.stopped || this.isStreamPaused) return;
    if (this.adbNeeded) await this.checkAdb();
    else this.clearAdbProblem();
    try {
      await this.o.camera.probe(5000);
      this.onCameraOk();
    } catch (err) {
      await this.onCameraFail(errorMessage(err));
    }
  }

  private clearAdbProblem(): void {
    if (!this.adbAlerted) return;
    this.adbAlerted = false;
    this.o.banners.clear('adb');
    this.o.bus.emit('status.changed', 'adb');
  }

  private async checkAdb(): Promise<void> {
    try {
      await this.o.device.adb.ensureConnected(1);
      if (this.adbAlerted) {
        this.adbAlerted = false;
        this.o.banners.clear('adb');
        this.o.events.info('device', 'ADB đã kết nối lại');
      }
      this.screenOn = await this.o.device.isScreenOn().catch(() => undefined);
    } catch (err) {
      const msg = errorMessage(err);
      this.o.banners.set('adb', 'warning', `Mất kết nối ADB tới điện thoại: ${msg}`);
      if (!this.adbAlerted) {
        this.adbAlerted = true;
        this.o.events.warn('device', `Mất kết nối ADB: ${msg}`);
      }
      this.o.bus.emit('status.changed', 'adb');
    }
  }

  private onCameraOk(): void {
    const wasDown = !this.cameraAlive;
    this.cameraAlive = true;
    this.consecutiveFailures = 0;
    this.restartAttempted = false;
    this.restartError = undefined;
    this.lastOkAt = new Date().toISOString();
    this.o.banners.clear('camera');
    if (wasDown) {
      // IP Webcam forgets its settings when it restarts (phone reboot, app
      // reopened): put back the chosen camera and resolution.
      if (this.thermalState === 'normal') void this.applyCameraDefaults();
      this.o.bus.emit('camera.health', { alive: true, consecutiveFailures: 0 });
      this.o.bus.emit('status.changed', 'camera');
      if (this.cameraDownAlerted) {
        this.cameraDownAlerted = false;
        this.o.events.info('camera', 'Camera đã hoạt động trở lại');
        void this.o.alerts.raise({
          type: 'camera_down',
          severity: 'info',
          title: 'Camera đã hoạt động lại',
          body: this.o.camera.viaPhone
            ? 'App trên điện thoại đã gửi hình và tiếng bình thường.'
            : 'IP Webcam phản hồi bình thường.',
        });
      }
    }
  }

  private async onCameraFail(reason: string): Promise<void> {
    this.consecutiveFailures++;
    const wasAlive = this.cameraAlive;
    this.cameraAlive = false;
    const viaPhone = this.o.camera.viaPhone;
    this.o.log.warn({ failures: this.consecutiveFailures, reason }, 'camera không phản hồi');
    if (wasAlive) {
      this.o.bus.emit('camera.health', {
        alive: false,
        consecutiveFailures: this.consecutiveFailures,
      });
    }
    this.o.bus.emit('status.changed', 'camera');

    if (this.consecutiveFailures >= this.o.failsBeforeRestart && !this.restartAttempted) {
      this.restartAttempted = true;
      this.restarting = true;
      const phone = this.o.camera.phone;
      this.o.events.warn(
        'camera',
        viaPhone
          ? `Camera trên điện thoại lỗi ${this.consecutiveFailures} lần${phone.connected ? ', đang mở lại' : ''}`
          : `IP Webcam không phản hồi ${this.consecutiveFailures} lần, đang khởi động lại`,
      );
      try {
        if (viaPhone) {
          // Offline app: nothing to restart from here; it reconnects by itself.
          if (phone.connected) phone.restart();
          else
            this.restartError =
              'App BirdMonitor trên điện thoại mất kết nối Internet (hoặc điện thoại tắt)';
        } else await this.o.device.restartIpWebcam();
      } catch (err) {
        this.restartError = errorMessage(err);
        this.o.log.error({ err: this.restartError }, 'restart IP Webcam thất bại');
      } finally {
        this.restarting = false;
      }
      return;
    }

    if (this.restartAttempted && !this.cameraDownAlerted) {
      this.cameraDownAlerted = true;
      const message = this.restartError
        ? `Camera không hoạt động: ${this.restartError}`
        : viaPhone
          ? `Camera không hoạt động sau khi mở lại trên điện thoại (${reason})`
          : `Camera không hoạt động sau khi khởi động lại IP Webcam (${reason})`;
      this.o.banners.set('camera', 'critical', message);
      this.o.events.error('camera', message);
      await this.o.alerts.raise({
        type: 'camera_down',
        severity: 'critical',
        title: 'Camera vẹt đã ngừng hoạt động',
        body: message,
        important: true,
      });
    }
  }

  private async thermalTick(): Promise<void> {
    if (this.stopped) return;
    let temp: number;
    const fromPhone = this.phoneBattery;
    if (fromPhone) {
      // Already fed to PowerWatch by the phone link.
      if (!fromPhone.temperatureC) return;
      temp = fromPhone.temperatureC;
    } else if (!this.adbNeeded) {
      return;
    } else
      try {
        const battery = await this.o.device.getBatteryInfo();
        temp = battery.temperatureC;
        this.o.power?.feed({ level: battery.level, charging: battery.charging, at: Date.now() });
        this.o.bus.emit('status.changed', 'battery');
      } catch (err) {
        this.o.log.debug({ err: errorMessage(err) }, 'không đọc được pin');
        return;
      }

    if (temp >= this.o.thermalCriticalC) {
      await this.enterCritical(temp);
    } else if (temp >= this.o.thermalWarnC) {
      await this.enterWarm(temp);
    } else if (
      temp < this.o.thermalWarnC - THERMAL_RECOVERY_MARGIN_C &&
      this.thermalState !== 'normal'
    ) {
      await this.recover(temp);
    }
  }

  private async enterWarm(temp: number): Promise<void> {
    if (this.thermalState === 'normal') {
      this.thermalState = 'warm';
      const msg = `Điện thoại nóng ${temp.toFixed(1)}°C — đã hạ độ phân giải xuống ${this.o.degradedResolution}`;
      this.o.banners.set('thermal', 'warning', msg);
      this.o.events.warn('thermal', msg);
      void this.o.alerts.raise({
        type: 'thermal',
        severity: 'warning',
        title: 'Điện thoại đang nóng',
        body: msg,
      });
    }
    if (!this.degraded) {
      try {
        await this.o.camera.setResolution(this.o.degradedResolution);
        this.degraded = true;
      } catch (err) {
        this.o.log.warn({ err: errorMessage(err) }, 'không hạ được độ phân giải');
      }
    }
    this.o.bus.emit('status.changed', 'thermal');
  }

  private async enterCritical(temp: number): Promise<void> {
    if (this.isStreamPaused) return;
    this.thermalState = 'hot';
    this.streamPausedUntil = new Date(Date.now() + this.o.thermalPauseMin * 60_000);
    const msg = `Điện thoại quá nóng ${temp.toFixed(1)}°C — tạm dừng camera ${this.o.thermalPauseMin} phút để hạ nhiệt`;
    this.o.banners.set('thermal', 'critical', msg);
    this.o.events.error('thermal', msg);
    await this.o.alerts.raise({
      type: 'thermal',
      severity: 'critical',
      title: 'Điện thoại quá nóng',
      body: msg,
      important: true,
    });
    // Phone app: the paused hubs drop their subscribers, which turns its camera off.
    if (!this.o.camera.viaPhone) {
      try {
        await this.o.device.adb.shell('am force-stop com.pas.webcam');
      } catch (err) {
        this.o.log.error({ err: errorMessage(err) }, 'không dừng được IP Webcam khi quá nhiệt');
      }
    }
    this.cameraAlive = false;
    this.o.bus.emit('camera.health', { alive: false, consecutiveFailures: 0 });
    this.o.bus.emit('status.changed', 'thermal');
    clearTimeout(this.resumeTimer);
    this.resumeTimer = setTimeout(
      () => void this.resumeAfterPause(),
      this.o.thermalPauseMin * 60_000,
    );
  }

  private async resumeAfterPause(): Promise<void> {
    this.streamPausedUntil = undefined;
    this.thermalState = 'warm';
    this.degraded = false;
    this.o.events.info('thermal', 'Hết thời gian tạm dừng, bật lại camera ở độ phân giải thấp');
    if (!this.o.camera.viaPhone) {
      try {
        await this.o.device.startIpWebcam();
      } catch (err) {
        this.o.log.error({ err: errorMessage(err) }, 'không bật lại được IP Webcam');
      }
    }
    // Give the app time to bind its port before re-probing.
    setTimeout(() => {
      void this.thermalTick();
      void this.watchdogTick();
    }, 8000);
  }

  private async recover(temp: number): Promise<void> {
    this.thermalState = 'normal';
    this.o.banners.clear('thermal');
    this.o.events.info('thermal', `Nhiệt độ điện thoại đã ổn định (${temp.toFixed(1)}°C)`);
    if (this.degraded) {
      try {
        await this.o.camera.setResolution(this.o.resolution);
        this.degraded = false;
      } catch (err) {
        this.o.log.warn({ err: errorMessage(err) }, 'không khôi phục được độ phân giải');
      }
    }
    this.o.bus.emit('status.changed', 'thermal');
  }
}
