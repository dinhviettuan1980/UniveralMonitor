import { dbToUnit } from '../lib/format';

/** Live microphone level of the phone (pushed ~5×/s over WebSocket). */
export function VuMeter({
  rmsDb,
  peakDb,
  thresholdDb,
}: {
  rmsDb?: number;
  peakDb?: number;
  thresholdDb?: number;
}) {
  const rms = rmsDb === undefined ? 0 : dbToUnit(rmsDb);
  const peak = peakDb === undefined ? 0 : dbToUnit(peakDb);
  const threshold = thresholdDb === undefined ? undefined : dbToUnit(thresholdDb);
  const loud = threshold !== undefined && rms >= threshold;
  return (
    <div className="flex items-center gap-3">
      <span className="w-14 shrink-0 text-xs text-slate-400">{loud ? 'Đang kêu' : 'Yên'}</span>
      <div className="relative h-3 flex-1 overflow-hidden rounded-full bg-ink-800">
        <div
          className={`h-full rounded-full transition-[width] duration-150 ${loud ? 'bg-gradient-to-r from-amber-400 to-red-500' : 'bg-gradient-to-r from-emerald-500 to-crest'}`}
          style={{ width: `${rms * 100}%` }}
        />
        <div
          className="absolute top-0 h-full w-0.5 bg-white/70 transition-[left] duration-150"
          style={{ left: `${peak * 100}%` }}
        />
        {threshold !== undefined && (
          <div
            className="absolute top-0 h-full w-px bg-red-400"
            style={{ left: `${threshold * 100}%` }}
            title="Ngưỡng tiếng gọi"
          />
        )}
      </div>
      <span className="w-16 shrink-0 text-right font-mono text-xs text-slate-400">
        {rmsDb === undefined ? '—' : `${rmsDb.toFixed(0)} dB`}
      </span>
    </div>
  );
}
