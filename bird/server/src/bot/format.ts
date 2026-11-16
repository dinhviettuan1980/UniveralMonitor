import type { StatusResponse } from '@birdmonitor/shared';
import { formatBytes } from '../storage/retention.js';

export function formatDuration(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (h > 0) return `${h} giờ ${m} phút`;
  if (m > 0) return `${m} phút`;
  return `${Math.round(sec)} giây`;
}

export function formatBattery(s: StatusResponse): string {
  const b = s.device.battery;
  if (!b) return '🔋 Chưa đọc được thông tin pin';
  const plug = {
    ac: 'sạc AC',
    usb: 'sạc USB',
    wireless: 'sạc không dây',
    dock: 'dock',
    none: 'không cắm sạc',
  }[b.plugged];
  const temp =
    b.temperatureC >= 40 ? `🔥 ${b.temperatureC.toFixed(1)}°C` : `${b.temperatureC.toFixed(1)}°C`;
  return `🔋 ${b.level}% · ${temp} · ${b.charging ? 'đang sạc' : plug}`;
}

/** Charger plug state for /sac. */
export function formatCharger(s: StatusResponse, timezone: string): string {
  const c = s.charger;
  if (!c) return '🔌 Chưa bật sạc tự động';
  const battery = s.speaker.battery ?? s.device.battery;
  const lines = [
    !c.found
      ? '🔌 Chưa tìm thấy ổ sạc Tapo trong mạng nhà'
      : `🔌 Ổ sạc${c.nickname ? ` "${c.nickname}"` : ''}: ${
          !c.reachable
            ? 'mất kết nối'
            : c.on === undefined
              ? 'chưa rõ'
              : c.on
                ? 'đang BẬT'
                : 'đang NGẮT'
        }`,
    battery
      ? `🔋 Pin ${battery.level}%${battery.charging ? ' · đang sạc' : ''}`
      : '🔋 Chưa có số liệu pin',
    c.auto
      ? `🤖 Tự động: bật khi ≤ ${c.min}%, ngắt khi ≥ ${c.max}%`
      : '✋ Chế độ tay: server không tự bật/ngắt',
  ];
  if (c.auto && c.holdUntil) {
    const until = new Date(c.holdUntil).toLocaleTimeString('vi-VN', {
      timeZone: timezone,
      hour: '2-digit',
      minute: '2-digit',
    });
    lines.push(`⏸ Đang giữ lệnh tay tới ${until}`);
  }
  return lines.join('\n');
}

/** Compact Vietnamese health report for /trangthai. */
export function formatStatus(s: StatusResponse, timezone: string): string {
  const yes = (v: boolean) => (v ? '✅' : '❌');
  const fmtTime = (iso?: string) =>
    iso
      ? new Date(iso).toLocaleString('vi-VN', {
          timeZone: timezone,
          hour: '2-digit',
          minute: '2-digit',
          day: '2-digit',
          month: '2-digit',
        })
      : '—';
  const lines = [
    s.ok ? '🟢 Mọi thứ ổn' : '🔴 Có vấn đề cần xem',
    `${yes(s.device.camera.alive)} Camera${s.device.camera.consecutiveFailures ? ` (lỗi ${s.device.camera.consecutiveFailures} lần)` : ''}`,
    s.device.phone?.connected || !s.device.adb.target
      ? `${yes(s.device.phone?.connected ?? false)} Điện thoại (app BirdMonitor)${s.device.phone?.model ? ` ${s.device.phone.model}` : ''}`
      : `${yes(s.device.adb.connected)} ADB ${s.device.adb.target}`,
    formatBattery(s),
    `🌡 Nhiệt: ${{ normal: 'bình thường', warm: 'nóng (đã hạ độ phân giải)', hot: 'quá nóng (tạm dừng camera)' }[s.device.thermal.state]}`,
    `💾 Dữ liệu ${formatBytes(s.disk.recordingsBytes)} · ổ trống ${formatBytes(s.disk.freeBytes)}`,
    `💡 Đèn: ${s.light.available ? (s.light.on ? 'bật' : 'tắt') : 'chưa cấu hình'}`,
    `🎶 Nhạc nền: ${s.ambient.enabled ? (s.ambient.playing ? 'đang phát' : 'bật') : 'tắt'}${s.ambient.soundName ? '' : ' (chưa có âm thanh)'}`,
    `🎵 Media tự động hôm nay: ${formatDuration(s.mediaBudget.usedTodaySec)} / ${formatDuration(s.mediaBudget.dailyLimitSec)}`,
    `👀 Đang xem: ${s.streams.videoClients} · nghe: ${s.streams.audioClients}`,
    `🐦 Gọi bạn gần nhất: ${fmtTime(s.lastTriggers.contactCall)}`,
    `🌙 Hoảng đêm gần nhất: ${fmtTime(s.lastTriggers.nightFright)}`,
    `⏱ Uptime: ${formatDuration(s.uptimeSec)}`,
  ];
  for (const b of s.banners) lines.push(`${b.severity === 'critical' ? '🚨' : '⚠️'} ${b.message}`);
  return lines.join('\n');
}

export const HELP_TEXT = [
  '🐦 *BirdMonitor* — các lệnh:',
  '/xem — chụp ảnh ngay',
  '/clip [giây] — quay clip (mặc định 15s)',
  '/nghe [giây] — ghi âm (mặc định 10s)',
  '/noi [tên] — phát âm thanh trong thư viện',
  '/im — dừng phát, tắt màn hình',
  '/den on|off — bật/tắt đèn ngủ',
  '/nhacnen on|off — bật/tắt nhạc nền tự động',
  '/hoc — dạy vẹt nói ngay (/hoc stop để dừng)',
  '/baocao — báo cáo hôm nay',
  '/pin — pin, nhiệt độ, sạc',
  '/sac [on|off|auto|tay] — ổ sạc Tapo của điện thoại',
  '/trangthai — kiểm tra tổng hợp',
  '/help — danh sách lệnh',
].join('\n');
