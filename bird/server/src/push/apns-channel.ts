import { readFile } from 'node:fs/promises';
import type { AppConfig } from '../config/env.js';
import type { Logger } from '../logger.js';
import type { AlertChannel, AlertDelivery } from '../notify/alert-service.js';
import { ApnsClient, buildAlertPayload } from './apns.js';
import type { DeviceRegistry } from './device-registry.js';

/**
 * Delivers alerts to every registered iPhone. Tokens from Xcode debug builds are
 * sandbox tokens, TestFlight builds use production — each device is sent to the
 * matching APNs environment.
 */
export class ApnsChannel implements AlertChannel {
  readonly name = 'apns';
  private readonly clients = new Map<'sandbox' | 'production', ApnsClient>();

  private constructor(
    private readonly keyPem: string,
    private readonly cfg: NonNullable<AppConfig['apns']>,
    private readonly registry: DeviceRegistry,
    private readonly log: Logger,
  ) {}

  static async create(
    cfg: NonNullable<AppConfig['apns']>,
    registry: DeviceRegistry,
    log: Logger,
  ): Promise<ApnsChannel> {
    const keyPem = await readFile(cfg.keyPath, 'utf8');
    const channel = new ApnsChannel(keyPem, cfg, registry, log);
    channel.client('production'); // validate the key early
    return channel;
  }

  private client(env: 'sandbox' | 'production'): ApnsClient {
    let c = this.clients.get(env);
    if (!c) {
      c = new ApnsClient({
        keyPem: this.keyPem,
        keyId: this.cfg.keyId,
        teamId: this.cfg.teamId,
        bundleId: this.cfg.bundleId,
        production: env === 'production',
        log: this.log,
      });
      this.clients.set(env, c);
    }
    return c;
  }

  async send(d: AlertDelivery): Promise<void> {
    const devices = this.registry.list();
    if (devices.length === 0) return;
    const payload = buildAlertPayload({
      title: d.alert.title,
      body: d.alert.body,
      category: d.category,
      threadId: d.alert.type,
      timeSensitive: d.timeSensitive,
      imagePath: d.alert.snapshotPath,
      data: { alertId: d.alert.id, alertType: d.alert.type },
    });
    let delivered = 0;
    let lastError: string | undefined;
    for (const device of devices) {
      try {
        const res = await this.client(device.environment).send(device.token, payload, {
          priority: 10,
          collapseId: d.alert.type === 'contact_call' ? 'contact_call' : undefined,
        });
        if (res.ok) delivered++;
        else {
          lastError = `${res.status} ${res.reason ?? ''}`;
          if (res.unregister) {
            this.log.info(
              { token: device.token.slice(0, 8), reason: res.reason },
              'gỡ APNs token không hợp lệ',
            );
            await this.registry.remove(device.token);
          }
        }
      } catch (err) {
        lastError = (err as Error).message;
      }
    }
    if (delivered === 0 && lastError) throw new Error(`APNs: ${lastError}`);
  }

  async sendTest(): Promise<number> {
    let count = 0;
    for (const device of this.registry.list()) {
      const res = await this.client(device.environment).send(
        device.token,
        buildAlertPayload({
          title: 'BirdMonitor',
          body: 'Thông báo thử nghiệm ✓',
          category: 'GENERIC',
        }),
      );
      if (res.ok) count++;
      else if (res.unregister) await this.registry.remove(device.token);
    }
    return count;
  }

  close(): void {
    for (const c of this.clients.values()) c.close();
  }
}
