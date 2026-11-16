/**
 * Incremental parser for multipart/x-mixed-replace MJPEG streams.
 *
 * Splits on the multipart boundary when known; otherwise (or if a server lies
 * about its boundary) falls back to JPEG SOI/EOI markers. Buffer growth is
 * bounded: a frame larger than maxFrameBytes discards the buffer and resyncs.
 */
export class MjpegParser {
  private buf: Buffer = Buffer.alloc(0);
  private readonly delimiter: Buffer | undefined;

  constructor(
    boundary: string | undefined,
    private readonly onFrame: (jpeg: Buffer) => void,
    private readonly maxFrameBytes = 8 * 1024 * 1024,
  ) {
    const b = boundary?.replace(/^--/, '');
    this.delimiter = b ? Buffer.from(`--${b}`) : undefined;
  }

  static boundaryFromContentType(contentType: string | null | undefined): string | undefined {
    if (!contentType) return undefined;
    const m = /boundary="?([^";]+)"?/i.exec(contentType);
    return m?.[1]?.trim();
  }

  push(chunk: Buffer): void {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    if (this.delimiter) this.drainByBoundary(this.delimiter);
    else this.drainByMarkers();
    if (this.buf.length > this.maxFrameBytes) this.buf = Buffer.alloc(0);
  }

  private drainByBoundary(delim: Buffer): void {
    for (;;) {
      const start = this.buf.indexOf(delim);
      if (start < 0) return;
      const next = this.buf.indexOf(delim, start + delim.length);
      if (next < 0) {
        if (start > 0) this.buf = this.buf.subarray(start);
        return;
      }
      this.emitPart(this.buf.subarray(start + delim.length, next));
      this.buf = this.buf.subarray(next);
    }
  }

  private emitPart(part: Buffer): void {
    const headerEnd = part.indexOf('\r\n\r\n');
    const body = headerEnd >= 0 ? part.subarray(headerEnd + 4) : part;
    const soi = body.indexOf(SOI);
    const eoi = body.lastIndexOf(EOI);
    if (soi >= 0 && eoi > soi) this.onFrame(Buffer.from(body.subarray(soi, eoi + 2)));
  }

  private drainByMarkers(): void {
    for (;;) {
      const soi = this.buf.indexOf(SOI);
      if (soi < 0) {
        this.buf = Buffer.alloc(0);
        return;
      }
      const eoi = this.buf.indexOf(EOI, soi + 2);
      if (eoi < 0) {
        if (soi > 0) this.buf = this.buf.subarray(soi);
        return;
      }
      this.onFrame(Buffer.from(this.buf.subarray(soi, eoi + 2)));
      this.buf = this.buf.subarray(eoi + 2);
    }
  }
}

const SOI = Buffer.from([0xff, 0xd8]);
const EOI = Buffer.from([0xff, 0xd9]);
