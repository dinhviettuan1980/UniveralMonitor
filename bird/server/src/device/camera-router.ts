import { AppError } from '../util/errors.js';
import { snapZoom, type IpWebcamCapabilities, type IpWebcamClient } from './ipwebcam-client.js';
import type { PhoneLink } from './phone-link.js';

const MEDIA_STALE_MS = 90_000;
/** Unanswered snapshots in a row before the watchdog treats the camera as stuck. */
const MISSED_SHOTS_STUCK = 2;

/**
 * One camera for the rest of the server. The BirdMonitor Android app (PhoneLink) is used
 * whenever it is connected; IP Webcam over Tailscale only as the old fallback,
 * and not at all when ANDROID_HOST is not set.
 */
export class CameraRouter {
  constructor(
    readonly phone: PhoneLink,
    private readonly ipcam?: IpWebcamClient,
  ) {}

  /** Media comes from the phone app (or would, once it connects). */
  get viaPhone(): boolean {
    return this.phone.connected || !this.ipcam;
  }

  /** IP Webcam is configured (ANDROID_HOST set). */
  get hasIpWebcam(): boolean {
    return this.ipcam !== undefined;
  }

  get ipWebcam(): IpWebcamClient {
    if (!this.ipcam)
      throw new AppError('NO_IPWEBCAM', 'Không dùng IP Webcam (ANDROID_HOST trống)', 503);
    return this.ipcam;
  }

  get rtspUrl(): string {
    return this.ipWebcam.rtspUrl;
  }
  get ffmpegVideoUrl(): string {
    return this.ipWebcam.ffmpegVideoUrl;
  }
  get ffmpegAudioUrl(): string {
    return this.ipWebcam.ffmpegAudioUrl;
  }

  async snapshot(opts: { autofocus?: boolean; timeoutMs?: number } = {}): Promise<Buffer> {
    if (this.viaPhone) return this.phone.snapshot(opts.timeoutMs);
    return this.ipWebcam.snapshot(opts);
  }

  /** Health probe for the watchdog: throws when the camera cannot deliver. */
  async probe(timeoutMs = 5000): Promise<void> {
    if (!this.viaPhone) {
      await this.ipWebcam.status(timeoutMs);
      return;
    }
    if (!this.phone.connected) {
      throw new AppError('PHONE_OFFLINE', 'App BirdMonitor trên điện thoại chưa kết nối', 503);
    }
    const err = this.phone.lastCameraError;
    if (err) throw new AppError('CAMERA_ERROR', `Điện thoại không mở được camera: ${err}`, 502);
    // The microphone keeps streaming even when the camera is stuck, so sound
    // alone does not prove the camera works: unanswered shots do.
    const missed = this.phone.consecutiveMissedShots;
    if (missed >= MISSED_SHOTS_STUCK) {
      throw new AppError('CAMERA_STUCK', `Điện thoại không trả ảnh ${missed} lần liền (camera treo)`, 504);
    }
    // The microphone streams all the time (sound detection): silence means stuck.
    const since = Date.parse(this.phone.info?.connectedAt ?? '') || Date.now();
    const last = Math.max(this.phone.lastMediaReceivedAt, since);
    if (Date.now() - last > MEDIA_STALE_MS) {
      throw new AppError('PHONE_SILENT', 'Điện thoại kết nối nhưng không gửi tiếng/hình', 502);
    }
  }

  async capabilities(): Promise<IpWebcamCapabilities | undefined> {
    return this.viaPhone ? undefined : this.ipWebcam.capabilities();
  }

  // Settings go to the phone even while it is offline: it gets them on connect.
  async switchCamera(facing: 'front' | 'back'): Promise<void> {
    this.phone.setLens({ facing });
    if (!this.viaPhone) await this.ipWebcam.switchCamera(facing);
  }

  async setZoom(zoom: number): Promise<number> {
    const z = snapZoom(zoom);
    this.phone.setLens({ zoom: z });
    if (!this.viaPhone) return this.ipWebcam.setZoom(z);
    return z;
  }

  async focus(): Promise<void> {
    if (this.viaPhone) this.phone.focus();
    else await this.ipWebcam.focus();
  }

  async setResolution(resolution: string): Promise<void> {
    this.phone.setVideo({ size: resolution });
    if (!this.viaPhone) await this.ipWebcam.setResolution(resolution);
  }

  async postAudioIn(
    body: Buffer | ReadableStream<Uint8Array>,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.ipWebcam.postAudioIn(body, signal);
  }
}
