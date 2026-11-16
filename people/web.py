"""Server-rendered pages for the PeopleMonitor web UI (Vietnamese)."""
import html
import json
import os
import time
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta
from urllib.parse import quote

import numpy as np

import db
import identity
import lockwatch
import strangers
import casing
import theft
import vehicles
from plates import pretty

VISIT_GAP = timedelta(minutes=3)  # events of one person closer than this are one visit


def _pairs(var):
    """"10=a;11=b" -> {10: "a", 11: "b"} (CHANNEL_URLS, CHANNEL_NAMES)."""
    out = {}
    for p in os.environ.get(var, "").split(";"):
        k, _, v = p.partition("=")
        if k.strip().isdigit() and v.strip():
            out[int(k)] = v.strip()
    return out


def active_channels():
    chans = [int(c) for c in os.environ.get("CHANNELS", "1,2,3").split(",") if c.strip().isdigit()]
    return chans + [c for c in _pairs("CHANNEL_URLS") if c not in chans]


# Readable names for channels, e.g. CHANNEL_NAMES=10=Phòng ngủ;11=Cửa nhà vệ sinh
CHANNEL_NAMES = _pairs("CHANNEL_NAMES")
CHANNELS = tuple(active_channels())


def ch_name(ch):
    return CHANNEL_NAMES.get(ch, f"Kênh {ch}")
PERIODS = {"day": "Ngày", "week": "Tuần", "month": "Tháng", "year": "Năm"}
DIR_LABEL = {"in": "Vào", "out": "Ra", None: "Không rõ"}

e = html.escape


# ---------------------------------------------------------------- helpers

def img(root, path, cls="", alt=""):
    if not path:
        return f'<div class="noimg {cls}">không còn ảnh</div>'
    return f'<img class="{cls}" src="/img/{root}/{quote(path)}" loading="lazy" alt="{e(alt)}">'


def pickable(face, root, path):
    """Image with a checkbox that belongs to the "fdel" (delete photos) form."""
    return (f'<label class="pickimg">{img(root, path)}'
            f'<input type="checkbox" name="faces" value="{face["id"]}" form="fdel" aria-label="Chọn ảnh"></label>')


def cover(pid):
    r = db.conn().execute(
        "SELECT ref_path FROM faces WHERE person_id=? AND ref_path IS NOT NULL ORDER BY quality DESC LIMIT 1", (pid,)
    ).fetchone()
    return r["ref_path"] if r else None


def cover_img(pid, cls):
    """Best capture of the person, else a photo uploaded for them."""
    if path := cover(pid):
        return img("people", path, cls)
    r = db.conn().execute("SELECT upload FROM faces WHERE person_id=? AND upload IS NOT NULL LIMIT 1", (pid,)).fetchone()
    return img("uploads", r["upload"] if r else None, cls)


def chan_label(channels):
    """'Kênh 1, Kênh 2', or nothing when there is only one camera to tell apart."""
    if len(active_channels()) < 2:
        return ""
    return ", ".join(ch_name(ch) for ch in sorted(set(channels)))


def directions_set():
    """Has any camera been told which way is in? Without it every pass has no direction."""
    return any(db.get_setting(f"ch{ch}_toward") in ("in", "out") for ch in active_channels())


def person_link(p, with_cover=True):
    pic = cover_img(p["id"], "avatar") if with_cover else ""
    unnamed = "" if p["name"] else " unnamed"
    return f'<a class="who{unnamed}" href="/person/{p["id"]}">{pic}<span>{e(db.display_name(p))}</span></a>'


def badge(direction):
    if direction is None:
        return ""  # no direction set for the camera: a "Không rõ" label tells nothing
    cls = {"in": "in", "out": "out"}.get(direction, "unk")
    return f'<span class="badge {cls}">{DIR_LABEL.get(direction, "Không rõ")}</span>'


def fmt_time(iso):
    return iso[11:16] if iso else ""


def period_key(day_iso, period):
    d = date.fromisoformat(day_iso[:10])
    if period == "day":
        return d.isoformat()
    if period == "week":
        y, w, _ = d.isocalendar()
        return f"{y}-W{w:02d}"
    if period == "month":
        return d.strftime("%Y-%m")
    return str(d.year)


def period_label(key, period):
    if period == "day":
        d = date.fromisoformat(key)
        return f"{['T2','T3','T4','T5','T6','T7','CN'][d.weekday()]} {d:%d/%m/%Y}"
    if period == "week":
        y, w = key.split("-W")
        start = date.fromisocalendar(int(y), int(w), 1)
        return f"Tuần {int(w)} ({start:%d/%m}–{start + timedelta(days=6):%d/%m/%Y})"
    if period == "month":
        y, m = key.split("-")
        return f"Tháng {int(m)}/{y}"
    return f"Năm {key}"


def period_range(period, anchor: date):
    """[start, end) dates of the period containing anchor."""
    if period == "day":
        return anchor, anchor + timedelta(days=1)
    if period == "week":
        start = anchor - timedelta(days=anchor.weekday())
        return start, start + timedelta(days=7)
    if period == "month":
        start = anchor.replace(day=1)
        return start, (start + timedelta(days=32)).replace(day=1)
    start = anchor.replace(month=1, day=1)
    return start, start.replace(year=start.year + 1)


def visits(events):
    """Group a person's events (sorted by start) into visits across cameras."""
    out = []
    for ev in events:
        t = datetime.fromisoformat(ev["start"])
        if out and out[-1]["person_id"] == ev["person_id"] and t - out[-1]["_end"] <= VISIT_GAP:
            v = out[-1]
            v["events"].append(ev)
            v["_end"] = max(v["_end"], datetime.fromisoformat(ev["end"]))
            v["end"] = v["_end"].isoformat(timespec="seconds")
        else:
            out.append({"person_id": ev["person_id"], "start": ev["start"], "end": ev["end"],
                        "_end": datetime.fromisoformat(ev["end"]), "events": [ev]})
    for v in out:
        dirs = [x["direction"] for x in v["events"] if x["direction"]]
        v["direction"] = Counter(dirs).most_common(1)[0][0] if dirs else None
    return out


def load_visits(start_iso, end_iso, person_id=None):
    q = "SELECT * FROM events WHERE start>=? AND start<?"
    args = [start_iso, end_iso]
    if person_id:
        q += " AND person_id=?"
        args.append(person_id)
    rows = db.conn().execute(q + " ORDER BY person_id, start", args).fetchall()
    return visits(rows)


def people_by_id(ids):
    if not ids:
        return {}
    marks = ",".join("?" * len(ids))
    return {r["id"]: r for r in db.conn().execute(f"SELECT * FROM people WHERE id IN ({marks})", list(ids))}


def event_faces(event_id, limit=3):
    return db.conn().execute(
        "SELECT * FROM faces WHERE event_id=? ORDER BY quality DESC LIMIT ?", (event_id, limit)
    ).fetchall()


def event_plates(event_id):
    return db.conn().execute("SELECT * FROM plates WHERE event_id=? AND parked=0", (event_id,)).fetchall()


def plate_crop(text):
    r = db.conn().execute("SELECT crop FROM plates WHERE text=? ORDER BY conf DESC LIMIT 1", (text,)).fetchone()
    return r["crop"] if r else None


def plate_chip(p):
    text = pretty(p["text"]) or "?"
    return f'<a class="plate" href="/vehicles?q={quote(p["text"] or "")}">{img("plates", p["crop"], "platepic")}<b>{e(text)}</b></a>'


# ---------------------------------------------------------------- layout

CSS = """
:root{--bg:#f5f6f8;--card:#fff;--fg:#1d2330;--muted:#667085;--line:#e4e7ec;--accent:#2563eb;
--in:#067647;--in-bg:#dcfae6;--out:#b42318;--out-bg:#fee4e2;--unk:#475467;--unk-bg:#eaecf0}
@media (prefers-color-scheme:dark){:root{--bg:#0f1216;--card:#181d24;--fg:#e6e9ef;--muted:#98a2b3;--line:#2a313b;
--accent:#60a5fa;--in:#75e0a7;--in-bg:#053321;--out:#fda29b;--out-bg:#55160c;--unk:#cfd4dc;--unk-bg:#2a313b}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 system-ui,-apple-system,sans-serif}
a{color:var(--accent);text-decoration:none}
nav{position:sticky;top:0;z-index:5;background:var(--card);border-bottom:1px solid var(--line);
display:flex;gap:4px;padding:8px 16px;overflow-x:auto;align-items:center}
nav a{padding:6px 10px;border-radius:8px;color:var(--fg);white-space:nowrap}
nav a.on{background:var(--accent);color:#fff}
nav .sp{flex:1} nav .out{color:var(--muted)}
main{max-width:1100px;margin:0 auto;padding:16px}
h1{font-size:20px;margin:4px 0 12px} h2{font-size:16px;margin:20px 0 8px}
.muted{color:var(--muted)} .row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px;margin-bottom:12px}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:8px;margin-bottom:12px}
.stat{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:10px 12px}
.stat b{display:block;font-size:22px} .stat span{color:var(--muted);font-size:12px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px}
.pcard{background:var(--card);border:1px solid var(--line);border-radius:12px;overflow:hidden;color:var(--fg)}
.pcard img,.pcard .noimg{width:100%;aspect-ratio:1;object-fit:cover;display:block}
.pcard div{padding:8px 10px} .pcard b{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.unnamed b,.unnamed span{color:var(--muted);font-style:italic}
.who{display:inline-flex;align-items:center;gap:8px;color:var(--fg);font-weight:600}
.avatar{width:40px;height:40px;border-radius:50%;object-fit:cover}
.noimg{display:grid;place-items:center;background:var(--line);color:var(--muted);font-size:11px;min-height:40px;border-radius:8px}
.noimg.avatar{border-radius:50%}
.thumbs{display:flex;gap:6px;overflow-x:auto} .thumbs img,.thumbs .noimg{height:88px;border-radius:8px}
.ctx{height:88px;border-radius:8px}
.badge{display:inline-block;white-space:nowrap;padding:1px 8px;border-radius:999px;font-size:12px;font-weight:600}
.badge.in{color:var(--in);background:var(--in-bg)} .badge.out{color:var(--out);background:var(--out-bg)}
.badge.unk{color:var(--unk);background:var(--unk-bg)}
.visit{display:grid;grid-template-columns:64px 1fr;gap:10px;padding:10px 0;border-top:1px solid var(--line)}
.visit:first-child{border-top:0} .visit time{font-weight:700;font-size:15px}
.plate{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--line);border-radius:8px;padding:2px 8px 2px 2px;color:var(--fg)}
.platepic{height:36px;border-radius:6px}
table{width:100%;border-collapse:collapse;background:var(--card)} th,td{padding:8px;border-bottom:1px solid var(--line);text-align:left;vertical-align:middle}
th{font-size:12px;color:var(--muted);font-weight:600} td.n{text-align:right;font-variant-numeric:tabular-nums}
.tablewrap{overflow-x:auto;border:1px solid var(--line);border-radius:12px}
form.inline{display:inline}
input,select,textarea{font:inherit;color:var(--fg);background:var(--card);border:1px solid var(--line);border-radius:8px;padding:7px 9px}
textarea{width:100%;min-height:60px}
label{display:block;font-size:12px;color:var(--muted);margin:8px 0 2px}
.fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:0 12px}
.fields input{width:100%}
button,.btn{font:inherit;border:1px solid var(--line);background:var(--card);color:var(--fg);border-radius:8px;padding:7px 12px;cursor:pointer}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff;font-weight:600}
button.danger{color:var(--out)} button.small{padding:3px 8px;font-size:12px}
.bar{height:8px;border-radius:4px;background:var(--accent);min-width:2px}
.flash{background:var(--in-bg);color:var(--in);padding:8px 12px;border-radius:8px;margin-bottom:12px}
.head{display:flex;gap:16px;align-items:flex-start;flex-wrap:wrap}
.head .big{width:120px;height:120px;border-radius:16px;object-fit:cover}
.plist{display:grid;gap:10px}
main img{cursor:zoom-in}
.lb-hint{text-align:center;font-size:12px;color:rgba(255,255,255,.6);padding-bottom:4px}
.lb{position:fixed;inset:0;z-index:50;background:rgba(10,12,16,.92);display:flex;flex-direction:column;color:#fff}
.lb[hidden]{display:none}
.lb-top{display:flex;gap:8px;align-items:center;padding:10px 12px;font-size:13px}
.lb-top button,.lb-actions button{background:rgba(255,255,255,.12);color:#fff;border:1px solid rgba(255,255,255,.25);min-width:36px}
.lb-top #lb-pct{min-width:48px;text-align:center;font-variant-numeric:tabular-nums}
.lb-stage{flex:1;position:relative;overflow:hidden;display:grid;place-items:center;touch-action:none}
.lb-stage img{max-width:none;max-height:none;transform-origin:center;cursor:grab;user-select:none;-webkit-user-drag:none;image-rendering:auto;border-radius:4px}
.lb-stage img:active{cursor:grabbing}
.lb-nav{position:absolute;top:50%;transform:translateY(-50%);z-index:2;width:44px;height:64px;font-size:30px;line-height:1;
background:rgba(255,255,255,.12);color:#fff;border:0;border-radius:10px}
#lb-prev{left:8px} #lb-next{right:8px}
.lb-actions{display:flex;gap:8px;justify-content:center;flex-wrap:wrap;padding:12px}
.lb-actions button.primary{background:var(--accent);border-color:var(--accent)} .lb-actions button.danger{background:#b42318;border-color:#b42318}
.lockimg{width:160px;border-radius:8px} .scene{max-width:100%;border-radius:8px}
.strip{display:flex;height:28px;border-radius:6px;overflow:hidden;border:1px solid var(--line)} .strip i{flex:1;min-width:1px}
.lgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:10px}
.ltile{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:8px;display:grid;gap:6px}
.ltile img{width:100%;border-radius:6px} .ltile .row{gap:4px}
.pickimg{position:relative;display:inline-block;flex:none}
.fgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(84px,1fr));gap:6px}
.ftile img{width:100%;aspect-ratio:1;object-fit:cover;border-radius:8px;display:block}
.ftile span{position:absolute;right:4px;bottom:4px;font-size:11px;font-weight:700;color:#fff;background:rgba(0,0,0,.55);padding:0 5px;border-radius:6px}
.pickimg>input{position:absolute;top:4px;left:4px;width:18px;height:18px;margin:0}
.pickimg:has(input:checked) img{outline:3px solid var(--out);outline-offset:-3px;opacity:.6}
.pick{display:flex;gap:8px;align-items:center} .pick>input{width:20px;height:20px;flex:none} .pick>.prow{flex:1;min-width:0}
.bulkbar{position:fixed;left:0;right:0;bottom:0;z-index:6;display:flex;gap:8px;align-items:center;padding:10px 16px;
background:var(--card);border-top:1px solid var(--line);box-shadow:0 -4px 16px rgba(0,0,0,.08)}
.bulkbar:not(.active) button{opacity:.5} button:disabled{cursor:not-allowed}
.ghead{margin-top:8px;font-weight:600;color:var(--muted)}
dialog{border:1px solid var(--line);border-radius:12px;background:var(--card);color:var(--fg);max-width:360px;width:calc(100% - 32px)}
dialog::backdrop{background:rgba(0,0,0,.4)} .choice{display:flex;gap:8px;align-items:center;padding:6px 0;color:var(--fg);font-size:14px}
.group{display:flex;gap:10px;flex-wrap:wrap} .member{display:flex;gap:8px;align-items:center;border:1px solid var(--line);border-radius:10px;padding:6px 10px 6px 6px}
.member img,.member .noimg{width:64px;height:64px;border-radius:8px;object-fit:cover}
.tchip{display:inline-block;margin:2px 4px 2px 0;padding:1px 8px;border-radius:6px;font-weight:600;font-variant-numeric:tabular-nums;cursor:default}
.tchip.in{color:var(--in);background:var(--in-bg)} .tchip.out{color:var(--out);background:var(--out-bg)} .tchip.unk{color:var(--unk);background:var(--unk-bg)}
.prow{display:flex;gap:12px;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:10px;color:var(--fg)}
.pcover{width:96px;height:96px;border-radius:10px;object-fit:cover;flex:none}
.prow .noimg.pcover{width:96px;height:96px}
.pinfo{min-width:0;display:grid;gap:4px} .pname{font-size:15px}
.thumbs.small img{height:48px;width:48px;object-fit:cover;border-radius:6px}
.flag{display:inline-block;padding:0 7px;border-radius:999px;font-size:11px;font-weight:700}
.flag.new{color:var(--accent);background:color-mix(in srgb,var(--accent) 15%,transparent)}
.flag.night{color:#6941c6;background:#f4ebff} .flag.stranger{color:#fff;background:var(--out)} .flag.linger{color:var(--out);background:var(--out-bg)}
@media (prefers-color-scheme:dark){.flag.night{color:#d6bbfb;background:#2e1065}}
@media (max-width:600px){main{padding:12px} .thumbs img,.thumbs .noimg,.ctx{height:72px}}
"""

NAV = [("/home", "Người cần quan sát"), ("/dashboard", "Tổng quan"), ("/", "Hôm nay"), ("/attendance", "Đến / về"), ("/live", "Trực tiếp"), ("/watch", "Theo dõi riêng"), ("/people", "Người"), ("/strangers", "Người lạ"), ("/suspects", "Nghi vấn"), ("/casing", "Nghi trộm"), ("/stats", "Thống kê"), ("/vehicles", "Xe"), ("/door", "Cửa"), ("/settings", "Cài đặt")]


LIGHTBOX_HTML = """<div id="lb" class="lb" hidden role="dialog" aria-modal="true" aria-label="Xem ảnh">
<div class="lb-top"><span id="lb-info"></span><span style="flex:1"></span>
<button type="button" data-z="-1" aria-label="Thu nhỏ">−</button><span id="lb-pct">100%</span>
<button type="button" data-z="1" aria-label="Phóng to">+</button>
<button type="button" id="lb-fit">Vừa khung</button><button type="button" id="lb-x" aria-label="Đóng">✕</button></div>
<div class="lb-hint">Kéo chuột để di chuyển · lăn chuột hoặc + / − để phóng to · ‹ › đổi ảnh · Esc đóng</div>
<div id="lb-stage" class="lb-stage"><button type="button" class="lb-nav" id="lb-prev" aria-label="Ảnh trước">‹</button>
<img id="lb-img" alt=""><button type="button" class="lb-nav" id="lb-next" aria-label="Ảnh sau">›</button></div>
<div id="lb-actions" class="lb-actions"></div></div>"""

LIGHTBOX_JS = """
(() => {
  const lb = document.getElementById('lb'), im = document.getElementById('lb-img'), stage = document.getElementById('lb-stage');
  const acts = document.getElementById('lb-actions'), info = document.getElementById('lb-info'), pct = document.getElementById('lb-pct');
  // Every photo opens here; links around photos (person cards, avatars, plates)
  // still work from their text.
  const eligible = () => [...document.querySelectorAll('main img')].filter(i => i.src);
  let list = [], idx = 0, z = 1, fit = 1, tx = 0, ty = 0;
  const apply = () => { im.style.transform = `translate(${tx}px,${ty}px) scale(${z})`; pct.textContent = Math.round(z * 100) + '%'; };
  function fitImage() {
    const r = stage.getBoundingClientRect();
    fit = Math.min((r.width - 80) / im.naturalWidth, (r.height - 20) / im.naturalHeight);
    z = fit; tx = ty = 0; apply();
  }
  function zoom(f, cx, cy) {
    const nz = Math.min(Math.max(z * f, fit * 0.5, 0.1), 12);
    if (cx !== undefined) {  // keep the point under the cursor still
      const r = stage.getBoundingClientRect(), ox = cx - r.left - r.width / 2, oy = cy - r.top - r.height / 2;
      tx = ox - (ox - tx) * nz / z; ty = oy - (oy - ty) * nz / z;
    }
    z = nz; apply();
  }
  function actions(src) {
    acts.innerHTML = '';
    const box = src.closest('label')?.querySelector('input[type=checkbox]');
    if (box) {
      const b = document.createElement('button'); b.type = 'button';
      const sync = () => { b.textContent = box.checked ? '✓ Đã chọn — bấm để bỏ' : 'Chọn ảnh này'; b.className = box.checked ? 'danger' : 'primary'; };
      b.onclick = () => { box.checked = !box.checked; box.dispatchEvent(new Event('change', {bubbles: true})); sync(); };
      sync(); acts.append(b);
    }
    const form = src.closest('form.ltile');
    if (form) form.querySelectorAll('button[name=label]').forEach(orig => {
      const b = orig.cloneNode(true); b.type = 'button';
      b.onclick = () => form.requestSubmit(orig);
      acts.append(b);
    });
    const cap = src.closest('figure, .ltile, .visit, .plate, .card')?.querySelector('figcaption, .muted');
    info.textContent = `${idx + 1}/${list.length}` + (cap ? ' · ' + cap.textContent.trim().slice(0, 80) : '');
  }
  function show(i) {
    idx = (i + list.length) % list.length;
    const src = list[idx];
    im.onload = fitImage; im.src = src.src;
    if (im.complete && im.naturalWidth) fitImage();
    actions(src);
  }
  function open(src) {
    list = eligible(); idx = Math.max(0, list.indexOf(src));
    lb.hidden = false; document.body.style.overflow = 'hidden'; show(idx);
  }
  function close() { lb.hidden = true; document.body.style.overflow = ''; im.removeAttribute('src'); }
  document.addEventListener('click', ev => {
    const i = ev.target.closest('main img');
    if (!i || !eligible().includes(i)) return;
    ev.preventDefault(); ev.stopPropagation(); open(i);
  }, true);
  lb.querySelectorAll('[data-z]').forEach(b => b.onclick = () => zoom(b.dataset.z > 0 ? 1.25 : 0.8));
  document.getElementById('lb-fit').onclick = fitImage;
  document.getElementById('lb-x').onclick = close;
  document.getElementById('lb-prev').onclick = () => show(idx - 1);
  document.getElementById('lb-next').onclick = () => show(idx + 1);
  stage.addEventListener('click', ev => { if (ev.target === stage) close(); });
  stage.addEventListener('wheel', ev => { ev.preventDefault(); zoom(ev.deltaY < 0 ? 1.15 : 0.87, ev.clientX, ev.clientY); }, {passive: false});
  im.addEventListener('dblclick', ev => z > fit * 1.05 ? fitImage() : zoom(2.5, ev.clientX, ev.clientY));
  // Drag to pan; two-finger pinch to zoom.
  const pts = new Map(); let last = null, pinch = null;
  im.addEventListener('pointerdown', ev => { im.setPointerCapture(ev.pointerId); pts.set(ev.pointerId, ev); last = ev; ev.preventDefault(); });
  im.addEventListener('pointermove', ev => {
    if (!pts.has(ev.pointerId)) return;
    pts.set(ev.pointerId, ev);
    if (pts.size === 2) {
      const [a, b] = [...pts.values()], d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      if (pinch) zoom(d / pinch, (a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2);
      pinch = d;
    } else if (last) { tx += ev.clientX - last.clientX; ty += ev.clientY - last.clientY; apply(); last = ev; }
  });
  const up = ev => { pts.delete(ev.pointerId); pinch = null; last = pts.size ? [...pts.values()][0] : null; };
  im.addEventListener('pointerup', up); im.addEventListener('pointercancel', up);
  document.addEventListener('keydown', ev => {
    if (lb.hidden) return;
    if (ev.key === 'Escape') close();
    else if (ev.key === 'ArrowLeft') show(idx - 1);
    else if (ev.key === 'ArrowRight') show(idx + 1);
    else if (ev.key === '+' || ev.key === '=') zoom(1.25);
    else if (ev.key === '-') zoom(0.8);
    else if (ev.key === '0') fitImage();
  });
  window.addEventListener('resize', () => { if (!lb.hidden) fitImage(); });
})();
"""


def layout(title, body, active="/", logout=False):
    # NAV_PAGES trims the menu for a deployment, e.g. the office has no plates, door or theft pages.
    keep = os.environ.get("NAV_PAGES", "").split(",")
    links = "".join(f'<a href="{href}" class="{"on" if href == active else ""}">{label}</a>'
                    for href, label in NAV if keep == [""] or href in keep)
    # UniveralMonitor: the parrot's own app lives at the root of the same site (BIRD_WEB, e.g. "/").
    bird = os.environ.get("BIRD_WEB", "")
    if bird:
        links = f'<a data-bird href="{bird}">🦜 Vẹt</a>' + links  # data-bird: not rewritten under /u
    out = '<span class="sp"></span><a class="out" href="/logout">Đăng xuất</a>' if logout else ""
    return f"""<!doctype html><html lang="vi"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>{e(title)} · {os.environ.get("APP_NAME", "PeopleMonitor")}</title>
<meta name="apple-mobile-web-app-capable" content="yes"><link rel="manifest" href="/manifest.webmanifest"><link rel="icon" href="/favicon.svg">
<style>{CSS}</style></head><body><nav>{links}{out}</nav><main>{body}</main>{LIGHTBOX_HTML}<script>{LIGHTBOX_JS}</script></body></html>"""


# ---------------------------------------------------------------- pages

def page_today(q):
    day = q.get("day") or date.today().isoformat()
    d = date.fromisoformat(day)
    vs = load_visits(day, (d + timedelta(days=1)).isoformat())
    vs.sort(key=lambda v: v["start"], reverse=True)
    ppl = people_by_id({v["person_id"] for v in vs})
    n_in = sum(v["direction"] == "in" for v in vs)
    n_out = sum(v["direction"] == "out" for v in vs)
    prev, nxt = (d - timedelta(days=1)).isoformat(), (d + timedelta(days=1)).isoformat()
    rows = []
    for v in vs:
        p = ppl.get(v["person_id"])
        if not p:
            continue
        evs = v["events"]
        faces = [f for ev in evs for f in event_faces(ev["id"], 2)][:4]
        thumbs = "".join(img("captures", f["path"]) for f in faces)
        ctx = next((ev["context"] for ev in evs if ev["context"]), None)
        ctx_html = img("captures", ctx, "ctx") if ctx else ""
        chans = chan_label(ev["channel"] for ev in evs)
        plates = "".join(plate_chip(pl) for ev in evs for pl in event_plates(ev["id"]))
        rows.append(f"""<div class="visit"><div><time>{fmt_time(v['start'])}</time><div>{badge(v['direction'])}</div></div>
<div><div class="row">{person_link(p)}<span class="muted">{" · ".join(e(x) for x in (p['apartment'], chans) if x)}</span></div>
<div class="thumbs" style="margin-top:6px">{thumbs}{ctx_html}</div><div class="row" style="margin-top:6px">{plates}</div></div></div>""")
    body = f"""<div class="row" style="justify-content:space-between"><h1>Ra vào ngày {d:%d/%m/%Y}</h1>
<form class="row" method="get"><a class="btn" href="/?day={prev}">‹</a><input type="date" name="day" value="{day}" onchange="this.form.submit()">
<a class="btn" href="/?day={nxt}">›</a></form></div>
<div class="stats"><div class="stat"><b>{len(ppl)}</b><span>người</span></div><div class="stat"><b>{len(vs)}</b><span>lượt</span></div>
{f'<div class="stat"><b>{n_in}</b><span>lượt vào</span></div><div class="stat"><b>{n_out}</b><span>lượt ra</span></div>' if directions_set() else ''}</div>
<div class="card">{''.join(rows) or '<p class="muted">Chưa có lượt nào.</p>'}</div>
<p class="muted">Lượt = các lần một người xuất hiện trên camera cách nhau dưới {int(VISIT_GAP.total_seconds() // 60)} phút.</p>"""
    return layout("Hôm nay", body, "/")


NEW_HOURS = 48
NIGHT = ("23:00", "05:00")
LINGER = timedelta(minutes=5)


def flag_kinds():
    """PERSON_FLAGS picks the badges: the office drops "linger", everyone sits in view all day."""
    return os.environ.get("PERSON_FLAGS", "new,night,linger,stranger").split(",")


def person_flags(pid):
    """Badges that help spot strangers: new, seen at night, lingering in view."""
    kinds = flag_kinds()
    c = db.conn()
    first = c.execute("SELECT MIN(start) FROM events WHERE person_id=?", (pid,)).fetchone()[0]
    week = (date.today() - timedelta(days=7)).isoformat()
    evs = c.execute("SELECT * FROM events WHERE person_id=? AND start>=? ORDER BY start", (pid, week)).fetchall()
    flags = []
    if first and datetime.now() - datetime.fromisoformat(first) < timedelta(hours=NEW_HOURS):
        flags.append(("new", "Mới"))
    if any(ev["start"][11:16] >= NIGHT[0] or ev["start"][11:16] < NIGHT[1] for ev in evs):
        flags.append(("night", "Đêm"))
    if "linger" in kinds and any(len(v["events"]) >= 4 or datetime.fromisoformat(v["end"]) - datetime.fromisoformat(v["start"]) >= LINGER
           for v in visits(evs)):
        flags.append(("linger", "Quanh quẩn"))
    if any(a["person_id"] == pid for a in _recent_strangers()):
        flags.append(("stranger", "Lạ"))
    return [f for f in flags if f[0] in kinds]


_STRANGER_CACHE = {"t": 0.0, "v": []}


def _recent_strangers():
    """Stranger appearances of the last 7 days, cached briefly (used once per person row)."""
    if time.time() - _STRANGER_CACHE["t"] > 5:
        _STRANGER_CACHE["v"] = strangers.appearances(days_back=7)
        _STRANGER_CACHE["t"] = time.time()
    return _STRANGER_CACHE["v"]


def flag_html(flags):
    return "".join(f'<span class="flag {k}">{e(label)}</span>' for k, label in flags)


PEOPLE_JS = """
const form = document.getElementById('bulk');
const boxes = () => [...document.querySelectorAll('input[name=ids][form=bulk]:checked')];
function refresh() {
  const n = boxes().length;
  document.getElementById('selcount').textContent = n ? `Đã chọn ${n}` : 'Tick để chọn người';
  document.getElementById('bulkbar').classList.toggle('active', n > 0);
  document.getElementById('btnmerge').disabled = n < 2;
  document.getElementById('btndiscard').disabled = n < 1;
}
document.addEventListener('change', e => { if (e.target.name === 'ids') refresh(); });
document.getElementById('btnmerge').addEventListener('click', () => {
  const sel = boxes();
  const named = sel.filter(b => b.dataset.named === '1');
  if (named.length > 1) {
    const list = document.getElementById('pickname');
    list.innerHTML = '';
    named.forEach((b, i) => {
      const l = document.createElement('label');
      l.className = 'choice';
      l.innerHTML = `<input type="radio" name="pick" value="${b.value}" ${i ? '' : 'checked'}> `;
      l.append(b.dataset.label);
      list.append(l);
    });
    document.getElementById('namedlg').showModal();
    return;
  }
  const what = named.length ? `vào "${named[0].dataset.label}"` : 'thành một người lạ mới';
  if (confirm(`Gộp ${sel.length} người đã chọn ${what}?`)) submit('/people/merge', '');
});
document.getElementById('dlgok').addEventListener('click', () => {
  const v = document.querySelector('#pickname input:checked');
  document.getElementById('namedlg').close();
  if (v) submit('/people/merge', v.value);
});
document.getElementById('dlgcancel').addEventListener('click', () => document.getElementById('namedlg').close());
document.getElementById('btndiscard').addEventListener('click', () => {
  const n = boxes().filter(b => b.dataset.named !== '1').length;
  if (!n) { alert('Chỉ huỷ được người lạ chưa đặt tên.'); return; }
  if (confirm(`Huỷ ${n} người lạ đã chọn? Ảnh và lượt ra vào của họ bị xoá; lần sau gặp lại hệ thống sẽ thu thập lại. Người đã đặt tên không bị huỷ.`))
    submit('/people/discard', '');
});
function submit(action, target) {
  form.action = action;
  document.getElementById('target').value = target;
  form.submit();
}
refresh();
"""


def person_row(p, flags, total, week, hint=""):
    c = db.conn()
    refs = c.execute(
        "SELECT ref_path FROM faces WHERE person_id=? AND ref_path IS NOT NULL ORDER BY quality DESC LIMIT 5 OFFSET 1", (p["id"],)
    ).fetchall()
    plate_html = "".join(
        f'<span class="plate">{img("plates", plate_crop(t), "platepic")}<b>{e(pretty(t))}</b></span>'
        for t in vehicles.owned_by(p["id"])[:2]
    )
    seen = p["last_seen"] or ""
    name = db.display_name(p)
    return f"""<div class="pick"><input type="checkbox" name="ids" value="{p['id']}" form="bulk" data-named="{1 if p['name'] else 0}"
 data-label="{e(name)}" aria-label="Chọn {e(name)}">
<a class="prow{'' if p['name'] else ' unnamed'}" href="/person/{p['id']}">{img('people', cover(p['id']), 'pcover')}
<div class="pinfo"><div class="row"><b class="pname">{e(name)}</b>{flag_html(flags)}{hint}</div>
<div class="muted">{e(p['apartment'] or '')}{' · ' if p['apartment'] else ''}{total} lượt · {week} trong 7 ngày · gần nhất {seen[11:16]} {seen[8:10]}/{seen[5:7]}</div>
<div class="thumbs small">{''.join(img('people', r['ref_path']) for r in refs)}</div>
<div class="row">{plate_html}</div></div></a></div>"""


def page_people(q, flash=""):
    c = db.conn()
    show = q.get("show", "all")
    search = (q.get("q") or "").strip()
    where, args = ["kind IS NOT 'bird'"], []  # the parrot is managed on /home
    if show in ("unnamed", "watch"):
        where.append("(name IS NULL OR name='')")
    elif show == "named":
        where.append("name IS NOT NULL AND name!=''")
    if search:
        where.append("(name LIKE ? OR apartment LIKE ? OR phone LIKE ? OR note LIKE ? OR CAST(id AS TEXT)=?)")
        args += [f"%{search}%"] * 4 + [search.lstrip("#")]
    sql = "SELECT * FROM people" + (" WHERE " + " AND ".join(where) if where else "") + " ORDER BY last_seen DESC"
    ppl = c.execute(sql, args).fetchall()
    week_ago = (date.today() - timedelta(days=7)).isoformat()
    # Count visits (events merged across cameras), the same unit as the person page.
    totals, counts = defaultdict(int), defaultdict(int)
    for v in load_visits("0000", "9999"):
        totals[v["person_id"]] += 1
        if v["start"] >= week_ago:
            counts[v["person_id"]] += 1

    rows = []
    if show == "similar":
        # Look-alike groups side by side, so they can be ticked and merged right here.
        by_id = {p["id"]: p for p in ppl}
        for i, (pids, sims) in enumerate(identity.similar_groups()):
            members = [by_id[x] for x in pids if x in by_id]
            if len(members) < 2:
                continue
            rows.append(f'<div class="ghead">Có thể là cùng một người · giống {min(sims.values()):.0%}–{max(sims.values()):.0%}</div>')
            rows += [person_row(p, person_flags(p["id"]), totals[p["id"]], counts[p["id"]]) for p in members]
    else:
        for p in ppl:
            flags = person_flags(p["id"])
            keys = {k for k, _ in flags}
            if show == "new" and "new" not in keys:
                continue
            if show == "watch" and not keys & {"night", "linger"}:
                continue
            rows.append(person_row(p, flags, totals[p["id"]], counts[p["id"]]))

    tabs = "".join(
        f'<a class="btn" style="{"border-color:var(--accent)" if show == k else ""}" href="/people?show={k}">{v}</a>'
        for k, v in (("all", "Tất cả"), ("unnamed", "Chưa đặt tên"), ("named", "Đã đặt tên"),
                     ("similar", "Giống nhau"), ("new", "Mới xuất hiện"), ("watch", "Cần chú ý"))
    )
    n_people = sum(1 for r in rows if r.startswith('<div class="pick">'))
    n_unnamed = c.execute("SELECT COUNT(*) FROM people WHERE name IS NULL OR name=''").fetchone()[0]
    empty = "Không có nhóm người lạ nào giống nhau." if show == "similar" else "Chưa có ai."
    body = f"""{f'<div class="flash">{e(flash)}</div>' if flash else ''}<h1>Người ({n_people})</h1>
<form class="row" method="post" action="/people/new" style="margin-bottom:12px">
<input name="name" required placeholder="Tên người mới, VD: anh Dũng"><button>Thêm người</button>
<span class="muted">rồi tải ảnh mẫu của người đó để hệ thống nhận ra.</span></form>
<form class="row" method="get" style="margin-bottom:12px">{tabs}<input type="hidden" name="show" value="{e(show)}">
<input name="q" value="{e(search)}" placeholder="Tìm tên, căn hộ, SĐT…"><button>Tìm</button></form>
<div class="plist">{''.join(rows) or f'<p class="muted">{empty}</p>'}</div>
<form id="bulk" method="post"><input type="hidden" name="target" id="target"></form>
<div id="bulkbar" class="bulkbar"><span id="selcount" class="muted"></span><span style="flex:1"></span>
<button type="button" id="btnmerge" class="primary">Gộp thành 1 người</button>
<button type="button" id="btndiscard" class="danger">Huỷ người lạ</button></div>
<dialog id="namedlg"><h2 style="margin-top:0">Gộp vào ai?</h2>
<p class="muted">Có nhiều người đã đặt tên trong số đã chọn. Chọn tên giữ lại; tên của những người kia được ghi vào ghi chú.</p>
<div id="pickname"></div><div class="row" style="justify-content:flex-end;margin-top:12px">
<button type="button" id="dlgcancel">Thôi</button><button type="button" id="dlgok" class="primary">Gộp</button></div></dialog>
<p class="muted">Tick 2 người trở lên rồi bấm "Gộp thành 1 người": toàn người lạ → thành một người lạ mới; có một người đã đặt tên → gộp vào người đó;
nhiều người đã đặt tên → hỏi giữ tên ai. Tab "Giống nhau" xếp các người lạ có khuôn mặt giống nhau cạnh nhau để gộp nhanh (chỉ là gợi ý, kiểm tra ảnh trước khi gộp).
"Huỷ người lạ" xoá hồ sơ để hệ thống thu thập lại từ đầu.<br>
Nhãn: {" · ".join(t for k, t in (
    ("new", f'<span class="flag new">Mới</span> lần đầu xuất hiện trong {NEW_HOURS} giờ qua'),
    ("night", f'<span class="flag night">Đêm</span> xuất hiện {NIGHT[0]}–{NIGHT[1]} trong 7 ngày qua'),
    ("stranger", f'<span class="flag stranger">Lạ</span> xuất hiện lại sau ≥ {strangers.threshold_days()} ngày không đến (hoặc lần đầu, sau giai đoạn học)'),
    ("linger", f'<span class="flag linger">Quanh quẩn</span> một lượt kéo dài ≥ {int(LINGER.total_seconds() // 60)} phút hoặc qua lại camera ≥ 4 lần'),
) if k in flag_kinds())}.
"Cần chú ý" = người chưa đặt tên có nhãn {" hoặc ".join(t for k, t in (("night", "Đêm"), ("linger", "Quanh quẩn")) if k in flag_kinds())}.</p>
<form method="post" action="/people/discard_all" onsubmit="return confirm('Huỷ toàn bộ {n_unnamed} người lạ chưa đặt tên? Ảnh và lượt ra vào của họ bị xoá, hệ thống sẽ thu thập lại. Người đã đặt tên được giữ nguyên.')">
<button class="danger small">Huỷ tất cả {n_unnamed} người lạ (làm lại từ đầu)</button></form>
<div style="height:64px"></div>
<script>{PEOPLE_JS}</script>"""
    return layout("Người", body, "/people")


def by_day(vs):
    """{day: {"in": [visit], "out": [...], None: [...]}} with visits in time order."""
    days = defaultdict(lambda: {"in": [], "out": [], None: []})
    for v in sorted(vs, key=lambda v: v["start"]):
        days[v["start"][:10]][v["direction"]].append(v)
    return days


def median_time(times):
    """Typical time of day for a list of 'HH:MM' strings."""
    if not times:
        return ""
    mins = sorted(int(t[:2]) * 60 + int(t[3:5]) for t in times)
    m = mins[len(mins) // 2]
    return f"{m // 60:02d}:{m % 60:02d}"


def tchips(visits_, direction):
    """Time chips for visits; hover shows which cameras saw the pass."""
    return "".join(
        f'<span class="tchip {direction or "unk"}" title="{e(chan_label(x["channel"] for x in v["events"]))}">'
        f'{fmt_time(v["start"])}</span>' for v in visits_
    )


def period_nav(base, period, anchor, extra=""):
    start, end = period_range(period, anchor)
    tabs = "".join(
        f'<a class="btn" style="{"border-color:var(--accent)" if period == k else ""}" href="{base}?period={k}&date={anchor}{extra}">{v}</a>'
        for k, v in PERIODS.items()
    )
    label = period_label(period_key(start.isoformat(), period), period)
    prev, nxt = (start - timedelta(days=1)).isoformat(), end.isoformat()
    return start, end, f"""<div class="row" style="margin-bottom:12px">{tabs}<span style="flex:1"></span>
<a class="btn" href="{base}?period={period}&date={prev}{extra}">‹</a><b>{e(label)}</b><a class="btn" href="{base}?period={period}&date={nxt}{extra}">›</a></div>"""


def parse_period(q, default):
    period = q.get("period") if q.get("period") in PERIODS else default
    try:
        anchor = date.fromisoformat(q.get("date") or date.today().isoformat())
    except ValueError:
        anchor = date.today()
    return period, anchor


FACES_PER_PAGE = 120


def face_gallery(pid, q):
    """Every face photo of the person, least alike first, to spot and delete someone else's face.

    Alike = similarity to the average of all the person's faces: in a profile that mixes two
    people the smaller group lands at the top. Returns (html, number of faces)."""
    rows = db.conn().execute(
        "SELECT f.id, f.path, f.emb, e.start FROM faces f LEFT JOIN events e ON e.id=f.event_id "
        "WHERE f.person_id=? AND f.upload IS NULL", (pid,)).fetchall()
    if not rows:
        return "", 0
    m = identity._norm(np.stack([db.blob_to_emb(r["emb"]) for r in rows]))
    sims = m @ identity._norm(m.mean(axis=0))[0]
    order = "new" if q.get("fsort") == "new" else "low"
    items = [(r, float(s)) for r, s in zip(rows, sims) if r["path"]]
    items.sort(key=(lambda t: t[0]["start"] or "") if order == "new" else (lambda t: t[1]), reverse=order == "new")
    pages = max(1, -(-len(items) // FACES_PER_PAGE))
    try:
        page = min(max(1, int(q.get("fp") or 1)), pages)
    except ValueError:
        page = 1
    tiles = "".join(
        f'<label class="pickimg ftile" title="{e((r["start"] or "")[:16].replace("T", " "))}">{img("captures", r["path"])}'
        f'<input type="checkbox" name="faces" value="{r["id"]}" form="fdel" aria-label="Chọn ảnh"><span>{s:.0%}</span></label>'
        for r, s in items[(page - 1) * FACES_PER_PAGE:page * FACES_PER_PAGE])
    link = lambda pg, so: f'/person/{pid}?fp={pg}&fsort={so}#allfaces'
    sorts = "".join(f'<a class="btn" style="{"border-color:var(--accent)" if order == k else ""}" href="{link(1, k)}">{v}</a>'
                    for k, v in (("low", "Ít giống nhất trước"), ("new", "Mới nhất trước")))
    nav = "".join(f'<a class="btn" style="{"border-color:var(--accent)" if pg == page else ""}" href="{link(pg, order)}">{pg}</a>'
                  for pg in range(1, pages + 1)) if pages > 1 else ""
    gone = len(rows) - len(items)
    html_ = f"""<h2 id="allfaces">Tất cả ảnh khuôn mặt ({len(rows)})</h2>
<p class="muted">Hệ thống so khớp với toàn bộ {len(rows)} ảnh này để nhận ra người này. Số dưới mỗi ảnh là mức giống với các ảnh còn lại của người này;
ảnh lẫn của người khác thường có số thấp và nằm đầu danh sách. Tick ảnh không phải người này rồi bấm Xoá.
{f"({gone} ảnh cũ không còn file để xem nhưng vẫn được dùng.)" if gone else ""}</p>
<div class="row" style="margin-bottom:8px">{sorts}<span style="flex:1"></span>
<button type="button" onclick="document.querySelectorAll('#fgrid input').forEach(x=>x.checked=!x.checked)">Đảo chọn trang này</button>
<button form="fdel" class="danger">Xoá ảnh đã chọn</button></div>
<div id="fgrid" class="fgrid">{tiles}</div>
<div class="row" style="margin-top:8px">{nav}</div>"""
    return html_, len(rows)


def page_person(pid, q, flash=""):
    c = db.conn()
    p = c.execute("SELECT * FROM people WHERE id=?", (pid,)).fetchone()
    if not p:
        return None
    period = q.get("period", "day") if q.get("period") in PERIODS else "day"
    refs = c.execute("SELECT * FROM faces WHERE person_id=? AND ref_path IS NOT NULL ORDER BY quality DESC", (pid,)).fetchall()
    ref_html = "".join(pickable(r, "people", r["ref_path"]) for r in refs)
    ups = c.execute("SELECT * FROM faces WHERE person_id=? AND upload IS NOT NULL ORDER BY id DESC", (pid,)).fetchall()
    up_html = "".join(pickable(r, "uploads", r["upload"]) for r in ups)
    gallery, n_faces = face_gallery(pid, q)

    # Possible duplicates of this person.
    sugg = []
    if refs:
        embs = np.stack([db.blob_to_emb(r["emb"]) for r in refs])
        for other, sim in identity.best_matches(embs, exclude=pid)[:6]:
            if sim < identity.threshold("suggest"):
                break
            o = c.execute("SELECT * FROM people WHERE id=?", (other,)).fetchone()
            if o:
                sugg.append(f"""<div class="row card" style="margin:0">{person_link(o)}<span class="muted">giống {sim:.0%}</span>
<form class="inline" method="post" action="/person/{other}/merge"><input type="hidden" name="into" value="{pid}">
<button class="small">Gộp vào người này</button></form></div>""")

    everyone = c.execute("SELECT id, name FROM people WHERE id!=? ORDER BY name IS NULL, name, id", (pid,)).fetchall()
    options = "".join(f'<option value="{o["id"]}">{e(db.display_name(o))}</option>' for o in everyone)

    def vchip(t):
        ev = vehicles.evidence(t).get(pid, {"strong": 0, "medium": 0, "weak": 0})
        how = vehicles.owner(t)[1]
        tag = "bạn chỉ định" if how == "manual" else f'{ev["strong"]} lần chạy về/dắt ra · {ev["medium"]} lần ở sân'
        return (f'<a class="plate" href="/vehicles?q={quote(t)}">{img("plates", plate_crop(t), "platepic")}<b>{e(pretty(t))}</b>'
                f'<span class="muted">{tag}</span></a>')
    plate_html = "".join(vchip(t) for t in vehicles.owned_by(pid))
    handled = vehicles.handled_by(pid)
    if handled:
        plate_html += ('<div class="muted" style="width:100%">Xe từng dắt / đứng cạnh (không tính là chủ): '
                       + ", ".join(f'<a href="/vehicles?q={quote(t)}">{e(pretty(t))}</a>' for t in handled) + "</div>")

    all_vs = load_visits("0000", "9999", pid)
    period, anchor = parse_period(q, "month")
    start, end, nav = period_nav(f"/person/{pid}", period, anchor)
    in_period = [v for v in all_vs if start.isoformat() <= v["start"] < end.isoformat()]
    days = by_day(in_period)
    n_in = sum(len(d["in"]) for d in days.values())
    n_out = sum(len(d["out"]) for d in days.values())
    n_unk = sum(len(d[None]) for d in days.values())
    if directions_set():
        log_head = f"<th>Ngày</th><th>Giờ vào</th><th>Giờ ra</th><th>{'Không rõ hướng' if n_unk else ''}</th>"
        log_rows = "".join(
            f"<tr><td>{e(period_label(day, 'day'))}</td><td>{tchips(d['in'], 'in')}</td><td>{tchips(d['out'], 'out')}</td>"
            f"<td>{tchips(d[None], None)}</td></tr>"
            for day, d in sorted(days.items(), reverse=True)
        )
    else:
        # No camera knows which way is in: first and last sighting of the day say when they came and left.
        log_head = "<th>Ngày</th><th>Thấy đầu tiên</th><th>Thấy cuối cùng</th><th>Các lượt</th>"
        log_rows = ""
        for day, d in sorted(days.items(), reverse=True):
            vs_ = sorted(d["in"] + d["out"] + d[None], key=lambda v: v["start"])
            log_rows += (f"<tr><td>{e(period_label(day, 'day'))}</td><td><b>{fmt_time(vs_[0]['start'])}</b></td>"
                         f"<td><b>{fmt_time(max(v['end'] for v in vs_))}</b></td><td>{tchips(vs_, None)}</td></tr>")
    summary = f"""<div class="stats"><div class="stat"><b>{n_in}</b><span>lượt vào</span></div><div class="stat"><b>{n_out}</b><span>lượt ra</span></div>
<div class="stat"><b>{len(days)}</b><span>ngày có mặt</span></div>
<div class="stat"><b>{median_time([fmt_time(v['start']) for d in days.values() for v in d['out']]) or '–'}</b><span>giờ ra thường lệ</span></div>
<div class="stat"><b>{median_time([fmt_time(v['start']) for d in days.values() for v in d['in']]) or '–'}</b><span>giờ vào thường lệ</span></div></div>"""
    if not directions_set():
        firsts = [fmt_time(min(v["start"] for k in d for v in d[k])) for d in days.values()]
        lasts = [fmt_time(max(v["end"] for k in d for v in d[k])) for d in days.values()]
        summary = f"""<div class="stats"><div class="stat"><b>{len(days)}</b><span>ngày có mặt</span></div>
<div class="stat"><b>{n_in + n_out + n_unk}</b><span>lượt</span></div>
<div class="stat"><b>{median_time(firsts) or '–'}</b><span>thường thấy đầu tiên lúc</span></div>
<div class="stat"><b>{median_time(lasts) or '–'}</b><span>thường thấy cuối cùng lúc</span></div></div>"""

    recent = []
    week_ago = (date.today() - timedelta(days=7)).isoformat()
    shown = [ev for v in sorted((v for v in all_vs if v["start"] >= week_ago), key=lambda v: v["start"], reverse=True)[:20]
             for ev in v["events"]][:40]
    matches = identity.event_matches([ev["id"] for ev in shown])
    named = c.execute("SELECT id, name FROM people WHERE name IS NOT NULL AND name!='' ORDER BY name").fetchall()
    names = {r["id"]: r["name"] for r in named}
    for ev in shown:
        faces = "".join(pickable(f, "captures", f["path"]) for f in event_faces(ev["id"]) if f["path"])
        ctx = img("captures", ev["context"], "ctx") if ev["context"] else ""
        pl = "".join(plate_chip(x) for x in event_plates(ev["id"]))
        ms = matches.get(ev["id"], [])
        own = dict(ms).get(pid)
        # The closest named person other than this one: the likely right answer when it is wrong.
        alt = next(((o, sim) for o, sim in ms if o != pid and o in names), None)
        why = f'giống {e(db.display_name(p))} {own:.0%}' if own is not None else ""
        if alt and alt[1] >= identity.threshold("suggest"):
            why += f' · giống {e(names[alt[0]])} {alt[1]:.0%}'
        opts = "".join(f'<option value="{o}">{e(n)}</option>' for o, n in names.items() if o != pid)
        chans = chan_label([ev["channel"]])
        recent.append(f"""<div class="visit"><div><time>{fmt_time(ev['start'])}</time><div class="muted">{ev['start'][8:10]}/{ev['start'][5:7]}</div>{badge(ev['direction'])}</div>
<div><div class="row"><b>{e(db.display_name(p))}</b><span class="muted">{" · ".join(x for x in (why, chans) if x)}</span></div>
<div class="thumbs" style="margin-top:6px">{faces}{ctx}</div><div class="row" style="margin-top:6px">{pl}
<form class="inline row" method="post" action="/event/{ev['id']}/move" style="gap:6px"><span class="muted">Nhận sai? Đây là</span>
<select name="to" required><option value="">— chọn người đúng —</option><option value="new">người khác, chưa có tên</option>{opts}</select><button class="small">Chuyển lượt này</button></form>
<form class="inline" method="post" action="/event/{ev['id']}/delete" onsubmit="return confirm('Xoá hẳn lượt này? Dùng khi ảnh không phải mặt người (áo, bóng, ảnh trên màn hình…).')"><button class="small danger">Xoá lượt (không phải người)</button></form></div></div></div>""")

    total = len(all_vs)
    body = f"""{f'<div class="flash">{e(flash)}</div>' if flash else ''}
<div class="head">{cover_img(pid, 'big')}<div style="flex:1;min-width:240px">
<h1 style="margin-top:0">{e(db.display_name(p))} {flag_html(person_flags(pid))}</h1>
<form method="post" action="/watch" class="row" style="margin-bottom:6px"><input type="hidden" name="pid" value="{pid}">
{'<span class="flag stranger">Đang theo dõi riêng</span><input type="hidden" name="on" value="0"><button class="small">Bỏ theo dõi</button>'
 if pid in db.watch_ids() else
 '<input type="hidden" name="on" value="1"><button class="small">Theo dõi riêng (báo Telegram mỗi lần xuất hiện)</button>'}</form>
<div class="muted">#{pid} · {total} lượt · {n_faces} ảnh khuôn mặt · lần đầu {e((p['created'] or '')[:10])} · gần nhất {e((p['last_seen'] or '')[:16].replace('T', ' '))}</div>
<form method="post" action="/person/{pid}/save" class="card" style="margin-top:10px"><div class="fields">
<div><label>Tên</label><input name="name" value="{e(p['name'] or '')}" placeholder="VD: Anh Hùng"></div>
<div><label>Căn hộ / tầng</label><input name="apartment" value="{e(p['apartment'] or '')}" placeholder="VD: P302"></div>
<div><label>Số điện thoại</label><input name="phone" value="{e(p['phone'] or '')}"></div></div>
<label>Ghi chú</label><textarea name="note" placeholder="VD: shipper, khách thuê theo tháng…">{e(p['note'] or '')}</textarea>
<div class="row" style="margin-top:8px"><button class="primary">Lưu thông tin</button></div></form></div></div>

<h2>Xe của người này</h2><div class="row">{plate_html or '<span class="muted">Chưa xác định được xe nào.</span>'}</div>

<h2>Ảnh mẫu tải lên ({len(ups)})</h2><div class="thumbs">{up_html or '<span class="muted">Chưa có.</span>'}</div>
<div class="row" style="margin-top:8px"><label class="btn" style="margin:0;color:var(--fg);font-size:inherit">Chọn ảnh để tải lên…
<input id="upfiles" type="file" accept="image/*" multiple hidden data-pid="{pid}"></label><span id="upst" class="muted"></span></div>
<p class="muted">Chọn được nhiều ảnh một lúc. Ảnh rõ mặt, nhiều góc (thẳng, nghiêng, từ trên xuống) và nhiều kiểu ánh sáng giúp nhận ra người này
ở xa và khi cúi đầu. Mỗi ảnh hệ thống lấy khuôn mặt to nhất; ảnh của người khác sẽ bị từ chối. Ảnh mẫu được giữ vĩnh viễn, xoá bằng cách tick rồi bấm "Xoá ảnh đã chọn".</p>
<script>{UPLOAD_JS}</script>

<h2>Ảnh đại diện ({len(refs)} ảnh rõ nhất)</h2><div class="thumbs">{ref_html or '<span class="muted">Chưa có.</span>'}</div>
<form id="fdel" method="post" action="/faces/delete" class="row" style="margin-top:8px"
 onsubmit="return confirm('Xoá các ảnh đã tick? Chúng sẽ không còn được dùng để nhận diện người này.')">
<button class="danger">Xoá ảnh đã chọn</button><span class="muted">Tick ảnh không phải người này, ảnh nhoè hoặc có nhiều người — kể cả ảnh ở các lượt bên dưới.</span></form>
<p class="muted">Giữ vĩnh viễn tối đa {identity.REF_LIMIT} ảnh đẹp nhất để nhận ra người này về sau; ảnh từng lượt bị xoá sau 7 ngày.
Xoá một ảnh nhận diện thì ảnh tốt tiếp theo của người này được đưa lên thay.</p>

{gallery}

<h2>Có thể là cùng một người</h2>{''.join(sugg) or '<p class="muted">Không thấy ai giống.</p>'}
<form class="row" method="post" action="/person/{pid}/merge" onsubmit="return confirm('Gộp toàn bộ ảnh và lượt ra vào của người này vào người được chọn?')">
<span class="muted">Gộp người này vào:</span><select name="into">{options}</select><button>Gộp</button></form>

<h2>Nhật ký ra vào</h2>{nav}{summary}
<div class="tablewrap"><table><tr>{log_head}</tr>
{log_rows or '<tr><td colspan=4 class="muted">Không có lượt nào trong khoảng này.</td></tr>'}</table></div>
<p class="muted">Mỗi ô giờ là một lượt (thấy cùng người trong vòng {int(VISIT_GAP.total_seconds() // 60)} phút gộp làm một).</p>

<h2>Ảnh các lượt trong 7 ngày</h2>
<p class="muted">Mỗi lượt ghi người được nhận ra và độ giống. Nhận sai người: chọn đúng người rồi bấm "Chuyển lượt này", ảnh của lượt đó sẽ giúp nhận đúng về sau.</p><div class="card">{''.join(recent) or '<p class="muted">Chưa có.</p>'}</div>
<form method="post" action="/person/{pid}/delete" onsubmit="return confirm('{'Huỷ người lạ này? Ảnh và lượt ra vào bị xoá; lần sau gặp lại hệ thống sẽ thu thập lại từ đầu.' if not p['name'] else 'Xoá hẳn người này cùng mọi ảnh và lượt ra vào?'}')"><button class="danger">{'Huỷ người lạ (thu thập lại)' if not p['name'] else 'Xoá người này'}</button></form>"""
    return layout(db.display_name(p), body, "/people")


def page_stats(q):
    period, anchor = parse_period(q, "day")
    start, end, nav = period_nav("/stats", period, anchor)
    vs = load_visits(start.isoformat(), end.isoformat())
    per = defaultdict(list)
    for v in vs:
        per[v["person_id"]].append(v)
    ppl = people_by_id(set(per))
    any_unknown = any(v["direction"] is None for v in vs)
    rows = []
    for pid, pv in sorted(per.items(), key=lambda kv: -len(kv[1])):
        if pid not in ppl:
            continue
        ins = [v for v in pv if v["direction"] == "in"]
        outs = [v for v in pv if v["direction"] == "out"]
        unk = [v for v in pv if v["direction"] is None]
        link = f'<a class="who{"" if ppl[pid]["name"] else " unnamed"}" href="/person/{pid}?period={period}&date={anchor}">' \
               f'{img("people", cover(pid), "avatar")}<span>{e(db.display_name(ppl[pid]))}</span></a>'
        if period == "day":
            detail = f"<td>{tchips(ins, 'in')}</td><td>{tchips(outs, 'out')}</td>" + (f"<td>{tchips(unk, None)}</td>" if any_unknown else "")
        else:
            ndays = len({v["start"][:10] for v in pv})
            detail = (f"<td class='n'>{ndays}</td><td>{median_time([fmt_time(v['start']) for v in outs]) or '–'}</td>"
                      f"<td>{median_time([fmt_time(v['start']) for v in ins]) or '–'}</td>")
        rows.append(f"<tr><td>{link}</td><td class='n'>{len(ins)}</td><td class='n'>{len(outs)}</td>{detail}</tr>")
    if period == "day":
        head = "<th>Giờ vào</th><th>Giờ ra</th>" + ("<th>Không rõ hướng</th>" if any_unknown else "")
    else:
        head = "<th>Số ngày</th><th>Giờ ra thường lệ</th><th>Giờ vào thường lệ</th>"
    n_in = sum(v["direction"] == "in" for v in vs)
    n_out = sum(v["direction"] == "out" for v in vs)
    body = f"""<h1>Thống kê ra vào</h1>{nav}
<div class="stats"><div class="stat"><b>{len(rows)}</b><span>người</span></div>
<div class="stat"><b>{n_in}</b><span>lượt vào</span></div><div class="stat"><b>{n_out}</b><span>lượt ra</span></div></div>
<div class="tablewrap"><table><tr><th>Người</th><th>Vào</th><th>Ra</th>{head}</tr>
{''.join(rows) or '<tr><td colspan=6 class="muted">Chưa có dữ liệu.</td></tr>'}</table></div>
<p class="muted">Bấm vào tên để xem nhật ký đầy đủ từng lượt vào/ra của người đó. Hướng ra/vào lấy theo camera — chỉnh trong <a href="/settings">Cài đặt</a>.</p>"""
    return layout("Thống kê", body, "/stats")


def day_presence(start_iso, end_iso):
    """{day: [(person_id, first seen, last seen)]} sorted by arrival; the last sighting stands for leaving.

    The day starts at WORK_HOURS' start: someone seen at 3 a.m. did not "arrive first".
    Staying past its end still counts as leaving late."""
    rows = db.conn().execute(
        "SELECT substr(start,1,10) day, person_id, MIN(start) first, MAX(end) last FROM events "
        "WHERE start>=? AND start<? AND substr(start,12,5)>=? GROUP BY day, person_id ORDER BY day, first",
        (start_iso, end_iso, db.work_hours()[0])).fetchall()
    days = defaultdict(list)
    for r in rows:
        days[r["day"]].append((r["person_id"], r["first"], r["last"]))
    return days


def page_attendance(q):
    """Who came in first and who left last: a day's order, or per-day winners over a week/month."""
    period, anchor = parse_period(q, "day")
    start, end, nav = period_nav("/attendance", period, anchor)
    days = day_presence(start.isoformat(), end.isoformat())
    ppl = people_by_id({pid for d in days.values() for pid, _, _ in d})
    who = lambda pid: person_link(ppl[pid]) if pid in ppl else f"#{pid}"
    today = date.today().isoformat()
    if period == "day":
        day = start.isoformat()
        rows = [r for r in days.get(day, []) if r[0] in ppl]
        arrive = "".join(f"<tr><td class='n'>{'🥇' if i == 1 else i}</td><td>{who(pid)}</td><td><span class='tchip in'>{fmt_time(first)}</span></td></tr>"
                         for i, (pid, first, _) in enumerate(rows, 1))
        leave = "".join(f"<tr><td class='n'>{'🌙' if i == 1 else i}</td><td>{who(pid)}</td><td><span class='tchip out'>{fmt_time(last)}</span></td></tr>"
                        for i, (pid, _, last) in enumerate(sorted(rows, key=lambda r: r[2], reverse=True), 1))
        live = '<p class="muted">Hôm nay chưa hết ngày: "về" là lần cuối camera thấy, sẽ còn thay đổi.</p>' if day == today else ""
        body = f"""<h1>Đến sớm / về muộn</h1>{nav}
<div class="stats"><div class="stat"><b>{len(rows)}</b><span>người có mặt</span></div>
<div class="stat"><b>{fmt_time(rows[0][1]) if rows else '–'}</b><span>người đến đầu tiên</span></div>
<div class="stat"><b>{fmt_time(max(r[2] for r in rows)) if rows else '–'}</b><span>người về cuối cùng</span></div></div>
<h2>Thứ tự đến</h2><div class="tablewrap"><table><tr><th>#</th><th>Người</th><th>Đến lúc</th></tr>
{arrive or '<tr><td colspan=3 class="muted">Chưa có ai.</td></tr>'}</table></div>
<h2>Về muộn nhất</h2>{live}<div class="tablewrap"><table><tr><th>#</th><th>Người</th><th>Thấy lần cuối</th></tr>
{leave or '<tr><td colspan=3 class="muted">Chưa có ai.</td></tr>'}</table></div>"""
        return layout("Đến / về", body, "/attendance")

    per_day, first_n, last_n, arr, lv = [], Counter(), Counter(), defaultdict(list), defaultdict(list)
    for day in sorted(days, reverse=True):
        rows = [r for r in days[day] if r[0] in ppl]
        if not rows:
            continue
        early = rows[0]
        late = max(rows, key=lambda r: r[2])
        first_n[early[0]] += 1
        if day != today:  # today's last sighting is not a departure yet
            last_n[late[0]] += 1
        for pid, first, last in rows:
            arr[pid].append(fmt_time(first))
            if day != today:
                lv[pid].append(fmt_time(last))
        d = date.fromisoformat(day)
        if day == today:
            late_cells = "<td class='muted'>chưa hết ngày</td><td></td>"
        else:
            late_cells = f"<td>{who(late[0])}</td><td><span class='tchip out'>{fmt_time(late[2])}</span></td>"
        per_day.append(f"<tr><td><a href='/attendance?period=day&date={day}'>{['T2','T3','T4','T5','T6','T7','CN'][d.weekday()]} {d:%d/%m}</a></td>"
                       f"<td>{who(early[0])}</td><td><span class='tchip in'>{fmt_time(early[1])}</span></td>"
                       f"{late_cells}<td class='n'>{len(rows)}</td></tr>")
    board = "".join(
        f"<tr><td>{who(pid)}</td><td class='n'>{len(arr[pid])}</td><td class='n'>{first_n[pid] or ''}</td><td class='n'>{last_n[pid] or ''}</td>"
        f"<td>{median_time(arr[pid])}</td><td>{median_time(lv[pid]) or '–'}</td></tr>"
        for pid in sorted(arr, key=lambda p: (-first_n[p], -last_n[p], median_time(arr[p]))))
    body = f"""<h1>Đến sớm / về muộn</h1>{nav}
<h2>Từng ngày</h2><div class="tablewrap"><table><tr><th>Ngày</th><th>Đến sớm nhất</th><th>Lúc</th><th>Về muộn nhất</th><th>Lúc</th><th>Số người</th></tr>
{''.join(per_day) or '<tr><td colspan=6 class="muted">Chưa có dữ liệu.</td></tr>'}</table></div>
<h2>Bảng xếp hạng</h2><div class="tablewrap"><table><tr><th>Người</th><th>Số ngày</th><th>Lần đến sớm nhất</th><th>Lần về muộn nhất</th><th>Giờ đến thường lệ</th><th>Giờ về thường lệ</th></tr>
{board or '<tr><td colspan=6 class="muted">Chưa có dữ liệu.</td></tr>'}</table></div>
<p class="muted">"Về" là lần cuối camera thấy người đó trong ngày. Người chưa đặt tên được tính riêng — đặt tên hoặc gộp trong <a href="/people">Người</a> để bảng chính xác.</p>"""
    return layout("Đến / về", body, "/attendance")


def page_vehicles(q):
    c = db.conn()
    search = (q.get("q") or "").strip().upper().replace("-", "").replace(".", "").replace(" ", "")
    show_parked = q.get("parked") == "1"
    where = "WHERE text IS NOT NULL" + ("" if show_parked else " AND parked=0")
    args = []
    if search:
        where += " AND text LIKE ?"
        args.append(f"%{search}%")
    groups = c.execute(
        f"SELECT text, COUNT(*) n, MAX(ts) last FROM plates {where} GROUP BY text ORDER BY last DESC LIMIT 200", args
    ).fetchall()
    cards = []
    for g in groups:
        ev = vehicles.evidence(g["text"])
        own, how = vehicles.owner(g["text"])
        ppl = people_by_id(set(ev) | ({own} if own else set()))
        if own in ppl:
            owner_html = person_link(ppl[own]) + f'<span class="muted">{"bạn chỉ định" if how == "manual" else "máy xác định"}</span>'
        else:
            owner_html = '<span class="muted">chưa rõ (cần thấy người chạy xe về rồi dắt vào, hoặc dắt ra rồi đi)</span>'
        seen_with = " ".join(
            f'{person_link(ppl[p])}<span class="muted">{v["strong"]} về/đi · {v["medium"]} ở sân · {v["weak"]} chỉ dắt</span>'
            for p, v in sorted(ev.items(), key=lambda kv: -(kv[1]["strong"] * 3 + kv[1]["medium"])) if p in ppl
        )
        choices = "".join(
            f'<option value="{o["id"]}" {"selected" if own == o["id"] and how == "manual" else ""}>{e(db.display_name(o))}</option>'
            for o in c.execute("SELECT id, name FROM people ORDER BY name IS NULL, name, id")
        )
        owner_form = f"""<form class="inline row" method="post" action="/vehicle/owner"><input type="hidden" name="text" value="{e(g['text'])}">
<select name="person"><option value="">— máy tự xác định —</option>{choices}</select><button class="small">Đặt chủ xe</button></form>"""
        shots = c.execute("SELECT * FROM plates WHERE text=? ORDER BY conf DESC LIMIT 6", (g["text"],)).fetchall()
        edits = "".join(
            f"""<div class="row" style="margin-top:6px">{img('plates', s['crop'], 'platepic')}<span class="muted">{s['ts'][5:16].replace('T', ' ')} · {ch_name(s['channel'])}{' · xe đỗ' if s['parked'] else ''} · máy đọc "{e(s['raw'] or '')}"</span>
<form class="inline row" method="post" action="/plate/{s['id']}"><input name="text" value="{e(s['text'] or '')}" size="11"><button class="small">Sửa</button></form>
<form class="inline" method="post" action="/plate/{s['id']}/delete"><button class="small danger">Xoá</button></form></div>"""
            for s in shots
        )
        cards.append(f"""<div class="card"><div class="row"><b style="font-size:16px">{e(pretty(g['text']))}</b><span class="muted">{g['n']} lần · gần nhất {g['last'][5:16].replace('T', ' ')}</span></div>
<div class="row" style="margin-top:6px"><span class="muted">Chủ xe:</span> {owner_html} {owner_form}</div>
<div class="row" style="margin-top:4px"><span class="muted">Từng thấy cùng:</span> {seen_with or '<span class="muted">–</span>'}</div>{edits}</div>""")
    body = f"""<h1>Xe / biển số</h1>
<form class="row" method="get" style="margin-bottom:12px"><input name="q" value="{e(q.get('q') or '')}" placeholder="Tìm biển số, VD 29L5">
<label class="row" style="margin:0"><input type="checkbox" name="parked" value="1" {'checked' if show_parked else ''}> gồm xe đỗ</label><button>Tìm</button></form>
{''.join(cards) or '<p class="muted">Chưa đọc được biển số nào.</p>'}
<p class="muted">Biển số được đọc tự động từ vùng quanh người đi qua nên có thể sai — sửa tay ở ô bên cạnh. "Xe đỗ" là biển nằm yên một chỗ và xuất hiện cùng nhiều người khác nhau; những biển đó không được gán cho ai.
Chủ xe chỉ tính khi thấy người đó chạy xe về rồi dắt vào, hoặc dắt ra rồi đi (xe đi cùng người qua sân và trong nhà trong cùng một lượt),
hoặc từ 2 lần đi cùng xe ở sân; chỉ dắt xe trong nhà (dọn chỗ) không tính. Chỉ định tay luôn được ưu tiên.</p>"""
    return layout("Xe", body, "/vehicles")


LOCK_COLORS = {"locked": "var(--in)", "unlocked": "var(--out)", "open": "#dc6803", "blocked": "var(--unk)",
               "unknown": "var(--line)", None: "var(--line)"}


def lock_status():
    """(current label, since iso, latest row) from the most recent observations."""
    c = lockwatch.conn()
    rows = c.execute("SELECT * FROM lock_obs ORDER BY ts DESC LIMIT 400").fetchall()
    if not rows:
        return None, None, None
    cur = next((r["pred"] for r in rows if r["pred"] in ("locked", "unlocked", "open")), None)
    since = None
    for r in rows:
        if r["pred"] in ("locked", "unlocked", "open"):
            if (r["pred"] in lockwatch.NOT_LOCKED) != (cur in lockwatch.NOT_LOCKED):
                break
            since = r["ts"]
    return cur, since, rows[0]


def page_door(q, flash=""):
    c = lockwatch.conn()
    cur, since, latest = lock_status()
    n_labels = dict(c.execute("SELECT label, COUNT(*) FROM lock_obs WHERE label IS NOT NULL GROUP BY label").fetchall())
    ready = len(n_labels) >= 2
    token, chat = lockwatch.telegram_config()
    alerts_on = db.get_setting("lock_alerts", "1") == "1"
    enabled = db.get_setting("lock_enabled", "1") == "1"
    if not enabled:
        body = f"""{f'<div class="flash">{e(flash)}</div>' if flash else ''}<h1>Khoá cửa chính (Kênh {lockwatch.LOCK_CHANNEL})</h1>
<div class="card"><b>Đang tắt.</b> Không chụp ảnh ổ khoá và không gửi cảnh báo Telegram.
<p class="muted">Tắt vì góc camera hiện tại không thấy chốt nhỏ ở khe giữa hai cánh. Sau khi chỉnh lại góc camera, bật lại rồi kiểm tra
<b>vùng ổ khoá</b> và gắn nhãn lại ảnh mẫu (ảnh mẫu cũ chụp ở góc cũ nên nên bỏ nhãn).</p>
<form method="post" action="/lock/enabled"><input type="hidden" name="on" value="1"><button class="primary">Bật theo dõi khoá</button></form></div>"""
        return layout("Cửa", body, "/door")

    if not ready:
        status = '<b>Chưa đủ ảnh mẫu</b><div class="muted">Gắn nhãn ít nhất vài ảnh "Đã khoá" và vài ảnh "Khép, chưa khoá" bên dưới.</div>'
    elif cur is None:
        status = '<b>Chưa xác định</b><div class="muted">Các ảnh gần đây không giống ảnh mẫu nào (bị che hoặc ánh sáng khác) — gắn nhãn thêm.</div>'
    else:
        mins = int((datetime.now() - datetime.fromisoformat(since)).total_seconds() // 60) if since else 0
        color = LOCK_COLORS[cur]
        status = (f'<b style="color:{color};font-size:20px">{lockwatch.LABELS[cur]}</b>'
                  f'<div class="muted">từ {since[11:16]} ({mins} phút)</div>')
    latest_img = img("lock", latest["path"], "lockimg") if latest else ""

    # 24h strip: one cell per observation, coloured by prediction.
    day_ago = (datetime.now() - timedelta(hours=24)).isoformat(timespec="seconds")
    obs = c.execute("SELECT ts, pred FROM lock_obs WHERE ts>=? ORDER BY ts", (day_ago,)).fetchall()
    strip = "".join(
        f'<i style="background:{LOCK_COLORS.get(r["pred"], "var(--line)")}" title="{r["ts"][11:16]} {lockwatch.LABELS.get(r["pred"], "không rõ")}"></i>'
        for r in obs
    )

    # Crops to label: recent, unlabelled, skipping near-duplicates so each one teaches something.
    cand = c.execute("SELECT id, ts, path, feat, pred, score FROM lock_obs WHERE label IS NULL ORDER BY ts DESC LIMIT 600").fetchall()
    shown, feats = [], []
    for r in cand:
        f = np.frombuffer(r["feat"], np.float32)
        if any(float(f @ g) > 0.985 for g in feats):
            continue
        feats.append(f)
        shown.append(r)
        if len(shown) >= 36:
            break

    def label_buttons(r, current=None):
        return "".join(
            f'<button class="small{" primary" if current == k else ""}" name="label" value="{k}">{v}</button>'
            for k, v in lockwatch.LABELS.items()
        )

    tiles = "".join(
        f"""<form class="ltile" method="post" action="/lock/{r['id']}/label">{img('lock', r['path'])}
<div class="muted">{r['ts'][5:16].replace('T', ' ')}{(' · máy đoán: ' + lockwatch.LABELS.get(r['pred'], 'không rõ')) if r['pred'] else ''}</div>
<div class="row">{label_buttons(r)}</div></form>"""
        for r in shown
    )
    examples = c.execute("SELECT id, ts, path, label FROM lock_obs WHERE label IS NOT NULL ORDER BY label, ts DESC").fetchall()
    ex_tiles = "".join(
        f"""<form class="ltile" method="post" action="/lock/{r['id']}/label">{img('lock', r['path'])}
<div class="muted">{r['ts'][5:16].replace('T', ' ')} · <b>{lockwatch.LABELS[r['label']]}</b></div>
<button class="small" name="label" value="">Bỏ nhãn</button></form>"""
        for r in examples
    )
    incidents = c.execute("SELECT * FROM lock_incidents ORDER BY start DESC LIMIT 20").fetchall()
    inc_rows = []
    for inc in incidents:
        who = json.loads(inc["suspects"] or "[]")
        ppl_ = people_by_id({w["person_id"] for w in who})
        who_html = " ".join(
            f'{person_link(ppl_[w["person_id"]])}<span class="muted">{w["time"][11:16]} {DIR_LABEL.get(w["direction"], "")} · {ch_name(w["channel"])}</span>'
            for w in who if w["person_id"] in ppl_
        ) or '<span class="muted">không thấy ai đi qua</span>'
        end = f'khoá lại {inc["ended"][11:16]}' if inc["ended"] else '<b style="color:var(--out)">chưa khoá lại</b>'
        inc_rows.append(f"""<div class="visit"><div>{img('lock', inc['photo'], 'ctx')}</div><div>
<b>{inc['start'][8:10]}/{inc['start'][5:7]} {inc['start'][11:16]}</b> khép chưa khoá · {end}
<div class="row" style="margin-top:6px"><span class="muted">Có thể là:</span> {who_html}</div></div></div>""")
    incidents_html = f'<div class="card">{"".join(inc_rows)}</div>' if inc_rows else '<p class="muted">Chưa có lần nào.</p>'
    x, y, w, h = lockwatch.roi()
    counts = " · ".join(f"{v}: {n_labels.get(k, 0)}" for k, v in lockwatch.LABELS.items())
    tg = "đã cấu hình" if token and chat else "<b style='color:var(--out)'>chưa cấu hình</b> (thêm TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID vào .env)"
    body = f"""{f'<div class="flash">{e(flash)}</div>' if flash else ''}<h1>Khoá cửa chính (Kênh {lockwatch.LOCK_CHANNEL})</h1>
<div class="card row" style="align-items:flex-start">{latest_img}<div>{status}
<div class="muted" style="margin-top:6px">Ảnh mới nhất {latest['ts'][11:16] if latest else '–'} · chụp mỗi {lockwatch.LOCK_INTERVAL} giây</div>
<div class="muted">Báo Telegram khi hai cánh đã khép mà chưa khoá ≥ {lockwatch.ALERT_MINUTES:g} phút, nhắc lại mỗi {lockwatch.REPEAT_MINUTES:g} phút (cửa đang mở thì không báo) · Telegram: {tg}</div>
<div class="row" style="margin-top:8px"><form class="inline" method="post" action="/lock/alerts"><input type="hidden" name="on" value="{0 if alerts_on else 1}">
<button>{'Tắt báo động' if alerts_on else 'Bật báo động'}</button></form>
<form class="inline" method="post" action="/lock/test"><button>Gửi thử Telegram</button></form>
<form class="inline" method="post" action="/lock/enabled"><input type="hidden" name="on" value="0"><button class="danger">Tắt tính năng</button></form></div></div></div>

<h2>Các lần quên khoá</h2>{incidents_html}

<h2>24 giờ qua</h2><div class="strip">{strip or '<span class="muted">Chưa có dữ liệu.</span>'}</div>
<div class="muted"><span style="color:var(--in)">■</span> đã khoá · <span style="color:var(--out)">■</span> khép, chưa khoá · <span style="color:#dc6803">■</span> đang mở · <span style="color:var(--unk)">■</span> bị che · ■ không rõ</div>

<h2>Gắn nhãn ảnh</h2>
<p class="muted">Bấm đúng trạng thái cho từng ảnh. Cần vài ảnh cho mỗi loại, cả ban ngày lẫn ban đêm; càng nhiều nhãn máy đoán càng đúng. Ảnh trùng lặp đã được ẩn bớt.
Hiện có: {counts}.</p>
<div class="lgrid">{tiles or '<span class="muted">Chưa có ảnh mới.</span>'}</div>

<h2>Ảnh mẫu đã gắn nhãn ({len(examples)})</h2><div class="lgrid">{ex_tiles or '<span class="muted">Chưa có.</span>'}</div>

<h2>Vùng ổ khoá</h2>
<div class="card"><img class="scene" src="/img/lock/scene.jpg?t={int(time.time())}" alt="Khung hình kênh {lockwatch.LOCK_CHANNEL}">
<form method="post" action="/lock/roi" class="row" style="margin-top:8px"><span class="muted">Khung cam (toạ độ trên ảnh 1920×1080):</span>
x <input name="x" value="{x}" size="4"> y <input name="y" value="{y}" size="4"> rộng <input name="w" value="{w}" size="4"> cao <input name="h" value="{h}" size="4">
<button>Lưu vùng</button></form>
<p class="muted">Đổi vùng thì ảnh mẫu cũ không còn khớp — nên bỏ nhãn và gắn lại.</p></div>"""
    return layout("Cửa", body, "/door")


def page_strangers(q, flash=""):
    show_all = q.get("all") == "1"
    days = strangers.threshold_days()
    items = strangers.appearances(days_back=30, include_acked=show_all)
    ppl = people_by_id({a["person_id"] for a in items})
    learning, until = strangers.learning_status()
    cards = []
    for a in items:
        p = ppl.get(a["person_id"])
        if not p:
            continue
        faces = [f for eid in a["event_ids"] for f in event_faces(eid, 2)][:5]
        thumbs = "".join(img("captures", f["path"]) if f["path"] else img("people", f["ref_path"]) for f in faces)
        ctx_row = db.conn().execute("SELECT context FROM events WHERE id IN (%s) AND context IS NOT NULL LIMIT 1"
                                    % ",".join("?" * len(a["event_ids"])), a["event_ids"]).fetchone()
        ctx_html = img("captures", ctx_row["context"], "ctx") if ctx_row else ""
        reason = ("Lần đầu xuất hiện" if a["reason"] == "first" else f"Quay lại sau {a['gap_days']} ngày")
        dirs = Counter(a["directions"]).most_common(1)
        direction = dirs[0][0] if dirs else None
        act = (f'<form class="inline" method="post" action="/stranger/{a["event_ids"][0]}/ack"><input type="hidden" name="on" value="{0 if a["acked"] else 1}">'
               f'<button class="small">{"Bỏ đánh dấu đã xem" if a["acked"] else "Đã xem"}</button></form>')
        cards.append(f"""<div class="visit"{' style="opacity:.55"' if a['acked'] else ''}><div><time>{a['start'][11:16]}</time>
<div class="muted">{a['start'][8:10]}/{a['start'][5:7]}</div>{badge(direction)}</div>
<div><div class="row">{person_link(p)}<span class="flag stranger">{e(reason)}</span>
<span class="muted">{e(p['apartment'] or '')} · {", ".join(ch_name(ch) for ch in a['channels'])}</span></div>
<div class="thumbs" style="margin-top:6px">{thumbs}{ctx_html}</div><div class="row" style="margin-top:6px">{act}</div></div></div>""")
    note = ""
    if learning:
        note = (f'<div class="card"><b>Đang trong giai đoạn học</b> đến {until:%d/%m/%Y}. '
                f'Trong {days} ngày đầu, người xuất hiện lần đầu chưa bị coi là lạ (lúc này ai cũng là "lần đầu"); '
                f'chỉ người quay lại sau ≥ {days} ngày mới được liệt kê.</div>')
    toggle = (f'<a class="btn" href="/strangers">Ẩn mục đã xem</a>' if show_all else f'<a class="btn" href="/strangers?all=1">Hiện cả mục đã xem</a>')
    body = f"""{f'<div class="flash">{e(flash)}</div>' if flash else ''}<h1>Người lạ</h1>
<p class="muted">Người xuất hiện sau ≥ {days} ngày không đến, hoặc lần đầu xuất hiện, trong 30 ngày qua. Số ngày chỉnh trong <a href="/settings">Cài đặt</a>.</p>
{note}<div class="row" style="margin-bottom:8px">{toggle}</div>
<div class="card">{''.join(cards) or '<p class="muted">Không có người lạ nào.</p>'}</div>"""
    return layout("Người lạ", body, "/strangers")


def page_suspects(q, flash=""):
    items = theft.evaluate(days_back=30)
    ppl = people_by_id({a["person_id"] for a in items if a["person_id"]})
    cards = []
    for a in items:
        p = ppl.get(a["person_id"])
        evids = [i for i in a["event_ids"] if i > 0] or [0]
        marks = ",".join("?" * len(evids))
        faces = db.conn().execute(
            f"SELECT * FROM faces WHERE event_id IN ({marks}) ORDER BY mask DESC, hat DESC, quality DESC LIMIT 5", evids).fetchall()
        thumbs = "".join(img("bodies", r["crop"]) for r in (
            db.conn().execute("SELECT crop FROM bodies WHERE id=?", (bid,)).fetchone() for bid in a.get("body_ids", ())) if r and r["crop"])
        thumbs += "".join(img("captures", f["path"]) if f["path"] else img("people", f["ref_path"]) for f in faces)
        ctx = db.conn().execute(f"SELECT context FROM events WHERE id IN ({marks}) AND context IS NOT NULL LIMIT 1", evids).fetchone()
        ctx_html = img("captures", ctx["context"], "ctx") if ctx else ""
        bikes = []
        for t in a["plates"]:
            owner = next((o for txt, o in a["others_bike"] if txt == t), None)
            own = people_by_id({owner}).get(owner) if owner else None
            bikes.append(f'<a class="plate" href="/vehicles?q={quote(t)}">{img("plates", plate_crop(t), "platepic")}<b>{e(pretty(t))}</b>'
                         + (f'<span class="muted">chủ: {e(db.display_name(own))}</span>' if own else "") + "</a>")
        reasons = "".join(f'<span class="flag linger">{e(r)}</span>' for r in a["reasons"])
        p_in = (ppl.get(a["in_person_id"]) or people_by_id({a["in_person_id"]}).get(a["in_person_id"])) if a["in_person_id"] else None
        who = person_link(p) if p else '<b>Người không rõ mặt</b>'
        if p_in and (not p or p_in["id"] != p["id"]):
            who += f' <span class="muted">/ lúc vào:</span> {person_link(p_in)}'

        cards.append(f"""<div class="visit"><div><time>{a['out_time'][11:16]}</time><div class="muted">{a['out_time'][8:10]}/{a['out_time'][5:7]}</div>
<div class="muted" style="font-size:12px">vào {a['in_time'][11:16]}</div>{badge('out')}</div>
<div><div class="row">{who}<b style="color:var(--out)">{a['score']} điểm</b>{reasons}
<span class="muted">{", ".join(ch_name(ch) for ch in a['channels'])}</span></div>
<div class="thumbs" style="margin-top:6px">{thumbs}{ctx_html}</div><div class="row" style="margin-top:6px">{''.join(bikes)}</div></div></div>""")
    body = f"""{f'<div class="flash">{e(flash)}</div>' if flash else ''}<h1>Nghi vấn trộm</h1>
<p class="muted">Người <b>đeo khẩu trang từ ngoài đi VÀO rồi trong vòng {int(theft.WINDOW.total_seconds() // 60)} phút đi RA</b> (30 ngày qua).
Đeo khẩu trang đi xe về rồi lên nhà, hoặc từ trong nhà đi ra, là bình thường và không bị liệt kê.
Có đọc được xe dắt ra thì gửi Telegram; không đọc được xe thì chỉ liệt kê để xem lại.
Ngoài ra: người <b>đi vào mà không thấy mặt</b> (che kín) rồi người <b>cùng dáng, cùng quần áo</b> đi ra kèm xe máy trong {int(theft.WINDOW.total_seconds() // 60)} phút.
Điểm để xếp mức độ: khẩu trang 2 · dắt xe ra +3 · xe của người khác +3 · người lạ/hiếm khi thấy +2 · ban đêm +1 · đội mũ +1.
Đây là gợi ý để xem lại ảnh, không phải kết luận. Nhận biết khẩu trang cần ảnh màu; ai che kín đến mức không thấy mặt thì chưa bắt được.</p>
<div class="card">{''.join(cards) or '<p class="muted">Không có lượt nào đáng ngờ.</p>'}</div>"""
    return layout("Nghi vấn", body, "/suspects")


def page_casing(q, flash=""):
    items = casing.evaluate(days_back=14)
    cards = []
    for a in items:
        ppl = people_by_id(set(a["persons"]))
        who = " ".join(person_link(p) for p in ppl.values()) or '<b>Người không rõ mặt</b>'
        crops = "".join(img("bodies", cr) for cr in a["crops"])
        faces = ""
        if a["persons"]:
            ev = db.conn().execute(
                "SELECT f.path FROM faces f JOIN bodies b ON b.face_event=f.event_id WHERE b.id IN (%s) AND f.path IS NOT NULL LIMIT 4"
                % ",".join("?" * len(a["body_ids"])), a["body_ids"]).fetchall()
            faces = "".join(img("captures", r["path"]) for r in ev)
        lvl = "stranger" if a["level"] == "Cao" else "linger"
        reasons = "".join(f'<span class="flag linger">{e(r)}</span>' for r in a["reasons"])
        cards.append(f"""<div class="visit"><div><time>{a['start'][11:16]}</time><div class="muted">{a['start'][8:10]}/{a['start'][5:7]}</div>
<div class="muted" style="font-size:12px">đến {a['end'][11:16]}</div></div>
<div><div class="row"><span class="flag {lvl}">Mức nghi: {e(a['level'])}</span><b style="color:var(--out)">{a['score']} điểm</b>{who}
<span class="muted">{", ".join(ch_name(ch) for ch in a['channels'])}</span></div>
<div class="row" style="margin-top:4px">{reasons}</div>
<div class="thumbs" style="margin-top:6px">{crops}{faces}</div></div></div>""")
    quiet = ", ".join(f"{a}–{b}" for a, b in casing.quiet_ranges()) or "chưa đặt"
    body = f"""{f'<div class="flash">{e(flash)}</div>' if flash else ''}<h1>Nghi trộm (lảng vảng ngoài cửa)</h1>
<p class="muted">Người <b>loanh quanh, quay đi quay lại ở ngõ/sân trước cửa</b> (Kênh {", ".join(map(str, casing.yard_channels()))}) mà <b>không vào nhà</b>, 14 ngày qua.
Các lần qua lại được ghép theo dáng người và quần áo, nên vẫn nhận ra khi không thấy mặt. Ai vào nhà hoặc từ trong nhà đi ra trong khoảng đó thì bỏ qua.
Điểm: loanh quanh +2/+3 · quay đi quay lại +2 · không vào nhà +2 · giờ vắng ({e(quiet)}) +2 · che/không thấy mặt +1 · không phải cư dân đã đặt tên +1 (cư dân −3).
Mức <b>Trung bình</b> ≥ 6, <b>Cao</b> ≥ 8. Đây là gợi ý để xem lại ảnh, không phải kết luận.</p>
<div class="card">{''.join(cards) or '<p class="muted">Không có ai lảng vảng đáng ngờ.</p>'}</div>"""
    return layout("Nghi trộm", body, "/casing")


def page_settings(q, flash=""):
    c = db.conn()
    rows = []
    for ch in CHANNELS:
        cur = db.get_setting(f"ch{ch}_toward", "")
        ctx = c.execute("SELECT context FROM events WHERE channel=? AND context IS NOT NULL ORDER BY start DESC LIMIT 1", (ch,)).fetchone()
        pic = img("captures", ctx["context"], "ctx") if ctx else '<div class="noimg ctx" style="width:150px">chưa có ảnh</div>'
        opts = "".join(
            f'<option value="{v}" {"selected" if cur == v else ""}>{label}</option>'
            for v, label in (("", "Chưa đặt (Không rõ)"), ("in", "VÀO toà nhà"), ("out", "RA khỏi toà nhà"))
        )
        rows.append(f"""<div class="card row">{pic}<div><b>{e(ch_name(ch))}</b><label>Người đi về phía camera (thấy mặt) nghĩa là</label>
<select name="ch{ch}">{opts}</select></div></div>""")
    body = f"""{f'<div class="flash">{e(flash)}</div>' if flash else ''}<h1>Cài đặt</h1>
<form method="post" action="/settings"><h2>Hướng ra / vào của từng camera</h2>
<p class="muted">Camera chỉ thấy mặt khi người đi về phía nó. Ví dụ camera đặt trong sảnh nhìn ra cửa: ai đi về phía camera là đang VÀO.
Người đi xa dần (mặt nhỏ dần) được tính hướng ngược lại. Đổi cài đặt sẽ tính lại cả các lượt cũ.</p>
{''.join(rows)}
<h2>Người lạ</h2><label>Coi là người lạ nếu không đến từ (ngày)</label>
<input name="stranger_days" type="number" min="1" max="365" value="{strangers.threshold_days()}" style="width:100px">
<h2>Giờ vắng (dùng cho Nghi trộm)</h2><label>Các khoảng giờ, cách nhau bằng dấu phẩy (VD 12:00-14:00,23:00-05:00)</label>
<input name="quiet_hours" value="{e(db.get_setting("quiet_hours", casing.DEFAULT_QUIET))}" style="width:320px">
<h2>Báo cáo Telegram</h2>
<label class="row" style="margin:6px 0;color:var(--fg)"><input type="checkbox" name="alert_stranger" value="1" {"checked" if db.get_setting("alert_stranger", "1") == "1" else ""}> Gửi ảnh mỗi khi có người lạ</label>
<label class="row" style="margin:6px 0;color:var(--fg)"><input type="checkbox" name="alert_theft" value="1" {"checked" if db.get_setting("alert_theft", "1") == "1" else ""}> Gửi ảnh mỗi khi có lượt nghi vấn trộm</label>
<label class="row" style="margin:6px 0;color:var(--fg)"><input type="checkbox" name="alert_casing" value="1" {"checked" if db.get_setting("alert_casing", "1") == "1" else ""}> Gửi ảnh mỗi khi có người lảng vảng (Nghi trộm)</label>
<input type="hidden" name="alerts_form" value="1">
<div style="margin-top:12px"><button class="primary">Lưu</button></div></form>"""
    return layout("Cài đặt", body, "/settings")


LIVE_JS = """
for (const box of document.querySelectorAll('.live')) {
  const img = box.querySelector('img'), st = box.querySelector('.live-st'), ch = box.dataset.ch;
  let url = null, fails = 0;
  async function tick() {
    if (document.hidden) return setTimeout(tick, 1000);
    // A request that hangs (flaky network) must not freeze the view: give up after 5 s and retry.
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 5000);
    try {
      const r = await fetch('/live.jpg?ch=' + ch + '&t=' + Date.now(), {cache: 'no-store', signal: ctl.signal});
      if (!r.ok) throw new Error(r.status);
      const u = URL.createObjectURL(await r.blob());
      img.src = u; if (url) URL.revokeObjectURL(url); url = u;
      fails = 0; st.textContent = 'Trực tiếp · hình lúc ' + (r.headers.get('X-Frame-Time') || '');
    } catch (err) {
      if (++fails > 4) st.textContent = 'Mất hình từ camera — đang thử lại…';
    } finally {
      clearTimeout(timer);
    }
    setTimeout(tick, 300);
  }
  tick();
  box.querySelector('button').onclick = () => img.requestFullscreen && img.requestFullscreen();
}
"""


def page_watch(q, flash=""):
    """People watched closely: Telegram on every appearance (alerts.watched)."""
    c = db.conn()
    ids = db.watch_ids()
    ppl = people_by_id(set(ids))
    week_ago = (date.today() - timedelta(days=6)).isoformat()
    rows = []
    for pid in ids:
        p = ppl.get(pid)
        if not p:
            continue
        days = defaultdict(list)
        for v in load_visits(week_ago, "9999", pid):
            days[v["start"][:10]].append(v)
        log = "".join(f'<div><span class="muted">{e(period_label(d, "day"))}:</span> {tchips(vs_, None)}</div>'
                      for d, vs_ in sorted(days.items(), reverse=True)) or '<span class="muted">Không xuất hiện trong 7 ngày qua.</span>'
        last = (p["last_seen"] or "")[:16].replace("T", " ")
        rows.append(f"""<div class="card"><div class="row" style="justify-content:space-between">{person_link(p)}
<span class="muted">gần nhất {e(last) or '–'}</span>
<form class="inline" method="post" action="/watch"><input type="hidden" name="pid" value="{pid}"><input type="hidden" name="on" value="0">
<button class="small danger">Bỏ theo dõi</button></form></div><div style="margin-top:8px">{log}</div></div>""")
    others = c.execute("SELECT id, name FROM people ORDER BY name IS NULL OR name='', name, id").fetchall()
    opts = "".join(f'<option value="{o["id"]}">{e(db.display_name(o))}</option>' for o in others if o["id"] not in ids)
    kinds = os.environ.get("ALERT_KINDS", "stranger,theft,casing").split(",")
    warn = "" if "watch" in kinds else '<div class="flash" style="color:var(--out);background:var(--out-bg)">Thông báo "theo dõi riêng" đang tắt: thêm <b>watch</b> vào ALERT_KINDS trong .env.</div>'
    body = f"""{f'<div class="flash">{e(flash)}</div>' if flash else ''}{warn}<h1>Theo dõi riêng ({len(rows)})</h1>
<p class="muted">Mỗi lần những người này xuất hiện trước camera, hệ thống gửi Telegram "🔔 … vừa xuất hiện lúc …" kèm ảnh.
Ngồi yên liên tục trong khung hình thì không báo lặp; đi khỏi rồi quay lại sau 3 phút trở lên thì báo lần nữa.</p>
<form class="row" method="post" action="/watch" style="margin-bottom:16px"><input type="hidden" name="on" value="1">
<select name="pid" required><option value="">— chọn người —</option>{opts}</select><button class="primary">Thêm vào theo dõi</button></form>
{''.join(rows) or '<p class="muted">Chưa theo dõi ai.</p>'}
<p class="muted">Người chưa có trong danh sách thì thêm ở trang <a href="/people">Người</a> và tải ảnh mẫu trước. Các ô giờ là các lượt trong 7 ngày qua.</p>"""
    return layout("Theo dõi riêng", body, "/watch")


UPLOAD_JS = r"""
(() => {
  const inp = document.getElementById('upfiles'), st = document.getElementById('upst');
  if (!inp) return;
  // Shrink in the browser: phone photos are several MB, the server only needs the face.
  const shrink = file => new Promise((ok, fail) => {
    const url = URL.createObjectURL(file), im = new Image();
    im.onload = () => {
      const k = Math.min(1, 1600 / Math.max(im.naturalWidth, im.naturalHeight));
      const cv = document.createElement('canvas');
      cv.width = Math.round(im.naturalWidth * k); cv.height = Math.round(im.naturalHeight * k);
      cv.getContext('2d').drawImage(im, 0, 0, cv.width, cv.height);
      URL.revokeObjectURL(url);
      cv.toBlob(b => b ? ok(b) : fail(), 'image/jpeg', 0.9);
    };
    im.onerror = () => { URL.revokeObjectURL(url); fail(); };
    im.src = url;
  });
  inp.addEventListener('change', async () => {
    const files = [...inp.files], bad = [];
    let ok = 0;
    for (const [i, f] of files.entries()) {
      st.textContent = `Đang tải ${i + 1}/${files.length}…`;
      let err;
      try {
        const r = await fetch(`/person/${inp.dataset.pid}/upload`, {method: 'POST', body: await shrink(f),
                                                                     headers: {'Content-Type': 'image/jpeg'}});
        err = r.ok ? (await r.json()).error : 'lỗi mạng';
      } catch { err = 'không đọc được ảnh'; }
      if (err) bad.push(`${f.name}: ${err}`); else ok++;
    }
    const msg = `Đã thêm ${ok}/${files.length} ảnh` + (bad.length ? `. Bỏ qua: ${bad.join('; ')}` : '');
    location.href = location.pathname + '?msg=' + encodeURIComponent(msg);
  });
})();
"""


def page_live(q):
    """Live camera view: capture writes frames only while this page is open (db.LIVE_DIR)."""
    chans = active_channels()
    boxes = "".join(
        f'''<div class="live card" data-ch="{c}"><div class="live-head"><b>{e(ch_name(c))}</b><span class="live-st muted">Đang kết nối…</span>
<span class="sp"></span><button type="button">Toàn màn hình</button></div><img alt="Camera kênh {c}"></div>'''
        for c in chans)
    body = f"""<h1>Xem trực tiếp</h1>
<style>.live{{padding:12px;margin-bottom:16px}} .live-head{{display:flex;gap:12px;align-items:center;margin-bottom:8px;flex-wrap:wrap}}
.live-head .sp{{flex:1}} .live img{{display:block;width:100%;aspect-ratio:16/9;background:#000;border-radius:8px;object-fit:contain}}</style>
{boxes}
<p class="muted">Khoảng 3 hình/giây — đúng những khung hình phần mềm đang phân tích. Camera chỉ gửi hình khi trang này đang mở.</p>
<script>{LIVE_JS}</script>"""
    return layout("Trực tiếp", body, "/live")
