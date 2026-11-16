import { describe, expect, it } from 'vitest';
import { NightFrightDetector } from '../src/detect/night-fright.js';

describe('NightFrightDetector', () => {
  const cfg = { windowSec: 10, minLoudSec: 3 };

  it('ignores a single loud second (door, TV, voice)', () => {
    const d = new NightFrightDetector(cfg);
    const fired = [0, 1, 2, 3, 4, 5].map((s) => d.pushSecond(s === 2, s * 1000));
    expect(fired.some(Boolean)).toBe(false);
  });

  it('ignores loud seconds spread further apart than the window', () => {
    const d = new NightFrightDetector(cfg);
    const fired = [0, 8, 16, 24].map((s) => d.pushSecond(true, s * 1000));
    expect(fired.some(Boolean)).toBe(false);
  });

  it('fires on sustained thrashing', () => {
    const d = new NightFrightDetector(cfg);
    expect([0, 1, 2].map((s) => d.pushSecond(true, s * 1000))).toEqual([false, false, true]);
  });

  it('needs strong motion in consecutive frames', () => {
    const d = new NightFrightDetector(cfg);
    expect([true, false, true].map((m) => d.pushMotion(m))).toEqual([false, false, false]);
    expect(d.pushMotion(true)).toBe(true);
  });
});
