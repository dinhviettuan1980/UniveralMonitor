import { randomUUID } from 'node:crypto';
import { appendFile, readFile, rename, stat } from 'node:fs/promises';
import type { LogEntry } from '@birdmonitor/shared';
import type { EventBus } from '../events/bus.js';
import type { Logger } from '../logger.js';

/**
 * User-facing activity journal ("Nhật ký" tab). Distinct from the technical pino
 * log: entries are short Vietnamese sentences about what happened to the bird and
 * the device. Persisted as JSON lines with simple size-based rotation.
 */
export class EventLog {
  private readonly ring: LogEntry[] = [];
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly file: string,
    private readonly bus: EventBus,
    private readonly log: Logger,
    private readonly capacity = 500,
    private readonly maxFileBytes = 5 * 1024 * 1024,
  ) {}

  async load(): Promise<void> {
    try {
      const text = await readFile(this.file, 'utf8');
      const lines = text.trim().split('\n').slice(-this.capacity);
      for (const line of lines) {
        try {
          this.ring.push(JSON.parse(line) as LogEntry);
        } catch {
          // Skip a torn last line from an unclean shutdown.
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  info(category: string, message: string): LogEntry {
    return this.add('info', category, message);
  }

  warn(category: string, message: string): LogEntry {
    return this.add('warn', category, message);
  }

  error(category: string, message: string): LogEntry {
    return this.add('error', category, message);
  }

  recent(limit = 200, before?: string): LogEntry[] {
    let items = this.ring;
    if (before) {
      const idx = items.findIndex((e) => e.id === before);
      if (idx >= 0) items = items.slice(0, idx);
    }
    return items.slice(-limit).reverse();
  }

  /** Resolves once all pending writes are on disk (used at shutdown). */
  flush(): Promise<void> {
    return this.writeChain;
  }

  private add(level: LogEntry['level'], category: string, message: string): LogEntry {
    const entry: LogEntry = {
      id: randomUUID(),
      at: new Date().toISOString(),
      level,
      category,
      message,
    };
    this.ring.push(entry);
    if (this.ring.length > this.capacity) this.ring.splice(0, this.ring.length - this.capacity);
    this.bus.emit('log', entry);
    this.writeChain = this.writeChain
      .then(() => this.persist(entry))
      .catch((err: unknown) => this.log.warn({ err }, 'failed to persist event log entry'));
    return entry;
  }

  private async persist(entry: LogEntry): Promise<void> {
    try {
      const s = await stat(this.file);
      if (s.size > this.maxFileBytes) await rename(this.file, `${this.file}.1`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    await appendFile(this.file, `${JSON.stringify(entry)}\n`, 'utf8');
  }
}
