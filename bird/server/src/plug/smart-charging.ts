import type { ChargerStatus } from '@birdmonitor/shared';
import type { PowerReading } from '../device/power-watch.js';
import type { Logger } from '../logger.js';
import type { AlertSink } from '../notify/types.js';
import type { EventLog } from '../storage/event-log.js';
import { AppError, errorMessage } from '../util/errors.js';
import type { FoundPlug } from './tapo-finder.js';
import type { TapoPlug } from './tapo.js';

/** Battery readings older than this are not trusted to cut the charger. */
export const STALE_BATTERY_MS = 10 * 60_000;
/** How often to scan the home LAN again while the plug is missing. */
export const RESCAN_MS = 10 * 60_000;
/** Warn once the plug has been unreachable this long. */
export const UNREACHABLE_ALERT_MS = 30 * 60_000;

/** Charger plug action for the current battery level (hysteresis between min and max). */
export function chargingDecision(
  levelPercent: number,
  min: number,
  max: number,
): 'on' | 'off' | 'keep' {
  if (levelPercent <= min) return 'on';
  if (levelPercent >= max) return 'off';
  return 'keep';
}

/** The battery source and the "charger cut on purpose" flag (PowerWatch). */
export interface PowerSource {
  readonly latest: PowerReading | undefined;
  setChargerCut(cut: boolean): void;
}

export interface SmartChargingOptions {
  plug: TapoPlug;
  power: PowerSource;
  min: number;
  max: number;
  events: EventLog;
  alerts: AlertSink;
  log: Logger;
  /** Finds the plug on the home LAN when its IP is unknown or has changed. */
  find?: () => Promise<FoundPlug | undefined>;
  /** Runtime switch (settings.charging.auto); false = manual only. Default true. */
  isAuto?: () => boolean;
  /** Called when the plug state, reachability or hold changes (status push). */
  onChange?: () => void;
  intervalMs?: number;
  now?: () => number;
}

/**
 * Optional intermittent charging: keeps the always-on phone between MIN and MAX %
 * to slow battery swelling. The battery comes over the network (speaker page, or
 * ADB when it is up), so no ADB is needed, and the plug is found on the home LAN
 * by itself. Fails safe — on any error or without a fresh reading the charger is
 * switched ON, because a dead phone is worse than a slightly stressed battery.
 */
export class SmartCharging {
  private timer: NodeJS.Timeout | undefined;
  private lastScanAt: number | undefined;
  private reachable = false;
  private unreachableSince: number | undefined;
  private unreachableAlerted = false;
  private announcedIp: string | undefined;
  private nickname: string | undefined;
  /** A manual switch is kept until then (epoch ms). */
  private holdUntil: number | undefined;
  private readonly now: () => number;

  constructor(private readonly o: SmartChargingOptions) {
    this.now = o.now ?? (() => Date.now());
  }

  start(): void {
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.o.intervalMs ?? 5 * 60_000);
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    // Never leave the phone unpowered when the service stops.
    this.o.power.setChargerCut(false);
    await this.o.plug.setOn(true).catch(() => undefined);
  }

  status(): ChargerStatus {
    const { plug } = this.o;
    return {
      found: Boolean(plug.ip),
      reachable: this.reachable,
      on: plug.state,
      auto: this.auto,
      holdUntil: this.held ? new Date(this.holdUntil!).toISOString() : undefined,
      min: this.o.min,
      max: this.o.max,
      nickname: this.nickname,
      ip: plug.ip,
    };
  }

  /**
   * Switch the charger by hand. With auto on, the choice is kept for holdMinutes
   * before the battery level takes over again (0 = only until the next decision).
   */
  async manual(on: boolean, holdMinutes: number, source: string): Promise<ChargerStatus> {
    const { plug, power } = this.o;
    if (!plug.ip) await this.locate(true);
    if (!plug.ip) {
      throw new AppError('PLUG_UNREACHABLE', 'Chưa tìm thấy ổ sạc Tapo trong mạng nhà', 409);
    }
    try {
      await plug.setOn(on);
    } catch (err) {
      this.markUnreachable();
      throw err;
    }
    this.markReachable();
    power.setChargerCut(!on);
    this.holdUntil = holdMinutes > 0 ? this.now() + holdMinutes * 60_000 : undefined;
    const hold = this.auto && holdMinutes > 0 ? `, giữ ${holdMinutes} phút` : '';
    this.o.events.info('charging', `${on ? 'Bật' : 'Ngắt'} sạc bằng tay (${source})${hold}`);
    this.announce(on, `Bằng tay (${source})${hold}.`);
    this.o.onChange?.();
    return this.status();
  }

  private get auto(): boolean {
    return this.o.isAuto?.() ?? true;
  }

  private get held(): boolean {
    return this.holdUntil !== undefined && this.now() < this.holdUntil;
  }

  /** A new way into the home LAN (the phone app connected): scan again now. */
  rescan(): Promise<void> {
    this.lastScanAt = undefined;
    return this.tick();
  }

  async tick(): Promise<void> {
    const before = JSON.stringify(this.status());
    await this.step();
    if (JSON.stringify(this.status()) !== before) this.o.onChange?.();
  }

  private async step(): Promise<void> {
    await this.locate();
    const { plug, power } = this.o;
    if (!plug.ip) return;
    if (!this.auto) {
      await this.refresh();
      return;
    }
    const battery = power.latest;
    if (!battery || this.now() - battery.at > STALE_BATTERY_MS) {
      await this.switchOn('không có số liệu pin mới');
      return;
    }
    try {
      // Read the plug itself: the Tapo app's safety schedule may have turned it on.
      const isOn = await plug.isOn();
      this.markReachable();
      const decision = chargingDecision(battery.level, this.o.min, this.o.max);
      let on = decision === 'keep' ? isOn : decision === 'on';
      if (this.held) {
        // A manual choice stands, except a manual OFF when the battery hits the minimum.
        if (!isOn && decision === 'on') this.holdUntil = undefined;
        else on = isOn;
      } else {
        this.holdUntil = undefined;
      }
      power.setChargerCut(!on);
      if (on === isOn) return;
      await plug.setOn(on);
      this.o.events.info('charging', `${on ? 'Bật' : 'Ngắt'} sạc (pin ${battery.level}%)`);
      this.announce(
        on,
        on
          ? `Pin ${battery.level}% (≤ ${this.o.min}%). Sẽ ngắt khi đủ ${this.o.max}%.`
          : `Pin ${battery.level}% (≥ ${this.o.max}%). Sẽ bật lại khi còn ${this.o.min}%.`,
      );
    } catch (err) {
      this.o.log.warn({ err: errorMessage(err) }, 'smart charging lỗi, bật sạc để an toàn');
      this.markUnreachable();
      await this.switchOn(errorMessage(err));
    }
  }

  /** Manual mode: only keep the plug state fresh for the status. */
  private async refresh(): Promise<void> {
    try {
      const isOn = await this.o.plug.isOn();
      this.markReachable();
      this.o.power.setChargerCut(!isOn);
    } catch {
      this.markUnreachable();
    }
  }

  /** Scan for the plug while it is unknown or unreachable (at most every RESCAN_MS). */
  private async locate(force = false): Promise<void> {
    const { find, plug, log } = this.o;
    if (!find || (plug.ip && this.reachable)) return;
    if (!force && this.lastScanAt !== undefined && this.now() - this.lastScanAt < RESCAN_MS) {
      return;
    }
    this.lastScanAt = this.now();
    try {
      const found = await find();
      if (!found) {
        log.info('chưa tìm thấy ổ sạc Tapo trong mạng nhà');
        return;
      }
      // Reachability is only proven by the next command, not by the scan.
      plug.setIp(found.ip);
      this.nickname = found.nickname;
      if (found.ip !== this.announcedIp) {
        this.announcedIp = found.ip;
        this.o.events.info('charging', `Tìm thấy ổ sạc Tapo "${found.nickname}" ở ${found.ip}`);
        void this.o.alerts.raise({
          type: 'info',
          severity: 'info',
          title: 'Đã kết nối ổ sạc Tapo',
          body: `"${found.nickname}" (${found.model}, ${found.ip}). Sạc tự động: bật khi pin ≤ ${this.o.min}%, ngắt khi ≥ ${this.o.max}%.`,
        });
      }
    } catch (err) {
      log.warn({ err: errorMessage(err) }, 'dò ổ sạc Tapo lỗi');
    }
  }

  private markReachable(): void {
    this.reachable = true;
    this.unreachableSince = undefined;
    if (this.unreachableAlerted) {
      this.unreachableAlerted = false;
      void this.o.alerts.raise({
        type: 'info',
        severity: 'info',
        title: 'Ổ sạc Tapo đã kết nối lại',
        body: 'Sạc tự động chạy lại bình thường.',
      });
    }
  }

  private markUnreachable(): void {
    this.reachable = false;
    // Unknown plug state: let PowerWatch warn if the phone stops charging.
    this.o.power.setChargerCut(false);
    this.unreachableSince ??= this.now();
    if (!this.unreachableAlerted && this.now() - this.unreachableSince >= UNREACHABLE_ALERT_MS) {
      this.unreachableAlerted = true;
      void this.o.alerts.raise({
        type: 'info',
        severity: 'warning',
        title: 'Mất kết nối ổ sạc Tapo',
        body: 'Server không điều khiển được ổ sạc hơn 30 phút. Nếu ổ đang ngắt, điện thoại sẽ chỉ chạy bằng pin; lịch tự bật trong app Tapo sẽ cấp điện lại.',
        important: true,
      });
    }
  }

  /** Every switch of the plug goes to Telegram/iOS, so the owner sees the charging cycle. */
  private announce(on: boolean, body: string): void {
    void this.o.alerts.raise({
      type: 'info',
      severity: 'info',
      title: on ? '🔌 Đã bật sạc điện thoại' : '🔋 Đã ngắt sạc điện thoại',
      body,
    });
  }

  private async switchOn(reason: string): Promise<void> {
    this.o.power.setChargerCut(false);
    if (this.o.plug.state === true) return;
    try {
      await this.o.plug.setOn(true);
      this.markReachable();
      this.o.events.info('charging', `Bật sạc để an toàn (${reason})`);
      this.announce(true, `Bật để an toàn: ${reason}.`);
    } catch (err) {
      this.markUnreachable();
      this.o.log.warn({ err: errorMessage(err) }, 'không bật được ổ sạc');
    }
  }
}
