import path from 'node:path';
import type { BatteryInfo } from '@birdmonitor/shared';
import type { Logger } from '../logger.js';
import { AppError } from '../util/errors.js';
import { sleep } from '../util/backoff.js';
import { AdbError, type Adb } from './adb.js';
import type { PhoneLink } from './phone-link.js';
import { errorMessage } from '../util/errors.js';
import {
  AudioStream,
  IP_WEBCAM_ACTIVITY,
  IP_WEBCAM_PACKAGE,
  KeyCode,
  amForceStop,
  amStartComponent,
  amStartDenied,
  dumpsysBattery,
  dumpsysPower,
  keyEvent,
  mkdirP,
  parseBattery,
  parseScreenOn,
  parseVolume,
  percentToVolumeIndex,
  shellVariantFailed,
  rmFile,
  viewIntent,
  volumeGet,
  volumeSet,
  type AudioStreamName,
} from './adb-commands.js';

export interface AndroidDeviceOptions {
  adb: Adb;
  mediaDir: string;
  playerComponent?: string;
  log: Logger;
  /** Returns a reason string when turning the screen on is currently forbidden. */
  screenOnGuard?: () => string | undefined;
  /** The phone app, preferred over ADB for the screen when connected. */
  phone?: PhoneLink;
}

/** High-level operations on the Android phone, built on top of ADB. */
export class AndroidDevice {
  private battery: BatteryInfo | undefined;
  private volumeRange = new Map<number, { min: number; max: number }>();
  /** Last index we set per stream; skips redundant adb round-trips. Reset on reconnect. */
  private lastVolume = new Map<number, number>();

  constructor(private readonly opts: AndroidDeviceOptions) {}

  get adb(): Adb {
    return this.opts.adb;
  }

  get lastBattery(): BatteryInfo | undefined {
    return this.battery;
  }

  connect(): Promise<void> {
    this.lastVolume.clear();
    return this.opts.adb.ensureConnected();
  }

  ensureConnected(): Promise<void> {
    return this.opts.adb.ensureConnected();
  }

  /**
   * Run a shell command; on an offline error, reconnect once and retry. Other
   * errors propagate unchanged.
   */
  async shell(command: string, timeoutMs?: number): Promise<string> {
    try {
      return await this.opts.adb.shell(command, { timeoutMs });
    } catch (err) {
      if (err instanceof AdbError && err.kind === 'offline') {
        // One quick reconnect; the watchdog owns long backoff loops.
        await this.opts.adb.ensureConnected(2);
        return this.opts.adb.shell(command, { timeoutMs });
      }
      throw err;
    }
  }

  private async shellFirst(variants: string[], accept?: (out: string) => boolean): Promise<string> {
    try {
      return await this.opts.adb.shellFirst(variants, accept);
    } catch (err) {
      if (err instanceof AdbError && err.kind === 'offline') {
        await this.opts.adb.ensureConnected(2);
        return this.opts.adb.shellFirst(variants, accept);
      }
      throw err;
    }
  }

  async getBatteryInfo(): Promise<BatteryInfo> {
    const parsed = parseBattery(await this.shell(dumpsysBattery()));
    this.battery = {
      level: parsed.percent,
      temperatureC: parsed.temperatureC,
      charging: parsed.status === 'charging' || parsed.status === 'full',
      plugged: parsed.plugged,
      health: parsed.health,
      updatedAt: new Date().toISOString(),
    };
    return this.battery;
  }

  async isScreenOn(): Promise<boolean> {
    return parseScreenOn(await this.shell(dumpsysPower()));
  }

  async screenOn(): Promise<void> {
    const blocked = this.opts.screenOnGuard?.();
    if (blocked) throw new AppError('SCREEN_BLOCKED', blocked, 409);
    if (this.opts.phone?.connected) return this.opts.phone.screen(true);
    await this.shell(keyEvent(KeyCode.wakeup));
  }

  async screenOff(): Promise<void> {
    if (this.opts.phone?.connected) return this.opts.phone.screen(false);
    if (await this.isScreenOn().catch(() => true)) await this.shell(keyEvent(KeyCode.sleep));
  }

  async getVolume(stream: AudioStreamName = 'music') {
    const out = await this.shellFirst(volumeGet(AudioStream[stream]), (o) => /volume is/.test(o));
    const v = parseVolume(out);
    this.volumeRange.set(AudioStream[stream], { min: v.min, max: v.max });
    return v;
  }

  /** Set a stream volume as a percentage of its range (device ranges differ: 15, 25, 30…). */
  async setVolume(stream: AudioStreamName, percent: number): Promise<number> {
    const id = AudioStream[stream];
    let range = this.volumeRange.get(id);
    if (!range) range = await this.getVolume(stream);
    const index = percentToVolumeIndex(percent, range);
    if (this.lastVolume.get(id) === index) return index;
    await this.shellFirst(volumeSet(id, index), (o) => !shellVariantFailed(o));
    this.lastVolume.set(id, index);
    return index;
  }

  async ensureMediaDir(): Promise<void> {
    await this.shell(mkdirP(this.opts.mediaDir));
  }

  remoteMediaPath(fileName: string): string {
    return path.posix.join(this.opts.mediaDir, path.basename(fileName));
  }

  /** Push a local file into ANDROID_MEDIA_DIR; returns the remote path. */
  async pushFile(local: string, remoteName = path.basename(local)): Promise<string> {
    const remote = this.remoteMediaPath(remoteName);
    await this.opts.adb.ensureConnected();
    await this.opts.adb.exec(['push', local, remote], { timeoutMs: 60_000 });
    return remote;
  }

  async removeRemoteFile(remotePath: string): Promise<void> {
    if (!remotePath.startsWith(this.opts.mediaDir + '/')) {
      throw new Error(`Refusing to delete outside media dir: ${remotePath}`);
    }
    await this.shell(rmFile(remotePath));
  }

  async playLocalFile(remotePath: string, mimeType: string): Promise<void> {
    await this.startView(`file://${remotePath}`, mimeType);
  }

  async playUrl(url: string, mimeType = 'audio/mpeg'): Promise<void> {
    await this.startView(url, mimeType);
  }

  private async startView(uri: string, mimeType: string): Promise<void> {
    const out = await this.shell(viewIntent(uri, mimeType, this.opts.playerComponent));
    if (/Error:|Exception|unable to resolve/i.test(out)) {
      throw new AppError(
        'PLAYER_UNAVAILABLE',
        `Điện thoại không mở được trình phát cho ${mimeType}: ${out.trim().slice(0, 200)}`,
        502,
      );
    }
  }

  async stopPlayback(): Promise<void> {
    await this.shell(keyEvent(KeyCode.mediaStop));
    if (this.opts.playerComponent) {
      const pkg = this.opts.playerComponent.split('/')[0]!;
      await this.shell(amForceStop(pkg)).catch(() => undefined);
    }
  }

  /**
   * Start IP Webcam's server. Newer versions (≥ 1.17) no longer export .Rolling,
   * so ADB cannot start the server any more; then the owner has to open the app
   * and tap "Start server" (we do not open it ourselves: the screen faces the cage).
   */
  async startIpWebcam(): Promise<void> {
    const out = await this.shell(amStartComponent(IP_WEBCAM_ACTIVITY)).catch((err: unknown) =>
      errorMessage(err),
    );
    if (amStartDenied(out)) {
      throw new Error(
        'IP Webcam bản này không cho ADB tự bật server. Mở app trên điện thoại và bấm "Start server"',
      );
    }
  }

  async restartIpWebcam(): Promise<void> {
    this.opts.log.warn('Khởi động lại IP Webcam');
    // Make sure we can start it again BEFORE killing it: newer IP Webcam builds
    // refuse ADB starts, and a force-stop would then leave the camera dead.
    await this.startIpWebcam();
    await this.shell(amForceStop(IP_WEBCAM_PACKAGE));
    await sleep(1500);
    await this.startIpWebcam();
  }
}
