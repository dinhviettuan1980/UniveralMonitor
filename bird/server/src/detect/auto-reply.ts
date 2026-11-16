import type { RuntimeSettings } from '@birdmonitor/shared';
import type { Logger } from '../logger.js';
import type { EventLog } from '../storage/event-log.js';
import type { SoundLibrary } from '../talkback/sound-library.js';
import type { TalkbackService } from '../talkback/talkback-service.js';
import { errorMessage } from '../util/errors.js';

export interface AutoReplyOptions {
  settings: { get(): RuntimeSettings };
  talkback: Pick<TalkbackService, 'lastOwnerActionAt' | 'playSound'>;
  library: Pick<SoundLibrary, 'list'>;
  events: Pick<EventLog, 'info'>;
  log: Logger;
}

/**
 * Answers a contact call with the owner's whistle when the owner did not react
 * within `autoReplyAfterMin`. Rate-limited on purpose: answering every call
 * teaches the bird that screaming summons company.
 */
export class AutoReply {
  private timer: NodeJS.Timeout | undefined;
  private lastReplyAt = 0;

  constructor(private readonly o: AutoReplyOptions) {}

  /** A contact call was just detected. */
  onContactCall(now = Date.now()): void {
    const cfg = this.o.settings.get().detection.contactCall;
    if (!cfg.autoReplyEnabled || this.timer) return;
    if (now - this.lastReplyAt < cfg.autoReplyMinIntervalMin * 60_000) return;
    const calledAt = now;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.reply(calledAt);
    }, cfg.autoReplyAfterMin * 60_000);
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private async reply(calledAt: number): Promise<void> {
    if (this.o.talkback.lastOwnerActionAt >= calledAt) return; // the owner answered
    const s = this.o.settings.get();
    const id =
      s.audio.whistleSoundId ?? this.o.library.list().find((x) => x.category === 'whistle')?.id;
    if (!id) {
      this.o.events.info('auto-reply', 'Không tự đáp lại được: chưa có tiếng huýt sáo');
      return;
    }
    try {
      await this.o.talkback.playSound(id, 'system');
      this.lastReplyAt = Date.now();
      this.o.events.info(
        'auto-reply',
        `Bạn chưa phản hồi sau ${s.detection.contactCall.autoReplyAfterMin} phút, đã tự huýt sáo đáp lại vẹt`,
      );
    } catch (err) {
      this.o.log.warn({ err: errorMessage(err) }, 'tự đáp lại thất bại');
    }
  }
}
