/**
 * Push-to-talk recorder over MediaRecorder. Requires a secure context (HTTPS or
 * localhost) — browsers refuse getUserMedia on plain HTTP.
 */

export const MIN_RECORDING_MS = 400;

/** Preferred container per browser: Opus/WebM on Chrome/Firefox, AAC/MP4 on Safari. */
export function pickMimeType(isSupported: (t: string) => boolean): string | undefined {
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4;codecs=mp4a.40.2',
    'audio/mp4',
    'audio/ogg;codecs=opus',
  ];
  return candidates.find((t) => isSupported(t));
}

export class PushToTalkRecorder {
  private stream: MediaStream | undefined;
  private recorder: MediaRecorder | undefined;
  private chunks: Blob[] = [];
  private startedAt = 0;
  private analyser: AnalyserNode | undefined;
  private audioCtx: AudioContext | undefined;

  static get available(): boolean {
    return (
      typeof window !== 'undefined' &&
      window.isSecureContext &&
      !!navigator.mediaDevices?.getUserMedia &&
      typeof MediaRecorder !== 'undefined'
    );
  }

  /** Ask for the mic once and keep the stream so later presses start instantly. */
  async prepare(): Promise<void> {
    if (this.stream?.active) return;
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    this.audioCtx = new AudioContext();
    this.analyser = this.audioCtx.createAnalyser();
    this.analyser.fftSize = 512;
    this.audioCtx.createMediaStreamSource(this.stream).connect(this.analyser);
  }

  /** Current input level 0..1 for the ripple animation. */
  level(): number {
    if (!this.analyser) return 0;
    const buf = new Float32Array(this.analyser.fftSize);
    this.analyser.getFloatTimeDomainData(buf);
    let sum = 0;
    for (const v of buf) sum += v * v;
    return Math.min(1, Math.sqrt(sum / buf.length) * 4);
  }

  async start(): Promise<void> {
    await this.prepare();
    await this.audioCtx?.resume();
    const mimeType = pickMimeType((t) => MediaRecorder.isTypeSupported(t));
    this.chunks = [];
    this.recorder = new MediaRecorder(
      this.stream!,
      mimeType ? { mimeType, audioBitsPerSecond: 64_000 } : undefined,
    );
    this.recorder.ondataavailable = (e) => e.data.size && this.chunks.push(e.data);
    this.recorder.start(250);
    this.startedAt = performance.now();
  }

  /** Stop and return the recording, or undefined if it was too short to be intentional. */
  stop(): Promise<Blob | undefined> {
    const rec = this.recorder;
    if (!rec || rec.state === 'inactive') return Promise.resolve(undefined);
    const duration = performance.now() - this.startedAt;
    return new Promise((resolve) => {
      rec.onstop = () => {
        const type = rec.mimeType || this.chunks[0]?.type || 'audio/webm';
        const blob = new Blob(this.chunks, { type: type.split(';')[0] });
        this.recorder = undefined;
        resolve(duration < MIN_RECORDING_MS || blob.size < 512 ? undefined : blob);
      };
      rec.stop();
    });
  }

  cancel(): void {
    if (this.recorder && this.recorder.state !== 'inactive') {
      this.recorder.onstop = null;
      this.recorder.stop();
    }
    this.recorder = undefined;
  }

  release(): void {
    this.cancel();
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = undefined;
    void this.audioCtx?.close();
    this.audioCtx = undefined;
  }
}
