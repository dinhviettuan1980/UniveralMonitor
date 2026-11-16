import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { screenOnBlockedReason } from '../schedule/guardrails.js';

export const ANDROID_APK = 'BirdMonitor.apk';

export interface AndroidLatest {
  versionCode: number;
  versionName: string;
}

/** The published app (android/build.sh puts it in data/android), if any. */
export async function readAndroidLatest(dir: string): Promise<AndroidLatest | undefined> {
  try {
    const v = JSON.parse(await readFile(path.join(dir, 'version.json'), 'utf8')) as AndroidLatest;
    return Number.isInteger(v.versionCode) ? v : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Why the phone should not update now. Updating restarts the app, which cuts the
 * camera and sound for a moment, and Android's install prompt lights the screen.
 */
export function updateBlockedReason(
  busy: { training: boolean; screen: boolean; call: boolean; playback: boolean },
  now: Date,
  timezone: string,
): string | undefined {
  if (screenOnBlockedReason(now, timezone))
    return 'Cập nhật làm sáng màn hình, nên không chạy từ 19:00 đến 06:00';
  if (busy.training) return 'Đang có buổi học, cập nhật sau khi xong nhé';
  if (busy.screen) return 'Đang chiếu video cho bé, cập nhật sau khi xong nhé';
  if (busy.call) return 'Đang gọi video, cập nhật sau khi xong nhé';
  if (busy.playback) return 'Loa đang phát, cập nhật sau khi xong nhé';
  return undefined;
}
