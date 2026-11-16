import { useSyncExternalStore } from 'react';
import type {
  AlertEvent,
  LogEntry,
  PlaybackState,
  StatusResponse,
  WsServerMessage,
} from '@birdmonitor/shared';
import { api, withMediaToken } from './api';

export interface LiveState {
  connected: boolean;
  status?: StatusResponse;
  playback?: PlaybackState;
  level?: { rmsDb: number; peakDb: number; at: number };
  alerts: AlertEvent[];
  logs: LogEntry[];
  mediaToken?: string;
  lastError?: string;
}

const REFRESH_TOKEN_BEFORE_MS = 60 * 60_000;

/**
 * Single WebSocket + media-token holder for the whole app. Reconnects with
 * backoff, refreshes the media token ahead of expiry, pauses when the tab is hidden.
 */
class LiveStore {
  private state: LiveState = { connected: false, alerts: [], logs: [] };
  private readonly listeners = new Set<() => void>();
  private ws: WebSocket | undefined;
  private retry = 0;
  private retryTimer: number | undefined;
  private tokenTimer: number | undefined;
  private started = false;

  subscribe = (l: () => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  snapshot = () => this.state;

  private set(patch: Partial<LiveState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    document.addEventListener('visibilitychange', this.onVisibility);
    await this.refreshToken();
    this.connect();
  }

  stop(): void {
    this.started = false;
    document.removeEventListener('visibilitychange', this.onVisibility);
    clearTimeout(this.retryTimer);
    clearTimeout(this.tokenTimer);
    this.ws?.close();
    this.ws = undefined;
    this.state = { connected: false, alerts: [], logs: [] };
  }

  private onVisibility = () => {
    if (document.visibilityState === 'visible' && !this.ws && this.started) this.connect();
  };

  private async refreshToken(): Promise<void> {
    try {
      const { token, expiresAt } = await api.mediaToken();
      this.set({ mediaToken: token });
      const delay = Math.max(60_000, Date.parse(expiresAt) - Date.now() - REFRESH_TOKEN_BEFORE_MS);
      clearTimeout(this.tokenTimer);
      this.tokenTimer = window.setTimeout(() => void this.refreshToken(), delay);
    } catch (err) {
      this.set({ lastError: (err as Error).message });
      clearTimeout(this.tokenTimer);
      this.tokenTimer = window.setTimeout(() => void this.refreshToken(), 30_000);
    }
  }

  private connect(): void {
    if (!this.started || !this.state.mediaToken) {
      this.scheduleReconnect();
      return;
    }
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(
      withMediaToken(`${proto}://${location.host}/ws`, this.state.mediaToken),
    );
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      this.set({ connected: true, lastError: undefined });
    };
    ws.onmessage = (e) => this.onMessage(JSON.parse(e.data as string) as WsServerMessage);
    ws.onclose = () => {
      if (this.ws === ws) this.ws = undefined;
      this.set({ connected: false });
      this.scheduleReconnect();
    };
    ws.onerror = () => ws.close();
  }

  private scheduleReconnect(): void {
    if (!this.started) return;
    clearTimeout(this.retryTimer);
    const delay = Math.min(15_000, 500 * 2 ** this.retry++);
    this.retryTimer = window.setTimeout(() => {
      if (document.visibilityState === 'hidden') return; // resumes on visibilitychange
      if (!this.state.mediaToken) void this.refreshToken().then(() => this.connect());
      else this.connect();
    }, delay);
  }

  private onMessage(m: WsServerMessage): void {
    switch (m.type) {
      case 'hello':
      case 'status':
        this.set({ status: m.status, playback: m.status.playback });
        break;
      case 'audio_level':
        this.set({ level: { rmsDb: m.rmsDb, peakDb: m.peakDb, at: m.at } });
        break;
      case 'playback':
        this.set({ playback: m.playback });
        break;
      case 'alert':
        this.set({ alerts: [m.alert, ...this.state.alerts].slice(0, 20) });
        break;
      case 'log':
        this.set({ logs: [m.entry, ...this.state.logs].slice(0, 200) });
        break;
    }
  }
}

export const live = new LiveStore();

export function useLive(): LiveState {
  return useSyncExternalStore(live.subscribe, live.snapshot);
}
