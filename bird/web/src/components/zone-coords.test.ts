import { describe, expect, it } from 'vitest';
import { toDisplay, toRaw } from './ZoneEditor';

describe('zone coordinates under rotation', () => {
  it('toRaw undoes toDisplay for every rotation', () => {
    for (const r of [0, 90, 180, 270]) {
      for (const [x, y] of [
        [0.1, 0.2],
        [0.9, 0.05],
        [0.5, 0.5],
      ] as const) {
        const [u, v] = toDisplay(x, y, r);
        const [x2, y2] = toRaw(u, v, r);
        expect(x2).toBeCloseTo(x);
        expect(y2).toBeCloseTo(y);
      }
    }
  });

  it('rotates clockwise like the live video (CSS rotate)', () => {
    // Top-left of the camera image ends up top-right after 90° clockwise.
    expect(toDisplay(0, 0, 90)).toEqual([1, 0]);
    expect(toDisplay(0, 0, 180)).toEqual([1, 1]);
    expect(toDisplay(0, 0, 270)).toEqual([0, 1]);
  });
});
