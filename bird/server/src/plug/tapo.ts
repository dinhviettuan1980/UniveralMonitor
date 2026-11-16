import type { Logger } from '../logger.js';
import { AppError, errorMessage } from '../util/errors.js';

type TapoHandle = {
  turnOn: () => Promise<void>;
  turnOff: () => Promise<void>;
  getDeviceInfo: () => Promise<{ device_on?: boolean }>;
};

/**
 * One TP-Link Tapo smart plug (P100/P105/P110) on the LAN, via the KLAP-capable
 * `tp-link-tapo-connect` library. The library is imported lazily so installations
 * without a plug never load it. Sessions expire, so each command re-handshakes
 * once on failure.
 */
export class TapoPlug {
  private handle: TapoHandle | undefined;
  private lastState: boolean | undefined;

  constructor(
    private readonly email: string,
    private readonly password: string,
    private address: string | undefined,
    private readonly log: Logger,
    /** Address to dial for a LAN ip (through the phone app); undefined = dial it directly. */
    private readonly via?: (ip: string) => Promise<string | undefined>,
  ) {}

  /** LAN address; undefined until a charger plug has been discovered. */
  get ip(): string | undefined {
    return this.address;
  }

  /** Point at a (re)discovered address and drop the old session. */
  setIp(ip: string): void {
    if (ip === this.address) return;
    this.address = ip;
    this.handle = undefined;
    this.lastState = undefined;
  }

  get state(): boolean | undefined {
    return this.lastState;
  }

  async setOn(on: boolean): Promise<void> {
    await this.withSession(async (h) => {
      if (on) await h.turnOn();
      else await h.turnOff();
    });
    this.lastState = on;
  }

  async isOn(): Promise<boolean> {
    const info = await this.withSession((h) => h.getDeviceInfo());
    this.lastState = Boolean(info.device_on);
    return this.lastState;
  }

  private async withSession<T>(fn: (h: TapoHandle) => Promise<T>): Promise<T> {
    const ip = this.address;
    if (!ip) throw new AppError('PLUG_UNREACHABLE', 'Chưa tìm thấy ổ cắm Tapo trong mạng nhà', 502);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        if (!this.handle) {
          const { loginDeviceByIp } = await import('tp-link-tapo-connect');
          const dial = (await this.via?.(ip).catch(() => undefined)) ?? ip;
          this.handle = (await loginDeviceByIp(
            this.email,
            this.password,
            dial,
          )) as unknown as TapoHandle;
        }
        return await fn(this.handle);
      } catch (err) {
        this.handle = undefined;
        if (attempt === 1) {
          throw new AppError(
            'PLUG_UNREACHABLE',
            `Không điều khiển được ổ cắm Tapo ${ip}: ${errorMessage(err)}`,
            502,
            undefined,
            {
              cause: err,
            },
          );
        }
        this.log.debug({ ip, err: errorMessage(err) }, 'Tapo session lỗi, đăng nhập lại');
      }
    }
    throw new Error('unreachable');
  }
}
