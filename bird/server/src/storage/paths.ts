import { mkdir } from 'node:fs/promises';
import path from 'node:path';

/** All on-disk locations under DATA_DIR. */
export class DataPaths {
  readonly sounds: string;
  readonly soundsIndex: string;
  readonly recordings: string;
  readonly clips: string;
  readonly timelapse: string;
  readonly talk: string;
  readonly alerts: string;
  readonly tmp: string;
  readonly settingsFile: string;
  readonly devicesFile: string;
  readonly eventLogFile: string;
  readonly stateFile: string;
  readonly outboxFile: string;
  readonly training: string;
  readonly trainingFile: string;
  readonly whistles: string;
  readonly ambientCache: string;
  readonly whistlesFile: string;
  readonly reactionsFile: string;

  constructor(readonly root: string) {
    this.sounds = path.join(root, 'sounds');
    this.soundsIndex = path.join(root, 'sounds', 'index.json');
    this.recordings = path.join(root, 'recordings');
    this.clips = path.join(root, 'clips');
    this.timelapse = path.join(root, 'timelapse');
    this.talk = path.join(root, 'talk');
    this.alerts = path.join(root, 'alerts');
    this.tmp = path.join(root, 'tmp');
    this.settingsFile = path.join(root, 'settings.json');
    this.devicesFile = path.join(root, 'apns-devices.json');
    this.eventLogFile = path.join(root, 'events.jsonl');
    this.stateFile = path.join(root, 'state.json');
    this.outboxFile = path.join(root, 'alert-outbox.json');
    this.training = path.join(root, 'training');
    this.trainingFile = path.join(root, 'training.json');
    this.whistles = path.join(root, 'whistles');
    this.ambientCache = path.join(root, 'ambient-cache');
    this.whistlesFile = path.join(root, 'whistles.json');
    this.reactionsFile = path.join(root, 'reactions.json');
  }

  async ensure(): Promise<void> {
    for (const dir of [
      this.root,
      this.sounds,
      this.recordings,
      this.clips,
      this.timelapse,
      this.talk,
      this.alerts,
      this.tmp,
      this.training,
      this.whistles,
    ]) {
      await mkdir(dir, { recursive: true });
    }
  }

  timelapseDay(date: string): string {
    return path.join(this.timelapse, date);
  }
}

/** Reject names that could escape a directory (used for every user-supplied file name). */
export function safeFileName(name: string): string {
  const base = path.basename(name);
  if (base !== name || base === '.' || base === '..' || !/^[\w.-]+$/.test(base)) {
    throw new Error(`Unsafe file name: ${name}`);
  }
  return base;
}
