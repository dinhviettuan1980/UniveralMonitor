/**
 * BirdMonitor health report. Safe to run any time, on the server or a laptop.
 *
 *   npm run doctor
 *   npm run doctor -- --probe-audioin    # also test IP Webcam's /audioin.wav (plays 0.3 s of silence)
 *   npm run doctor -- --env /opt/birdmonitor/.env
 */
import { statfs } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from '../server/src/config/env.js';
import { dumpsysBattery, parseBattery } from '../server/src/device/adb-commands.js';
import { IpWebcamClient } from '../server/src/device/ipwebcam-client.js';
import { streamingWavHeader } from '../server/src/stream/wav.js';
import { FAIL, OK, SKIP, WARN, c, exec, heading, line, parseArgs } from './lib/cli.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = parseArgs(process.argv.slice(2));
const envFile = path.resolve(String(args.env ?? path.join(ROOT, '.env')));
let problems = 0;

function bad(text: string, detail?: string) {
  problems++;
  line(FAIL, text, detail);
}

function gb(bytes: number) {
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

async function main(): Promise<void> {
  console.log(c.bold('🐦 BirdMonitor doctor'), c.dim(new Date().toLocaleString('vi-VN')));
  try {
    process.loadEnvFile(envFile);
  } catch {
    console.log(`${FAIL} Không đọc được ${envFile}`);
    process.exitCode = 1;
    return;
  }
  const config = parseEnv(process.env, path.dirname(envFile));
  const env = config.env;
  const target = `${env.ANDROID_HOST}:${env.ADB_PORT}`;

  heading('Điện thoại (ADB)');
  const state = (await exec(env.ADB_BIN, ['-s', target, 'get-state'], 8000)).stdout.trim();
  if (state !== 'device') {
    await exec(env.ADB_BIN, ['connect', target], 10_000);
  }
  const state2 = (await exec(env.ADB_BIN, ['-s', target, 'get-state'], 8000)).stdout.trim();
  if (state2 === 'device') {
    line(OK, `ADB qua mạng ${target}`);
    const r = await exec(env.ADB_BIN, ['-s', target, 'shell', dumpsysBattery()]);
    try {
      const b = parseBattery(r.stdout);
      const t = b.temperatureC;
      const mark = t >= env.THERMAL_CRITICAL_C ? FAIL : t >= env.THERMAL_WARN_C ? WARN : OK;
      if (mark === FAIL) problems++;
      line(
        mark,
        `Nhiệt độ pin ${t.toFixed(1)}°C`,
        `ngưỡng ${env.THERMAL_WARN_C}/${env.THERMAL_CRITICAL_C}°C`,
      );
      line(
        b.plugged === 'none' ? WARN : OK,
        `Pin ${b.percent}%`,
        b.plugged === 'none' ? 'KHÔNG cắm sạc' : `sạc ${b.plugged}, ${b.status}`,
      );
      if (b.health !== 'good') line(WARN, `Sức khoẻ pin: ${b.health}`);
    } catch {
      line(WARN, 'Không đọc được thông tin pin');
    }
  } else {
    bad(
      `ADB không kết nối được ${target}`,
      state2 ||
        'offline — kiểm tra Tailscale trên điện thoại, hoặc cắm USB và chạy lại setup-device',
    );
  }

  heading('IP Webcam');
  const cam = new IpWebcamClient({
    host: env.ANDROID_HOST,
    port: env.IPWEBCAM_PORT,
    username: env.IPWEBCAM_USERNAME,
    password: env.IPWEBCAM_PASSWORD,
    rtspPath: env.IPWEBCAM_RTSP_PATH,
    timeoutMs: 6000,
  });
  try {
    const status = await cam.status();
    const caps = IpWebcamClient.parseCapabilities(status);
    line(
      OK,
      'Đang chạy',
      `${caps.currentResolution ?? '?'} · ${caps.frontCameraActive ? 'camera trước' : 'camera sau'} · ${status.video_connections ?? 0} video / ${status.audio_connections ?? 0} audio`,
    );
    const t0 = Date.now();
    const shot = await cam.snapshot();
    line(OK, 'Chụp ảnh', `${Math.round(shot.length / 1024)} KB trong ${Date.now() - t0} ms`);
  } catch (err) {
    bad('IP Webcam không phản hồi', (err as Error).message);
  }

  if (args['probe-audioin']) {
    const fmt = {
      audioFormat: 1,
      channels: 1,
      sampleRate: 16000,
      bitsPerSample: 16,
      blockAlign: 2,
    };
    const pcm = Buffer.alloc(16000 * 2 * 0.3);
    const header = streamingWavHeader(fmt);
    header.writeUInt32LE(36 + pcm.length, 4);
    header.writeUInt32LE(pcm.length, 40);
    try {
      await cam.postAudioIn(Buffer.concat([header, pcm]));
      line(
        OK,
        'POST /audioin.wav được chấp nhận',
        'nhận file không có nghĩa là phát ra loa: nghe thử trước khi đặt TALKBACK_SINK=audioin',
      );
    } catch (err) {
      line(
        WARN,
        '/audioin.wav không dùng được',
        `${(err as Error).message} — giữ TALKBACK_SINK=adb`,
      );
    }
  }

  heading('Server');
  try {
    const s = await statfs(config.dataDir);
    const free = s.bavail * s.bsize;
    const total = s.blocks * s.bsize;
    const mark = free < 1024 ** 3 ? FAIL : free < 3 * 1024 ** 3 ? WARN : OK;
    if (mark === FAIL) problems++;
    line(mark, `Đĩa trống ${gb(free)} / ${gb(total)}`, config.dataDir);
  } catch {
    bad(`Không đọc được ${config.dataDir}`);
  }
  try {
    const res = await fetch(`http://127.0.0.1:${env.HTTP_PORT}/api/status`, {
      headers: env.API_TOKEN ? { authorization: `Bearer ${env.API_TOKEN}` } : {},
      signal: AbortSignal.timeout(5000),
    });
    const st = (await res.json()) as {
      ok: boolean;
      uptimeSec: number;
      banners: { message: string }[];
    };
    line(st.ok ? OK : WARN, `API đang chạy`, `uptime ${Math.round(st.uptimeSec / 60)} phút`);
    for (const b of st.banners) line(WARN, b.message);
  } catch {
    bad(`Dịch vụ không trả lời trên cổng ${env.HTTP_PORT}`);
  }
  const unit = await exec('systemctl', ['is-active', 'birdmonitor'], 5000);
  if (unit.code !== -1)
    line(
      unit.stdout.trim() === 'active' ? OK : WARN,
      `systemd birdmonitor: ${unit.stdout.trim() || unit.stderr.trim()}`,
    );
  const docker = await exec('docker', ['inspect', '-f', '{{.State.Status}}', 'birdmonitor'], 5000);
  if (docker.code === 0)
    line(
      docker.stdout.trim() === 'running' ? OK : WARN,
      `docker birdmonitor: ${docker.stdout.trim()}`,
    );
  for (const bin of [env.FFMPEG_BIN, env.ADB_BIN]) {
    const v = await exec(bin, [bin.includes('ffmpeg') ? '-version' : 'version'], 5000);
    if (v.code === 0) line(OK, `${path.basename(bin)}`, v.stdout.split('\n')[0]);
    else bad(`Thiếu ${bin}`);
  }

  heading('Tailscale');
  const ts = await exec('tailscale', ['status', '--json'], 8000);
  if (ts.code === -1) {
    line(SKIP, 'Không có lệnh tailscale trên máy này');
  } else {
    try {
      const j = JSON.parse(ts.stdout) as {
        BackendState: string;
        Self?: { DNSName?: string };
        Peer?: Record<string, { TailscaleIPs?: string[]; Online?: boolean; HostName?: string }>;
      };
      line(
        j.BackendState === 'Running' ? OK : FAIL,
        `Trạng thái: ${j.BackendState}`,
        j.Self?.DNSName,
      );
      const phone = Object.values(j.Peer ?? {}).find((p) =>
        p.TailscaleIPs?.includes(env.ANDROID_HOST),
      );
      if (phone)
        line(
          phone.Online ? OK : FAIL,
          `Điện thoại trên tailnet: ${phone.HostName}`,
          phone.Online ? 'online' : 'OFFLINE',
        );
      else line(SKIP, `ANDROID_HOST ${env.ANDROID_HOST} không phải peer Tailscale (LAN?)`);
    } catch {
      line(WARN, 'Không đọc được tailscale status');
    }
    const serve = await exec('tailscale', ['serve', 'status'], 8000);
    if (serve.code === 0 && serve.stdout.trim() && !/no serve config/i.test(serve.stdout))
      line(OK, 'Tailscale Serve', serve.stdout.trim().split('\n')[0]);
    else line(SKIP, 'Tailscale Serve chưa cấu hình (không cần nếu dùng nginx + domain)');
  }

  console.log(problems ? `\n${FAIL} ${problems} vấn đề cần xử lý` : `\n${OK} Mọi thứ ổn`);
  process.exitCode = problems ? 2 : 0;
}

void main();
