import { z } from 'zod';
import {
  DEFAULT_RUNTIME_SETTINGS,
  runtimeSettingsSchema,
  type RuntimeSettings,
  type RuntimeSettingsPatch,
} from '@birdmonitor/shared';
import type { EventBus } from '../events/bus.js';
import { JsonStore, deepMerge } from './json-store.js';
import type { DataPaths } from './paths.js';

/** UI-editable settings (data/settings.json). */
export class SettingsStore {
  private readonly store: JsonStore<RuntimeSettings>;
  private readonly listeners = new Set<(s: RuntimeSettings) => void>();

  constructor(
    paths: DataPaths,
    private readonly bus: EventBus,
  ) {
    this.store = new JsonStore(paths.settingsFile, runtimeSettingsSchema, () =>
      structuredClone(DEFAULT_RUNTIME_SETTINGS),
    );
  }

  load(): Promise<RuntimeSettings> {
    return this.store.load();
  }

  /** Where the old settings went if they could not be read at startup. */
  get invalidCopy(): string | undefined {
    return this.store.invalidCopy;
  }

  get(): RuntimeSettings {
    return this.store.get();
  }

  async patch(patch: RuntimeSettingsPatch | Partial<RuntimeSettings>): Promise<RuntimeSettings> {
    const next = await this.store.update((cur) => deepMerge(cur, patch));
    for (const l of this.listeners) l(next);
    this.bus.emit('status.changed', 'settings');
    return next;
  }

  onChange(listener: (s: RuntimeSettings) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

const stateSchema = z.object({
  mediaBudget: z.object({
    day: z.string(),
    usedSec: z.number(),
    runStartedAt: z.number().optional(),
    runSec: z.number(),
    lastEndAt: z.number().optional(),
  }),
  lastTriggers: z.object({
    contactCall: z.string().optional(),
    nightFright: z.string().optional(),
  }),
  /** Today's vocal activity (persisted every few minutes). */
  activity: z
    .object({
      day: z.string(),
      loudSecByHour: z.array(z.number()).length(24),
      contactCallsByHour: z.array(z.number()).length(24),
      motionSamplesByHour: z.array(z.number()).length(24).optional(),
      movingByHour: z.array(z.number()).length(24).optional(),
      zoneVisits: z.record(z.string(), z.number()).optional(),
      zoneLastAt: z.record(z.string(), z.string()).optional(),
    })
    .optional(),
  /** Playback accounted to the current scheduled ambient block (key = date + entry id). */
  ambientBlock: z.object({ key: z.string(), usedSec: z.number() }).optional(),
  /** Automated screen time (nature videos) used today. */
  screenDay: z.object({ day: z.string(), usedSec: z.number() }).optional(),
  /** Last video shown, so the next screen time carries on with the one after it. */
  screenLastId: z.string().optional(),
});
export type PersistentState = z.infer<typeof stateSchema>;

/** Small runtime state that must survive restarts (data/state.json). */
export class StateStore {
  private readonly store: JsonStore<PersistentState>;

  constructor(paths: DataPaths) {
    this.store = new JsonStore(paths.stateFile, stateSchema, () => ({
      mediaBudget: { day: '', usedSec: 0, runSec: 0 },
      lastTriggers: {},
    }));
  }

  load(): Promise<PersistentState> {
    return this.store.load();
  }

  get(): PersistentState {
    return this.store.get();
  }

  update(mutator: (s: PersistentState) => PersistentState): Promise<PersistentState> {
    return this.store.update(mutator);
  }
}
