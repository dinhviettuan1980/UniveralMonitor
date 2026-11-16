import { localDate, isWithinWindow } from '../util/time.js';

/**
 * Bird-welfare guardrails. These are constants on purpose: they cannot be changed
 * from the UI, the API or .env.
 *
 *  - Automated media (scheduler/ambient) is capped at 4 h per day and 60 min of
 *    continuous playback; a run only resets after a real break. Each scheduled
 *    ambient block (morning, afternoon) gets at most 2 h, so the morning cannot
 *    use up the whole day.
 *  - Videos are assumed to possibly show other birds: cockatiels bond with
 *    on-screen birds, which drives hormonal behaviour and frustration. Manual
 *    playback is allowed after a one-time warning. Automation only shows videos
 *    the owner marked as having no birds (muted) or chose as cockatiel clips
 *    (with sound, and judged by how the bird behaves afterwards, see
 *    ReactionMeter), at most 30 min a day and never more than 30 min at a time.
 *  - The screen facing the cage must stay dark from 19:00 to 06:00: birds need
 *    10–12 h of continuous darkness; night light disrupts sleep and can trigger
 *    egg laying in hens.
 *  - Owner push-to-talk is real interaction and is never limited.
 */
export const GUARDRAILS = Object.freeze({
  DAILY_AUTOMATED_MEDIA_SEC: 4 * 60 * 60,
  MAX_CONTINUOUS_AUTOMATED_SEC: 60 * 60,
  /** Cap per scheduled ambient block, so the day budget covers both halves. */
  MAX_AMBIENT_BLOCK_SEC: 2 * 60 * 60,
  /** A pause at least this long ends a continuous run. */
  MIN_BREAK_SEC: 10 * 60,
  /** Automated nature videos on the phone screen, per day (also counts as media). */
  DAILY_AUTOMATED_SCREEN_SEC: 30 * 60,
  SCREEN_DARK_START: '19:00',
  SCREEN_DARK_END: '06:00',
});

export interface MediaBudgetState {
  day: string;
  usedSec: number;
  /** Start of the current continuous run (epoch ms), if any. */
  runStartedAt?: number;
  runSec: number;
  lastEndAt?: number;
}

export type BudgetDecision =
  { ok: true; maxSec: number } | { ok: false; reason: string; retryAt?: number };

/**
 * Accounting for automated media playback. Pure (clock injected) so it is unit
 * tested; the scheduler persists `state` across restarts.
 */
export class MediaBudget {
  constructor(
    private state: MediaBudgetState,
    private readonly timezone: string,
  ) {}

  static empty(): MediaBudgetState {
    return { day: '', usedSec: 0, runSec: 0 };
  }

  snapshot(now = new Date()): MediaBudgetState {
    this.rollDay(now);
    this.rollRun(now.getTime());
    return { ...this.state };
  }

  /** Whether automated playback may start now and for how long at most. */
  check(now = new Date()): BudgetDecision {
    this.rollDay(now);
    const t = now.getTime();
    this.rollRun(t);
    const dailyLeft = GUARDRAILS.DAILY_AUTOMATED_MEDIA_SEC - this.state.usedSec;
    if (dailyLeft <= 0) {
      return { ok: false, reason: 'Đã phát đủ 4 giờ media tự động hôm nay' };
    }
    const runLeft = GUARDRAILS.MAX_CONTINUOUS_AUTOMATED_SEC - this.state.runSec;
    if (runLeft <= 0) {
      const retryAt = (this.state.lastEndAt ?? t) + GUARDRAILS.MIN_BREAK_SEC * 1000;
      return { ok: false, reason: 'Đã phát liên tục 60 phút, cần nghỉ ít nhất 10 phút', retryAt };
    }
    return { ok: true, maxSec: Math.min(dailyLeft, runLeft) };
  }

  /** Record a finished automated playback segment. */
  record(startedAt: number, endedAt: number): void {
    if (endedAt <= startedAt) return;
    this.rollDay(new Date(startedAt));
    this.rollRun(startedAt);
    const sec = (endedAt - startedAt) / 1000;
    this.state.usedSec += sec;
    this.state.runStartedAt ??= startedAt;
    this.state.runSec += sec;
    this.state.lastEndAt = endedAt;
  }

  private rollDay(now: Date): void {
    const day = localDate(now, this.timezone);
    if (this.state.day !== day) {
      this.state = { day, usedSec: 0, runSec: 0, lastEndAt: this.state.lastEndAt };
    }
  }

  private rollRun(t: number): void {
    if (
      this.state.lastEndAt !== undefined &&
      t - this.state.lastEndAt >= GUARDRAILS.MIN_BREAK_SEC * 1000
    ) {
      this.state.runSec = 0;
      this.state.runStartedAt = undefined;
    }
  }
}

export function screenOnBlockedReason(now: Date, timezone: string): string | undefined {
  if (isWithinWindow(now, timezone, GUARDRAILS.SCREEN_DARK_START, GUARDRAILS.SCREEN_DARK_END)) {
    return `Không bật màn hình từ ${GUARDRAILS.SCREEN_DARK_START} đến ${GUARDRAILS.SCREEN_DARK_END}: vẹt cần bóng tối liên tục để ngủ`;
  }
  return undefined;
}

export function isQuietHours(now: Date, timezone: string): boolean {
  return screenOnBlockedReason(now, timezone) !== undefined;
}
