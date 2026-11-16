import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { StatusResponse } from '@birdmonitor/shared';
import { PowerHistory, toSample } from '../src/storage/power-history.js';

const T0 = Date.parse('2026-11-02T08:00:00Z');

function status(over: {
  connected?: boolean;
  batteryAt?: number;
  charger?: StatusResponse['charger'];
}): StatusResponse {
  return {
    device: {
      phone: { connected: over.connected ?? true },
      battery: {
        level: 87.4,
        temperatureC: 29.46,
        charging: false,
        plugged: 'none',
        health: 'unknown',
        updatedAt: new Date(over.batteryAt ?? T0).toISOString(),
      },
    },
    charger: over.charger,
  } as unknown as StatusResponse;
}

const charger = (on: boolean, reachable = true) =>
  ({ found: true, reachable, on, auto: true, min: 20, max: 90 }) as StatusResponse['charger'];

describe('toSample', () => {
  it('records a fresh reading and the plug state', () => {
    expect(toSample(status({ charger: charger(false) }), T0)).toEqual({
      at: '2026-11-02T08:00:00.000Z',
      online: true,
      level: 87,
      temperatureC: 29.5,
      charging: false,
      plugOn: false,
    });
  });

  it('leaves readings empty while the phone is offline or the reading is stale', () => {
    const offline = toSample(status({ connected: false }), T0);
    expect(offline).toMatchObject({ online: false, level: null, charging: null, plugOn: null });
    const stale = toSample(status({ batteryAt: T0 - 11 * 60_000 }), T0);
    expect(stale).toMatchObject({ online: true, level: null, temperatureC: null });
  });

  it('does not trust the plug state while the plug is unreachable', () => {
    expect(toSample(status({ charger: charger(true, false) }), T0).plugOn).toBeNull();
  });
});

describe('PowerHistory', () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('keeps 7 days and returns the asked window oldest first', async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'power-'));
    let now = T0;
    const history = new PowerHistory(path.join(dir, 'power.json'), () => now);
    await history.load();
    for (const hoursAgo of [200, 30, 2, 1]) {
      now = T0 - hoursAgo * 3_600_000;
      await history.record(status({ batteryAt: now }));
    }
    now = T0;
    expect(history.since(168)).toHaveLength(3); // the 200 h old sample is gone
    expect(history.since(24).map((s) => s.at)).toEqual([
      new Date(T0 - 2 * 3_600_000).toISOString(),
      new Date(T0 - 3_600_000).toISOString(),
    ]);
  });
});
