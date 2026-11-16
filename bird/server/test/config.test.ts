import { describe, expect, it } from 'vitest';
import { ConfigError, parseEnv } from '../src/config/env.js';

const base = {
  API_TOKEN: 'x'.repeat(40),
  ANDROID_HOST: '100.101.102.103',
};

describe('parseEnv', () => {
  it('applies defaults', () => {
    const c = parseEnv(base, '/srv/bird');
    expect(c.env.HTTP_PORT).toBe(8787);
    expect(c.env.APP_TIMEZONE).toBe('Asia/Saigon');
    expect(c.env.CAMERA_FACING).toBe('front');
    expect(c.env.TALKBACK_MAX_QUEUE).toBe(3);
    expect(c.dataDir).toBe('/srv/bird/data');
    expect(c.recordingMaxBytes).toBe(20 * 1024 ** 3);
    expect(c.apns).toBeUndefined();
    expect(c.telegram).toBeUndefined();
    expect(c.tapo).toBeUndefined();
  });

  it('coerces numbers, booleans and CSV lists', () => {
    const c = parseEnv({
      ...base,
      HTTP_PORT: '9000',
      RECORDING_ENABLED: 'false',
      LOG_PRETTY: 'yes',
      TELEGRAM_BOT_TOKEN: '123:abc',
      TELEGRAM_ALLOWED_USER_IDS: '111, 222',
      DATA_MAX_GB: '1.5',
    });
    expect(c.env.HTTP_PORT).toBe(9000);
    expect(c.env.RECORDING_ENABLED).toBe(false);
    expect(c.env.LOG_PRETTY).toBe(true);
    expect(c.telegram).toEqual({ token: '123:abc', allowedUserIds: [111, 222] });
    expect(c.dataMaxBytes).toBe(Math.floor(1.5 * 1024 ** 3));
  });

  it('treats empty strings as unset', () => {
    const c = parseEnv({ ...base, TELEGRAM_BOT_TOKEN: '', APNS_KEY_ID: ' ', PUBLIC_BASE_URL: '' });
    expect(c.telegram).toBeUndefined();
    expect(c.env.PUBLIC_BASE_URL).toBeUndefined();
  });

  it('allows an empty API token (authentication off)', () => {
    expect(parseEnv({ ...base, API_TOKEN: '' }).env.API_TOKEN).toBeUndefined();
  });

  it('rejects a short API token', () => {
    expect(() => parseEnv({ API_TOKEN: 'short' })).toThrow(ConfigError);
    try {
      parseEnv({ API_TOKEN: 'short' });
    } catch (err) {
      expect((err as ConfigError).issues.join('\n')).toMatch(/API_TOKEN/);
    }
  });

  it('runs without ANDROID_HOST (phone app only, no IP Webcam / ADB)', () => {
    const { ANDROID_HOST: _, ...rest } = base;
    expect(parseEnv(rest).env.ANDROID_HOST).toBeUndefined();
  });

  it('requires all APNs variables together', () => {
    expect(() => parseEnv({ ...base, APNS_KEY_ID: 'ABC' })).toThrow(/APNs cần đủ 4 biến/);
    const c = parseEnv(
      {
        ...base,
        APNS_KEY_PATH: 'secrets/k.p8',
        APNS_KEY_ID: 'K',
        APNS_TEAM_ID: 'T',
        APNS_BUNDLE_ID: 'com.x.y',
        APNS_ENV: 'production',
      },
      '/srv',
    );
    expect(c.apns).toEqual({
      keyPath: '/srv/secrets/k.p8',
      keyId: 'K',
      teamId: 'T',
      bundleId: 'com.x.y',
      production: true,
    });
  });

  it('validates cross-field constraints', () => {
    expect(() => parseEnv({ ...base, TELEGRAM_BOT_TOKEN: 't' })).toThrow(
      /TELEGRAM_ALLOWED_USER_IDS/,
    );
    expect(() => parseEnv({ ...base, TAPO_LIGHT_IP: '1.2.3.4' })).toThrow(/TAPO_EMAIL/);
    expect(() => parseEnv({ ...base, THERMAL_WARN_C: '50' })).toThrow(/THERMAL_WARN_C/);
    expect(() => parseEnv({ ...base, SMART_CHARGING_ENABLED: 'true' })).toThrow(/TAPO_EMAIL/);
    // No TAPO_CHARGER_IP needed: the plug is found on the home LAN.
    expect(
      parseEnv({ ...base, SMART_CHARGING_ENABLED: 'true', TAPO_EMAIL: 'a@b.c', TAPO_PASSWORD: 'p' })
        .tapo,
    ).toMatchObject({ email: 'a@b.c', chargerIp: undefined });
    expect(() => parseEnv({ ...base, APP_TIMEZONE: 'Mars/Olympus' })).toThrow(/Timezone/);
    expect(() => parseEnv({ ...base, VIDEO_RESOLUTION: 'big' })).toThrow(/WIDTHxHEIGHT/);
    expect(() => parseEnv({ ...base, RECORDING_ENABLED: 'maybe' })).toThrow(/boolean/);
  });
});
