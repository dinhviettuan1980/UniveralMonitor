import { useState } from 'react';
import type { StatusResponse } from '@birdmonitor/shared';
import { api } from '../lib/api';
import { formatDuration, formatTime, timeAgo } from '../lib/format';
import { live } from '../lib/live';
import { Icon, Toggle, useToast } from './ui';

type Topic = 'server' | 'camera' | 'phone' | 'adb' | 'speaker' | 'battery' | 'charger' | 'thermal';

function Pill({
  ok,
  warn,
  icon,
  active,
  onClick,
  children,
}: {
  ok: boolean;
  warn?: boolean;
  icon: string;
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  const color = !ok
    ? 'bg-red-500/15 text-red-300'
    : warn
      ? 'bg-amber-500/15 text-amber-300'
      : 'bg-ink-800 text-slate-300';
  return (
    <button
      type="button"
      aria-expanded={active}
      onClick={onClick}
      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium ${color} ${active ? 'ring-1 ring-crest' : 'hover:brightness-125'}`}
    >
      <Icon name={icon} className="h-3.5 w-3.5" />
      {children}
    </button>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex justify-between gap-3 py-1">
      <span className="text-slate-400">{label}</span>
      <span className="min-w-0 text-right">{children}</span>
    </div>
  );
}

const PLUGGED: Record<string, string> = {
  ac: 'sạc tường',
  usb: 'sạc USB',
  wireless: 'sạc không dây',
  dock: 'dock',
  none: 'không cắm sạc',
};

function Detail({
  topic,
  status,
  connected,
  onClose,
}: {
  topic: Topic;
  status?: StatusResponse;
  connected: boolean;
  onClose: () => void;
}) {
  const toast = useToast();
  const [busy, setBusy] = useState<string>();
  const d = status?.device;
  const b = d?.battery;
  const act = async (key: string, fn: () => Promise<unknown>, done?: string) => {
    setBusy(key);
    try {
      await fn();
      if (done) toast(done, 'success');
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setBusy(undefined);
    }
  };
  const check = (
    <button
      className="btn-ghost py-1.5"
      disabled={busy === 'check'}
      onClick={() => void act('check', api.checkDevice, 'Đã kiểm tra lại')}
    >
      <Icon name="refresh" className="h-4 w-4" />{' '}
      {busy === 'check' ? 'Đang kiểm tra…' : 'Kiểm tra lại ngay'}
    </button>
  );

  let title: string;
  let body: React.ReactNode;
  let actions: React.ReactNode = check;
  if (topic === 'server') {
    title = 'Kết nối tới server';
    body = (
      <>
        <Row label="Trạng thái">{connected ? '🟢 Đang kết nối' : '🔴 Mất kết nối'}</Row>
        {status && <Row label="Server chạy được">{formatDuration(status.uptimeSec)}</Row>}
        <p className="pt-1 text-xs text-slate-400">
          Mất kết nối thường do mạng của bạn. Trang tự nối lại; bấm nút dưới nếu lâu không thấy.
        </p>
      </>
    );
    actions = (
      <button
        className="btn-ghost py-1.5"
        onClick={() => {
          live.stop();
          void live.start();
          toast('Đang kết nối lại…');
        }}
      >
        <Icon name="refresh" className="h-4 w-4" /> Kết nối lại
      </button>
    );
  } else if (topic === 'camera' && d) {
    title = d.source === 'app' ? 'Camera (app trên điện thoại)' : 'Camera (IP Webcam)';
    body = (
      <>
        <Row label="Trạng thái">
          {d.camera.alive
            ? '🟢 Đang chạy'
            : d.thermal.streamPausedUntil
              ? '⏸ Tạm dừng vì nóng'
              : '🔴 Không phản hồi'}
        </Row>
        <Row label="Đang dùng">Camera {d.camera.facing === 'front' ? 'trước' : 'sau'}</Row>
        <Row label="Lần chạy tốt gần nhất">{timeAgo(d.camera.lastOkAt)}</Row>
        {d.camera.consecutiveFailures > 0 && (
          <Row label="Lỗi liên tiếp">{d.camera.consecutiveFailures} lần</Row>
        )}
        {d.phone?.cameraError && <Row label="Lỗi camera">{d.phone.cameraError}</Row>}
        {!d.camera.alive && !d.thermal.streamPausedUntil && d.source === 'app' && (
          <p className="pt-1 text-xs text-amber-200">
            {d.phone?.connected
              ? 'App đang kết nối nhưng không mở được camera: kiểm tra không có app nào khác (IP Webcam) đang dùng camera.'
              : 'App BirdMonitor trên điện thoại chưa kết nối: điện thoại tắt, mất Wi‑Fi hoặc app bị tắt. Xem màn hình điện thoại từ xa tại RemoteDesk (tab Điện thoại).'}
          </p>
        )}
        {!d.camera.alive && !d.thermal.streamPausedUntil && d.source !== 'app' && (
          <p className="pt-1 text-xs text-amber-200">
            Trên điện thoại: mở IP Webcam → cuộn xuống cuối → bấm <b>Start server</b>. Kiểm tra
            &quot;Run in background&quot; đang bật.
          </p>
        )}
      </>
    );
    actions = (
      <>
        {check}
        <button
          className="btn-ghost py-1.5"
          disabled={busy === 'flip' || !d.camera.alive}
          onClick={() =>
            void act(
              'flip',
              () => api.cameraFacing(d.camera.facing === 'front' ? 'back' : 'front'),
              'Đã đổi camera',
            )
          }
        >
          <Icon name="flip" className="h-4 w-4" /> Đổi sang camera{' '}
          {d.camera.facing === 'front' ? 'sau' : 'trước'}
        </button>
        <button
          className="btn-ghost py-1.5"
          disabled={busy === 'focus' || !d.camera.alive}
          onClick={() => void act('focus', api.focus, 'Đã lấy nét')}
        >
          <Icon name="focus" className="h-4 w-4" /> Lấy nét
        </button>
      </>
    );
  } else if (topic === 'phone' && d) {
    const p = d.phone;
    title = 'Điện thoại cạnh lồng (app BirdMonitor)';
    body = (
      <>
        <Row label="Trạng thái">{p?.connected ? '🟢 Đã kết nối' : '🔴 Mất kết nối'}</Row>
        {p?.model && (
          <Row label="Máy">
            {p.model}
            {p.android ? ` · Android ${p.android}` : ''}
          </Row>
        )}
        {p?.app && <Row label="Phiên bản app">{p.app}</Row>}
        {p?.since && <Row label="Kết nối từ">{timeAgo(p.since)}</Row>}
        <p className="pt-1 text-xs text-slate-400">
          Một app duy nhất trên điện thoại lo camera, micro, loa và báo pin; tự nối ra Internet nên
          không cần Tailscale hay ADB, và tự bật lại khi điện thoại khởi động lại. Xem và điều khiển
          màn hình điện thoại từ xa: RemoteDesk → tab Điện thoại.
        </p>
      </>
    );
  } else if (topic === 'adb' && d) {
    title = 'Điều khiển điện thoại (ADB)';
    body = (
      <>
        <Row label="Trạng thái">{d.adb.connected ? '🟢 Đã kết nối' : '🔴 Mất kết nối'}</Row>
        <Row label="Địa chỉ">{d.adb.target}</Row>
        {d.adb.lastError && <Row label="Lỗi gần nhất">{d.adb.lastError}</Row>}
        <p className="pt-1 text-xs text-slate-400">
          ADB dùng để phát âm thanh, chỉnh âm lượng, đọc pin. Mất kết nối thì: bật lại Tailscale
          trên điện thoại; nếu máy hỏi &quot;Cho phép gỡ lỗi USB?&quot; thì tick Luôn cho phép rồi
          OK; nếu điện thoại vừa khởi động lại thì cần cắm USB vào máy Mac để bật lại.
        </p>
      </>
    );
  } else if (topic === 'speaker' && status) {
    title = 'Loa (đường phát tiếng tới vẹt)';
    const route = status.talkRoute;
    body = (
      <>
        <Row label="Đang dùng">
          {route === 'speaker'
            ? '🟢 Trang Loa trên điện thoại'
            : route === 'adb'
              ? '🟢 ADB + trình phát nhạc'
              : route === 'audioin'
                ? 'IP Webcam /audioin'
                : '🔴 Không có đường phát'}
        </Row>
        <Row label="Trang Loa">
          {!status.speaker.connected
            ? '⚪ chưa mở'
            : status.speaker.caps?.includes('call')
              ? '🟢 đang mở (có hình, gọi video)'
              : '🟠 bản cũ, chỉ tiếng (cập nhật app BirdMonitor)'}
        </Row>
        {d?.adb.target ? <Row label="ADB">{d.adb.connected ? '🟢 kết nối' : '🔴 mất'}</Row> : null}
        {status.call?.active && (
          <Row label="Gọi video">📞 đang gọi từ {timeAgo(status.call.since ?? '')}</Row>
        )}
        {status.screen && (
          <Row label="Video cho bé">
            {status.screen.playing
              ? `📺 đang chiếu ${status.screen.soundName ?? ''}`
              : 'không chiếu'}{' '}
            · hôm nay {Math.round(status.screen.usedTodaySec / 60)}/
            {Math.round(status.screen.limitSec / 60)} phút
          </Row>
        )}
        {status.speaker.connected && (
          <button
            className="btn-ghost mt-1 w-full justify-center"
            onClick={() =>
              void api.screen(!status.screen?.playing, 15).then(
                (r) => {
                  if (!r.started && r.reason) toast(r.reason, 'error');
                },
                (e: Error) => toast(e.message, 'error'),
              )
            }
          >
            {status.screen?.playing ? 'Tắt video' : 'Bật video cho vẹt xem (15 phút)'}
          </button>
        )}
        <p className="pt-1 text-xs text-slate-400">
          Trên điện thoại cạnh lồng, mở Chrome tới <b>{location.host}/speaker</b> rồi bấm{' '}
          <b>Bật loa</b>. Nên &quot;Thêm vào màn hình chính&quot; để sau khi điện thoại khởi động
          lại chỉ cần bấm một lần.
          {status.speaker.connected && !status.speaker.caps?.includes('call')
            ? ' Loa hiện là bản cũ: cập nhật app BirdMonitor (tab Thiết bị) để có video và gọi video.'
            : ''}
        </p>
      </>
    );
  } else if (topic === 'battery' && !b && status?.speaker.battery) {
    const sb = status.speaker.battery;
    title = 'Pin điện thoại (báo từ trang Loa)';
    body = (
      <>
        <Row label="Mức pin">{sb.level}%</Row>
        <Row label="Sạc">{sb.charging ? 'Đang sạc' : '🔴 Không sạc'}</Row>
        <Row label="Cập nhật">{timeAgo(sb.at)}</Row>
      </>
    );
  } else if (topic === 'battery' && b) {
    title = 'Pin điện thoại';
    body = (
      <>
        <Row label="Mức pin">{b.level}%</Row>
        <Row label="Sạc">
          {b.charging
            ? `Đang sạc (${PLUGGED[b.plugged] ?? b.plugged})`
            : (PLUGGED[b.plugged] ?? b.plugged)}
        </Row>
        <Row label="Sức khoẻ pin">{b.health}</Row>
        <Row label="Nhiệt độ pin">{b.temperatureC.toFixed(1)}°C</Row>
        <Row label="Cập nhật">{timeAgo(b.updatedAt)}</Row>
      </>
    );
  } else if (topic === 'charger' && status?.charger) {
    const c = status.charger;
    title = c.nickname ? `Ổ sạc Tapo "${c.nickname}"` : 'Ổ sạc Tapo';
    body = (
      <>
        <Row label="Ổ cắm">
          {!c.found
            ? '🟠 Chưa tìm thấy trong mạng nhà'
            : !c.reachable
              ? '🔴 Mất kết nối'
              : c.on === undefined
                ? 'Chưa rõ'
                : c.on
                  ? '🟢 Đang bật (đang cấp điện)'
                  : '⚪ Đang ngắt'}
        </Row>
        {c.ip && <Row label="Địa chỉ">{c.ip}</Row>}
        <Toggle
          checked={c.auto}
          label={`Tự động: bật khi pin ≤ ${c.min}%, ngắt khi ≥ ${c.max}%`}
          onChange={(auto) =>
            void act(
              'auto',
              () => api.patchSettings({ charging: { auto } }),
              auto ? 'Đã bật sạc tự động' : 'Đã chuyển sang chế độ tay',
            )
          }
        />
        {c.auto && c.holdUntil && <Row label="Giữ lệnh tay tới">{formatTime(c.holdUntil)}</Row>}
        <p className="pt-1 text-xs text-slate-400">
          {c.auto
            ? 'Bật/ngắt bằng tay được giữ 2 giờ rồi tự động chạy lại. Pin xuống ngưỡng thấp thì server vẫn bật sạc.'
            : 'Chế độ tay: server không tự bật/ngắt, chỉ báo động khi pin yếu.'}
          {!c.found &&
            ' Server tự dò ổ mỗi 10 phút qua Tailscale (điện thoại phải làm subnet router cho mạng nhà).'}
        </p>
      </>
    );
    actions = (
      <>
        <button
          className="btn-primary py-1.5"
          disabled={busy !== undefined || !c.found}
          onClick={() => void act('on', () => api.charger(true), 'Đã bật ổ sạc')}
        >
          {busy === 'on' ? 'Đang bật…' : 'Bật sạc'}
        </button>
        <button
          className="btn-ghost py-1.5"
          disabled={busy !== undefined || !c.found}
          onClick={() => void act('off', () => api.charger(false), 'Đã ngắt ổ sạc')}
        >
          {busy === 'off' ? 'Đang ngắt…' : 'Ngắt sạc'}
        </button>
      </>
    );
  } else if (topic === 'thermal' && d && b) {
    title = 'Nhiệt độ điện thoại';
    const label = { normal: '🟢 Bình thường', warm: '🟠 Nóng', hot: '🔴 Quá nóng' }[
      d.thermal.state
    ];
    body = (
      <>
        <Row label="Hiện tại">
          {b.temperatureC.toFixed(1)}°C · {label}
        </Row>
        <Row label="Từ 40°C">
          hạ video xuống 640×480{d.thermal.degradedResolution ? ' (đang áp dụng)' : ''}
        </Row>
        <Row label="Từ 45°C">dừng camera 10 phút</Row>
        {d.thermal.streamPausedUntil && (
          <Row label="Camera chạy lại lúc">{formatTime(d.thermal.streamPausedUntil)}</Row>
        )}
        <p className="pt-1 text-xs text-slate-400">Tháo ốp lưng, tránh nắng, để chỗ thoáng.</p>
      </>
    );
  } else {
    title = 'Chưa có dữ liệu';
    body = <p className="text-slate-400">Server chưa đọc được thông tin này từ điện thoại.</p>;
  }

  return (
    <div className="card mt-2 p-4 text-sm">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="font-semibold">{title}</h3>
        <button className="text-xs text-slate-400 hover:text-white" onClick={onClose}>
          Đóng
        </button>
      </div>
      {body}
      <div className="mt-3 flex flex-wrap gap-2">{actions}</div>
    </div>
  );
}

export function StatusBar({ status, connected }: { status?: StatusResponse; connected: boolean }) {
  const [open, setOpen] = useState<Topic>();
  const b = status?.device.battery;
  const thermal = status?.device.thermal.state ?? 'normal';
  const toggle = (t: Topic) => setOpen((cur) => (cur === t ? undefined : t));
  const charger = status?.charger;
  const chargerCut = charger?.reachable === true && charger.on === false;
  return (
    <div>
      <div className="flex flex-wrap items-center gap-1.5">
        <Pill
          ok={connected}
          icon="wifi"
          active={open === 'server'}
          onClick={() => toggle('server')}
        >
          {connected ? 'Server' : 'Mất kết nối'}
        </Pill>
        <Pill
          ok={status?.device.camera.alive ?? false}
          icon="camera"
          active={open === 'camera'}
          onClick={() => toggle('camera')}
        >
          {status?.device.camera.alive
            ? 'Camera'
            : status?.device.thermal.streamPausedUntil
              ? 'Tạm dừng'
              : 'Camera lỗi'}
        </Pill>
        {status?.device.phone && (
          <Pill
            ok={status.device.phone.connected}
            icon="refresh"
            active={open === 'phone'}
            onClick={() => toggle('phone')}
          >
            Điện thoại
          </Pill>
        )}
        {status?.device.adb.target && !status.device.phone?.connected ? (
          <Pill
            ok={status.device.adb.connected}
            icon="refresh"
            active={open === 'adb'}
            onClick={() => toggle('adb')}
          >
            ADB
          </Pill>
        ) : null}
        {status && (
          <Pill
            ok={status.talkRoute !== 'none'}
            warn={status.talkRoute === 'adb' && !status.speaker.connected}
            icon="music"
            active={open === 'speaker'}
            onClick={() => toggle('speaker')}
          >
            {status.talkRoute === 'none' ? 'Loa tắt' : 'Loa'}
          </Pill>
        )}
        {!b && status?.speaker.battery && (
          <Pill
            ok={status.speaker.battery.level > 15}
            warn={!status.speaker.battery.charging && !chargerCut}
            icon="battery"
            active={open === 'battery'}
            onClick={() => toggle('battery')}
          >
            {status.speaker.battery.level}%{status.speaker.battery.charging ? ' ⚡' : ''}
          </Pill>
        )}
        {b && (
          <Pill
            ok={b.level > 15}
            warn={!b.charging && !chargerCut}
            icon="battery"
            active={open === 'battery'}
            onClick={() => toggle('battery')}
          >
            {b.level}%{b.charging ? ' ⚡' : ''}
          </Pill>
        )}
        {charger && (
          <Pill
            ok={!charger.found || charger.reachable}
            warn={!charger.found || !charger.auto}
            icon="plug"
            active={open === 'charger'}
            onClick={() => toggle('charger')}
          >
            {!charger.found
              ? 'Sạc: chưa thấy ổ'
              : !charger.reachable
                ? 'Sạc: mất kết nối'
                : `Sạc ${charger.on ? 'bật' : 'ngắt'}${charger.auto ? '' : ' (tay)'}`}
          </Pill>
        )}
        {b && (
          <Pill
            ok={thermal !== 'hot'}
            warn={thermal === 'warm'}
            icon="thermo"
            active={open === 'thermal'}
            onClick={() => toggle('thermal')}
          >
            {b.temperatureC.toFixed(1)}°C
          </Pill>
        )}
      </div>
      {open && (
        <Detail
          topic={open}
          status={status}
          connected={connected}
          onClose={() => setOpen(undefined)}
        />
      )}
    </div>
  );
}

export function Banners({ status }: { status?: StatusResponse }) {
  if (!status?.banners.length) return null;
  return (
    <div className="space-y-2">
      {status.banners.map((b) => (
        <div
          key={b.id}
          className={`rounded-xl px-4 py-2.5 text-sm ${
            b.severity === 'critical'
              ? 'bg-red-600 text-white'
              : b.severity === 'warning'
                ? 'bg-amber-500/20 text-amber-200'
                : 'bg-ink-800'
          }`}
        >
          {b.severity === 'critical' ? '🚨 ' : '⚠️ '}
          {b.message}
        </div>
      ))}
    </div>
  );
}
