import { useCallback, useEffect, useState } from 'react';
import type {
  ActivityToday,
  AlertEvent,
  MediaFile,
  TimelapseDay,
  TrainingSession,
  DaySummary,
  Highlight,
  WhistleBout,
  ReactionSession,
} from '@birdmonitor/shared';
import { Icon, Section, useToast } from '../components/ui';
import { api, withMediaToken } from '../lib/api';
import { formatBytes, formatDateTime, formatTime } from '../lib/format';
import { useLive } from '../lib/live';

export function HistoryPage() {
  const { mediaToken } = useLive();
  const toast = useToast();
  const [days, setDays] = useState<TimelapseDay[]>([]);
  const [clips, setClips] = useState<MediaFile[]>([]);
  const [recordings, setRecordings] = useState<MediaFile[]>([]);
  const [alerts, setAlerts] = useState<AlertEvent[]>([]);
  const [playing, setPlaying] = useState<string>();
  const [activity, setActivity] = useState<ActivityToday>();
  const [report, setReport] = useState<string>();
  const [lessons, setLessons] = useState<TrainingSession[]>([]);
  const [highlights, setHighlights] = useState<Highlight[]>([]);
  const [trend, setTrend] = useState<DaySummary[]>([]);
  const [whistles, setWhistles] = useState<{ recording: boolean; bouts: WhistleBout[] }>();
  const [reactions, setReactions] = useState<ReactionSession[]>([]);

  const load = useCallback(async () => {
    try {
      const [t, r, a] = await Promise.all([api.timelapse(), api.recordings(), api.alerts()]);
      setDays(t);
      setClips(r.clips);
      setRecordings(r.recordings);
      setAlerts(a.filter((x) => x.snapshotPath || x.audioPath));
      const [act, rep, tr] = await Promise.all([api.activity(), api.report(), api.training()]);
      setActivity(act);
      setReport(rep.text);
      setLessons(tr.sessions);
      const [hl, hist] = await Promise.all([api.highlights(), api.activityHistory(30)]);
      setHighlights(hl);
      setTrend(hist);
      setWhistles(await api.whistles());
      setReactions((await api.reactions()).sessions);
    } catch (err) {
      toast((err as Error).message, 'error');
    }
  }, [toast]);

  useEffect(() => void load(), [load]);

  const media = (p: string) => withMediaToken(p, mediaToken);

  return (
    <div className="space-y-4">
      {playing && (
        <div className="card overflow-hidden">
          <video
            src={media(playing)}
            controls
            autoPlay
            playsInline
            className="aspect-video w-full bg-black"
          />
        </div>
      )}

      {activity && <ActivityChart activity={activity} report={report} />}

      <Section title="Khoảnh khắc (tự quay khi bé gọi hoặc cử động mạnh)">
        {highlights.length === 0 && (
          <p className="text-sm text-slate-400">Chưa có khoảnh khắc nào trong 3 ngày qua.</p>
        )}
        <div className="grid gap-2 sm:grid-cols-2">
          {highlights.map((h) => (
            <button
              key={h.id}
              className="flex items-center gap-2 rounded-lg bg-ink-800 p-3 text-left text-sm hover:bg-ink-700"
              onClick={() => setPlaying(h.path)}
            >
              <span className="text-lg">{h.reason === 'call' ? '🗣' : '🐾'}</span>
              <span>
                {formatDateTime(h.at)}
                <span className="block text-xs text-slate-400">
                  {h.reason === 'call' ? 'Bé gọi bạn' : 'Cử động mạnh'} · {h.durationSec} giây
                </span>
              </span>
            </button>
          ))}
        </div>
      </Section>

      {trend.length > 1 && <TrendChart days={trend} />}

      <Section title="Bé tự huýt sáo (tự ghi khi bé huýt lâu)">
        {whistles?.recording && (
          <p className="mb-2 text-sm text-crest">● Bé đang huýt sáo, đang ghi…</p>
        )}
        {whistles && whistles.bouts.length === 0 && (
          <p className="text-sm text-slate-400">
            Chưa có lần nào. Khi bé huýt vài giây liền, hệ thống tự ghi đến lúc bé ngừng (tối đa 10
            phút) và cho biết bé huýt giống câu mẫu nào.
          </p>
        )}
        <ul className="space-y-3">
          {whistles?.bouts.map((b) => (
            <li key={b.id} className="rounded-xl bg-ink-800 p-3">
              <div className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
                <span>
                  🎶 {formatDateTime(b.startedAt)}
                  {b.duringAmbient && (
                    <span className="text-xs text-slate-500"> · lúc có nhạc nền</span>
                  )}
                </span>
                <span className="text-xs text-slate-400">
                  dài {formatSec(b.durationSec)} · huýt thật {formatSec(b.whistleSec)}
                </span>
              </div>
              <p className={`mt-1 text-xs ${b.matches.length ? 'text-crest' : 'text-slate-400'}`}>
                {b.summary}
              </p>
              <audio src={media(b.path)} controls preload="none" className="mt-2 h-9 w-full" />
            </li>
          ))}
        </ul>
      </Section>

      <Section title="Bé phản ứng thế nào (nhạc, video, gọi video)">
        {reactions.length === 0 ? (
          <p className="text-sm text-slate-400">
            Chưa có buổi nào. Sau mỗi buổi nhạc nền, chiếu video hay gọi video, hệ thống so tiếng
            kêu gọi, độ ồn, cử động và huýt sáo của bé với khoảng thời gian ngay trước đó. Bài nào 3
            lần liền làm bé kêu gọi nhiều hơn sẽ tự được tạm bỏ.
          </p>
        ) : (
          <ul className="space-y-2">
            {reactions.slice(0, 20).map((r) => (
              <li key={r.id} className="rounded-xl bg-ink-800 p-3 text-sm">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span>
                    {r.kind === 'ambient' ? '🎵' : r.kind === 'screen' ? '📺' : '📞'} {r.name}
                  </span>
                  <span className="text-xs text-slate-400">
                    {formatDateTime(r.startedAt)} · {formatSec(r.durationSec)}
                  </span>
                </div>
                <p
                  className={`mt-1 text-xs ${r.verdict === 1 ? 'text-amber-300' : r.verdict === -1 ? 'text-crest' : 'text-slate-400'}`}
                >
                  {r.summary}
                </p>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title="Học nói">
        {lessons.length === 0 && (
          <p className="text-sm text-slate-400">
            Chưa có buổi học nào. Bật "Lớp học nói" trong Cài đặt hoặc bấm "Học thử ngay".
          </p>
        )}
        <ul className="space-y-3">
          {lessons.map((l) => (
            <li key={l.id} className="rounded-xl bg-ink-800 p-3">
              <div className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
                <span>
                  🎓 <b>{l.soundName}</b> · {formatDateTime(l.startedAt)}
                </span>
                <span className="text-xs text-slate-400">
                  phát {l.plays} lần{l.reviews ? ` + ôn ${l.reviews}` : ''} ·{' '}
                  <b className={l.responses.length ? 'text-crest' : ''}>
                    vẹt đáp {l.responses.length} lần
                  </b>
                  {l.imitations ? ` · huýt giống câu mẫu ${l.imitations} lần` : ''}
                </span>
              </div>
              {l.note && <p className="mt-1 text-xs text-slate-500">{l.note}</p>}
              {l.responses.length > 0 && (
                <div className="mt-2 space-y-1.5">
                  {l.responses.map((r) => (
                    <div key={r.path}>
                      {r.phrase && (
                        <p className="text-[11px] text-slate-500">
                          {formatTime(r.at)} · đáp sau câu &quot;{r.phrase}&quot;
                        </p>
                      )}
                      {r.melody && (
                        <p
                          className={`text-[11px] ${r.imitated ? 'text-crest' : 'text-slate-400'}`}
                        >
                          {r.imitated ? '✓ ' : ''}huýt {r.whistleSec}s: {r.melody}
                        </p>
                      )}
                      <audio src={media(r.path)} controls preload="none" className="h-9 w-full" />
                    </div>
                  ))}
                </div>
              )}
            </li>
          ))}
        </ul>
      </Section>

      <Section
        title="Timelapse theo ngày"
        action={
          <button
            className="text-xs text-crest"
            onClick={() =>
              void api.assembleTimelapse().then(load, (e: Error) => toast(e.message, 'error'))
            }
          >
            Ghép hôm nay
          </button>
        }
      >
        {days.length === 0 && (
          <p className="text-sm text-slate-400">
            Chưa có timelapse. Ảnh được chụp mỗi 15 phút ban ngày.
          </p>
        )}
        <ul className="divide-y divide-ink-700/60">
          {days.map((d) => (
            <li key={d.date} className="flex items-center justify-between py-2 text-sm">
              <span>{d.date}</span>
              {d.video ? (
                <button className="btn-ghost py-1.5" onClick={() => setPlaying(d.video!.path)}>
                  <Icon name="play" className="h-4 w-4" /> Xem
                </button>
              ) : (
                <span className="text-xs text-slate-400">{d.frames} ảnh</span>
              )}
            </li>
          ))}
        </ul>
      </Section>

      <Section title="Clip 24 giờ gần nhất">
        {clips.length + recordings.length === 0 && (
          <p className="text-sm text-slate-400">Chưa có clip nào.</p>
        )}
        <ul className="divide-y divide-ink-700/60">
          {[...clips, ...recordings].map((c) => (
            <li key={c.path} className="flex items-center justify-between gap-2 py-2 text-sm">
              <span className="truncate">{formatDateTime(c.createdAt)}</span>
              <span className="text-xs text-slate-400">{formatBytes(c.sizeBytes)}</span>
              <button className="btn-ghost py-1.5" onClick={() => setPlaying(c.path)}>
                <Icon name="play" className="h-4 w-4" />
              </button>
            </li>
          ))}
        </ul>
      </Section>

      <Section title="Cảnh báo gần đây">
        {alerts.length === 0 && (
          <p className="text-sm text-slate-400">Không có cảnh báo kèm ảnh.</p>
        )}
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          {alerts.map((a) => (
            <figure key={a.id} className="overflow-hidden rounded-xl bg-ink-800">
              {a.snapshotPath && (
                <img
                  src={media(a.snapshotPath)}
                  alt={a.title}
                  loading="lazy"
                  className="aspect-video w-full object-cover"
                />
              )}
              <figcaption className="space-y-1 p-2 text-xs">
                <div className="font-medium">{a.title}</div>
                <div className="text-slate-400">{formatDateTime(a.at)}</div>
                {a.audioPath && (
                  <audio src={media(a.audioPath)} controls preload="none" className="h-8 w-full" />
                )}
              </figcaption>
            </figure>
          ))}
        </div>
      </Section>
    </div>
  );
}

/** Vocal and movement activity per hour (06–20h) plus the daily summary text. */
function ActivityChart({ activity, report }: { activity: ActivityToday; report?: string }) {
  const hours = Array.from({ length: 14 }, (_, i) => i + 6);
  const loud = (h: number) => activity.loudSecByHour[h] ?? 0;
  const movePct = (h: number) => {
    const n = activity.motionSamplesByHour?.[h] ?? 0;
    return n ? Math.round(((activity.movingByHour?.[h] ?? 0) / n) * 100) : undefined;
  };
  const maxLoud = Math.max(1, ...hours.map(loud));
  const Bars = ({
    label,
    value,
    title,
    color,
  }: {
    label: string;
    value: (h: number) => number;
    title: (h: number) => string;
    color: string;
  }) => (
    <div>
      <p className="mb-1 text-xs text-slate-400">{label}</p>
      <div className="flex h-20 items-end gap-1" role="img" aria-label={label}>
        {hours.map((h) => (
          <div key={h} className="flex h-full flex-1 flex-col justify-end" title={title(h)}>
            <div
              className={`w-full rounded-t ${color}`}
              style={{ height: `${Math.max(2, value(h))}%` }}
            />
          </div>
        ))}
      </div>
    </div>
  );
  return (
    <Section title="Hôm nay của vẹt">
      <div className="space-y-3">
        <Bars
          label="Kêu / hót (giây mỗi giờ, rê chuột để xem số lần gọi bạn)"
          value={(h) => (loud(h) / maxLoud) * 100}
          title={(h) =>
            `${h}h: kêu ${Math.round(loud(h))} giây, gọi ${activity.contactCallsByHour[h] ?? 0} lần`
          }
          color="bg-crest/70"
        />
        <Bars
          label="Cử động (% thời gian, đo mỗi 15 giây)"
          value={(h) => movePct(h) ?? 0}
          title={(h) =>
            movePct(h) === undefined ? `${h}h: chưa đo` : `${h}h: cử động ${movePct(h)}% thời gian`
          }
          color="bg-sky-400/70"
        />
        <div className="flex gap-1">
          {hours.map((h) => (
            <span key={h} className="flex-1 text-center text-[10px] tabular-nums text-slate-500">
              {h}
            </span>
          ))}
        </div>
      </div>
      {report && (
        <pre className="mt-3 whitespace-pre-wrap rounded-lg bg-ink-800 p-3 font-sans text-xs text-slate-300">
          {report}
        </pre>
      )}
    </Section>
  );
}

/** Last days side by side: calls, movement, food visits, lesson answers. */
function TrendChart({ days }: { days: DaySummary[] }) {
  const list = [...days].reverse(); // oldest → newest
  const sum = (xs: number[] | undefined) => (xs ?? []).reduce((a, b) => a + b, 0);
  const rows: {
    label: string;
    color: string;
    value: (d: DaySummary) => number;
    fmt: (v: number) => string;
  }[] = [
    {
      label: 'Kêu / hót (phút)',
      color: 'bg-crest/70',
      value: (d) => sum(d.activity.loudSecByHour) / 60,
      fmt: (v) => `${Math.round(v)} phút`,
    },
    {
      label: 'Cử động (% thời gian ban ngày)',
      color: 'bg-sky-400/70',
      value: (d) => {
        const n = sum(d.activity.motionSamplesByHour);
        return n ? (sum(d.activity.movingByHour) / n) * 100 : 0;
      },
      fmt: (v) => `${Math.round(v)}%`,
    },
    {
      label: 'Tới vùng ăn/uống (lần)',
      color: 'bg-emerald-400/70',
      value: (d) => Object.values(d.activity.zoneVisits ?? {}).reduce((a, b) => a + b, 0),
      fmt: (v) => `${v} lần`,
    },
    {
      label: 'Bé đáp trong buổi học (lần)',
      color: 'bg-fuchsia-400/70',
      value: (d) => d.answers,
      fmt: (v) => `${v} lần`,
    },
  ];
  return (
    <Section title={`Xu hướng ${list.length} ngày`}>
      <div className="space-y-4">
        {rows.map((r) => {
          const max = Math.max(1, ...list.map(r.value));
          return (
            <div key={r.label}>
              <p className="mb-1 text-xs text-slate-400">{r.label}</p>
              <div className="flex h-16 items-end gap-0.5">
                {list.map((d) => (
                  <div
                    key={d.day}
                    className="flex h-full flex-1 flex-col justify-end"
                    title={`${d.day.slice(8)}/${d.day.slice(5, 7)}: ${r.fmt(r.value(d))}`}
                  >
                    <div
                      className={`w-full rounded-t ${r.color}`}
                      style={{ height: `${Math.max(2, (r.value(d) / max) * 100)}%` }}
                    />
                  </div>
                ))}
              </div>
            </div>
          );
        })}
        <div className="flex justify-between text-[10px] text-slate-500">
          <span>
            {list[0]!.day.slice(8)}/{list[0]!.day.slice(5, 7)}
          </span>
          <span>hôm nay</span>
        </div>
      </div>
    </Section>
  );
}

function formatSec(sec: number): string {
  const s = Math.round(sec);
  if (s < 60) return `${s} giây`;
  return `${Math.floor(s / 60)} phút${s % 60 ? ` ${s % 60} giây` : ''}`;
}
