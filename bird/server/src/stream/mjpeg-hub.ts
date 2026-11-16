import type { CameraRouter } from '../device/camera-router.js';
import { MjpegParser } from './mjpeg-parser.js';
import { StreamHub, readBody, untilDone, type HubOptions } from './stream-hub.js';

/** Upstream data stall after which the connection is considered dead. */
const STALL_TIMEOUT_MS = 15_000;
/** The phone app opens its camera on demand: the first frame takes a little longer. */
const PHONE_STALL_MS = 20_000;

export class MjpegHub extends StreamHub<Buffer> {
  private latest: { frame: Buffer; at: number } | undefined;

  constructor(
    private readonly camera: CameraRouter,
    opts: HubOptions,
  ) {
    super(opts);
  }

  /** Most recent frame if younger than maxAgeMs (cheap snapshot while someone is watching). */
  latestFrame(maxAgeMs = 2000): Buffer | undefined {
    if (this.latest && Date.now() - this.latest.at <= maxAgeMs) return this.latest.frame;
    return undefined;
  }

  protected override primer(): Buffer[] {
    const f = this.latestFrame(5000);
    return f ? [f] : [];
  }

  protected async pump(signal: AbortSignal, emit: (frame: Buffer) => void): Promise<void> {
    const onFrame = (frame: Buffer) => {
      this.latest = { frame, at: Date.now() };
      emit(frame);
    };
    if (this.camera.viaPhone) return this.pumpPhone(signal, onFrame);
    const res = await this.camera.ipWebcam.openVideo(signal);
    const parser = new MjpegParser(
      MjpegParser.boundaryFromContentType(res.headers.get('content-type')),
      onFrame,
    );
    let stall: NodeJS.Timeout | undefined;
    const local = new AbortController();
    const armStall = () => {
      clearTimeout(stall);
      stall = setTimeout(() => local.abort(new Error('MJPEG upstream stalled')), STALL_TIMEOUT_MS);
    };
    const combined = AbortSignal.any([signal, local.signal]);
    armStall();
    try {
      for await (const chunk of readBody(res, combined)) {
        armStall();
        parser.push(chunk);
      }
      if (local.signal.aborted) throw local.signal.reason;
    } finally {
      clearTimeout(stall);
    }
  }

  private pumpPhone(signal: AbortSignal, onFrame: (frame: Buffer) => void): Promise<void> {
    const phone = this.camera.phone;
    if (!phone.connected) return Promise.reject(new Error('app điện thoại chưa kết nối'));
    return untilDone(signal, PHONE_STALL_MS, (feed, fail) => {
      const offVideo = phone.onVideo((frame) => {
        feed();
        onFrame(frame);
      });
      const offDrop = phone.onDrop(() => fail(new Error('điện thoại mất kết nối')));
      return () => {
        offVideo();
        offDrop();
      };
    });
  }
}

export const MJPEG_BOUNDARY = 'birdmonitorframe';

export function mjpegPartHeader(length: number): Buffer {
  return Buffer.from(
    `--${MJPEG_BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${length}\r\n\r\n`,
  );
}
