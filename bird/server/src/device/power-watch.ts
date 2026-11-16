import type { AlertSink } from '../notify/types.js';

export interface PowerReading {
  level: number;
  charging: boolean;
  at: number;
}

/** Not charging for this long = the charger is unplugged or broken. */
export const UNPLUGGED_ALERT_MS = 5 * 60_000;
export const LOW_BATTERY_PERCENT = 20;

/**
 * Warns before the phone dies: once when it stops charging for a while, once
 * when the battery gets low. Fed by ADB and by the speaker page (browser
 * Battery API), so it still works after a reboot has cut ADB.
 */
export class PowerWatch {
  private notChargingSince: number | undefined;
  private unpluggedAlerted = false;
  private lowAlerted = false;
  private last: PowerReading | undefined;
  private chargerCut = false;

  /** lowPercent: below the smart-charging minimum, so a normal cycle never alarms. */
  constructor(
    private readonly alerts: AlertSink,
    private readonly lowPercent = LOW_BATTERY_PERCENT,
  ) {}

  get latest(): PowerReading | undefined {
    return this.last;
  }

  /**
   * Smart charging switched the charger plug off on purpose: not charging is then
   * expected, so the "unplugged" warning waits until the plug is back on.
   */
  setChargerCut(cut: boolean): void {
    if (cut === this.chargerCut) return;
    this.chargerCut = cut;
    this.notChargingSince = undefined;
  }

  feed(r: PowerReading): void {
    this.last = r;
    if (r.charging) {
      this.notChargingSince = undefined;
      if (this.unpluggedAlerted || this.lowAlerted) {
        this.unpluggedAlerted = false;
        this.lowAlerted = false;
        void this.alerts.raise({
          type: 'info',
          severity: 'info',
          title: 'Điện thoại đang sạc lại',
          body: `Pin ${r.level}%.`,
        });
      }
      return;
    }
    if (!this.chargerCut) this.notChargingSince ??= r.at;
    if (
      !this.unpluggedAlerted &&
      this.notChargingSince !== undefined &&
      r.at - this.notChargingSince >= UNPLUGGED_ALERT_MS
    ) {
      this.unpluggedAlerted = true;
      void this.alerts.raise({
        type: 'info',
        severity: 'warning',
        title: 'Điện thoại cạnh lồng không sạc',
        body: `Pin ${r.level}% và không sạc từ ${Math.round((r.at - this.notChargingSince) / 60_000)} phút. Kiểm tra dây và củ sạc, nếu hết pin hệ thống sẽ dừng.`,
        important: true,
      });
    }
    if (!this.lowAlerted && r.level <= this.lowPercent) {
      this.lowAlerted = true;
      void this.alerts.raise({
        type: 'info',
        severity: 'critical',
        title: `Pin điện thoại còn ${r.level}%`,
        body: 'Kiểm tra ổ sạc và dây cắm (tab Thiết bị). Hết pin thì máy tắt, phải có người bật lại; app BirdMonitor tự chạy khi máy bật.',
        important: true,
      });
    }
  }
}
