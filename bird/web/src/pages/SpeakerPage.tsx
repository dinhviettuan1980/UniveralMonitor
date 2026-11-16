import { useEffect, useRef, useState } from 'react';

/**
 * /speaker — open in Chrome on the phone next to the cage. The server sends
 * sounds here over a WebSocket and this page plays them through the phone's
 * speaker: no ADB, no player app, and after a reboot one tap brings it back.
 * It also shows what the bird should see: nature videos, a picture for the
 * phrase being taught, and the owner's face during a video call (front of the
 * phone faces the cage). It reports the battery so the server can warn when
 * the charger is out. Pure black otherwise, so the screen gives off no light.
 */

type ServerMsg =
  | { type: 'play'; id: string; url: string; volume: number; kind?: 'video'; picture?: string }
  | { type: 'stop'; id?: string }
  | { type: 'call'; on: boolean; volume?: number; video?: boolean };

/** What this page version can do; the server only sends these to pages that say so. */
const CAPS = ['video', 'picture', 'call'];
/** Binary frames during a call: first byte says what follows. */
const FRAME_JPEG = 1;
const FRAME_PCM = 2;
const CALL_RATE = 16000;

/**
 * Download the whole file before playing: a long file (17 min of ambient music)
 * streamed by <audio> drops after ~10 minutes on the phone's Wi-Fi, a blob does not.
 * Retries a few times on network errors.
 */
async function fetchMedia(url: string): Promise<string> {
  let last: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return URL.createObjectURL(await res.blob());
    } catch (err) {
      last = err;
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
    }
  }
  throw last instanceof Error ? last : new Error('không tải được âm thanh');
}

/**
 * Plays the owner's voice during a call: 16 kHz PCM chunks scheduled back to
 * back, with a small cushion against network jitter.
 */
class CallAudio {
  private next = 0;
  private gain: GainNode;
  constructor(private readonly ctx: AudioContext) {
    this.gain = ctx.createGain();
    this.gain.connect(ctx.destination);
  }
  set volume(v: number) {
    this.gain.gain.value = v;
  }
  push(pcm: DataView) {
    const n = Math.floor(pcm.byteLength / 2);
    if (!n) return;
    const buf = this.ctx.createBuffer(1, n, CALL_RATE);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < n; i++) ch[i] = pcm.getInt16(i * 2, true) / 32768;
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.gain);
    const now = this.ctx.currentTime;
    // Fell behind (or first chunk): restart 150 ms ahead; never pile up more than 1 s.
    if (this.next < now + 0.05 || this.next > now + 1) this.next = now + 0.15;
    src.start(this.next);
    this.next += buf.duration;
  }
}

interface BatteryLike extends EventTarget {
  level: number;
  charging: boolean;
}

/** 0.2 s of silence, played inside the tap so later plays are allowed (autoplay rules). */
function silentWav(): string {
  const rate = 8000;
  const samples = rate / 5;
  const buf = new ArrayBuffer(44 + samples * 2);
  const v = new DataView(buf);
  const str = (o: number, s: string) =>
    [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF');
  v.setUint32(4, 36 + samples * 2, true);
  str(8, 'WAVEfmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, samples * 2, true);
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}

/**
 * 2 s of very quiet noise (about -60 dBFS), looped. Android lets Chrome keep a
 * page running in the background or with the screen off while it is playing
 * audio; without it the tab is frozen after ~10 minutes and the speaker drops.
 */
function keepAliveWav(): string {
  const rate = 8000;
  const samples = rate * 2;
  const buf = new ArrayBuffer(44 + samples * 2);
  const v = new DataView(buf);
  const str = (o: number, s: string) =>
    [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF');
  v.setUint32(4, 36 + samples * 2, true);
  str(8, 'WAVEfmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, samples * 2, true);
  for (let i = 0; i < samples; i++)
    v.setInt16(44 + i * 2, Math.round((Math.random() * 2 - 1) * 33), true);
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}

export function SpeakerPage() {
  const audio = useRef<HTMLAudioElement | null>(null);
  const video = useRef<HTMLVideoElement | null>(null);
  const [on, setOn] = useState(false);
  const [connected, setConnected] = useState(false);
  const [last, setLast] = useState<string>();
  const [battery, setBattery] = useState<string>();
  /** What fills the screen right now. */
  const [show, setShow] = useState<'none' | 'video' | 'picture' | 'call'>('none');
  const [picture, setPicture] = useState<string>();
  const [callFrame, setCallFrame] = useState<string>();

  const keepAlive = useRef<HTMLAudioElement | null>(null);
  const audioCtx = useRef<AudioContext | null>(null);

  const start = async () => {
    const a = (audio.current ??= new Audio());
    a.src = silentWav();
    await a.play().catch(() => undefined);
    // Video and the call voice also need to be unlocked by this tap.
    const v = video.current;
    if (v) {
      v.muted = true;
      v.src = silentWav();
      await v.play().catch(() => undefined);
      v.pause();
    }
    const AC =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (AC) {
      audioCtx.current ??= new AC();
      await audioCtx.current.resume().catch(() => undefined);
    }
    // Background keep-alive: an inaudible loop so Android does not freeze the tab.
    const k = (keepAlive.current ??= new Audio());
    k.src = keepAliveWav();
    k.loop = true;
    await k.play().catch(() => undefined);
    if ('mediaSession' in navigator && typeof MediaMetadata !== 'undefined') {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: 'Loa BirdMonitor',
        artist: 'Đang chờ tiếng từ chủ',
      });
    }
    setOn(true);
  };

  // Keep the screen awake (screen off = Chrome stops the page).
  useEffect(() => {
    if (!on) return;
    let lock: { release(): Promise<void> } | undefined;
    const acquire = async () => {
      try {
        lock = await (
          navigator as Navigator & {
            wakeLock?: { request(t: 'screen'): Promise<{ release(): Promise<void> }> };
          }
        ).wakeLock?.request('screen');
      } catch {
        // not granted: the phone's "stay awake while charging" setting covers it
      }
    };
    void acquire();
    const onVis = () => document.visibilityState === 'visible' && void acquire();
    document.addEventListener('visibilitychange', onVis);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      void lock?.release().catch(() => undefined);
    };
  }, [on]);

  // WebSocket to the server, reconnecting forever.
  useEffect(() => {
    if (!on) return;
    let stopped = false;
    let ws: WebSocket | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let battTimer: ReturnType<typeof setInterval> | undefined;
    let batt: BatteryLike | undefined;
    /** Id of the item that should be playing (downloads finishing late are dropped). */
    let current: string | undefined;
    let call: CallAudio | undefined;
    let callOn = false;
    let frameUrl: string | undefined;
    const showFrame = (bytes: ArrayBuffer) => {
      const url = URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }));
      if (frameUrl) URL.revokeObjectURL(frameUrl);
      frameUrl = url;
      setCallFrame(url);
    };
    const stopVideo = () => {
      const v = video.current;
      if (!v) return;
      v.pause();
      v.onended = null;
      v.onerror = null;
      if (v.src.startsWith('blob:')) URL.revokeObjectURL(v.src);
      v.removeAttribute('src');
      v.load();
    };
    const send = (m: unknown) => ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify(m));
    const reportBattery = () => {
      if (!batt) return;
      setBattery(
        `${Math.round(batt.level * 100)}%${batt.charging ? ' · đang sạc' : ' · KHÔNG SẠC'}`,
      );
      send({ type: 'battery', level: batt.level * 100, charging: batt.charging });
    };
    void (navigator as Navigator & { getBattery?: () => Promise<BatteryLike> })
      .getBattery?.()
      .then((b) => {
        batt = b;
        b.addEventListener('levelchange', reportBattery);
        b.addEventListener('chargingchange', reportBattery);
        reportBattery();
        battTimer = setInterval(reportBattery, 60_000);
      });

    const connect = () => {
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      ws = new WebSocket(`${proto}://${location.host}/ws?role=speaker`);
      ws.binaryType = 'arraybuffer';
      ws.onopen = () => {
        setConnected(true);
        send({ type: 'hello', ua: navigator.userAgent, caps: CAPS });
        reportBattery();
      };
      ws.onclose = () => {
        setConnected(false);
        if (callOn) {
          callOn = false;
          setShow('none');
        }
        if (!stopped) retry = setTimeout(connect, 3000);
      };
      ws.onmessage = (ev) => {
        if (ev.data instanceof ArrayBuffer) {
          if (!callOn || ev.data.byteLength < 2) return;
          const kind = new Uint8Array(ev.data, 0, 1)[0];
          if (kind === FRAME_JPEG) showFrame(ev.data.slice(1));
          else if (kind === FRAME_PCM) call?.push(new DataView(ev.data, 1));
          return;
        }
        const msg = JSON.parse(String(ev.data)) as ServerMsg;
        const a = audio.current!;
        if (msg.type === 'call') {
          callOn = msg.on;
          if (msg.on && audioCtx.current) {
            void audioCtx.current.resume();
            call = new CallAudio(audioCtx.current);
            call.volume = msg.volume ?? 0.7;
          } else call = undefined;
          setCallFrame(undefined);
          setShow(msg.on && msg.video ? 'call' : 'none');
          return;
        }
        if (msg.type === 'stop') {
          current = undefined;
          a.pause();
          stopVideo();
          setShow((s) => (s === 'call' ? s : 'none'));
          return;
        }
        const id = msg.id;
        current = id;
        a.pause();
        stopVideo();
        const isVideo = msg.kind === 'video';
        void fetchMedia(msg.url).then(
          (src) => {
            // Stopped or replaced while downloading.
            if (current !== id) return URL.revokeObjectURL(src);
            const done = () => {
              if (current === id) setShow((s) => (s === 'call' ? s : 'none'));
            };
            const el: HTMLMediaElement | null = isVideo ? video.current : a;
            if (!el) return send({ type: 'error', id, message: 'trang không có khung video' });
            const prev = el.src;
            el.onended = () => {
              done();
              send({ type: 'ended', id });
            };
            el.onerror = () => {
              done();
              send({ type: 'error', id, message: 'không phát được' });
            };
            el.src = src;
            if (prev.startsWith('blob:')) URL.revokeObjectURL(prev);
            el.muted = msg.volume === 0;
            el.volume = msg.volume;
            el.play().then(
              () => {
                send({ type: 'started', id });
                setLast(new Date().toLocaleTimeString('vi-VN'));
                if (!callOn) {
                  if (isVideo) setShow('video');
                  else if (msg.picture) {
                    setPicture(msg.picture);
                    setShow('picture');
                  }
                }
              },
              (err: Error) => send({ type: 'error', id, message: err.message }),
            );
          },
          (err: Error) => send({ type: 'error', id, message: `không tải được: ${err.message}` }),
        );
      };
    };
    connect();
    return () => {
      stopped = true;
      clearTimeout(retry);
      clearInterval(battTimer);
      ws?.close();
    };
  }, [on]);

  return (
    <div className="flex min-h-dvh flex-col items-center justify-center gap-4 bg-black p-6 text-center">
      {/* Full-screen layers for the bird: nature video, lesson picture, the owner's face. */}
      <video
        ref={video}
        playsInline
        className={`fixed inset-0 z-10 h-full w-full bg-black object-contain ${show === 'video' ? '' : 'hidden'}`}
      />
      {show === 'picture' && picture && (
        <div className="fixed inset-0 z-10 flex items-center justify-center bg-black text-[40vmin] leading-none">
          {picture}
        </div>
      )}
      {show === 'call' && (
        <div className="fixed inset-0 z-10 flex items-center justify-center bg-black">
          {callFrame && <img src={callFrame} alt="" className="h-full w-full object-cover" />}
        </div>
      )}
      {!on ? (
        <>
          <p className="max-w-xs text-sm text-slate-500">
            Trang này biến điện thoại cạnh lồng thành loa và màn hình của BirdMonitor (video thiên
            nhiên, hình minh hoạ bài học, gọi video với chủ). Bấm một lần mỗi khi mở lại trang.
          </p>
          <button
            onClick={() => void start()}
            className="rounded-2xl bg-[#3a3218] px-8 py-6 text-xl font-semibold text-[#f2c94c]"
          >
            🔊 Bật loa
          </button>
        </>
      ) : (
        <div className="space-y-1 text-xs text-[#3a3a3a]">
          <p>{connected ? 'Loa đang chờ' : 'Đang kết nối lại…'}</p>
          {battery && <p>Pin {battery}</p>}
          {last && <p>Phát gần nhất {last}</p>}
        </div>
      )}
    </div>
  );
}
