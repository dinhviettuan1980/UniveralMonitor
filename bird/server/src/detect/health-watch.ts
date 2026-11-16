import type { ActivityToday, DaySummary, Zone } from '@birdmonitor/shared';

/** Fewer than this many past days with data = no baseline, no alert. */
export const MIN_BASELINE_DAYS = 3;
/** Today below this share of the usual (for the same hours) = unusual. */
export const LOW_ACTIVITY_RATIO = 0.4;
/** Camera samples needed for the hours compared (else the camera was down). */
const MIN_SAMPLE_COVERAGE = 0.7;
const SAMPLES_PER_HOUR = 240; // one every 15 s

export interface HealthFinding {
  rule: 'low_activity' | 'no_food';
  title: string;
  body: string;
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const window = (xs: number[] | undefined, from: number, to: number) => (xs ?? []).slice(from, to);
const avg = (xs: number[]) => (xs.length ? sum(xs) / xs.length : 0);

/**
 * Compares today from 06:00 until `untilHour` with the same hours of recent
 * days. A sick cockatiel goes quiet and still, and stops eating, often before
 * anything else shows; both signals must drop so a quiet day alone does not warn.
 */
export function assessHealth(
  today: ActivityToday,
  baseline: DaySummary[],
  untilHour: number,
  zones: Zone[],
): HealthFinding[] {
  if (baseline.length < MIN_BASELINE_DAYS) return [];
  const from = 6;
  const findings: HealthFinding[] = [];

  const samples = sum(window(today.motionSamplesByHour, from, untilHour));
  const coverage = samples / ((untilHour - from) * SAMPLES_PER_HOUR);
  const todayMove = samples ? sum(window(today.movingByHour, from, untilHour)) / samples : 0;
  const todayLoud = sum(window(today.loudSecByHour, from, untilHour));
  const usualMove = avg(
    baseline.map((d) => {
      const n = sum(window(d.activity.motionSamplesByHour, from, untilHour));
      return n ? sum(window(d.activity.movingByHour, from, untilHour)) / n : 0;
    }),
  );
  const usualLoud = avg(
    baseline.map((d) => sum(window(d.activity.loudSecByHour, from, untilHour))),
  );
  if (
    coverage >= MIN_SAMPLE_COVERAGE &&
    usualMove > 0 &&
    usualLoud > 0 &&
    todayMove < usualMove * LOW_ACTIVITY_RATIO &&
    todayLoud < usualLoud * LOW_ACTIVITY_RATIO
  ) {
    findings.push({
      rule: 'low_activity',
      title: 'Bé ít hoạt động bất thường',
      body:
        `Từ 6h đến ${untilHour}h bé cử động ${Math.round(todayMove * 100)}% thời gian (thường ${Math.round(usualMove * 100)}%) ` +
        `và kêu ${Math.round(todayLoud / 60)} phút (thường ${Math.round(usualLoud / 60)} phút). ` +
        'Vẹt ốm hay lả và im lặng: xem camera, để ý bé có xù lông, ngủ nhiều, bỏ ăn không.',
    });
  }

  for (const zone of zones.filter((z) => z.kind === 'food')) {
    const usualVisits = avg(baseline.map((d) => d.activity.zoneVisits?.[zone.id] ?? 0));
    const visits = today.zoneVisits?.[zone.id] ?? 0;
    if (coverage >= MIN_SAMPLE_COVERAGE && usualVisits >= 2 && visits === 0) {
      findings.push({
        rule: 'no_food',
        title: `Chưa thấy bé tới ${zone.name}`,
        body: `Từ sáng tới ${untilHour}h camera chưa thấy bé ở vùng "${zone.name}" (thường khoảng ${Math.round(usualVisits)} lần mỗi ngày). Xem cốc ăn còn hạt không và bé có ăn không. Nếu vừa dọn chuồng và dời cốc, vào Cài đặt → Vùng quan sát bấm "Vẽ lại".`,
      });
    }
  }
  return findings;
}
