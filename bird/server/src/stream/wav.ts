export interface WavFormat {
  audioFormat: number;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  blockAlign: number;
}

export interface WavHeaderParse {
  format: WavFormat;
  /** Offset of the first PCM byte. */
  dataOffset: number;
}

/**
 * Parse a RIFF/WAVE header from the start of a (possibly streaming) buffer.
 * Returns undefined until enough bytes have arrived. Streaming WAVs often carry
 * bogus sizes (0 or 0xFFFFFFFF) — sizes of the data chunk are ignored.
 */
export function parseWavHeader(buf: Buffer): WavHeaderParse | undefined {
  if (buf.length < 12) return undefined;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Không phải luồng WAV (thiếu RIFF/WAVE)');
  }
  let offset = 12;
  let format: WavFormat | undefined;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === 'data') {
      if (!format) throw new Error('WAV thiếu chunk fmt trước data');
      return { format, dataOffset: offset + 8 };
    }
    if (offset + 8 + size > buf.length) return undefined;
    if (id === 'fmt ') {
      format = {
        audioFormat: buf.readUInt16LE(offset + 8),
        channels: buf.readUInt16LE(offset + 10),
        sampleRate: buf.readUInt32LE(offset + 12),
        bitsPerSample: buf.readUInt16LE(offset + 22),
        blockAlign: buf.readUInt16LE(offset + 20),
      };
    }
    offset += 8 + size + (size % 2);
  }
  if (buf.length > 4096) throw new Error('Không tìm thấy chunk data trong 4KB đầu của WAV');
  return undefined;
}

/** Canonical 44-byte header for an endless PCM stream (sizes set to max). */
export function streamingWavHeader(f: WavFormat): Buffer {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'ascii');
  h.writeUInt32LE(0xffffffff, 4);
  h.write('WAVE', 8, 'ascii');
  h.write('fmt ', 12, 'ascii');
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(f.audioFormat, 20);
  h.writeUInt16LE(f.channels, 22);
  h.writeUInt32LE(f.sampleRate, 24);
  h.writeUInt32LE((f.sampleRate * f.channels * f.bitsPerSample) / 8, 28);
  h.writeUInt16LE(f.blockAlign, 32);
  h.writeUInt16LE(f.bitsPerSample, 34);
  h.write('data', 36, 'ascii');
  h.writeUInt32LE(0xffffffff, 40);
  return h;
}
