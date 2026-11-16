import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { Highlight } from '@birdmonitor/shared';
import type { Logger } from '../logger.js';
import { JsonStore } from '../storage/json-store.js';
import type { SettingsStore } from '../storage/stores.js';
import { errorMessage } from '../util/errors.js';
import { localDate } from '../util/time.js';

export const HIGHLIGHT_SECONDS = 10;
/** At most one clip per this interval, whatever triggers it. */
export const HIGHLIGHT_MIN_GAP_MS = 10 * 60_000;

const schema = z.object({ items: z.array(z.custom<Highlight>()) });

export interface HighlightOptions {
  file: string;
  record: (seconds: number) => Promise<{ file: string; durationSec: number }>;
  settings: Pick<SettingsStore, 'get'>;
  log: Logger;
  timezone: string;
  now?: () => number;
}

/** Short clips recorded automatically ("khoảnh khắc trong ngày"). */
export class HighlightService {
  private readonly store: JsonStore<z.infer<typeof schema>>;
  private lastAt = 0;
  private busy = false;

  constructor(private readonly o: HighlightOptions) {
    this.store = new JsonStore(o.file, schema, () => ({ items: [] }));
  }

  load(): Promise<unknown> {
    return this.store.load();
  }

  /** Record a clip unless disabled, too soon, over today's limit or already recording. */
  async trigger(reason: Highlight['reason']): Promise<Highlight | undefined> {
    const cfg = this.o.settings.get().highlights;
    const now = (this.o.now ?? Date.now)();
    if (!cfg.enabled || this.busy || now - this.lastAt < HIGHLIGHT_MIN_GAP_MS) return undefined;
    const today = localDate(new Date(now), this.o.timezone);
    const todayCount = this.store
      .get()
      .items.filter((h) => localDate(new Date(h.at), this.o.timezone) === today).length;
    if (todayCount >= cfg.maxPerDay) return undefined;
    this.busy = true;
    this.lastAt = now;
    try {
      const clip = await this.o.record(HIGHLIGHT_SECONDS);
      const item: Highlight = {
        id: randomUUID().slice(0, 12),
        at: new Date(now).toISOString(),
        reason,
        path: `/api/media/clips/${path.basename(clip.file)}`,
        durationSec: clip.durationSec,
      };
      await this.store.update(({ items }) => ({ items: [item, ...items].slice(0, 200) }));
      return item;
    } catch (err) {
      this.o.log.warn({ err: errorMessage(err) }, 'không quay được khoảnh khắc');
      return undefined;
    } finally {
      this.busy = false;
    }
  }

  /** Clips whose files still exist (clips are cleaned up after a few days). */
  async list(clipsDir: string, limit = 60): Promise<Highlight[]> {
    const out: Highlight[] = [];
    for (const h of this.store.get().items) {
      if (out.length >= limit) break;
      const ok = await stat(path.join(clipsDir, path.basename(h.path))).then(
        () => true,
        () => false,
      );
      if (ok) out.push(h);
    }
    return out;
  }
}
