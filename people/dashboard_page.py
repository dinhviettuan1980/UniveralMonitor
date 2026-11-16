"""HTML + inline SVG charts for the Tổng quan (dashboard) page."""
import html
import json
from datetime import date, timedelta
from urllib.parse import quote

import dashboard

e = html.escape

DASH_CSS = """
.dash{--c-in:#1baf7a;--c-out:#eb6834;--c-unk:#a3a29c;--c-seq:#2a78d6;--grid:#e8e7e3;--ink2:#52514e}
@media (prefers-color-scheme:dark){.dash{--c-in:#199e70;--c-out:#d95926;--c-unk:#6b6a64;--c-seq:#3987e5;--grid:#2c333d;--ink2:#c3c2b7}}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-bottom:14px}
.kpi{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px 14px}
.kpi b{display:block;font-size:26px;line-height:1.1;font-variant-numeric:tabular-nums}
.kpi span{color:var(--muted);font-size:12px} .kpi small{display:block;color:var(--muted);font-size:11px;margin-top:2px}
.kpi.warn b{color:var(--out)} .kpi.ok b{color:var(--in)}
.dgrid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
.dgrid .wide{grid-column:1/-1}
@media (max-width:860px){.dgrid{grid-template-columns:1fr}}
.panel{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px 14px;min-width:0}
.panel h3{margin:0 0 2px;font-size:14px} .panel .sub{color:var(--muted);font-size:12px;margin-bottom:8px}
.chart{width:100%;position:relative} .chart svg{display:block;width:100%;height:auto;overflow:visible}
.legend{display:flex;gap:14px;flex-wrap:wrap;font-size:12px;color:var(--muted);margin-top:6px}
.legend i{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:5px;vertical-align:-1px}
.legend i.line{height:0;border-top:2px dashed var(--ink2);border-radius:0;width:14px;vertical-align:3px}
.sect{margin:22px 0 10px;font-size:16px}
.tip{position:fixed;z-index:40;pointer-events:none;background:var(--card);color:var(--fg);border:1px solid var(--line);
 border-radius:8px;padding:6px 9px;font-size:12px;box-shadow:0 4px 16px rgba(0,0,0,.15);white-space:nowrap}
.tip b{display:block;margin-bottom:2px}
.htable td,.htable th{padding:6px 8px} .htable .avatar{width:32px;height:32px}
.strip7{display:inline-flex;gap:3px} .strip7 i{width:10px;height:14px;border-radius:3px;background:var(--line)}
.strip7 i.on{background:var(--c-seq)}
.alist{display:grid;gap:8px} .aitem{display:flex;gap:10px;align-items:center;font-size:13px}
.aitem .avatar{width:36px;height:36px} .aitem time{color:var(--muted);font-size:12px;min-width:84px}
.tag{display:inline-block;padding:0 7px;border-radius:999px;font-size:11px;font-weight:700}
.tag.late{background:#fef0c7;color:#93370d} .tag.odd{background:#f4ebff;color:#6941c6} .tag.absent{background:var(--unk-bg);color:var(--unk)}
.tag.stranger{background:var(--out-bg);color:var(--out)} .tag.theft{background:var(--out);color:#fff}
@media (prefers-color-scheme:dark){.tag.late{background:#4e1d09;color:#fec84b} .tag.odd{background:#2e1065;color:#d6bbfb}}
.empty{color:var(--muted);font-size:13px;padding:18px 0;text-align:center}
.sys{display:flex;gap:6px;flex-wrap:wrap} .sys span{font-size:11px;padding:1px 7px;border-radius:999px;background:var(--in-bg);color:var(--in)}
.sys span.bad{background:var(--out-bg);color:var(--out)}
"""

DASH_JS = r"""
(() => {
const D = JSON.parse(document.getElementById('dash-data').textContent);
const NS = 'http://www.w3.org/2000/svg';
const css = n => getComputedStyle(document.querySelector('.dash')).getPropertyValue(n).trim();
const tip = document.createElement('div'); tip.className = 'tip'; tip.hidden = true; document.body.append(tip);
function showTip(ev, title, lines) {
  tip.replaceChildren();
  const b = document.createElement('b'); b.textContent = title; tip.append(b);
  for (const l of lines) { const d = document.createElement('div'); d.textContent = l; tip.append(d); }
  tip.hidden = false;
  const x = Math.min(ev.clientX + 14, innerWidth - tip.offsetWidth - 8), y = Math.max(8, ev.clientY - tip.offsetHeight - 10);
  tip.style.left = x + 'px'; tip.style.top = y + 'px';
}
const hideTip = () => { tip.hidden = true; };
function el(tag, attrs, parent) {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs || {})) n.setAttribute(k, v);
  if (parent) parent.append(n); return n;
}
function text(parent, x, y, s, attrs) {
  const t = el('text', Object.assign({x, y, fill: css('--muted') || '#667085', 'font-size': 11}, attrs || {}), parent);
  t.textContent = s; return t;
}
// Bar with 4px rounded data-end, square at the baseline.
function bar(parent, x, y, w, h, fill) {
  if (h <= 0 || w <= 0) return null;
  const r = Math.min(4, w / 2, h);
  return el('path', {d: `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`, fill}, parent);
}
function niceMax(v) { if (v <= 4) return 4; const p = Math.pow(10, Math.floor(Math.log10(v))); for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p; return v; }
function frame(box, h) {
  box.replaceChildren();
  const w = Math.max(280, box.clientWidth);
  const svg = el('svg', {viewBox: `0 0 ${w} ${h}`, role: 'img'}, box);
  return [svg, w];
}
function yAxis(svg, x0, x1, y0, y1, max, ticks = 4) {
  for (let i = 0; i <= ticks; i++) {
    const v = max * i / ticks, y = y1 - (y1 - y0) * i / ticks;
    el('line', {x1: x0, x2: x1, y1: y, y2: y, stroke: css('--grid'), 'stroke-width': 1}, svg);
    text(svg, x0 - 6, y + 4, Number.isInteger(v) ? v : v.toFixed(1), {'text-anchor': 'end'});
  }
}
// Grouped bars per category, optional dashed reference line (same unit, same axis).
function grouped(box, cats, series, opts = {}) {
  const H = 220, [svg, W] = frame(box, H);
  const L = 34, R = 8, T = 10, B = 26, iw = W - L - R, ih = H - T - B;
  const max = niceMax(Math.max(1, ...series.flatMap(s => s.values), ...(opts.line ? opts.line.values : [0])));
  yAxis(svg, L, W - R, T, T + ih, max);
  const step = iw / cats.length, gw = Math.max(2, step - 4), bw = Math.max(1, (gw - 2 * (series.length - 1)) / series.length);
  cats.forEach((c, i) => {
    const gx = L + i * step + 2;
    series.forEach((s, j) => { const v = s.values[i], h = ih * v / max; bar(svg, gx + j * (bw + 2), T + ih - h, bw, h, s.color); });
    if (opts.labelEvery ? i % opts.labelEvery === 0 : true) text(svg, gx + gw / 2, H - 8, c, {'text-anchor': 'middle'});
    const hit = el('rect', {x: L + i * step, y: T, width: step, height: ih, fill: 'transparent'}, svg);
    hit.addEventListener('mousemove', ev => showTip(ev, opts.title ? opts.title(i) : c,
      series.map(s => `${s.name}: ${s.values[i]}`).concat(opts.line ? [`${opts.line.name}: ${opts.line.values[i].toFixed(1)}`] : [])));
    hit.addEventListener('mouseleave', hideTip);
  });
  if (opts.line) {
    const pts = opts.line.values.map((v, i) => `${L + i * step + step / 2},${T + ih - ih * v / max}`).join(' ');
    el('polyline', {points: pts, fill: 'none', stroke: css('--ink2'), 'stroke-width': 2, 'stroke-dasharray': '5 4', 'pointer-events': 'none'}, svg);
  }
}
function stacked(box, cats, series, opts = {}) {
  const H = 220, [svg, W] = frame(box, H);
  const L = 34, R = 8, T = 10, B = 26, iw = W - L - R, ih = H - T - B;
  const totals = cats.map((_, i) => series.reduce((a, s) => a + s.values[i], 0));
  const max = niceMax(Math.max(1, ...totals));
  yAxis(svg, L, W - R, T, T + ih, max);
  const step = iw / cats.length, bw = Math.max(2, step - 2);
  cats.forEach((c, i) => {
    let y = T + ih;
    series.forEach(s => {
      const h = ih * s.values[i] / max;
      if (h > 0) { const top = (s === series.findLast(x => x.values[i] > 0));
        if (top) bar(svg, L + i * step + 1, y - h, bw, h, s.color);
        else el('rect', {x: L + i * step + 1, y: y - h + 1, width: bw, height: Math.max(0, h - 1), fill: s.color}, svg);  // 1px surface gap between segments
        y -= h; }
    });
    if (i % (opts.labelEvery || 1) === 0) text(svg, L + i * step + step / 2, H - 8, c, {'text-anchor': 'middle'});
    const hit = el('rect', {x: L + i * step, y: T, width: step, height: ih, fill: 'transparent'}, svg);
    hit.addEventListener('mousemove', ev => showTip(ev, opts.title ? opts.title(i) : c, series.map(s => `${s.name}: ${s.values[i]}`).concat([`Tổng: ${totals[i]}`])));
    hit.addEventListener('mouseleave', hideTip);
  });
}
function line(box, cats, values, name, opts = {}) {
  const H = 160, [svg, W] = frame(box, H);
  const L = 34, R = 10, T = 10, B = 26, iw = W - L - R, ih = H - T - B;
  const max = niceMax(Math.max(1, ...values));
  yAxis(svg, L, W - R, T, T + ih, max, 4);
  const x = i => L + (cats.length === 1 ? iw / 2 : iw * i / (cats.length - 1)), y = v => T + ih - ih * v / max;
  el('polyline', {points: values.map((v, i) => `${x(i)},${y(v)}`).join(' '), fill: 'none', stroke: css('--c-seq'), 'stroke-width': 2, 'stroke-linejoin': 'round'}, svg);
  const dot = el('circle', {r: 4, fill: css('--c-seq'), stroke: css('--card'), 'stroke-width': 2, visibility: 'hidden'}, svg);
  const cross = el('line', {y1: T, y2: T + ih, stroke: css('--grid'), 'stroke-width': 1, visibility: 'hidden'}, svg);
  cats.forEach((c, i) => { if (i % (opts.labelEvery || 1) === 0) text(svg, x(i), H - 8, c, {'text-anchor': 'middle'}); });
  const hit = el('rect', {x: L, y: T, width: iw, height: ih, fill: 'transparent'}, svg);
  hit.addEventListener('mousemove', ev => {
    const r = svg.getBoundingClientRect(), px = (ev.clientX - r.left) * W / r.width;
    const i = Math.max(0, Math.min(cats.length - 1, Math.round((px - L) / (iw / Math.max(1, cats.length - 1)))));
    dot.setAttribute('cx', x(i)); dot.setAttribute('cy', y(values[i])); dot.setAttribute('visibility', 'visible');
    cross.setAttribute('x1', x(i)); cross.setAttribute('x2', x(i)); cross.setAttribute('visibility', 'visible');
    showTip(ev, opts.title ? opts.title(i) : cats[i], [`${name}: ${values[i]}`]);
  });
  hit.addEventListener('mouseleave', () => { hideTip(); dot.setAttribute('visibility', 'hidden'); cross.setAttribute('visibility', 'hidden'); });
}
function heatmap(box, grid) {
  const days = ['T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'CN'];
  const H = 7 * 24 + 34, [svg, W] = frame(box, H);
  const L = 28, T = 4, cw = (W - L - 4) / 24, ch = 22;
  const max = Math.max(1, ...grid.flat());
  grid.forEach((row, d) => {
    text(svg, L - 6, T + d * (ch + 2) + 15, days[d], {'text-anchor': 'end'});
    row.forEach((v, h) => {
      const pct = v ? 18 + 82 * v / max : 0;
      const r = el('rect', {x: L + h * cw + 1, y: T + d * (ch + 2), width: Math.max(1, cw - 2), height: ch, rx: 3,
        fill: v ? `color-mix(in srgb, ${css('--c-seq')} ${pct}%, transparent)` : css('--grid')}, svg);
      r.addEventListener('mousemove', ev => showTip(ev, `${days[d]}, ${h}:00–${h + 1}:00`, [`${v} lượt (4 tuần qua)`]));
      r.addEventListener('mouseleave', hideTip);
    });
  });
  for (let h = 0; h < 24; h += 3) text(svg, L + h * cw + cw / 2, H - 6, `${h}h`, {'text-anchor': 'middle'});
}
function timeline(box, rows, nowMin) {
  if (!rows.length) { box.innerHTML = '<div class="empty">Chưa có ai trong ngày này.</div>'; return; }
  const rh = 24, T = 6, B = 22, H = T + rows.length * rh + B, [svg, W] = frame(box, H);
  const L = Math.min(150, W * 0.3), iw = W - L - 8, x = m => L + iw * m / 1440;
  for (let h = 0; h <= 24; h += 3) {
    el('line', {x1: x(h * 60), x2: x(h * 60), y1: T, y2: H - B, stroke: css('--grid'), 'stroke-width': 1}, svg);
    text(svg, x(h * 60), H - 6, `${h}h`, {'text-anchor': 'middle'});
  }
  rows.forEach((r, i) => {
    const y = T + i * rh;
    const t = text(svg, L - 8, y + 16, r.name.length > 22 ? r.name.slice(0, 21) + '…' : r.name, {'text-anchor': 'end', fill: r.named ? css('--fg') || '#1d2330' : css('--muted')});
    r.spans.forEach(([a, b]) => {
      const s = el('rect', {x: x(a), y: y + 6, width: Math.max(2, x(b) - x(a)), height: 12, rx: 4,
        fill: `color-mix(in srgb, ${css('--c-out')} 35%, transparent)`, stroke: css('--c-out'), 'stroke-width': 1}, svg);
      const fmt = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
      s.addEventListener('mousemove', ev => showTip(ev, r.name, [`Vắng nhà ${fmt(a)} – ${b >= 1440 ? '24:00' : fmt(b)}`]));
      s.addEventListener('mouseleave', hideTip);
    });
    r.marks.forEach(m => {
      const c = el('circle', {cx: x(m.t), cy: y + 12, r: 5, fill: m.dir === 'in' ? css('--c-in') : m.dir === 'out' ? css('--c-out') : css('--c-unk'),
        stroke: css('--card'), 'stroke-width': 2}, svg);
      const hm = `${String(Math.floor(m.t / 60)).padStart(2, '0')}:${String(m.t % 60).padStart(2, '0')}`;
      c.addEventListener('mousemove', ev => showTip(ev, r.name, [`${m.dir === 'in' ? 'Vào' : m.dir === 'out' ? 'Ra' : 'Không rõ hướng'} lúc ${hm}`]));
      c.addEventListener('mouseleave', hideTip);
    });
    const link = el('a', {href: `/person/${r.pid}`}, svg); link.append(t);
  });
  if (nowMin !== null) el('line', {x1: x(nowMin), x2: x(nowMin), y1: T, y2: H - B, stroke: css('--c-seq'), 'stroke-width': 2, 'stroke-dasharray': '3 3'}, svg);
}
function hbars(box, items) {
  if (!items.length) { box.innerHTML = '<div class="empty">Không có ai ra vào ban đêm trong 7 ngày qua.</div>'; return; }
  const rh = 26, H = items.length * rh + 6, [svg, W] = frame(box, H);
  const L = Math.min(150, W * 0.35), iw = W - L - 40, max = Math.max(...items.map(i => i.n));
  items.forEach((it, i) => {
    const y = i * rh + 4;
    text(svg, L - 8, y + 14, it.name.length > 22 ? it.name.slice(0, 21) + '…' : it.name, {'text-anchor': 'end'});
    const w = Math.max(3, iw * it.n / max);
    el('rect', {x: L, y: y + 3, width: w, height: 14, rx: 4, fill: css('--c-seq')}, svg);
    text(svg, L + w + 6, y + 14, String(it.n), {fill: css('--fg') || '#1d2330'});
  });
}
function share(box, parts) {
  const total = parts.reduce((a, p) => a + p.v, 0);
  if (!total) { box.innerHTML = '<div class="empty">Chưa có dữ liệu.</div>'; return; }
  const H = 30, [svg, W] = frame(box, H);
  let x = 0;
  parts.forEach(p => {
    const w = (W - 2 * (parts.length - 1)) * p.v / total;
    if (w <= 0) return;
    const r = el('rect', {x, y: 4, width: w, height: 22, rx: 4, fill: p.color}, svg);
    r.addEventListener('mousemove', ev => showTip(ev, p.name, [`${p.v} lượt · ${Math.round(100 * p.v / total)}%`]));
    r.addEventListener('mouseleave', hideTip);
    x += w + 2;
  });
}
const hours = [...Array(24).keys()].map(h => String(h));
const dd = s => `${s.slice(8, 10)}/${s.slice(5, 7)}`;
function render() {
  grouped(document.getElementById('c-hourly'), hours,
    [{name: 'Vào', color: css('--c-in'), values: D.hourly.map(h => h.in)}, {name: 'Ra', color: css('--c-out'), values: D.hourly.map(h => h.out)}],
    {labelEvery: 3, title: i => `${i}:00–${i + 1}:00`, line: {name: 'TB 7 ngày (tổng lượt)', values: D.hourly.map(h => h.avg)}});
  heatmap(document.getElementById('c-heat'), D.heatmap);
  stacked(document.getElementById('c-daily'), D.daily.map(d => dd(d.d)),
    [{name: 'Vào', color: css('--c-in'), values: D.daily.map(d => d.in)}, {name: 'Ra', color: css('--c-out'), values: D.daily.map(d => d.out)},
     {name: 'Không rõ', color: css('--c-unk'), values: D.daily.map(d => d.unk)}], {labelEvery: 5});
  line(document.getElementById('c-people'), D.daily.map(d => dd(d.d)), D.daily.map(d => d.people), 'Số người', {labelEvery: 5});
  const now = new Date();
  timeline(document.getElementById('c-timeline'), D.timeline, D.is_today ? now.getHours() * 60 + now.getMinutes() : null);
  hbars(document.getElementById('c-night'), D.night);
  share(document.getElementById('c-cover'), [
    {name: 'Người đã đặt tên', v: D.coverage.named, color: css('--c-in')},
    {name: 'Người lạ / chưa đặt tên', v: D.coverage.strangers, color: css('--c-out')},
    {name: 'Không thấy mặt (chỉ dáng người)', v: D.coverage.faceless, color: css('--c-unk')}]);
  grouped(document.getElementById('c-bikes'), hours,
    [{name: 'Xe vào', color: css('--c-in'), values: D.bike_hourly.map(h => h.in)}, {name: 'Xe ra', color: css('--c-out'), values: D.bike_hourly.map(h => h.out)}],
    {labelEvery: 3, title: i => `${i}:00–${i + 1}:00`});
}
render();
let t; addEventListener('resize', () => { clearTimeout(t); t = setTimeout(render, 150); });
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', render);
if (D.is_today) setTimeout(() => location.reload(), 120000);
})();
"""


def _img(root, path, cls="avatar"):
    if not path:
        return f'<div class="noimg {cls}"></div>'
    return f'<img class="{cls}" src="/img/{root}/{quote(path)}" loading="lazy" alt="">'


def page(q, layout):
    try:
        day = date.fromisoformat(q.get("day") or date.today().isoformat())
    except ValueError:
        day = date.today()
    D = dashboard.build(day)
    k = D["kpi"]
    sysd = D["system"]
    from datetime import datetime
    stale = not sysd["stats_at"] or (datetime.now() - datetime.fromisoformat(sysd["stats_at"])).total_seconds() > 180
    sys_html = "".join(
        f'<span class="{"bad" if stale else ""}">Kênh {ch}</span>' for ch in sorted(sysd["channels"]) or [1, 2, 3]
    ) + f'<span class="{"" if sysd["telegram"] else "bad"}">Telegram</span>'

    def kpi(v, label, cls="", sub=""):
        return f'<div class="kpi {cls}"><b>{v}</b><span>{label}</span>{f"<small>{sub}</small>" if sub else ""}</div>'

    label_day = "hôm nay" if D["is_today"] else day.strftime("%d/%m")
    kpis = "".join([
        kpi(k["people"], f"người {label_day}"),
        kpi(k["in"], "lượt vào", sub=f'{k["unknown"]} lượt chưa rõ hướng' if k["unknown"] else ""),
        kpi(k["out"], "lượt ra"),
        kpi(k["home"], "đang ở nhà (ước tính)", sub="lượt gần nhất trong 48 giờ là 'vào'"),
        kpi(k["strangers24"], "người lạ 24 giờ", "warn" if k["strangers24"] else ""),
        kpi(k["suspects24"], "nghi vấn 24 giờ", "warn" if k["suspects24"] else ""),
        kpi(f'{k["named_total"]}/{k["people_total"]}', "người đã đặt tên", sub="gộp & đặt tên để thống kê chuẩn"),
        f'<div class="kpi"><div class="sys">{sys_html}</div><span>hệ thống · cập nhật {e((sysd["stats_at"] or "–")[11:16])}</span></div>',
    ])

    habits_rows = "".join(
        f"""<tr><td><a class="who{'' if h['named'] else ' unnamed'}" href="/person/{h['pid']}">{_img('people', h['cover'])}<span>{e(h['name'])}</span></a></td>
<td>{e(h['apartment'] or '')}</td><td class="n">{h['out'] or '–'}</td><td class="n">{h['in'] or '–'}</td>
<td><span class="strip7" title="7 ngày gần nhất">{''.join(f'<i class="{"on" if s else ""}"></i>' for s in h['strip'])}</span> <span class="muted">{h['days7']}/7</span></td>
<td class="muted">{h['last'][11:16]} {h['last'][8:10]}/{h['last'][5:7]}</td></tr>"""
        for h in D["habits"]
    )
    tags = {"late": "Chưa về", "odd": "Giờ lạ", "absent": "Vắng lâu"}
    anomalies = "".join(
        f'<div class="aitem"><span class="tag {a["kind"]}">{tags[a["kind"]]}</span><a href="/person/{a["pid"]}">{e(a["name"])}</a>'
        f'<span class="muted">{e(a["text"])}</span></div>' for a in D["anomalies"]
    )
    security = "".join(
        f"""<div class="aitem"><time>{s['time'][11:16]} {s['time'][8:10]}/{s['time'][5:7]}</time>{_img('people', s['cover'])}
<span class="tag {s['kind']}">{'Người lạ' if s['kind'] == 'stranger' else 'Nghi vấn'}</span>
{f'<a href="/person/{s["pid"]}">{e(s["name"])}</a>' if s['pid'] else f'<a href="/suspects">{e(s["name"])}</a>'}
<span class="muted">{e(s['text'])}</span></div>""" for s in D["security"]
    )
    no_owner = "".join(f'<div class="aitem"><a class="plate" href="/vehicles?q={quote(p["text"])}"><b>{e(p["pretty"])}</b></a>'
                       f'<span class="muted">{p["n"]} lần · gần nhất {e(p["last"][11:16])} {e(p["last"][8:10])}/{e(p["last"][5:7])}</span></div>'
                       for p in D["no_owner"])
    stale_b = "".join(f'<div class="aitem"><a class="plate" href="/vehicles?q={quote(p["text"])}"><b>{e(p["pretty"])}</b></a>'
                      f'<span class="muted">chủ: <a href="/person/{p["pid"]}">{e(p["owner"])}</a> · thấy lần cuối {e(p["last"])}</span></div>'
                      for p in D["stale"])
    prev, nxt = (day - timedelta(days=1)).isoformat(), (day + timedelta(days=1)).isoformat()
    data = json.dumps(D, ensure_ascii=False).replace("</", "<\\/")
    leg_io = '<div class="legend"><span><i style="background:var(--c-in)"></i>Vào</span><span><i style="background:var(--c-out)"></i>Ra</span>'
    body = f"""<div class="dash"><div class="row" style="justify-content:space-between">
<h1>Tổng quan {'hôm nay' if D['is_today'] else ''} {day:%d/%m/%Y}</h1>
<form class="row" method="get"><a class="btn" href="/dashboard?day={prev}">‹</a><input type="date" name="day" value="{day}" onchange="this.form.submit()">
<a class="btn" href="/dashboard?day={nxt}">›</a></form></div>
<div class="kpis">{kpis}</div>

<h2 class="sect">Nhịp ra vào của toà nhà</h2>
<div class="dgrid">
<div class="panel"><h3>Vào / ra theo giờ</h3><div class="sub">{label_day}, so với trung bình 7 ngày trước</div>
<div class="chart" id="c-hourly"></div>{leg_io}<span><i class="line"></i>TB 7 ngày (tổng lượt)</span></div></div>
<div class="panel"><h3>Giờ đông người trong tuần</h3><div class="sub">Số lượt theo thứ × giờ, 4 tuần qua — ô càng đậm càng đông</div>
<div class="chart" id="c-heat"></div></div>
<div class="panel"><h3>Lượt ra vào mỗi ngày</h3><div class="sub">30 ngày đến {day:%d/%m}</div>
<div class="chart" id="c-daily"></div>{leg_io}<span><i style="background:var(--c-unk)"></i>Không rõ hướng</span></div></div>
<div class="panel"><h3>Số người mỗi ngày</h3><div class="sub">Số người khác nhau xuất hiện, 30 ngày</div>
<div class="chart" id="c-people"></div></div>
</div>

<h2 class="sect">Thói quen từng người</h2>
<div class="dgrid">
<div class="panel wide"><h3>Ai ra / vào lúc nào trong ngày</h3>
<div class="sub">Mỗi hàng một người: chấm <b style="color:var(--c-in)">xanh</b> = vào, chấm <b style="color:var(--c-out)">cam</b> = ra, vệt cam nhạt = khoảng vắng nhà; vạch xanh dương = bây giờ</div>
<div class="chart" id="c-timeline"></div></div>
<div class="panel wide"><h3>Lịch sinh hoạt (14 ngày)</h3>
<div class="sub">Giờ đi = trung vị lần ra đầu tiên mỗi ngày · Giờ về = trung vị lần vào cuối cùng mỗi ngày</div>
<div class="tablewrap"><table class="htable"><tr><th>Người</th><th>Căn hộ</th><th>Giờ đi</th><th>Giờ về</th><th>7 ngày qua</th><th>Gần nhất</th></tr>
{habits_rows or '<tr><td colspan=6 class="empty">Chưa có dữ liệu.</td></tr>'}</table></div></div>
</div>

<h2 class="sect">Bất thường &amp; an ninh</h2>
<div class="dgrid">
<div class="panel"><h3>Khác thói quen</h3><div class="sub">So với chính người đó trong 14 ngày (cần ≥ 3 ngày dữ liệu)</div>
<div class="alist">{anomalies or '<div class="empty">Không có gì bất thường.</div>'}</div></div>
<div class="panel"><h3>Người lạ &amp; nghi vấn (7 ngày)</h3><div class="sub"><a href="/strangers">Người lạ</a> · <a href="/suspects">Nghi vấn</a></div>
<div class="alist">{security or '<div class="empty">Không có.</div>'}</div></div>
<div class="panel"><h3>Hoạt động ban đêm (23h–5h)</h3><div class="sub">Số lượt trong 7 ngày qua</div><div class="chart" id="c-night"></div></div>
<div class="panel"><h3>Độ phủ nhận diện (7 ngày)</h3><div class="sub">Bao nhiêu lượt đã biết là ai — gộp và đặt tên để tăng phần xanh</div>
<div class="chart" id="c-cover"></div>
<div class="legend"><span><i style="background:var(--c-in)"></i>Đã đặt tên {D['coverage']['named']}</span>
<span><i style="background:var(--c-out)"></i>Chưa đặt tên {D['coverage']['strangers']}</span>
<span><i style="background:var(--c-unk)"></i>Không thấy mặt {D['coverage']['faceless']}</span></div></div>
</div>

<h2 class="sect">Xe máy</h2>
<div class="dgrid">
<div class="panel wide"><h3>Xe vào / ra theo giờ</h3><div class="sub">{label_day} — người dắt hoặc chạy xe qua camera (theo dõi dáng người + xe)</div>
<div class="chart" id="c-bikes"></div><div class="legend"><span><i style="background:var(--c-in)"></i>Xe vào</span><span><i style="background:var(--c-out)"></i>Xe ra</span></div></div>
<div class="panel"><h3>Xe chưa rõ chủ</h3><div class="sub">Biển đọc được ≥ 2 lần nhưng chưa xác định chủ</div>
<div class="alist">{no_owner or '<div class="empty">Không có.</div>'}</div></div>
<div class="panel"><h3>Xe lâu không thấy</h3><div class="sub">Có chủ nhưng không xuất hiện ≥ 7 ngày</div>
<div class="alist">{stale_b or '<div class="empty">Không có.</div>'}</div></div>
</div>
<p class="muted" style="margin-top:16px">Dữ liệu tính trực tiếp từ hệ thống, trang tự làm mới mỗi 2 phút. Rê chuột (hoặc chạm) lên biểu đồ để xem số liệu.</p>
</div>
<script type="application/json" id="dash-data">{data}</script><script>{DASH_JS}</script>"""
    return layout("Tổng quan", f"<style>{DASH_CSS}</style>" + body, "/dashboard")
