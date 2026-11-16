import { createWriteStream } from 'node:fs';
import { readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  rescaleZones,
  runtimeSettingsPatchSchema,
  scheduleActionSchema,
  type MediaFile,
  type RequestSource,
} from '@birdmonitor/shared';
import type { AppContext } from '../app/context.js';
import { registerDeviceSchema } from '../push/device-registry.js';
import { ANDROID_APK, readAndroidLatest, updateBlockedReason } from '../device/android-update.js';
import { AppError, Errors } from '../util/errors.js';
import type { Auth } from './auth.js';

const MEDIA_TOKEN_TTL_SEC = 12 * 60 * 60;

/** Which client made the request; clients send X-Client: web|ios. */
function sourceOf(req: FastifyRequest): RequestSource {
  const h = String(req.headers['x-client'] ?? '').toLowerCase();
  if (h === 'ios') return 'ios';
  if (h === 'notification') return 'notification';
  return 'web';
}

function parse<T extends z.ZodType>(schema: T, data: unknown): z.infer<T> {
  const r = schema.safeParse(data ?? {});
  if (!r.success) {
    throw Errors.badRequest(
      r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
      r.error.issues,
    );
  }
  return r.data;
}

async function listMedia(dir: string, prefix: string, maxAgeMs?: number): Promise<MediaFile[]> {
  const names = await readdir(dir).catch(() => [] as string[]);
  const out: MediaFile[] = [];
  for (const name of names) {
    if (!/\.(mp4|jpg|m4a|ogg)$/.test(name)) continue;
    const s = await stat(path.join(dir, name)).catch(() => undefined);
    if (!s || (maxAgeMs && Date.now() - s.mtimeMs > maxAgeMs)) continue;
    out.push({
      name,
      path: `${prefix}/${name}`,
      sizeBytes: s.size,
      createdAt: s.mtime.toISOString(),
    });
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function registerRoutes(app: FastifyInstance, ctx: AppContext, auth: Auth): void {
  app.get('/api/health', { config: { public: true } }, async () => ({
    ok: true,
    authRequired: auth.required,
  }));

  app.post('/api/auth/media-token', async () => auth.issueMediaToken(MEDIA_TOKEN_TTL_SEC));

  app.get('/api/status', async () => ctx.status.get());

  /** Battery, temperature and charger every 5 minutes (Thiết bị page). */
  app.get('/api/power/history', async (req) => {
    const { hours } = parse(
      z.object({ hours: z.coerce.number().int().min(1).max(168).default(24) }),
      req.query,
    );
    return { samples: ctx.powerHistory.since(hours) };
  });

  // ---------------------------------------------------------------- camera --
  app.get('/api/snapshot', async (req: FastifyRequest<{ Querystring: { af?: string } }>, reply) => {
    const live = req.query.af ? undefined : ctx.mjpeg.latestFrame();
    const jpeg = live ?? (await ctx.capture.snapshot({ autofocus: req.query.af === '1' }));
    return reply
      .header('content-type', 'image/jpeg')
      .header('cache-control', 'no-store')
      .send(jpeg);
  });

  // The phone app: the first install (open this link on the phone) and updates.
  const androidDir = path.join(ctx.paths.root, 'android');
  app.get('/api/android/latest', async () => (await readAndroidLatest(androidDir)) ?? {});
  app.get('/api/android/apk', async (_req, reply) => {
    if (!(await readAndroidLatest(androidDir))) throw Errors.notFound('app');
    return reply
      .type('application/vnd.android.package-archive')
      .header('content-disposition', `attachment; filename="${ANDROID_APK}"`)
      .header('cache-control', 'no-store')
      .sendFile(ANDROID_APK, androidDir);
  });
  /** The update button on the web: the app downloads and installs the new version. */
  app.post('/api/android/update', async () => {
    const phone = ctx.camera.phone;
    const info = phone.info;
    const latest = await readAndroidLatest(androidDir);
    if (info?.app !== 'BirdMonitor')
      throw new AppError('PHONE_OFFLINE', 'App BirdMonitor trên điện thoại chưa kết nối', 409);
    if (!latest || (info.versionCode ?? 0) >= latest.versionCode)
      throw new AppError('UP_TO_DATE', 'App trên điện thoại đã là bản mới nhất', 409);
    const s = await ctx.status.get();
    const blocked = updateBlockedReason(
      {
        training: s.trainingRunning,
        screen: s.screen?.playing === true,
        call: s.call?.active === true,
        playback: !ctx.queue.isIdle,
      },
      new Date(),
      ctx.config.env.APP_TIMEZONE,
    );
    if (blocked) throw new AppError('UPDATE_BUSY', blocked, 409);
    phone.update();
    ctx.events.info('device', `Bắt đầu cập nhật app điện thoại lên ${latest.versionName}`);
    return { ok: true, version: latest.versionName };
  });

  /** Media for the speaker page; tokens are single-use and short-lived. */
  app.get(
    '/api/speaker/file/:token',
    async (req: FastifyRequest<{ Params: { token: string } }>, reply) => {
      const f = ctx.speakerHub.file(req.params.token);
      if (!f) throw Errors.notFound('file');
      return reply
        .type(f.type)
        .header('cache-control', 'no-store')
        .sendFile(path.basename(f.path), path.dirname(f.path));
    },
  );

  // ----------------------------------------------------- history & health --
  app.get(
    '/api/activity/history',
    async (req: FastifyRequest<{ Querystring: { days?: string } }>) => {
      const days = Math.min(90, Math.max(1, Number(req.query.days) || 30));
      return ctx.activityHistory(days);
    },
  );

  app.get('/api/highlights', async () => ctx.highlights.list(ctx.paths.clips));

  /** Re-check the phone right away and return fresh status. */
  app.post('/api/device/check', async () => {
    await ctx.monitor.checkNow();
    return ctx.status.get();
  });

  /** Switch front/back camera; remembered in settings so restarts keep it. */
  app.post('/api/camera/facing', async (req) => {
    const { facing } = parse(z.object({ facing: z.enum(['front', 'back']) }), req.body);
    await ctx.camera.switchCamera(facing);
    await ctx.settings.patch({ camera: { facing } });
    ctx.events.info(
      'camera',
      `Chuyển sang camera ${facing === 'front' ? 'trước' : 'sau'} (${sourceOf(req)})`,
    );
    return { facing };
  });

  /** Phone camera zoom (100 = 1x … 800 = 8x); remembered in settings. */
  app.post('/api/camera/zoom', async (req) => {
    const { zoom } = parse(z.object({ zoom: z.number().min(100).max(800) }), req.body);
    const before = ctx.settings.get().camera.zoom ?? 100;
    const applied = await ctx.camera.setZoom(zoom);
    // Zones are drawn on the picture: a new zoom moves everything in it, so
    // move them along (visit history keeps going under the same ids).
    const { zones, outOfView } = rescaleZones(ctx.settings.get().zones, before, applied);
    await ctx.settings.patch({ camera: { zoom: applied }, zones });
    return { zoom: applied, zonesNeedRedraw: outOfView.length > 0, outOfView };
  });

  app.post('/api/camera/focus', async () => {
    await ctx.camera.focus();
    return { ok: true };
  });

  app.post('/api/clip', async (req) => {
    const { seconds } = parse(
      z.object({ seconds: z.number().int().min(3).max(120).default(15) }),
      req.body,
    );
    const { file, durationSec } = await ctx.capture.recordClip(seconds);
    const name = path.basename(file);
    ctx.events.info('clip', `Quay clip ${durationSec}s (${sourceOf(req)})`);
    return { name, path: `/api/media/clips/${name}`, durationSec };
  });

  // ------------------------------------------------------------- talkback --
  app.post('/api/talk', async (req, reply) => {
    let audio: Buffer;
    let mime: string;
    if (req.isMultipart()) {
      const file = await req.file({ limits: { fileSize: ctx.config.env.TALK_UPLOAD_MAX_BYTES } });
      if (!file) throw Errors.badRequest('Thiếu file âm thanh (field "audio")');
      audio = await file.toBuffer();
      if (file.file.truncated) throw Errors.badRequest('File ghi âm quá lớn');
      mime = file.mimetype;
    } else {
      if (!Buffer.isBuffer(req.body)) throw Errors.badRequest('Body phải là file âm thanh');
      audio = req.body;
      mime = String(req.headers['content-type'] ?? '');
    }
    const { item } = await ctx.talkback.talk(audio, mime, sourceOf(req));
    return reply.code(202).send({ item });
  });

  app.get('/api/playback', async () => ctx.queue.state());

  app.get('/api/playback/:id', async (req: FastifyRequest<{ Params: { id: string } }>) => {
    const item = ctx.queue.find(req.params.id);
    if (!item) throw Errors.notFound('yêu cầu phát');
    return item;
  });

  app.delete('/api/playback/:id', async (req: FastifyRequest<{ Params: { id: string } }>) => {
    if (!ctx.queue.cancel(req.params.id)) throw Errors.notFound('yêu cầu phát');
    return { ok: true };
  });

  app.post('/api/playback/stop', async (req) => {
    await ctx.talkback.stopAll(sourceOf(req));
    return { ok: true };
  });

  // ---------------------------------------------------------------- sounds --
  app.get('/api/sounds', async () => ctx.library.list());

  app.post('/api/sounds', async (req, reply) => {
    if (!req.isMultipart()) throw Errors.badRequest('Upload bằng multipart/form-data');
    const fields: Record<string, string> = {};
    let tempFile: string | undefined;
    try {
      for await (const part of req.parts({
        limits: { fileSize: ctx.config.env.SOUND_UPLOAD_MAX_BYTES, files: 1 },
      })) {
        if (part.type === 'file') {
          tempFile = path.join(ctx.paths.tmp, `upload-${randomUUID()}`);
          await pipeline(part.file, createWriteStream(tempFile));
          if (part.file.truncated) throw Errors.badRequest('File quá lớn');
          fields.originalName ??= part.filename;
        } else {
          fields[part.fieldname] = String(part.value);
        }
      }
      if (!tempFile) throw Errors.badRequest('Thiếu file (field "file")');
      const meta = parse(
        z.object({
          name: z.string().trim().min(1).max(80),
          category: z.enum(['voice', 'whistle', 'ambient', 'other']).default('other'),
        }),
        {
          name: fields.name || fields.originalName?.replace(/\.[^.]+$/, ''),
          category: fields.category || undefined,
        },
      );
      const sound = await ctx.library.add(tempFile, meta);
      tempFile = undefined; // consumed
      ctx.events.info('sound', `Đã thêm âm thanh "${sound.name}"`);
      return reply.code(201).send(sound);
    } finally {
      if (tempFile) await rm(tempFile, { force: true });
    }
  });

  app.patch('/api/sounds/:id', async (req: FastifyRequest<{ Params: { id: string } }>) => {
    const patch = parse(
      z.object({
        name: z.string().trim().min(1).max(80).optional(),
        category: z.enum(['voice', 'whistle', 'ambient', 'other']).optional(),
        picture: z.string().max(16).optional(),
        containsBirdVideo: z.boolean().optional(),
        companion: z.boolean().optional(),
        lessonOf: z.string().max(40).optional(),
        paused: z.boolean().optional(),
      }),
      req.body,
    );
    const sound = await ctx.library.update(req.params.id, patch);
    if (patch.containsBirdVideo === false && sound.isVideo)
      ctx.events.info('sound', `Đánh dấu video "${sound.name}" không có chim (được chiếu tự động)`);
    if (patch.paused === false) ctx.events.info('sound', `Bật lại "${sound.name}" trong lịch`);
    return sound;
  });

  /** Add a sound or video from a YouTube link (runs in the background). */
  app.post('/api/sounds/import', async (req, reply) => {
    const body = parse(
      z.object({
        url: z.string().trim().min(8).max(500),
        name: z.string().trim().max(80).optional(),
        category: z.enum(['voice', 'whistle', 'ambient', 'other']).default('ambient'),
        video: z.boolean().default(false),
        noBirds: z.boolean().optional(),
        startSec: z.number().min(0).max(36_000).optional(),
        maxMin: z.number().min(1).max(120).default(30),
      }),
      req.body,
    );
    const job = ctx.imports.start(body);
    ctx.events.info('sound', `Đang tải từ link (${sourceOf(req)}): ${job.url}`);
    return reply.code(202).send(job);
  });

  app.get('/api/sounds/imports', async () => ctx.imports.list());

  /** How the bird behaved during music, videos and calls. */
  app.get('/api/reactions', async () => ({ sessions: ctx.reactions.list(100) }));

  /** Nature videos on the phone screen now (same guardrails as the schedule). */
  app.post('/api/screen', async (req) => {
    const { on, soundId, minutes } = parse(
      z.object({
        on: z.boolean(),
        soundId: z.string().nullable().optional(),
        minutes: z.number().int().min(1).max(30).default(15),
      }),
      req.body,
    );
    if (!on) {
      ctx.talkback.stopScreen();
      return { started: false };
    }
    return ctx.talkback.startScreen(sourceOf(req), { soundId, maxSec: minutes * 60 });
  });

  app.delete('/api/sounds/:id', async (req: FastifyRequest<{ Params: { id: string } }>) => {
    const sound = ctx.library.get(req.params.id);
    const file = await ctx.library.remove(req.params.id);
    ctx.adbSink?.invalidate(file);
    const s = ctx.settings.get().audio;
    if (s.ambientSoundId === sound.id || s.whistleSoundId === sound.id) {
      await ctx.settings.patch({
        audio: {
          ambientSoundId: s.ambientSoundId === sound.id ? null : s.ambientSoundId,
          whistleSoundId: s.whistleSoundId === sound.id ? null : s.whistleSoundId,
        },
      });
    }
    ctx.events.info('sound', `Đã xoá âm thanh "${sound.name}"`);
    return { ok: true };
  });

  app.get(
    '/api/sounds/:id/file',
    async (req: FastifyRequest<{ Params: { id: string } }>, reply) => {
      const { file, mimeType } = ctx.library.filePath(req.params.id);
      return reply
        .header('content-type', mimeType)
        .sendFile(path.basename(file), path.dirname(file));
    },
  );

  app.post(
    '/api/sounds/:id/play',
    async (req: FastifyRequest<{ Params: { id: string } }>, reply) => {
      const { confirmBirdVideo } = parse(
        z.object({ confirmBirdVideo: z.boolean().optional() }),
        req.body,
      );
      const { item } = await ctx.talkback.playSound(req.params.id, sourceOf(req), {
        confirmBirdVideo,
      });
      return reply.code(202).send({ item });
    },
  );

  /** Notification action "Phát tiếng huýt sáo": plays the configured whistle sound. */
  app.post('/api/actions/whistle', async (req, reply) => {
    const id =
      ctx.settings.get().audio.whistleSoundId ??
      ctx.library.list().find((s) => s.category === 'whistle')?.id;
    if (!id) throw new AppError('NO_WHISTLE', 'Chưa chọn tiếng huýt sáo trong Cài đặt', 409);
    const { item } = await ctx.talkback.playSound(
      id,
      sourceOf(req) === 'web' ? 'notification' : sourceOf(req),
    );
    return reply.code(202).send({ item });
  });

  // -------------------------------------------------------------- training --
  app.get('/api/training', async () => ({
    running: ctx.training.running,
    phrase: ctx.training.phrase()?.name,
    learned: ctx.training.learned().map((s) => s.name),
    sessions: ctx.training.list(30),
  }));

  /** Start a lesson now; returns as soon as it started (it lasts sessionMin minutes). */
  app.post('/api/training/run', async (req, reply) => {
    const lesson = ctx.training.runSession(sourceOf(req));
    lesson.catch(() => undefined);
    // Surfaces the immediate refusals (night, no phrase, already running).
    await Promise.race([lesson, new Promise((r) => setTimeout(r, 300))]);
    return reply.code(202).send({ started: true });
  });

  /** Curriculum: +1 = "bé đã thuộc", -1 = back one phrase. */
  app.post('/api/training/advance', async (req) => {
    const { delta } = parse(z.object({ delta: z.union([z.literal(1), z.literal(-1)]) }), req.body);
    const phrase = await ctx.training.advance(delta);
    return { stage: ctx.settings.get().training.stage, phrase: phrase?.name };
  });

  app.post('/api/training/stop', async () => {
    ctx.training.stop();
    return { ok: true };
  });

  /** Recorded bouts of whistling outside lessons, newest first. */
  app.get('/api/whistles', async () => ({
    recording: ctx.whistles.recording,
    bouts: ctx.whistles.list(30),
  }));

  app.get('/api/activity', async () => ctx.detection.activityToday());

  app.get('/api/report', async () => ({ text: ctx.dailyReport() }));

  // --------------------------------------------------------------- ambient --
  /** Background music switch. Response says whether music is playing now. */
  app.post('/api/ambient', async (req) => {
    const { on } = parse(z.object({ on: z.boolean() }), req.body);
    const r = await ctx.scheduler.setAmbientEnabled(on);
    ctx.events.info('ambient', `${on ? 'Bật' : 'Tắt'} nhạc nền tự động (${sourceOf(req)})`);
    return { ...ctx.talkback.ambientStatus(), reason: r.started ? undefined : r.reason };
  });

  // ----------------------------------------------------------------- light --
  app.post('/api/light', async (req) => {
    const { on } = parse(z.object({ on: z.boolean() }), req.body);
    await ctx.light.set(on, sourceOf(req));
    return ctx.light.status();
  });

  // ------------------------------------------------------------- charger --
  /** Switch the phone charger plug by hand; auto charging waits holdMinutes. */
  app.post('/api/charger', async (req) => {
    const { on, holdMinutes } = parse(
      z.object({ on: z.boolean(), holdMinutes: z.number().int().min(0).max(1440).default(120) }),
      req.body,
    );
    if (!ctx.charger) {
      throw new AppError('NOT_CONFIGURED', 'Chưa bật sạc tự động (SMART_CHARGING_ENABLED)', 409);
    }
    return ctx.charger.manual(on, holdMinutes, sourceOf(req));
  });

  // --------------------------------------------------------------- history --
  app.get('/api/timelapse', async () => ctx.timelapse.list());

  app.post('/api/timelapse/assemble', async (req) => {
    const { date } = parse(
      z.object({
        date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional(),
      }),
      req.body,
    );
    const file = await ctx.timelapse.assemble(date);
    return { path: `/api/media/timelapse/${path.basename(path.dirname(file))}/timelapse.mp4` };
  });

  app.get('/api/recordings', async () => {
    const day = 24 * 60 * 60_000;
    const [clips, recordings] = await Promise.all([
      listMedia(ctx.paths.clips, '/api/media/clips', day),
      listMedia(ctx.paths.recordings, '/api/media/recordings', day),
    ]);
    return { clips, recordings };
  });

  app.get('/api/alerts', async () => ctx.alerts.recent());

  /** Serves stored media; @fastify/static's sendFile confines paths to the root. */
  app.get(
    '/api/media/:kind/*',
    async (req: FastifyRequest<{ Params: { kind: string; '*': string } }>, reply) => {
      const roots: Record<string, string> = {
        clips: ctx.paths.clips,
        recordings: ctx.paths.recordings,
        alerts: ctx.paths.alerts,
        timelapse: ctx.paths.timelapse,
        training: ctx.paths.training,
        whistles: ctx.paths.whistles,
      };
      const root = roots[req.params.kind];
      const rel = req.params['*'];
      if (!root || !rel || rel.includes('..') || !/^[\w./-]+$/.test(rel))
        throw Errors.notFound('file');
      return reply.header('cache-control', 'private, max-age=3600').sendFile(rel, root);
    },
  );

  // ------------------------------------------------------------- detection --
  app.post('/api/calibrate', async (req) => {
    const { apply } = parse(z.object({ apply: z.boolean().default(false) }), req.body);
    return ctx.detection.calibrate(apply);
  });

  // ------------------------------------------------------------------ push --
  app.post('/api/devices/register', async (req) => {
    const input = parse(registerDeviceSchema, req.body);
    const device = await ctx.registry.register(input);
    return { ok: true, environment: device.environment, apnsConfigured: ctx.apns !== undefined };
  });

  app.delete('/api/devices/:token', async (req: FastifyRequest<{ Params: { token: string } }>) => {
    await ctx.registry.remove(req.params.token);
    return { ok: true };
  });

  app.post('/api/devices/test', async () => {
    if (!ctx.apns) throw Errors.unavailable('APNS_DISABLED', 'Server chưa cấu hình APNs');
    return { delivered: await ctx.apns.sendTest() };
  });

  // -------------------------------------------------------------- settings --
  app.get('/api/settings', async () => ctx.settings.get());

  app.patch('/api/settings', async (req) => {
    const patch = parse(runtimeSettingsPatchSchema, req.body);
    const ambientWasOn = ctx.settings.get().audio.ambientEnabled;
    const next = await ctx.settings.patch(patch);
    if (!ambientWasOn && next.audio.ambientEnabled) ctx.scheduler.resumeAmbientIfDue();
    ctx.events.info('settings', 'Đã cập nhật cài đặt');
    return next;
  });

  app.post(
    '/api/schedule/:action/run',
    async (req: FastifyRequest<{ Params: { action: string } }>) => {
      const action = parse(scheduleActionSchema, req.params.action);
      await ctx.scheduler.runNow(action);
      return { ok: true };
    },
  );

  app.post(
    '/api/schedule/entries/:id/run',
    async (req: FastifyRequest<{ Params: { id: string } }>) => {
      if (!ctx.settings.get().schedule.entries.some((e) => e.id === req.params.id))
        throw Errors.notFound('dòng lịch');
      await ctx.scheduler.runEntryNow(req.params.id);
      return { ok: true };
    },
  );

  app.get(
    '/api/logs',
    async (req: FastifyRequest<{ Querystring: { limit?: string; before?: string } }>) => {
      const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
      return ctx.events.recent(limit, req.query.before);
    },
  );
}
