import { useEffect, useRef, useState } from 'react';
import type { RuntimeSettings, RuntimeSettingsPatch, Sound } from '@birdmonitor/shared';
import { api } from '../lib/api';
import { PushToTalkRecorder } from '../lib/recorder';
import { NumberField, Section, Toggle, useToast } from './ui';

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Record a phrase in the owner's voice and save it as a "voice" sound. */
function PhraseRecorder({ onSaved }: { onSaved: (s: Sound) => void }) {
  const toast = useToast();
  const rec = useRef<PushToTalkRecorder | undefined>(undefined);
  const [recording, setRecording] = useState(false);
  const [name, setName] = useState('hello');
  const [saving, setSaving] = useState(false);

  useEffect(() => () => rec.current?.release(), []);

  const start = async () => {
    try {
      rec.current ??= new PushToTalkRecorder();
      await rec.current.start();
      setRecording(true);
    } catch (err) {
      toast(`Không mở được micro: ${(err as Error).message}`, 'error');
    }
  };

  const stop = async () => {
    setRecording(false);
    const blob = await rec.current?.stop();
    if (!blob) return toast('Đoạn ghi quá ngắn, thử lại', 'error');
    setSaving(true);
    try {
      const ext = blob.type.includes('mp4') ? 'm4a' : 'webm';
      const file = new File([blob], `${name || 'cau-mau'}.${ext}`, { type: blob.type });
      const s = await api.uploadSound(file, name || 'Câu mẫu', 'voice');
      toast(`Đã lưu câu mẫu "${s.name}"`, 'success');
      onSaved(s);
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setSaving(false);
    }
  };

  if (!PushToTalkRecorder.available)
    return <p className="text-xs text-slate-400">Ghi âm cần mở trang qua HTTPS.</p>;
  return (
    <div className="flex flex-wrap items-end gap-2">
      <label className="block min-w-0 flex-1">
        <span className="label">Ghi câu mẫu bằng giọng bạn</span>
        <input
          id="phrase-name"
          className="input"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Tên câu, vd hello"
        />
      </label>
      <button
        className={recording ? 'btn-danger' : 'btn-ghost'}
        disabled={saving}
        onClick={() => void (recording ? stop() : start())}
      >
        {saving ? 'Đang lưu…' : recording ? '⏹ Dừng và lưu' : '🎙 Bắt đầu ghi'}
      </button>
    </div>
  );
}

export function TrainingSettings({
  settings,
  sounds,
  patch,
  reloadSounds,
}: {
  settings: RuntimeSettings;
  sounds: Sound[];
  patch: (p: RuntimeSettingsPatch) => Promise<void>;
  reloadSounds: () => Promise<void>;
}) {
  const toast = useToast();
  const t = settings.training;
  const [times, setTimes] = useState(t.times.join(', '));
  useEffect(() => setTimes(t.times.join(', ')), [t.times]);
  const voices = sounds.filter((s) => !s.containsBirdVideo);
  const autoPhrase = sounds.find((s) => s.category === 'voice' && !s.containsBirdVideo);

  const saveTimes = () => {
    const list = times
      .split(/[,\s]+/)
      .map((x) => x.trim())
      .filter(Boolean)
      .map((x) => (/^\d:\d\d$/.test(x) ? `0${x}` : x));
    const bad = list.find((x) => !HHMM.test(x));
    if (bad) return toast(`Giờ không hợp lệ: ${bad} (dùng HH:MM)`, 'error');
    const early = list.find((x) => x < '06:00' || x >= '19:00');
    if (early) return toast(`${early} là giờ vẹt ngủ, chỉ dạy từ 06:00 đến 19:00`, 'error');
    void patch({ training: { times: [...new Set(list)].sort() } });
  };

  return (
    <Section
      title="Lớp học nói"
      action={
        <Toggle
          label=""
          checked={t.enabled}
          onChange={(v) => void patch({ training: { enabled: v } })}
        />
      }
    >
      <p className="mb-3 text-xs text-slate-400">
        Mỗi buổi phát câu mẫu, nghỉ vài giây để nghe vẹt đáp; lần nào vẹt kêu trong lúc nghỉ được
        lưu lại ở tab Lịch sử. Dạy một câu ngắn mỗi lần. Tối về, nói đúng câu đó mỗi khi bước vào
        nhà để vẹt gắn câu với lúc bạn xuất hiện.
      </p>
      <div className="space-y-3">
        <PhraseRecorder
          onSaved={(s) =>
            void reloadSounds().then(() =>
              patch({ training: { curriculum: [...t.curriculum, s.id] } }),
            )
          }
        />
        <Curriculum settings={settings} sounds={voices} patch={patch} />
        <div className="grid gap-3 sm:grid-cols-2">
          {t.curriculum.length === 0 && (
            <label className="block">
              <span className="label">Câu đang dạy</span>
              <select
                id="training-phrase"
                className="input"
                value={t.soundId ?? ''}
                onChange={(e) => void patch({ training: { soundId: e.target.value || null } })}
              >
                <option value="">
                  — tự chọn loại "Giọng nói"{autoPhrase ? ` (${autoPhrase.name})` : ''} —
                </option>
                {voices.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="block">
            <span className="label">Giờ học (06:00–19:00)</span>
            <input
              id="training-times"
              className="input"
              value={times}
              onChange={(e) => setTimes(e.target.value)}
              onBlur={saveTimes}
              placeholder="07:00, 12:00, 17:30"
            />
          </label>
          <NumberField
            label="Mỗi buổi"
            value={t.sessionMin}
            min={1}
            max={20}
            suffix="phút"
            onCommit={(v) => void patch({ training: { sessionMin: v } })}
          />
          <NumberField
            label="Nghỉ nghe vẹt đáp"
            value={t.gapSec}
            min={5}
            max={60}
            suffix="giây"
            onCommit={(v) => void patch({ training: { gapSec: v } })}
          />
          <NumberField
            label="Ôn câu cũ: cứ mỗi"
            value={t.reviewEvery}
            min={0}
            max={10}
            suffix="lần (0 = tắt)"
            onCommit={(v) => void patch({ training: { reviewEvery: v } })}
          />
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            className="btn-primary"
            onClick={() =>
              void api.runTraining().then(
                () => toast(`Bắt đầu học ${t.sessionMin} phút`, 'success'),
                (e: Error) => toast(e.message, 'error'),
              )
            }
          >
            Học thử ngay
          </button>
          <button
            className="btn-ghost"
            onClick={() => void api.stopTraining().then(() => toast('Đã dừng'))}
          >
            Dừng buổi học
          </button>
        </div>
      </div>
    </Section>
  );
}

/** Ordered phrases, easiest first; the lesson teaches the one at `stage`. */
function Curriculum({
  settings,
  sounds,
  patch,
}: {
  settings: RuntimeSettings;
  sounds: Sound[];
  patch: (p: RuntimeSettingsPatch) => Promise<void>;
}) {
  const toast = useToast();
  const t = settings.training;
  const [pick, setPick] = useState('');
  const byId = new Map(sounds.map((s) => [s.id, s]));
  const stage = Math.min(t.stage, Math.max(0, t.curriculum.length - 1));
  const save = (curriculum: string[], nextStage = stage) =>
    void patch({
      training: {
        curriculum,
        stage: Math.max(0, Math.min(nextStage, Math.max(0, curriculum.length - 1))),
      },
    });
  const move = (i: number, d: -1 | 1) => {
    const list = [...t.curriculum];
    const j = i + d;
    if (j < 0 || j >= list.length) return;
    [list[i], list[j]] = [list[j]!, list[i]!];
    save(list);
  };
  const advance = (delta: 1 | -1) =>
    void api.trainingAdvance(delta).then(
      (r) => {
        toast(
          delta > 0 ? `Giỏi quá! Giờ dạy "${r.phrase}"` : `Quay lại câu "${r.phrase}"`,
          'success',
        );
        void patch({ training: {} });
      },
      (e: Error) => toast(e.message, 'error'),
    );

  return (
    <div className="rounded-lg bg-ink-800 p-3">
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="text-sm font-semibold">Giáo trình (dễ → khó)</span>
        {t.curriculum.length > 0 && (
          <span className="text-xs text-slate-400">
            câu {stage + 1}/{t.curriculum.length}
          </span>
        )}
      </div>
      {t.curriculum.length === 0 && (
        <p className="text-xs text-slate-400">
          Chưa có giáo trình: đang dạy một câu cố định. Ghi âm hoặc thêm các câu theo thứ tự từ dễ
          đến khó, ví dụ: tên bé → hello → bé ngoan → chào mẹ.
        </p>
      )}
      <ol className="space-y-1">
        {t.curriculum.map((id, i) => {
          const s = byId.get(id);
          const mark = i < stage ? '✅' : i === stage ? '👉' : '⏳';
          return (
            <li
              key={`${id}-${i}`}
              className={`flex items-center gap-2 rounded-md px-2 py-1 text-sm ${i === stage ? 'bg-crest/15 text-crest' : ''}`}
            >
              <span>{mark}</span>
              <span className="min-w-0 flex-1 truncate">
                {i + 1}. {s?.name ?? '(âm thanh đã xoá)'}
              </span>
              <button
                className="px-1 text-slate-400 hover:text-white"
                aria-label="Lên"
                onClick={() => move(i, -1)}
              >
                ↑
              </button>
              <button
                className="px-1 text-slate-400 hover:text-white"
                aria-label="Xuống"
                onClick={() => move(i, 1)}
              >
                ↓
              </button>
              <button
                className="px-1 text-red-300"
                aria-label="Bỏ khỏi giáo trình"
                onClick={() =>
                  save(
                    t.curriculum.filter((_, k) => k !== i),
                    i < stage ? stage - 1 : stage,
                  )
                }
              >
                ✕
              </button>
            </li>
          );
        })}
      </ol>
      <div className="mt-2 flex flex-wrap gap-2">
        <select
          id="curriculum-add"
          className="input w-auto min-w-0 flex-1 py-1.5"
          value={pick}
          onChange={(e) => setPick(e.target.value)}
        >
          <option value="">— thêm câu từ thư viện —</option>
          {sounds.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
        <button
          className="btn-ghost py-1.5"
          disabled={!pick}
          onClick={() => {
            save([...t.curriculum, pick]);
            setPick('');
          }}
        >
          Thêm
        </button>
      </div>
      {t.curriculum.length > 1 && (
        <div className="mt-3 flex flex-wrap gap-2">
          <button
            className="btn-primary py-1.5"
            disabled={stage >= t.curriculum.length - 1}
            onClick={() => advance(1)}
          >
            🎉 Bé đã thuộc → câu tiếp
          </button>
          <button className="btn-ghost py-1.5" disabled={stage === 0} onClick={() => advance(-1)}>
            ← Câu trước
          </button>
        </div>
      )}
    </div>
  );
}
