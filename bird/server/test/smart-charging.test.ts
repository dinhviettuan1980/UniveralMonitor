import { describe, expect, it } from 'vitest';
import { PowerWatch, UNPLUGGED_ALERT_MS } from '../src/device/power-watch.js';
import {
  RESCAN_MS,
  SmartCharging,
  STALE_BATTERY_MS,
  UNREACHABLE_ALERT_MS,
} from '../src/plug/smart-charging.js';
import { hostsOf } from '../src/plug/tapo-finder.js';
import type { TapoPlug } from '../src/plug/tapo.js';

const noop = () => undefined;
const log = { info: noop, warn: noop, error: noop, debug: noop } as never;

/** In-memory plug: `reachable = false` makes every command fail. */
class FakePlug {
  ip: string | undefined;
  state: boolean | undefined;
  on = true;
  reachable = true;
  switches: boolean[] = [];
  constructor(ip?: string) {
    this.ip = ip;
  }
  setIp(ip: string) {
    this.ip = ip;
  }
  async isOn() {
    if (!this.reachable) throw new Error('unreachable');
    this.state = this.on;
    return this.on;
  }
  async setOn(on: boolean) {
    if (!this.reachable) throw new Error('unreachable');
    this.on = on;
    this.state = on;
    this.switches.push(on);
  }
}

function setup(
  o: { ip?: string; find?: () => Promise<never>; auto?: () => boolean } = { ip: '192.168.1.50' },
) {
  let now = 1_000_000;
  const raised: { title: string; severity: string; body?: string }[] = [];
  const alerts = { raise: async (a: { title: string; severity: string }) => void raised.push(a) };
  const power = new PowerWatch(alerts as never, 15);
  const plug = new FakePlug(o.ip);
  const events = { info: noop } as never;
  const charger = new SmartCharging({
    plug: plug as unknown as TapoPlug,
    power,
    min: 20,
    max: 100,
    events,
    alerts: alerts as never,
    log,
    find: o.find,
    isAuto: o.auto,
    now: () => now,
  });
  const battery = (level: number, charging: boolean) => power.feed({ level, charging, at: now });
  const advance = (ms: number) => (now += ms);
  return { charger, plug, power, raised, battery, advance };
}

describe('SmartCharging', () => {
  it('cuts the charger when full and turns it back on at the minimum', async () => {
    const { charger, plug, battery } = setup();
    battery(100, true);
    await charger.tick();
    expect(plug.on).toBe(false);
    battery(60, false);
    await charger.tick();
    expect(plug.switches).toEqual([false]); // between min and max: keep
    battery(20, false);
    await charger.tick();
    expect(plug.on).toBe(true);
  });

  it('turns the charger off again after the Tapo safety schedule switched it on', async () => {
    const { charger, plug, battery } = setup();
    battery(100, true);
    await charger.tick();
    plug.on = true; // schedule in the Tapo app
    await charger.tick();
    expect(plug.on).toBe(false);
  });

  it('switches the charger on without a fresh battery reading', async () => {
    const { charger, plug, battery, advance } = setup();
    battery(100, true);
    await charger.tick();
    expect(plug.on).toBe(false);
    advance(STALE_BATTERY_MS + 1);
    await charger.tick();
    expect(plug.on).toBe(true);
  });

  it('does not warn "not charging" while the charger is cut on purpose, nor at 20%', async () => {
    const { charger, battery, advance, raised } = setup();
    battery(100, true);
    await charger.tick();
    battery(80, false);
    advance(UNPLUGGED_ALERT_MS * 3);
    battery(21, false);
    // Only the switch itself is announced, never a "not charging" warning.
    expect(raised.map((r) => r.title)).toEqual(['🔋 Đã ngắt sạc điện thoại']);
  });

  it('still warns when the plug is on but the phone does not charge', async () => {
    const { charger, battery, advance, raised } = setup();
    battery(50, false);
    await charger.tick(); // keep: plug stays on
    advance(UNPLUGGED_ALERT_MS);
    battery(49, false);
    expect(raised.map((r) => r.title)).toContain('Điện thoại cạnh lồng không sạc');
  });

  it('finds the plug, announces it once and rescans when it disappears', async () => {
    let found = 0;
    const find = async () => {
      found++;
      return { ip: '192.168.1.77', nickname: 'Sạc vẹt', model: 'P110', mac: 'x' } as never;
    };
    const { charger, plug, battery, advance, raised } = setup({ find });
    battery(100, true);
    await charger.tick();
    expect(plug.ip).toBe('192.168.1.77');
    expect(plug.on).toBe(false);
    expect(raised.map((r) => r.title)).toEqual([
      'Đã kết nối ổ sạc Tapo',
      '🔋 Đã ngắt sạc điện thoại',
    ]);

    plug.reachable = false;
    await charger.tick();
    advance(RESCAN_MS);
    battery(100, false);
    await charger.tick();
    expect(found).toBe(2);
    advance(UNREACHABLE_ALERT_MS);
    battery(100, false);
    await charger.tick();
    expect(raised.map((r) => r.title)).toContain('Mất kết nối ổ sạc Tapo');
  });

  it('stays quiet until a plug is found', async () => {
    const { charger, plug, battery, raised } = setup({ find: async () => undefined as never });
    battery(10, false);
    await charger.tick();
    expect(plug.switches).toEqual([]);
    expect(raised.map((r) => r.severity)).toEqual(['critical']); // only the low battery alarm
  });
});

describe('SmartCharging manual control', () => {
  it('keeps a manual switch for the hold time, then auto takes over', async () => {
    const { charger, plug, battery, advance } = setup();
    battery(100, true);
    await charger.manual(true, 120, 'web');
    await charger.tick();
    expect(plug.on).toBe(true); // full, but held on by hand
    expect(charger.status().holdUntil).toBeDefined();
    advance(121 * 60_000);
    battery(100, true);
    await charger.tick();
    expect(plug.on).toBe(false);
    expect(charger.status().holdUntil).toBeUndefined();
  });

  it('a manual OFF still gives way at the minimum', async () => {
    const { charger, plug, battery } = setup();
    battery(50, false);
    await charger.manual(false, 120, 'web');
    battery(20, false);
    await charger.tick();
    expect(plug.on).toBe(true);
  });

  it('never switches by itself in manual mode', async () => {
    const { charger, plug, battery } = setup({ ip: '192.168.1.50', auto: () => false });
    battery(100, true);
    await charger.tick();
    battery(5, false);
    await charger.tick();
    expect(plug.switches).toEqual([]);
    expect(charger.status()).toMatchObject({ auto: false, on: true, reachable: true });
  });

  it('refuses a manual switch before the plug is found', async () => {
    const { charger } = setup({ find: async () => undefined as never });
    await expect(charger.manual(true, 120, 'web')).rejects.toThrow(/Chưa tìm thấy/);
  });
});

describe('hostsOf', () => {
  it('lists the hosts of a /24 and refuses huge ranges', () => {
    const hosts = hostsOf('192.168.1.0/24');
    expect(hosts).toHaveLength(254);
    expect(hosts[0]).toBe('192.168.1.1');
    expect(hosts.at(-1)).toBe('192.168.1.254');
    expect(hostsOf('192.168.1.77/32')).toEqual(['192.168.1.77']);
    expect(hostsOf('10.0.0.0/8')).toEqual([]);
  });
});

describe('SmartCharging announcements', () => {
  it('tells the owner each time the plug is switched on or off', async () => {
    const { charger, battery, raised } = setup();
    battery(100, true);
    await charger.tick();
    battery(15, false);
    await charger.tick();
    await charger.manual(false, 30, 'web');
    expect(raised.filter((r) => r.title.includes('sạc điện thoại'))).toMatchObject([
      { title: '🔋 Đã ngắt sạc điện thoại', body: 'Pin 100% (≥ 100%). Sẽ bật lại khi còn 20%.' },
      { title: '🔌 Đã bật sạc điện thoại', body: 'Pin 15% (≤ 20%). Sẽ ngắt khi đủ 100%.' },
      { title: '🔋 Đã ngắt sạc điện thoại', body: 'Bằng tay (web), giữ 30 phút.' },
    ]);
  });
});
