import { AppError } from '../util/errors.js';

/**
 * HTTP client for the IP Webcam app (com.pas.webcam).
 *
 * Endpoints verified against the Home Assistant client library
 * (home-assistant-libs/pydroid-ipcam) and community documentation:
 *   GET /shot.jpg                       current frame
 *   GET /photoaf.jpg                    autofocus then capture
 *   GET /status.json?show_avail=1       current values (curvals) + available values (avail)
 *   GET /sensors.json                   sensor data
 *   GET /settings/<key>?set=<value>     change a setting (ffc, quality, video_size, night_vision, ...)
 *   GET /focus | /nofocus               trigger / release autofocus
 *   GET /enabletorch | /disabletorch
 *   GET /video                          MJPEG stream (multipart/x-mixed-replace)
 *   GET /audio.wav | /audio.opus | /audio.aac
 *   rtsp://host:port/h264_aac.sdp       RTSP (also h264_ulaw / h264_pcm / h264_opus)
 *   POST /audioin.wav                   UNDOCUMENTED: play posted WAV on the phone speaker
 *                                       (used by tinyCam two-way audio; verify on device)
 */

export interface IpWebcamStatus {
  video_connections?: number;
  audio_connections?: number;
  curvals?: Record<string, string>;
  avail?: Record<string, string[]>;
  [key: string]: unknown;
}

export interface IpWebcamCapabilities {
  currentResolution?: string;
  resolutions: string[];
  hasFrontCamera: boolean;
  frontCameraActive: boolean;
  hasTorch: boolean;
  qualityRange?: string;
}

export interface IpWebcamClientOptions {
  host: string;
  port: number;
  username?: string;
  password?: string;
  rtspPath: string;
  timeoutMs?: number;
}

export class IpWebcamClient {
  readonly baseUrl: string;
  private readonly authHeader: string | undefined;
  private readonly timeoutMs: number;

  constructor(private readonly opts: IpWebcamClientOptions) {
    this.baseUrl = `http://${opts.host}:${opts.port}`;
    this.authHeader =
      opts.username && opts.password
        ? `Basic ${Buffer.from(`${opts.username}:${opts.password}`).toString('base64')}`
        : undefined;
    this.timeoutMs = opts.timeoutMs ?? 8000;
  }

  get headers(): Record<string, string> {
    return this.authHeader ? { authorization: this.authHeader } : {};
  }

  /** URL for ffmpeg inputs; credentials embedded because ffmpeg cannot take headers for RTSP. */
  private urlWithCredentials(scheme: 'http' | 'rtsp', pathName: string): string {
    const creds =
      this.opts.username && this.opts.password
        ? `${encodeURIComponent(this.opts.username)}:${encodeURIComponent(this.opts.password)}@`
        : '';
    return `${scheme}://${creds}${this.opts.host}:${this.opts.port}${pathName}`;
  }

  get videoUrl(): string {
    return `${this.baseUrl}/video`;
  }
  get audioWavUrl(): string {
    return `${this.baseUrl}/audio.wav`;
  }
  get ffmpegAudioUrl(): string {
    return this.urlWithCredentials('http', '/audio.wav');
  }
  get ffmpegVideoUrl(): string {
    return this.urlWithCredentials('http', '/video');
  }
  get rtspUrl(): string {
    return this.urlWithCredentials('rtsp', `/${this.opts.rtspPath}`);
  }
  get audioInUrl(): string {
    return `${this.baseUrl}/audioin.wav`;
  }

  async snapshot(opts: { autofocus?: boolean; timeoutMs?: number } = {}): Promise<Buffer> {
    const res = await this.request(opts.autofocus ? '/photoaf.jpg' : '/shot.jpg', {
      timeoutMs: opts.timeoutMs ?? (opts.autofocus ? 15_000 : this.timeoutMs),
    });
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
      throw new AppError('CAMERA_BAD_FRAME', 'IP Webcam trả về ảnh không hợp lệ', 502);
    }
    return buf;
  }

  async status(timeoutMs = this.timeoutMs): Promise<IpWebcamStatus> {
    const res = await this.request('/status.json?show_avail=1', { timeoutMs });
    return (await res.json()) as IpWebcamStatus;
  }

  async capabilities(): Promise<IpWebcamCapabilities> {
    return IpWebcamClient.parseCapabilities(await this.status());
  }

  static parseCapabilities(status: IpWebcamStatus): IpWebcamCapabilities {
    const cur = status.curvals ?? {};
    const avail = status.avail ?? {};
    const ffcAvail = avail.ffc ?? [];
    return {
      currentResolution: cur.video_size,
      resolutions: avail.video_size ?? [],
      hasFrontCamera: ffcAvail.includes('on'),
      frontCameraActive: cur.ffc === 'on',
      hasTorch: 'torch' in cur || (avail.torch?.length ?? 0) > 0,
      qualityRange: cur.quality,
    };
  }

  async setSetting(key: string, value: string | number | boolean): Promise<void> {
    if (!/^[a-z0-9_]+$/i.test(key)) throw new Error(`Invalid IP Webcam setting key: ${key}`);
    const v = typeof value === 'boolean' ? (value ? 'on' : 'off') : String(value);
    await this.request(`/settings/${key}?set=${encodeURIComponent(v)}`);
  }

  async focus(): Promise<void> {
    await this.request('/focus');
  }

  async setQuality(percent: number): Promise<void> {
    await this.setSetting('quality', Math.round(Math.min(100, Math.max(1, percent))));
  }

  async setResolution(resolution: string): Promise<void> {
    await this.setSetting('video_size', resolution);
  }

  /** Zoom 100 (1x) … 800 (8x); IP Webcam accepts steps of 7 from 100. */
  async setZoom(zoom: number): Promise<number> {
    const z = snapZoom(zoom);
    await this.setSetting('zoom', z);
    return z;
  }

  async switchCamera(facing: 'front' | 'back'): Promise<void> {
    await this.setSetting('ffc', facing === 'front');
  }

  async torch(on: boolean): Promise<void> {
    await this.request(on ? '/enabletorch' : '/disabletorch');
  }

  /** Open the MJPEG stream; caller owns the response body. */
  async openVideo(signal: AbortSignal): Promise<Response> {
    return this.request('/video', { signal, timeoutMs: 0 });
  }

  async openAudio(signal: AbortSignal): Promise<Response> {
    return this.request('/audio.wav', { signal, timeoutMs: 0 });
  }

  /** POST a complete WAV file to the undocumented speaker endpoint. */
  async postAudioIn(
    body: Buffer | ReadableStream<Uint8Array>,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.request('/audioin.wav', {
      method: 'POST',
      body,
      signal,
      timeoutMs: 0,
      contentType: 'audio/wav',
    });
  }

  private async request(
    pathName: string,
    opts: {
      timeoutMs?: number;
      signal?: AbortSignal;
      method?: 'GET' | 'POST';
      body?: Buffer | ReadableStream<Uint8Array>;
      contentType?: string;
    } = {},
  ): Promise<Response> {
    const timeoutMs = opts.timeoutMs ?? this.timeoutMs;
    const signals: AbortSignal[] = [];
    if (timeoutMs > 0) signals.push(AbortSignal.timeout(timeoutMs));
    if (opts.signal) signals.push(opts.signal);
    const headers: Record<string, string> = { ...this.headers };
    if (opts.contentType) headers['content-type'] = opts.contentType;
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${pathName}`, {
        method: opts.method ?? 'GET',
        headers,
        body: opts.body as RequestInit['body'],
        signal: signals.length ? AbortSignal.any(signals) : undefined,
        // Required by undici when streaming a request body.
        ...(opts.body && !(opts.body instanceof Buffer) ? { duplex: 'half' } : {}),
      } as RequestInit);
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      throw new AppError(
        'CAMERA_UNREACHABLE',
        `Không kết nối được IP Webcam (${pathName}): ${(err as Error).message}`,
        502,
        undefined,
        { cause: err },
      );
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new AppError(
        res.status === 401 ? 'CAMERA_AUTH' : 'CAMERA_HTTP_ERROR',
        res.status === 401
          ? 'IP Webcam yêu cầu đăng nhập: kiểm tra IPWEBCAM_USERNAME/PASSWORD'
          : `IP Webcam trả về HTTP ${res.status} cho ${pathName}`,
        502,
      );
    }
    return res;
  }
}

/** Nearest zoom value IP Webcam accepts (100, 107, 114 … 800). */
export function snapZoom(zoom: number): number {
  const z = Math.min(800, Math.max(100, zoom));
  return 100 + Math.round((z - 100) / 7) * 7;
}
