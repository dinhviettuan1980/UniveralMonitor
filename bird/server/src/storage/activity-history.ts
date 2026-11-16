import { z } from 'zod';
import type { DaySummary } from '@birdmonitor/shared';
import { JsonStore } from './json-store.js';

const MAX_DAYS = 90;
const schema = z.object({ days: z.array(z.custom<DaySummary>()) });

/** One summary per day (newest first): trends and the unusual-inactivity baseline. */
export class ActivityHistory {
  private readonly store: JsonStore<z.infer<typeof schema>>;

  constructor(file: string) {
    this.store = new JsonStore(file, schema, () => ({ days: [] }));
  }

  load(): Promise<unknown> {
    return this.store.load();
  }

  /** Insert or replace the summary for its day. */
  async upsert(summary: DaySummary): Promise<void> {
    await this.store.update(({ days }) => ({
      days: [summary, ...days.filter((d) => d.day !== summary.day)]
        .sort((a, b) => b.day.localeCompare(a.day))
        .slice(0, MAX_DAYS),
    }));
  }

  list(limit = 30): DaySummary[] {
    return this.store.get().days.slice(0, limit);
  }

  /** Up to `n` most recent days before `day` (the baseline for comparisons). */
  before(day: string, n = 7): DaySummary[] {
    return this.store
      .get()
      .days.filter((d) => d.day < day)
      .slice(0, n);
  }
}
