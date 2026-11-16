/**
 * Reads the server's multipart MJPEG stream with fetch() instead of <img>, so the
 * page knows when frames stop arriving and can reconnect. An <img> showing MJPEG
 * just freezes on the last frame with no error when the stream stalls.
 */

const HEADER_END = new Uint8Array([13, 10, 13, 10]); // \r\n\r\n
const decoder = new TextDecoder();

function indexOf(hay: Uint8Array, needle: Uint8Array, from = 0): number {
  outer: for (let i = from; i <= hay.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

/**
 * Incremental multipart parser: feed it chunks, get whole JPEG frames back.
 * Relies on the Content-Length header the server writes for every part.
 */
export class MultipartJpegParser {
  private buf = new Uint8Array(0);

  push(chunk: Uint8Array): Uint8Array[] {
    const merged = new Uint8Array(this.buf.length + chunk.length);
    merged.set(this.buf);
    merged.set(chunk, this.buf.length);
    this.buf = merged;
    const frames: Uint8Array[] = [];
    for (;;) {
      const headerEnd = indexOf(this.buf, HEADER_END);
      if (headerEnd < 0) break;
      const headers = decoder.decode(this.buf.subarray(0, headerEnd));
      const m = /content-length:\s*(\d+)/i.exec(headers);
      if (!m) {
        // Not a part header (garbage before the first boundary): skip it.
        this.buf = this.buf.subarray(headerEnd + 4);
        continue;
      }
      const start = headerEnd + 4;
      const end = start + Number(m[1]);
      if (this.buf.length < end) break;
      frames.push(this.buf.slice(start, end));
      // Skip the trailing \r\n after the JPEG.
      this.buf = this.buf.subarray(Math.min(this.buf.length, end + 2));
    }
    // Do not let a broken stream grow the buffer forever.
    if (this.buf.length > 8 * 1024 * 1024) this.buf = new Uint8Array(0);
    return frames;
  }
}

/** Stream frames until `signal` aborts; resolves when the connection ends. */
export async function readMjpeg(
  url: string,
  onFrame: (jpeg: Blob) => void,
  signal: AbortSignal,
): Promise<void> {
  const res = await fetch(url, { signal, cache: 'no-store' });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  const reader = res.body.getReader();
  const parser = new MultipartJpegParser();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      for (const f of parser.push(value))
        onFrame(new Blob([f as Uint8Array<ArrayBuffer>], { type: 'image/jpeg' }));
    }
  } finally {
    reader.releaseLock();
  }
}
