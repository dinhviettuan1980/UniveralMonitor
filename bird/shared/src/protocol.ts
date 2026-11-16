/**
 * Wire protocol shared by the server, the web UI and (by convention) the iOS app.
 * The iOS app mirrors these shapes in Swift (ios/BirdMonitor/Core/Models.swift);
 * keep both in sync when changing anything here.
 */

export type Severity = 'info' | 'warning' | 'critical';

export type RequestSource = 'web' | 'ios' | 'telegram' | 'schedule' | 'notification' | 'system';

export interface BatteryInfo {
  /** 0..100 */
  level: number;
  temperatureC: number;
  charging: boolean;
  plugged: 'ac' | 'usb' | 'wireless' | 'dock' | 'none';
  health: string;
  updatedAt: string;
}

export type ThermalState = 'normal' | 'warm' | 'hot';

export interface DeviceStatus {
  /** target '' = ADB not configured (phone app only). */
  adb: { connected: boolean; target: string; lastError?: string };
  /** The BirdMonitor Android app on the phone (camera, microphone, battery over the Internet). */
  phone?: {
    connected: boolean;
    model?: string;
    android?: string;
    app?: string;
    appName?: string;
    versionCode?: number;
    rooted?: boolean;
    since?: string;
    cameraError?: string;
  };
  /** Where video/audio come from: the phone app or IP Webcam over Tailscale. */
  source?: 'app' | 'ipwebcam';
  camera: {
    alive: boolean;
    consecutiveFailures: number;
    lastOkAt?: string;
    restarting: boolean;
    /** Camera the server keeps selected (settings, else CAMERA_FACING). */
    facing: 'front' | 'back';
    /** Zoom kept by the server, 100 = 1x … 800 = 8x. */
    zoom: number;
  };
  battery?: BatteryInfo;
  thermal: { state: ThermalState; streamPausedUntil?: string; degradedResolution: boolean };
  screenOn?: boolean;
}

export interface DiskStatus {
  totalBytes: number;
  freeBytes: number;
  recordingsBytes: number;
  recordingsCapBytes: number;
}

export type PlaybackKind = 'talk' | 'sound' | 'schedule';
export type PlaybackStatus = 'queued' | 'preparing' | 'playing' | 'done' | 'failed' | 'cancelled';

export interface PlaybackItem {
  id: string;
  kind: PlaybackKind;
  label: string;
  status: PlaybackStatus;
  source: RequestSource;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  durationSec?: number;
  error?: string;
}

export interface PlaybackState {
  current?: PlaybackItem;
  queue: PlaybackItem[];
  maxQueue: number;
}

export interface Banner {
  id: string;
  severity: Severity;
  message: string;
  since: string;
}

export interface MediaBudgetStatus {
  /** Seconds of automated media played today (local day). */
  usedTodaySec: number;
  dailyLimitSec: number;
  /** Seconds of the current uninterrupted automated playback run. */
  continuousSec: number;
  continuousLimitSec: number;
}

/** One speech lesson and the bird's answers recorded in its pauses. */
export interface TrainingSession {
  id: string;
  startedAt: string;
  endedAt?: string;
  soundName: string;
  /** Times the phrase was played. */
  plays: number;
  /** Times an already-learned phrase was played for review. */
  reviews?: number;
  /**
   * `phrase` = what was played just before the bird answered; `whistleSec` and
   * `melody` = how much of the answer was whistled and which library whistle it
   * sounded like (e.g. "giống “Huýt sáo gọi nhau” 3 lần (một đoạn)").
   */
  responses: {
    path: string;
    at: string;
    loudSec: number;
    phrase?: string;
    whistleSec?: number;
    melody?: string;
    /** The answer imitated the phrase being taught (whole or a fragment). */
    imitated?: boolean;
  }[];
  /** Answers that imitated the phrase being taught. */
  imitations?: number;
  /** Why it ended early (budget, owner talking, error…). */
  note?: string;
}

/** Today's vocal activity per local hour (0..23). */
export interface ActivityToday {
  day: string;
  /** Seconds louder than the contact-call threshold. */
  loudSecByHour: number[];
  contactCallsByHour: number[];
  /** Daytime motion samples (one every 15 s) per hour, and how many saw movement. */
  motionSamplesByHour: number[];
  movingByHour: number[];
  /** Visits to each watched zone (by zone id) and the last one. */
  zoneVisits?: Record<string, number>;
  zoneLastAt?: Record<string, string>;
}

/** One past day, for trends (History) and the unusual-inactivity check. */
export interface DaySummary {
  day: string;
  activity: ActivityToday;
  lessons: number;
  answers: number;
}

/**
 * A stretch of sustained whistling outside lessons, recorded from start to end
 * (up to 10 minutes) and compared with the library whistles.
 */
export interface WhistleBout {
  id: string;
  startedAt: string;
  endedAt: string;
  durationSec: number;
  /** Seconds that were actually whistled. */
  whistleSec: number;
  /** /api/media/whistles/<file>.m4a */
  path: string;
  phrases: number;
  unmatched: number;
  /** Library whistles it sounded like, most frequent first. */
  matches: { soundId: string; name: string; count: number; partial: number; bestScore: number }[];
  /** Median pitch of the phrases, Hz. */
  typicalHz?: number;
  /** Vietnamese one-line summary of `matches`. */
  summary: string;
  /** Background music was playing at the time. */
  duringAmbient: boolean;
}

/** A clip recorded automatically when something happened. */
export interface Highlight {
  id: string;
  at: string;
  reason: 'call' | 'motion';
  /** /api/media/clips/<file>.mp4 */
  path: string;
  durationSec: number;
}

export interface AmbientStatus {
  /** Master switch (settings.audio.ambientEnabled). */
  enabled: boolean;
  playing: boolean;
  /** Sound the scheduler will play; undefined when the library has none. */
  soundName?: string;
  /** Seconds played since the current scheduled block (morning/afternoon) started. */
  blockUsedSec: number;
  blockLimitSec: number;
}

/** The phone's power every 5 minutes (GET /api/power/history), kept 7 days. */
export interface PowerSample {
  at: string;
  /** App connected to the server; the readings below are null while it is not. */
  online: boolean;
  level: number | null;
  temperatureC: number | null;
  charging: boolean | null;
  /** Tapo charger plug: on / cut; null when unknown or not set up. */
  plugOn: boolean | null;
}

/** Phone charger on a Tapo plug (smart charging). */
export interface ChargerStatus {
  /** The plug has been found on the home LAN. */
  found: boolean;
  /** Last command or read reached the plug. */
  reachable: boolean;
  /** Plug state as last read; absent when unknown. */
  on?: boolean;
  /** Switch by battery level (runtime setting charging.auto). */
  auto: boolean;
  /** A manual switch holds until then; auto resumes afterwards. */
  holdUntil?: string;
  min: number;
  max: number;
  nickname?: string;
  ip?: string;
}

export interface StatusResponse {
  ok: boolean;
  serverTime: string;
  uptimeSec: number;
  device: DeviceStatus;
  disk: DiskStatus;
  light: { available: boolean; on?: boolean; autoOffAt?: string };
  /** Present only when smart charging is configured (SMART_CHARGING_ENABLED). */
  charger?: ChargerStatus;
  playback: PlaybackState;
  mediaBudget: MediaBudgetStatus;
  ambient: AmbientStatus;
  /** A speech lesson is in progress. */
  trainingRunning: boolean;
  /** Speaker page on the phone (/speaker) and what it reports. */
  speaker: {
    connected: boolean;
    battery?: { level: number; charging: boolean; at: string };
    /** What the open page can do beyond audio ('video', 'picture', 'call'); empty = old page. */
    caps?: string[];
  };
  /** The owner is on a video call with the bird (iOS app → phone screen). */
  call?: { active: boolean; since?: string; video: boolean };
  /** A scheduled nature-video session is showing on the phone screen. */
  screen?: { playing: boolean; soundName?: string; usedTodaySec: number; limitSec: number };
  /** How sound reaches the phone right now. */
  talkRoute: 'speaker' | 'adb' | 'audioin' | 'none';
  lastTriggers: { contactCall?: string; nightFright?: string };
  streams: { videoClients: number; audioClients: number; videoUpstream: boolean };
  banners: Banner[];
}

export type SoundCategory = 'voice' | 'whistle' | 'ambient' | 'other';

export interface Sound {
  id: string;
  name: string;
  category: SoundCategory;
  durationSec: number;
  sizeBytes: number;
  createdAt: string;
  /** True for media that shows other birds; guarded against automated playback. */
  containsBirdVideo: boolean;
  /** Has a picture track (mp4). With containsBirdVideo false the owner confirmed no birds in it. */
  isVideo?: boolean;
  /** Emoji shown full screen on the phone while this sound plays (lessons: 🦋 for "Bướm vàng"). */
  picture?: string;
  /** Where it came from (YouTube link), if imported from a URL. */
  sourceUrl?: string;
  /** A clip of cockatiels the owner wants shown with sound at screen time; preferred over nature videos. */
  companion?: boolean;
  /** A clip shown, without its sound, during the lessons of this phrase (sound id). */
  lessonOf?: string;
  /** Left out of rotation because the bird reacted badly to it (see ReactionSession). */
  paused?: boolean;
  pausedReason?: string;
}

/**
 * How the bird behaved while something played (ambient sound, nature video,
 * video call), compared with the same length of time just before it.
 */
export interface ReactionSession {
  id: string;
  kind: 'ambient' | 'screen' | 'call';
  soundId?: string;
  name: string;
  startedAt: string;
  endedAt: string;
  durationSec: number;
  during: ReactionCounts;
  before: ReactionCounts;
  /** `during` was measured just after it ended: a clip with sound fills the microphone itself. */
  after?: boolean;
  /** One-line verdict in Vietnamese. */
  summary: string;
  /** -1 calmer/no worse, 0 same, 1 more agitated (more calling). */
  verdict: -1 | 0 | 1;
}

export interface ReactionCounts {
  /** Contact-call alerts. */
  calls: number;
  /** Seconds above the loudness threshold. */
  loudSec: number;
  /** Seconds the bird was seen moving. */
  movingSec: number;
  /** Seconds of whistling picked up by the pitch tracker. */
  whistleSec: number;
}

/** A YouTube (or other URL) import running in the background. */
export interface SoundImport {
  id: string;
  url: string;
  name: string;
  status: 'downloading' | 'converting' | 'done' | 'failed';
  startedAt: string;
  soundId?: string;
  error?: string;
}

export type AlertType =
  | 'contact_call'
  | 'night_fright'
  | 'camera_down'
  | 'adb_down'
  | 'thermal'
  | 'disk'
  | 'reminder'
  | 'timelapse'
  | 'info';

export interface AlertEvent {
  id: string;
  type: AlertType;
  severity: Severity;
  title: string;
  body: string;
  at: string;
  /** Relative API path, e.g. /api/media/alerts/<id>.jpg */
  snapshotPath?: string;
  audioPath?: string;
}

export interface LogEntry {
  id: string;
  at: string;
  level: 'info' | 'warn' | 'error';
  category: string;
  message: string;
}

export interface MediaFile {
  name: string;
  /** Relative API path that serves the file. */
  path: string;
  sizeBytes: number;
  createdAt: string;
  durationSec?: number;
}

export interface TimelapseDay {
  date: string;
  frames: number;
  video?: MediaFile;
}

export interface CalibrationResult {
  durationSec: number;
  noiseFloorDb: number;
  p95Db: number;
  maxDb: number;
  suggestedThresholdDb: number;
}

export interface ApiErrorBody {
  error: { code: string; message: string; details?: unknown };
}

/** Server → client WebSocket messages. */
export type WsServerMessage =
  | { type: 'hello'; status: StatusResponse }
  | { type: 'status'; status: StatusResponse }
  | { type: 'audio_level'; rmsDb: number; peakDb: number; at: number }
  | { type: 'alert'; alert: AlertEvent }
  | { type: 'playback'; playback: PlaybackState }
  | { type: 'log'; entry: LogEntry };

/** Client → server WebSocket messages. */
export type WsClientMessage =
  { type: 'ping' } | { type: 'subscribe_audio_level'; enabled: boolean };

export const WS_PATH = '/ws';
export const API_PREFIX = '/api';
