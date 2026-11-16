import type { AppConfig } from '../config/env.js';
import type { ProcessRegistry } from '../util/process.js';
import type { DaySummary } from '@birdmonitor/shared';
import type { HighlightService } from '../capture/highlights.js';
import type { SpeakerHub } from '../talkback/speaker-hub.js';
import type { PowerWatch } from '../device/power-watch.js';
import type { PlaybackSink } from '../talkback/sinks.js';
import type { CaptureService } from '../capture/capture-service.js';
import type { Timelapse } from '../capture/timelapse.js';
import type { DetectionService } from '../detect/detection-service.js';
import type { AndroidDevice } from '../device/android-device.js';
import type { DeviceMonitor } from '../device/device-monitor.js';
import type { CameraRouter } from '../device/camera-router.js';
import type { EventBus } from '../events/bus.js';
import type { Logger } from '../logger.js';
import type { AlertService } from '../notify/alert-service.js';
import type { SmartCharging } from '../plug/smart-charging.js';
import type { LightService } from '../plug/light-service.js';
import type { ApnsChannel } from '../push/apns-channel.js';
import type { DeviceRegistry } from '../push/device-registry.js';
import type { Scheduler } from '../schedule/scheduler.js';
import type { TrainingService } from '../training/training-service.js';
import type { WhistleWatch } from '../training/whistle-watch.js';
import type { EventLog } from '../storage/event-log.js';
import type { StorageJanitor } from '../storage/janitor.js';
import type { DataPaths } from '../storage/paths.js';
import type { PowerHistory } from '../storage/power-history.js';
import type { SettingsStore, StateStore } from '../storage/stores.js';
import type { AudioHub } from '../stream/audio-hub.js';
import type { MjpegHub } from '../stream/mjpeg-hub.js';
import type { PlaybackQueue } from '../talkback/playback-queue.js';
import type { SoundLibrary } from '../talkback/sound-library.js';
import type { TalkbackService } from '../talkback/talkback-service.js';
import type { StatusService } from './status-service.js';
import type { AdbFileSink } from '../talkback/sinks.js';
import type { CallHub } from '../talkback/call-hub.js';
import type { UrlImporter } from '../talkback/url-import.js';
import type { ReactionMeter } from '../detect/reactions.js';

/** The composition root's product: every service, shared by API, bot and jobs. */
export interface AppContext {
  config: AppConfig;
  /** Long-running child processes (ffmpeg encoders), stopped on shutdown. */
  processes: ProcessRegistry;
  highlights: HighlightService;
  /** Daily summaries, newest first, today included (live). */
  activityHistory: (days: number) => DaySummary[];
  powerHistory: PowerHistory;
  /** Speaker page connections (/ws?role=speaker). */
  speakerHub: SpeakerHub;
  power: PowerWatch;
  /** Route used for sound: AutoSink (speaker page / ADB) or AudioInSink. */
  sink: PlaybackSink;
  log: Logger;
  bus: EventBus;
  paths: DataPaths;
  events: EventLog;
  settings: SettingsStore;
  state: StateStore;
  device: AndroidDevice;
  camera: CameraRouter;
  monitor: DeviceMonitor;
  mjpeg: MjpegHub;
  audio: AudioHub;
  capture: CaptureService;
  timelapse: Timelapse;
  library: SoundLibrary;
  queue: PlaybackQueue;
  talkback: TalkbackService;
  adbSink?: AdbFileSink;
  detection: DetectionService;
  light: LightService;
  /** Phone charger on a Tapo plug; only with SMART_CHARGING_ENABLED. */
  charger?: SmartCharging;
  alerts: AlertService;
  registry: DeviceRegistry;
  apns?: ApnsChannel;
  scheduler: Scheduler;
  training: TrainingService;
  /** Sustained whistling outside lessons, recorded and matched to library whistles. */
  whistles: WhistleWatch;
  reactions: ReactionMeter;
  calls: CallHub;
  imports: UrlImporter;
  /** Today's summary text (also sent at 20:00). */
  dailyReport: () => string;
  janitor: StorageJanitor;
  status: StatusService;
}
