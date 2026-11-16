/**
 * Night-fright trigger logic. A frightened cockatiel thrashes: wing flapping and
 * screeching that go on for several seconds. A single loud second (a door, the
 * TV, someone talking) or one moved frame (picking the phone up) must not count.
 */
export interface NightFrightConfig {
  /** Window in seconds for the audio rule. */
  windowSec: number;
  /** Loud seconds needed inside the window. */
  minLoudSec: number;
}

/** Strong-motion frames needed in a row (frames are ~2 s apart). */
export const MOTION_FRAMES_IN_ROW = 2;

export class NightFrightDetector {
  private loud: number[] = [];
  private motionStreak = 0;

  constructor(private config: NightFrightConfig) {}

  configure(config: NightFrightConfig): void {
    this.config = config;
  }

  /** One second of audio; `loud` = its peak crossed the threshold. True = trigger. */
  pushSecond(loud: boolean, at: number): boolean {
    const from = at - this.config.windowSec * 1000;
    this.loud = this.loud.filter((t) => t > from);
    if (loud) this.loud.push(at);
    if (this.loud.length >= this.config.minLoudSec) {
      this.loud = [];
      return true;
    }
    return false;
  }

  /** One motion comparison; `strong` = difference above threshold. True = trigger. */
  pushMotion(strong: boolean): boolean {
    this.motionStreak = strong ? this.motionStreak + 1 : 0;
    if (this.motionStreak >= MOTION_FRAMES_IN_ROW) {
      this.motionStreak = 0;
      return true;
    }
    return false;
  }

  reset(): void {
    this.loud = [];
    this.motionStreak = 0;
  }
}
