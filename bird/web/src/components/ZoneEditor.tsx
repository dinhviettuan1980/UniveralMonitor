import { useEffect, useRef, useState } from 'react';
import type { RuntimeSettingsPatch, Zone } from '@birdmonitor/shared';
import { withMediaToken } from '../lib/api';
import { useLive } from '../lib/live';
import { useToast } from './ui';

type Kind = Zone['kind'];
const KINDS: { value: Kind; label: string; color: string }[] = [
  { value: 'food', label: '🍽 Cốc ăn', color: '#f2c94c' },
  { value: 'water', label: '💧 Cốc nước', color: '#56ccf2' },
  { value: 'perch', label: '🪵 Cầu đậu', color: '#6fcf97' },
  { value: 'other', label: '📍 Khác', color: '#eb5757' },
];

/** Same rotation as the live video (VideoView), so the picture looks the same. */
function viewRotation(): number {
  try {
    const v = Number(localStorage.getItem('birdmonitor.rotation'));
    return [0, 90, 180, 270].includes(v) ? v : 0;
  } catch {
    return 0;
  }
}

/** Raw camera coordinates (0..1) → displayed (rotated clockwise by r). */
export function toDisplay(x: number, y: number, r: number): [number, number] {
  if (r === 90) return [1 - y, x];
  if (r === 180) return [1 - x, 1 - y];
  if (r === 270) return [y, 1 - x];
  return [x, y];
}

/** Displayed coordinates → raw camera coordinates (inverse of toDisplay). */
export function toRaw(u: number, v: number, r: number): [number, number] {
  if (r === 90) return [v, 1 - u];
  if (r === 180) return [1 - u, 1 - v];
  if (r === 270) return [1 - v, u];
  return [u, v];
}

/** Rectangle between two displayed points, as a raw-image zone rectangle. */
function rawRect(a: [number, number], b: [number, number], r: number) {
  const p = toRaw(a[0], a[1], r);
  const q = toRaw(b[0], b[1], r);
  const x = Math.min(p[0], q[0]);
  const y = Math.min(p[1], q[1]);
  return { x, y, w: Math.abs(p[0] - q[0]), h: Math.abs(p[1] - q[1]) };
}

/**
 * Draw the food cup, water cup… on a camera snapshot. The server counts the
 * bird's visits to each zone (Lịch sử, báo cáo ngày, cảnh báo chưa ăn).
 */
export function ZoneEditor({
  zones,
  patch,
}: {
  zones: Zone[];
  patch: (p: RuntimeSettingsPatch) => Promise<void>;
}) {
  const toast = useToast();
  const { mediaToken } = useLive();
  const canvas = useRef<HTMLCanvasElement>(null);
  const [img, setImg] = useState<HTMLImageElement>();
  const [kind, setKind] = useState<Kind>('food');
  /** Zone being redrawn (cups move every time the cage is cleaned). */
  const [redrawId, setRedrawId] = useState<string>();
  const [drag, setDrag] = useState<{ a: [number, number]; b: [number, number] }>();
  const rotation = viewRotation();

  const loadSnapshot = () => {
    const i = new Image();
    i.onload = () => setImg(i);
    i.onerror = () => toast('Không chụp được ảnh từ camera', 'error');
    i.src = withMediaToken(`/api/snapshot?n=${Date.now()}`, mediaToken);
  };
  useEffect(loadSnapshot, [mediaToken]); // eslint-disable-line react-hooks/exhaustive-deps

  // Draw the rotated snapshot and the zones.
  useEffect(() => {
    const c = canvas.current;
    if (!c || !img) return;
    const sideways = rotation % 180 !== 0;
    c.width = sideways ? img.height : img.width;
    c.height = sideways ? img.width : img.height;
    const ctx = c.getContext('2d')!;
    ctx.save();
    ctx.translate(c.width / 2, c.height / 2);
    ctx.rotate((rotation * Math.PI) / 180);
    ctx.drawImage(img, -img.width / 2, -img.height / 2);
    ctx.restore();
    const box = (
      r: { x: number; y: number; w: number; h: number },
      color: string,
      label?: string,
    ) => {
      const a = toDisplay(r.x, r.y, rotation);
      const b = toDisplay(r.x + r.w, r.y + r.h, rotation);
      const x = Math.min(a[0], b[0]) * c.width;
      const y = Math.min(a[1], b[1]) * c.height;
      const w = Math.abs(a[0] - b[0]) * c.width;
      const h = Math.abs(a[1] - b[1]) * c.height;
      ctx.lineWidth = Math.max(3, c.width / 300);
      ctx.strokeStyle = color;
      ctx.strokeRect(x, y, w, h);
      if (label) {
        ctx.font = `${Math.max(16, c.width / 45)}px sans-serif`;
        ctx.fillStyle = color;
        ctx.fillText(label, x + 6, y + Math.max(18, c.width / 40));
      }
    };
    for (const z of zones) box(z, KINDS.find((k) => k.value === z.kind)!.color, z.name);
    if (drag) box(rawRect(drag.a, drag.b, rotation), '#ffffff');
  }, [img, zones, drag, rotation]);

  const point = (e: React.PointerEvent): [number, number] => {
    const rect = canvas.current!.getBoundingClientRect();
    return [
      Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)),
      Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height)),
    ];
  };

  const finish = () => {
    if (!drag) return;
    const r = rawRect(drag.a, drag.b, rotation);
    setDrag(undefined);
    if (r.w < 0.02 || r.h < 0.02) return toast('Vùng quá nhỏ, kéo rộng hơn', 'error');
    const rect = { x: r.x, y: r.y, w: Math.max(0.01, r.w), h: Math.max(0.01, r.h) };
    if (redrawId) {
      // Same id and name: visit history continues.
      const name = zones.find((z) => z.id === redrawId)?.name;
      setRedrawId(undefined);
      void patch({ zones: zones.map((z) => (z.id === redrawId ? { ...z, ...rect } : z)) }).then(
        () => toast(`Đã cập nhật vị trí "${name}"`, 'success'),
      );
      return;
    }
    if (zones.length >= 6) return toast('Tối đa 6 vùng', 'error');
    const label = KINDS.find((k) => k.value === kind)!
      .label.slice(2)
      .trim();
    const same = zones.filter((z) => z.kind === kind).length;
    const zone: Zone = {
      id: `${kind}-${Date.now().toString(36)}`,
      name: same ? `${label} ${same + 1}` : label,
      kind,
      x: r.x,
      y: r.y,
      w: Math.max(0.01, r.w),
      h: Math.max(0.01, r.h),
    };
    void patch({ zones: [...zones, zone] });
  };

  return (
    <div className="space-y-3">
      <p className="text-xs text-slate-400">
        Chọn loại vùng rồi kéo một hình chữ nhật quanh cốc ăn, cốc nước… trên ảnh. Server đếm số lần
        bé tới mỗi vùng; nếu tới trưa chưa thấy bé ở cốc ăn (trong khi thường ăn đều) sẽ báo
        Telegram. Nên khoanh vừa khít cốc. Sau mỗi lần dọn chuồng, bấm &quot;Vẽ lại&quot; ở vùng bị
        dời chỗ.
      </p>
      <div className="flex flex-wrap gap-2">
        {KINDS.map((k) => (
          <button
            key={k.value}
            className={kind === k.value ? 'btn-primary py-1.5' : 'btn-ghost py-1.5'}
            onClick={() => setKind(k.value)}
          >
            {k.label}
          </button>
        ))}
        <button className="btn-ghost py-1.5" onClick={loadSnapshot}>
          Chụp lại ảnh
        </button>
      </div>
      {redrawId && (
        <p className="rounded-lg bg-crest/15 px-3 py-2 text-sm text-crest">
          Kéo khung mới quanh &quot;{zones.find((z) => z.id === redrawId)?.name}&quot; ở vị trí hiện
          tại.
        </p>
      )}
      <canvas
        ref={canvas}
        className="w-full touch-none rounded-lg bg-black"
        onPointerDown={(e) => {
          (e.target as Element).setPointerCapture(e.pointerId);
          const p = point(e);
          setDrag({ a: p, b: p });
        }}
        onPointerMove={(e) => drag && setDrag({ a: drag.a, b: point(e) })}
        onPointerUp={finish}
      />
      {!img && <p className="text-xs text-slate-500">Đang chụp ảnh từ camera…</p>}
      {zones.length > 0 && (
        <ul className="space-y-1 text-sm">
          {zones.map((z) => (
            <li key={z.id} className="flex items-center justify-between gap-2">
              <span>
                <span style={{ color: KINDS.find((k) => k.value === z.kind)!.color }}>■</span>{' '}
                {z.name}
              </span>
              <span className="flex gap-3">
                <button
                  className={`text-xs ${redrawId === z.id ? 'text-crest' : 'text-slate-300 hover:text-crest'}`}
                  onClick={() => setRedrawId(redrawId === z.id ? undefined : z.id)}
                >
                  {redrawId === z.id ? 'Đang chờ kéo khung mới… (huỷ)' : 'Vẽ lại'}
                </button>
                <button
                  className="text-xs text-red-300"
                  onClick={() => void patch({ zones: zones.filter((x) => x.id !== z.id) })}
                >
                  Xoá
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
