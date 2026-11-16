import { randomUUID } from 'node:crypto';
import { copyFile, readFile, rename, writeFile } from 'node:fs/promises';
import type { z } from 'zod';

/**
 * Small JSON document persisted atomically (write temp + rename). Writes are
 * serialized so concurrent updates never interleave.
 */
export class JsonStore<T> {
  private value: T | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  /**
   * Set when the file did not fit the schema (written by a newer build, say):
   * the service runs on defaults and the old file is kept here to restore from.
   */
  invalidCopy: string | undefined;

  constructor(
    private readonly file: string,
    private readonly schema: z.ZodType<T>,
    private readonly defaults: () => T,
  ) {}

  async load(): Promise<T> {
    try {
      const raw = JSON.parse(await readFile(this.file, 'utf8')) as unknown;
      const parsed = this.schema.safeParse(this.merge(raw));
      this.value = parsed.success ? parsed.data : this.defaults();
      if (!parsed.success) {
        this.invalidCopy = `${this.file}.invalid-${new Date().toISOString().replace(/[:.]/g, '-')}`;
        await copyFile(this.file, this.invalidCopy);
        await this.persist(this.value);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      this.value = this.defaults();
      await this.persist(this.value);
    }
    return this.value;
  }

  get(): T {
    if (this.value === undefined) throw new Error(`JsonStore ${this.file} not loaded`);
    return this.value;
  }

  update(mutator: (current: T) => T): Promise<T> {
    const run = async () => {
      const next = this.schema.parse(mutator(structuredClone(this.get())));
      await this.persist(next);
      this.value = next;
      return next;
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => undefined);
    return p;
  }

  /** Hook for forward-compatible loading: fill new keys from defaults. */
  protected merge(raw: unknown): unknown {
    return deepMerge(this.defaults(), raw);
  }

  private async persist(value: T): Promise<void> {
    const tmp = `${this.file}.${randomUUID()}.tmp`;
    await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await rename(tmp, this.file);
  }
}

/** Recursively merge plain objects; arrays and scalars from `patch` replace `base`. */
export function deepMerge<T>(base: T, patch: unknown): T {
  if (!isPlainObject(base) || !isPlainObject(patch)) {
    return (patch === undefined ? base : patch) as T;
  }
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    out[k] = k in out ? deepMerge(out[k], v) : v;
  }
  return out as T;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
