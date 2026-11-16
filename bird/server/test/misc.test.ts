import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Auth, FailedAuthLimiter } from '../src/api/auth.js';
import { timelapseFps } from '../src/capture/timelapse.js';
import { chargingDecision } from '../src/plug/smart-charging.js';
import { GUARDRAILS, MediaBudget, screenOnBlockedReason } from '../src/schedule/guardrails.js';
import { dailyCron } from '../src/schedule/scheduler.js';
import { deepMerge, JsonStore } from '../src/storage/json-store.js';
import { planRetention } from '../src/storage/retention.js';
import { MjpegParser } from '../src/stream/mjpeg-parser.js';
import { parseWavHeader, streamingWavHeader } from '../src/stream/wav.js';
import { normalize } from '../src/talkback/sound-library.js';
import { isWithinWindow } from '../src/util/time.js';

const TZ = 'Asia/Saigon';
/** 2026-10-01 at HH:MM in Asia/Saigon (UTC+7). */
const at = (hh: number, mm = 0) => new Date(Date.UTC(2026, 9, 1, hh - 7, mm));

describe('time windows', () => {
  it('handles windows wrapping midnight', () => {
    expect(isWithinWindow(at(23), TZ, '22:00', '05:00')).toBe(true);
    expect(isWithinWindow(at(4, 59), TZ, '22:00', '05:00')).toBe(true);
    expect(isWithinWindow(at(5), TZ, '22:00', '05:00')).toBe(false);
    expect(isWithinWindow(at(12), TZ, '06:00', '19:00')).toBe(true);
  });

  it('blocks the screen at night only', () => {
    expect(screenOnBlockedReason(at(19), TZ)).toBeDefined();
    expect(screenOnBlockedReason(at(2), TZ)).toBeDefined();
    expect(screenOnBlockedReason(at(6), TZ)).toBeUndefined();
    expect(screenOnBlockedReason(at(18, 59), TZ)).toBeUndefined();
  });

  it('builds daily cron expressions', () => {
    expect(dailyCron('06:30')).toBe('30 6 * * *');
    expect(dailyCron('23:00')).toBe('0 23 * * *');
  });
});

describe('MediaBudget', () => {
  it('caps continuous playback at 60 minutes and resets after a break', () => {
    const b = new MediaBudget(MediaBudget.empty(), TZ);
    const t0 = at(7).getTime();
    b.record(t0, t0 + 45 * 60_000);
    const d1 = b.check(new Date(t0 + 46 * 60_000));
    expect(d1).toEqual({ ok: true, maxSec: 15 * 60 });
    b.record(t0 + 46 * 60_000, t0 + 61 * 60_000);
    const d2 = b.check(new Date(t0 + 62 * 60_000));
    expect(d2.ok).toBe(false);
    const d3 = b.check(new Date(t0 + 61 * 60_000 + GUARDRAILS.MIN_BREAK_SEC * 1000));
    expect(d3.ok).toBe(true);
  });

  it('caps automated media at 4 hours per day and resets the next day', () => {
    const b = new MediaBudget(MediaBudget.empty(), TZ);
    let t = at(6).getTime();
    for (let i = 0; i < 6; i++) {
      b.record(t, t + 40 * 60_000);
      t += 60 * 60_000;
    }
    const d = b.check(new Date(t));
    expect(d.ok).toBe(false);
    if (!d.ok) expect(d.reason).toMatch(/4 giờ/);
    expect(b.check(new Date(at(6).getTime() + 24 * 3_600_000)).ok).toBe(true);
  });
});

describe('retention planning', () => {
  const f = (name: string, ageH: number, size: number) => ({
    path: name,
    size,
    mtimeMs: 1_000_000_000 - ageH * 3_600_000,
  });
  const now = 1_000_000_000;

  it('deletes expired files and enforces the byte cap oldest-first', () => {
    const files = [f('a', 30, 10), f('b', 20, 10), f('c', 10, 10), f('d', 1, 10)];
    expect(planRetention(files, { now, maxAgeMs: 24 * 3_600_000 }).map((x) => x.path)).toEqual([
      'a',
    ]);
    expect(planRetention(files, { now, maxBytes: 25 }).map((x) => x.path)).toEqual(['a', 'b']);
    expect(
      planRetention(files, { now, maxAgeMs: 24 * 3_600_000, maxBytes: 15 }).map((x) => x.path),
    ).toEqual(['a', 'b', 'c']);
  });

  it('never deletes protected files', () => {
    const files = [f('active', 30, 100)];
    expect(
      planRetention(files, { now, maxAgeMs: 1, maxBytes: 1, protect: new Set(['active']) }),
    ).toEqual([]);
  });
});

describe('MjpegParser', () => {
  const jpeg = (n: number) =>
    Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(n, n), Buffer.from([0xff, 0xd9])]);

  it('splits on the multipart boundary across arbitrary chunking', () => {
    const frames: Buffer[] = [];
    const p = new MjpegParser(
      MjpegParser.boundaryFromContentType(
        'multipart/x-mixed-replace;boundary=Ba4oTvQMY8ew04N8dcnM',
      ),
      (f) => frames.push(f),
    );
    const part = (j: Buffer) =>
      Buffer.concat([
        Buffer.from(
          `--Ba4oTvQMY8ew04N8dcnM\r\nContent-Type: image/jpeg\r\nContent-Length: ${j.length}\r\n\r\n`,
        ),
        j,
        Buffer.from('\r\n'),
      ]);
    const stream = Buffer.concat([
      part(jpeg(10)),
      part(jpeg(20)),
      part(jpeg(30)),
      Buffer.from('--Ba4oTvQMY8ew04N8dcnM'),
    ]);
    for (let i = 0; i < stream.length; i += 7) p.push(stream.subarray(i, i + 7));
    expect(frames.map((x) => x.length)).toEqual([14, 24, 34]);
    expect(frames[1]![0]).toBe(0xff);
  });

  it('falls back to JPEG markers without a boundary', () => {
    const frames: Buffer[] = [];
    const p = new MjpegParser(undefined, (f) => frames.push(f));
    p.push(Buffer.concat([Buffer.from('junk'), jpeg(5), Buffer.from('xx'), jpeg(6)]));
    expect(frames.map((x) => x.length)).toEqual([9, 10]);
  });

  it('bounds memory when no frame ever completes', () => {
    const frames: Buffer[] = [];
    const p = new MjpegParser('b', (f) => frames.push(f), 1024);
    for (let i = 0; i < 100; i++) p.push(Buffer.alloc(100, 1));
    expect(frames).toEqual([]);
  });
});

describe('WAV', () => {
  it('round-trips a streaming header', () => {
    const fmt = {
      audioFormat: 1,
      channels: 1,
      sampleRate: 16000,
      bitsPerSample: 16,
      blockAlign: 2,
    };
    const h = streamingWavHeader(fmt);
    expect(parseWavHeader(h)).toEqual({ format: fmt, dataOffset: 44 });
    expect(parseWavHeader(h.subarray(0, 30))).toBeUndefined();
    expect(() => parseWavHeader(Buffer.from('NOTAWAVEFILE....'))).toThrow();
  });
});

describe('Auth', () => {
  const auth = new Auth('a'.repeat(64));

  it('verifies API and media tokens', () => {
    expect(auth.verifyApiToken('a'.repeat(64))).toBe(true);
    expect(auth.verifyApiToken('b'.repeat(64))).toBe(false);
    expect(auth.verifyApiToken(undefined)).toBe(false);
    const { token } = auth.issueMediaToken(60, 1_000_000);
    expect(auth.verifyMediaToken(token, 1_000_000)).toBe(true);
    expect(auth.verifyMediaToken(token, 1_000_000 + 61_000)).toBe(false);
    expect(auth.verifyMediaToken(token.replace(/.$/, 'x'), 1_000_000)).toBe(false);
    expect(new Auth('c'.repeat(64)).verifyMediaToken(token, 1_000_000)).toBe(false);
  });

  it('locks out after repeated failures', () => {
    const l = new FailedAuthLimiter(3, 60_000, 60_000);
    l.recordFailure('1.1.1.1', 0);
    l.recordFailure('1.1.1.1', 1);
    expect(l.isBlocked('1.1.1.1', 2)).toBe(false);
    l.recordFailure('1.1.1.1', 3);
    expect(l.isBlocked('1.1.1.1', 4)).toBe(true);
    expect(l.isBlocked('1.1.1.1', 70_000)).toBe(false);
  });
});

describe('small helpers', () => {
  it('normalizes Vietnamese names', () => {
    expect(normalize('  Huýt Sáo   Đêm ')).toBe('huyt sao dem');
  });

  it('deep merges settings patches', () => {
    expect(deepMerge({ a: { b: 1, c: 2 }, d: [1] }, { a: { c: 3 }, d: [2] })).toEqual({
      a: { b: 1, c: 3 },
      d: [2],
    });
  });

  it('computes timelapse fps', () => {
    expect(timelapseFps(58, 20)).toBe(3);
    expect(timelapseFps(5, 20)).toBe(1);
    expect(timelapseFps(10_000, 20)).toBe(30);
  });

  it('decides charging with hysteresis', () => {
    expect(chargingDecision(35, 40, 80)).toBe('on');
    expect(chargingDecision(60, 40, 80)).toBe('keep');
    expect(chargingDecision(85, 40, 80)).toBe('off');
  });
});

describe('JsonStore with a file that does not fit the schema', () => {
  it('keeps a copy of the old file before falling back to defaults', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'json-store-'));
    try {
      const file = path.join(dir, 'settings.json');
      await writeFile(file, JSON.stringify({ mode: 'from-a-newer-build' }));
      const store = new JsonStore(file, z.object({ mode: z.enum(['a', 'b']) }), () => ({
        mode: 'a' as const,
      }));
      expect(await store.load()).toEqual({ mode: 'a' });
      expect(JSON.parse(await readFile(store.invalidCopy!, 'utf8'))).toEqual({
        mode: 'from-a-newer-build',
      });
      expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ mode: 'a' });

      const fine = new JsonStore(file, z.object({ mode: z.enum(['a', 'b']) }), () => ({
        mode: 'b' as const,
      }));
      await fine.load();
      expect(fine.invalidCopy).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
