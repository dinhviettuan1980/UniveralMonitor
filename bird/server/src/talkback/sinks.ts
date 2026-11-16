import { createReadStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { runFfmpeg, type FfmpegBins } from '../capture/ffmpeg.js';
import type { AndroidDevice } from '../device/android-device.js';
import type { IpWebcamClient } from '../device/ipwebcam-client.js';
import type { Logger } from '../logger.js';
import { sleep } from '../util/backoff.js';
import { errorMessage } from '../util/errors.js';

export interface PlayableMedia {
  /** Local file on the server, already in a phone-friendly format (mp3 / mp4). */
  file: string;
  mimeType: string;
  durationSec: number;
  isVideo: boolean;
  /** Delete the local + remote copies after playback (push-to-talk clips). */
  ephemeral: boolean;
  /** Emoji the speaker page shows full screen while this plays. */
  picture?: string;
  /** Play the picture without sound (automated nature videos). */
  muted?: boolean;
  /** The player has really begun (speaker page only). */
  onStarted?: () => void;
}

/**
 * Where audio ends up: the phone speaker. Two strategies share this interface so
 * a near-realtime streaming sink (plan B) can be added without touching callers.
 */
export interface PlaybackSink {
  readonly name: string;
  readonly supportsVideo: boolean;
  /** Resolves when playback finished; rejects on failure; stops early when signal aborts. */
  play(media: PlayableMedia, volumePercent: number, signal: AbortSignal): Promise<void>;
  stop(): Promise<void>;
}

/** Extra wait after the nominal duration so the player can finish buffering. */
const PLAYBACK_TAIL_MS = 1500;

/**
 * Plan A: adb push the file to ANDROID_MEDIA_DIR and open it with a VIEW intent.
 * Library sounds are pushed once and cached on the phone by name.
 */
export class AdbFileSink implements PlaybackSink {
  readonly name = 'adb';
  readonly supportsVideo = true;
  private readonly pushed = new Set<string>();
  private mediaDirReady = false;

  constructor(
    private readonly device: AndroidDevice,
    private readonly log: Logger,
  ) {}

  async play(media: PlayableMedia, volumePercent: number, signal: AbortSignal): Promise<void> {
    if (!this.mediaDirReady) {
      await this.device.ensureMediaDir();
      this.mediaDirReady = true;
    }
    const name = path.basename(media.file);
    let remote = this.device.remoteMediaPath(name);
    if (media.ephemeral || !this.pushed.has(name)) {
      remote = await this.device.pushFile(media.file, name);
      if (!media.ephemeral) this.pushed.add(name);
    }
    signal.throwIfAborted();
    await this.device.setVolume('music', volumePercent);
    await this.device.playLocalFile(remote, media.mimeType);
    try {
      await sleep(media.durationSec * 1000 + PLAYBACK_TAIL_MS, signal);
    } catch {
      // aborted: fall through to stop
    } finally {
      await this.device
        .stopPlayback()
        .catch((err: unknown) =>
          this.log.warn({ err: errorMessage(err) }, 'stopPlayback thất bại'),
        );
      if (media.ephemeral) {
        await this.device.removeRemoteFile(remote).catch(() => undefined);
      }
    }
    signal.throwIfAborted();
  }

  async stop(): Promise<void> {
    await this.device.stopPlayback();
  }

  /** Forget the push cache (sound deleted/replaced). */
  invalidate(fileName: string): void {
    this.pushed.delete(fileName);
  }
}

/**
 * Experimental: POST a WAV to IP Webcam's undocumented /audioin.wav endpoint,
 * which plays it on the phone speaker without any player app (used by tinyCam's
 * two-way audio). Lower latency than AdbFileSink but not officially supported.
 * Volume is still applied through ADB.
 */
export class AudioInSink implements PlaybackSink {
  readonly name = 'audioin';
  readonly supportsVideo = false;
  private current: AbortController | undefined;

  constructor(
    private readonly camera: IpWebcamClient,
    private readonly device: AndroidDevice,
    private readonly bins: FfmpegBins,
    private readonly tmpDir: string,
    private readonly log: Logger,
  ) {}

  async play(media: PlayableMedia, volumePercent: number, signal: AbortSignal): Promise<void> {
    const wav = path.join(this.tmpDir, `audioin-${Date.now()}.wav`);
    await runFfmpeg(
      this.bins,
      ['-i', media.file, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-f', 'wav', wav],
      60_000,
    );
    const local = new AbortController();
    this.current = local;
    const combined = AbortSignal.any([signal, local.signal]);
    try {
      // Volume goes through ADB; never let a flaky ADB delay the owner's voice.
      await Promise.race([
        this.device.setVolume('music', volumePercent),
        sleep(3000).then(() => {
          throw new Error('timeout');
        }),
      ]).catch((err: unknown) =>
        this.log.debug({ err: errorMessage(err) }, 'không đặt được âm lượng (audioin)'),
      );
      const started = Date.now();
      const body = Readable.toWeb(createReadStream(wav)) as ReadableStream<Uint8Array>;
      await this.camera.postAudioIn(body, combined);
      // The POST may return before the phone finished playing its buffer.
      const remaining = media.durationSec * 1000 - (Date.now() - started);
      if (remaining > 0) await sleep(remaining + 300, combined).catch(() => undefined);
      combined.throwIfAborted();
    } finally {
      this.current = undefined;
      await rm(wav, { force: true });
    }
  }

  async stop(): Promise<void> {
    this.current?.abort();
  }
}
