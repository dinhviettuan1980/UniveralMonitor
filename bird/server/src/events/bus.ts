import { EventEmitter } from 'node:events';
import type { AlertEvent, LogEntry, PlaybackState } from '@birdmonitor/shared';

/** In-process domain events. Producers never know which clients are listening. */
export interface DomainEvents {
  /** Something that affects GET /api/status changed; listeners re-read status lazily. */
  'status.changed': [reason: string];
  'audio.level': [level: { rmsDb: number; peakDb: number; at: number }];
  alert: [alert: AlertEvent];
  playback: [state: PlaybackState];
  log: [entry: LogEntry];
  'camera.health': [health: { alive: boolean; consecutiveFailures: number }];
}

export class EventBus {
  private readonly emitter = new EventEmitter({ captureRejections: false });

  constructor() {
    // WS clients, push, telegram, detectors... many legitimate listeners.
    this.emitter.setMaxListeners(100);
  }

  emit<K extends keyof DomainEvents>(event: K, ...args: DomainEvents[K]): void {
    this.emitter.emit(event, ...args);
  }

  on<K extends keyof DomainEvents>(
    event: K,
    listener: (...args: DomainEvents[K]) => void,
  ): () => void {
    const fn = listener as (...a: unknown[]) => void;
    this.emitter.on(event, fn);
    return () => this.emitter.off(event, fn);
  }
}
