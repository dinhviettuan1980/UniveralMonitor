import { useEffect, useState } from 'react';
import type { Sound } from '@birdmonitor/shared';
import { MicButton } from '../components/MicButton';
import { PlaybackIndicator, SoundBar } from '../components/SoundBar';
import { VideoView } from '../components/VideoView';
import { VuMeter } from '../components/VuMeter';
import { Icon, Section, useToast } from '../components/ui';
import { api, withMediaToken } from '../lib/api';
import { timeAgo } from '../lib/format';
import { useLive } from '../lib/live';

export function LivePage({ goSettings }: { goSettings: () => void }) {
  const live = useLive();
  const toast = useToast();
  const [sounds, setSounds] = useState<Sound[]>([]);
  const [threshold, setThreshold] = useState<number>();
  const [busy, setBusy] = useState<string>();

  useEffect(() => {
    void api
      .sounds()
      .then(setSounds)
      .catch(() => undefined);
    void api
      .settings()
      .then((s) => setThreshold(s.detection.contactCall.thresholdDb))
      .catch(() => undefined);
  }, []);

  const status = live.status;
  const run = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    try {
      await fn();
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <div className="space-y-4">
      <VideoView
        mediaToken={live.mediaToken}
        paused={Boolean(status?.device.thermal.streamPausedUntil)}
      />

      <div className="card space-y-3 p-4">
        <VuMeter rmsDb={live.level?.rmsDb} peakDb={live.level?.peakDb} thresholdDb={threshold} />
        <PlaybackIndicator playback={live.playback} />
        {status?.trainingRunning && (
          <div className="flex items-center justify-between gap-2 rounded-lg bg-crest/10 px-3 py-2 text-sm text-crest">
            <span>🎓 Đang học nói…</span>
            <button
              className="text-xs underline"
              onClick={() => void run('training', () => api.stopTraining().then(() => undefined))}
            >
              Dừng
            </button>
          </div>
        )}
      </div>

      <div className="flex justify-center py-2">
        <MicButton />
      </div>

      <Section title="Thư viện âm thanh">
        <SoundBar sounds={sounds} onEmpty={goSettings} />
      </Section>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <button
          className="btn-ghost"
          disabled={busy === 'clip'}
          onClick={() =>
            void run('clip', async () => {
              toast('Đang quay clip 15 giây…');
              const r = await api.clip(15);
              window.open(withMediaToken(r.path, live.mediaToken), '_blank');
            })
          }
        >
          <Icon name="video" /> {busy === 'clip' ? 'Đang quay…' : 'Quay clip'}
        </button>
        <button
          className="btn-ghost"
          onClick={() => window.open(withMediaToken('/api/snapshot', live.mediaToken), '_blank')}
        >
          <Icon name="camera" /> Chụp ảnh
        </button>
        {status?.light.available && (
          <button
            className={status.light.on ? 'btn-primary' : 'btn-ghost'}
            disabled={busy === 'light'}
            onClick={() => void run('light', async () => void (await api.light(!status.light.on)))}
          >
            <Icon name="bulb" /> Đèn {status.light.on ? 'bật' : 'tắt'}
          </button>
        )}
        {status && (
          <button
            className={status.ambient.playing ? 'btn-primary' : 'btn-ghost'}
            disabled={busy === 'ambient'}
            title={status.ambient.enabled ? 'Tắt nhạc nền tự động' : 'Bật nhạc nền tự động'}
            onClick={() =>
              void run('ambient', async () => {
                const r = await api.ambient(!status.ambient.enabled);
                toast(
                  !r.enabled
                    ? 'Đã tắt nhạc nền'
                    : r.playing
                      ? 'Đã bật nhạc nền'
                      : `Đã bật nhạc nền. ${r.reason ?? ''}`,
                );
              })
            }
          >
            <Icon name="music" /> Nhạc nền {status.ambient.enabled ? 'bật' : 'tắt'}
          </button>
        )}
        {status && (
          <button
            className="btn-ghost"
            disabled={busy === 'facing'}
            onClick={() =>
              void run('facing', async () => {
                const next = status.device.camera.facing === 'front' ? 'back' : 'front';
                await api.cameraFacing(next);
                toast(`Đã chuyển sang camera ${next === 'front' ? 'trước' : 'sau'}`);
              })
            }
          >
            <Icon name="flip" />{' '}
            {busy === 'facing'
              ? 'Đang chuyển…'
              : `Camera ${status.device.camera.facing === 'front' ? 'trước' : 'sau'}`}
          </button>
        )}
        <button
          className="btn-ghost"
          onClick={() => void run('focus', () => api.focus().then(() => undefined))}
        >
          <Icon name="focus" /> Lấy nét
        </button>
        <button
          className="btn-danger"
          onClick={() => void run('stop', async () => void (await api.stop()))}
        >
          <Icon name="stop" /> Im lặng
        </button>
      </div>

      <button
        className="w-full text-center text-xs text-slate-400 underline hover:text-crest"
        onClick={() => {
          goSettings();
          setTimeout(
            () => document.getElementById('zones')?.scrollIntoView({ behavior: 'smooth' }),
            300,
          );
        }}
      >
        Vừa dọn chuồng? Sửa vị trí cốc ăn, cốc nước
      </button>

      {status && (
        <p className="text-center text-xs text-slate-500">
          Gọi bạn gần nhất: {timeAgo(status.lastTriggers.contactCall)} · Hoảng đêm:{' '}
          {timeAgo(status.lastTriggers.nightFright)}
        </p>
      )}
    </div>
  );
}
