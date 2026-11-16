import { describe, expect, it } from 'vitest';
import { rescaleZones, type Zone } from '@birdmonitor/shared';

const zone = (over: Partial<Zone>): Zone => ({
  id: 'food-1',
  name: 'Cốc ăn',
  kind: 'food',
  x: 0.4,
  y: 0.4,
  w: 0.2,
  h: 0.2,
  ...over,
});

describe('rescaleZones (camera zoom)', () => {
  it('keeps a centred zone centred and scales it', () => {
    const { zones, outOfView } = rescaleZones([zone({})], 100, 200);
    expect(zones[0]!.id).toBe('food-1');
    expect(zones[0]!.x).toBeCloseTo(0.3);
    expect(zones[0]!.y).toBeCloseTo(0.3);
    expect(zones[0]!.w).toBeCloseTo(0.4);
    expect(outOfView).toEqual([]);
  });

  it('round-trips when zooming out again', () => {
    const z = zone({ x: 0.2, y: 0.55, w: 0.1, h: 0.05 });
    const there = rescaleZones([z], 100, 149).zones;
    const back = rescaleZones(there, 149, 100).zones[0]!;
    expect(back.x).toBeCloseTo(z.x);
    expect(back.y).toBeCloseTo(z.y);
    expect(back.w).toBeCloseTo(z.w);
    expect(back.h).toBeCloseTo(z.h);
  });

  it('reports zones pushed out of the picture and keeps them valid', () => {
    const { zones, outOfView } = rescaleZones(
      [zone({ name: 'Cầu đậu', x: 0.02, w: 0.05 })],
      100,
      300,
    );
    expect(outOfView).toEqual(['Cầu đậu']);
    expect(zones[0]!.x).toBeGreaterThanOrEqual(0);
    expect(zones[0]!.w).toBeGreaterThanOrEqual(0.01);
  });
});

