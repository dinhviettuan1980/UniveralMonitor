import { runFfmpeg, type FfmpegBins } from '../capture/ffmpeg.js';

export const MOTION_W = 64;
export const MOTION_H = 48;

/** Downscale a JPEG to a tiny grayscale raster via ffmpeg (no native image deps). */
export async function jpegToGray(
  bins: FfmpegBins,
  jpeg: Buffer,
  w = MOTION_W,
  h = MOTION_H,
): Promise<Buffer> {
  const out = await runFfmpeg(
    bins,
    [
      '-f',
      'image2pipe',
      '-c:v',
      'mjpeg',
      '-i',
      'pipe:0',
      '-vf',
      `scale=${w}:${h}:flags=area,format=gray`,
      '-frames:v',
      '1',
      '-f',
      'rawvideo',
      'pipe:1',
    ],
    10_000,
    jpeg,
  );
  if (out.length !== w * h) throw new Error(`Khung xám sai kích thước: ${out.length}`);
  return out;
}

/**
 * Per-pixel change mask (1 = changed by more than `pixelDelta`), after removing
 * the global brightness shift (auto-exposure, lights switching) so only local
 * changes, a bird moving, count. The shift is the median per-pixel difference,
 * which a moving region cannot skew.
 */
export function changeMask(a: Buffer, b: Buffer, pixelDelta = 25): Uint8Array {
  if (a.length !== b.length || a.length === 0) throw new Error('Kích thước khung không khớp');
  const histogram = new Uint32Array(511);
  for (let i = 0; i < a.length; i++) histogram[b[i]! - a[i]! + 255]!++;
  let shift = 0;
  for (let acc = 0, k = 0; k < histogram.length; k++) {
    acc += histogram[k]!;
    if (acc * 2 >= a.length) {
      shift = k - 255;
      break;
    }
  }
  const mask = new Uint8Array(a.length);
  for (let i = 0; i < a.length; i++) mask[i] = Math.abs(b[i]! - a[i]! - shift) > pixelDelta ? 1 : 0;
  return mask;
}

/** Fraction (0..1) of pixels that changed (see changeMask). */
export function frameDifference(a: Buffer, b: Buffer, pixelDelta = 25): number {
  const mask = changeMask(a, b, pixelDelta);
  let changed = 0;
  for (const m of mask) changed += m;
  return changed / mask.length;
}

/** Fraction of a zone (normalized rectangle) that changed in a w×h mask. */
export function zoneFraction(
  mask: Uint8Array,
  w: number,
  h: number,
  zone: { x: number; y: number; w: number; h: number },
): number {
  const x0 = Math.max(0, Math.floor(zone.x * w));
  const y0 = Math.max(0, Math.floor(zone.y * h));
  const x1 = Math.min(w, Math.ceil((zone.x + zone.w) * w));
  const y1 = Math.min(h, Math.ceil((zone.y + zone.h) * h));
  let total = 0;
  let changed = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      total++;
      changed += mask[y * w + x]!;
    }
  }
  return total ? changed / total : 0;
}
