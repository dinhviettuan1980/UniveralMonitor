import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RUNTIME_SETTINGS,
  type ActivityToday,
  type DaySummary,
  type Zone,
} from '@birdmonitor/shared';
import { HIGHLIGHT_MIN_GAP_MS, HighlightService } from '../src/capture/highlights.js';
import { assessHealth } from '../src/detect/health-watch.js';
import { zoneFraction } from '../src/detect/motion.js';

const noop = () => undefined;
const log = { info: noop, warn: noop, error: noop, debug: noop } as never;
const tmp = () => mkdtempSync(path.join(tmpdir(), 'bm-'));

function day(d: string, movePct: number, loudPerHour: number, foodVisits = 0): ActivityToday {
  const samples = Array(24).fill(0);
  const moving = Array(24).fill(0);
  const loud = Array(24).fill(0);
  for (let h = 6; h < 19; h++) {
    samples[h] = 240;
    moving[h] = Math.round(240 * movePct);
    loud[h] = loudPerHour;
  }
  return {
    day: d,
    loudSecByHour: loud,
    contactCallsByHour: Array(24).fill(0),
    motionSamplesByHour: samples,
    movingByHour: moving,
    zoneVisits: { food: foodVisits },
  };
}
const summary = (a: ActivityToday): DaySummary => ({
  day: a.day,
  activity: a,
  lessons: 0,
  answers: 0,
});
const food: Zone = { id: 'food', name: 'Cốc ăn', kind: 'food', x: 0, y: 0, w: 0.1, h: 0.1 };
const usual = ['2026-10-01', '2026-09-30', '2026-09-29'].map((d) => summary(day(d, 0.3, 120, 6)));

describe('assessHealth', () => {
  it('stays quiet on a normal day', () => {
    expect(assessHealth(day('2026-10-02', 0.28, 110, 3), usual, 13, [food])).toEqual([]);
  });

  it('warns when both movement and calls drop far below the usual', () => {
    const f = assessHealth(day('2026-10-02', 0.05, 20, 3), usual, 13, [food]);
    expect(f.map((x) => x.rule)).toEqual(['low_activity']);
  });

  it('does not warn when only one signal drops (a quiet but active day)', () => {
    expect(assessHealth(day('2026-10-02', 0.3, 10, 3), usual, 13, [food])).toEqual([]);
  });

  it('warns when the bird has not been at the food zone', () => {
    const f = assessHealth(day('2026-10-02', 0.3, 120, 0), usual, 13, [food]);
    expect(f.map((x) => x.rule)).toEqual(['no_food']);
  });

  it('needs a few days of history and enough camera coverage', () => {
    expect(assessHealth(day('2026-10-02', 0.01, 0), usual.slice(0, 2), 13, [food])).toEqual([]);
    const down = day('2026-10-02', 0.01, 0);
    down.motionSamplesByHour = Array(24).fill(20);
    expect(assessHealth(down, usual, 13, [food])).toEqual([]);
  });
});

describe('zoneFraction', () => {
  it('measures change inside the zone only', () => {
    const w = 10;
    const h = 10;
    const mask = new Uint8Array(w * h);
    for (let y = 0; y < 5; y++) for (let x = 0; x < 5; x++) mask[y * w + x] = 1;
    expect(zoneFraction(mask, w, h, { x: 0, y: 0, w: 0.5, h: 0.5 })).toBe(1);
    expect(zoneFraction(mask, w, h, { x: 0.5, y: 0.5, w: 0.5, h: 0.5 })).toBe(0);
    expect(zoneFraction(mask, w, h, { x: 0, y: 0, w: 1, h: 1 })).toBe(0.25);
  });
});

describe('HighlightService', () => {
  it('rate-limits clips and respects the daily maximum', async () => {
    let now = Date.parse('2026-10-02T03:00:00Z');
    const settings = structuredClone(DEFAULT_RUNTIME_SETTINGS);
    settings.highlights.maxPerDay = 2;
    let n = 0;
    const svc = new HighlightService({
      file: path.join(tmp(), 'h.json'),
      record: async () => ({ file: `/x/clip_${++n}.mp4`, durationSec: 10 }),
      settings: { get: () => settings },
      log,
      timezone: 'Asia/Saigon',
      now: () => now,
    });
    await svc.load();
    expect(await svc.trigger('call')).toMatchObject({
      reason: 'call',
      path: '/api/media/clips/clip_1.mp4',
    });
    expect(await svc.trigger('motion')).toBeUndefined(); // too soon
    now += HIGHLIGHT_MIN_GAP_MS;
    expect(await svc.trigger('motion')).toBeDefined();
    now += HIGHLIGHT_MIN_GAP_MS;
    expect(await svc.trigger('motion')).toBeUndefined(); // 2 per day reached
  });
});
