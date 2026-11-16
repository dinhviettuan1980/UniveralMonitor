import { describe, expect, it } from 'vitest';
import { ContactCallDetector, suggestThreshold } from '../src/detect/contact-call.js';
import { LevelMeter, toDb } from '../src/detect/levels.js';
import { frameDifference } from '../src/detect/motion.js';

const cfg = { thresholdDb: -30, windowSec: 30, minLoudSec: 8, cooldownMin: 15 };

describe('ContactCallDetector', () => {
  it('does not trigger on a single loud burst', () => {
    const d = new ContactCallDetector(cfg);
    let t = 0;
    const fired = [];
    for (let i = 0; i < 5; i++) fired.push(d.push(-10, (t += 1000)));
    for (let i = 0; i < 60; i++) fired.push(d.push(-50, (t += 1000)));
    expect(fired.some(Boolean)).toBe(false);
  });

  it('triggers on N loud seconds within the window, even interleaved', () => {
    const d = new ContactCallDetector(cfg);
    let t = 0;
    let firedAt = -1;
    for (let i = 0; i < 30; i++) {
      const loud = i % 2 === 0; // calling, pause, calling...
      if (d.push(loud ? -20 : -45, (t += 1000))) {
        firedAt = i;
        break;
      }
    }
    // 8th loud second happens at i = 14
    expect(firedAt).toBe(14);
  });

  it('forgets loud seconds that slide out of the window', () => {
    const d = new ContactCallDetector({ ...cfg, windowSec: 10, minLoudSec: 5 });
    let t = 0;
    for (let i = 0; i < 4; i++) expect(d.push(-10, (t += 1000))).toBe(false);
    for (let i = 0; i < 10; i++) expect(d.push(-60, (t += 1000))).toBe(false);
    for (let i = 0; i < 4; i++) expect(d.push(-10, (t += 1000))).toBe(false);
    expect(d.loudSeconds()).toBe(4);
  });

  it('respects the cooldown', () => {
    const d = new ContactCallDetector({ ...cfg, windowSec: 5, minLoudSec: 3, cooldownMin: 15 });
    let t = 0;
    const loudFor = (n: number) => Array.from({ length: n }, () => d.push(-5, (t += 1000)));
    expect(loudFor(3)).toEqual([false, false, true]);
    expect(loudFor(60).some(Boolean)).toBe(false);
    t += 15 * 60_000;
    expect(loudFor(3)).toEqual([false, false, true]);
  });

  it('applies new configuration', () => {
    const d = new ContactCallDetector(cfg);
    d.configure({ ...cfg, thresholdDb: -10, minLoudSec: 1 });
    expect(d.push(-20, 1000)).toBe(false);
    expect(d.push(-5, 2000)).toBe(true);
  });
});

describe('suggestThreshold', () => {
  it('suggests a margin above the noise floor', () => {
    const quiet = Array.from({ length: 60 }, (_, i) => -55 + (i % 5));
    const r = suggestThreshold(quiet);
    expect(r.noiseFloorDb).toBe(-53);
    expect(r.p95Db).toBe(-51);
    expect(r.suggestedThresholdDb).toBe(-38);
  });

  it('clamps extreme values', () => {
    expect(suggestThreshold(Array(60).fill(-100)).suggestedThresholdDb).toBe(-60);
    expect(suggestThreshold(Array(60).fill(-5)).suggestedThresholdDb).toBe(-10);
    expect(() => suggestThreshold([])).toThrow();
  });
});

describe('LevelMeter', () => {
  const format = {
    audioFormat: 1,
    channels: 1,
    sampleRate: 1000,
    bitsPerSample: 16,
    blockAlign: 2,
  };

  function pcm(values: number[]): Buffer {
    const b = Buffer.alloc(values.length * 2);
    values.forEach((v, i) => b.writeInt16LE(Math.round(v * 32767), i * 2));
    return b;
  }

  it('computes RMS and peak in dBFS per window', () => {
    const windows: { rmsDb: number; peakDb: number }[] = [];
    const meter = new LevelMeter(
      format,
      100,
      (w) => windows.push(w),
      () => 0,
    );
    // Full-scale square wave → RMS ≈ 0 dBFS; then half-scale → ≈ -6 dBFS.
    meter.push(pcm(Array.from({ length: 100 }, (_, i) => (i % 2 ? 1 : -1))));
    meter.push(pcm(Array.from({ length: 100 }, (_, i) => (i % 2 ? 0.5 : -0.5))));
    expect(windows).toHaveLength(2);
    expect(windows[0]!.rmsDb).toBeCloseTo(0, 0);
    expect(windows[1]!.rmsDb).toBeCloseTo(-6, 0);
    expect(windows[1]!.peakDb).toBeCloseTo(-6, 0);
  });

  it('handles odd chunk boundaries and silence', () => {
    const windows: { rmsDb: number }[] = [];
    const meter = new LevelMeter(format, 100, (w) => windows.push(w));
    const data = pcm(Array(100).fill(0));
    meter.push(data.subarray(0, 51));
    meter.push(data.subarray(51));
    expect(windows).toHaveLength(1);
    expect(windows[0]!.rmsDb).toBe(-100);
    expect(toDb(0)).toBe(-100);
  });

  it('rejects unsupported formats', () => {
    expect(() => new LevelMeter({ ...format, audioFormat: 3 }, 100, () => undefined)).toThrow();
  });
});

describe('frameDifference', () => {
  it('ignores global brightness shifts but sees local change', () => {
    const a = Buffer.alloc(100, 50);
    const brighter = Buffer.alloc(100, 120);
    expect(frameDifference(a, brighter)).toBe(0);
    const moved = Buffer.from(a);
    for (let i = 0; i < 20; i++) moved[i] = 200;
    expect(frameDifference(a, moved)).toBeCloseTo(0.2, 1);
  });
});
