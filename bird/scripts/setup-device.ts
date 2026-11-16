/**
 * BirdMonitor — configure an Android phone over USB for 24/7 camera duty.
 *
 *   npm run setup-device                     # auto-detect the single USB device
 *   npm run setup-device -- --serial R58M12  # pick a device when several are attached
 *   npm run setup-device -- --env deploy/vps.env --skip-tcpip
 *
 * Every setting is applied and then read back; the summary shows ✓/✗ per item.
 * Shell command strings come from server/src/device/adb-commands.ts so the
 * server and this script never disagree on Android syntax.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  IP_WEBCAM_ACTIVITY,
  IP_WEBCAM_LAUNCHER,
  IP_WEBCAM_PACKAGE,
  appOpsGet,
  appOpsSet,
  deviceIdleWhitelistAdd,
  deviceIdleWhitelistList,
  dumpsysBattery,
  dumpsysPackage,
  getprop,
  ipAddrShow,
  ipLinkShow,
  isTailscaleAddress,
  mkdirP,
  amStartComponent,
  amStartDenied,
  packageInstalled,
  parseAdbConnect,
  parseAdbDevices,
  parseBattery,
  parseInetAddresses,
  parseMacAddress,
  pmGrant,
  pmListPackages,
  settingsGet,
  settingsPut,
  whitelistContains,
} from '../server/src/device/adb-commands.js';
import { IpWebcamClient, type IpWebcamStatus } from '../server/src/device/ipwebcam-client.js';
import {
  Abort,
  FAIL,
  OK,
  SKIP,
  WARN,
  c,
  exec,
  fail,
  heading,
  line,
  parseArgs,
  sleep,
  table,
} from './lib/cli.js';
import { loadEnvText, mergeEnv, readEnvValue, saveEnvText } from './lib/envfile.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = parseArgs(process.argv.slice(2));
const ADB = String(args.adb ?? process.env.ADB_BIN ?? 'adb');
const ENV_PATH = path.resolve(ROOT, String(args.env ?? '.env'));
const TCP_PORT = Number(args.port ?? 5555);
const MEDIA_DIR = '/sdcard/BirdMonitor';
const FORWARD_PORT = 18080 + Math.floor(Math.random() * 1000);

let serial = '';
const results: { ok: boolean | 'skip'; label: string; detail?: string }[] = [];

function record(ok: boolean | 'skip', label: string, detail?: string): void {
  results.push({ ok, label, detail });
  line(ok === 'skip' ? SKIP : ok ? OK : FAIL, label, detail);
}

async function adb(...a: string[]) {
  return exec(ADB, serial ? ['-s', serial, ...a] : a, 30_000);
}

async function sh(command: string): Promise<{ ok: boolean; out: string }> {
  const r = await adb('shell', command);
  const out = (r.stdout + r.stderr).trim();
  // Some builds exit 0 but print an exception.
  const ok =
    r.code === 0 &&
    !/Exception|Error:|Unknown command|not found|permission denied|Security/i.test(out);
  return { ok, out };
}

// ------------------------------------------------------------------ steps --

async function checkAdb(): Promise<void> {
  heading('1. Kiểm tra adb');
  const v = await exec(ADB, ['version']);
  if (v.code !== 0) {
    fail('Chưa cài adb (Android platform-tools).', [
      'macOS:   brew install android-platform-tools',
      'Ubuntu:  sudo apt install android-tools-adb',
      'Windows: tải platform-tools tại https://developer.android.com/tools/releases/platform-tools',
    ]);
  }
  line(OK, 'adb sẵn sàng', v.stdout.split('\n')[0]);
}

async function pickDevice(): Promise<void> {
  heading('2. Tìm điện thoại qua USB');
  await exec(ADB, ['start-server']);
  const devices = parseAdbDevices((await exec(ADB, ['devices'])).stdout).filter(
    (d) => !d.serial.includes(':'),
  );
  const wanted =
    typeof args.serial === 'string' ? devices.filter((d) => d.serial === args.serial) : devices;
  if (wanted.length === 0) {
    fail('Không thấy điện thoại nào qua USB.', [
      '1. Trên điện thoại: Cài đặt → Thông tin điện thoại → chạm 7 lần vào "Số hiệu bản tạo" để bật Tùy chọn nhà phát triển.',
      '2. Cài đặt → Tùy chọn nhà phát triển → bật "Gỡ lỗi USB".',
      '3. Cắm cáp USB có truyền dữ liệu (không phải cáp chỉ sạc), chọn chế độ "Truyền file" nếu được hỏi.',
      '4. Chạy lại script.',
    ]);
  }
  if (wanted.length > 1) {
    fail(
      'Có nhiều thiết bị qua USB, hãy chọn một bằng --serial:',
      wanted.map((d) => `npm run setup-device -- --serial ${d.serial}   (${d.state})`),
    );
  }
  const d = wanted[0]!;
  if (d.state === 'unauthorized') {
    fail('Điện thoại chưa cho phép máy tính này gỡ lỗi (unauthorized).', [
      'Mở khoá màn hình điện thoại, bấm "Cho phép" (Allow) trên hộp thoại "Cho phép gỡ lỗi USB?".',
      'Tick "Luôn cho phép từ máy tính này" rồi chạy lại script.',
      'Không thấy hộp thoại? Rút/cắm lại cáp hoặc tắt/bật lại "Gỡ lỗi USB".',
    ]);
  }
  if (d.state !== 'device')
    fail(`Thiết bị ở trạng thái "${d.state}", cần "device".`, ['Thử rút/cắm lại cáp USB.']);
  serial = d.serial;
  line(OK, `Đã chọn thiết bị ${serial}`);
}

async function deviceInfo(): Promise<{ sdk: number; release: string }> {
  heading('3. Thông tin máy');
  const prop = async (k: string) => (await sh(getprop(k))).out;
  const [brand, model, release, sdkStr] = await Promise.all([
    prop('ro.product.manufacturer'),
    prop('ro.product.model'),
    prop('ro.build.version.release'),
    prop('ro.build.version.sdk'),
  ]);
  const sdk = Number(sdkStr);
  const rows: [string, string][] = [
    ['Máy', `${brand} ${model}`],
    ['Android', `${release} (API ${sdk})`],
  ];
  try {
    const b = parseBattery((await sh(dumpsysBattery())).out);
    rows.push([
      'Pin',
      `${b.percent}% · ${b.status} · ${b.plugged === 'none' ? 'không cắm sạc' : `sạc ${b.plugged}`}`,
    ]);
    rows.push([
      'Nhiệt độ pin',
      `${b.temperatureC.toFixed(1)}°C${b.temperatureC >= 40 ? c.red('  (nóng!)') : ''}`,
    ]);
    rows.push(['Sức khoẻ pin', b.health]);
  } catch {
    rows.push(['Pin', c.yellow('không đọc được')]);
  }
  table(rows);
  if (!Number.isFinite(sdk) || sdk < 26) {
    fail(`Android ${release} (API ${sdk}) quá cũ. BirdMonitor cần Android 8.0 (API 26) trở lên.`);
  }
  return { sdk, release };
}

async function checkIpWebcam(): Promise<void> {
  heading('4. Kiểm tra IP Webcam');
  const out = (await sh(pmListPackages(IP_WEBCAM_PACKAGE))).out;
  if (!packageInstalled(out, IP_WEBCAM_PACKAGE)) {
    fail('Chưa cài IP Webcam (com.pas.webcam).', [
      'Cài TAY từ Google Play (script không tự tải APK từ nguồn ngoài):',
      '  https://play.google.com/store/apps/details?id=com.pas.webcam',
      'Mở app một lần, cấp quyền Camera/Micro khi được hỏi, rồi chạy lại script.',
    ]);
  }
  const ver = /versionName=(\S+)/.exec((await sh(dumpsysPackage(IP_WEBCAM_PACKAGE))).out)?.[1];
  line(OK, 'Đã cài IP Webcam', ver ? `phiên bản ${ver}` : undefined);
}

async function applySettings(sdk: number): Promise<void> {
  heading('5. Áp cấu hình hệ thống');

  const putVerify = async (
    ns: 'global' | 'system' | 'secure',
    key: string,
    value: string,
    label: string,
  ) => {
    const put = await sh(settingsPut(ns, key, value));
    const got = (await sh(settingsGet(ns, key))).out;
    record(put.ok && got === value, label, `${ns}/${key} = ${got || '?'}`);
  };

  // 7 = stay awake on AC | USB | wireless power. IP Webcam keeps its own wake lock,
  // the server turns the screen off at night (no light towards the cage).
  await putVerify('global', 'stay_on_while_plugged_in', '7', 'Không tắt máy khi đang sạc');
  // Short timeout so a screen woken by accident goes dark again if power is lost.
  await putVerify(
    'system',
    'screen_off_timeout',
    '30000',
    'Tắt màn hình sau 30 giây (khi không sạc)',
  );

  // Keep Wi-Fi on during sleep. wifi_sleep_policy (2 = never sleep) was deprecated
  // in API 30; Android 11+ no longer turns Wi-Fi off during sleep at all.
  if (sdk < 30) {
    await putVerify('global', 'wifi_sleep_policy', '2', 'Wi-Fi luôn bật khi ngủ');
  } else {
    record('skip', 'Wi-Fi luôn bật khi ngủ', `Android API ${sdk} luôn giữ Wi-Fi, không cần chỉnh`);
  }

  // Doze exemption: `cmd deviceidle` first, `dumpsys deviceidle` on older builds.
  let whitelisted = false;
  for (const v of deviceIdleWhitelistAdd(IP_WEBCAM_PACKAGE)) {
    if ((await sh(v)).ok) break;
  }
  for (const v of deviceIdleWhitelistList()) {
    const r = await sh(v);
    if (r.ok && whitelistContains(r.out, IP_WEBCAM_PACKAGE)) {
      whitelisted = true;
      break;
    }
  }
  record(whitelisted, 'Miễn Doze / tối ưu pin cho IP Webcam');

  const ops = sdk >= 28 ? ['RUN_IN_BACKGROUND', 'RUN_ANY_IN_BACKGROUND'] : ['RUN_IN_BACKGROUND'];
  for (const op of ops) {
    await sh(appOpsSet(IP_WEBCAM_PACKAGE, op, 'allow'));
    const got = (await sh(appOpsGet(IP_WEBCAM_PACKAGE, op))).out;
    record(/allow/i.test(got), `Cho chạy nền (${op})`, got.split('\n')[0]?.slice(0, 80));
  }

  const perms = ['android.permission.CAMERA', 'android.permission.RECORD_AUDIO'];
  if (sdk >= 33) perms.push('android.permission.POST_NOTIFICATIONS');
  for (const perm of perms) {
    await sh(pmGrant(IP_WEBCAM_PACKAGE, perm));
  }
  const pkgDump = (await sh(dumpsysPackage(IP_WEBCAM_PACKAGE))).out;
  for (const perm of perms) {
    const granted = new RegExp(`${perm.replace(/\./g, '\\.')}: granted=true`).test(pkgDump);
    record(granted, `Quyền ${perm.split('.').pop()}`);
  }

  await putVerify('system', 'screen_brightness_mode', '0', 'Tắt độ sáng tự động');
  await putVerify('system', 'screen_brightness', '5', 'Hạ độ sáng màn hình xuống thấp');

  const mk = await sh(mkdirP(MEDIA_DIR));
  const ls = await sh(`ls -d ${MEDIA_DIR}`);
  record(mk.ok && ls.ok, `Tạo thư mục ${MEDIA_DIR}`);
}

interface NetInfo {
  lanIp?: string;
  tailscaleIp?: string;
  mac?: string;
  adbOverNetwork: boolean;
}

async function network(): Promise<NetInfo> {
  heading('6. Mạng & ADB qua Wi‑Fi');
  const addrs = parseInetAddresses((await sh(ipAddrShow())).out);
  const lan =
    addrs.find((a) => a.iface === 'wlan0') ??
    addrs.find((a) => /^wlan|^eth/.test(a.iface) && !isTailscaleAddress(a.address));
  const ts = addrs.find((a) => isTailscaleAddress(a.address));
  const mac = parseMacAddress((await sh(ipLinkShow(lan?.iface ?? 'wlan0'))).out);
  table([
    [
      'IP Wi‑Fi (LAN)',
      lan ? `${lan.address} (${lan.iface})` : c.red('không có — điện thoại chưa vào Wi‑Fi?'),
    ],
    [
      'IP Tailscale',
      ts ? ts.address : c.yellow('chưa có — cài app Tailscale trên điện thoại và đăng nhập'),
    ],
    ['MAC Wi‑Fi', mac ?? '?'],
  ]);
  if (!lan) fail('Điện thoại chưa kết nối Wi‑Fi.', ['Kết nối Wi‑Fi nhà rồi chạy lại.']);

  if (args['skip-tcpip']) {
    record('skip', 'Bật ADB qua mạng', '--skip-tcpip');
    return { lanIp: lan.address, tailscaleIp: ts?.address, mac, adbOverNetwork: false };
  }
  const tcpip = await adb('tcpip', String(TCP_PORT));
  if (tcpip.code !== 0) record(false, `adb tcpip ${TCP_PORT}`, tcpip.stderr.trim());
  // adbd restarts; the USB link drops briefly.
  await sleep(3000);
  await exec(ADB, ['wait-for-usb-device'], 15_000);

  let ok = false;
  let detail = '';
  for (const host of [lan.address, ts?.address].filter(Boolean) as string[]) {
    const target = `${host}:${TCP_PORT}`;
    for (let i = 0; i < 3 && !ok; i++) {
      const r = parseAdbConnect((await exec(ADB, ['connect', target])).stdout);
      const state = (await exec(ADB, ['-s', target, 'get-state'])).stdout.trim();
      ok = r.ok && state === 'device';
      detail = ok ? target : r.message;
      if (!ok) await sleep(1500);
    }
    record(ok, `ADB qua mạng tới ${target}`, ok ? 'đã kết nối' : detail);
    ok = false;
  }
  const anyOk = results.some((r) => r.label.startsWith('ADB qua mạng') && r.ok === true);
  return { lanIp: lan.address, tailscaleIp: ts?.address, mac, adbOverNetwork: anyOk };
}

async function startIpWebcam(): Promise<IpWebcamStatus | undefined> {
  heading('7. Khởi động IP Webcam');
  const start = await sh(amStartComponent(IP_WEBCAM_ACTIVITY));
  let attempts = 15;
  if (start.ok && !amStartDenied(start.out)) {
    record(true, `am start ${IP_WEBCAM_ACTIVITY}`);
  } else {
    // IP Webcam ≥ 1.17 no longer exports .Rolling: open the app for a manual "Start server".
    await sh(amStartComponent(IP_WEBCAM_LAUNCHER));
    attempts = 60;
    record(
      'skip',
      'IP Webcam bản này không cho ADB tự bật server',
      'đã mở app trên điện thoại: cuộn xuống cuối, bấm "Start server" (chờ tối đa 2 phút)',
    );
  }
  // Probe through an adb port-forward so this works even if this computer cannot
  // reach the phone's Wi-Fi address (guest network, VPN…).
  await adb('forward', `tcp:${FORWARD_PORT}`, 'tcp:8080');
  const client = new IpWebcamClient({
    host: '127.0.0.1',
    port: FORWARD_PORT,
    rtspPath: 'h264_aac.sdp',
    timeoutMs: 3000,
  });
  let status: IpWebcamStatus | undefined;
  for (let i = 0; i < attempts && !status; i++) {
    await sleep(2000);
    status = await client.status().catch(() => undefined);
  }
  if (status) {
    const shot = await client.snapshot().catch(() => undefined);
    record(
      true,
      'IP Webcam đang phục vụ /status.json',
      shot ? `ảnh ${Math.round(shot.length / 1024)} KB` : 'chưa lấy được ảnh',
    );
  } else {
    record(
      false,
      `IP Webcam không trả lời /status.json sau ${attempts * 2} giây`,
      'Mở app, bấm "Start server" ở cuối menu rồi chạy lại',
    );
  }
  await adb('forward', '--remove', `tcp:${FORWARD_PORT}`);
  return status;
}

function capabilities(status: IpWebcamStatus | undefined): {
  facing: 'front' | 'back';
  resolution: string;
} {
  heading('8. Khả năng camera');
  const caps = status ? IpWebcamClient.parseCapabilities(status) : undefined;
  const wanted = '1280x720';
  const facing: 'front' | 'back' = caps?.hasFrontCamera === false ? 'back' : 'front';
  let resolution = wanted;
  if (caps && caps.resolutions.length && !caps.resolutions.includes(wanted)) {
    // Closest by pixel count.
    const px = (r: string) =>
      r
        .split('x')
        .map(Number)
        .reduce((a, b) => a * b, 1);
    resolution = [...caps.resolutions].sort(
      (a, b) => Math.abs(px(a) - px(wanted)) - Math.abs(px(b) - px(wanted)),
    )[0]!;
  }
  if (!caps) {
    line(WARN, 'Không đọc được khả năng camera (IP Webcam chưa chạy) — dùng mặc định');
  } else {
    table([
      ['Độ phân giải hiện tại', caps.currentResolution ?? '?'],
      ['Độ phân giải hỗ trợ', caps.resolutions.join(', ') || '?'],
      ['Số camera', caps.hasFrontCamera ? '2 (trước + sau)' : '1 (chỉ camera sau)'],
      ['Đang dùng', caps.frontCameraActive ? 'camera trước' : 'camera sau'],
      ['Đèn flash', caps.hasTorch ? 'có' : 'không'],
      ['Đề xuất', `${facing === 'front' ? 'camera trước' : 'camera sau'} · ${resolution}`],
    ]);
    if (facing === 'back')
      line(WARN, 'Máy không có camera trước: camera sau sẽ quay ngược hướng màn hình/loa.');
  }
  return { facing, resolution };
}

function writeEnv(net: NetInfo, cam: { facing: 'front' | 'back'; resolution: string }): void {
  heading('10. Ghi cấu hình .env');
  const text = loadEnvText(ENV_PATH, path.join(ROOT, '.env.example'));
  // The server reaches the phone over Tailscale when it is not on the home LAN.
  const host = net.tailscaleIp ?? net.lanIp!;
  const values: Record<string, string> = {
    ANDROID_HOST: host,
    ADB_PORT: String(TCP_PORT),
    IPWEBCAM_PORT: '8080',
    CAMERA_FACING: cam.facing,
    VIDEO_RESOLUTION: cam.resolution,
    ANDROID_MEDIA_DIR: MEDIA_DIR,
  };
  const force = args['force-host'] ? ['ANDROID_HOST'] : [];
  const { text: next, changed, kept } = mergeEnv(text, values, force);
  saveEnvText(ENV_PATH, next);
  line(
    OK,
    `Đã ghi ${path.relative(process.cwd(), ENV_PATH) || ENV_PATH}`,
    changed.length ? `cập nhật: ${changed.join(', ')}` : 'không đổi',
  );
  if (kept.length) line(SKIP, `Giữ nguyên giá trị bạn đã điền: ${kept.join(', ')}`);
  const currentHost = readEnvValue(next, 'ANDROID_HOST');
  if (currentHost && currentHost !== host) {
    line(
      WARN,
      `ANDROID_HOST trong .env là ${currentHost}, script dò được ${host}. Dùng --force-host để ghi đè.`,
    );
  }
  if (!net.tailscaleIp) {
    line(
      WARN,
      'Chưa có IP Tailscale: server trên VPS sẽ KHÔNG thấy điện thoại. Cài Tailscale trên điện thoại rồi chạy lại với --force-host.',
    );
  }
}

function manualChecklist(net: NetInfo): void {
  heading('11. Việc cần làm TAY (ADB không làm thay được)');
  const items = [
    'Trong IP Webcam → Cài đặt:',
    '   • Optional permissions / Power management → bật "Run in background" (chạy nền)',
    '   • Bật "Turn off screen" / "Disable screen" khi stream (không chiếu sáng vào lồng ban đêm)',
    '   • Video preferences → Video resolution = 1280x720 (server cũng tự đặt qua API)',
    '   • Audio mode → Enabled (bật luồng âm thanh)',
    '   • Cuộn xuống cuối → "Start server"',
    `Trên router: đặt DHCP reservation (IP cố định) cho MAC ${c.bold(net.mac ?? '?')} → ${net.lanIp ?? '?'}`,
    '   (Android 10+ dùng MAC ngẫu nhiên theo từng Wi‑Fi: trong cài đặt Wi‑Fi của mạng nhà, chọn "Dùng MAC thiết bị" nếu muốn ổn định)',
    'Cài app Tailscale trên điện thoại, đăng nhập cùng tài khoản với server, bật "Always-on VPN" trong Cài đặt Android.',
    'Tháo ốp lưng cho thoáng nhiệt; không đặt dưới nắng.',
    'Đi dây sạc trong nẹp, ngoài tầm mỏ vẹt; giá gooseneck cách lồng 1–2 m, hơi chéo từ trên xuống.',
    'Lau ống kính mỗi tuần — cockatiel tạo nhiều bụi lông (powder down), 1 tháng không lau hình sẽ mờ như sương.',
  ];
  for (const i of items) console.log(`  ${i.startsWith('   ') ? i : `☐ ${i}`}`);
}

function summary(): void {
  const failed = results.filter((r) => r.ok === false);
  heading('Tóm tắt');
  console.log(
    `  ${OK} ${results.filter((r) => r.ok === true).length} mục thành công   ${FAIL} ${failed.length} thất bại   ${SKIP} ${results.filter((r) => r.ok === 'skip').length} bỏ qua`,
  );
  for (const f of failed)
    console.log(`    ${FAIL} ${f.label}${f.detail ? c.dim(`  ${f.detail}`) : ''}`);
  if (failed.length)
    console.log(
      c.yellow(
        '\n  Một số mục chưa áp dụng được: thường là do ROM của hãng chặn. Có thể chỉnh tay trong Cài đặt Android.',
      ),
    );
}

async function main(): Promise<void> {
  console.log(c.bold('🐦 BirdMonitor — cấu hình điện thoại Android'));
  await checkAdb();
  await pickDevice();
  const { sdk } = await deviceInfo();
  await checkIpWebcam();
  await applySettings(sdk);
  const net = await network();
  const status = await startIpWebcam();
  const cam = capabilities(status);
  heading(`9. Thư mục âm thanh ${MEDIA_DIR}`);
  line(
    results.some((r) => r.label.startsWith('Tạo thư mục') && r.ok === true) ? OK : FAIL,
    'Đã kiểm tra ở bước 5',
  );
  writeEnv(net, cam);
  manualChecklist(net);
  summary();
  process.exitCode = results.some((r) => r.ok === false) ? 2 : 0;
}

main().catch((err: unknown) => {
  if (!(err instanceof Abort)) console.error(err);
  process.exitCode = 1;
});
