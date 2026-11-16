import { describe, expect, it } from 'vitest';
import {
  shellVariantFailed,
  appOpsSet,
  cmd,
  deviceIdleWhitelistAdd,
  isTailscaleAddress,
  keyEvent,
  packageInstalled,
  parseAdbConnect,
  parseAdbDevices,
  parseBattery,
  parseInetAddresses,
  parseMacAddress,
  parseScreenOn,
  parseVolume,
  percentToVolumeIndex,
  pmGrant,
  settingsPut,
  shQuote,
  viewIntent,
  volumeSet,
  whitelistContains,
} from '../src/device/adb-commands.js';

describe('command builders', () => {
  it('quotes only when needed', () => {
    expect(shQuote('com.pas.webcam')).toBe('com.pas.webcam');
    expect(shQuote('/sdcard/BirdMonitor/a.mp3')).toBe('/sdcard/BirdMonitor/a.mp3');
    expect(shQuote('hello world')).toBe("'hello world'");
    expect(shQuote("it's")).toBe("'it'\\''s'");
    expect(shQuote('$(reboot)')).toBe("'$(reboot)'");
    expect(cmd('echo', 'a b', 1)).toBe("echo 'a b' 1");
  });

  it('builds settings/appops/pm commands', () => {
    expect(settingsPut('global', 'stay_on_while_plugged_in', 7)).toBe(
      'settings put global stay_on_while_plugged_in 7',
    );
    expect(appOpsSet('com.pas.webcam', 'RUN_IN_BACKGROUND', 'allow')).toBe(
      'cmd appops set com.pas.webcam RUN_IN_BACKGROUND allow',
    );
    expect(pmGrant('com.pas.webcam', 'android.permission.CAMERA')).toBe(
      'pm grant com.pas.webcam android.permission.CAMERA',
    );
    expect(keyEvent(224)).toBe('input keyevent 224');
  });

  it('offers version fallbacks in order', () => {
    expect(deviceIdleWhitelistAdd('com.pas.webcam')).toEqual([
      'cmd deviceidle whitelist +com.pas.webcam',
      'dumpsys deviceidle whitelist +com.pas.webcam',
    ]);
    expect(volumeSet(3, 9)).toEqual([
      'cmd media_session volume --stream 3 --set 9',
      'media volume --stream 3 --set 9',
    ]);
  });

  it('builds VIEW intents with optional component', () => {
    expect(viewIntent('file:///sdcard/BirdMonitor/x.mp3', 'audio/mpeg')).toBe(
      'am start -a android.intent.action.VIEW -d file:///sdcard/BirdMonitor/x.mp3 -t audio/mpeg',
    );
    expect(viewIntent('file:///a b.mp3', 'audio/mpeg', 'org.videolan.vlc/.Act')).toBe(
      "am start -a android.intent.action.VIEW -d 'file:///a b.mp3' -t audio/mpeg -n org.videolan.vlc/.Act",
    );
  });
});

describe('shellVariantFailed', () => {
  it('rejects Android 8 "cmd media_session" which exits 0 without doing anything', () => {
    expect(shellVariantFailed('No shell command implementation.')).toBe(true);
    expect(shellVariantFailed('Error: unknown command')).toBe(true);
    expect(shellVariantFailed('[v] will set volume to index=15')).toBe(false);
    expect(shellVariantFailed('')).toBe(false);
  });
});

describe('parsers', () => {
  it('parses dumpsys battery', () => {
    const out = `Current Battery Service state:
  AC powered: true
  USB powered: false
  Wireless powered: false
  Max charging current: 2000000
  status: 2
  health: 2
  present: true
  level: 87
  scale: 100
  voltage: 4312
  temperature: 384
  technology: Li-ion`;
    expect(parseBattery(out)).toEqual({
      level: 87,
      scale: 100,
      percent: 87,
      temperatureC: 38.4,
      status: 'charging',
      plugged: 'ac',
      health: 'good',
    });
  });

  it('throws on garbage battery output', () => {
    expect(() => parseBattery('nothing here')).toThrow(/level/);
  });

  it('parses screen state across versions', () => {
    expect(parseScreenOn('  mWakefulness=Awake\n')).toBe(true);
    expect(parseScreenOn('  mWakefulness=Asleep\n')).toBe(false);
    expect(parseScreenOn('Display Power: state=OFF')).toBe(false);
    expect(parseScreenOn('mScreenOn=true')).toBe(true);
    expect(() => parseScreenOn('')).toThrow();
  });

  it('parses and maps volume', () => {
    expect(parseVolume('[v] will get volume\n[v] volume is 5 in range [0..15]\n')).toEqual({
      current: 5,
      min: 0,
      max: 15,
    });
    expect(percentToVolumeIndex(70, { min: 0, max: 15 })).toBe(11);
    expect(percentToVolumeIndex(100, { min: 0, max: 25 })).toBe(25);
    expect(percentToVolumeIndex(-5, { min: 0, max: 15 })).toBe(0);
  });

  it('parses ip addresses and recognizes Tailscale', () => {
    const out = `25: wlan0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc mq state UP group default qlen 3000
    inet 192.168.1.42/24 brd 192.168.1.255 scope global wlan0
       valid_lft forever preferred_lft forever
31: tun0: <POINTOPOINT,UP,LOWER_UP> mtu 1280
    inet 100.88.12.5/32 scope global tun0`;
    const addrs = parseInetAddresses(out);
    expect(addrs).toEqual([
      { iface: 'wlan0', address: '192.168.1.42', prefix: 24 },
      { iface: 'tun0', address: '100.88.12.5', prefix: 32 },
    ]);
    expect(isTailscaleAddress('100.88.12.5')).toBe(true);
    expect(isTailscaleAddress('100.12.0.1')).toBe(false);
    expect(isTailscaleAddress('192.168.1.42')).toBe(false);
  });

  it('parses mac, devices, connect, packages and whitelist', () => {
    expect(
      parseMacAddress('2: wlan0: <UP>\n    link/ether a4:5e:60:12:ab:CD brd ff:ff:ff:ff:ff:ff'),
    ).toBe('a4:5e:60:12:ab:cd');
    expect(
      parseAdbDevices(
        'List of devices attached\nR58M123\tdevice\n192.168.1.4:5555\tunauthorized\n\n',
      ),
    ).toEqual([
      { serial: 'R58M123', state: 'device' },
      { serial: '192.168.1.4:5555', state: 'unauthorized' },
    ]);
    expect(parseAdbConnect('connected to 1.2.3.4:5555').ok).toBe(true);
    expect(parseAdbConnect('already connected to 1.2.3.4:5555').ok).toBe(true);
    expect(parseAdbConnect('failed to connect to 1.2.3.4:5555').ok).toBe(false);
    expect(parseAdbConnect('cannot connect to 1.2.3.4:5555: Connection refused').ok).toBe(false);
    expect(
      packageInstalled('package:com.android.chrome\npackage:com.pas.webcam\n', 'com.pas.webcam'),
    ).toBe(true);
    expect(packageInstalled('package:com.pas.webcam.pro\n', 'com.pas.webcam')).toBe(false);
    expect(
      whitelistContains(
        'system-excidle,com.android.shell,10012\nuser,com.pas.webcam,10123\n',
        'com.pas.webcam',
      ),
    ).toBe(true);
  });
});

describe('snapZoom', () => {
  it('snaps to the values IP Webcam accepts', async () => {
    const { snapZoom } = await import('../src/device/ipwebcam-client.js');
    expect(snapZoom(100)).toBe(100);
    expect(snapZoom(150)).toBe(149);
    expect(snapZoom(200)).toBe(198);
    expect(snapZoom(50)).toBe(100);
    expect(snapZoom(9999)).toBe(800);
  });
});
