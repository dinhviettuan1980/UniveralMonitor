import { runCommand } from '../util/process.js';

export interface FfmpegBins {
  ffmpeg: string;
  ffprobe: string;
}

/** Common input flags for network sources: bounded connect/read timeouts, auto-reconnect for HTTP. */
export function httpInputArgs(url: string): string[] {
  return [
    '-reconnect',
    '1',
    '-reconnect_streamed',
    '1',
    '-reconnect_delay_max',
    '5',
    '-rw_timeout',
    '10000000',
    '-i',
    url,
  ];
}

export function rtspInputArgs(url: string): string[] {
  return ['-rtsp_transport', 'tcp', '-timeout', '10000000', '-i', url];
}

/** Run a bounded ffmpeg job (clips, transcodes). Long-running pipelines use ProcessRegistry instead. */
export async function runFfmpeg(
  bins: FfmpegBins,
  args: string[],
  timeoutMs: number,
  input?: Buffer,
): Promise<Buffer> {
  const { stdout } = await runCommand(
    bins.ffmpeg,
    ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', ...args],
    { timeoutMs, input },
  );
  return stdout;
}

export async function probeDurationSec(bins: FfmpegBins, file: string): Promise<number> {
  const { stdout } = await runCommand(
    bins.ffprobe,
    [
      '-v',
      'error',
      '-show_entries',
      'format=duration',
      '-of',
      'default=noprint_wrappers=1:nokey=1',
      file,
    ],
    { timeoutMs: 15_000 },
  );
  const d = Number(stdout.toString('utf8').trim());
  if (!Number.isFinite(d)) throw new Error(`ffprobe: không đọc được thời lượng của ${file}`);
  return d;
}

/** Media kind from ffprobe: whether the file has a real video stream (not just cover art). */
export async function probeHasVideo(bins: FfmpegBins, file: string): Promise<boolean> {
  const { stdout } = await runCommand(
    bins.ffprobe,
    [
      '-v',
      'error',
      '-select_streams',
      'v',
      '-show_entries',
      'stream=codec_type:stream_disposition=attached_pic',
      '-of',
      'json',
      file,
    ],
    { timeoutMs: 15_000 },
  );
  const parsed = JSON.parse(stdout.toString('utf8')) as {
    streams?: { codec_type?: string; disposition?: { attached_pic?: number } }[];
  };
  return (parsed.streams ?? []).some(
    (s) => s.codec_type === 'video' && !s.disposition?.attached_pic,
  );
}
