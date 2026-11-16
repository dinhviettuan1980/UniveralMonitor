import type { WebSocket } from 'ws';
import type { WsClientMessage, WsServerMessage } from '@birdmonitor/shared';
import type { AppContext } from '../app/context.js';
import { errorMessage } from '../util/errors.js';

const STATUS_DEBOUNCE_MS = 400;
const LEVEL_MIN_INTERVAL_MS = 180;
const PING_INTERVAL_MS = 25_000;
/** Drop non-essential messages for clients that are not keeping up. */
const MAX_BUFFERED_BYTES = 512 * 1024;

interface Client {
  socket: WebSocket;
  levels: boolean;
  lastLevelAt: number;
  alive: boolean;
}

/** Realtime push channel: status, VU meter, alerts, playback progress, journal. */
export class WsHub {
  private readonly clients = new Set<Client>();
  private statusTimer: NodeJS.Timeout | undefined;
  private pingTimer: NodeJS.Timeout | undefined;
  private readonly unsubscribers: (() => void)[] = [];

  constructor(private readonly ctx: AppContext) {}

  start(): void {
    const { bus } = this.ctx;
    this.unsubscribers.push(
      bus.on('status.changed', () => this.scheduleStatus()),
      bus.on('playback', (playback) => this.broadcast({ type: 'playback', playback })),
      bus.on('alert', (alert) => this.broadcast({ type: 'alert', alert })),
      bus.on('log', (entry) => this.broadcast({ type: 'log', entry }, true)),
      bus.on('audio.level', (l) => this.broadcastLevel(l)),
    );
    this.pingTimer = setInterval(() => {
      for (const c of this.clients) {
        if (!c.alive) {
          c.socket.terminate();
          this.clients.delete(c);
          continue;
        }
        c.alive = false;
        c.socket.ping();
      }
    }, PING_INTERVAL_MS);
  }

  stop(): void {
    for (const u of this.unsubscribers) u();
    clearInterval(this.pingTimer);
    clearTimeout(this.statusTimer);
    for (const c of this.clients) c.socket.close(1001, 'server shutting down');
    this.clients.clear();
  }

  get size(): number {
    return this.clients.size;
  }

  async accept(socket: WebSocket): Promise<void> {
    const client: Client = { socket, levels: true, lastLevelAt: 0, alive: true };
    this.clients.add(client);
    socket.on('pong', () => (client.alive = true));
    socket.on('close', () => this.clients.delete(client));
    socket.on('error', () => this.clients.delete(client));
    socket.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as WsClientMessage;
        if (msg.type === 'subscribe_audio_level') client.levels = msg.enabled;
        client.alive = true;
      } catch {
        // ignore malformed client messages
      }
    });
    try {
      this.send(client, { type: 'hello', status: await this.ctx.status.get() });
    } catch (err) {
      this.ctx.log.warn({ err: errorMessage(err) }, 'không gửi được hello WS');
    }
  }

  private scheduleStatus(): void {
    if (this.statusTimer || this.clients.size === 0) return;
    this.statusTimer = setTimeout(() => {
      this.statusTimer = undefined;
      void this.ctx.status
        .get()
        .then((status) => this.broadcast({ type: 'status', status }))
        .catch((err: unknown) =>
          this.ctx.log.warn({ err: errorMessage(err) }, 'status broadcast lỗi'),
        );
    }, STATUS_DEBOUNCE_MS);
  }

  private broadcastLevel(l: { rmsDb: number; peakDb: number; at: number }): void {
    const now = Date.now();
    const msg = JSON.stringify({ type: 'audio_level', ...l } satisfies WsServerMessage);
    for (const c of this.clients) {
      if (!c.levels || now - c.lastLevelAt < LEVEL_MIN_INTERVAL_MS) continue;
      if (c.socket.bufferedAmount > MAX_BUFFERED_BYTES) continue;
      c.lastLevelAt = now;
      c.socket.send(msg);
    }
  }

  private broadcast(msg: WsServerMessage, droppable = false): void {
    const data = JSON.stringify(msg);
    for (const c of this.clients) {
      if (droppable && c.socket.bufferedAmount > MAX_BUFFERED_BYTES) continue;
      if (c.socket.readyState === c.socket.OPEN) c.socket.send(data);
    }
  }

  private send(c: Client, msg: WsServerMessage): void {
    if (c.socket.readyState === c.socket.OPEN) c.socket.send(JSON.stringify(msg));
  }
}
