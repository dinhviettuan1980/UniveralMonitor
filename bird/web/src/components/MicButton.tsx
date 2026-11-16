import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { PushToTalkRecorder } from '../lib/recorder';
import { Icon, useToast } from './ui';

type Phase = 'idle' | 'recording' | 'sending';

/** Hold to talk: records while pressed, uploads on release, server plays it on the phone. */
export function MicButton() {
  const toast = useToast();
  const recorder = useRef<PushToTalkRecorder | null>(null);
  const [phase, setPhase] = useState<Phase>('idle');
  const [level, setLevel] = useState(0);
  const holding = useRef(false);

  useEffect(() => () => recorder.current?.release(), []);

  useEffect(() => {
    if (phase !== 'recording') return;
    let raf = 0;
    const loop = () => {
      setLevel(recorder.current?.level() ?? 0);
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [phase]);

  const start = async () => {
    if (phase !== 'idle') return;
    if (!PushToTalkRecorder.available) {
      toast('Trình duyệt chỉ cho dùng micro qua HTTPS. Hãy mở bằng https://…', 'error');
      return;
    }
    holding.current = true;
    recorder.current ??= new PushToTalkRecorder();
    try {
      await recorder.current.start();
      navigator.vibrate?.(15);
      if (!holding.current) {
        // released before the mic was ready
        recorder.current.cancel();
        return;
      }
      setPhase('recording');
    } catch (err) {
      holding.current = false;
      toast(`Không mở được micro: ${(err as Error).message}`, 'error');
    }
  };

  const stop = async () => {
    holding.current = false;
    if (phase !== 'recording' || !recorder.current) return;
    setPhase('sending');
    navigator.vibrate?.(10);
    try {
      const blob = await recorder.current.stop();
      if (!blob) {
        toast('Giữ nút lâu hơn một chút để nói');
        return;
      }
      const { item } = await api.talk(blob);
      toast(item.status === 'queued' ? 'Đã xếp hàng phát' : 'Đang phát cho vẹt nghe…', 'success');
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setPhase('idle');
      setLevel(0);
    }
  };

  const recording = phase === 'recording';
  return (
    <div className="flex flex-col items-center gap-2 select-none">
      <div className="relative">
        {recording && (
          <>
            <span className="ripple absolute inset-0 rounded-full bg-crest/40" />
            <span
              className="absolute inset-0 rounded-full bg-crest/30 transition-transform duration-75"
              style={{ transform: `scale(${1 + level * 0.6})` }}
            />
          </>
        )}
        <button
          type="button"
          aria-label="Nhấn giữ để nói"
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            void start();
          }}
          onPointerUp={() => void stop()}
          onPointerCancel={() => void stop()}
          onContextMenu={(e) => e.preventDefault()}
          disabled={phase === 'sending'}
          className={`relative flex h-24 w-24 touch-none items-center justify-center rounded-full shadow-xl transition active:scale-95 ${
            recording ? 'bg-red-500 text-white' : 'bg-crest text-ink-950'
          } disabled:opacity-60`}
        >
          <Icon name="mic" className="h-10 w-10" />
        </button>
      </div>
      <span className="text-xs text-slate-400">
        {recording
          ? 'Đang ghi… thả tay để gửi'
          : phase === 'sending'
            ? 'Đang gửi…'
            : 'Nhấn giữ để nói'}
      </span>
    </div>
  );
}
