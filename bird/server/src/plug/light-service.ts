import type { RequestSource } from '@birdmonitor/shared';
import type { EventBus } from '../events/bus.js';
import type { Logger } from '../logger.js';
import type { EventLog } from '../storage/event-log.js';
import { Errors, errorMessage } from '../util/errors.js';
import type { TapoPlug } from './tapo.js';

/** Night light behind a smart plug. All operations are no-ops (or 503) without a plug. */
export class LightService {
  private autoOffTimer: NodeJS.Timeout | undefined;
  private autoOffAt: Date | undefined;

  constructor(
    private readonly plug: TapoPlug | undefined,
    private readonly bus: EventBus,
    private readonly events: EventLog,
    private readonly log: Logger,
  ) {}

  get available(): boolean {
    return this.plug !== undefined;
  }

  status(): { available: boolean; on?: boolean; autoOffAt?: string } {
    return {
      available: this.available,
      on: this.plug?.state,
      autoOffAt: this.autoOffAt?.toISOString(),
    };
  }

  async refresh(): Promise<void> {
    if (!this.plug) return;
    await this.plug
      .isOn()
      .catch((err: unknown) =>
        this.log.debug({ err: errorMessage(err) }, 'không đọc được trạng thái đèn'),
      );
  }

  /**
   * Switch the light. `autoOffMin` schedules an automatic switch-off (night fright);
   * a manual command always cancels a pending auto-off.
   */
  async set(on: boolean, source: RequestSource, autoOffMin?: number): Promise<void> {
    if (!this.plug)
      throw Errors.unavailable('NO_PLUG', 'Chưa cấu hình smart plug Tapo (TAPO_LIGHT_IP)');
    this.clearAutoOff();
    await this.plug.setOn(on);
    this.events.info('light', `${on ? 'Bật' : 'Tắt'} đèn ngủ (${source})`);
    if (on && autoOffMin) {
      this.autoOffAt = new Date(Date.now() + autoOffMin * 60_000);
      this.autoOffTimer = setTimeout(() => {
        this.autoOffAt = undefined;
        void this.plug!.setOn(false)
          .then(() => {
            this.events.info('light', 'Tự tắt đèn ngủ sau khi vẹt đã yên');
            this.bus.emit('status.changed', 'light');
          })
          .catch((err: unknown) =>
            this.log.warn({ err: errorMessage(err) }, 'không tự tắt được đèn'),
          );
      }, autoOffMin * 60_000);
    }
    this.bus.emit('status.changed', 'light');
  }

  /** Extend a pending auto-off (fresh activity during a night-fright episode). */
  extendAutoOff(minutes: number): void {
    if (!this.autoOffTimer || !this.plug) return;
    void this.set(true, 'system', minutes).catch(() => undefined);
  }

  get hasPendingAutoOff(): boolean {
    return this.autoOffTimer !== undefined && this.autoOffAt !== undefined;
  }

  private clearAutoOff(): void {
    clearTimeout(this.autoOffTimer);
    this.autoOffTimer = undefined;
    this.autoOffAt = undefined;
  }

  shutdown(): void {
    this.clearAutoOff();
  }
}
