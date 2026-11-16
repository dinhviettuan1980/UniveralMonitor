import { useEffect, useRef, useState } from 'react';
import { api, withMediaToken } from '../lib/api';
import { useLive } from '../lib/live';
import { readMjpeg } from '../lib/mjpeg';
import { Icon } from './ui';

/** No new frame for this long = stalled stream; reconnect. */
const STALL_MS = 8000;
const ROTATION_KEY = 'birdmonitor.rotation';
/** Zoom steps on the phone camera (values IP Webcam accepts): 1x … 8x. */
const ZOOM_STEPS = [100, 149, 198, 247, 296, 401, 499, 604, 800];
const zoomLabel = (z: number) => `${(z / 100).toFixed(z % 100 ? 1 : 0)}x`;

/** Rotation chosen in this browser (the phone may be mounted upside down). */
function savedRotation(): number {
  try {
    const v = Number(localStorage.getItem(ROTATION_KEY));
    return [0, 90, 180, 270].includes(v) ? v : 0;
  } catch {
    return 0;
  }
}
const RETRY_MS = 3000;

/**
 * Live view. Video is read frame by frame with fetch() so a stalled stream is
 * noticed and reconnected (24/7 viewing); the speaker button plays the phone's
 * microphone as an MP3 stream. Both stop while the tab is hidden.
 */
export function VideoView({ mediaToken, paused }: { mediaToken?: string; paused?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const [visible, setVisible] = useState(document.visibilityState === 'visible');
  const [state, setState] = useState<'connecting' | 'live' | 'retrying'>('connecting');
  const [listening, setListening] = useState(false);
  const { status } = useLive();
  const zoom = status?.device.camera.zoom ?? 100;
  const [zoomBusy, setZoomBusy] = useState(false);
  const [zoomNote, setZoomNote] = useState<string>();
  const stepZoom = async (dir: 1 | -1) => {
    const i = ZOOM_STEPS.findIndex((s) => s >= zoom - 3);
    const next = ZOOM_STEPS[Math.max(0, Math.min(ZOOM_STEPS.length - 1, (i < 0 ? 0 : i) + dir))]!;
    if (next === zoom) return;
    setZoomBusy(true);
    try {
      const r = await api.cameraZoom(next);
      setZoomNote(
        r.zonesNeedRedraw
          ? `Zoom ${zoomLabel(r.zoom)}: ${r.outOfView.join(', ')} ra ngoài khung hình, nên "Vẽ lại" trong Cài đặt`
          : `Zoom ${zoomLabel(r.zoom)}`,
      );
      setTimeout(() => setZoomNote(undefined), 4000);
    } catch (err) {
      setZoomNote((err as Error).message);
    } finally {
      setZoomBusy(false);
    }
  };
  const [rotation, setRotation] = useState(savedRotation);
  const rotate = () =>
    setRotation((r) => {
      const next = (r + 90) % 360;
      try {
        localStorage.setItem(ROTATION_KEY, String(next));
      } catch {
        // private mode: rotation lasts for this tab only
      }
      return next;
    });
  // A 16:9 picture turned sideways must shrink to 9/16 to stay inside the frame.
  const sideways = rotation === 90 || rotation === 270;
  const transform = rotation
    ? `rotate(${rotation}deg)${sideways ? ' scale(0.5625)' : ''}`
    : undefined;
  const [audioState, setAudioState] = useState<'off' | 'loading' | 'on' | 'error'>('off');

  useEffect(() => {
    const onVis = () => setVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  const active = visible && !paused && Boolean(mediaToken);

  // Video loop: connect, watch for stalls, reconnect.
  useEffect(() => {
    if (!active) return;
    let stopped = false;
    let current: AbortController | undefined;
    let lastUrl: string | undefined;
    let lastFrameAt = Date.now();
    const show = (jpeg: Blob) => {
      lastFrameAt = Date.now();
      const url = URL.createObjectURL(jpeg);
      if (imgRef.current) imgRef.current.src = url;
      if (lastUrl) URL.revokeObjectURL(lastUrl);
      lastUrl = url;
      setState('live');
    };
    const watchdog = setInterval(() => {
      if (Date.now() - lastFrameAt > STALL_MS) current?.abort();
    }, 2000);
    void (async () => {
      while (!stopped) {
        current = new AbortController();
        lastFrameAt = Date.now();
        try {
          await readMjpeg(
            withMediaToken(`/api/stream?fps=15&n=${Date.now()}`, mediaToken),
            show,
            current.signal,
          );
        } catch {
          // aborted (stall/unmount) or network error: retry below
        }
        if (stopped) break;
        setState('retrying');
        await new Promise((r) => setTimeout(r, RETRY_MS));
      }
    })();
    return () => {
      stopped = true;
      clearInterval(watchdog);
      current?.abort();
      if (lastUrl) URL.revokeObjectURL(lastUrl);
      setState('connecting');
    };
  }, [active, mediaToken]);

  // Live sound: an endless MP3 stream; started from the button (autoplay rules).
  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    if (!listening || !active) {
      el.pause();
      el.removeAttribute('src');
      el.load();
      setAudioState('off');
      return;
    }
    setAudioState('loading');
    el.src = withMediaToken(`/api/audio?format=mp3&n=${Date.now()}`, mediaToken);
    el.play().catch(() => setAudioState('error'));
  }, [listening, active, mediaToken]);

  const fullscreen = () => {
    const el = ref.current;
    if (!el) return;
    if (document.fullscreenElement) void document.exitFullscreen();
    else void el.requestFullscreen?.().catch(() => undefined);
  };

  const live = active && state === 'live';
  return (
    <div
      ref={ref}
      className="relative aspect-video w-full overflow-hidden rounded-2xl bg-black"
      onDoubleClick={fullscreen}
    >
      <img
        ref={imgRef}
        alt="Camera vẹt trực tiếp"
        className={`h-full w-full object-contain transition-transform ${live ? '' : 'opacity-40'}`}
        style={{ transform }}
        onClick={fullscreen}
      />
      {!live && (
        <div className="absolute inset-0 flex items-center justify-center text-sm text-slate-300">
          {paused
            ? 'Camera đang tạm dừng'
            : state === 'retrying'
              ? 'Mất hình, đang kết nối lại…'
              : 'Đang kết nối camera…'}
        </div>
      )}
      <audio
        ref={audioRef}
        preload="none"
        onPlaying={() => setAudioState('on')}
        onWaiting={() => setAudioState('loading')}
        onError={() => listening && setAudioState('error')}
        onEnded={() => {
          // Stream ended (server restart, phone hiccup): reconnect.
          if (listening) {
            setListening(false);
            setTimeout(() => setListening(true), RETRY_MS);
          }
        }}
      />
      <div className="absolute right-2 bottom-2 flex gap-2">
        <button
          onClick={rotate}
          className="flex items-center gap-1 rounded-lg bg-black/50 px-2.5 py-2 text-xs font-semibold text-white backdrop-blur"
          aria-label={`Xoay hình, đang ${rotation}°`}
          title="Xoay hình 90°"
        >
          ⟳ {rotation}°
        </button>
        <button
          onClick={() => setListening((v) => !v)}
          className={`flex items-center gap-1.5 rounded-lg px-2.5 py-2 text-xs font-semibold backdrop-blur ${listening ? 'bg-crest text-ink-950' : 'bg-black/50 text-white'}`}
          aria-pressed={listening}
          aria-label={listening ? 'Tắt tiếng' : 'Nghe tiếng trực tiếp'}
        >
          {listening ? '🔊' : '🔇'}
          {audioState === 'loading'
            ? 'Đang mở tiếng…'
            : audioState === 'error'
              ? 'Lỗi tiếng, bấm lại'
              : listening
                ? 'Đang nghe'
                : 'Nghe'}
        </button>
        <button
          onClick={fullscreen}
          className="rounded-lg bg-black/50 p-2 text-white backdrop-blur"
          aria-label="Toàn màn hình"
        >
          <Icon name="expand" className="h-4 w-4" />
        </button>
      </div>
      <div className="absolute top-2 right-2 flex items-center gap-1 rounded-lg bg-black/50 p-1 text-white backdrop-blur">
        <button
          className="h-8 w-8 rounded-md text-lg leading-none hover:bg-white/10 disabled:opacity-40"
          disabled={zoomBusy || zoom <= 100}
          onClick={() => void stepZoom(-1)}
          aria-label="Thu nhỏ"
        >
          −
        </button>
        <span className="w-10 text-center text-xs font-semibold tabular-nums">
          {zoomLabel(zoom)}
        </span>
        <button
          className="h-8 w-8 rounded-md text-lg leading-none hover:bg-white/10 disabled:opacity-40"
          disabled={zoomBusy || zoom >= 800}
          onClick={() => void stepZoom(1)}
          aria-label="Phóng to"
        >
          +
        </button>
      </div>
      {zoomNote && (
        <div className="absolute top-12 right-2 max-w-[70%] rounded-md bg-black/70 px-2 py-1 text-xs text-white">
          {zoomNote}
        </div>
      )}
      {live && (
        <span className="absolute top-2 left-2 flex items-center gap-1.5 rounded-md bg-black/50 px-2 py-0.5 text-[11px] font-semibold text-white">
          <span className="h-2 w-2 animate-pulse rounded-full bg-red-500" /> TRỰC TIẾP
        </span>
      )}
    </div>
  );
}
