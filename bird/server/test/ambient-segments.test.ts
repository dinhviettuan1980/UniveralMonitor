import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AmbientSegments, SEGMENT_SEC } from '../src/talkback/ambient-segments.js';

const noop = () => undefined;
const log = { info: noop, warn: noop, error: noop, debug: noop } as never;
const bins = { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' } as never;

function hasFfmpeg(): boolean {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!hasFfmpeg())('AmbientSegments', () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('cuts a long file into pieces once and leaves short files whole', async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'segments-'));
    const file = path.join(dir, 'long.mp3');
    const sec = SEGMENT_SEC * 2 + 30;
    execFileSync('ffmpeg', [
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=440:duration=${sec}`,
      '-ac',
      '1',
      '-b:a',
      '32k',
      file,
    ]);
    const segments = new AmbientSegments({ bins, dir: path.join(dir, 'cache'), log });
    const media = {
      file,
      mimeType: 'audio/mpeg',
      durationSec: sec,
      isVideo: false,
      ephemeral: false,
    };
    const parts = await segments.get('rain', media);
    expect(parts).toHaveLength(3);
    expect(parts.reduce((s, p) => s + p.durationSec, 0)).toBeCloseTo(sec, -1);
    expect(parts.every((p) => p.durationSec <= SEGMENT_SEC + 2)).toBe(true);
    expect(await segments.get('rain', media)).toEqual(parts);
    expect(await segments.get('short', { ...media, durationSec: 60 })).toEqual([
      { ...media, durationSec: 60 },
    ]);
  });
});
