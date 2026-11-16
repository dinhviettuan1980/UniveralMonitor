import type { WebSocket } from 'ws';
import type { EventBus } from '../events/bus.js';
import type { Logger } from '../logger.js';
import { AppError, errorMessage } from '../util/errors.js';
import type { WavFormat } from '../stream/wav.js';

/**
 * The BirdMonitor Android app on the phone by the cage connects out to /ws?role=camera
 * and streams the camera and microphone itself: no IP Webcam, no Tailscale, no
 * ADB. The phone only needs Internet; it reconnects on its own after reboots.
 *
 * Phone → server
 *   text   {type:'hello', app, ver, model, android, cameras:['front','back'], torch}
 *   text   {type:'status', level, charging, tempC, screenOn, volume}
 *   text   {type:'audio_format', sampleRate, channels, bits}
 *   text   {type:'camera', open, error?}
 *   binary [1][jpeg]          live frame (only while video is on)
 *   binary [2][s16le pcm]     microphone (only while audio is on)
 *   binary [3][u32 id][jpeg]  answer to {type:'shot'}
 *   binary [4][u32 id][bytes] TCP tunnel data (both directions)
 *   text   {type:'tcp_opened'|'tcp_error'|'tcp_close', id, message?}
 *   text   {type:'lan_scan', id, hosts:[ip…]}
 *   text   {type:'update_status', message}
 * Server → phone
 *   {type:'video', on, size, fps, quality}   {type:'audio', on}
 *   {type:'shot', id}   {type:'camera', facing, zoom}   {type:'focus'}
 *   {type:'update'}   {type:'restart'}    {type:'screen', on}   {type:'volume', percent}
 *   {type:'tcp_open', id, host, port}   {type:'tcp_close', id}
 *   {type:'lan_scan', id, port}   — the phone only reaches its own Wi‑Fi subnet, port 80
 *   (Tapo plugs: the charger and the light are switched from the server through it).
 */
export const FRAME_VIDEO = 1;
export const FRAME_AUDIO = 2;
export const FRAME_SHOT = 3;
export const FRAME_TCP = 4;

const PING_MS = 20_000;
const SHOT_TIMEOUT_MS = 12_000;

export interface PhoneHello {
  app?: string;
  ver?: string;
  model?: string;
  android?: string;
  cameras?: string[];
  torch?: boolean;
  versionCode?: number;
  rooted?: boolean;
}

export interface PhoneStatus {
  level?: number;
  charging?: boolean;
  tempC?: number;
  screenOn?: boolean;
  volume?: number;
  at: number;
}

export interface PhoneVideoConfig {
  size: string;
  fps: number;
  quality: number;
}

interface Conn {
  socket: WebSocket;
  connectedAt: number;
  alive: boolean;
  hello: PhoneHello;
}

export interface TcpChannel {
  write(data: Buffer): void;
  close(): void;
}

interface TcpPending {
  onData: (data: Buffer) => void;
  onClose: (err?: Error) => void;
  opened?: (err?: Error) => void;
}

type FrameListener = (frame: Buffer) => void;
type AudioListener = (chunk: { format: WavFormat } | { pcm: Buffer }) => void;

export class PhoneLink {
  private conn: Conn | undefined;
  private pingTimer: NodeJS.Timeout | undefined;
  private readonly videoListeners = new Set<FrameListener>();
  private readonly audioListeners = new Set<AudioListener>();
  private readonly dropListeners = new Set<() => void>();
  private readonly shots = new Map<number, (jpeg?: Buffer, err?: Error) => void>();
  private shotSeq = 0;
  private readonly tcp = new Map<number, TcpPending>();
  private readonly scans = new Map<number, (hosts?: string[], err?: Error) => void>();
  private tcpSeq = 0;
  private format: WavFormat | undefined;
  private lastStatus: PhoneStatus | undefined;
  private cameraError: string | undefined;
  private lastMediaAt = 0;
  /** Shots in a row that got no picture back (timeouts): the camera may be stuck while the mic still streams. */
  private missedShots = 0;
  private video: PhoneVideoConfig;
  private lens: { facing: 'front' | 'back'; zoom: number };

  constructor(
    private readonly bus: EventBus,
    private readonly log: Logger,
    defaults: { video: PhoneVideoConfig; facing: 'front' | 'back'; zoom: number },
    /** Every battery reading (charger-unplugged / low-battery alerts). */
    private readonly onStatus?: (s: PhoneStatus) => void,
  ) {
    this.video = defaults.video;
    this.lens = { facing: defaults.facing, zoom: defaults.zoom };
  }

  /** The app says how an update asked for from the web is going. */
  onUpdateStatus: ((message: string) => void) | undefined;

  get connected(): boolean {
    return this.conn !== undefined;
  }

  get info(): (PhoneHello & { connectedAt: string }) | undefined {
    return (
      this.conn && {
        ...this.conn.hello,
        connectedAt: new Date(this.conn.connectedAt).toISOString(),
      }
    );
  }

  get status(): PhoneStatus | undefined {
    return this.lastStatus;
  }

  /** Camera could not be opened on the phone (busy, permission, ...). */
  get lastCameraError(): string | undefined {
    return this.cameraError;
  }

  /** Shots in a row the phone did not answer; reset by any picture. */
  get consecutiveMissedShots(): number {
    return this.missedShots;
  }

  /** Last time a frame or audio chunk arrived (ms epoch, 0 = never). */
  get lastMediaReceivedAt(): number {
    return this.lastMediaAt;
  }

  get audioFormat(): WavFormat | undefined {
    return this.format;
  }

  start(): void {
    this.pingTimer = setInterval(() => {
      const c = this.conn;
      if (!c) return;
      if (!c.alive) {
        this.log.warn('app điện thoại không trả lời ping, đóng kết nối');
        c.socket.terminate();
        this.drop(c);
        return;
      }
      c.alive = false;
      c.socket.ping();
    }, PING_MS);
  }

  stop(): void {
    clearInterval(this.pingTimer);
    this.conn?.socket.close(1001, 'server shutting down');
    if (this.conn) this.drop(this.conn);
  }

  accept(socket: WebSocket): void {
    // One phone: a new connection (the app reconnected) replaces the old one.
    if (this.conn) {
      this.conn.socket.close(4000, 'replaced');
      this.drop(this.conn);
    }
    const conn: Conn = { socket, connectedAt: Date.now(), alive: true, hello: {} };
    this.conn = conn;
    this.cameraError = undefined;
    socket.on('pong', () => (conn.alive = true));
    socket.on('message', (raw, isBinary) => {
      conn.alive = true;
      if (this.conn !== conn) return;
      if (isBinary) this.onBinary(toBuffer(raw));
      else this.onText(conn, String(raw));
    });
    socket.on('close', () => this.drop(conn));
    socket.on('error', () => this.drop(conn));
    this.log.info('app camera trên điện thoại đã kết nối');
    // Re-send what is wanted right now: the hubs may already be waiting.
    this.send({ type: 'camera', ...this.lens });
    if (this.videoListeners.size) this.send({ type: 'video', on: true, ...this.video });
    if (this.audioListeners.size) this.send({ type: 'audio', on: true });
    this.bus.emit('status.changed', 'phone');
  }

  /** Live frames until the returned function is called; turns the phone camera on/off. */
  onVideo(fn: FrameListener): () => void {
    this.videoListeners.add(fn);
    if (this.videoListeners.size === 1) this.send({ type: 'video', on: true, ...this.video });
    return () => {
      if (this.videoListeners.delete(fn) && this.videoListeners.size === 0)
        this.send({ type: 'video', on: false });
    };
  }

  onAudio(fn: AudioListener): () => void {
    this.audioListeners.add(fn);
    if (this.format) fn({ format: this.format });
    if (this.audioListeners.size === 1) this.send({ type: 'audio', on: true });
    return () => {
      if (this.audioListeners.delete(fn) && this.audioListeners.size === 0)
        this.send({ type: 'audio', on: false });
    };
  }

  /** Called once when the current connection goes away. */
  onDrop(fn: () => void): () => void {
    this.dropListeners.add(fn);
    return () => this.dropListeners.delete(fn);
  }

  setVideo(cfg: Partial<PhoneVideoConfig>): void {
    this.video = { ...this.video, ...cfg };
    if (this.videoListeners.size) this.send({ type: 'video', on: true, ...this.video });
  }

  get videoConfig(): PhoneVideoConfig {
    return this.video;
  }

  setLens(lens: Partial<{ facing: 'front' | 'back'; zoom: number }>): void {
    this.lens = { ...this.lens, ...lens };
    this.send({ type: 'camera', ...this.lens });
  }

  focus(): void {
    this.require();
    this.send({ type: 'focus' });
  }

  /** Restart the camera and microphone on the phone (watchdog). */
  restart(): void {
    this.require();
    this.send({ type: 'restart' });
  }

  /** Asks the app to update itself from /api/android/apk. */
  update(): void {
    this.require();
    this.send({ type: 'update' });
  }

  screen(on: boolean): void {
    this.require();
    this.send({ type: 'screen', on });
  }

  volume(percent: number): void {
    this.require();
    this.send({ type: 'volume', percent: Math.round(Math.max(0, Math.min(100, percent))) });
  }

  /** One JPEG, opening the camera for it if nobody is watching. */
  snapshot(timeoutMs = SHOT_TIMEOUT_MS): Promise<Buffer> {
    this.require();
    const id = (this.shotSeq = (this.shotSeq + 1) >>> 0);
    return new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.shots.delete(id);
        this.missedShots++;
        reject(new AppError('CAMERA_TIMEOUT', 'Điện thoại không gửi ảnh kịp', 504));
      }, timeoutMs);
      this.shots.set(id, (jpeg, err) => {
        clearTimeout(timer);
        this.shots.delete(id);
        if (jpeg) resolve(jpeg);
        else reject(err ?? new Error('không có ảnh'));
      });
      this.send({ type: 'shot', id });
    });
  }

  /**
   * TCP connection made by the phone to a host on its home LAN (port 80 only,
   * same subnet: enforced on the phone). Used for the Tapo plugs.
   */
  tcpOpen(
    host: string,
    port: number,
    handlers: { onData: (data: Buffer) => void; onClose: (err?: Error) => void },
    timeoutMs = 8000,
  ): Promise<TcpChannel> {
    // Rejects instead of throwing: the LAN tunnel calls this from a socket
    // callback, where a synchronous throw would crash the whole server.
    try {
      this.require();
    } catch (err) {
      return Promise.reject(err);
    }
    const id = (this.tcpSeq = (this.tcpSeq + 1) >>> 0);
    const head = Buffer.alloc(5);
    head[0] = FRAME_TCP;
    head.writeUInt32BE(id, 1);
    const channel: TcpChannel = {
      write: (data) => {
        const c = this.conn;
        if (c && this.tcp.has(id)) c.socket.send(Buffer.concat([head, data]));
      },
      close: () => {
        if (this.tcp.delete(id)) this.send({ type: 'tcp_close', id });
      },
    };
    return new Promise<TcpChannel>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.tcp.delete(id);
        this.send({ type: 'tcp_close', id });
        reject(new Error(`điện thoại không mở được kết nối tới ${host}:${port}`));
      }, timeoutMs);
      this.tcp.set(id, {
        ...handlers,
        opened: (err) => {
          clearTimeout(timer);
          if (err) {
            this.tcp.delete(id);
            reject(err);
          } else resolve(channel);
        },
      });
      this.send({ type: 'tcp_open', id, host, port });
    });
  }

  /** Hosts on the phone's Wi‑Fi subnet with the port open (finding the Tapo plugs). */
  lanScan(port = 80, timeoutMs = 60_000): Promise<string[]> {
    this.require();
    const id = (this.tcpSeq = (this.tcpSeq + 1) >>> 0);
    return new Promise<string[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.scans.delete(id);
        reject(new Error('điện thoại dò mạng nhà quá lâu'));
      }, timeoutMs);
      this.scans.set(id, (hosts, err) => {
        clearTimeout(timer);
        this.scans.delete(id);
        if (hosts) resolve(hosts);
        else reject(err ?? new Error('dò mạng lỗi'));
      });
      this.send({ type: 'lan_scan', id, port });
    });
  }

  private require(): void {
    if (!this.conn) {
      throw new AppError('PHONE_OFFLINE', 'App trên điện thoại chưa kết nối tới server', 503);
    }
  }

  private onBinary(buf: Buffer): void {
    if (buf.length < 2) return;
    const kind = buf[0];
    if (kind === FRAME_TCP) {
      if (buf.length > 5) this.tcp.get(buf.readUInt32BE(1))?.onData(buf.subarray(5));
      return;
    }
    this.lastMediaAt = Date.now();
    if (kind === FRAME_VIDEO) {
      const jpeg = buf.subarray(1);
      if (!isJpeg(jpeg)) return;
      this.missedShots = 0;
      for (const fn of this.videoListeners) fn(jpeg);
    } else if (kind === FRAME_AUDIO) {
      if (!this.format) return;
      const align = this.format.blockAlign;
      const pcm = buf.subarray(1, 1 + (buf.length - 1 - ((buf.length - 1) % align)));
      if (pcm.length) for (const fn of this.audioListeners) fn({ pcm });
    } else if (kind === FRAME_SHOT && buf.length > 5) {
      const id = buf.readUInt32BE(1);
      const jpeg = buf.subarray(5);
      this.missedShots = 0;
      this.shots.get(id)?.(isJpeg(jpeg) ? Buffer.from(jpeg) : undefined, new Error('ảnh hỏng'));
    }
  }

  private onText(conn: Conn, text: string): void {
    let msg: { type?: string } & Record<string, unknown>;
    try {
      msg = JSON.parse(text) as typeof msg;
    } catch {
      return;
    }
    switch (msg.type) {
      case 'hello':
        conn.hello = {
          app: str(msg.app),
          ver: str(msg.ver),
          model: str(msg.model),
          android: str(msg.android),
          cameras: Array.isArray(msg.cameras) ? msg.cameras.map(String) : undefined,
          torch: Boolean(msg.torch),
          versionCode: typeof msg.versionCode === 'number' ? msg.versionCode : undefined,
          rooted: typeof msg.rooted === 'boolean' ? msg.rooted : undefined,
        };
        this.log.info(conn.hello, 'app điện thoại chào');
        this.bus.emit('status.changed', 'phone');
        return;
      case 'update_status': {
        const message = str(msg.message);
        if (message) this.onUpdateStatus?.(message);
        return;
      }
      case 'status': {
        const s: PhoneStatus = {
          level: num(msg.level),
          charging: typeof msg.charging === 'boolean' ? msg.charging : undefined,
          tempC: num(msg.tempC),
          screenOn: typeof msg.screenOn === 'boolean' ? msg.screenOn : undefined,
          volume: num(msg.volume),
          at: Date.now(),
        };
        this.lastStatus = s;
        this.onStatus?.(s);
        this.bus.emit('status.changed', 'battery');
        return;
      }
      case 'audio_format': {
        const sampleRate = num(msg.sampleRate);
        const channels = num(msg.channels) ?? 1;
        const bits = num(msg.bits) ?? 16;
        if (!sampleRate || bits !== 16 || channels < 1 || channels > 2) return;
        this.format = {
          audioFormat: 1,
          channels,
          sampleRate,
          bitsPerSample: 16,
          blockAlign: channels * 2,
        };
        for (const fn of this.audioListeners) fn({ format: this.format });
        return;
      }
      case 'camera': {
        const err = msg.open === false && typeof msg.error === 'string' ? msg.error : undefined;
        if (err !== this.cameraError) {
          this.cameraError = err;
          if (err) this.log.warn({ err }, 'điện thoại không mở được camera');
          this.bus.emit('status.changed', 'camera');
        }
        return;
      }
      case 'tcp_opened':
      case 'tcp_error':
      case 'tcp_close': {
        const id = num(msg.id);
        const ch = id === undefined ? undefined : this.tcp.get(id);
        if (!ch || id === undefined) return;
        const err =
          msg.type === 'tcp_opened' ? undefined : new Error(str(msg.message) ?? 'kết nối đóng');
        if (ch.opened) {
          const opened = ch.opened;
          ch.opened = undefined;
          opened(err);
          if (msg.type === 'tcp_opened') return;
        }
        this.tcp.delete(id);
        ch.onClose(msg.type === 'tcp_error' ? err : undefined);
        return;
      }
      case 'lan_scan': {
        const id = num(msg.id);
        if (id === undefined) return;
        const hosts = Array.isArray(msg.hosts) ? msg.hosts.map(String).slice(0, 1024) : undefined;
        this.scans.get(id)?.(hosts, hosts ? undefined : new Error(str(msg.error) ?? 'dò mạng lỗi'));
        return;
      }
      case 'shot_error': {
        const id = num(msg.id);
        if (id !== undefined)
          this.shots.get(id)?.(
            undefined,
            new AppError('CAMERA_ERROR', str(msg.message) ?? 'lỗi camera', 502),
          );
        return;
      }
    }
  }

  private send(msg: { type: string } & Record<string, unknown>): void {
    const c = this.conn;
    if (!c || c.socket.readyState !== c.socket.OPEN) return;
    try {
      c.socket.send(JSON.stringify(msg));
    } catch (err) {
      this.log.warn({ err: errorMessage(err) }, 'gửi tới app điện thoại lỗi');
    }
  }

  private drop(c: Conn): void {
    if (this.conn !== c) return;
    this.conn = undefined;
    this.format = undefined;
    const gone = new Error('điện thoại mất kết nối');
    for (const [, settle] of this.shots) settle(undefined, gone);
    for (const [, settle] of this.scans) settle(undefined, gone);
    for (const [, ch] of this.tcp) {
      if (ch.opened) ch.opened(gone);
      else ch.onClose(gone);
    }
    this.tcp.clear();
    this.log.info('app camera trên điện thoại ngắt kết nối');
    this.bus.emit('status.changed', 'phone');
    for (const fn of [...this.dropListeners]) fn();
  }
}

function toBuffer(raw: Buffer | ArrayBuffer | Buffer[]): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (Array.isArray(raw)) return Buffer.concat(raw);
  return Buffer.from(raw);
}

function isJpeg(b: Buffer): boolean {
  return b.length > 4 && b[0] === 0xff && b[1] === 0xd8;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v.slice(0, 200) : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}
