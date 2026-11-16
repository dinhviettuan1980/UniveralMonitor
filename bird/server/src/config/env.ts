import { existsSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

/**
 * Infrastructure configuration, read once from the environment (.env) at startup.
 * Every variable is documented in .env.example at the repository root.
 */

const bool = z.union([z.boolean(), z.string()]).transform((v, ctx) => {
  if (typeof v === 'boolean') return v;
  const s = v.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off', ''].includes(s)) return false;
  ctx.addIssue({ code: 'custom', message: `Giá trị boolean không hợp lệ: "${v}"` });
  return z.NEVER;
});

const optionalString = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === '' ? undefined : v.trim()));

const csvStrings = z
  .string()
  .optional()
  .transform((v) =>
    (v ?? '')
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean),
  );

const csvNumbers = z
  .string()
  .optional()
  .transform((v, ctx) => {
    if (!v || v.trim() === '') return [] as number[];
    const out: number[] = [];
    for (const part of v.split(',')) {
      const n = Number(part.trim());
      if (!Number.isSafeInteger(n)) {
        ctx.addIssue({ code: 'custom', message: `ID không hợp lệ: "${part}"` });
        return z.NEVER;
      }
      out.push(n);
    }
    return out;
  });

const resolution = z
  .string()
  .regex(/^\d{3,4}x\d{3,4}$/, 'Resolution phải có dạng WIDTHxHEIGHT, ví dụ 1280x720');

const port = z.coerce.number().int().min(1).max(65535);
const positiveInt = z.coerce.number().int().positive();

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'production', 'test']).default('production'),
    LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),
    LOG_PRETTY: bool.default(false),

    HTTP_HOST: z.string().default('0.0.0.0'),
    HTTP_PORT: port.default(8787),
    /** Empty = no authentication at all (personal deployment). */
    API_TOKEN: optionalString.pipe(
      z
        .string()
        .min(32, 'API_TOKEN phải dài ít nhất 32 ký tự (dùng: openssl rand -hex 32)')
        .optional(),
    ),
    PUBLIC_BASE_URL: optionalString.pipe(z.url().optional()),
    APP_TIMEZONE: z.string().default('Asia/Saigon'),
    DATA_DIR: z.string().default('./data'),
    WEB_DIST_DIR: optionalString,
    // UniveralMonitor: people/serve.py, served under /u on this site. Empty = off.
    PEOPLE_URL: z.string().default('http://127.0.0.1:8798'),

    FFMPEG_BIN: z.string().default('ffmpeg'),
    FFPROBE_BIN: z.string().default('ffprobe'),
    /** yt-dlp, for adding sounds/videos from a YouTube link. */
    YTDLP_BIN: z.string().default('yt-dlp'),

    /** Only for the old IP Webcam + ADB setup; empty = the BirdMonitor phone app only. */
    ANDROID_HOST: optionalString,
    ADB_BIN: z.string().default('adb'),
    ADB_PORT: port.default(5555),
    ADB_COMMAND_TIMEOUT_MS: positiveInt.default(15_000),
    ANDROID_MEDIA_DIR: z.string().default('/sdcard/BirdMonitor'),
    /** Optional explicit player activity, e.g. org.videolan.vlc/.gui.video.VideoPlayerActivity */
    ANDROID_AUDIO_PLAYER_COMPONENT: optionalString,

    IPWEBCAM_PORT: port.default(8080),
    IPWEBCAM_USERNAME: optionalString,
    IPWEBCAM_PASSWORD: optionalString,
    /** RTSP path served by IP Webcam: h264_aac.sdp, h264_ulaw.sdp, h264_pcm.sdp, h264_opus.sdp */
    IPWEBCAM_RTSP_PATH: z.string().default('h264_aac.sdp'),
    CAMERA_FACING: z.enum(['front', 'back']).default('front'),
    /** Live view from the phone app: frames per second and JPEG quality. */
    PHONE_VIDEO_FPS: z.coerce.number().int().min(1).max(30).default(10),
    PHONE_JPEG_QUALITY: z.coerce.number().int().min(20).max(95).default(70),
    VIDEO_RESOLUTION: resolution.default('1280x720'),
    VIDEO_RESOLUTION_DEGRADED: resolution.default('640x480'),

    TALKBACK_SINK: z.enum(['adb', 'audioin']).default('adb'),
    TALKBACK_MAX_QUEUE: z.coerce.number().int().min(0).max(10).default(3),
    TALK_MAX_SECONDS: z.coerce.number().int().min(1).max(300).default(60),
    TALK_UPLOAD_MAX_BYTES: positiveInt.default(10 * 1024 * 1024),
    SOUND_UPLOAD_MAX_BYTES: positiveInt.default(50 * 1024 * 1024),

    WATCHDOG_INTERVAL_SEC: positiveInt.default(60),
    WATCHDOG_FAILS_BEFORE_RESTART: positiveInt.default(3),
    THERMAL_POLL_SEC: positiveInt.default(60),
    THERMAL_WARN_C: z.coerce.number().default(40),
    THERMAL_CRITICAL_C: z.coerce.number().default(45),
    THERMAL_PAUSE_MIN: positiveInt.default(10),

    RECORDING_ENABLED: bool.default(true),
    RECORDING_SEGMENT_SEC: positiveInt.default(600),
    RECORDING_RETENTION_HOURS: positiveInt.default(24),
    RECORDING_MAX_GB: z.coerce.number().positive().default(20),
    DATA_MAX_GB: z.coerce.number().positive().default(25),
    TIMELAPSE_INTERVAL_MIN: positiveInt.default(15),
    TIMELAPSE_TARGET_SEC: positiveInt.default(20),
    TIMELAPSE_RETENTION_DAYS: positiveInt.default(30),

    TELEGRAM_BOT_TOKEN: optionalString,
    TELEGRAM_ALLOWED_USER_IDS: csvNumbers,

    APNS_KEY_PATH: optionalString,
    APNS_KEY_ID: optionalString,
    APNS_TEAM_ID: optionalString,
    APNS_BUNDLE_ID: optionalString,
    APNS_ENV: z.enum(['sandbox', 'production']).default('sandbox'),

    TAPO_EMAIL: optionalString,
    TAPO_PASSWORD: optionalString,
    TAPO_LIGHT_IP: optionalString,
    TAPO_CHARGER_IP: optionalString,
    /** Nickname of the charger plug in the Tapo app, when the account has several. */
    TAPO_CHARGER_NAME: optionalString,
    /** Home subnets to search for the charger plug; default: Tailscale-advertised routes. */
    TAPO_SCAN_SUBNETS: csvStrings,
    SMART_CHARGING_ENABLED: bool.default(false),
    SMART_CHARGING_MIN_PERCENT: z.coerce.number().int().min(5).max(95).default(40),
    SMART_CHARGING_MAX_PERCENT: z.coerce.number().int().min(10).max(100).default(80),
  })
  .superRefine((env, ctx) => {
    const apnsKeys = ['APNS_KEY_PATH', 'APNS_KEY_ID', 'APNS_TEAM_ID', 'APNS_BUNDLE_ID'] as const;
    const set = apnsKeys.filter((k) => env[k] !== undefined);
    if (set.length > 0 && set.length < apnsKeys.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['APNS_KEY_PATH'],
        message: `APNs cần đủ 4 biến ${apnsKeys.join(', ')} (đang thiếu: ${apnsKeys
          .filter((k) => env[k] === undefined)
          .join(', ')})`,
      });
    }
    if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_ALLOWED_USER_IDS.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['TELEGRAM_ALLOWED_USER_IDS'],
        message: 'Đã đặt TELEGRAM_BOT_TOKEN thì phải có ít nhất một TELEGRAM_ALLOWED_USER_IDS',
      });
    }
    if (
      (env.TAPO_LIGHT_IP || env.TAPO_CHARGER_IP || env.SMART_CHARGING_ENABLED) &&
      (!env.TAPO_EMAIL || !env.TAPO_PASSWORD)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['TAPO_EMAIL'],
        message: 'Dùng smart plug Tapo thì cần TAPO_EMAIL và TAPO_PASSWORD',
      });
    }
    if (env.SMART_CHARGING_MIN_PERCENT >= env.SMART_CHARGING_MAX_PERCENT) {
      ctx.addIssue({
        code: 'custom',
        path: ['SMART_CHARGING_MIN_PERCENT'],
        message: 'SMART_CHARGING_MIN_PERCENT phải nhỏ hơn SMART_CHARGING_MAX_PERCENT',
      });
    }
    if (env.THERMAL_WARN_C >= env.THERMAL_CRITICAL_C) {
      ctx.addIssue({
        code: 'custom',
        path: ['THERMAL_WARN_C'],
        message: 'THERMAL_WARN_C phải nhỏ hơn THERMAL_CRITICAL_C',
      });
    }
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: env.APP_TIMEZONE });
    } catch {
      ctx.addIssue({ code: 'custom', path: ['APP_TIMEZONE'], message: 'Timezone không hợp lệ' });
    }
  });

export type Env = z.infer<typeof envSchema>;

export interface AppConfig {
  env: Env;
  dataDir: string;
  apns?: { keyPath: string; keyId: string; teamId: string; bundleId: string; production: boolean };
  telegram?: { token: string; allowedUserIds: number[] };
  tapo?: { email: string; password: string; lightIp?: string; chargerIp?: string };
  recordingMaxBytes: number;
  dataMaxBytes: number;
}

export class ConfigError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Cấu hình không hợp lệ:\n${issues.map((i) => `  - ${i}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

/**
 * @param baseDir directory that relative paths (DATA_DIR, APNS_KEY_PATH, ...) resolve against;
 *                normally the directory holding the .env file.
 */
export function parseEnv(
  source: NodeJS.ProcessEnv | Record<string, string | undefined>,
  baseDir = process.cwd(),
): AppConfig {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
    );
  }
  const env = result.data;
  return {
    env,
    dataDir: path.resolve(baseDir, env.DATA_DIR),
    apns:
      env.APNS_KEY_PATH && env.APNS_KEY_ID && env.APNS_TEAM_ID && env.APNS_BUNDLE_ID
        ? {
            keyPath: path.resolve(baseDir, env.APNS_KEY_PATH),
            keyId: env.APNS_KEY_ID,
            teamId: env.APNS_TEAM_ID,
            bundleId: env.APNS_BUNDLE_ID,
            production: env.APNS_ENV === 'production',
          }
        : undefined,
    telegram: env.TELEGRAM_BOT_TOKEN
      ? { token: env.TELEGRAM_BOT_TOKEN, allowedUserIds: env.TELEGRAM_ALLOWED_USER_IDS }
      : undefined,
    tapo:
      env.TAPO_EMAIL &&
      env.TAPO_PASSWORD &&
      (env.TAPO_LIGHT_IP || env.TAPO_CHARGER_IP || env.SMART_CHARGING_ENABLED)
        ? {
            email: env.TAPO_EMAIL,
            password: env.TAPO_PASSWORD,
            lightIp: env.TAPO_LIGHT_IP,
            chargerIp: env.TAPO_CHARGER_IP,
          }
        : undefined,
    recordingMaxBytes: Math.floor(env.RECORDING_MAX_GB * 1024 ** 3),
    dataMaxBytes: Math.floor(env.DATA_MAX_GB * 1024 ** 3),
  };
}

/**
 * Locate and load the .env file into process.env (without overriding variables
 * already set by the process manager). Search order: $BIRDMONITOR_ENV_FILE,
 * ./.env, ../.env (so both `npm run dev -w server` and the repo root work).
 */
export function loadDotEnv(cwd = process.cwd()): string | undefined {
  const candidates = [
    process.env.BIRDMONITOR_ENV_FILE,
    path.join(cwd, '.env'),
    path.join(cwd, '..', '.env'),
  ].filter((p): p is string => Boolean(p));
  for (const file of candidates) {
    if (existsSync(file)) {
      process.loadEnvFile(file);
      return file;
    }
  }
  return undefined;
}

export function loadConfig(): AppConfig {
  const envFile = loadDotEnv();
  return parseEnv(process.env, envFile ? path.dirname(envFile) : process.cwd());
}
