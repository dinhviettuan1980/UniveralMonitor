import { useEffect, useState } from 'react';
import type { RuntimeSettings, Sound, TrainingSession } from '@birdmonitor/shared';
import { Section, useToast } from '../components/ui';
import { api } from '../lib/api';

/**
 * The speech-training plan for the cockatiel, with the bird's real progress on
 * top (level, phrase being taught, learned phrases, answers this week).
 */

interface Stage {
  title: string;
  when: string;
  steps: string[];
  system: string;
  done: string;
}

const STAGES: Stage[] = [
  {
    title: 'Làm quen và tin tưởng',
    when: 'Tuần 1–2',
    steps: [
      'Nói chuyện nhẹ nhàng mỗi lần đi ngang lồng, gọi tên bé.',
      'Cho ăn kê bằng tay; tập cho bé bước lên ngón tay ("lên nào").',
      'Tìm món thưởng bé thích nhất (thường là kê chùm), chỉ dùng khi dạy.',
    ],
    system:
      'Chỉ xem và nghe (nút "Nghe" trên video) để biết bé hay kêu giờ nào; xem biểu đồ "Hôm nay của vẹt" ở tab Lịch sử. Chưa bật Lớp học nói.',
    done: 'Bé ăn từ tay và không sợ khi bạn lại gần lồng.',
  },
  {
    title: 'Tiếng huýt sáo riêng của hai người',
    when: 'Tuần 2–6',
    steps: [
      'Chọn một đoạn huýt 2–3 nốt riêng, ví dụ "huýt–huýt–huýýt" lên giọng.',
      'Dùng nó làm tiếng gọi nhau: bé kêu gọi thì bạn huýt đoạn này đáp lại.',
      'Bài dễ nhất với cockatiel, kể cả con mái.',
    ],
    system:
      'Ghi âm đoạn huýt, tải lên loại "Huýt sáo". Telegram báo "Vẹt đang gọi bạn" thì bấm "Phát tiếng huýt sáo". Bận thì bật "Tự huýt sáo đáp lại".',
    done: 'Bé huýt lại được đoạn của bạn, dù chưa đủ nốt.',
  },
  {
    title: 'Tên của bé',
    when: 'Tuần 4–10',
    steps: [
      'Từ đầu tiên nên là tên bé: bé nghe nhiều nhất và thường ngắn.',
      'Nói tên mỗi lần chào, cho ăn, thay nước.',
    ],
    system:
      'Cài đặt → Lớp học nói: ghi âm tên bé làm câu 1 của giáo trình, bật học 07:00 · 12:00 · 17:30, mỗi buổi 5 phút. Tối nghe lại ở Lịch sử → Học nói.',
    done: 'Bé tự nói gần đúng tên mình vài lần trong 3 ngày liền → bấm "Bé đã thuộc".',
  },
  {
    title: '"hello" và chào khi bạn về',
    when: 'Tuần 8–16',
    steps: [
      'Máy dạy "hello" ban ngày; tên bé vẫn được ôn tự động.',
      'Mỗi lần bước vào nhà, nói "hello" đúng giọng trong file ghi âm, thưởng khi bé đáp.',
      'Sau vài tuần bé sẽ tự nói "hello" khi nghe bạn mở cửa.',
    ],
    system:
      'Giáo trình câu 2 = "hello", giữ "Ôn câu cũ: cứ mỗi 4 lần". Báo cáo 20:00 cho biết hôm nay vẹt đáp bao nhiêu lần.',
    done: 'Bé nói "hello" khi bạn về, ít nhất 1 lần mỗi ngày trong một tuần.',
  },
  {
    title: 'Câu 2–3 từ, đúng ngữ cảnh',
    when: 'Tháng 3–6',
    steps: [
      '"Bé ngoan quá", "chào mẹ", "ăn nè", "bye bye".',
      'Mỗi câu gắn với một việc cố định: "ăn nè" lúc đổ thức ăn, "bye bye" lúc ra cửa.',
      'Vẫn một câu một lúc; câu dài thì dạy từng nửa rồi ghép.',
    ],
    system:
      'Thêm từng câu vào giáo trình theo thứ tự dễ → khó. Ban ngày nói từ xa bằng nút mic; tối về nói trực tiếp đúng lúc.',
    done: 'Bé có 3–5 từ hoặc câu dùng đúng lúc.',
  },
  {
    title: 'Nâng cao: hát giai điệu và hỏi đáp',
    when: 'Từ tháng 6',
    steps: [
      'Giai điệu: 4–6 nốt đầu một bài quen, huýt chậm và rõ; thuộc thì nối thêm 2–4 nốt.',
      'Hỏi đáp: "Bé đâu?" → "đây"; "Chào buổi sáng" → "hello".',
      'Gọi tên từng người trong nhà khi họ xuất hiện.',
    ],
    system:
      'Ghi âm giai điệu dài dần thành các câu kế tiếp (4 → 6 → 8 nốt). Câu hỏi đáp: ghi cả câu hỏi lẫn câu trả lời trong một file.',
    done: 'Giữ 1–2 buổi học mỗi ngày và ôn câu cũ thường xuyên.',
  },
];

const RULES: [string, string][] = [
  ['Một câu một lúc', 'Dạy xong câu này mới sang câu khác. Câu 1–3 âm tiết dễ nhất.'],
  ['Giọng cao, vui, giống nhau', 'Cùng một ngữ điệu mỗi lần. Vẹt học ngữ điệu trước, chữ sau.'],
  ['Đúng ngữ cảnh', '"hello" lúc về, "bye bye" lúc đi, "ăn nè" lúc cho ăn.'],
  ['Thưởng ngay', 'Âm gần giống là thưởng trong 2 giây. Máy không làm thay được.'],
  ['Ngắn và đều', '5–15 phút mỗi buổi, 2–4 buổi mỗi ngày. Sáng sớm và chiều tối bé hăng nhất.'],
  [
    'Không ép, không mắng',
    'Bé bỏ đi, xù lông, cắn thì dừng. Một buổi căng thẳng làm lùi nhiều tuần.',
  ],
];

const DAY: [string, string, string][] = [
  ['06:30', 'Máy', 'Nhạc nền nhẹ (tối đa 2 giờ buổi sáng)'],
  ['07:00', 'Máy', 'Buổi học 5 phút'],
  ['Trong ngày', 'Bạn, từ xa', 'Xem, nghe; bé gọi thì đáp bằng nút huýt sáo hoặc nói qua nút mic'],
  ['12:00', 'Máy', 'Buổi học 5 phút'],
  ['14:00', 'Máy', 'Nhạc nền buổi chiều (tối đa 2 giờ)'],
  ['17:30', 'Máy', 'Buổi học 5 phút'],
  ['Lúc về', 'Bạn', 'Nói "hello" ngay ở cửa, thưởng khi bé đáp; dạy trực tiếp 10 phút'],
  ['19:00', 'Máy + bạn', 'Máy tắt hết; phủ lồng. Bé cần ngủ 10–12 tiếng'],
  ['20:00', 'Máy', 'Báo cáo trên Telegram; nghe lại các lần bé đáp'],
];

const WEEK_MS = 7 * 24 * 3600_000;

function Progress({
  settings,
  sounds,
  sessions,
  onLevel,
}: {
  settings: RuntimeSettings;
  sounds: Sound[];
  sessions: TrainingSession[];
  onLevel: (level: number) => void;
}) {
  const t = settings.training;
  const name = (id: string) => sounds.find((s) => s.id === id)?.name ?? '(đã xoá)';
  const stage = Math.min(t.stage, Math.max(0, t.curriculum.length - 1));
  const week = sessions.filter((s) => Date.now() - new Date(s.startedAt).getTime() < WEEK_MS);
  const answers = week.reduce((n, s) => n + s.responses.length, 0);
  return (
    <Section title="Bé đang ở đâu">
      <div className="grid gap-3 sm:grid-cols-3">
        <div className="rounded-lg bg-ink-800 p-3">
          <p className="text-xs text-slate-400">Cấp hiện tại</p>
          <p className="text-2xl font-semibold text-crest">
            {t.level} <span className="text-sm text-slate-300">· {STAGES[t.level]?.title}</span>
          </p>
        </div>
        <div className="rounded-lg bg-ink-800 p-3">
          <p className="text-xs text-slate-400">Đang dạy</p>
          <p className="text-lg font-semibold">
            {t.curriculum.length ? `"${name(t.curriculum[stage]!)}"` : 'chưa có giáo trình'}
          </p>
          {t.curriculum.length > 0 && (
            <p className="text-xs text-slate-400">
              câu {stage + 1}/{t.curriculum.length}
            </p>
          )}
        </div>
        <div className="rounded-lg bg-ink-800 p-3">
          <p className="text-xs text-slate-400">7 ngày qua</p>
          <p className="text-lg font-semibold">
            {week.length} buổi học · <span className="text-crest">bé đáp {answers} lần</span>
          </p>
        </div>
      </div>
      {t.curriculum.length > 0 && (
        <ol className="mt-3 flex flex-wrap gap-2 text-sm">
          {t.curriculum.map((id, i) => (
            <li
              key={`${id}-${i}`}
              className={`rounded-full px-3 py-1 ${i < stage ? 'bg-emerald-500/15 text-emerald-300' : i === stage ? 'bg-crest/20 text-crest' : 'bg-ink-800 text-slate-400'}`}
            >
              {i < stage ? '✅' : i === stage ? '👉' : '⏳'} {name(id)}
            </li>
          ))}
        </ol>
      )}
      <label className="mt-3 flex flex-wrap items-center gap-2 text-sm">
        <span className="text-slate-400">Đổi cấp hiện tại:</span>
        <select
          id="plan-level"
          className="input w-auto py-1.5"
          value={t.level}
          onChange={(e) => onLevel(Number(e.target.value))}
        >
          {STAGES.map((s, i) => (
            <option key={i} value={i}>
              Cấp {i} · {s.title}
            </option>
          ))}
        </select>
      </label>
    </Section>
  );
}

export function PlanPage() {
  const toast = useToast();
  const [settings, setSettings] = useState<RuntimeSettings>();
  const [sounds, setSounds] = useState<Sound[]>([]);
  const [sessions, setSessions] = useState<TrainingSession[]>([]);

  useEffect(() => {
    void Promise.all([api.settings(), api.sounds(), api.training()]).then(
      ([s, snd, tr]) => {
        setSettings(s);
        setSounds(snd);
        setSessions(tr.sessions);
      },
      (e: Error) => toast(e.message, 'error'),
    );
  }, [toast]);

  const level = settings?.training.level ?? -1;
  return (
    <div className="space-y-4">
      <div className="px-1">
        <h2 className="text-xl font-semibold">Lộ trình dạy bé nói và hót</h2>
        <p className="mt-1 text-sm text-slate-400">
          Khoảng 6 tháng, 6 cấp. Máy dạy lặp lại khi chủ vắng nhà; buổi tối chủ dạy trực tiếp và
          thưởng. Lên cấp theo dấu hiệu, không theo lịch.
        </p>
      </div>

      {settings && (
        <Progress
          settings={settings}
          sounds={sounds}
          sessions={sessions}
          onLevel={(lv) =>
            void api.patchSettings({ training: { level: lv } }).then(
              (s) => {
                setSettings(s);
                toast(`Đã chuyển sang cấp ${lv}`, 'success');
              },
              (e: Error) => toast(e.message, 'error'),
            )
          }
        />
      )}

      <Section title="Kỳ vọng thực tế với cockatiel">
        <ul className="space-y-1.5 text-sm text-slate-300">
          <li>
            <b>Con trống</b> học nói và hót tốt hơn hẳn; <b>con mái</b> hiếm khi nói nhưng vẫn huýt
            sáo được.
          </li>
          <li>Dễ học nhất từ 3 tháng đến 1 tuổi; chim lớn vẫn học được, chậm hơn.</li>
          <li>
            Thường 5–15 từ, giọng rè và nhỏ. Cockatiel <b>hót giỏi hơn nói</b>.
          </li>
          <li>2–8 tuần cho từ đầu tiên; có bé 6 tháng mới nói, vẫn bình thường.</li>
        </ul>
      </Section>

      <Section title="Sáu nguyên tắc">
        <div className="grid gap-2 sm:grid-cols-2">
          {RULES.map(([title, text]) => (
            <div key={title} className="rounded-lg bg-ink-800 p-3 text-sm">
              <p className="font-semibold">{title}</p>
              <p className="text-slate-400">{text}</p>
            </div>
          ))}
        </div>
      </Section>

      <Section title="Sáu cấp độ">
        <ol className="space-y-3">
          {STAGES.map((s, i) => (
            <li
              key={s.title}
              className={`rounded-xl border p-4 ${i === level ? 'border-crest bg-crest/5' : 'border-ink-700'}`}
            >
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <p className="font-semibold">
                  <span className="mr-2 font-mono text-crest">Cấp {i}</span>
                  {s.title}
                  {i === level && (
                    <span className="ml-2 rounded-full bg-crest px-2 py-0.5 text-[11px] text-ink-950">
                      bé đang ở đây
                    </span>
                  )}
                  {i < level && <span className="ml-2 text-xs text-emerald-300">✅ xong</span>}
                </p>
                <span className="text-xs text-slate-400">{s.when}</span>
              </div>
              <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-slate-300">
                {s.steps.map((x) => (
                  <li key={x}>{x}</li>
                ))}
              </ul>
              <p className="mt-2 rounded-lg bg-ink-800 p-2.5 text-xs text-slate-300">
                <b className="mr-1 font-mono text-crest">HỆ THỐNG</b>
                {s.system}
              </p>
              <p className="mt-2 text-xs text-emerald-300">Lên cấp khi: {s.done}</p>
            </li>
          ))}
        </ol>
      </Section>

      <Section title="Một ngày mẫu">
        <table className="w-full text-sm">
          <tbody>
            {DAY.map(([time, who, what]) => (
              <tr key={time} className="border-b border-ink-700/60 last:border-0">
                <td className="py-1.5 pr-3 font-mono whitespace-nowrap text-crest">{time}</td>
                <td className="py-1.5 pr-3 whitespace-nowrap text-slate-400">{who}</td>
                <td className="py-1.5">{what}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>

      <Section title="Khi nào dừng hoặc đổi cách">
        <ul className="space-y-1.5 text-sm text-slate-300">
          <li>
            Bé xù lông, quay lưng, cắn trong buổi học → dừng, giảm còn 1–2 buổi ngắn mỗi ngày.
          </li>
          <li>
            Nhổ lông, kêu thét lâu → tắt Lớp học nói một tuần, chơi trực tiếp nhiều hơn; kéo dài thì
            hỏi bác sĩ thú y.
          </li>
          <li>6–8 tuần không tiến bộ → đổi câu ngắn hơn hoặc sang huýt sáo.</li>
          <li>
            Bé kêu gọi cả ngày → chỉ đáp khi bé yên vài giây; giữ "Tự đáp lại" 1 lần mỗi 30 phút.
          </li>
          <li>
            Ban đêm (19:00–06:00) không dạy, không phát tiếng, không bật đèn. Hệ thống đã chặn sẵn.
          </li>
        </ul>
      </Section>
    </div>
  );
}
