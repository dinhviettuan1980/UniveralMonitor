/**
 * Pure builders and parsers for `adb shell` commands. Kept free of I/O so they can
 * be unit-tested and shared with scripts/setup-device.ts.
 *
 * Commands that vary between Android versions expose ordered variants; callers
 * try them in order and stop at the first that succeeds.
 */

export const IP_WEBCAM_PACKAGE = 'com.pas.webcam';
export const IP_WEBCAM_ACTIVITY = 'com.pas.webcam/.Rolling';
/** Launcher screen; IP Webcam ≥ 1.17 no longer exports .Rolling to ADB. */
export const IP_WEBCAM_LAUNCHER = 'com.pas.webcam/.Configuration';

/** `am start` output that means the component refused to start. */
export function amStartDenied(output: string): boolean {
  return /Permission Denial|not exported|Error type|Exception/i.test(output);
}

/** Android audio streams (AudioManager.STREAM_*). */
export const AudioStream = {
  voiceCall: 0,
  system: 1,
  ring: 2,
  music: 3,
  alarm: 4,
  notification: 5,
} as const;
export type AudioStreamName = keyof typeof AudioStream;

export const KeyCode = {
  wakeup: 224,
  sleep: 223,
  power: 26,
  mediaPlay: 126,
  mediaPause: 127,
  mediaStop: 86,
  home: 3,
} as const;

/** POSIX single-quote a value for the device-side `sh`. */
export function shQuote(value: string): string {
  if (/^[\w@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function cmd(...parts: (string | number)[]): string {
  return parts.map((p) => shQuote(String(p))).join(' ');
}

export type SettingsNamespace = 'system' | 'secure' | 'global';

export const settingsPut = (ns: SettingsNamespace, key: string, value: string | number) =>
  cmd('settings', 'put', ns, key, value);
export const settingsGet = (ns: SettingsNamespace, key: string) => cmd('settings', 'get', ns, key);

export const getprop = (key: string) => cmd('getprop', key);

/** Doze whitelist: `cmd deviceidle` exists on most 8+ builds, `dumpsys deviceidle` everywhere. */
export const deviceIdleWhitelistAdd = (pkg: string): string[] => [
  cmd('cmd', 'deviceidle', 'whitelist', `+${pkg}`),
  cmd('dumpsys', 'deviceidle', 'whitelist', `+${pkg}`),
];
export const deviceIdleWhitelistList = (): string[] => [
  cmd('cmd', 'deviceidle', 'whitelist'),
  cmd('dumpsys', 'deviceidle', 'whitelist'),
];

export const appOpsSet = (pkg: string, op: string, mode: 'allow' | 'ignore' | 'deny' | 'default') =>
  cmd('cmd', 'appops', 'set', pkg, op, mode);
export const appOpsGet = (pkg: string, op: string) => cmd('cmd', 'appops', 'get', pkg, op);

export const pmGrant = (pkg: string, permission: string) => cmd('pm', 'grant', pkg, permission);
export const pmListPackages = (filter?: string) =>
  filter ? cmd('pm', 'list', 'packages', filter) : cmd('pm', 'list', 'packages');
export const dumpsysPackage = (pkg: string) => cmd('dumpsys', 'package', pkg);

export const amStartComponent = (component: string) => cmd('am', 'start', '-n', component);
export const amForceStop = (pkg: string) => cmd('am', 'force-stop', pkg);

export function viewIntent(uri: string, mimeType: string, component?: string): string {
  const parts = ['am', 'start', '-a', 'android.intent.action.VIEW', '-d', uri, '-t', mimeType];
  if (component) parts.push('-n', component);
  return cmd(...parts);
}

export const keyEvent = (code: number) => cmd('input', 'keyevent', code);

/**
 * Stream volume. `cmd media_session volume` exists on Android 9+ (the old `media`
 * binary was removed in later releases); `media volume` covers Android 8.
 */
/**
 * Output of a shell variant that did not actually run. Android 8 answers
 * `cmd media_session …` with "No shell command implementation." and exit 0.
 */
export function shellVariantFailed(output: string): boolean {
  return /unknown|error|exception|no shell command implementation/i.test(output);
}

export const volumeSet = (stream: number, index: number): string[] => [
  cmd('cmd', 'media_session', 'volume', '--stream', stream, '--set', index),
  cmd('media', 'volume', '--stream', stream, '--set', index),
];
export const volumeGet = (stream: number): string[] => [
  cmd('cmd', 'media_session', 'volume', '--stream', stream, '--get'),
  cmd('media', 'volume', '--stream', stream, '--get'),
];

export const dumpsysBattery = () => cmd('dumpsys', 'battery');
export const dumpsysPower = () => cmd('dumpsys', 'power');
export const ipAddrShow = (iface?: string) =>
  iface ? cmd('ip', '-f', 'inet', 'addr', 'show', iface) : cmd('ip', '-f', 'inet', 'addr', 'show');
export const ipLinkShow = (iface: string) => cmd('ip', 'link', 'show', iface);
export const mkdirP = (dir: string) => cmd('mkdir', '-p', dir);
export const rmFile = (file: string) => cmd('rm', '-f', file);

// ---------------------------------------------------------------- parsers --

export interface ParsedBattery {
  level: number;
  scale: number;
  percent: number;
  temperatureC: number;
  status: 'charging' | 'discharging' | 'not_charging' | 'full' | 'unknown';
  plugged: 'ac' | 'usb' | 'wireless' | 'dock' | 'none';
  health: string;
}

const BATTERY_STATUS: Record<number, ParsedBattery['status']> = {
  1: 'unknown',
  2: 'charging',
  3: 'discharging',
  4: 'not_charging',
  5: 'full',
};
const BATTERY_HEALTH: Record<number, string> = {
  1: 'unknown',
  2: 'good',
  3: 'overheat',
  4: 'dead',
  5: 'over_voltage',
  6: 'failure',
  7: 'cold',
};

function kv(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of text.split('\n')) {
    const m = /^\s*([^:]+):\s*(.*?)\s*$/.exec(line);
    if (m) map.set(m[1]!.trim().toLowerCase(), m[2]!);
  }
  return map;
}

/** Parse `dumpsys battery`. Temperature is reported in tenths of °C. */
export function parseBattery(text: string): ParsedBattery {
  const m = kv(text);
  const num = (k: string) => {
    const v = m.get(k);
    const n = v === undefined ? NaN : Number(v);
    if (!Number.isFinite(n)) throw new Error(`dumpsys battery: missing "${k}"`);
    return n;
  };
  const level = num('level');
  const scale = m.has('scale') ? num('scale') : 100;
  const isTrue = (k: string) => m.get(k) === 'true';
  const plugged: ParsedBattery['plugged'] = isTrue('ac powered')
    ? 'ac'
    : isTrue('usb powered')
      ? 'usb'
      : isTrue('wireless powered')
        ? 'wireless'
        : isTrue('dock powered')
          ? 'dock'
          : 'none';
  return {
    level,
    scale,
    percent: Math.round((level / (scale || 100)) * 100),
    temperatureC: num('temperature') / 10,
    status: BATTERY_STATUS[m.has('status') ? num('status') : 1] ?? 'unknown',
    plugged,
    health: BATTERY_HEALTH[m.has('health') ? num('health') : 1] ?? 'unknown',
  };
}

/** Parse `dumpsys power` for screen state across Android versions. */
export function parseScreenOn(text: string): boolean {
  const wake = /mWakefulness=(\w+)/.exec(text);
  if (wake) return wake[1] === 'Awake';
  const display = /Display Power: state=(\w+)/.exec(text);
  if (display) return display[1] === 'ON';
  const legacy = /mScreenOn=(true|false)/.exec(text);
  if (legacy) return legacy[1] === 'true';
  throw new Error('Không xác định được trạng thái màn hình từ dumpsys power');
}

/** Parse "volume is 5 in range [0..15]" (cmd media_session / media volume --get). */
export function parseVolume(text: string): { current: number; min: number; max: number } {
  const m = /volume is (\d+) in range \[(\d+)\.\.(\d+)\]/.exec(text);
  if (!m) throw new Error(`Không đọc được âm lượng: ${text.trim().slice(0, 200)}`);
  return { current: Number(m[1]), min: Number(m[2]), max: Number(m[3]) };
}

/** Map a 0..100 percentage onto the stream's discrete index range. */
export function percentToVolumeIndex(percent: number, range: { min: number; max: number }): number {
  const p = Math.min(100, Math.max(0, percent));
  return Math.round(range.min + ((range.max - range.min) * p) / 100);
}

export interface InetAddress {
  iface: string;
  address: string;
  prefix: number;
}

/** Parse `ip -f inet addr show` output into interface/address pairs. */
export function parseInetAddresses(text: string): InetAddress[] {
  const out: InetAddress[] = [];
  let iface = '';
  for (const line of text.split('\n')) {
    const header = /^\d+:\s+([^:@\s]+)/.exec(line);
    if (header) {
      iface = header[1]!;
      continue;
    }
    const inet = /^\s+inet\s+(\d+\.\d+\.\d+\.\d+)\/(\d+)/.exec(line);
    if (inet && iface) out.push({ iface, address: inet[1]!, prefix: Number(inet[2]) });
  }
  return out;
}

/** Tailscale assigns addresses from the CGNAT range 100.64.0.0/10. */
export function isTailscaleAddress(ip: string): boolean {
  const [a, b] = ip.split('.').map(Number);
  return a === 100 && b !== undefined && b >= 64 && b <= 127;
}

export function parseMacAddress(ipLinkOutput: string): string | undefined {
  return /link\/ether\s+([0-9a-f]{2}(?::[0-9a-f]{2}){5})/i.exec(ipLinkOutput)?.[1]?.toLowerCase();
}

/** Parse `adb devices` into serial/state pairs. */
export function parseAdbDevices(text: string): { serial: string; state: string }[] {
  return text
    .split('\n')
    .slice(1)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('*'))
    .map((l) => {
      const [serial, state] = l.split(/\s+/);
      return { serial: serial!, state: state ?? 'unknown' };
    });
}

/** `adb connect` exits 0 even on failure; the outcome is only in the text. */
export function parseAdbConnect(text: string): { ok: boolean; message: string } {
  const message = text.trim();
  const ok =
    /^(connected to|already connected to)/m.test(message) &&
    !/failed|unable|refused/i.test(message);
  return { ok, message };
}

export function packageInstalled(pmListOutput: string, pkg: string): boolean {
  return pmListOutput.split('\n').some((l) => l.trim() === `package:${pkg}`);
}

export function whitelistContains(output: string, pkg: string): boolean {
  return output.split('\n').some((l) => l.includes(`,${pkg},`) || l.trim().endsWith(pkg));
}
