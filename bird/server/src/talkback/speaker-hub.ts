import { randomUUID } from 'node:crypto';
import type { WebSocket } from 'ws';
import type { EventBus } from '../events/bus.js';
import type { Logger } from '../logger.js';
import type { PowerWatch } from '../device/power-watch.js';
import type { AlertSink } from '../notify/types.js';
import { AppError, errorMessage } from '../util/errors.js';
import type { PlayableMedia, PlaybackSink } from './sinks.js';

/** Extra time after the media's duration before giving up on an 'ended' ack. */
const ACK_GRACE_MS = 8000;
/** The page downloads the whole file before playing (long files drop mid-stream on flaky Wi-Fi). */
const LOAD_GRACE_MS = 90_000;
const FILE_TTL_MS = 10 * 60_000;
const PING_MS = 25_000;
/** Speaker page gone this long = tell the owner (sound to the bird is down). */
export const SPEAKER_GONE_ALERT_MS = 2 * 60_000;

/** Video calls: frames relayed to the page are prefixed with one of these bytes. */
export const CALL_FRAME_JPEG = 1;
export const CALL_FRAME_PCM = 2;
/** Skip video frames while this much is still waiting to go out to the page. */
const CALL_MAX_BUFFERED = 512 * 1024;

type PageMessage =
  | { type: 'hello'; ua?: string; caps?: string[] }
  | { type: 'started'; id: string }
  | { type: 'ended'; id: string }
  | { type: 'error'; id: string; message?: string }
  | { type: 'battery'; level: number; charging: boolean };

interface Speaker {
  socket: WebSocket;
  connectedAt: number;
  alive: boolean;
  /** Features of this page version: 'video', 'picture', 'call'. Old pages send none. */
  caps: Set<string>;
}

/**
 * The speaker page (/speaker, opened in Chrome on the phone by the cage) plays
 * what the server sends over a WebSocket. Unlike ADB it survives phone reboots
 * with one tap, needs no player app and starts faster. It also reports the
 * phone's battery through the browser Battery API.
 */
export class SpeakerHub {
  private readonly speakers = new Set<Speaker>();
  private readonly files = new Map<string, { path: string; type: string; expires: number }>();
  private readonly waiting = new Map<string, (err?: Error) => void>();
  /** Restart the 'ended' deadline once the page reports that playback began. */
  private readonly rearm = new Map<string, () => void>();
  private pingTimer: NodeJS.Timeout | undefined;
  private goneTimer: NodeJS.Timeout | undefined;
  private goneAlerted = false;
  private readonly pageListeners = new Set<() => void>();

  constructor(
    private readonly bus: EventBus,
    private readonly power: PowerWatch,
    private readonly log: Logger,
    private readonly alerts?: AlertSink,
    /** Other route to the speaker (ADB); no alert while it works. */
    private readonly otherRouteUp: () => boolean = () => false,
  ) {}

  get connected(): boolean {
    return this.speakers.size > 0;
  }

  /** Capabilities of the page that gets the next item. */
  get caps(): string[] {
    return [...(this.newest()?.caps ?? [])];
  }

  supports(cap: string): boolean {
    return this.newest()?.caps.has(cap) ?? false;
  }

  /** Called when a page connects, says hello or goes away. */
  onPageChange(listener: () => void): () => void {
    this.pageListeners.add(listener);
    return () => this.pageListeners.delete(listener);
  }

  start(): void {
    this.pingTimer = setInterval(() => {
      for (const s of this.speakers) {
        if (!s.alive) {
          s.socket.terminate();
          this.drop(s);
          continue;
        }
        s.alive = false;
        s.socket.ping();
      }
      const now = Date.now();
      for (const [k, f] of this.files) if (f.expires < now) this.files.delete(k);
    }, PING_MS);
  }

  stop(): void {
    clearInterval(this.pingTimer);
    clearTimeout(this.goneTimer);
    for (const s of this.speakers) s.socket.close(1001, 'server shutting down');
    this.speakers.clear();
  }

  accept(socket: WebSocket): void {
    const speaker: Speaker = { socket, connectedAt: Date.now(), alive: true, caps: new Set() };
    this.speakers.add(speaker);
    clearTimeout(this.goneTimer);
    if (this.goneAlerted) {
      this.goneAlerted = false;
      void this.alerts?.raise({
        type: 'info',
        severity: 'info',
        title: 'Trang Loa đã bật lại',
        body: 'Đã nói được với vẹt từ xa.',
      });
    }
    this.log.info({ speakers: this.speakers.size }, 'trang Loa đã kết nối');
    this.bus.emit('status.changed', 'speaker');
    socket.on('pong', () => (speaker.alive = true));
    socket.on('message', (raw) => {
      speaker.alive = true;
      let msg: PageMessage;
      try {
        msg = JSON.parse(String(raw)) as PageMessage;
      } catch {
        return;
      }
      if (msg.type === 'hello') {
        speaker.caps = new Set(Array.isArray(msg.caps) ? msg.caps.map(String) : []);
        this.bus.emit('status.changed', 'speaker');
        for (const l of this.pageListeners) l();
      } else if (msg.type === 'started') this.rearm.get(msg.id)?.();
      else if (msg.type === 'ended') this.settle(msg.id);
      else if (msg.type === 'error') {
        this.log.warn({ id: msg.id, err: msg.message }, 'điện thoại báo không phát được');
        this.settle(msg.id, new Error(msg.message ?? 'điện thoại không phát được'));
      } else if (msg.type === 'battery' && Number.isFinite(msg.level)) {
        this.power.feed({
          level: Math.round(msg.level),
          charging: Boolean(msg.charging),
          at: Date.now(),
        });
        this.bus.emit('status.changed', 'battery');
      }
    });
    socket.on('close', () => this.drop(speaker));
    socket.on('error', () => this.drop(speaker));
  }

  /** File handed to the page: GET /api/speaker/file/:token. */
  file(token: string): { path: string; type: string } | undefined {
    const f = this.files.get(token);
    return f && f.expires >= Date.now() ? f : undefined;
  }

  async play(media: PlayableMedia, volumePercent: number, signal: AbortSignal): Promise<void> {
    const speaker = this.newest();
    if (!speaker) throw new AppError('NO_SPEAKER', 'Trang Loa trên điện thoại chưa mở', 503);
    const id = randomUUID();
    const token = randomUUID();
    this.files.set(token, {
      path: media.file,
      type: media.mimeType,
      expires: Date.now() + FILE_TTL_MS,
    });
    let timer: NodeJS.Timeout | undefined;
    const arm = (extraMs: number) => {
      clearTimeout(timer);
      timer = setTimeout(
        () => this.settle(id, new Error('điện thoại không phản hồi')),
        media.durationSec * 1000 + ACK_GRACE_MS + extraMs * (media.isVideo ? 2 : 1),
      );
    };
    const sentAt = Date.now();
    const done = new Promise<void>((resolve, reject) => {
      arm(LOAD_GRACE_MS);
      this.rearm.set(id, () => {
        this.log.info(
          { id, video: media.isVideo === true, waitMs: Date.now() - sentAt },
          'điện thoại bắt đầu phát',
        );
        arm(0);
        media.onStarted?.();
      });
      this.waiting.set(id, (err) => {
        clearTimeout(timer);
        this.rearm.delete(id);
        if (err) reject(err);
        else resolve();
      });
    });
    const onAbort = () => {
      this.send(speaker, { type: 'stop', id });
      this.settle(id, signal.reason instanceof Error ? signal.reason : new Error('stopped'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      this.send(speaker, {
        type: 'play',
        id,
        url: `/api/speaker/file/${token}`,
        volume: media.muted ? 0 : Math.max(0, Math.min(100, volumePercent)) / 100,
        ...(media.isVideo ? { kind: 'video' } : {}),
        ...(media.picture && !media.isVideo ? { picture: media.picture } : {}),
      });
      await done;
    } finally {
      signal.removeEventListener('abort', onAbort);
      this.files.delete(token);
    }
  }

  stopAll(): void {
    for (const s of this.speakers) this.send(s, { type: 'stop' });
  }

  /** Video call starts: the page shows the owner's frames and plays their voice. */
  callStart(opts: { volume: number; video: boolean }): boolean {
    const s = this.newest();
    if (!s?.caps.has('call')) return false;
    this.send(s, { type: 'call', on: true, volume: opts.volume, video: opts.video });
    return true;
  }

  callEnd(): void {
    for (const s of this.speakers) this.send(s, { type: 'call', on: false });
  }

  /** One frame from the caller (first byte CALL_FRAME_JPEG / CALL_FRAME_PCM), sent as-is. */
  callFrame(frame: Buffer): void {
    const s = this.newest();
    if (!s || s.socket.readyState !== s.socket.OPEN) return;
    // A slow link drops pictures, never the voice.
    if (frame[0] === CALL_FRAME_JPEG && s.socket.bufferedAmount > CALL_MAX_BUFFERED) return;
    s.socket.send(frame, { binary: true });
  }

  private newest(): Speaker | undefined {
    let best: Speaker | undefined;
    for (const s of this.speakers) if (!best || s.connectedAt > best.connectedAt) best = s;
    return best;
  }

  private send(s: Speaker, msg: unknown): void {
    try {
      s.socket.send(JSON.stringify(msg));
    } catch (err) {
      this.log.warn({ err: errorMessage(err) }, 'gửi tới trang Loa lỗi');
    }
  }

  private settle(id: string, err?: Error): void {
    const fn = this.waiting.get(id);
    if (!fn) return;
    this.waiting.delete(id);
    fn(err);
  }

  private drop(s: Speaker): void {
    if (this.speakers.delete(s)) {
      this.log.info({ speakers: this.speakers.size }, 'trang Loa ngắt kết nối');
      this.bus.emit('status.changed', 'speaker');
      for (const l of this.pageListeners) l();
      if (this.speakers.size === 0) {
        clearTimeout(this.goneTimer);
        this.goneTimer = setTimeout(() => {
          if (this.speakers.size > 0 || this.goneAlerted || this.otherRouteUp()) return;
          this.goneAlerted = true;
          void this.alerts?.raise({
            type: 'info',
            severity: 'warning',
            title: 'Loa trên điện thoại đã ngắt kết nối',
            body: 'Hiện không nói được với vẹt từ xa (ADB cũng đang mất). Khi về nhà: kiểm tra app BirdMonitor trên điện thoại cạnh lồng còn chạy không.',
            important: true,
          });
        }, SPEAKER_GONE_ALERT_MS);
      }
    }
  }
}

/** PlaybackSink over the speaker page. */
export class SpeakerSink implements PlaybackSink {
  readonly name = 'speaker';
  constructor(private readonly hub: SpeakerHub) {}
  /** Pages from November 2026 on show video full screen. */
  get supportsVideo(): boolean {
    return this.hub.supports('video');
  }
  play(media: PlayableMedia, volumePercent: number, signal: AbortSignal): Promise<void> {
    return this.hub.play(media, volumePercent, signal);
  }
  async stop(): Promise<void> {
    this.hub.stopAll();
  }
}

/**
 * Picks the route to the phone's speaker for each item: the speaker page when
 * it is open (no ADB, no player app), else ADB. Video goes to the page only when
 * it can show it (newer page versions).
 */
export class AutoSink implements PlaybackSink {
  private active: PlaybackSink | undefined;

  constructor(
    private readonly speaker: SpeakerSink,
    private readonly speakerUp: () => boolean,
    private readonly adb: PlaybackSink,
    private readonly adbUp: () => boolean,
  ) {}

  get supportsVideo(): boolean {
    return (
      (this.speakerUp() && this.speaker.supportsVideo) || (this.adbUp() && this.adb.supportsVideo)
    );
  }

  get name(): string {
    return this.route() ?? 'none';
  }

  /** Which route the next audio item would take. */
  route(isVideo = false): 'speaker' | 'adb' | undefined {
    if (this.speakerUp() && (!isVideo || this.speaker.supportsVideo)) return 'speaker';
    if (this.adbUp()) return 'adb';
    return undefined;
  }

  async play(media: PlayableMedia, volumePercent: number, signal: AbortSignal): Promise<void> {
    const route = this.route(media.isVideo);
    if (!route) {
      throw new AppError(
        'NO_SPEAKER',
        'Không phát được: app BirdMonitor trên điện thoại chưa kết nối và ADB đang mất kết nối',
        503,
      );
    }
    const sink = route === 'speaker' ? this.speaker : this.adb;
    this.active = sink;
    try {
      await sink.play(media, volumePercent, signal);
    } finally {
      this.active = undefined;
    }
  }

  async stop(): Promise<void> {
    await (this.active ?? this.adb).stop().catch(() => undefined);
    await this.speaker.stop();
  }
}
