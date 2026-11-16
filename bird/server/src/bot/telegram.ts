import { rm } from 'node:fs/promises';
import { Bot, GrammyError, HttpError, InlineKeyboard, InputFile, type Context } from 'grammy';
import type { AppContext } from '../app/context.js';
import type { AlertChannel, AlertDelivery } from '../notify/alert-service.js';
import { AppError, errorMessage } from '../util/errors.js';
import { HELP_TEXT, formatBattery, formatCharger, formatStatus } from './format.js';

const COMMANDS = [
  { command: 'xem', description: 'Chụp ảnh ngay' },
  { command: 'clip', description: 'Quay clip [giây]' },
  { command: 'nghe', description: 'Ghi âm [giây]' },
  { command: 'noi', description: 'Phát âm thanh [tên]' },
  { command: 'im', description: 'Dừng phát, tắt màn hình' },
  { command: 'den', description: 'Đèn on|off' },
  { command: 'nhacnen', description: 'Nhạc nền tự động on|off' },
  { command: 'hoc', description: 'Học nói ngay (dừng: /hoc stop)' },
  { command: 'baocao', description: 'Báo cáo hôm nay' },
  { command: 'pin', description: 'Pin, nhiệt độ' },
  { command: 'sac', description: 'Ổ sạc: on|off|auto|tay' },
  { command: 'trangthai', description: 'Kiểm tra tổng hợp' },
  { command: 'help', description: 'Danh sách lệnh' },
];

function intArg(ctx: Context, fallback: number, min: number, max: number): number {
  const n = Number(String(ctx.match ?? '').trim());
  if (!Number.isFinite(n) || n === 0) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function userMessage(err: unknown): string {
  if (err instanceof AppError) return `⚠️ ${err.message}`;
  return `⚠️ Lỗi: ${errorMessage(err)}`;
}

/**
 * Telegram bot: commands for the owner plus an alert channel. Only users in
 * TELEGRAM_ALLOWED_USER_IDS are served; everyone else is ignored silently.
 */
export class TelegramBot implements AlertChannel {
  readonly name = 'telegram';
  private readonly bot: Bot;
  private running = false;

  constructor(
    private readonly app: AppContext,
    token: string,
    private readonly allowedUserIds: number[],
  ) {
    this.bot = new Bot(token);
    this.setup();
  }

  async start(): Promise<void> {
    await this.bot.api
      .setMyCommands(COMMANDS)
      .catch((err: unknown) =>
        this.app.log.warn({ err: errorMessage(err) }, 'không đặt được danh sách lệnh Telegram'),
      );
    this.running = true;
    void this.bot
      .start({
        drop_pending_updates: true,
        onStart: (me) => this.app.log.info({ bot: me.username }, 'Telegram bot đã chạy'),
      })
      .catch((err: unknown) => {
        this.running = false;
        this.app.log.error({ err: errorMessage(err) }, 'Telegram bot dừng do lỗi');
      });
  }

  async stop(): Promise<void> {
    if (this.running) await this.bot.stop();
    this.running = false;
  }

  private setup(): void {
    const { bot, app } = this;

    // Authorization: silently drop updates from anyone not explicitly allowed.
    bot.use(async (ctx, next) => {
      const id = ctx.from?.id;
      if (id === undefined || !this.allowedUserIds.includes(id)) return;
      await next();
    });

    bot.command(['start', 'help'], (ctx) => ctx.reply(HELP_TEXT, { parse_mode: 'Markdown' }));

    bot.command('xem', async (ctx) => {
      await ctx.replyWithChatAction('upload_photo');
      try {
        const jpeg = app.mjpeg.latestFrame() ?? (await app.capture.snapshot());
        await ctx.replyWithPhoto(new InputFile(jpeg, 'snapshot.jpg'));
      } catch (err) {
        await ctx.reply(userMessage(err));
      }
    });

    bot.command('clip', async (ctx) => {
      const seconds = intArg(ctx, 15, 3, 120);
      await this.longRunning(ctx, `🎬 Đang quay clip ${seconds}s…`, async () => {
        const { file } = await app.capture.recordClip(seconds);
        await ctx.replyWithVideo(new InputFile(file), { supports_streaming: true });
      });
    });

    bot.command('nghe', async (ctx) => {
      const seconds = intArg(ctx, 10, 3, 120);
      await this.longRunning(ctx, `🎙 Đang ghi âm ${seconds}s…`, async () => {
        const file = await app.capture.recordAudio(seconds, 'ogg');
        try {
          await ctx.replyWithVoice(new InputFile(file));
        } finally {
          await rm(file, { force: true });
        }
      });
    });

    bot.command('noi', async (ctx) => {
      const query = String(ctx.match ?? '').trim();
      const sounds = app.library.list();
      if (sounds.length === 0) {
        await ctx.reply('Thư viện âm thanh trống. Thêm âm thanh trong tab Cài đặt trên web/app.');
        return;
      }
      if (!query) {
        const kb = new InlineKeyboard();
        sounds.slice(0, 30).forEach((s, i) => {
          kb.text(`${s.containsBirdVideo ? '🎞' : '🔊'} ${s.name}`, `play:${s.id}`);
          if (i % 2 === 1) kb.row();
        });
        await ctx.reply('Chọn âm thanh để phát:', { reply_markup: kb });
        return;
      }
      const sound = app.library.findByName(query);
      if (!sound) {
        await ctx.reply(`Không tìm thấy "${query}". Gõ /noi để xem danh sách.`);
        return;
      }
      await this.playAndReport(ctx, sound.id);
    });

    bot.callbackQuery(/^play:(.+)$/, async (ctx) => {
      await ctx.answerCallbackQuery();
      await this.playAndReport(ctx, ctx.match[1]!);
    });

    bot.callbackQuery('whistle', async (ctx) => {
      const id =
        app.settings.get().audio.whistleSoundId ??
        app.library.list().find((s) => s.category === 'whistle')?.id;
      if (!id) {
        await ctx.answerCallbackQuery({
          text: 'Chưa chọn tiếng huýt sáo trong Cài đặt',
          show_alert: true,
        });
        return;
      }
      await ctx.answerCallbackQuery({ text: 'Đang phát tiếng huýt sáo…' });
      await this.playAndReport(ctx, id);
    });

    bot.callbackQuery('light_on', async (ctx) => {
      try {
        await app.light.set(
          true,
          'telegram',
          app.settings.get().detection.nightFright.lightAutoOffMin,
        );
        await ctx.answerCallbackQuery({ text: 'Đã bật đèn ngủ' });
      } catch (err) {
        await ctx.answerCallbackQuery({ text: userMessage(err), show_alert: true });
      }
    });

    bot.command('im', async (ctx) => {
      try {
        await app.talkback.stopAll('telegram');
        await ctx.reply('🤫 Đã dừng phát và tắt màn hình.');
      } catch (err) {
        await ctx.reply(userMessage(err));
      }
    });

    bot.command('den', async (ctx) => {
      const arg = String(ctx.match ?? '')
        .trim()
        .toLowerCase();
      if (!['on', 'off', 'bat', 'tat', 'bật', 'tắt'].includes(arg)) {
        await ctx.reply('Dùng: /den on hoặc /den off');
        return;
      }
      const on = ['on', 'bat', 'bật'].includes(arg);
      try {
        await app.light.set(on, 'telegram');
        await ctx.reply(on ? '💡 Đã bật đèn ngủ' : '🌑 Đã tắt đèn ngủ');
      } catch (err) {
        await ctx.reply(userMessage(err));
      }
    });

    bot.command('hoc', async (ctx) => {
      const arg = String(ctx.match ?? '')
        .trim()
        .toLowerCase();
      if (['stop', 'dung', 'dừng'].includes(arg)) {
        app.training.stop();
        await ctx.reply('⏹ Đã dừng buổi học');
        return;
      }
      const lesson = app.training.runSession('telegram');
      try {
        await Promise.race([lesson, new Promise((r) => setTimeout(r, 300))]);
      } catch (err) {
        await ctx.reply(userMessage(err));
        return;
      }
      const cfg = app.settings.get().training;
      await ctx.reply(
        `🎓 Bắt đầu học "${app.training.phrase()?.name ?? ''}" trong ${cfg.sessionMin} phút. Xong sẽ báo kết quả.`,
      );
      lesson.then(
        (s) =>
          void ctx
            .reply(
              `🎓 Xong: phát ${s.plays} lần, vẹt đáp ${s.responses.length} lần${s.note ? ` (${s.note})` : ''}`,
            )
            .catch(() => undefined),
        () => undefined,
      );
    });

    bot.command('baocao', (ctx) => ctx.reply(`📋 Hôm nay\n${app.dailyReport()}`));

    bot.command('nhacnen', async (ctx) => {
      const arg = String(ctx.match ?? '')
        .trim()
        .toLowerCase();
      if (!['on', 'off', 'bat', 'tat', 'bật', 'tắt'].includes(arg)) {
        const a = app.talkback.ambientStatus();
        await ctx.reply(
          `🎵 Nhạc nền: ${a.enabled ? (a.playing ? 'đang phát' : 'bật (chờ lịch)') : 'tắt'}\nDùng: /nhacnen on hoặc /nhacnen off`,
        );
        return;
      }
      const on = ['on', 'bat', 'bật'].includes(arg);
      try {
        const r = await app.scheduler.setAmbientEnabled(on);
        app.events.info('ambient', `${on ? 'Bật' : 'Tắt'} nhạc nền tự động (Telegram)`);
        await ctx.reply(
          !on
            ? '🔇 Đã tắt nhạc nền. Lịch sẽ không tự phát cho tới khi bật lại.'
            : r.started
              ? '🎵 Đã bật nhạc nền, đang phát.'
              : `🎵 Đã bật nhạc nền. ${r.reason ?? ''}`.trim(),
        );
      } catch (err) {
        await ctx.reply(userMessage(err));
      }
    });

    bot.command('pin', async (ctx) => {
      try {
        await app.device.getBatteryInfo();
        await ctx.reply(formatBattery(await app.status.get()));
      } catch (err) {
        await ctx.reply(userMessage(err));
      }
    });

    bot.command('sac', async (ctx) => {
      const arg = String(ctx.match ?? '')
        .trim()
        .toLowerCase();
      const tz = app.config.env.APP_TIMEZONE;
      try {
        if (
          ['on', 'bat', 'bật'].includes(arg) ||
          ['off', 'tat', 'tắt', 'ngat', 'ngắt'].includes(arg)
        ) {
          if (!app.charger) throw new AppError('NOT_CONFIGURED', 'Chưa bật sạc tự động', 409);
          await app.charger.manual(['on', 'bat', 'bật'].includes(arg), 120, 'telegram');
        } else if (arg === 'auto' || arg === 'tay') {
          await app.settings.patch({ charging: { auto: arg === 'auto' } });
        } else if (arg) {
          await ctx.reply('Dùng: /sac, /sac on, /sac off, /sac auto, /sac tay');
          return;
        }
        await ctx.reply(formatCharger(await app.status.get(), tz));
      } catch (err) {
        await ctx.reply(userMessage(err));
      }
    });

    bot.command('trangthai', async (ctx) => {
      await ctx.reply(formatStatus(await app.status.get(), app.config.env.APP_TIMEZONE));
    });

    bot.catch((err) => {
      const e = err.error;
      if (e instanceof GrammyError) app.log.warn({ desc: e.description }, 'Telegram API lỗi');
      else if (e instanceof HttpError)
        app.log.warn({ err: e.message }, 'không kết nối được Telegram');
      else app.log.error({ err: errorMessage(e) }, 'lỗi xử lý lệnh Telegram');
    });
  }

  /** "đang xử lý…" placeholder, edited into the error on failure, deleted on success. */
  private async longRunning(
    ctx: Context,
    placeholder: string,
    work: () => Promise<void>,
  ): Promise<void> {
    const msg = await ctx.reply(placeholder);
    try {
      await work();
      await ctx.api.deleteMessage(msg.chat.id, msg.message_id).catch(() => undefined);
    } catch (err) {
      await ctx.api
        .editMessageText(msg.chat.id, msg.message_id, userMessage(err))
        .catch(() => undefined);
    }
  }

  private async playAndReport(ctx: Context, soundId: string): Promise<void> {
    let msg;
    try {
      const sound = this.app.library.get(soundId);
      const { item, done } = await this.app.talkback.playSound(soundId, 'telegram');
      msg = await ctx.reply(
        item.status === 'queued'
          ? `⏳ Đã xếp hàng "${sound.name}"…`
          : `🔊 Đang phát "${sound.name}"…`,
      );
      const final = await done;
      const text =
        final.status === 'done'
          ? `✅ Đã phát xong "${sound.name}"`
          : final.status === 'cancelled'
            ? `⏹ Đã huỷ "${sound.name}"`
            : `⚠️ Không phát được "${sound.name}": ${final.error ?? 'lỗi không rõ'}`;
      await ctx.api.editMessageText(msg.chat.id, msg.message_id, text).catch(() => undefined);
    } catch (err) {
      if (msg)
        await ctx.api
          .editMessageText(msg.chat.id, msg.message_id, userMessage(err))
          .catch(() => undefined);
      else await ctx.reply(userMessage(err));
    }
  }

  // ------------------------------------------------------------ AlertChannel --

  async send(d: AlertDelivery): Promise<void> {
    const caption = `${d.alert.severity === 'critical' ? '🚨' : d.alert.severity === 'warning' ? '⚠️' : 'ℹ️'} *${escapeMd(d.alert.title)}*\n${escapeMd(d.alert.body)}`;
    const keyboard =
      d.category === 'CONTACT_CALL'
        ? new InlineKeyboard().text('🎵 Phát tiếng huýt sáo', 'whistle')
        : d.category === 'NIGHT_FRIGHT' && this.app.light.available
          ? new InlineKeyboard().text('💡 Bật đèn ngủ', 'light_on')
          : undefined;
    const opts = { caption, parse_mode: 'Markdown' as const, reply_markup: keyboard };
    const failures: unknown[] = [];
    for (const chatId of this.allowedUserIds) {
      try {
        if (d.files.video) {
          await this.bot.api.sendVideo(chatId, new InputFile(d.files.video), {
            ...opts,
            supports_streaming: true,
          });
        } else if (d.files.snapshot) {
          await this.bot.api.sendPhoto(chatId, new InputFile(d.files.snapshot), opts);
        } else {
          await this.bot.api.sendMessage(chatId, caption, {
            parse_mode: 'Markdown',
            reply_markup: keyboard,
          });
        }
        if (d.files.audioOgg) {
          await this.bot.api.sendVoice(chatId, new InputFile(d.files.audioOgg), {
            caption: '🎙 10 giây gần nhất',
          });
        }
      } catch (err) {
        failures.push(err);
      }
    }
    if (failures.length === this.allowedUserIds.length && failures.length > 0) {
      throw new Error(`Telegram: ${errorMessage(failures[0])}`);
    }
  }
}

/** Escape characters with meaning in Telegram's legacy Markdown. */
function escapeMd(s: string): string {
  return s.replace(/([_*`[])/g, '\\$1');
}
