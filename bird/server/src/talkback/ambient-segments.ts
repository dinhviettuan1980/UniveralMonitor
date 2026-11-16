import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { probeDurationSec, runFfmpeg, type FfmpegBins } from '../capture/ffmpeg.js';
import type { Logger } from '../logger.js';
import { errorMessage } from '../util/errors.js';
import type { PlayableMedia } from './sinks.js';

/** Files longer than this are played in pieces. */
export const SEGMENT_ABOVE_SEC = 5 * 60;
export const SEGMENT_SEC = 4 * 60;

/**
 * Long ambient files (and screen videos) played in short pieces. The speaker page (and its phone's
 * Wi-Fi) drops a 17-minute stream after about 10 minutes; 4-minute pieces end
 * before that, so music plays through without a reload of the page. Pieces are
 * cut once per file version and kept on disk.
 */
export class AmbientSegments {
  private readonly cache = new Map<string, Promise<PlayableMedia[]>>();

  constructor(private readonly o: { bins: FfmpegBins; dir: string; log: Logger }) {}

  /** The pieces to play for `media` (just `media` when it is short or cutting fails). */
  async get(soundId: string, media: PlayableMedia): Promise<PlayableMedia[]> {
    if (media.durationSec <= SEGMENT_ABOVE_SEC) return [media];
    try {
      const st = await stat(media.file);
      const key = `${soundId}-${st.size}-${Math.round(st.mtimeMs)}`;
      let parts = this.cache.get(key);
      if (parts) {
        const first = (await parts)[0];
        if (!first || !(await exists(first.file))) parts = undefined;
      }
      if (!parts) {
        parts = this.cut(soundId, key, media);
        this.cache.set(key, parts);
        parts.catch(() => this.cache.delete(key));
      }
      return await parts;
    } catch (err) {
      this.o.log.warn(
        { err: errorMessage(err), soundId },
        'không cắt được nhạc nền, phát nguyên file',
      );
      return [media];
    }
  }

  private async cut(soundId: string, key: string, media: PlayableMedia): Promise<PlayableMedia[]> {
    await mkdir(this.o.dir, { recursive: true });
    // Older versions of this sound.
    for (const name of await readdir(this.o.dir)) {
      if (name.startsWith(`${soundId}-`) && name !== key) {
        await rm(path.join(this.o.dir, name), { recursive: true, force: true });
      }
    }
    const dir = path.join(this.o.dir, key);
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    const ext = media.isVideo ? 'mp4' : 'mp3';
    // Video: cut at keyframes without re-encoding (library videos have one every 2-3 s).
    const args = media.isVideo
      ? [
          '-map',
          '0:v:0',
          '-map',
          '0:a:0?',
          '-c',
          'copy',
          '-f',
          'segment',
          '-segment_format',
          'mp4',
          '-segment_format_options',
          'movflags=+faststart',
        ]
      : [
          '-map',
          '0:a:0',
          ...(/mpeg|mp3/i.test(media.mimeType)
            ? ['-c', 'copy']
            : ['-c:a', 'libmp3lame', '-b:a', '128k']),
          '-f',
          'segment',
          '-segment_format',
          'mp3',
        ];
    await runFfmpeg(
      this.o.bins,
      [
        '-i',
        media.file,
        ...args,
        '-segment_time',
        String(SEGMENT_SEC),
        '-reset_timestamps',
        '1',
        path.join(dir, `%03d.${ext}`),
      ],
      5 * 60_000,
    );
    const files = (await readdir(dir)).filter((f) => f.endsWith(`.${ext}`)).sort();
    if (!files.length) throw new Error('ffmpeg không tạo ra đoạn nào');
    const parts: PlayableMedia[] = [];
    for (const f of files) {
      const file = path.join(dir, f);
      parts.push({
        ...media,
        file,
        mimeType: media.isVideo ? 'video/mp4' : 'audio/mpeg',
        durationSec: await probeDurationSec(this.o.bins, file),
        ephemeral: false,
      });
    }
    this.o.log.info({ soundId, parts: parts.length }, 'đã cắt nhạc nền thành các đoạn ngắn');
    return parts;
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}
