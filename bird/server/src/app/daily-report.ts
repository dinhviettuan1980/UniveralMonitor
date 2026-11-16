import type { ActivityToday, TrainingSession } from '@birdmonitor/shared';
import { formatDuration } from '../bot/format.js';

export interface DailyReportInput {
  activity: ActivityToday;
  training: TrainingSession[];
  automatedMediaSec: number;
  dailyLimitSec: number;
  nightFrights: number;
  /** Times the camera stopped answering today. */
  cameraOutages?: number;
  /** "hello (câu 1/5)" */
  teaching?: string;
  zones?: { name: string; kind: string; visits: number }[];
}

const BARS = '▁▂▃▄▅▆▇█';
/** Daytime hours shown in the activity sparkline. */
const FIRST_HOUR = 6;
const LAST_HOUR = 19;

/** One character per hour, scaled to the busiest hour. */
export function sparkline(values: number[]): string {
  const max = Math.max(...values);
  if (max <= 0) return BARS[0]!.repeat(values.length);
  return values
    .map((v) => BARS[Math.min(BARS.length - 1, Math.round((v / max) * (BARS.length - 1)))]!)
    .join('');
}

function busiestHour(values: number[]): number | undefined {
  const max = Math.max(...values);
  return max > 0 ? values.indexOf(max) : undefined;
}

/** Plain-text summary of the bird's day (Telegram + web alert). */
export function buildDailyReport(d: DailyReportInput): string {
  const calls = d.activity.contactCallsByHour.reduce((a, b) => a + b, 0);
  const loudSec = d.activity.loudSecByHour.reduce((a, b) => a + b, 0);
  const callPeak = busiestHour(d.activity.contactCallsByHour);
  const loudPeak = busiestHour(d.activity.loudSecByHour);
  const day = d.activity.loudSecByHour.slice(FIRST_HOUR, LAST_HOUR + 1);
  const plays = d.training.reduce((n, s) => n + s.plays, 0);
  const answers = d.training.reduce((n, s) => n + s.responses.length, 0);

  const samples = (d.activity.motionSamplesByHour ?? []).reduce((a, b) => a + b, 0);
  const moving = (d.activity.movingByHour ?? []).reduce((a, b) => a + b, 0);
  const movePeak = busiestHour(
    (d.activity.movingByHour ?? []).map((m, h) =>
      d.activity.motionSamplesByHour?.[h] ? m / d.activity.motionSamplesByHour[h]! : 0,
    ),
  );
  const lines = [
    `🗣 Gọi bạn: ${calls} lần${callPeak !== undefined ? ` (nhiều nhất lúc ${callPeak}h)` : ''}`,
    `🔊 Kêu/hót: ${formatDuration(loudSec)}${loudPeak !== undefined ? `, sôi nổi nhất ${loudPeak}h–${loudPeak + 1}h` : ''}`,
    `📊 ${FIRST_HOUR}h ${sparkline(day)} ${LAST_HOUR + 1}h`,
    samples > 0
      ? `🐾 Cử động: ${Math.round((moving / samples) * 100)}% thời gian quan sát${movePeak !== undefined ? `, nhiều nhất lúc ${movePeak}h` : ''}`
      : '🐾 Cử động: chưa có dữ liệu',
    d.training.length
      ? `🎓 Học nói: ${d.training.length} buổi, phát câu mẫu ${plays} lần, vẹt đáp ${answers} lần`
      : '🎓 Học nói: hôm nay không có buổi nào',
    `🎵 Media tự động: ${formatDuration(d.automatedMediaSec)} / ${formatDuration(d.dailyLimitSec)}`,
  ];
  if (d.zones?.length) {
    const icon: Record<string, string> = { food: '🍽', water: '💧', perch: '🪵', other: '📍' };
    lines.push(
      d.zones.map((z) => `${icon[z.kind] ?? '📍'} ${z.name}: ${z.visits} lần`).join(' · '),
    );
  }
  if (d.teaching) lines.push(`📚 Đang dạy: ${d.teaching}`);
  if (d.nightFrights > 0) lines.push(`🌙 Nghi hoảng đêm: ${d.nightFrights} lần`);
  if (d.cameraOutages !== undefined)
    lines.push(
      d.cameraOutages === 0
        ? '🩺 Hệ thống: camera chạy ổn cả ngày'
        : `🩺 Hệ thống: camera ngừng ${d.cameraOutages} lần hôm nay (xem tab Nhật ký)`,
    );
  if (answers > 0) lines.push('Mở tab Lịch sử → Học nói để nghe lại các lần vẹt đáp.');
  return lines.join('\n');
}
