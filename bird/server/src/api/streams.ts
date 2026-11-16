import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppContext } from '../app/context.js';
import { MJPEG_BOUNDARY, mjpegPartHeader } from '../stream/mjpeg-hub.js';
import { ProcessRegistry } from '../util/process.js';

/** Skip frames for a client whose socket buffer is above this (slow cellular link). */
const MAX_CLIENT_BUFFER = 1.5 * 1024 * 1024;
const MAX_AUDIO_BUFFER = 256 * 1024;
/**
 * AVPlayer (iOS app, Safari) probes a stream with `Range: bytes=0-1` and then asks
 * for the whole range it was told exists. Given a plain 200 of unknown length it
 * buffers but never starts the clock — silent while showing "playing". Answer like
 * Icecast does: 206 with a fake 1 GiB total.
 */
const FAKE_STREAM_BYTES = 1024 ** 3 - 1;

/**
 * GET /api/stream — MJPEG fan-out. One upstream connection to the phone no matter
 * how many viewers; per-client frame rate cap via ?fps= and congestion dropping.
 * GET /api/audio — WAV fan-out of the phone microphone.
 * GET /api/audio.mp3 — the same microphone as an endless MP3 stream ("internet
 *   radio"), which Safari/iOS can play; WAV of unknown length they cannot.
 */
export function registerStreamRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get(
    '/api/stream',
    (req: FastifyRequest<{ Querystring: { fps?: string } }>, reply: FastifyReply) => {
      const fps = Math.min(30, Math.max(1, Number(req.query.fps) || 15));
      const minIntervalMs = 1000 / fps;
      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, {
        'content-type': `multipart/x-mixed-replace; boundary=${MJPEG_BOUNDARY}`,
        'cache-control': 'no-cache, no-store, must-revalidate',
        pragma: 'no-cache',
        connection: 'keep-alive',
        // Tell nginx not to buffer the endless response.
        'x-accel-buffering': 'no',
      });
      res.socket?.setNoDelay(true);
      let last = 0;
      const unsubscribe = ctx.mjpeg.subscribe({
        deliver: (frame) => {
          const now = Date.now();
          if (now - last < minIntervalMs) return;
          if (res.writableLength > MAX_CLIENT_BUFFER) return;
          last = now;
          res.write(Buffer.concat([mjpegPartHeader(frame.length), frame, Buffer.from('\r\n')]));
        },
        close: () => res.end(),
      });
      req.raw.on('close', unsubscribe);
    },
  );

  // Also served as /api/audio?format=mp3, which matches nginx's unbuffered
  // streaming location (see deploy/nginx); /api/audio.mp3 does not.
  const mp3 = (req: FastifyRequest, reply: FastifyReply) => {
    reply.hijack();
    const res = reply.raw;
    const headers: Record<string, string | number> = {
      'content-type': 'audio/mpeg',
      'cache-control': 'no-cache, no-store',
      'accept-ranges': 'bytes',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    };
    // Bytes this response may still carry: a ranged request (AVPlayer's probe) gets
    // exactly what it asked for, taken from the live encoder like everything else.
    let remaining = Infinity;
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    if (range) {
      const start = Math.min(Number(range[1]), FAKE_STREAM_BYTES - 1);
      const end = Math.min(range[2] ? Number(range[2]) : Infinity, FAKE_STREAM_BYTES - 1);
      remaining = Math.max(0, end - start + 1);
      headers['content-range'] = `bytes ${start}-${end}/${FAKE_STREAM_BYTES}`;
      headers['content-length'] = remaining;
      res.writeHead(206, headers);
    } else {
      res.writeHead(200, headers);
    }
    // One small encoder per listener, fed from the shared upstream.
    const ff = ctx.processes.spawn('live-mp3', ctx.config.env.FFMPEG_BIN, [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'wav',
      '-i',
      'pipe:0',
      '-ac',
      '1',
      // The room near the cage idles around -60 dB while calls reach -15 dB: a
      // fixed gain left the quiet room silent. speechnorm lifts soft sound up to
      // 25x and backs off on loud calls; the limiter (no auto make-up gain) caps
      // what is left.
      '-af',
      'highpass=f=100,speechnorm=e=25:r=0.0005:l=1,alimiter=limit=0.6:level=0',
      '-c:a',
      'libmp3lame',
      '-b:a',
      '64k',
      '-flush_packets',
      '1',
      '-f',
      'mp3',
      'pipe:1',
    ]);
    ff.stdin?.on('error', () => undefined);
    ff.stdout?.on('data', (d: Buffer) => {
      if (remaining <= 0 || res.writableLength >= MAX_AUDIO_BUFFER) return;
      const part = d.length > remaining ? d.subarray(0, remaining) : d;
      remaining -= part.length;
      res.write(part);
      if (remaining <= 0) res.end();
    });
    ff.once('exit', () => res.end());
    let headerSent = false;
    const unsubscribe = ctx.audio.subscribe({
      deliver: (chunk) => {
        const stdin = ff.stdin;
        if (!stdin || stdin.destroyed) return;
        if (chunk.kind === 'header') {
          if (!headerSent) {
            headerSent = true;
            stdin.write(chunk.data);
          }
          return;
        }
        // Drop audio rather than queue it when the encoder falls behind.
        if (headerSent && stdin.writableLength < MAX_AUDIO_BUFFER) stdin.write(chunk.data);
      },
      close: () => ff.stdin?.end(),
    });
    // The response closes when a ranged probe is complete as well as on disconnect.
    res.once('close', () => {
      unsubscribe();
      void ProcessRegistry.stop(ff, 1000);
    });
  };

  app.get('/api/audio.mp3', mp3);

  app.get('/api/audio', (req: FastifyRequest<{ Querystring: { format?: string } }>, reply) => {
    if (req.query.format === 'mp3') return mp3(req, reply);
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'audio/wav',
      'cache-control': 'no-cache, no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    let headerSent = false;
    const unsubscribe = ctx.audio.subscribe({
      deliver: (chunk) => {
        if (chunk.kind === 'header') {
          if (!headerSent) {
            headerSent = true;
            res.write(chunk.data);
          }
          return;
        }
        if (!headerSent || res.writableLength > MAX_AUDIO_BUFFER) return;
        res.write(chunk.data);
      },
      close: () => res.end(),
    });
    req.raw.on('close', unsubscribe);
  });
}
