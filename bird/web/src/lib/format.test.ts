import { describe, expect, it } from 'vitest';
import { dbToUnit, formatBytes, formatDuration, timeAgo } from './format';
import { pickMimeType } from './recorder';

describe('format helpers', () => {
  it('formats bytes and durations', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(20 * 1024 ** 3)).toBe('20 GB');
    expect(formatDuration(59)).toBe('59s');
    expect(formatDuration(125)).toBe('2p 5s');
    expect(formatDuration(3 * 3600 + 120)).toBe('3g 2p');
  });

  it('describes relative time', () => {
    const now = Date.parse('2026-10-01T10:00:00Z');
    expect(timeAgo('2026-10-01T09:59:30Z', now)).toBe('vừa xong');
    expect(timeAgo('2026-10-01T09:30:00Z', now)).toBe('30 phút trước');
    expect(timeAgo(undefined, now)).toBe('—');
  });

  it('maps dB to a unit range', () => {
    expect(dbToUnit(0)).toBe(1);
    expect(dbToUnit(-70)).toBe(0);
    expect(dbToUnit(-100)).toBe(0);
    expect(dbToUnit(-35)).toBeCloseTo(0.5);
  });
});

describe('pickMimeType', () => {
  it('prefers webm/opus, falls back to mp4 on Safari', () => {
    expect(pickMimeType(() => true)).toBe('audio/webm;codecs=opus');
    expect(pickMimeType((t) => t.startsWith('audio/mp4'))).toBe('audio/mp4;codecs=mp4a.40.2');
    expect(pickMimeType(() => false)).toBeUndefined();
  });
});
