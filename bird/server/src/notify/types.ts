import type { AlertType, Severity } from '@birdmonitor/shared';

export interface AlertInput {
  type: AlertType;
  severity: Severity;
  title: string;
  body: string;
  snapshot?: Buffer;
  /** Local path to an audio clip (ogg/opus for Telegram, m4a for iOS are derived from it). */
  audioFile?: string;
  /** APNs: break through Focus mode (night fright). */
  timeSensitive?: boolean;
  /** APNs category id enabling notification action buttons. */
  category?: 'CONTACT_CALL' | 'NIGHT_FRIGHT' | 'GENERIC';
  /** Local MP4 to attach (Telegram only), e.g. the daily timelapse. Not deleted. */
  videoFile?: string;
  /** Restrict delivery to these channels (default: all). */
  channels?: ('apns' | 'telegram')[];
  /** Deliver even if Telegram/APNs is down by queueing to the outbox. */
  important?: boolean;
}

export interface AlertSink {
  raise(alert: AlertInput): Promise<void>;
}
