import type { AppConfig } from '../config/env.js';
import type { Logger } from '../logger.js';
import { createServer } from '../api/server.js';
import { TelegramBot } from '../bot/telegram.js';
import { CaptureService } from '../capture/capture-service.js';
import type { FfmpegBins } from '../capture/ffmpeg.js';
import { RollingRecorder } from '../capture/rolling-recorder.js';
import { Timelapse } from '../capture/timelapse.js';
import { DetectionService } from '../detect/detection-service.js';
import { Adb } from '../device/adb.js';
import { AndroidDevice } from '../device/android-device.js';
import { Banners } from '../device/banners.js';
import { DeviceMonitor } from '../device/device-monitor.js';
import { CameraRouter } from '../device/camera-router.js';
import { IpWebcamClient } from '../device/ipwebcam-client.js';
import { LanTunnel } from '../device/lan-tunnel.js';
import { PhoneLink } from '../device/phone-link.js';
import { EventBus } from '../events/bus.js';
import { AlertService } from '../notify/alert-service.js';
import { LightService } from '../plug/light-service.js';
import { SmartCharging } from '../plug/smart-charging.js';
import { findTapoPlug, tailscaleRoutes } from '../plug/tapo-finder.js';
import { TapoPlug } from '../plug/tapo.js';
import { ApnsChannel } from '../push/apns-channel.js';
import { DeviceRegistry } from '../push/device-registry.js';
import { GUARDRAILS, screenOnBlockedReason } from '../schedule/guardrails.js';
import { AutoReply } from '../detect/auto-reply.js';
import { AmbientSegments } from '../talkback/ambient-segments.js';
import { MelodyLibrary } from '../training/melodies.js';
import { TrainingService } from '../training/training-service.js';
import { WhistleWatch } from '../training/whistle-watch.js';
import { LOW_BATTERY_PERCENT, PowerWatch } from '../device/power-watch.js';
import { AutoSink, SpeakerHub, SpeakerSink } from '../talkback/speaker-hub.js';
import { localDate, localParts } from '../util/time.js';
import { buildDailyReport } from './daily-report.js';
import path from 'node:path';
import type { ActivityToday, DaySummary } from '@birdmonitor/shared';
import { HighlightService } from '../capture/highlights.js';
import { assessHealth } from '../detect/health-watch.js';
import { ActivityHistory } from '../storage/activity-history.js';
import { POWER_SAMPLE_MS, PowerHistory } from '../storage/power-history.js';
import { Scheduler } from '../schedule/scheduler.js';
import { EventLog } from '../storage/event-log.js';
import { StorageJanitor } from '../storage/janitor.js';
import { DataPaths } from '../storage/paths.js';
import { SettingsStore, StateStore } from '../storage/stores.js';
import { AudioHub } from '../stream/audio-hub.js';
import { MjpegHub } from '../stream/mjpeg-hub.js';
import { PlaybackQueue } from '../talkback/playback-queue.js';
import { AdbFileSink, AudioInSink, type PlaybackSink } from '../talkback/sinks.js';
import { SoundLibrary } from '../talkback/sound-library.js';
import { CallHub } from '../talkback/call-hub.js';
import { UrlImporter } from '../talkback/url-import.js';
import { ReactionMeter } from '../detect/reactions.js';
import { TalkbackService } from '../talkback/talkback-service.js';
import { errorMessage } from '../util/errors.js';
import { ProcessRegistry } from '../util/process.js';
import type { AppContext } from './context.js';
import { Lifecycle } from './lifecycle.js';
import { StatusService } from './status-service.js';

/** Composition root: builds every service, wires events, starts background work. */
export async function bootstrap(config: AppConfig, log: Logger): Promise<AppContext> {
  const env = config.env;
  const tz = env.APP_TIMEZONE;
  const lifecycle = new Lifecycle(log);
  lifecycle.installSignalHandlers();

  const paths = new DataPaths(config.dataDir);
  await paths.ensure();
  const processes = new ProcessRegistry(log);
  lifecycle.onShutdown('child-processes', () => processes.shutdown(), 8000);

  const bus = new EventBus();
  const events = new EventLog(paths.eventLogFile, bus, log);
  await events.load();
  lifecycle.onShutdown('event-log', () => events.flush());
  const settings = new SettingsStore(paths, bus);
  await settings.load();
  const state = new StateStore(paths);
  await state.load();
  const bins: FfmpegBins = { ffmpeg: env.FFMPEG_BIN, ffprobe: env.FFPROBE_BIN };

  // ---- notifications (channels added below)
  const alerts = new AlertService(paths, bins, bus, log.child({ component: 'alerts' }));
  await alerts.start();
  lifecycle.onShutdown('alerts', () => alerts.stop());

  // Charger/battery alerts, fed by the phone app, ADB and the speaker page.
  const power = new PowerWatch(
    alerts,
    env.SMART_CHARGING_ENABLED
      ? Math.min(LOW_BATTERY_PERCENT, env.SMART_CHARGING_MIN_PERCENT - 5)
      : LOW_BATTERY_PERCENT,
  );

  // ---- device: the BirdMonitor Android app connects out (camera, mic, battery); IP Webcam +
  // ADB over Tailscale only when ANDROID_HOST is set (old setup, fallback).
  const phone = new PhoneLink(
    bus,
    log.child({ component: 'phone' }),
    {
      video: {
        size: env.VIDEO_RESOLUTION,
        fps: env.PHONE_VIDEO_FPS,
        quality: env.PHONE_JPEG_QUALITY,
      },
      facing: settings.get().camera.facing ?? env.CAMERA_FACING,
      zoom: settings.get().camera.zoom ?? 100,
    },
    (s) => {
      if (s.level !== undefined)
        power.feed({ level: Math.round(s.level), charging: s.charging ?? false, at: s.at });
    },
  );
  phone.onUpdateStatus = (message) => events.info('device', `Cập nhật app điện thoại: ${message}`);
  phone.start();
  lifecycle.onShutdown('phone', () => phone.stop());
  const adb = new Adb({
    bin: env.ADB_BIN,
    target: `${env.ANDROID_HOST ?? 'none'}:${env.ADB_PORT}`,
    timeoutMs: env.ADB_COMMAND_TIMEOUT_MS,
    log: log.child({ component: 'adb' }),
  });
  const device = new AndroidDevice({
    adb,
    phone,
    mediaDir: env.ANDROID_MEDIA_DIR,
    playerComponent: env.ANDROID_AUDIO_PLAYER_COMPONENT,
    log,
    screenOnGuard: () => screenOnBlockedReason(new Date(), tz),
  });
  const camera = new CameraRouter(
    phone,
    env.ANDROID_HOST
      ? new IpWebcamClient({
          host: env.ANDROID_HOST,
          port: env.IPWEBCAM_PORT,
          username: env.IPWEBCAM_USERNAME,
          password: env.IPWEBCAM_PASSWORD,
          rtspPath: env.IPWEBCAM_RTSP_PATH,
        })
      : undefined,
  );
  const banners = new Banners(bus);
  const speakerHub = new SpeakerHub(
    bus,
    power,
    log.child({ component: 'speaker' }),
    alerts,
    () => monitor?.status().adb.connected ?? false,
  );
  speakerHub.start();
  lifecycle.onShutdown('speaker', () => speakerHub.stop());

  // Monitor is created before the hubs because hubs consult its thermal pause.
  // eslint-disable-next-line prefer-const
  let monitor: DeviceMonitor;
  const pausedReason = () =>
    monitor?.isStreamPaused ? 'Camera đang tạm dừng vì điện thoại quá nóng' : undefined;
  const mjpeg = new MjpegHub(camera, {
    name: 'video',
    log,
    bus,
    pausedReason,
    onUpstreamError: () => monitor?.poke(),
  });
  const audio = new AudioHub(camera, { name: 'audio', log, bus, pausedReason, idleCloseMs: 1000 });
  // The phone app came or went: switch the live streams to the right source now.
  let phoneWasUp = false;
  bus.on('status.changed', (reason) => {
    if (reason !== 'phone' || phone.connected === phoneWasUp) return;
    phoneWasUp = phone.connected;
    if (phone.connected || camera.hasIpWebcam) {
      mjpeg.restartUpstream();
      audio.restartUpstream();
    }
    if (phone.connected) monitor.poke();
  });
  monitor = new DeviceMonitor({
    device,
    camera,
    adbEnabled: Boolean(env.ANDROID_HOST),
    bus,
    banners,
    alerts,
    events,
    log: log.child({ component: 'monitor' }),
    watchdogIntervalSec: env.WATCHDOG_INTERVAL_SEC,
    failsBeforeRestart: env.WATCHDOG_FAILS_BEFORE_RESTART,
    thermalPollSec: env.THERMAL_POLL_SEC,
    thermalWarnC: env.THERMAL_WARN_C,
    thermalCriticalC: env.THERMAL_CRITICAL_C,
    thermalPauseMin: env.THERMAL_PAUSE_MIN,
    power,
    resolution: env.VIDEO_RESOLUTION,
    degradedResolution: env.VIDEO_RESOLUTION_DEGRADED,
    cameraFacing: () => settings.get().camera.facing ?? env.CAMERA_FACING,
    cameraZoom: () => settings.get().camera.zoom ?? 100,
  });
  bus.on('status.changed', (reason) => {
    if (reason === 'thermal' && monitor.isStreamPaused) {
      mjpeg.stopAll('Camera tạm dừng vì quá nhiệt');
    }
  });
  lifecycle.onShutdown('streams', async () => {
    await mjpeg.shutdown();
    await audio.shutdown();
  });

  const capture = new CaptureService({
    camera,
    audioHub: audio,
    mjpegHub: mjpeg,
    latestFrame: () => mjpeg.latestFrame(),
    paths,
    bins,
    log,
    timezone: tz,
    unavailableReason: pausedReason,
  });
  const timelapse = new Timelapse(
    capture,
    paths,
    bins,
    log,
    tz,
    env.TIMELAPSE_TARGET_SEC,
    env.TIMELAPSE_RETENTION_DAYS,
  );

  // ---- talkback
  const library = new SoundLibrary(paths, bins, log);
  await library.load();
  const reactions = new ReactionMeter({
    paths,
    library,
    events,
    alerts,
    bus,
    log: log.child({ component: 'reactions' }),
  });
  await reactions.load();
  const imports = new UrlImporter({
    bin: env.YTDLP_BIN,
    tmpDir: paths.tmp,
    library,
    events,
    bus,
    log: log.child({ component: 'url-import' }),
  });
  let adbSink: AdbFileSink | undefined;
  let sink: PlaybackSink;
  if (env.TALKBACK_SINK === 'audioin') {
    sink = new AudioInSink(camera.ipWebcam, device, bins, paths.tmp, log);
  } else {
    adbSink = new AdbFileSink(device, log);
    // Speaker page when it is open, ADB otherwise (see AutoSink).
    sink = new AutoSink(
      new SpeakerSink(speakerHub),
      () => speakerHub.connected,
      adbSink,
      () => monitor.status().adb.connected,
    );
  }
  const queue = new PlaybackQueue(
    sink,
    env.TALKBACK_MAX_QUEUE,
    (s) => {
      bus.emit('playback', s);
      bus.emit('status.changed', 'playback');
    },
    (item) => {
      if (item.status === 'failed')
        events.error('playback', `Không phát được "${item.label}": ${item.error}`);
    },
  );
  // Sound to the bird failing (speaker page closed, ADB down, Wi-Fi drops): tell
  // the owner, at most every 12 hours, instead of failing silently for days.
  let soundProblemAlertAt = 0;
  const soundProblem = (what: string, reason: string) => {
    if (Date.now() - soundProblemAlertAt < 12 * 3600_000) return;
    soundProblemAlertAt = Date.now();
    void alerts.raise({
      type: 'info',
      severity: 'warning',
      title: `${what} không phát được`,
      body: `${reason}. Nếu lỗi lặp lại, kiểm tra app BirdMonitor trên điện thoại cạnh lồng còn chạy không.`,
      important: true,
    });
  };

  const talkback = new TalkbackService({
    queue,
    sink,
    library,
    device,
    settings,
    state,
    events,
    paths,
    bins,
    log,
    timezone: tz,
    talkMaxSeconds: env.TALK_MAX_SECONDS,
    onAmbientChange: () => bus.emit('status.changed', 'ambient'),
    onAmbientError: (reason) => soundProblem('Nhạc nền', reason),
    segments: new AmbientSegments({
      bins,
      dir: paths.ambientCache,
      log: log.child({ component: 'ambient' }),
    }),
    reactions,
    // Music comes back after the nature videos (scheduler assigned below).
    onScreenEnd: () => void scheduler?.resumeAmbientIfDue(),
  });
  const calls = new CallHub({
    speaker: speakerHub,
    queue,
    settings,
    events,
    bus,
    log: log.child({ component: 'call' }),
    timezone: tz,
    reactions,
  });
  lifecycle.onShutdown('playback', async () => {
    calls.end('Server khởi động lại');
    talkback.stopScreen();
    talkback.stopAmbient('shutdown');
    await queue.stopAll();
  });

  // ---- plugs: reached through the phone app on the home Wi‑Fi when it is
  // connected, else directly (Tailscale subnet route through the phone).
  const lan = new LanTunnel(phone, log.child({ component: 'lan' }));
  lifecycle.onShutdown('lan-tunnel', () => lan.close());
  const viaPhone = (ip: string) => (lan.available ? lan.address(ip) : Promise.resolve(undefined));
  const lightPlug = config.tapo?.lightIp
    ? new TapoPlug(config.tapo.email, config.tapo.password, config.tapo.lightIp, log, viaPhone)
    : undefined;
  const light = new LightService(lightPlug, bus, events, log);
  lifecycle.onShutdown('light', () => light.shutdown());
  void light.refresh();
  let charger: SmartCharging | undefined;
  if (env.SMART_CHARGING_ENABLED && config.tapo) {
    const tapo = config.tapo;
    const chargerLog = log.child({ component: 'charging' });
    charger = new SmartCharging({
      plug: new TapoPlug(tapo.email, tapo.password, tapo.chargerIp, chargerLog, viaPhone),
      power,
      min: env.SMART_CHARGING_MIN_PERCENT,
      max: env.SMART_CHARGING_MAX_PERCENT,
      events,
      alerts,
      log: chargerLog,
      isAuto: () => settings.get().charging.auto,
      onChange: () => bus.emit('status.changed', 'charger'),
      intervalMs: 2 * 60_000,
      // A fixed TAPO_CHARGER_IP is used as is; otherwise the plug is found on the
      // home LAN: scanned by the phone app, or over Tailscale (subnet router).
      find: tapo.chargerIp
        ? undefined
        : async () =>
            findTapoPlug({
              email: tapo.email,
              password: tapo.password,
              lan: lan.available
                ? { hosts: () => phone.lanScan(80), address: (ip) => lan.address(ip) }
                : undefined,
              subnets: lan.available
                ? []
                : env.TAPO_SCAN_SUBNETS.length
                  ? env.TAPO_SCAN_SUBNETS
                  : await tailscaleRoutes(),
              name: env.TAPO_CHARGER_NAME,
              exclude: tapo.lightIp ? [tapo.lightIp] : [],
              log: chargerLog,
            }),
    });
    const started = charger;
    started.start();
    lifecycle.onShutdown('smart-charging', () => started.stop());
    // At boot the scan usually runs before the phone app is back: retry on connect.
    bus.on('status.changed', (reason) => {
      if (reason === 'phone' && phone.connected) void started.rescan();
    });
  }

  // ---- storage
  let recorder: RollingRecorder | undefined;
  const janitor = new StorageJanitor({
    paths,
    log,
    recordingsRetentionMs: env.RECORDING_RETENTION_HOURS * 3_600_000,
    recordingsMaxBytes: config.recordingMaxBytes,
    dataMaxBytes: config.dataMaxBytes,
    timelapseRetentionMs: env.TIMELAPSE_RETENTION_DAYS * 86_400_000,
  });
  janitor.start();
  lifecycle.onShutdown('janitor', () => janitor.stop());

  // ---- push
  const registry = new DeviceRegistry(paths);
  await registry.load();
  let apns: ApnsChannel | undefined;
  if (config.apns) {
    try {
      apns = await ApnsChannel.create(config.apns, registry, log.child({ component: 'apns' }));
      alerts.addChannel(apns);
      lifecycle.onShutdown('apns', () => apns?.close());
    } catch (err) {
      log.error({ err: errorMessage(err) }, 'Không khởi tạo được APNs (kiểm tra APNS_KEY_PATH)');
      banners.set('apns', 'warning', `APNs lỗi cấu hình: ${errorMessage(err)}`);
    }
  }

  const autoReply = new AutoReply({
    settings,
    talkback,
    library,
    events,
    log: log.child({ component: 'auto-reply' }),
  });
  lifecycle.onShutdown('auto-reply', () => autoReply.stop());

  const activityHistoryStore = new ActivityHistory(path.join(paths.root, 'activity-history.json'));
  await activityHistoryStore.load();
  const powerHistory = new PowerHistory(path.join(paths.root, 'power-history.json'));
  await powerHistory.load();
  const highlights = new HighlightService({
    file: path.join(paths.root, 'highlights.json'),
    record: (s) => capture.recordClip(s),
    settings,
    log: log.child({ component: 'highlights' }),
    timezone: tz,
  });
  await highlights.load();
  // `training` is created below; summaries only run once the service is up.
  // eslint-disable-next-line prefer-const
  let training: TrainingService;
  const summarize = (activity: ActivityToday): DaySummary => {
    const lessons = (training?.list(90) ?? []).filter(
      (s) => localDate(new Date(s.startedAt), tz) === activity.day,
    );
    return {
      day: activity.day,
      activity,
      lessons: lessons.length,
      answers: lessons.reduce((n, s) => n + s.responses.length, 0),
    };
  };

  const detection = new DetectionService({
    onHighlight: (reason) => void highlights.trigger(reason),
    onActivity: (activity) => void activityHistoryStore.upsert(summarize(activity)),
    onContactCall: () => autoReply.onContactCall(),
    onSignal: (kind, weight) => reactions.signal(kind, weight),
    ownSoundPlaying: () => talkback.screenAudible,
    audioHub: audio,
    camera,
    capture,
    light,
    alerts,
    settings,
    state,
    bus,
    events,
    bins,
    log: log.child({ component: 'detect' }),
    timezone: tz,
  });

  // Lessons pause ambient music and resume it afterwards (scheduler assigned below).
  // eslint-disable-next-line prefer-const
  let scheduler: Scheduler;
  const melodies = new MelodyLibrary({
    library,
    bins,
    paths,
    log: log.child({ component: 'melodies' }),
  });
  training = new TrainingService({
    melodies,
    onPlaybackFailed: (reason) => soundProblem('Buổi học', reason),
    talkback,
    library,
    audioHub: audio,
    settings,
    paths,
    bins,
    events,
    bus,
    log: log.child({ component: 'training' }),
    timezone: tz,
    beforeSession: () => talkback.stopAmbient('training'),
    afterSession: () => void scheduler?.resumeAmbientIfDue(),
  });
  await training.load();
  lifecycle.onShutdown('training', () => training.stop());

  const whistles = new WhistleWatch({
    audioHub: audio,
    melodies,
    speakerBusy: () => !queue.isIdle || training.running !== undefined || talkback.screenAudible,
    ambientPlaying: () => talkback.ambientActive,
    paths,
    bins,
    events,
    alerts,
    bus,
    log: log.child({ component: 'whistle' }),
    timezone: tz,
    onWhistle: (sec) => reactions.signal('whistle', sec),
  });
  await whistles.load();

  const dailyReport = () => {
    const today = localDate(new Date(), tz);
    const todayEvents = events.recent(500).filter((e) => localDate(new Date(e.at), tz) === today);
    return buildDailyReport({
      activity: detection.activityToday(),
      training: training.today(),
      automatedMediaSec: talkback.mediaBudget.snapshot().usedSec,
      dailyLimitSec: GUARDRAILS.DAILY_AUTOMATED_MEDIA_SEC,
      nightFrights: todayEvents.filter((e) => e.category === 'detect' && e.level === 'error')
        .length,
      cameraOutages: todayEvents.filter((e) => e.category === 'camera' && e.level === 'error')
        .length,
      zones: settings.get().zones.map((z) => ({
        name: z.name,
        kind: z.kind,
        visits: detection.activityToday().zoneVisits?.[z.id] ?? 0,
      })),
      teaching: (() => {
        const t = settings.get().training;
        const phrase = training.phrase()?.name;
        if (!phrase) return undefined;
        return t.curriculum.length
          ? `${phrase} (câu ${Math.min(t.stage, t.curriculum.length - 1) + 1}/${t.curriculum.length})`
          : phrase;
      })(),
    });
  };

  // Health check: today vs the usual for the same hours; one alert per rule per day.
  const healthAlerted = new Set<string>();
  const healthCheck = async () => {
    if (!settings.get().health.alerts) return;
    const today = detection.activityToday();
    const hour = localParts(new Date(), tz).hour;
    for (const f of assessHealth(
      today,
      activityHistoryStore.before(today.day, 7),
      hour,
      settings.get().zones,
    )) {
      const key = `${today.day}:${f.rule}`;
      if (healthAlerted.has(key)) continue;
      healthAlerted.add(key);
      events.warn('health', f.title);
      await alerts.raise({
        type: 'info',
        severity: 'warning',
        title: f.title,
        body: f.body,
        important: true,
      });
    }
  };
  const activityHistory = (days: number): DaySummary[] => {
    const today = summarize(detection.activityToday());
    return [today, ...activityHistoryStore.list(days).filter((d) => d.day !== today.day)].slice(
      0,
      days,
    );
  };

  scheduler = new Scheduler({
    training,
    dailyReport,
    healthCheck,
    settings,
    talkback,
    light,
    device,
    timelapse,
    janitor,
    alerts,
    events,
    log: log.child({ component: 'schedule' }),
    timezone: tz,
    timelapseIntervalMin: env.TIMELAPSE_INTERVAL_MIN,
  });

  const status = new StatusService({
    monitor,
    banners,
    light,
    janitor,
    state,
    mjpeg,
    audio,
    queue,
    talkback,
    training,
    speakerHub,
    calls,
    power,
    charger,
    sink: sink as { name: string; route?: () => 'speaker' | 'adb' | undefined },
  });

  const ctx: AppContext = {
    config,
    processes,
    highlights,
    activityHistory,
    powerHistory,
    speakerHub,
    power,
    sink,
    log,
    bus,
    paths,
    events,
    settings,
    state,
    device,
    camera,
    monitor,
    mjpeg,
    audio,
    capture,
    timelapse,
    library,
    queue,
    talkback,
    adbSink,
    detection,
    light,
    charger,
    alerts,
    registry,
    apns,
    scheduler,
    training,
    whistles,
    reactions,
    calls,
    imports,
    dailyReport,
    janitor,
    status,
  };

  // ---- HTTP
  const { app, ws } = await createServer(ctx);
  await app.listen({ host: env.HTTP_HOST, port: env.HTTP_PORT });
  lifecycle.onShutdown('http', async () => {
    ws.stop();
    await app.close();
  });

  // ---- background work (after the API is up so /api/status works during slow device startup)
  void monitor
    .start()
    .catch((err: unknown) => log.error({ err: errorMessage(err) }, 'monitor start lỗi'));
  lifecycle.onShutdown('monitor', () => monitor.stop());
  detection.start();
  lifecycle.onShutdown('detection', () => detection.stop());

  // Battery history for the Thiết bị page: first sample once the phone had a
  // minute to reconnect, then every 5 minutes.
  const samplePower = () =>
    void status
      .get()
      .then((s) => powerHistory.record(s))
      .catch((err: unknown) => log.warn({ err: errorMessage(err) }, 'ghi lịch sử pin lỗi'));
  const firstPowerSample = setTimeout(samplePower, 60_000);
  const powerTimer = setInterval(samplePower, POWER_SAMPLE_MS);
  lifecycle.onShutdown('power-history', () => {
    clearTimeout(firstPowerSample);
    clearInterval(powerTimer);
  });
  whistles.start();
  lifecycle.onShutdown('whistles', () => whistles.stop(), 15_000);
  scheduler.start();
  lifecycle.onShutdown('scheduler', () => scheduler.stop());
  if (env.RECORDING_ENABLED) {
    recorder = new RollingRecorder({
      camera,
      dir: paths.recordings,
      bins,
      processes,
      log,
      segmentSec: env.RECORDING_SEGMENT_SEC,
      retentionMs: env.RECORDING_RETENTION_HOURS * 3_600_000,
      maxBytes: config.recordingMaxBytes,
      pausedReason,
    });
    recorder.start();
    lifecycle.onShutdown('recorder', () => recorder?.stop(), 8000);
  }

  if (config.telegram) {
    const bot = new TelegramBot(ctx, config.telegram.token, config.telegram.allowedUserIds);
    alerts.addChannel(bot);
    await bot.start();
    lifecycle.onShutdown('telegram', () => bot.stop());
  }

  if (settings.invalidCopy) {
    events.warn(
      'system',
      `Không đọc được cài đặt, đã về mặc định. Bản cũ: ${settings.invalidCopy}`,
    );
    void alerts.raise({
      type: 'info',
      severity: 'warning',
      title: 'Cài đặt đã bị đặt lại về mặc định',
      body: `Server không đọc được file cài đặt (thường do chạy bản code cũ hơn), nên lịch, bài học và các ngưỡng đang ở mặc định. Bản cũ còn ở ${settings.invalidCopy}.`,
      important: true,
    });
  }
  events.info('system', 'BirdMonitor đã khởi động');
  log.info(
    {
      port: env.HTTP_PORT,
      dataDir: paths.root,
      android: env.ANDROID_HOST ? adb.target : 'app only',
      sink: sink.name,
      telegram: Boolean(config.telegram),
      apns: Boolean(apns),
      light: light.available,
      recording: env.RECORDING_ENABLED,
    },
    'BirdMonitor đã khởi động',
  );
  return ctx;
}
