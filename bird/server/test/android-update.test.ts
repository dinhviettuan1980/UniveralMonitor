import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { readAndroidLatest, updateBlockedReason } from '../src/device/android-update.js';

const idle = { training: false, screen: false, call: false, playback: false };
const tz = 'Asia/Saigon';
const day = new Date('2026-11-06T03:00:00Z'); // 10:00 in Vietnam
const night = new Date('2026-11-06T15:00:00Z'); // 22:00 in Vietnam

describe('phone app update', () => {
  it('reads the published version, and nothing when there is none or it is broken', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'android-'));
    expect(await readAndroidLatest(dir)).toBeUndefined();
    await writeFile(path.join(dir, 'version.json'), 'not json');
    expect(await readAndroidLatest(dir)).toBeUndefined();
    await writeFile(path.join(dir, 'version.json'), '{"versionCode":2,"versionName":"1.1.0"}');
    expect(await readAndroidLatest(dir)).toEqual({ versionCode: 2, versionName: '1.1.0' });
    await rm(dir, { recursive: true, force: true });
  });

  it('runs only when idle and in daylight, because it restarts the app and lights the screen', () => {
    expect(updateBlockedReason(idle, day, tz)).toBeUndefined();
    expect(updateBlockedReason(idle, night, tz)).toContain('19:00');
    expect(updateBlockedReason({ ...idle, training: true }, day, tz)).toContain('buổi học');
    expect(updateBlockedReason({ ...idle, screen: true }, day, tz)).toContain('chiếu video');
    expect(updateBlockedReason({ ...idle, call: true }, day, tz)).toContain('gọi video');
    expect(updateBlockedReason({ ...idle, playback: true }, day, tz)).toContain('Loa');
  });
});
