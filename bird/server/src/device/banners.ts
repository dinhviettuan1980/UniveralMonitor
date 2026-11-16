import type { Banner, Severity } from '@birdmonitor/shared';
import type { EventBus } from '../events/bus.js';

/** Persistent problem banners shown (red/amber) on web and iOS until resolved. */
export class Banners {
  private readonly items = new Map<string, Banner>();

  constructor(private readonly bus: EventBus) {}

  set(id: string, severity: Severity, message: string): void {
    const existing = this.items.get(id);
    if (existing && existing.message === message && existing.severity === severity) return;
    this.items.set(id, {
      id,
      severity,
      message,
      since: existing?.since ?? new Date().toISOString(),
    });
    this.bus.emit('status.changed', `banner:${id}`);
  }

  clear(id: string): void {
    if (this.items.delete(id)) this.bus.emit('status.changed', `banner:${id}`);
  }

  has(id: string): boolean {
    return this.items.has(id);
  }

  list(): Banner[] {
    const rank: Record<Severity, number> = { critical: 0, warning: 1, info: 2 };
    return [...this.items.values()].sort((a, b) => rank[a.severity] - rank[b.severity]);
  }
}
