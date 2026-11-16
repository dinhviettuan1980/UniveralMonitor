import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ReactionCounts, ReactionSession } from '@birdmonitor/shared';
import type { EventBus } from '../events/bus.js';
import type { Logger } from '../logger.js';
import type { AlertSink } from '../notify/types.js';
import type { EventLog } from '../storage/event-log.js';
import { JsonStore } from '../storage/json-store.js';
import type { DataPaths } from '../storage/paths.js';
import type { SoundLibrary } from '../talkback/sound-library.js';
import { errorMessage } from '../util/errors.js';

export type ReactionSignal = 'call' | 'loud' | 'moving' | 'whistle';
type SessionKind = ReactionSession['kind'];

/** Signals kept in memory; long enough for a 45-minute session plus its baseline. */
const KEEP_MS = 3 * 60 * 60_000;
/** Shorter sessions say nothing (a preempted piece, a call that did not connect). */
export const MIN_SESSION_SEC = 120;
/** A baseline shorter than this is not worth comparing with. */
const MIN_BASELINE_SEC = 300;
const MAX_SESSIONS = 200;
/** This many bad sessions in a row take a sound out of rotation. */
export const PAUSE_AFTER_BAD = 3;

const storeSchema = z.object({ sessions: z.array(z.custom<ReactionSession>()) });

/**
 * Agitation: each contact call weighs like 30 loud seconds. Loudness is left
 * out for ambient sound, because the music itself reaches the microphone.
 */
export function agitation(c: ReactionCounts, kind: SessionKind): number {
  return c.calls * 30 + (kind === 'ambient' ? 0 : c.loudSec);
}

/** 1 = clearly more agitated than before, -1 = clearly calmer, 0 = about the same. */
export function verdictOf(
  during: ReactionCounts,
  before: ReactionCounts,
  kind: SessionKind,
): -1 | 0 | 1 {
  const d = agitation(during, kind);
  const b = agitation(before, kind);
  if (d > b * 1.5 + 20) return 1;
  if (d < b * 0.7 - 10) return -1;
  return 0;
}

export function describeReaction(
  during: ReactionCounts,
  before: ReactionCounts,
  verdict: -1 | 0 | 1,
  hasBaseline: boolean,
): string {
  const min = (s: number) => (s >= 90 ? `${Math.round(s / 60)} phút` : `${Math.round(s)} giây`);
  const parts = [
    `kêu gọi ${during.calls} lần`,
    `ồn ${min(during.loudSec)}`,
    `cử động ${min(during.movingSec)}`,
    `huýt sáo ${min(during.whistleSec)}`,
  ];
  if (!hasBaseline) return `${parts.join(', ')} (chưa đủ dữ liệu trước đó để so sánh)`;
  const prev = `trước đó: ${before.calls} lần, ${min(before.loudSec)}, ${min(before.movingSec)}, ${min(before.whistleSec)}`;
  const word =
    verdict === 1 ? 'bé có vẻ bồn chồn hơn' : verdict === -1 ? 'bé yên hơn' : 'bé như bình thường';
  return `${parts.join(', ')} (${prev}) → ${word}`;
}

interface Active {
  kind: SessionKind;
  name: string;
  soundId?: string;
  startedAt: number;
  audible?: boolean;
}

/**
 * Compares how the bird behaves while something plays (ambient sound, nature
 * video, video call) with the same length of time just before. A sound or video
 * that keeps making the bird call more is taken out of rotation and the owner
 * is told. A clip with sound is judged by the same length of time just after it,
 * since during it the microphone hears the clip; calling for birds that have
 * gone is also the harm to look for.
 */
export class ReactionMeter {
  private readonly store: JsonStore<z.infer<typeof storeSchema>>;
  private signals: { at: number; kind: ReactionSignal; w: number }[] = [];
  private readonly active = new Map<string, Active>();
  /** Signals exist only from here on (restart): no baseline before it. */
  private readonly startedAt: number;

  constructor(
    private readonly o: {
      paths: DataPaths;
      library: SoundLibrary;
      events: EventLog;
      alerts?: AlertSink;
      bus?: EventBus;
      log: Logger;
      now?: () => number;
    },
  ) {
    this.store = new JsonStore(o.paths.reactionsFile, storeSchema, () => ({ sessions: [] }));
    this.startedAt = this.now();
  }

  private now(): number {
    return this.o.now?.() ?? Date.now();
  }

  async load(): Promise<void> {
    await this.store.load();
  }

  list(limit = 50): ReactionSession[] {
    return this.store.get().sessions.slice(0, limit);
  }

  /** Something the bird did; `w` = seconds (or count, for calls). */
  signal(kind: ReactionSignal, w = 1): void {
    const at = this.now();
    // Whistle frames come ~40 a second: fold them into one entry per second.
    const last = this.signals[this.signals.length - 1];
    if (last && last.kind === kind && Math.floor(last.at / 1000) === Math.floor(at / 1000)) {
      last.w += w;
      return;
    }
    this.signals.push({ at, kind, w });
    if (this.signals.length > 0 && this.signals[0]!.at < at - KEEP_MS) {
      this.signals = this.signals.filter((s) => s.at >= at - KEEP_MS);
    }
  }

  begin(kind: SessionKind, name: string, soundId?: string, opts?: { audible?: boolean }): string {
    const token = randomUUID();
    this.active.set(token, { kind, name, soundId, startedAt: this.now(), audible: opts?.audible });
    return token;
  }

  /** Session over: compare, store, maybe pause the sound. Returns undefined for very short ones. */
  async end(token: string): Promise<ReactionSession | undefined> {
    const a = this.active.get(token);
    if (!a) return undefined;
    this.active.delete(token);
    const end = this.now();
    const durMs = end - a.startedAt;
    if (durMs < MIN_SESSION_SEC * 1000) return undefined;
    if (a.audible) {
      setTimeout(() => {
        this.judge(a, end, end + durMs, end).catch((err: unknown) =>
          this.o.log.warn({ err: errorMessage(err) }, 'không đánh giá được phản ứng sau clip'),
        );
      }, durMs).unref();
      return undefined;
    }
    return this.judge(a, a.startedAt, end, end);
  }

  /** Compare [from, to) with the time just before the session and store the result. */
  private async judge(a: Active, from: number, to: number, end: number): Promise<ReactionSession> {
    const durMs = end - a.startedAt;
    const during = this.count(from, to);
    // Baseline: the same length just before, limited to what we have seen since start.
    const baseFrom = Math.max(a.startedAt - durMs, this.startedAt, end - KEEP_MS);
    const baseMs = a.startedAt - baseFrom;
    const hasBaseline = baseMs >= MIN_BASELINE_SEC * 1000;
    const before = hasBaseline
      ? scale(this.count(baseFrom, a.startedAt), (to - from) / baseMs)
      : zero();
    const verdict = hasBaseline ? verdictOf(during, before, a.kind) : 0;
    const prefix = a.audible ? `sau clip ${Math.round((to - from) / 60_000)} phút: ` : '';
    const session: ReactionSession = {
      id: randomUUID().slice(0, 8),
      kind: a.kind,
      ...(a.soundId ? { soundId: a.soundId } : {}),
      name: a.name,
      startedAt: new Date(a.startedAt).toISOString(),
      endedAt: new Date(end).toISOString(),
      durationSec: Math.round(durMs / 1000),
      during,
      before,
      ...(a.audible ? { after: true } : {}),
      summary: prefix + describeReaction(during, before, verdict, hasBaseline),
      verdict,
    };
    await this.store.update(({ sessions }) => ({
      sessions: [session, ...sessions].slice(0, MAX_SESSIONS),
    }));
    this.o.events.info(
      'reaction',
      `${label(a.kind)} "${a.name}" ${Math.round(durMs / 60_000)} phút: ${session.summary}`,
    );
    this.o.bus?.emit('status.changed', 'reactions');
    if (a.soundId && a.kind !== 'call')
      await this.maybePause(a.soundId, a.kind).catch((err: unknown) =>
        this.o.log.warn({ err: errorMessage(err) }, 'không tạm bỏ được âm thanh'),
      );
    if (a.kind !== 'ambient') {
      await this.o.alerts?.raise({
        type: 'info',
        severity: 'info',
        title: a.kind === 'call' ? 'Sau cuộc gọi video' : 'Bé xem video',
        body: `${label(a.kind)} "${a.name}" ${Math.round(durMs / 60_000)} phút: ${session.summary}`,
        channels: ['telegram'],
      });
    }
    return session;
  }

  private count(from: number, to: number): ReactionCounts {
    const c = zero();
    for (const s of this.signals) {
      if (s.at < from || s.at >= to) continue;
      if (s.kind === 'call') c.calls += s.w;
      else if (s.kind === 'loud') c.loudSec += s.w;
      else if (s.kind === 'moving') c.movingSec += s.w;
      else c.whistleSec += s.w;
    }
    return round(c);
  }

  private async maybePause(soundId: string, kind: SessionKind): Promise<void> {
    const recent = this.store
      .get()
      .sessions.filter((s) => s.soundId === soundId)
      .slice(0, PAUSE_AFTER_BAD);
    if (recent.length < PAUSE_AFTER_BAD || recent.some((s) => s.verdict !== 1)) return;
    let sound;
    try {
      sound = this.o.library.get(soundId);
    } catch {
      return;
    }
    if (sound.paused) return;
    // Never leave ambient music with nothing to play.
    if (kind === 'ambient') {
      const others = this.o.library
        .list()
        .filter((s) => s.category === 'ambient' && !s.isVideo && !s.paused && s.id !== soundId);
      if (others.length === 0) return;
    }
    const reason = `${PAUSE_AFTER_BAD} lần liền bé kêu gọi/ồn hơn hẳn lúc phát hoặc sau khi xem`;
    // The cockatiel clips play as one session, so they go out together.
    const targets = sound.companion
      ? this.o.library.list().filter((s) => s.companion && !s.paused)
      : [sound];
    for (const t of targets)
      await this.o.library.update(t.id, { paused: true, pausedReason: reason });
    const name = sound.companion ? 'các clip vẹt' : sound.name;
    this.o.events.warn('reaction', `Tạm bỏ "${name}" khỏi lịch: ${reason}`);
    await this.o.alerts?.raise({
      type: 'info',
      severity: 'warning',
      title: 'Đã tạm bỏ một âm thanh/video',
      body: `"${name}": ${reason}. Bật lại trong Cài đặt → Thư viện nếu muốn thử tiếp.`,
      channels: ['telegram'],
    });
  }
}

function label(kind: SessionKind): string {
  return kind === 'ambient' ? 'Nhạc nền' : kind === 'screen' ? 'Video' : 'Gọi video';
}

function zero(): ReactionCounts {
  return { calls: 0, loudSec: 0, movingSec: 0, whistleSec: 0 };
}

function scale(c: ReactionCounts, k: number): ReactionCounts {
  return round({
    calls: c.calls * k,
    loudSec: c.loudSec * k,
    movingSec: c.movingSec * k,
    whistleSec: c.whistleSec * k,
  });
}

function round(c: ReactionCounts): ReactionCounts {
  return {
    calls: Math.round(c.calls * 10) / 10,
    loudSec: Math.round(c.loudSec),
    movingSec: Math.round(c.movingSec),
    whistleSec: Math.round(c.whistleSec),
  };
}
