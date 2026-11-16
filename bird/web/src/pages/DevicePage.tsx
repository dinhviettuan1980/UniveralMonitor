import { useEffect, useState, type ReactNode } from 'react';
import type { PowerSample, StatusResponse } from '@birdmonitor/shared';
import { Section } from '../components/ui';
import { api } from '../lib/api';
import { formatDateTime, formatDay, formatTime, timeAgo } from '../lib/format';
import { useLive } from '../lib/live';

const RANGES = [
  { hours: 24, label: '24 giờ' },
  { hours: 168, label: '7 ngày' },
];
const SAMPLE_MS = 5 * 60_000;
/** Samples further apart than this: the server was down, so the line breaks. */
const GAP_MS = 12 * 60_000;
const HOT_C = 40;

/**
 * The phone by the cage: battery, temperature, charger plug and connection,
 * now and over the last day or week. Without power the whole system stops.
 */
export function DevicePage() {
  const { status } = useLive();
  const [hours, setHours] = useState(24);
  const [samples, setSamples] = useState<PowerSample[]>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    let alive = true;
    const load = () =>
      api.powerHistory(hours).then(
        (r) => {
          if (!alive) return;
          setSamples(r.samples);
          setError(undefined);
        },
        (err: Error) => alive && setError(err.message),
      );
    void load();
    const timer = setInterval(() => void load(), 60_000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [hours]);

  const to = Date.now();
  const from = to - hours * 3_600_000;
  const charger = status?.charger;

  return (
    <div className="space-y-4">
      <Now status={status} />
      <Section
        title="Pin"
        action={
          <div className="flex gap-1">
            {RANGES.map((r) => (
              <button
                key={r.hours}
                className={
                  hours === r.hours
                    ? 'btn-primary px-2.5 py-1 text-xs'
                    : 'btn-ghost px-2.5 py-1 text-xs'
                }
                onClick={() => setHours(r.hours)}
              >
                {r.label}
              </button>
            ))}
          </div>
        }
      >
        {error && <p className="text-sm text-red-300">{error}</p>}
        {!samples && !error && <p className="text-sm text-slate-400">Đang tải…</p>}
        {samples && samples.length === 0 && (
          <p className="text-sm text-slate-400">
            Chưa có dữ liệu. Server ghi lại pin 5 phút một lần, quay lại sau ít phút.
          </p>
        )}
        {samples && samples.length > 0 && (
          <div className="space-y-4">
            <Chart
              samples={samples}
              from={from}
              to={to}
              hours={hours}
              value={(s) => s.level}
              yMin={0}
              yMax={100}
              unit="%"
              color="#facc15"
              guides={charger ? [charger.min, charger.max] : [20, 90]}
              bands
            />
            <Legend />
            <Stats samples={samples} hours={hours} />
          </div>
        )}
      </Section>
      {samples && samples.some((s) => s.temperatureC !== null) && (
        <Section title="Nhiệt độ pin">
          <Chart
            samples={samples}
            from={from}
            to={to}
            hours={hours}
            value={(s) => s.temperatureC}
            {...tempRange(samples)}
            unit="°C"
            color="#fb923c"
            guides={[HOT_C]}
          />
          <p className="mt-2 text-xs text-slate-500">
            Trên {HOT_C}°C là nóng: pin chai nhanh. Server tự giảm độ phân giải camera khi máy nóng.
          </p>
        </Section>
      )}
    </div>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1 text-sm">
      <span className="text-slate-400">{label}</span>
      <span className="text-right">{children}</span>
    </div>
  );
}

function Now({ status }: { status?: StatusResponse }) {
  if (!status) return null;
  const b = status.device.battery;
  const phone = status.device.phone;
  const c = status.charger;
  const online = phone?.connected === true;
  let plug = 'Chưa cài ổ Tapo';
  if (c && !c.found) plug = '🔴 Chưa tìm thấy ổ';
  else if (c && !c.reachable) plug = '🔴 Mất kết nối ổ';
  else if (c)
    plug = `${c.on ? 'Đang cấp điện' : 'Đang ngắt'}${c.nickname ? ` · ${c.nickname}` : ''}`;
  let next: string | undefined;
  if (c?.reachable && c.auto) {
    next = c.on ? `Tự ngắt khi pin ≥ ${c.max}%` : `Tự bật khi pin ≤ ${c.min}%`;
  } else if (c?.reachable) {
    next = 'Chế độ tay: không tự bật/ngắt';
  }
  return (
    <Section title="Bây giờ">
      <div className="flex items-end gap-4">
        <p className={`text-4xl font-semibold ${levelColor(b?.level)}`}>
          {b && online ? `${Math.round(b.level)}%` : '—'}
        </p>
        <p className="pb-1 text-sm text-slate-300">
          {!online
            ? '🔴 App trên điện thoại không kết nối'
            : b?.charging
              ? '⚡ Đang sạc'
              : 'Đang chạy bằng pin'}
        </p>
      </div>
      <div className="mt-3 divide-y divide-ink-700/60">
        <Row label="Nhiệt độ pin">
          {b ? (
            <span className={b.temperatureC >= HOT_C ? 'text-red-300' : ''}>
              {b.temperatureC.toFixed(1)}°C
            </span>
          ) : (
            '—'
          )}
        </Row>
        <Row label="Ổ sạc">{plug}</Row>
        {next && <Row label="Sạc tự động">{next}</Row>}
        <Row label="App điện thoại">
          {online
            ? `Đang kết nối${phone?.since ? ` từ ${formatDateTime(phone.since)}` : ''}`
            : '🔴 Mất kết nối'}
        </Row>
        {b && <Row label="Số liệu pin">{timeAgo(b.updatedAt)}</Row>}
        <AppVersion status={status} />
      </div>
    </Section>
  );
}

/** The phone app's version, and the button that updates it from here. */
function AppVersion({ status }: { status: StatusResponse }) {
  const phone = status.device.phone;
  const [latest, setLatest] = useState<{ versionCode?: number; versionName?: string }>();
  const [message, setMessage] = useState<string>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.androidLatest().then(setLatest, () => undefined);
  }, [phone?.versionCode]);
  if (!phone?.connected || !phone.app) return null;
  const canUpdate =
    phone.appName === 'BirdMonitor' &&
    latest?.versionCode !== undefined &&
    latest.versionCode > (phone.versionCode ?? 0);
  const update = () => {
    setBusy(true);
    api.androidUpdate().then(
      (r) => setMessage(`Đang cập nhật lên ${r.version}, app sẽ tự nối lại. Xem tab Nhật ký.`),
      (err: Error) => {
        setMessage(err.message);
        setBusy(false);
      },
    );
  };
  return (
    <Row label="Phiên bản app">
      <span>
        {phone.appName ?? 'App'} {phone.app}
        {phone.rooted ? ' · máy đã root' : ''}
        {canUpdate && !message && (
          <button
            className="ml-2 rounded bg-emerald-600 px-2 py-0.5 text-xs text-white disabled:opacity-50"
            disabled={busy}
            onClick={update}
          >
            Cập nhật lên {latest.versionName}
          </button>
        )}
        {message && <span className="ml-2 text-xs text-slate-400">{message}</span>}
      </span>
    </Row>
  );
}

function levelColor(level: number | undefined): string {
  if (level === undefined) return 'text-slate-500';
  if (level <= 20) return 'text-red-400';
  if (level <= 40) return 'text-orange-300';
  return 'text-emerald-300';
}

function tempRange(samples: PowerSample[]): { yMin: number; yMax: number } {
  const t = samples.map((s) => s.temperatureC).filter((v): v is number => v !== null);
  return {
    yMin: Math.floor(Math.min(25, ...t) - 1),
    yMax: Math.ceil(Math.max(HOT_C + 2, ...t) + 1),
  };
}

/**
 * A line over time on a 0..100 SVG box (stretched to the card). Breaks where a
 * reading is missing; `bands` shades charging (green) and offline (red) time.
 */
function Chart(props: {
  samples: PowerSample[];
  from: number;
  to: number;
  hours: number;
  value: (s: PowerSample) => number | null;
  yMin: number;
  yMax: number;
  unit: string;
  color: string;
  guides: number[];
  bands?: boolean;
}) {
  const { samples, from, to, value, yMin, yMax } = props;
  const x = (t: number) => ((t - from) / (to - from)) * 100;
  const y = (v: number) => 100 - ((v - yMin) / (yMax - yMin)) * 100;

  // Segments of [time, value]; a lone sample is drawn as a short dash.
  const segments: [number, number][][] = [];
  let line: [number, number][] = [];
  let prevAt = 0;
  for (const s of samples) {
    const at = Date.parse(s.at);
    const v = value(s);
    if (v === null || at - prevAt > GAP_MS) {
      if (line.length) segments.push(line);
      line = [];
    }
    if (v !== null) line.push([at, v]);
    prevAt = at;
  }
  if (line.length) segments.push(line);
  const half = Math.max(SAMPLE_MS / 2, (to - from) / 150);
  const lines = segments.map((seg) => {
    const pts =
      seg.length === 1
        ? [
            [seg[0]![0] - half, seg[0]![1]],
            [seg[0]![0] + half, seg[0]![1]],
          ]
        : seg;
    return pts.map(([t, v]) => `${x(t!).toFixed(2)},${y(v!).toFixed(2)}`).join(' ');
  });

  const bands = props.bands
    ? samples.flatMap((s) => {
        const fill = !s.online
          ? 'rgba(248,113,113,0.25)'
          : s.charging
            ? 'rgba(52,211,153,0.18)'
            : '';
        if (!fill) return [];
        const at = Date.parse(s.at);
        return [{ x: x(at - SAMPLE_MS / 2), w: (SAMPLE_MS / (to - from)) * 100, fill, key: s.at }];
      })
    : [];

  const last = [...samples].reverse().find((s) => value(s) !== null);
  const ticks = [from, (from + to) / 2, to];
  const tick = (t: number) =>
    (props.hours > 24 ? formatDay : formatTime)(new Date(t).toISOString());

  return (
    <div>
      <div className="relative h-40">
        <svg
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          className="absolute inset-0 h-full w-full"
        >
          {bands.map((b) => (
            <rect key={b.key} x={b.x} y={0} width={b.w} height={100} fill={b.fill} />
          ))}
          {props.guides.map((g) => (
            <line
              key={g}
              x1={0}
              x2={100}
              y1={y(g)}
              y2={y(g)}
              stroke="#64748b"
              strokeDasharray="2 2"
              vectorEffect="non-scaling-stroke"
            />
          ))}
          {lines.map((points) => (
            <polyline
              key={points.slice(0, 24)}
              points={points}
              fill="none"
              stroke={props.color}
              strokeWidth={2}
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
            />
          ))}
        </svg>
        {props.guides.map((g) => (
          <span
            key={g}
            className="absolute right-0 -translate-y-full text-[10px] text-slate-500"
            style={{ top: `${y(g)}%` }}
          >
            {g}
            {props.unit}
          </span>
        ))}
      </div>
      <div className="mt-1 flex justify-between text-[10px] text-slate-500">
        {ticks.map((t, i) => (
          <span key={t}>{i === 2 ? 'bây giờ' : tick(t)}</span>
        ))}
      </div>
      {last && (
        <p className="mt-1 text-xs text-slate-400">
          Mới nhất {formatTime(last.at)}: {value(last)}
          {props.unit}
        </p>
      )}
    </div>
  );
}

function Legend() {
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-slate-400">
      <span>
        <span className="mr-1 inline-block h-2 w-3 rounded-sm bg-emerald-400/40" />
        đang sạc
      </span>
      <span>
        <span className="mr-1 inline-block h-2 w-3 rounded-sm bg-red-400/50" />
        app mất kết nối
      </span>
      <span>
        <span className="mr-1 inline-block w-3 border-t border-dashed border-slate-500 align-middle" />
        ngưỡng sạc tự động
      </span>
    </div>
  );
}

function Stats({ samples, hours }: { samples: PowerSample[]; hours: number }) {
  const levels = samples.map((s) => s.level).filter((v): v is number => v !== null);
  const offlineMin = samples.filter((s) => !s.online).length * 5;
  let cycles = 0;
  samples.forEach((s, i) => {
    const prev = samples[i - 1];
    if (prev && prev.plugOn === false && s.plugOn === true) cycles++;
  });
  const span = hours > 24 ? '7 ngày' : '24 giờ';
  return (
    <div className="grid grid-cols-3 gap-2 text-center">
      <Stat label={`Thấp nhất ${span}`} value={levels.length ? `${Math.min(...levels)}%` : '—'} />
      <Stat label="Lần bật sạc" value={String(cycles)} />
      <Stat label="Mất kết nối" value={offlineMin ? `${offlineMin} phút` : 'Không'} />
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl bg-ink-800 px-2 py-2">
      <p className="text-base font-semibold">{value}</p>
      <p className="text-[11px] text-slate-400">{label}</p>
    </div>
  );
}
