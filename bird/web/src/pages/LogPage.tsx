import { useEffect, useMemo, useState } from 'react';
import type { LogEntry } from '@birdmonitor/shared';
import { api } from '../lib/api';
import { formatDateTime } from '../lib/format';
import { useLive } from '../lib/live';

export function LogPage() {
  const live = useLive();
  const [initial, setInitial] = useState<LogEntry[]>([]);
  const [filter, setFilter] = useState<'all' | 'warn'>('all');

  useEffect(
    () =>
      void api
        .logs(300)
        .then(setInitial)
        .catch(() => undefined),
    [],
  );

  const entries = useMemo(() => {
    const seen = new Set<string>();
    return [...live.logs, ...initial].filter((e) => {
      if (seen.has(e.id)) return false;
      seen.add(e.id);
      return filter === 'all' || e.level !== 'info';
    });
  }, [live.logs, initial, filter]);

  return (
    <div className="card p-4">
      <div className="mb-3 flex gap-2">
        {(['all', 'warn'] as const).map((f) => (
          <button
            key={f}
            className={filter === f ? 'btn-primary py-1.5' : 'btn-ghost py-1.5'}
            onClick={() => setFilter(f)}
          >
            {f === 'all' ? 'Tất cả' : 'Cảnh báo & lỗi'}
          </button>
        ))}
      </div>
      <ul className="space-y-1.5">
        {entries.map((e) => (
          <li key={e.id} className="flex gap-3 text-sm">
            <span className="w-24 shrink-0 font-mono text-xs leading-5 text-slate-500">
              {formatDateTime(e.at)}
            </span>
            <span
              className={
                e.level === 'error'
                  ? 'text-red-300'
                  : e.level === 'warn'
                    ? 'text-amber-300'
                    : 'text-slate-200'
              }
            >
              {e.message}
            </span>
          </li>
        ))}
        {entries.length === 0 && <li className="text-sm text-slate-400">Chưa có sự kiện.</li>}
      </ul>
    </div>
  );
}
