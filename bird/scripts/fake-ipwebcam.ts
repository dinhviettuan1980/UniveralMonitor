/**
 * Development stand-in for the IP Webcam app: serves /status.json, /shot.jpg,
 * /video (MJPEG), /audio.wav (endless PCM) and accepts POST /audioin.wav.
 * Frames are generated once with ffmpeg's testsrc; the audio is a quiet tone with
 * periodic loud "calls" so the contact-call detector can be exercised.
 *
 *   npx tsx scripts/fake-ipwebcam.ts [port]
 */
import { execFileSync } from 'node:child_process';
import http from 'node:http';

const port = Number(process.argv[2] ?? 8080);
const FPS = 10;
const SAMPLE_RATE = 16000;

function makeFrames(): Buffer[] {
  const raw = execFileSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      `testsrc=size=640x480:rate=${FPS}`,
      '-frames:v',
      String(FPS * 2),
      '-q:v',
      '6',
      '-f',
      'image2pipe',
      '-c:v',
      'mjpeg',
      'pipe:1',
    ],
    { maxBuffer: 64 * 1024 * 1024 },
  );
  const frames: Buffer[] = [];
  let start = raw.indexOf(Buffer.from([0xff, 0xd8]));
  while (start >= 0) {
    const end = raw.indexOf(Buffer.from([0xff, 0xd9]), start + 2);
    if (end < 0) break;
    frames.push(raw.subarray(start, end + 2));
    start = raw.indexOf(Buffer.from([0xff, 0xd8]), end + 2);
  }
  return frames;
}

const frames = makeFrames();
let frameIndex = 0;
setInterval(() => (frameIndex = (frameIndex + 1) % frames.length), 1000 / FPS);

const status = {
  video_connections: 0,
  audio_connections: 0,
  curvals: { video_size: '1280x720', ffc: 'on', quality: '50', torch: 'off', night_vision: 'off' },
  avail: {
    video_size: ['1920x1080', '1280x720', '640x480'],
    ffc: ['on', 'off'],
    torch: ['on', 'off'],
  },
};

function wavHeader(): Buffer {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(0xffffffff, 4);
  h.write('WAVE', 8);
  h.write('fmt ', 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(SAMPLE_RATE, 24);
  h.writeUInt32LE(SAMPLE_RATE * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(0xffffffff, 40);
  return h;
}

let audioIn = 0;
const server = http.createServer((req, res) => {
  const url = (req.url ?? '/').split('?')[0];
  if (url === '/status.json') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(status));
  } else if (url === '/shot.jpg' || url === '/photoaf.jpg') {
    res.setHeader('content-type', 'image/jpeg');
    res.end(frames[frameIndex]);
  } else if (url?.startsWith('/settings/')) {
    const key = url.slice('/settings/'.length);
    const value = new URL(req.url!, 'http://x').searchParams.get('set');
    if (value) (status.curvals as Record<string, string>)[key] = value;
    res.end('Ok');
  } else if (
    url === '/focus' ||
    url === '/nofocus' ||
    url === '/enabletorch' ||
    url === '/disabletorch'
  ) {
    res.end('Ok');
  } else if (url === '/video') {
    status.video_connections++;
    res.writeHead(200, {
      'content-type': 'multipart/x-mixed-replace;boundary=Ba4oTvQMY8ew04N8dcnM',
    });
    const t = setInterval(() => {
      const f = frames[frameIndex]!;
      res.write(
        `--Ba4oTvQMY8ew04N8dcnM\r\nContent-Type: image/jpeg\r\nContent-Length: ${f.length}\r\n\r\n`,
      );
      res.write(f);
      res.write('\r\n');
    }, 1000 / FPS);
    req.on('close', () => {
      clearInterval(t);
      status.video_connections--;
    });
  } else if (url === '/audio.wav') {
    status.audio_connections++;
    res.writeHead(200, { 'content-type': 'audio/wav' });
    res.write(wavHeader());
    let n = 0;
    const chunkSamples = SAMPLE_RATE / 10;
    const t = setInterval(() => {
      const buf = Buffer.alloc(chunkSamples * 2);
      // Loud 3 kHz "call" for 1 s out of every 2 s during the first 20 s of each minute.
      for (let i = 0; i < chunkSamples; i++, n++) {
        const sec = Math.floor(n / SAMPLE_RATE) % 60;
        const loud = sec < 20 && sec % 2 === 0;
        const amp = loud ? 0.5 : 0.003;
        buf.writeInt16LE(
          Math.round(Math.sin((2 * Math.PI * (loud ? 3000 : 200) * n) / SAMPLE_RATE) * amp * 32767),
          i * 2,
        );
      }
      res.write(buf);
    }, 100);
    req.on('close', () => {
      clearInterval(t);
      status.audio_connections--;
    });
  } else if (url === '/audioin.wav' && req.method === 'POST') {
    let bytes = 0;
    req.on('data', (c: Buffer) => (bytes += c.length));
    req.on('end', () => {
      audioIn++;
      console.log(`audioin #${audioIn}: ${bytes} bytes`);
      res.end('Ok');
    });
  } else {
    res.statusCode = 404;
    res.end('not found');
  }
});

server.listen(port, () =>
  console.log(`fake IP Webcam on http://127.0.0.1:${port} (${frames.length} frames)`),
);
