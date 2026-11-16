import { z } from 'zod';
import type { PowerSample, StatusResponse } from '@birdmonitor/shared';
import { JsonStore } from './json-store.js';

export const POWER_SAMPLE_MS = 5 * 60_000;
const KEEP_MS = 7 * 24 * 60 * 60_000;
/** A battery reading older than this is not the phone's current state. */
const STALE_MS = 10 * 60_000;

const schema = z.object({ samples: z.array(z.custom<PowerSample>()) });

/** Battery, temperature and charger state every 5 minutes, for the Thiết bị page. */
export class PowerHistory {
  private readonly store: JsonStore<z.infer<typeof schema>>;

  constructor(
    file: string,
    private readonly now = () => Date.now(),
  ) {
    this.store = new JsonStore(file, schema, () => ({ samples: [] }));
  }

  load(): Promise<unknown> {
    return this.store.load();
  }

  async record(status: StatusResponse): Promise<void> {
    const sample = toSample(status, this.now());
    const cutoff = this.now() - KEEP_MS;
    await this.store.update(({ samples }) => ({
      samples: [...samples.filter((s) => Date.parse(s.at) >= cutoff), sample],
    }));
  }

  /** Samples of the last `hours` hours, oldest first. */
  since(hours: number): PowerSample[] {
    const from = this.now() - hours * 60 * 60_000;
    return this.store.get().samples.filter((s) => Date.parse(s.at) >= from);
  }
}

export function toSample(status: StatusResponse, now: number): PowerSample {
  const { phone, battery } = status.device;
  const online = phone?.connected === true;
  const b =
    online && battery && now - Date.parse(battery.updatedAt) <= STALE_MS ? battery : undefined;
  const c = status.charger;
  return {
    at: new Date(now).toISOString(),
    online,
    level: b ? Math.round(b.level) : null,
    temperatureC: b ? Math.round(b.temperatureC * 10) / 10 : null,
    charging: b ? b.charging : null,
    plugOn: c?.reachable && c.on !== undefined ? c.on : null,
  };
}
