import type {
  ActivityToday,
  AlertEvent,
  DaySummary,
  Highlight,
  ApiErrorBody,
  CalibrationResult,
  LogEntry,
  MediaFile,
  PlaybackItem,
  PlaybackState,
  PowerSample,
  RuntimeSettings,
  RuntimeSettingsPatch,
  ScheduleAction,
  ReactionSession,
  Sound,
  SoundCategory,
  SoundImport,
  StatusResponse,
  TimelapseDay,
  TrainingSession,
  WhistleBout,
} from '@birdmonitor/shared';

const TOKEN_KEY = 'birdmonitor.token';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function getToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setToken(token: string | null): void {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    // private mode: the token lives only for this tab
  }
}

let onUnauthorized: (() => void) | undefined;
export function setUnauthorizedHandler(fn: () => void): void {
  onUnauthorized = fn;
}

async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  init: RequestInit = {},
): Promise<T> {
  const headers = new Headers(init.headers);
  const token = getToken();
  if (token) headers.set('authorization', `Bearer ${token}`);
  headers.set('x-client', 'web');
  let payload: BodyInit | undefined;
  if (body instanceof FormData || body instanceof Blob) payload = body;
  else if (body !== undefined) {
    headers.set('content-type', 'application/json');
    payload = JSON.stringify(body);
  }
  if (body instanceof Blob && body.type) headers.set('content-type', body.type);
  const res = await fetch(path, { ...init, method, headers, body: payload });
  if (!res.ok) {
    let code = 'HTTP_ERROR';
    let message = `Lỗi HTTP ${res.status}`;
    try {
      const err = (await res.json()) as ApiErrorBody;
      code = err.error.code;
      message = err.error.message;
    } catch {
      // non-JSON error (proxy)
    }
    if (res.status === 401) onUnauthorized?.();
    throw new ApiError(res.status, code, message);
  }
  if (res.status === 204) return undefined as T;
  const type = res.headers.get('content-type') ?? '';
  return (type.includes('application/json') ? res.json() : res.blob()) as Promise<T>;
}

export const api = {
  health: () => request<{ ok: boolean; authRequired?: boolean }>('GET', '/api/health'),
  ambient: (on: boolean) =>
    request<StatusResponse['ambient'] & { reason?: string }>('POST', '/api/ambient', { on }),
  activityHistory: (days = 30) =>
    request<DaySummary[]>('GET', `/api/activity/history?days=${days}`),
  highlights: () => request<Highlight[]>('GET', '/api/highlights'),
  status: () => request<StatusResponse>('GET', '/api/status'),
  mediaToken: () => request<{ token: string; expiresAt: string }>('POST', '/api/auth/media-token'),
  clip: (seconds: number) =>
    request<{ path: string; name: string; durationSec: number }>('POST', '/api/clip', { seconds }),
  talk: (blob: Blob) => request<{ item: PlaybackItem }>('POST', '/api/talk', blob),
  playback: () => request<PlaybackState>('GET', '/api/playback'),
  stop: () => request<{ ok: true }>('POST', '/api/playback/stop', {}),
  cancel: (id: string) => request<{ ok: true }>('DELETE', `/api/playback/${id}`),
  sounds: () => request<Sound[]>('GET', '/api/sounds'),
  playSound: (id: string, confirmBirdVideo?: boolean) =>
    request<{ item: PlaybackItem }>('POST', `/api/sounds/${id}/play`, { confirmBirdVideo }),
  uploadSound: (file: File, name: string, category: SoundCategory) => {
    const fd = new FormData();
    fd.set('name', name);
    fd.set('category', category);
    fd.set('file', file);
    return request<Sound>('POST', '/api/sounds', fd);
  },
  updateSound: (
    id: string,
    patch: {
      name?: string;
      category?: SoundCategory;
      picture?: string;
      containsBirdVideo?: boolean;
      paused?: boolean;
    },
  ) => request<Sound>('PATCH', `/api/sounds/${id}`, patch),
  importSound: (body: {
    url: string;
    name?: string;
    category: SoundCategory;
    video: boolean;
    noBirds?: boolean;
    maxMin: number;
  }) => request<SoundImport>('POST', '/api/sounds/import', body),
  soundImports: () => request<SoundImport[]>('GET', '/api/sounds/imports'),
  reactions: () => request<{ sessions: ReactionSession[] }>('GET', '/api/reactions'),
  screen: (on: boolean, minutes?: number) =>
    request<{ started: boolean; reason?: string }>('POST', '/api/screen', { on, minutes }),
  deleteSound: (id: string) => request<{ ok: true }>('DELETE', `/api/sounds/${id}`),
  light: (on: boolean) => request<StatusResponse['light']>('POST', '/api/light', { on }),
  charger: (on: boolean, holdMinutes = 120) =>
    request<NonNullable<StatusResponse['charger']>>('POST', '/api/charger', { on, holdMinutes }),
  checkDevice: () => request<StatusResponse>('POST', '/api/device/check', {}),
  androidLatest: () =>
    request<{ versionCode?: number; versionName?: string }>('GET', '/api/android/latest'),
  androidUpdate: () => request<{ ok: true; version: string }>('POST', '/api/android/update', {}),
  powerHistory: (hours: number) =>
    request<{ samples: PowerSample[] }>('GET', `/api/power/history?hours=${hours}`),
  cameraZoom: (zoom: number) =>
    request<{ zoom: number; zonesNeedRedraw: boolean; outOfView: string[] }>(
      'POST',
      '/api/camera/zoom',
      { zoom },
    ),
  focus: () => request<{ ok: true }>('POST', '/api/camera/focus', {}),
  cameraFacing: (facing: 'front' | 'back') =>
    request<{ facing: 'front' | 'back' }>('POST', '/api/camera/facing', { facing }),
  timelapse: () => request<TimelapseDay[]>('GET', '/api/timelapse'),
  assembleTimelapse: (date?: string) =>
    request<{ path: string }>('POST', '/api/timelapse/assemble', { date }),
  recordings: () =>
    request<{ clips: MediaFile[]; recordings: MediaFile[] }>('GET', '/api/recordings'),
  alerts: () => request<AlertEvent[]>('GET', '/api/alerts'),
  calibrate: (apply: boolean) =>
    request<CalibrationResult & { applied: boolean }>('POST', '/api/calibrate', { apply }),
  settings: () => request<RuntimeSettings>('GET', '/api/settings'),
  patchSettings: (patch: RuntimeSettingsPatch) =>
    request<RuntimeSettings>('PATCH', '/api/settings', patch),
  runScheduleEntry: (id: string) =>
    request<{ ok: true }>('POST', `/api/schedule/entries/${encodeURIComponent(id)}/run`, {}),
  training: () =>
    request<{ running?: TrainingSession; phrase?: string; sessions: TrainingSession[] }>(
      'GET',
      '/api/training',
    ),
  runTraining: () => request<{ started: true }>('POST', '/api/training/run', {}),
  trainingAdvance: (delta: 1 | -1) =>
    request<{ stage: number; phrase?: string }>('POST', '/api/training/advance', { delta }),
  stopTraining: () => request<{ ok: true }>('POST', '/api/training/stop', {}),
  whistles: () => request<{ recording: boolean; bouts: WhistleBout[] }>('GET', '/api/whistles'),
  activity: () => request<ActivityToday>('GET', '/api/activity'),
  report: () => request<{ text: string }>('GET', '/api/report'),
  runSchedule: (action: ScheduleAction) =>
    request<{ ok: true }>('POST', `/api/schedule/${action}/run`, {}),
  logs: (limit = 200) => request<LogEntry[]>('GET', `/api/logs?limit=${limit}`),
};

/** Append a media token to a protected GET URL (img/video/audio src, WebSocket). */
export function withMediaToken(path: string, token: string | undefined): string {
  if (!token) return path;
  return `${path}${path.includes('?') ? '&' : '?'}t=${encodeURIComponent(token)}`;
}
