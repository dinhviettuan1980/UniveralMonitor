import { randomUUID } from 'node:crypto';
import { rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { Sound, SoundCategory } from '@birdmonitor/shared';
import { probeDurationSec, probeHasVideo, runFfmpeg, type FfmpegBins } from '../capture/ffmpeg.js';
import type { Logger } from '../logger.js';
import { JsonStore } from '../storage/json-store.js';
import type { DataPaths } from '../storage/paths.js';
import { AppError, Errors } from '../util/errors.js';
import type { PlayableMedia } from './sinks.js';

const soundRecordSchema = z.object({
  id: z.string(),
  name: z.string(),
  category: z.enum(['voice', 'whistle', 'ambient', 'other']),
  /** File inside data/sounds, normalized for playback on the phone. */
  file: z.string(),
  mimeType: z.string(),
  durationSec: z.number(),
  sizeBytes: z.number(),
  createdAt: z.string(),
  containsBirdVideo: z.boolean(),
  picture: z.string().optional(),
  sourceUrl: z.string().optional(),
  companion: z.boolean().optional(),
  lessonOf: z.string().optional(),
  paused: z.boolean().optional(),
  pausedReason: z.string().optional(),
});
type SoundRecord = z.infer<typeof soundRecordSchema>;

const indexSchema = z.object({ sounds: z.array(soundRecordSchema) });

export const MAX_SOUND_SECONDS = 2 * 60 * 60;

/**
 * Pre-recorded sounds (owner's whistle, calling the bird's name, ambient
 * birdsong). Uploads are normalized once at upload time — loudness-normalized MP3
 * for audio, H.264/AAC MP4 for video — so playback is instant afterwards.
 */
/** 480 on the short side, so upright clips (Shorts) stay sharp on the phone. */
const SMALL_SCALE = "scale=w='if(lt(iw,ih),min(480,iw),-2)':h='if(lt(iw,ih),-2,min(480,ih))'";

export class SoundLibrary {
  private readonly store: JsonStore<z.infer<typeof indexSchema>>;

  constructor(
    private readonly paths: DataPaths,
    private readonly bins: FfmpegBins,
    private readonly log: Logger,
  ) {
    this.store = new JsonStore(paths.soundsIndex, indexSchema, () => ({ sounds: [] }));
  }

  async load(): Promise<void> {
    await this.store.load();
  }

  list(): Sound[] {
    return this.store
      .get()
      .sounds.map(toPublic)
      .sort((a, b) => a.name.localeCompare(b.name, 'vi'));
  }

  get(id: string): Sound {
    return toPublic(this.record(id));
  }

  private record(id: string): SoundRecord {
    const r = this.store.get().sounds.find((s) => s.id === id);
    if (!r) throw Errors.notFound('âm thanh');
    return r;
  }

  /** Find by id, exact name, or accent-insensitive prefix/substring (for Telegram `/noi <tên>`). */
  findByName(query: string): Sound | undefined {
    const q = normalize(query);
    if (!q) return undefined;
    const sounds = this.store.get().sounds;
    const hit =
      sounds.find((s) => s.id === query) ??
      sounds.find((s) => normalize(s.name) === q) ??
      sounds.find((s) => normalize(s.name).startsWith(q)) ??
      sounds.find((s) => normalize(s.name).includes(q));
    return hit ? toPublic(hit) : undefined;
  }

  media(id: string): PlayableMedia {
    const r = this.record(id);
    return {
      file: path.join(this.paths.sounds, r.file),
      mimeType: r.mimeType,
      durationSec: r.durationSec,
      isVideo: r.mimeType.startsWith('video/'),
      ephemeral: false,
      ...(r.picture ? { picture: r.picture } : {}),
    };
  }

  filePath(id: string): { file: string; mimeType: string } {
    const r = this.record(id);
    return { file: path.join(this.paths.sounds, r.file), mimeType: r.mimeType };
  }

  /**
   * Import an uploaded file (already saved to a temp path). The temp file is consumed.
   * `small` = video for the phone screen (480p, smaller files); `noBirds` = the
   * owner confirmed the video shows no birds.
   */
  async add(
    tempFile: string,
    meta: {
      name: string;
      category: SoundCategory;
      sourceUrl?: string;
      noBirds?: boolean;
      small?: boolean;
    },
  ): Promise<Sound> {
    const id = randomUUID().slice(0, 12);
    try {
      let duration: number;
      let hasVideo: boolean;
      try {
        hasVideo = await probeHasVideo(this.bins, tempFile);
        duration = await probeDurationSec(this.bins, tempFile);
      } catch {
        throw Errors.badRequest('File không phải âm thanh/video hợp lệ');
      }
      if (duration <= 0 || duration > MAX_SOUND_SECONDS) {
        throw Errors.badRequest('Thời lượng file phải từ 0 đến 2 giờ');
      }
      const file = hasVideo ? `${id}.mp4` : `${id}.mp3`;
      const out = path.join(this.paths.sounds, file);
      const args = hasVideo
        ? [
            '-i',
            tempFile,
            '-vf',
            meta.small ? SMALL_SCALE : "scale='min(1280,iw)':-2",
            '-c:v',
            'libx264',
            '-preset',
            'veryfast',
            '-crf',
            meta.small ? '27' : '24',
            // Regular keyframes so long videos can be cut into pieces without re-encoding.
            '-g',
            '60',
            '-pix_fmt',
            'yuv420p',
            '-c:a',
            'aac',
            '-b:a',
            '128k',
            '-af',
            'loudnorm=I=-16:TP=-1.5:LRA=11',
            '-movflags',
            '+faststart',
            out,
          ]
        : [
            '-i',
            tempFile,
            '-vn',
            '-ac',
            '1',
            '-af',
            'loudnorm=I=-16:TP=-1.5:LRA=11',
            '-c:a',
            'libmp3lame',
            '-b:a',
            '128k',
            out,
          ];
      await runFfmpeg(this.bins, args, Math.max(120_000, duration * 2000));
      const finalDuration = await probeDurationSec(this.bins, out);
      const size = (await stat(out)).size;
      const record: SoundRecord = {
        id,
        name: meta.name.trim().slice(0, 80) || 'Không tên',
        category: meta.category,
        file,
        mimeType: hasVideo ? 'video/mp4' : 'audio/mpeg',
        durationSec: Math.round(finalDuration * 10) / 10,
        sizeBytes: size,
        createdAt: new Date().toISOString(),
        // Any video may show other birds unless the owner says otherwise (see guardrails).
        containsBirdVideo: hasVideo && !meta.noBirds,
        ...(meta.sourceUrl ? { sourceUrl: meta.sourceUrl } : {}),
      };
      await this.store.update((idx) => ({ sounds: [...idx.sounds, record] }));
      this.log.info({ id, name: record.name, hasVideo }, 'đã thêm âm thanh');
      return toPublic(record);
    } catch (err) {
      await rm(path.join(this.paths.sounds, `${id}.mp3`), { force: true });
      await rm(path.join(this.paths.sounds, `${id}.mp4`), { force: true });
      if (err instanceof AppError) throw err;
      throw new AppError(
        'SOUND_IMPORT_FAILED',
        `Không xử lý được file: ${(err as Error).message}`,
        422,
      );
    } finally {
      await rm(tempFile, { force: true });
    }
  }

  async update(id: string, patch: SoundPatch): Promise<Sound> {
    const cur = this.record(id);
    const isVideo = cur.mimeType.startsWith('video/');
    const next = await this.store.update((idx) => ({
      sounds: idx.sounds.map((s) => {
        if (s.id !== id) return s;
        const out: SoundRecord = {
          ...s,
          ...(patch.name !== undefined ? { name: patch.name.trim().slice(0, 80) } : {}),
          ...(patch.category ? { category: patch.category } : {}),
          // Only a video can be marked as showing (or not showing) birds.
          ...(patch.containsBirdVideo !== undefined && isVideo
            ? { containsBirdVideo: patch.containsBirdVideo }
            : {}),
        };
        if (patch.picture !== undefined) {
          if (patch.picture) out.picture = patch.picture.trim().slice(0, 16);
          else delete out.picture;
        }
        if (patch.companion !== undefined && isVideo) {
          if (patch.companion) out.companion = true;
          else delete out.companion;
        }
        if (patch.lessonOf !== undefined && isVideo) {
          if (patch.lessonOf) out.lessonOf = patch.lessonOf;
          else delete out.lessonOf;
        }
        if (patch.paused !== undefined) {
          out.paused = patch.paused;
          if (patch.paused && patch.pausedReason) out.pausedReason = patch.pausedReason;
          if (!patch.paused) delete out.pausedReason;
        }
        return out;
      }),
    }));
    return toPublic(next.sounds.find((s) => s.id === id)!);
  }

  async remove(id: string): Promise<string> {
    const r = this.record(id);
    await this.store.update((idx) => ({ sounds: idx.sounds.filter((s) => s.id !== id) }));
    await rm(path.join(this.paths.sounds, r.file), { force: true });
    return r.file;
  }
}

export interface SoundPatch {
  name?: string;
  category?: SoundCategory;
  /** Emoji shown on the phone screen while it plays; '' removes it. */
  picture?: string;
  /** Videos only: false = the owner checked there are no birds in it. */
  containsBirdVideo?: boolean;
  /** Videos only: true = show it with sound at screen time. */
  companion?: boolean;
  /** Videos only: show it during the lessons of this phrase; '' removes it. */
  lessonOf?: string;
  paused?: boolean;
  pausedReason?: string;
}

function toPublic(r: SoundRecord): Sound {
  return {
    id: r.id,
    name: r.name,
    category: r.category,
    durationSec: r.durationSec,
    sizeBytes: r.sizeBytes,
    createdAt: r.createdAt,
    containsBirdVideo: r.containsBirdVideo,
    isVideo: r.mimeType.startsWith('video/'),
    ...(r.picture ? { picture: r.picture } : {}),
    ...(r.sourceUrl ? { sourceUrl: r.sourceUrl } : {}),
    ...(r.companion ? { companion: true } : {}),
    ...(r.lessonOf ? { lessonOf: r.lessonOf } : {}),
    ...(r.paused ? { paused: true, pausedReason: r.pausedReason } : {}),
  };
}

/** Lowercase, strip Vietnamese diacritics and collapse whitespace. */
export function normalize(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}
