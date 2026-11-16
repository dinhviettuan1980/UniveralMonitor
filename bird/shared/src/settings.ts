import { z } from 'zod';

/**
 * Runtime settings: everything a user may change from the web/iOS "Cài đặt" tab.
 * Persisted by the server in data/settings.json. Infrastructure config (IPs,
 * tokens, paths) lives in .env instead and is NOT editable from clients.
 *
 * Welfare guardrails (media budget, quiet hours, no automated bird video) are
 * deliberately NOT part of this schema: they are hard-coded on the server.
 */

const hhmm = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Định dạng giờ phải là HH:MM (00:00–23:59)');

export const scheduleActionSchema = z.enum([
  /** Light on + start ambient audio at low volume. */
  'morning',
  /** Stop ambient audio, screen off (midday rest). */
  'rest',
  /** Resume ambient audio. */
  'resume_ambient',
  /** Everything off + remind the owner to cover the cage. */
  'evening',
  /** Assemble today's timelapse and send it. */
  'timelapse',
  /** Retention cleanup + disk usage report. */
  'cleanup',
  /** Play one library sound (soundId) for durationMin, like ambient music. */
  'play_sound',
  /**
   * Show calm nature videos on the phone screen for durationMin (soundId, or
   * rotate through the no-bird videos). Muted; capped by the screen guardrail.
   */
  'screen_time',
]);
export type ScheduleAction = z.infer<typeof scheduleActionSchema>;

export const scheduleEntrySchema = z.object({
  id: z.string().min(1).max(64),
  time: hhmm,
  action: scheduleActionSchema,
  enabled: z.boolean(),
  /** play_sound / screen_time: sound or video (null = the ambient sound / rotate videos). */
  soundId: z.string().nullable().optional(),
  /** play_sound / screen_time: how long to keep playing, in minutes. */
  durationMin: z.number().int().min(1).max(120).optional(),
});
export type ScheduleEntry = z.infer<typeof scheduleEntrySchema>;

/** A rectangle on the raw camera image (0..1), e.g. the food cup. */
export const zoneSchema = z.object({
  id: z.string().min(1).max(40),
  name: z.string().min(1).max(40),
  kind: z.enum(['food', 'water', 'perch', 'other']),
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  w: z.number().min(0.01).max(1),
  h: z.number().min(0.01).max(1),
});
export type Zone = z.infer<typeof zoneSchema>;

/**
 * Zones after the camera zoom changes from `from` to `to` (100 = 1x). The
 * phone zooms by cropping around the centre, so every point moves away from
 * (or towards) the centre by to/from. Zones pushed out of the picture are kept
 * at its edge and listed in `outOfView`.
 */
export function rescaleZones(
  zones: Zone[],
  from: number,
  to: number,
): { zones: Zone[]; outOfView: string[] } {
  const k = to / from;
  const outOfView: string[] = [];
  const scaled = zones.map((zone) => {
    const axis = (start: number, size: number) => {
      const a = 0.5 + (start - 0.5) * k;
      const b = 0.5 + (start + size - 0.5) * k;
      const lo = Math.min(Math.max(a, 0), 0.99);
      const hi = Math.min(Math.max(b, lo + 0.01), 1);
      return { start: lo, size: hi - lo, visible: b - a > 0 && b > 0 && a < 1 };
    };
    const x = axis(zone.x, zone.w);
    const y = axis(zone.y, zone.h);
    if (!x.visible || !y.visible) outOfView.push(zone.name);
    return { ...zone, x: x.start, y: y.start, w: x.size, h: y.size };
  });
  return { zones: scaled, outOfView };
}

export const runtimeSettingsSchema = z.object({
  schedule: z.object({
    enabled: z.boolean(),
    entries: z.array(scheduleEntrySchema).max(32),
  }),
  audio: z.object({
    /** Speaker volume for push-to-talk and manual sound playback, percent of max. */
    talkVolumePercent: z.number().int().min(0).max(100),
    /** Master switch for scheduled ambient audio (off = the schedule never starts it). */
    ambientEnabled: z.boolean(),
    /** Speaker volume for automated ambient audio, percent of max. */
    ambientVolumePercent: z.number().int().min(0).max(100),
    /** Sound played when the scheduler starts ambient audio (null = first "ambient" sound). */
    ambientSoundId: z.string().nullable(),
    /** Sound played by the "Phát tiếng huýt sáo" notification action. */
    whistleSoundId: z.string().nullable(),
    /** Ambient sessions are split into on/off blocks; capped by the server guardrail. */
    ambientSessionMin: z.number().int().min(5).max(60),
    ambientBreakMin: z.number().int().min(15).max(240),
  }),
  detection: z.object({
    contactCall: z.object({
      enabled: z.boolean(),
      /** RMS level (dBFS) above which a second counts as "loud". */
      thresholdDb: z.number().min(-90).max(0),
      /** Sliding window length in seconds (M). */
      windowSec: z.number().int().min(5).max(300),
      /** Loud seconds required inside the window to trigger (N). */
      minLoudSec: z.number().int().min(1).max(300),
      cooldownMin: z.number().int().min(1).max(240),
      /** Answer a contact call with the whistle when the owner has not reacted. */
      autoReplyEnabled: z.boolean(),
      /** Minutes to wait for the owner before answering automatically. */
      autoReplyAfterMin: z.number().int().min(1).max(30),
      /** At most one automatic answer per this many minutes. */
      autoReplyMinIntervalMin: z.number().int().min(10).max(240),
    }),
    nightFright: z.object({
      enabled: z.boolean(),
      start: hhmm,
      end: hhmm,
      /** Sudden-sound threshold (dBFS), usually well above the contact-call threshold. */
      audioThresholdDb: z.number().min(-90).max(0),
      /** Loud seconds needed within windowSec: thrashing lasts, a single bang does not. */
      minLoudSec: z.number().int().min(1).max(30),
      windowSec: z.number().int().min(3).max(60),
      /** Fraction (0..1) of changed pixels between consecutive frames that counts as strong motion. */
      motionThreshold: z.number().min(0.001).max(1),
      lightAutoOffMin: z.number().int().min(1).max(240),
      cooldownMin: z.number().int().min(1).max(120),
    }),
  }),
  /** Speech lessons: play one phrase repeatedly and record the bird's answers. */
  training: z.object({
    enabled: z.boolean(),
    /** Phrase to teach (null = first sound of category "voice"). Used when the curriculum is empty. */
    soundId: z.string().nullable(),
    /** Ordered phrases, easiest first. The lesson teaches curriculum[stage]. */
    curriculum: z.array(z.string()).max(30),
    stage: z.number().int().min(0).max(29),
    /** Level of the training plan the bird is at (0 = getting to know, 5 = advanced). */
    level: z.number().int().min(0).max(5),
    /** Every Nth repetition plays an already-learned phrase for review (0 = never). */
    reviewEvery: z.number().int().min(0).max(10),
    /** Lesson start times (HH:MM), daytime only. */
    times: z.array(hhmm).max(8),
    sessionMin: z.number().int().min(1).max(20),
    /** Silence after each repetition, listening for the bird. */
    gapSec: z.number().int().min(5).max(60),
  }),
  /** Areas of the picture to watch (food, water…): visits are counted per day. */
  zones: z.array(zoneSchema).max(6),
  /** Short clips recorded automatically when the bird calls or moves a lot. */
  highlights: z.object({
    enabled: z.boolean(),
    maxPerDay: z.number().int().min(1).max(30),
  }),
  /** Warn when the bird is much less active than usual, or has not eaten. */
  health: z.object({ alerts: z.boolean() }),
  /** Charger on a Tapo plug: switch it by battery level (off = manual only). */
  charging: z.object({ auto: z.boolean() }),
  camera: z.object({
    /** Camera chosen in the app; null = CAMERA_FACING from .env. */
    facing: z.enum(['front', 'back']).nullable(),
    /** Phone camera zoom, 100 = 1x … 800 = 8x (cropped on the phone, sharper than zooming the picture). */
    zoom: z.number().min(100).max(800).optional(),
  }),
  /** Whether the owner already saw the one-time warning about playing bird videos. */
  birdVideoWarningAcknowledged: z.boolean(),
});
export type RuntimeSettings = z.infer<typeof runtimeSettingsSchema>;

/** Partial update accepted by PATCH /api/settings (deep partial on known sections). */
export const runtimeSettingsPatchSchema = z.object({
  schedule: runtimeSettingsSchema.shape.schedule.partial().optional(),
  audio: runtimeSettingsSchema.shape.audio.partial().optional(),
  camera: runtimeSettingsSchema.shape.camera.partial().optional(),
  zones: runtimeSettingsSchema.shape.zones.optional(),
  highlights: runtimeSettingsSchema.shape.highlights.partial().optional(),
  health: runtimeSettingsSchema.shape.health.partial().optional(),
  charging: runtimeSettingsSchema.shape.charging.partial().optional(),
  training: runtimeSettingsSchema.shape.training.partial().optional(),
  detection: z
    .object({
      contactCall: runtimeSettingsSchema.shape.detection.shape.contactCall.partial().optional(),
      nightFright: runtimeSettingsSchema.shape.detection.shape.nightFright.partial().optional(),
    })
    .optional(),
});
export type RuntimeSettingsPatch = z.infer<typeof runtimeSettingsPatchSchema>;

export const DEFAULT_SCHEDULE: ScheduleEntry[] = [
  { id: 'morning', time: '06:30', action: 'morning', enabled: true },
  { id: 'rest', time: '11:00', action: 'rest', enabled: true },
  { id: 'afternoon', time: '14:00', action: 'resume_ambient', enabled: true },
  { id: 'evening', time: '19:00', action: 'evening', enabled: true },
  { id: 'timelapse', time: '20:00', action: 'timelapse', enabled: true },
  { id: 'cleanup', time: '23:00', action: 'cleanup', enabled: true },
];

export const DEFAULT_RUNTIME_SETTINGS: RuntimeSettings = {
  schedule: { enabled: true, entries: DEFAULT_SCHEDULE },
  audio: {
    talkVolumePercent: 70,
    ambientEnabled: true,
    ambientVolumePercent: 25,
    ambientSoundId: null,
    whistleSoundId: null,
    ambientSessionMin: 45,
    ambientBreakMin: 15,
  },
  detection: {
    contactCall: {
      enabled: true,
      thresholdDb: -30,
      windowSec: 30,
      minLoudSec: 8,
      cooldownMin: 15,
      autoReplyEnabled: false,
      autoReplyAfterMin: 2,
      autoReplyMinIntervalMin: 30,
    },
    nightFright: {
      enabled: true,
      start: '22:00',
      end: '05:00',
      audioThresholdDb: -20,
      minLoudSec: 3,
      windowSec: 10,
      motionThreshold: 0.08,
      lightAutoOffMin: 20,
      cooldownMin: 30,
    },
  },
  training: {
    enabled: false,
    soundId: null,
    curriculum: [],
    stage: 0,
    level: 0,
    reviewEvery: 4,
    times: ['07:00', '12:00', '17:30'],
    sessionMin: 5,
    gapSec: 20,
  },
  zones: [],
  highlights: { enabled: true, maxPerDay: 12 },
  health: { alerts: true },
  charging: { auto: true },
  camera: { facing: null },
  birdVideoWarningAcknowledged: false,
};

export const SCHEDULE_ACTION_LABELS: Record<ScheduleAction, string> = {
  morning: 'Bật đèn + nhạc nền nhẹ',
  rest: 'Tắt nhạc, tắt màn hình (nghỉ trưa)',
  resume_ambient: 'Bật lại nhạc nền',
  evening: 'Tắt hết, nhắc phủ lồng',
  timelapse: 'Ghép và gửi timelapse',
  cleanup: 'Dọn file cũ, báo cáo dung lượng',
  play_sound: 'Phát âm thanh',
  screen_time: 'Chiếu video cho bé',
};
