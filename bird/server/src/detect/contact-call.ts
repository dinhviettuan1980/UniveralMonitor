export interface ContactCallConfig {
  thresholdDb: number;
  windowSec: number;
  minLoudSec: number;
  cooldownMin: number;
}

/**
 * Contact-call trigger logic, fed one RMS value per second.
 *
 * Triggers when at least `minLoudSec` of the last `windowSec` one-second windows
 * exceeded `thresholdDb` — cockatiel contact calls are shrill and repeated over
 * many seconds, so a single loud bang does not qualify. After a trigger the
 * detector stays silent for `cooldownMin` minutes.
 */
export class ContactCallDetector {
  private samples: { at: number; loud: boolean }[] = [];
  private cooldownUntil = 0;

  constructor(private config: ContactCallConfig) {}

  configure(config: ContactCallConfig): void {
    this.config = config;
  }

  get cooldownRemainingMs(): number {
    return Math.max(0, this.cooldownUntil - Date.now());
  }

  /** @returns true exactly when an alert should fire. */
  push(rmsDb: number, at: number): boolean {
    const windowMs = this.config.windowSec * 1000;
    this.samples.push({ at, loud: rmsDb >= this.config.thresholdDb });
    while (this.samples.length && this.samples[0]!.at <= at - windowMs) this.samples.shift();
    if (at < this.cooldownUntil) return false;
    const loud = this.samples.reduce((n, s) => n + (s.loud ? 1 : 0), 0);
    if (loud >= this.config.minLoudSec) {
      this.cooldownUntil = at + this.config.cooldownMin * 60_000;
      this.samples = [];
      return true;
    }
    return false;
  }

  /** Number of loud seconds currently in the window (for diagnostics/UI). */
  loudSeconds(): number {
    return this.samples.filter((s) => s.loud).length;
  }
}

/**
 * Suggest a contact-call threshold from a quiet-room calibration recording:
 * comfortably above the background noise (p95 + 10 dB, at least median + 15 dB),
 * clamped to a sane range.
 */
export function suggestThreshold(levelsDb: number[]): {
  noiseFloorDb: number;
  p95Db: number;
  maxDb: number;
  suggestedThresholdDb: number;
} {
  if (levelsDb.length === 0) throw new Error('Không có dữ liệu âm thanh để hiệu chỉnh');
  const sorted = [...levelsDb].sort((a, b) => a - b);
  const q = (p: number) =>
    sorted[Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1)))]!;
  const median = q(0.5);
  const p95 = q(0.95);
  const max = sorted[sorted.length - 1]!;
  const suggested = Math.min(-10, Math.max(-60, Math.max(p95 + 10, median + 15)));
  return {
    noiseFloorDb: round1(median),
    p95Db: round1(p95),
    maxDb: round1(max),
    suggestedThresholdDb: Math.round(suggested),
  };
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}
