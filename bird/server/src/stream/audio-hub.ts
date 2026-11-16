import type { CameraRouter } from '../device/camera-router.js';
import { StreamHub, readBody, untilDone, type HubOptions } from './stream-hub.js';
import { parseWavHeader, streamingWavHeader, type WavFormat } from './wav.js';

export type AudioChunk =
  { kind: 'header'; data: Buffer; format: WavFormat } | { kind: 'pcm'; data: Buffer };

const STALL_TIMEOUT_MS = 15_000;

/**
 * Fan-out of IP Webcam's /audio.wav. Normalizes the upstream header so every
 * subscriber (late joiners included) receives a valid streaming WAV header first,
 * followed by block-aligned PCM.
 */
export class AudioHub extends StreamHub<AudioChunk> {
  private header: { data: Buffer; format: WavFormat } | undefined;

  constructor(
    private readonly camera: CameraRouter,
    opts: HubOptions,
  ) {
    super(opts);
  }

  get format(): WavFormat | undefined {
    return this.header?.format;
  }

  protected override primer(): AudioChunk[] {
    return this.header ? [{ kind: 'header', ...this.header }] : [];
  }

  protected async pump(signal: AbortSignal, emit: (c: AudioChunk) => void): Promise<void> {
    if (this.camera.viaPhone) return this.pumpPhone(signal, emit);
    const res = await this.camera.ipWebcam.openAudio(signal);
    let pending: Buffer = Buffer.alloc(0);
    let headerDone = false;
    let blockAlign = 2;
    let stall: NodeJS.Timeout | undefined;
    const local = new AbortController();
    const armStall = () => {
      clearTimeout(stall);
      stall = setTimeout(() => local.abort(new Error('audio upstream stalled')), STALL_TIMEOUT_MS);
    };
    armStall();
    try {
      for await (const chunk of readBody(res, AbortSignal.any([signal, local.signal]))) {
        armStall();
        pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
        if (!headerDone) {
          const parsed = parseWavHeader(pending);
          if (!parsed) continue;
          headerDone = true;
          blockAlign = Math.max(1, parsed.format.blockAlign);
          this.header = { data: streamingWavHeader(parsed.format), format: parsed.format };
          emit({ kind: 'header', ...this.header });
          pending = pending.subarray(parsed.dataOffset);
        }
        const usable = pending.length - (pending.length % blockAlign);
        if (usable > 0) {
          emit({ kind: 'pcm', data: Buffer.from(pending.subarray(0, usable)) });
          pending = pending.subarray(usable);
        }
      }
      if (local.signal.aborted) throw local.signal.reason;
    } finally {
      clearTimeout(stall);
    }
  }

  /** The phone app sends its format once, then raw PCM chunks. */
  private pumpPhone(signal: AbortSignal, emit: (c: AudioChunk) => void): Promise<void> {
    const phone = this.camera.phone;
    if (!phone.connected) return Promise.reject(new Error('app điện thoại chưa kết nối'));
    return untilDone(signal, STALL_TIMEOUT_MS, (feed, fail) => {
      let headerSent = false;
      const offAudio = phone.onAudio((c) => {
        if ('format' in c) {
          this.header = { data: streamingWavHeader(c.format), format: c.format };
          headerSent = true;
          emit({ kind: 'header', ...this.header });
        } else if (headerSent) {
          feed();
          emit({ kind: 'pcm', data: c.pcm });
        }
      });
      const offDrop = phone.onDrop(() => fail(new Error('điện thoại mất kết nối')));
      return () => {
        offAudio();
        offDrop();
      };
    });
  }
}
