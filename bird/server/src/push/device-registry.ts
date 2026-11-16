import { z } from 'zod';
import { JsonStore } from '../storage/json-store.js';
import type { DataPaths } from '../storage/paths.js';

const deviceSchema = z.object({
  token: z.string(),
  name: z.string().optional(),
  environment: z.enum(['sandbox', 'production']),
  registeredAt: z.string(),
  lastSeenAt: z.string(),
});
export type RegisteredDevice = z.infer<typeof deviceSchema>;

const schema = z.object({ devices: z.array(deviceSchema) });

export const registerDeviceSchema = z.object({
  token: z.string().regex(/^[0-9a-fA-F]{64,200}$/, 'APNs device token phải là chuỗi hex'),
  name: z.string().max(100).optional(),
  environment: z.enum(['sandbox', 'production']).default('production'),
});

/** APNs device tokens registered by the iOS app (data/apns-devices.json). */
export class DeviceRegistry {
  private readonly store: JsonStore<z.infer<typeof schema>>;

  constructor(paths: DataPaths) {
    this.store = new JsonStore(paths.devicesFile, schema, () => ({ devices: [] }));
  }

  async load(): Promise<void> {
    await this.store.load();
  }

  list(): RegisteredDevice[] {
    return this.store.get().devices;
  }

  async register(input: z.infer<typeof registerDeviceSchema>): Promise<RegisteredDevice> {
    const now = new Date().toISOString();
    const token = input.token.toLowerCase();
    const next = await this.store.update(({ devices }) => {
      const existing = devices.find((d) => d.token === token);
      const device: RegisteredDevice = {
        token,
        name: input.name ?? existing?.name,
        environment: input.environment,
        registeredAt: existing?.registeredAt ?? now,
        lastSeenAt: now,
      };
      // Bound the list: a single owner rarely has more than a few devices.
      return { devices: [device, ...devices.filter((d) => d.token !== token)].slice(0, 20) };
    });
    return next.devices[0]!;
  }

  async remove(token: string): Promise<void> {
    await this.store.update(({ devices }) => ({
      devices: devices.filter((d) => d.token !== token.toLowerCase()),
    }));
  }
}
