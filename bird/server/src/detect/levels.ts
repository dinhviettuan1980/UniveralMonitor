import type { WavFormat } from '../stream/wav.js';

/** dBFS floor used for digital silence. */
export const SILENCE_DB = -100;

export function toDb(linear: number): number {
  return linear > 0 ? Math.max(SILENCE_DB, 20 * Math.log10(linear)) : SILENCE_DB;
}

export interface LevelWindow {
  rmsDb: number;
  peakDb: number;
  /** Window end, epoch ms. */
  at: number;
}

/**
 * Computes RMS/peak in dBFS over fixed windows from interleaved PCM, mixing all
 * channels. Equivalent to ffmpeg's astats RMS_level/Peak_level, computed in-process
 * from the single shared audio upstream instead of opening a second connection.
 */
export class LevelMeter {
  private sumSquares = 0;
  private peak = 0;
  private count = 0;
  private readonly samplesPerWindow: number;
  private readonly bytesPerSample: number;
  private carry: Buffer = Buffer.alloc(0);

  constructor(
    private readonly format: WavFormat,
    windowMs: number,
    private readonly onWindow: (w: LevelWindow) => void,
    private readonly now: () => number = Date.now,
  ) {
    if (format.audioFormat !== 1 || ![8, 16, 32].includes(format.bitsPerSample)) {
      throw new Error(
        `Định dạng PCM không hỗ trợ: format=${format.audioFormat} bits=${format.bitsPerSample}`,
      );
    }
    this.bytesPerSample = format.bitsPerSample / 8;
    this.samplesPerWindow = Math.max(
      1,
      Math.round((format.sampleRate * format.channels * windowMs) / 1000),
    );
  }

  push(pcm: Buffer): void {
    const data = this.carry.length ? Buffer.concat([this.carry, pcm]) : pcm;
    const usable = data.length - (data.length % this.bytesPerSample);
    for (let i = 0; i < usable; i += this.bytesPerSample) {
      const s = this.sample(data, i);
      this.sumSquares += s * s;
      const a = Math.abs(s);
      if (a > this.peak) this.peak = a;
      if (++this.count >= this.samplesPerWindow) this.flush();
    }
    this.carry = Buffer.from(data.subarray(usable));
  }

  private sample(buf: Buffer, i: number): number {
    switch (this.bytesPerSample) {
      case 1:
        return (buf.readUInt8(i) - 128) / 128;
      case 2:
        return buf.readInt16LE(i) / 32768;
      default:
        return buf.readInt32LE(i) / 2147483648;
    }
  }

  private flush(): void {
    const rms = Math.sqrt(this.sumSquares / this.count);
    this.onWindow({ rmsDb: round1(toDb(rms)), peakDb: round1(toDb(this.peak)), at: this.now() });
    this.sumSquares = 0;
    this.peak = 0;
    this.count = 0;
  }
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}
