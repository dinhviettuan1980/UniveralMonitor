import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { runFfmpeg, type FfmpegBins } from '../capture/ffmpeg.js';
import {
  analyzeWhistles,
  templateFrom,
  wavPitchFrames,
  type MelodyTemplate,
  type WhistleAnalysis,
} from '../detect/whistle.js';
import type { Logger } from '../logger.js';
import type { DataPaths } from '../storage/paths.js';
import type { SoundLibrary } from '../talkback/sound-library.js';
import { errorMessage } from '../util/errors.js';

/**
 * Pitch contours of the library's whistles ("Huýt sáo" category), decoded once
 * per sound and cached, so recordings of the bird can be compared with them.
 */
export class MelodyLibrary {
  private readonly cache = new Map<string, MelodyTemplate | null>();

  constructor(
    private readonly o: { library: SoundLibrary; bins: FfmpegBins; paths: DataPaths; log: Logger },
  ) {}

  async templates(): Promise<MelodyTemplate[]> {
    const sounds = this.o.library
      .list()
      .filter((s) => s.category === 'whistle' && !s.containsBirdVideo);
    const out: MelodyTemplate[] = [];
    for (const s of sounds) {
      if (!this.cache.has(s.id)) {
        const t = await this.decode(s.id, s.name);
        // A failed decode is retried next time; a sound without a whistle is remembered.
        if (t !== undefined) this.cache.set(s.id, t);
      }
      const t = this.cache.get(s.id);
      // Renames apply without decoding again.
      if (t) out.push({ ...t, name: s.name });
    }
    return out;
  }

  /** Compare a WAV recording with the library whistles. */
  async analyzeWav(wav: Buffer, skipSec = 0): Promise<WhistleAnalysis> {
    const { frames, frameSec } = wavPitchFrames(wav, skipSec);
    return analyzeWhistles(frames, frameSec, await this.templates());
  }

  private async decode(id: string, name: string): Promise<MelodyTemplate | null | undefined> {
    const out = path.join(this.o.paths.tmp, `melody-${id}.wav`);
    try {
      const { file } = this.o.library.filePath(id);
      await runFfmpeg(this.o.bins, ['-i', file, '-ac', '1', '-ar', '44100', out], 30_000);
      return templateFrom(id, name, wavPitchFrames(await readFile(out)).frames) ?? null;
    } catch (err) {
      this.o.log.warn({ err: errorMessage(err), id }, 'không đọc được giai điệu mẫu');
      return undefined;
    } finally {
      await rm(out, { force: true });
    }
  }
}
