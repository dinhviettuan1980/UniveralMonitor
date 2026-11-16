import { writeFile } from 'node:fs/promises';
import type { AudioHub } from './audio-hub.js';
import { streamingWavHeader, type WavFormat } from './wav.js';

/**
 * Record N seconds from the shared audio upstream into a WAV file, without
 * opening another connection to the phone.
 */
export function recordFromHub(
  hub: AudioHub,
  seconds: number,
  file: string,
  timeoutMs = (seconds + 15) * 1000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let format: WavFormat | undefined = hub.format;
    const chunks: Buffer[] = [];
    let bytes = 0;
    let target = 0;
    let finished = false;
    let unsubscribe: () => void = () => undefined;

    const finish = (err?: Error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      unsubscribe();
      if (err) return reject(err);
      if (!format || bytes === 0)
        return reject(new Error('Không nhận được âm thanh từ điện thoại'));
      const pcm = Buffer.concat(chunks);
      const header = streamingWavHeader(format);
      // Proper sizes for a finite file.
      header.writeUInt32LE(36 + pcm.length, 4);
      header.writeUInt32LE(pcm.length, 40);
      writeFile(file, Buffer.concat([header, pcm])).then(() => resolve(file), reject);
    };

    const timer = setTimeout(() => {
      if (bytes > 0) finish();
      else finish(new Error('Hết thời gian chờ âm thanh từ điện thoại'));
    }, timeoutMs);

    unsubscribe = hub.subscribe({
      deliver: (c) => {
        if (finished) return;
        if (c.kind === 'header') {
          format = c.format;
          return;
        }
        if (!format) return;
        target ||= Math.round(format.sampleRate * format.blockAlign * seconds);
        const need = target - bytes;
        const piece = c.data.length > need ? c.data.subarray(0, need) : c.data;
        chunks.push(Buffer.from(piece));
        bytes += piece.length;
        if (bytes >= target) finish();
      },
      close: (reason) => finish(new Error(reason ?? 'audio stream closed')),
    });
  });
}
