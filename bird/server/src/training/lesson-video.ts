import { rename, stat } from 'node:fs/promises';
import { runFfmpeg, type FfmpegBins } from '../capture/ffmpeg.js';

/** A prepared clip lasts at least this long, so each repetition can start somewhere else. */
export const LESSON_CLIP_MIN_SEC = 90;

/**
 * A clip as one long, silent, evenly encoded video, made once: joining a looped
 * clip by stream copy gives broken timestamps that old phones stumble over.
 */
export async function prepareLessonClip(
  bins: FfmpegBins,
  o: { clip: string; clipSec: number; out: string },
): Promise<number> {
  const durationSec = Math.max(o.clipSec, LESSON_CLIP_MIN_SEC);
  const done = await stat(o.out).catch(() => undefined);
  if (done) return durationSec;
  const tmp = `${o.out}.tmp.mp4`;
  await runFfmpeg(
    bins,
    [
      '-y',
      '-stream_loop',
      '-1',
      '-i',
      o.clip,
      '-t',
      durationSec.toFixed(1),
      '-an',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '27',
      '-g',
      '60',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      tmp,
    ],
    300_000,
  );
  await rename(tmp, o.out);
  return durationSec;
}

/**
 * One repetition of a lesson as a video: part of the prepared clip, the phrase
 * at the very start, then silence for the bird to answer into. The phone keeps
 * showing the clip through the pause. Stream copy, so it costs next to nothing.
 */
export async function composeLessonVideo(
  bins: FfmpegBins,
  o: { clip: string; offsetSec: number; phrase: string; durationSec: number; out: string },
): Promise<void> {
  await runFfmpeg(
    bins,
    [
      '-y',
      '-ss',
      o.offsetSec.toFixed(1),
      '-i',
      o.clip,
      '-i',
      o.phrase,
      '-t',
      o.durationSec.toFixed(1),
      '-map',
      '0:v:0',
      '-map',
      '1:a:0',
      '-af',
      'apad',
      '-c:v',
      'copy',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-movflags',
      '+faststart',
      o.out,
    ],
    30_000,
  );
}
