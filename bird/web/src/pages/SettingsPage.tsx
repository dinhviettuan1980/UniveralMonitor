import { useCallback, useEffect, useRef, useState } from 'react';
import { TrainingSettings } from '../components/TrainingSettings';
import { ZoneEditor } from '../components/ZoneEditor';
import {
  SCHEDULE_ACTION_LABELS,
  type CalibrationResult,
  type RuntimeSettings,
  type RuntimeSettingsPatch,
  type Sound,
  type SoundCategory,
  type SoundImport,
} from '@birdmonitor/shared';
import { Icon, NumberField, Section, Toggle, useToast } from '../components/ui';
import { api } from '../lib/api';
import { formatDuration } from '../lib/format';
import { useLive } from '../lib/live';

const CATEGORIES: { value: SoundCategory; label: string }[] = [
  { value: 'whistle', label: 'Huýt sáo' },
  { value: 'voice', label: 'Giọng nói' },
  { value: 'ambient', label: 'Nhạc nền' },
  { value: 'other', label: 'Khác' },
];

export function SettingsPage({ onLogout }: { onLogout?: () => void }) {
  const toast = useToast();
  const { status } = useLive();
  const [settings, setSettings] = useState<RuntimeSettings>();
  const [sounds, setSounds] = useState<Sound[]>([]);
  const [uploading, setUploading] = useState(false);
  const [calibrating, setCalibrating] = useState(false);
  const [calibration, setCalibration] = useState<CalibrationResult>();
  const fileRef = useRef<HTMLInputElement>(null);
  const [upName, setUpName] = useState('');
  const [upCategory, setUpCategory] = useState<SoundCategory>('whistle');

  const load = useCallback(async () => {
    const [s, snd] = await Promise.all([api.settings(), api.sounds()]);
    setSettings(s);
    setSounds(snd);
  }, []);

  useEffect(() => void load().catch((e: Error) => toast(e.message, 'error')), [load, toast]);

  const patch = async (p: RuntimeSettingsPatch) => {
    try {
      setSettings(await api.patchSettings(p));
      toast('Đã lưu', 'success');
    } catch (err) {
      toast((err as Error).message, 'error');
    }
  };

  const upload = async () => {
    const file = fileRef.current?.files?.[0];
    if (!file) return toast('Chọn file âm thanh trước', 'error');
    setUploading(true);
    try {
      const s = await api.uploadSound(
        file,
        upName || file.name.replace(/\.[^.]+$/, ''),
        upCategory,
      );
      toast(`Đã thêm "${s.name}"`, 'success');
      setUpName('');
      if (fileRef.current) fileRef.current.value = '';
      setSounds(await api.sounds());
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setUploading(false);
    }
  };

  const calibrate = async () => {
    if (
      !window.confirm(
        'Hiệu chỉnh ghi 60 giây tiếng nền. Hãy đảm bảo phòng yên tĩnh và vẹt không kêu. Bắt đầu?',
      )
    )
      return;
    setCalibrating(true);
    try {
      const r = await api.calibrate(false);
      setCalibration(r);
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setCalibrating(false);
    }
  };

  if (!settings) return <p className="text-sm text-slate-400">Đang tải…</p>;
  const updateEntry = (
    idx: number,
    change: Partial<RuntimeSettings['schedule']['entries'][number]>,
  ) =>
    void patch({
      schedule: {
        entries: settings.schedule.entries.map((x, i) => (i === idx ? { ...x, ...change } : x)),
      },
    });
  const cc = settings.detection.contactCall;
  const nf = settings.detection.nightFright;
  const a = settings.audio;

  return (
    <div className="space-y-4">
      <Section
        title="Lịch hằng ngày"
        action={
          <Toggle
            label=""
            checked={settings.schedule.enabled}
            onChange={(v) => void patch({ schedule: { enabled: v } })}
          />
        }
      >
        <ul className="divide-y divide-ink-700/60">
          {settings.schedule.entries.map((e, idx) => (
            <li key={e.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2">
              <input
                type="time"
                className="input w-28"
                value={e.time}
                onChange={(ev) => {
                  const entries = settings.schedule.entries.map((x, i) =>
                    i === idx ? { ...x, time: ev.target.value } : x,
                  );
                  setSettings({ ...settings, schedule: { ...settings.schedule, entries } });
                }}
                onBlur={() => void patch({ schedule: { entries: settings.schedule.entries } })}
              />
              {e.action === 'play_sound' || e.action === 'screen_time' ? (
                <span className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                  <select
                    id={`entry-sound-${e.id}`}
                    className="input w-auto min-w-0 flex-1 py-1.5"
                    value={e.soundId ?? ''}
                    onChange={(ev) => updateEntry(idx, { soundId: ev.target.value || null })}
                  >
                    <option value="">
                      {e.action === 'screen_time'
                        ? '📺 Video thiên nhiên (lần lượt)'
                        : '— nhạc nền mặc định —'}
                    </option>
                    {sounds
                      .filter((x) =>
                        e.action === 'screen_time'
                          ? x.isVideo && !x.containsBirdVideo
                          : !x.containsBirdVideo && !x.isVideo,
                      )
                      .map((x) => (
                        <option key={x.id} value={x.id}>
                          {x.name}
                        </option>
                      ))}
                  </select>
                  <input
                    id={`entry-duration-${e.id}`}
                    type="number"
                    min={1}
                    max={e.action === 'screen_time' ? 30 : 120}
                    className="input w-20 py-1.5"
                    value={e.durationMin ?? (e.action === 'screen_time' ? 15 : 30)}
                    onChange={(ev) => {
                      const n = Number(ev.target.value);
                      const max = e.action === 'screen_time' ? 30 : 120;
                      if (n >= 1 && n <= max) updateEntry(idx, { durationMin: n });
                    }}
                  />
                  <span className="text-xs text-slate-400">phút</span>
                  <button
                    className="rounded-lg p-1 text-red-300 hover:bg-red-500/15"
                    aria-label="Xoá dòng lịch"
                    onClick={() =>
                      void patch({
                        schedule: {
                          entries: settings.schedule.entries.filter((_, i) => i !== idx),
                        },
                      })
                    }
                  >
                    <Icon name="trash" className="h-4 w-4" />
                  </button>
                </span>
              ) : (
                <span className="flex-1 text-sm">{SCHEDULE_ACTION_LABELS[e.action]}</span>
              )}
              <button
                className="text-xs text-slate-400 hover:text-crest"
                onClick={() =>
                  void api.runScheduleEntry(e.id).then(
                    () => toast('Đã chạy'),
                    (err: Error) => toast(err.message, 'error'),
                  )
                }
              >
                Chạy thử
              </button>
              <Toggle
                label=""
                checked={e.enabled}
                onChange={(v) =>
                  void patch({
                    schedule: {
                      entries: settings.schedule.entries.map((x, i) =>
                        i === idx ? { ...x, enabled: v } : x,
                      ),
                    },
                  })
                }
              />
            </li>
          ))}
        </ul>
        <button
          className="mt-2 text-sm text-crest"
          onClick={() =>
            void patch({
              schedule: {
                entries: [
                  ...settings.schedule.entries,
                  {
                    id: `sound-${Date.now().toString(36)}`,
                    time: '09:00',
                    action: 'play_sound',
                    enabled: true,
                    soundId: null,
                    durationMin: 30,
                  },
                ],
              },
            })
          }
        >
          + Thêm giờ phát âm thanh
        </button>
        <button
          className="mt-2 ml-4 text-sm text-crest"
          onClick={() =>
            void patch({
              schedule: {
                entries: [
                  ...settings.schedule.entries,
                  {
                    id: `screen-${Date.now().toString(36)}`,
                    time: '10:00',
                    action: 'screen_time',
                    enabled: true,
                    soundId: null,
                    durationMin: 15,
                  },
                ],
              },
            })
          }
        >
          + Thêm giờ chiếu video
        </button>
        {status && (
          <p className="mt-3 rounded-lg bg-ink-800 p-3 text-xs text-slate-400">
            🛡 Giới hạn cố định để bảo vệ vẹt (không chỉnh được): media tự động ≤ 4 giờ/ngày, mỗi
            buổi (sáng, chiều) ≤ 2 giờ, ≤ 60 phút liên tục; video tự động chỉ chiếu video bạn đã
            đánh dấu "không có chim", không tiếng, ≤ 30 phút/ngày; không bật màn hình 19:00–06:00.
            Hôm nay đã dùng {formatDuration(status.mediaBudget.usedTodaySec)}
            {status.screen ? `, video ${formatDuration(status.screen.usedTodaySec)}` : ''}.
          </p>
        )}
      </Section>

      <Section title="Âm thanh">
        <Toggle
          label="Nhạc nền tự động theo lịch"
          checked={a.ambientEnabled}
          onChange={(v) =>
            void api
              .ambient(v)
              .then((r) => {
                setSettings({ ...settings, audio: { ...a, ambientEnabled: r.enabled } });
                toast(
                  !v
                    ? 'Đã tắt nhạc nền'
                    : r.playing
                      ? 'Đã bật, đang phát'
                      : `Đã bật. ${r.reason ?? ''}`,
                );
              })
              .catch((e: Error) => toast(e.message, 'error'))
          }
        />
        {a.ambientEnabled && status && !status.ambient.soundName && (
          <p className="mb-2 rounded-lg bg-amber-500/10 p-3 text-xs text-amber-200">
            Chưa có âm thanh nhạc nền nên lịch sẽ không phát gì. Tải lên một file ở mục "Thư viện âm
            thanh" bên dưới và chọn loại "Nhạc nền".
          </p>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          <NumberField
            label="Âm lượng nói / phát tay"
            value={a.talkVolumePercent}
            min={0}
            max={100}
            suffix="%"
            onCommit={(v) => void patch({ audio: { talkVolumePercent: v } })}
          />
          <NumberField
            label="Âm lượng nhạc nền"
            value={a.ambientVolumePercent}
            min={0}
            max={100}
            suffix="%"
            onCommit={(v) => void patch({ audio: { ambientVolumePercent: v } })}
          />
          <label className="block">
            <span className="label">Nhạc nền theo lịch</span>
            <select
              className="input"
              value={a.ambientSoundId ?? ''}
              onChange={(e) => void patch({ audio: { ambientSoundId: e.target.value || null } })}
            >
              <option value="">— lần lượt các bài loại "Nhạc nền" —</option>
              {sounds
                .filter((s) => !s.containsBirdVideo && !s.isVideo)
                .map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
            </select>
          </label>
          <label className="block">
            <span className="label">Tiếng huýt sáo (nút trên thông báo)</span>
            <select
              className="input"
              value={a.whistleSoundId ?? ''}
              onChange={(e) => void patch({ audio: { whistleSoundId: e.target.value || null } })}
            >
              <option value="">— tự chọn loại "Huýt sáo" —</option>
              {sounds.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
          <NumberField
            label="Mỗi phiên nhạc nền"
            value={a.ambientSessionMin}
            min={5}
            max={60}
            suffix="phút"
            onCommit={(v) => void patch({ audio: { ambientSessionMin: v } })}
          />
          <NumberField
            label="Nghỉ giữa các phiên"
            value={a.ambientBreakMin}
            min={15}
            max={240}
            suffix="phút"
            onCommit={(v) => void patch({ audio: { ambientBreakMin: v } })}
          />
        </div>
      </Section>

      <TrainingSettings
        settings={settings}
        sounds={sounds}
        patch={patch}
        reloadSounds={async () => setSounds(await api.sounds())}
      />

      <Section title="Thư viện âm thanh">
        <div className="grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
          <input
            ref={fileRef}
            type="file"
            accept="audio/*,video/*"
            className="input file:mr-3 file:rounded-lg file:border-0 file:bg-ink-700 file:px-2 file:py-1 file:text-slate-200"
          />
          <input
            className="input"
            placeholder="Tên (vd: Gọi tên Bông)"
            value={upName}
            onChange={(e) => setUpName(e.target.value)}
          />
          <div className="flex gap-2">
            <select
              className="input"
              value={upCategory}
              onChange={(e) => setUpCategory(e.target.value as SoundCategory)}
            >
              {CATEGORIES.map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
            </select>
            <button className="btn-primary" disabled={uploading} onClick={() => void upload()}>
              <Icon name="upload" /> {uploading ? '…' : 'Thêm'}
            </button>
          </div>
        </div>
        <UrlImportForm onAdded={load} />
        <ul className="mt-3 divide-y divide-ink-700/60">
          {sounds.map((s) => (
            <li key={s.id} className="flex flex-wrap items-center gap-2 py-2 text-sm">
              <span className="min-w-0 flex-1 truncate">
                {s.picture ? `${s.picture} ` : s.isVideo ? '🎞 ' : ''}
                {s.name}
                <span className="ml-2 text-xs text-slate-500">
                  {CATEGORIES.find((c) => c.value === s.category)?.label} ·{' '}
                  {formatDuration(s.durationSec)}
                </span>
                {s.paused && (
                  <span className="ml-2 text-xs text-amber-300" title={s.pausedReason}>
                    ⏸ đã tạm bỏ
                  </span>
                )}
              </span>
              {s.isVideo && (
                <label
                  className="flex items-center gap-1 text-xs text-slate-400"
                  title="Chỉ video không có chim mới được chiếu tự động"
                >
                  <input
                    type="checkbox"
                    checked={!s.containsBirdVideo}
                    onChange={(e) =>
                      void api
                        .updateSound(s.id, { containsBirdVideo: !e.target.checked })
                        .then(load, (err: Error) => toast(err.message, 'error'))
                    }
                  />
                  không có chim
                </label>
              )}
              {s.paused && (
                <button
                  className="text-xs text-amber-300 hover:text-crest"
                  onClick={() =>
                    void api
                      .updateSound(s.id, { paused: false })
                      .then(load, (e: Error) => toast(e.message, 'error'))
                  }
                >
                  Bật lại
                </button>
              )}
              {!s.isVideo && (
                <button
                  className="text-xs text-slate-400 hover:text-crest"
                  title="Hình hiện to trên màn hình điện thoại cạnh lồng khi phát (vd 🦋)"
                  onClick={() => {
                    const picture = window.prompt(
                      'Hình hiện trên màn hình khi phát (1 emoji, vd 🦋 ⭐ 👋; để trống = không có)',
                      s.picture ?? '',
                    );
                    if (picture !== null)
                      void api
                        .updateSound(s.id, { picture: picture.trim() })
                        .then(load, (e: Error) => toast(e.message, 'error'));
                  }}
                >
                  Hình
                </button>
              )}
              <button
                className="text-xs text-slate-400 hover:text-crest"
                onClick={() => {
                  const name = window.prompt('Tên mới', s.name);
                  if (name)
                    void api
                      .updateSound(s.id, { name })
                      .then(load, (e: Error) => toast(e.message, 'error'));
                }}
              >
                Đổi tên
              </button>
              <button
                className="rounded-lg p-1.5 text-red-300 hover:bg-red-500/15"
                aria-label="Xoá"
                onClick={() => {
                  if (window.confirm(`Xoá "${s.name}"?`))
                    void api.deleteSound(s.id).then(load, (e: Error) => toast(e.message, 'error'));
                }}
              >
                <Icon name="trash" className="h-4 w-4" />
              </button>
            </li>
          ))}
        </ul>
      </Section>

      <div id="zones" className="scroll-mt-4">
        <Section title="Vùng quan sát (ăn, uống…)">
          <ZoneEditor zones={settings.zones} patch={patch} />
        </Section>
      </div>

      <Section title="Khoảnh khắc và sức khoẻ">
        <Toggle
          label="Tự quay clip 10 giây khi bé gọi hoặc cử động mạnh"
          checked={settings.highlights.enabled}
          onChange={(v) => void patch({ highlights: { enabled: v } })}
        />
        <div className="mt-2 grid gap-3 sm:grid-cols-2">
          <NumberField
            label="Tối đa mỗi ngày"
            value={settings.highlights.maxPerDay}
            min={1}
            max={30}
            suffix="clip"
            onCommit={(v) => void patch({ highlights: { maxPerDay: v } })}
          />
        </div>
        <div className="mt-3">
          <Toggle
            label="Cảnh báo khi bé ít hoạt động bất thường hoặc chưa ăn (13:00, 18:00)"
            checked={settings.health.alerts}
            onChange={(v) => void patch({ health: { alerts: v } })}
          />
          <p className="text-xs text-slate-400">
            So với trung bình 7 ngày trước cùng khung giờ; cần ít nhất 3 ngày dữ liệu mới bắt đầu so
            sánh.
          </p>
        </div>
      </Section>

      <Section title="Phát hiện tiếng gọi bạn">
        <Toggle
          label="Bật"
          checked={cc.enabled}
          onChange={(v) => void patch({ detection: { contactCall: { enabled: v } } })}
        />
        <div className="mt-2 grid gap-3 sm:grid-cols-2">
          <NumberField
            label="Ngưỡng âm lượng"
            value={cc.thresholdDb}
            min={-90}
            max={0}
            suffix="dBFS"
            onCommit={(v) => void patch({ detection: { contactCall: { thresholdDb: v } } })}
          />
          <NumberField
            label="Cửa sổ (M)"
            value={cc.windowSec}
            min={5}
            max={300}
            suffix="giây"
            onCommit={(v) => void patch({ detection: { contactCall: { windowSec: v } } })}
          />
          <NumberField
            label="Số giây to (N)"
            value={cc.minLoudSec}
            min={1}
            max={300}
            suffix="giây"
            onCommit={(v) => void patch({ detection: { contactCall: { minLoudSec: v } } })}
          />
          <NumberField
            label="Nghỉ giữa 2 cảnh báo"
            value={cc.cooldownMin}
            min={1}
            max={240}
            suffix="phút"
            onCommit={(v) => void patch({ detection: { contactCall: { cooldownMin: v } } })}
          />
        </div>
        <div className="mt-3 rounded-lg bg-ink-800 p-3">
          <Toggle
            label="Tự huýt sáo đáp lại khi bạn chưa phản hồi"
            checked={cc.autoReplyEnabled}
            onChange={(v) => void patch({ detection: { contactCall: { autoReplyEnabled: v } } })}
          />
          {cc.autoReplyEnabled && (
            <div className="mt-2 grid gap-3 sm:grid-cols-2">
              <NumberField
                label="Chờ bạn phản hồi"
                value={cc.autoReplyAfterMin}
                min={1}
                max={30}
                suffix="phút"
                onCommit={(v) =>
                  void patch({ detection: { contactCall: { autoReplyAfterMin: v } } })
                }
              />
              <NumberField
                label="Tối đa 1 lần mỗi"
                value={cc.autoReplyMinIntervalMin}
                min={10}
                max={240}
                suffix="phút"
                onCommit={(v) =>
                  void patch({ detection: { contactCall: { autoReplyMinIntervalMin: v } } })
                }
              />
            </div>
          )}
          <p className="mt-2 text-xs text-slate-400">
            Không nên đáp mọi lần vẹt kêu: nó sẽ học rằng cứ kêu là có người, rồi kêu nhiều hơn.
          </p>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button className="btn-ghost" disabled={calibrating} onClick={() => void calibrate()}>
            {calibrating ? 'Đang nghe 60 giây…' : 'Hiệu chỉnh tự động'}
          </button>
          {calibration && (
            <>
              <span className="text-xs text-slate-400">
                Nền {calibration.noiseFloorDb} dB · p95 {calibration.p95Db} dB → gợi ý{' '}
                <b className="text-crest">{calibration.suggestedThresholdDb} dB</b>
              </span>
              <button
                className="btn-primary py-1.5"
                onClick={() =>
                  void patch({
                    detection: { contactCall: { thresholdDb: calibration.suggestedThresholdDb } },
                  })
                }
              >
                Áp dụng
              </button>
            </>
          )}
        </div>
      </Section>

      <Section title="Hoảng sợ ban đêm">
        <Toggle
          label="Bật"
          checked={nf.enabled}
          onChange={(v) => void patch({ detection: { nightFright: { enabled: v } } })}
        />
        <div className="mt-2 grid gap-3 sm:grid-cols-2">
          <label className="block">
            <span className="label">Từ</span>
            <input
              type="time"
              className="input"
              defaultValue={nf.start}
              onBlur={(e) =>
                e.target.value !== nf.start &&
                void patch({ detection: { nightFright: { start: e.target.value } } })
              }
            />
          </label>
          <label className="block">
            <span className="label">Đến</span>
            <input
              type="time"
              className="input"
              defaultValue={nf.end}
              onBlur={(e) =>
                e.target.value !== nf.end &&
                void patch({ detection: { nightFright: { end: e.target.value } } })
              }
            />
          </label>
          <NumberField
            label="Ngưỡng âm thanh đột biến"
            value={nf.audioThresholdDb}
            min={-90}
            max={0}
            suffix="dBFS"
            onCommit={(v) => void patch({ detection: { nightFright: { audioThresholdDb: v } } })}
          />
          <NumberField
            label="Số giây ồn cần có"
            value={nf.minLoudSec}
            min={1}
            max={30}
            suffix="giây"
            onCommit={(v) => void patch({ detection: { nightFright: { minLoudSec: v } } })}
          />
          <NumberField
            label="Trong khoảng"
            value={nf.windowSec}
            min={3}
            max={60}
            suffix="giây"
            onCommit={(v) => void patch({ detection: { nightFright: { windowSec: v } } })}
          />
          <NumberField
            label="Ngưỡng chuyển động"
            value={nf.motionThreshold}
            min={0.001}
            max={1}
            step={0.01}
            suffix="(0–1)"
            onCommit={(v) => void patch({ detection: { nightFright: { motionThreshold: v } } })}
          />
          <NumberField
            label="Đèn tự tắt sau"
            value={nf.lightAutoOffMin}
            min={1}
            max={240}
            suffix="phút"
            onCommit={(v) => void patch({ detection: { nightFright: { lightAutoOffMin: v } } })}
          />
        </div>
      </Section>

      {onLogout && (
        <button className="btn-ghost w-full" onClick={onLogout}>
          <Icon name="logout" /> Đăng xuất khỏi trình duyệt này
        </button>
      )}
    </div>
  );
}

/** Add a sound or a nature video from a YouTube link; the server downloads it in the background. */
function UrlImportForm({ onAdded }: { onAdded: () => Promise<void> | void }) {
  const toast = useToast();
  const [url, setUrl] = useState('');
  const [name, setName] = useState('');
  const [kind, setKind] = useState<'audio' | 'video'>('audio');
  const [noBirds, setNoBirds] = useState(false);
  const [maxMin, setMaxMin] = useState(30);
  const [jobs, setJobs] = useState<SoundImport[]>([]);

  const refresh = useCallback(async () => {
    const list = await api.soundImports().catch(() => []);
    setJobs(list.slice(0, 5));
    return list;
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Poll while something downloads; reload the library when it finishes.
  const running = jobs.some((j) => j.status === 'downloading' || j.status === 'converting');
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => {
      void refresh().then((list) => {
        if (!list.some((j) => j.status === 'downloading' || j.status === 'converting'))
          void onAdded();
      });
    }, 4000);
    return () => clearInterval(t);
  }, [running, refresh, onAdded]);

  const submit = async () => {
    try {
      await api.importSound({
        url,
        name: name || undefined,
        category: kind === 'video' ? 'other' : 'ambient',
        video: kind === 'video',
        noBirds: kind === 'video' ? noBirds : undefined,
        maxMin,
      });
      setUrl('');
      setName('');
      toast('Đang tải, xong sẽ hiện trong thư viện');
      await refresh();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  return (
    <div className="mt-3 rounded-lg bg-ink-800 p-3">
      <p className="mb-2 text-xs text-slate-400">
        Thêm từ link YouTube: âm thanh rừng/suối làm nhạc nền, hoặc video thiên nhiên để chiếu cho
        bé (cá bơi, rừng, suối). Tránh video có chim săn mồi (diều, cú) và video vẹt.
      </p>
      <div className="grid gap-2 sm:grid-cols-[2fr_1fr]">
        <input
          className="input"
          placeholder="https://www.youtube.com/watch?v=…"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
        />
        <input
          className="input"
          placeholder="Tên (để trống = tên video)"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-3 text-sm">
        <select
          className="input w-auto py-1.5"
          value={kind}
          onChange={(e) => setKind(e.target.value as 'audio' | 'video')}
        >
          <option value="audio">🌿 Chỉ lấy tiếng (nhạc nền)</option>
          <option value="video">📺 Lấy cả hình (chiếu cho bé)</option>
        </select>
        {kind === 'video' && (
          <label className="flex items-center gap-1 text-xs text-slate-300">
            <input
              type="checkbox"
              checked={noBirds}
              onChange={(e) => setNoBirds(e.target.checked)}
            />
            Tôi đã xem: không có chim trong video
          </label>
        )}
        <label className="flex items-center gap-1 text-xs text-slate-400">
          Lấy tối đa
          <input
            type="number"
            min={1}
            max={120}
            className="input w-16 py-1"
            value={maxMin}
            onChange={(e) => setMaxMin(Math.max(1, Math.min(120, Number(e.target.value) || 30)))}
          />
          phút
        </label>
        <button className="btn-primary" disabled={!url.trim()} onClick={() => void submit()}>
          <Icon name="upload" /> Tải về
        </button>
      </div>
      {jobs.length > 0 && (
        <ul className="mt-2 space-y-1 text-xs text-slate-400">
          {jobs.map((j) => (
            <li key={j.id}>
              {j.status === 'done'
                ? '✅'
                : j.status === 'failed'
                  ? '❌'
                  : j.status === 'converting'
                    ? '⚙️ đang chuyển định dạng'
                    : '⏬ đang tải'}{' '}
              {j.name}
              {j.error ? ` — ${j.error}` : ''}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
