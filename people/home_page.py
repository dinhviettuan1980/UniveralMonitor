"""/home: the person who needs watching most, the rooms right now, the last 24 hours, last night."""
import os
import time
from collections import defaultdict
from datetime import date, datetime, timedelta

import db
import homewatch as hw
import web
from web import e

STATE_COLORS = {"floor": "#d92d20", "bed": "#7a5af8", "up": "#12b76a", "light": "#f79009", "dark": "#344054",
                "empty": "var(--line)", "none": "transparent"}
STATE_LABELS = {"floor": "Nằm dưới sàn", "bed": "Trên giường", "up": "Có người (không ở giường)",
                "light": "Đèn nhà vệ sinh sáng", "dark": "Tối, không thấy ai", "empty": "Sáng, không thấy ai",
                "none": "Không có dữ liệu"}

CSS = """
.hgrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:12px}
.snap{width:100%;aspect-ratio:16/9;object-fit:contain;background:#000;border-radius:8px;display:block}
.now b{font-size:16px} .warn{color:var(--out);background:var(--out-bg);padding:6px 10px;border-radius:8px;margin-top:8px}
.tl{display:flex;height:22px;border-radius:5px;overflow:hidden;border:1px solid var(--line)} .tl i{flex:1;min-width:0}
.tlh{display:flex;justify-content:space-between;font-size:11px;color:var(--muted);margin-top:2px}
.legend{display:flex;gap:12px;flex-wrap:wrap;font-size:12px;color:var(--muted)} .legend i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:4px;vertical-align:-1px}
pre.report{white-space:pre-wrap;font:inherit;margin:0}
"""


def _state(ch, bucket, thr):
    if not bucket:
        return "none"
    if any(r["floor"] for r in bucket):
        return "floor"
    if ch == hw.BATH_CHANNEL and sum(r["bright"] for r in bucket) / len(bucket) >= thr:
        return "light"
    if any(r["in_bed"] for r in bucket):
        return "bed"
    if any(r["people"] for r in bucket):
        return "up"
    return "dark" if sum(r["bright"] for r in bucket) / len(bucket) < hw.DARK else "empty"


def timeline(ch, now, thr):
    start = now - 86400
    buckets = defaultdict(list)
    for r in hw.rows(ch, start, now):
        buckets[int((r["ts"] - start) // 300)].append(r)
    cells = "".join(f'<i style="background:{STATE_COLORS[s]}" title="{datetime.fromtimestamp(start + i * 300):%H:%M} · {STATE_LABELS[s]}"></i>'
                    for i in range(288) for s in [_state(ch, buckets.get(i), thr)])
    marks = "".join(f"<span>{datetime.fromtimestamp(start + k * 4 * 3600):%H:%M}</span>" for k in range(7))
    return f'<div class="tl">{cells}</div><div class="tlh">{marks}</div>'


def now_text(ch, thr):
    r = hw.latest(ch)
    if not r:
        return '<span class="muted">Chưa có dữ liệu từ camera này.</span>'
    age = time.time() - r["ts"]
    if age > 120:
        return f'<span class="warn">Mất hình từ {hw.hm(r["ts"])} ({hw.dur(age)} trước)</span>'
    if r["floor"]:
        what = "<b style='color:#d92d20'>Có người nằm dưới sàn!</b>"
    elif r["in_bed"]:
        what = "<b>Có người trên giường</b>"
    elif r["people"]:
        what = f"<b>{r['people']} người</b>" + (" (nằm)" if r["lying"] else "")
    else:
        what = "<b>Không thấy ai</b>"
    light = "sáng" if r["bright"] >= hw.DARK else "tối"
    if ch == hw.BATH_CHANNEL:
        light = "đèn nhà vệ sinh sáng" if r["bright"] >= thr else light
    return f'{what} <span class="muted">· {light} ({r["bright"]:.0f}) · lúc {hw.hm(r["ts"])}</span>'


def page(q, flash=""):
    now = time.time()
    c = db.conn()
    thr = hw.bath_threshold(now)
    fid = hw.focus_id()
    focus = c.execute("SELECT * FROM people WHERE id=?", (fid,)).fetchone() if fid else None
    people = c.execute("SELECT id, name, kind FROM people ORDER BY kind IS NULL, name IS NULL OR name='', name, id").fetchall()
    opts = "".join(f'<option value="{p["id"]}"{" selected" if p["id"] == fid else ""}>{"🦜 " if p["kind"] == "bird" else ""}{e(db.display_name(p))}</option>'
                   for p in people)
    bird_report = hw.bird_text()
    if focus and focus["kind"] == "bird":
        who = f'<div class="row"><b style="font-size:16px">🦜 {e(focus["name"] or "Con vẹt")}</b><span class="muted">quan sát bằng camera cạnh lồng</span></div>'
    elif focus:
        last = c.execute("SELECT start, channel FROM events WHERE person_id=? ORDER BY start DESC LIMIT 1", (fid,)).fetchone()
        seen = f"Nhận ra mặt lần cuối {last['start'][11:16]} {last['start'][8:10]}/{last['start'][5:7]} ở {e(web.ch_name(last['channel']))}" if last else "Chưa nhận ra mặt lần nào"
        who = f'<div class="row">{web.person_link(focus)}<span class="muted">{seen}</span></div>'
    else:
        who = '<p class="muted">Chưa chọn ai. Chọn người ở ô bên dưới (người chưa có thì thêm ở trang <a href="/people">Người</a> và tải ảnh mẫu).</p>'

    chans = list(web.CHANNELS)
    cards = []
    for ch in chans:
        zone = hw.bed_zone(ch)
        warn = ""
        if ch == hw.BED_CHANNEL and not zone:
            warn = '<div class="warn">Chưa đánh dấu giường: chưa báo được "nằm dưới sàn" ở phòng này.</div>'
        snap = hw.SNAP_DIR / f"ch{ch}.jpg"
        pic = (f'<img class="snap" src="/img/snaps/ch{ch}.jpg?t={int(snap.stat().st_mtime)}" alt="{e(web.ch_name(ch))}">'
               if snap.exists() else '<div class="noimg snap">chưa có hình</div>')
        cards.append(f"""<div class="card now"><div class="row" style="justify-content:space-between"><b>{e(web.ch_name(ch))}</b>
<a class="btn small" href="/home/zone?ch={ch}">{'Sửa vùng giường' if zone else 'Đánh dấu giường'}</a></div>
<div style="margin:8px 0">{pic}</div><div>{now_text(ch, thr)}</div>{warn}</div>""")

    tls = "".join(f'<div style="margin-bottom:10px"><div class="muted" style="margin-bottom:2px">{e(web.ch_name(ch))}</div>{timeline(ch, now, thr)}</div>'
                  for ch in chans)
    legend = "".join(f'<span><i style="background:{STATE_COLORS[k]}"></i>{STATE_LABELS[k]}</span>'
                     for k in ("bed", "up", "floor", "light", "dark", "empty"))

    n = hw.night(date.today(), now)
    report = hw.night_text(n, hw.focus_name())

    # Everyone recognised today: whoever is in view is observed.
    today = date.today().isoformat()
    vs = web.load_visits(today, (date.today() + timedelta(days=1)).isoformat())
    by = defaultdict(list)
    for v in vs:
        by[v["person_id"]].append(v)
    ppl = web.people_by_id(set(by))
    seen_rows = "".join(f'<div class="row" style="margin:6px 0">{web.person_link(ppl[pid])}<span>{web.tchips(sorted(by[pid], key=lambda v: v["start"]), None)}</span></div>'
                        for pid in sorted(by, key=lambda p: -len(by[p])) if pid in ppl) or '<p class="muted">Hôm nay chưa nhận ra mặt ai.</p>'

    alerts = "".join(f'<div style="padding:6px 0;border-top:1px solid var(--line)"><span class="muted">{datetime.fromtimestamp(a["ts"]):%H:%M %d/%m}</span> '
                     f'{e(a["text"].splitlines()[0])}</div>' for a in hw.recent_alerts(15)) or '<p class="muted">Chưa có cảnh báo nào.</p>'

    bird_rows = "".join(f"""<form class="row" method="post" action="/home/bird" style="margin:4px 0"><input type="hidden" name="id" value="{b['id']}">
<span>🦜</span><input name="name" value="{e(b['name'] or '')}" required><button class="small">Đổi tên</button>
<button class="small danger" name="delete" value="1">Xoá</button></form>""" for b in hw.birds())
    bird_web = os.environ.get("BIRD_WEB", "")
    bird_card = f"""<h2>🦜 {e(hw.bird_label())}</h2><div class="card">
<pre class="report">{e(bird_report) if bird_report else 'Chưa lấy được báo cáo từ phần quan sát vẹt (BIRD_URL).'}</pre>
{f'<p><a href="{e(bird_web)}">Mở trang quan sát vẹt</a></p>' if bird_web else ''}
<div style="margin-top:10px">{bird_rows}</div>
<form class="row" method="post" action="/home/bird" style="margin-top:6px"><input name="name" placeholder="Tên con vẹt" required>
<button>{'Thêm vẹt' if hw.birds() else 'Đặt tên cho vẹt'}</button></form></div>"""
    usual, learned = hw.usual_wake()
    auto_thr = "" if float(hw.cfg("bath_light") or 0) > 0 else f" (tự động: hiện là {thr:.0f})"
    kinds = os.environ.get("ALERT_KINDS", "").split(",")
    off = "" if "home" in kinds else '<div class="warn">Cảnh báo ở nhà đang tắt: thêm <b>home</b> vào ALERT_KINDS trong .env.</div>'
    body = f"""<style>{CSS}</style>{f'<div class="flash">{e(flash)}</div>' if flash else ''}{off}
<h1>Người cần quan sát</h1>
<div class="card">{who}
<form class="row" method="post" action="/home/focus" style="margin-top:10px"><select name="pid"><option value="">— chọn người —</option>{opts}</select>
<button class="primary">Chọn</button></form>
<p class="muted" style="margin:8px 0 0">Chọn được cả người lẫn vẹt. Ai xuất hiện trước camera cũng được nhận diện và ghi lại. Báo nguy hiểm (nằm dưới sàn, ở nhà vệ sinh quá lâu) áp dụng cho bất kỳ ai.
Giờ dậy và báo cáo sáng là của người được chọn ở đây. Không thấy ai thì không báo.</p></div>

<h2>Bây giờ</h2><div class="hgrid">{''.join(cards)}</div>

<h2>24 giờ qua</h2><div class="card">{tls}<div class="legend">{legend}</div></div>

<h2>Đêm qua</h2><div class="card"><pre class="report">{e(report)}</pre>
<div class="row" style="margin-top:10px"><form class="inline" method="post" action="/home/report"><button>Gửi báo cáo sáng qua Telegram ngay</button></form>
<form class="inline" method="post" action="/home/test"><button>Thử Telegram</button></form></div></div>

{bird_card}

<h2>Hôm nay nhận ra ai</h2><div class="card">{seen_rows}</div>

<h2>Cảnh báo gần đây</h2><div class="card">{alerts}</div>

<h2>Cài đặt</h2><form class="card" method="post" action="/home/settings"><div class="fields">
<div><label>Giờ dậy thường ngày</label><input name="wake_by" value="{e(hw.cfg('wake_by'))}" placeholder="07:30"></div>
<div><label>Báo "chưa dậy" sau giờ dậy (phút)</label><input name="wake_grace" value="{e(hw.cfg('wake_grace'))}"></div>
<div><label>Giờ gửi báo cáo sáng</label><input name="report_at" value="{e(hw.cfg('report_at'))}" placeholder="09:30"></div>
<div><label>Nhà vệ sinh sáng đèn quá (phút) thì báo</label><input name="bath_max" value="{e(hw.cfg('bath_max'))}"></div>
<div><label>Giờ áp dụng luật nhà vệ sinh (trống = cả ngày)</label><input name="bath_hours" value="{e(hw.cfg('bath_hours'))}" placeholder="20:00-08:00"></div>
<div><label>Độ sáng coi là đèn nhà vệ sinh bật (0 = tự động{auto_thr})</label><input name="bath_light" value="{e(hw.cfg('bath_light'))}"></div>
</div><p class="muted">Giờ dậy dùng để báo đang là {e(usual)} ({'học từ các đêm trước' if learned else 'theo ô bên trên, sau 3 đêm có dữ liệu sẽ tự học'}).</p>
<button class="primary">Lưu</button></form>"""
    return web.layout("Người cần quan sát", body, "/home")


ZONE_JS = """
const pic = document.getElementById('zpic'), box = document.getElementById('zbox'), f = document.getElementById('zform');
let pts = [];
function draw(){
  if (pts.length < 2) { box.hidden = true; return; }
  const [a, b] = pts, x0 = Math.min(a[0], b[0]), y0 = Math.min(a[1], b[1]);
  Object.assign(box.style, {left: x0 * 100 + '%', top: y0 * 100 + '%', width: Math.abs(a[0] - b[0]) * 100 + '%', height: Math.abs(a[1] - b[1]) * 100 + '%'});
  box.hidden = false;
  f.zone.value = [a[0], a[1], b[0], b[1]].map(v => v.toFixed(3)).join(',');
  f.querySelector('button.primary').disabled = false;
}
pic.addEventListener('click', ev => {
  const r = pic.getBoundingClientRect();
  const p = [(ev.clientX - r.left) / r.width, (ev.clientY - r.top) / r.height];
  pts = pts.length >= 2 ? [p] : [...pts, p];
  document.getElementById('zst').textContent = pts.length === 1 ? 'Giờ bấm vào góc đối diện của giường.' : 'Được rồi, bấm Lưu. Bấm lại để vẽ lại.';
  draw();
});
const cur = f.dataset.cur;
if (cur) { const v = cur.split(',').map(Number); pts = [[v[0], v[1]], [v[2], v[3]]]; draw(); f.querySelector('button.primary').disabled = true; }
"""


def page_zone(q):
    ch = int(q.get("ch") or hw.BED_CHANNEL)
    z = hw.bed_zone(ch)
    snap = hw.SNAP_DIR / f"ch{ch}.jpg"
    if not snap.exists():
        body = f'<h1>Đánh dấu giường · {e(web.ch_name(ch))}</h1><p class="muted">Chưa có hình từ camera này. Đợi camera chạy vài giây rồi tải lại trang.</p>'
        return web.layout("Đánh dấu giường", body, "/home")
    body = f"""<h1>Đánh dấu giường · {e(web.ch_name(ch))}</h1>
<p>Bấm vào <b>một góc của giường</b>, rồi bấm vào <b>góc đối diện</b>. Lấy cả phần đệm, gối và chăn. Người nằm trong khung này là đang ở trên giường;
nằm ngoài khung là <b>nằm dưới sàn</b>, nằm quá {hw.FLOOR_SECONDS} giây thì gửi Telegram.</p>
<p class="muted" id="zst">Hình chụp lúc {datetime.fromtimestamp(snap.stat().st_mtime):%H:%M:%S}. Đặt lại camera thì phải đánh dấu lại.</p>
<div style="position:relative;max-width:960px"><img id="zpic" src="/img/snaps/ch{ch}.jpg?t={int(snap.stat().st_mtime)}" style="width:100%;display:block;border-radius:8px;cursor:crosshair">
<div id="zbox" hidden style="position:absolute;border:3px solid #d444f1;background:rgba(212,68,241,.18);pointer-events:none"></div></div>
<form id="zform" class="row" method="post" action="/home/zone" data-cur="{','.join(f'{v:.3f}' for v in z) if z else ''}" style="margin-top:12px">
<input type="hidden" name="ch" value="{ch}"><input type="hidden" name="zone" value="">
<button class="primary" disabled>Lưu vùng giường</button><button name="clear" value="1">Xoá vùng</button><a class="btn" href="/home">Quay lại</a></form>
<script>{ZONE_JS}</script>"""
    return web.layout("Đánh dấu giường", body, "/home")


def save_settings(f):
    """Returns the message for the page."""
    bad = []
    for key in ("wake_by", "report_at"):
        v = (f.get(key) or "").strip()
        try:
            datetime.strptime(v, "%H:%M")
            db.set_setting(f"home_{key}", v)
        except ValueError:
            bad.append(key)
    for key in ("wake_grace", "bath_max", "bath_light"):
        v = (f.get(key) or "").strip()
        if v.isdigit():
            db.set_setting(f"home_{key}", v)
        else:
            bad.append(key)
    hours = (f.get("bath_hours") or "").replace(" ", "")
    try:
        if hours:
            a, b = hours.split("-")
            datetime.strptime(a, "%H:%M"), datetime.strptime(b, "%H:%M")
        db.set_setting("home_bath_hours", hours)
    except ValueError:
        bad.append("bath_hours")
    return "Đã lưu" if not bad else "Đã lưu, trừ ô sai định dạng: " + ", ".join(bad)


def save_zone(f):
    ch = f.get("ch", "")
    if not ch.isdigit():
        return "Kênh không hợp lệ"
    if f.get("clear"):
        db.set_setting(f"bed_zone_{ch}", "")
        return "Đã xoá vùng giường"
    try:
        vals = [min(1.0, max(0.0, float(x))) for x in f.get("zone", "").split(",")]
        assert len(vals) == 4 and abs(vals[0] - vals[2]) > 0.03 and abs(vals[1] - vals[3]) > 0.03
    except (ValueError, AssertionError):
        return "Vùng giường không hợp lệ, vẽ lại"
    db.set_setting(f"bed_zone_{ch}", ",".join(f"{v:.3f}" for v in vals))
    return "Đã lưu vùng giường (áp dụng từ hình tiếp theo)"


def save_bird(f):
    c = db.conn()
    name = (f.get("name") or "").strip()[:100]
    bid = f.get("id", "")
    if bid.isdigit() and f.get("delete"):
        c.execute("DELETE FROM people WHERE id=? AND kind='bird'", (int(bid),))
        c.commit()
        return "Đã xoá"
    if not name:
        return "Chưa nhập tên"
    if bid.isdigit():
        c.execute("UPDATE people SET name=? WHERE id=? AND kind='bird'", (name, int(bid)))
    else:
        c.execute("INSERT INTO people(name, kind, created) VALUES(?, 'bird', ?)", (name, datetime.now().isoformat(timespec="seconds")))
    c.commit()
    return f"Đã lưu tên vẹt: {name}"
