import type { PlaybackState, Sound } from '@birdmonitor/shared';
import { ApiError, api } from '../lib/api';
import { Icon, useToast } from './ui';

const CATEGORY_EMOJI: Record<Sound['category'], string> = {
  whistle: '🎵',
  voice: '🗣',
  ambient: '🌿',
  other: '🔊',
};

/** One tap = play. The most used control of the day, so it is kept big and flat. */
export function SoundBar({ sounds, onEmpty }: { sounds: Sound[]; onEmpty?: () => void }) {
  const toast = useToast();

  const play = async (s: Sound, confirmBirdVideo = false) => {
    try {
      const { item } = await api.playSound(s.id, confirmBirdVideo || undefined);
      toast(
        item.status === 'queued' ? `Đã xếp hàng "${s.name}"` : `Đang phát "${s.name}"`,
        'success',
      );
    } catch (err) {
      if (err instanceof ApiError && err.code === 'BIRD_VIDEO_WARNING') {
        if (window.confirm(`⚠️ ${err.message}`)) await play(s, true);
        return;
      }
      toast((err as Error).message, 'error');
    }
  };

  if (sounds.length === 0) {
    return (
      <button className="btn-ghost w-full" onClick={onEmpty}>
        <Icon name="upload" /> Thêm âm thanh vào thư viện
      </button>
    );
  }
  return (
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
      {sounds.map((s) => (
        <button
          key={s.id}
          onClick={() => void play(s)}
          className="btn-ghost justify-start truncate py-3 text-left"
        >
          <span>{s.containsBirdVideo ? '🎞' : CATEGORY_EMOJI[s.category]}</span>
          <span className="truncate">{s.name}</span>
        </button>
      ))}
    </div>
  );
}

export function PlaybackIndicator({ playback }: { playback?: PlaybackState }) {
  const toast = useToast();
  if (!playback?.current && !playback?.queue.length) return null;
  const c = playback.current;
  return (
    <div className="flex items-center justify-between gap-3 rounded-xl bg-crest/10 px-3 py-2 text-sm text-crest">
      <span className="truncate">
        {c ? (c.status === 'preparing' ? '⏳ Chuẩn bị ' : '🔊 Đang phát ') : ''}
        {c?.label}
        {playback.queue.length > 0 && (
          <span className="text-slate-400"> · {playback.queue.length} chờ</span>
        )}
      </span>
      <button
        className="rounded-lg bg-crest/20 px-2.5 py-1 text-xs font-semibold"
        onClick={() => void api.stop().catch((e: Error) => toast(e.message, 'error'))}
      >
        Dừng
      </button>
    </div>
  );
}
