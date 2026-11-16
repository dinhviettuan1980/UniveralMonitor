"""Home version (HomeCam): watch the rooms around the clock and the one person who needs it most.

Rule of thumb: whoever is in view is observed. Danger rules apply to anyone; habit rules
(wake time, the morning report) belong to the focus person picked on /home. Nobody in
view is never an alert by itself.

Capture side (RoomSampler, one per channel, on when ROOM_SAMPLE > 0): every ROOM_SAMPLE
seconds, also when nothing moves and in the dark, one row in room_log: brightness, the
motion since the last row, how many people the body detector sees, how many lie down,
whether someone is inside the bed zone, whether someone lies outside it ("floor").
The latest frame is kept as snaps/ch<N>.jpg (overwritten, with boxes and bed zone drawn).

Web side (loop, when ALERT_KINDS contains "home"), every 30 s:
  floor   anyone lying outside the bed zone for FLOOR_SECONDS           -> Telegram at once
  bath    bathroom light on longer than BATH_MAX_MIN (in BATH_HOURS)     -> Telegram
  wakeup  focus person still in bed WAKE_GRACE_MIN after the usual time -> Telegram
  report  at REPORT_AT: last night of the focus person + the parrot (BirdMonitor /api/report)
"""
import json
import logging
import os
import statistics
import time
import urllib.request
from datetime import date, datetime, timedelta

import db

log = logging.getLogger("homewatch")


def _load_env():
    """Settings below are read at import, which can come before capture.py loads .env."""
    env = db.ROOT / ".env"
    if env.exists():
        for line in env.read_text(encoding="utf-8").splitlines():
            if "=" in line and not line.startswith("#"):
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip())


_load_env()


def _env_int(k, d):
    try:
        return int(os.environ.get(k, d))
    except ValueError:
        return int(d)


ROOM_SAMPLE = float(os.environ.get("ROOM_SAMPLE", "0"))          # seconds between rows; 0 = off (building, office)
BED_CHANNEL = _env_int("BED_CHANNEL", "10")                      # the bedroom: lying inside the bed zone is normal
BATH_CHANNEL = _env_int("BATH_CHANNEL", "11")                    # camera looking at the bathroom door
FLOOR_SECONDS = _env_int("FLOOR_SECONDS", "30")
LIE_RATIO = float(os.environ.get("LIE_RATIO", "1.15"))           # person box this much wider than tall = lying
DARK = float(os.environ.get("DARK", "35"))                       # mean grey below this = lights off
RESTLESS = float(os.environ.get("RESTLESS", "0.01"))             # share of changed pixels that counts as moving in bed
KEEP_DAYS = _env_int("ROOM_KEEP_DAYS", "30")
SNAP_DIR = db.ROOT / "snaps"

# Changeable on /home (settings table), env gives the default.
DEFAULTS = {
    "wake_by": os.environ.get("WAKE_BY", "07:30"),            # used until 3 nights are known, then the learned time
    "wake_grace": os.environ.get("WAKE_GRACE_MIN", "60"),
    "report_at": os.environ.get("REPORT_AT", "09:30"),
    "bath_max": os.environ.get("BATH_MAX_MIN", "40"),
    "bath_light": os.environ.get("BATH_LIGHT", "0"),          # 0 = automatic
    "bath_hours": os.environ.get("BATH_HOURS", "20:00-08:00"),  # empty = all day
}

SCHEMA = """
CREATE TABLE IF NOT EXISTS room_log (
    channel INTEGER NOT NULL,
    ts REAL NOT NULL,        -- epoch seconds
    bright REAL,             -- mean grey 0-255
    motion REAL,             -- largest share of changed pixels between frames since the last row
    people INTEGER,          -- person boxes
    lying INTEGER,           -- of which lying (box wider than tall)
    in_bed INTEGER,          -- of which inside the bed zone
    floor INTEGER            -- of which lying outside the bed zone
);
CREATE INDEX IF NOT EXISTS room_log_ch_ts ON room_log(channel, ts);
CREATE TABLE IF NOT EXISTS home_alerts (
    key TEXT PRIMARY KEY,
    kind TEXT,
    ts REAL,
    text TEXT
);
"""


def conn():
    c = db.conn()
    c.executescript(SCHEMA)
    return c


def cfg(key):
    return db.get_setting(f"home_{key}") or DEFAULTS[key]


def focus_id():
    v = db.get_setting("focus_person")
    if v and v.isdigit():
        return int(v)
    ids = db.watch_ids()
    return ids[0] if ids else None


def birds():
    """The parrot(s): subjects of kind 'bird', named on /home. Their day comes from the bird service."""
    return db.conn().execute("SELECT * FROM people WHERE kind='bird' ORDER BY id").fetchall()


def focus_is_bird():
    pid = focus_id()
    return bool(pid) and db.conn().execute("SELECT 1 FROM people WHERE id=? AND kind='bird'", (pid,)).fetchone() is not None


def bird_label():
    b = birds()
    return " & ".join(x["name"] for x in b if x["name"]) or "Con vẹt"


def focus_name():
    pid = focus_id()
    p = db.conn().execute("SELECT * FROM people WHERE id=?", (pid,)).fetchone() if pid else None
    return db.display_name(p) if p else "Người cần quan sát"


def bed_zone(ch):
    """(x0, y0, x1, y1) as shares of the frame, or None."""
    v = db.get_setting(f"bed_zone_{ch}")
    try:
        x0, y0, x1, y1 = (float(x) for x in v.split(","))
        return (min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1))
    except (AttributeError, ValueError):
        return None


def in_hours(spec, t):
    """"20:00-08:00" contains t (datetime)? Empty spec = always."""
    if not spec:
        return True
    a, _, b = spec.partition("-")
    hm = t.strftime("%H:%M")
    return a <= hm < b if a <= b else hm >= a or hm < b


def hm(ts):
    return datetime.fromtimestamp(ts).strftime("%H:%M")


def dur(seconds):
    m = int(round(seconds / 60))
    return f"{m // 60} giờ {m % 60:02d} phút" if m >= 60 else f"{m} phút"


# ---------------------------------------------------------------- capture side

class RoomSampler:
    def __init__(self, ch, detector, lock):
        self.ch, self.det, self.lock = ch, detector, lock
        self.next = 0.0
        self.prev = None
        self.motion = 0.0
        self.pruned = 0.0

    def observe(self, frame, now):
        import cv2
        import numpy as np
        small = cv2.cvtColor(cv2.resize(frame, (160, 90), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY)
        if self.prev is not None:
            moved = np.count_nonzero(cv2.absdiff(small, self.prev) > 18) / small.size
            self.motion = max(self.motion, float(moved))
        self.prev = small
        if now < self.next:
            return None
        self.next = now + ROOM_SAMPLE
        bright = float(small.mean())
        people = []
        if self.det is not None:
            from bodies import PERSON, PERSON_SCORE
            with self.lock:
                people = [b for b in self.det(frame) if b[0] == PERSON and b[1] >= PERSON_SCORE]
        H, W = frame.shape[:2]
        zone = bed_zone(self.ch)
        lying = in_bed = floor = 0
        marks = []
        for _, _, x, y, w, h in people:
            lie = w > h * LIE_RATIO
            cx, cy = (x + w / 2) / W, (y + h / 2) / H
            inside = bool(zone) and zone[0] <= cx <= zone[2] and zone[1] <= cy <= zone[3]
            # In the bedroom a lying person counts as "on the floor" only once a bed zone is drawn;
            # elsewhere (hallway) lying anywhere is the floor.
            on_floor = lie and not inside and (zone is not None or self.ch != BED_CHANNEL)
            lying += lie
            in_bed += inside
            floor += on_floor
            marks.append((x, y, w, h, (0, 0, 255) if on_floor else (255, 0, 200) if inside else (0, 200, 0)))
        row = (self.ch, now, round(bright, 1), round(self.motion, 4), len(people), lying, in_bed, floor)
        self.motion = 0.0
        c = conn()
        c.execute("INSERT INTO room_log VALUES (?,?,?,?,?,?,?,?)", row)
        if now - self.pruned > 3600:
            self.pruned = now
            c.execute("DELETE FROM room_log WHERE ts < ?", (now - KEEP_DAYS * 86400,))
        c.commit()
        self.snapshot(frame, zone, marks, floor)
        return row

    def snapshot(self, frame, zone, marks, floor):
        import cv2
        img = frame.copy()
        H, W = img.shape[:2]
        if zone:
            cv2.rectangle(img, (int(zone[0] * W), int(zone[1] * H)), (int(zone[2] * W), int(zone[3] * H)), (255, 0, 200), 3)
        for x, y, w, h, col in marks:
            cv2.rectangle(img, (int(x), int(y)), (int(x + w), int(y + h)), col, 4)
        img = cv2.resize(img, (960, 540), interpolation=cv2.INTER_AREA)
        cv2.putText(img, datetime.now().strftime("%d/%m %H:%M:%S"), (16, 32), cv2.FONT_HERSHEY_SIMPLEX, 0.8,
                    (255, 255, 255), 2, cv2.LINE_AA)
        SNAP_DIR.mkdir(exist_ok=True)
        ok, buf = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, 80])
        if not ok:
            return
        tmp = SNAP_DIR / f"ch{self.ch}.tmp"
        tmp.write_bytes(buf.tobytes())
        os.replace(tmp, SNAP_DIR / f"ch{self.ch}.jpg")
        if floor:  # kept for the Telegram message
            (SNAP_DIR / f"floor_ch{self.ch}.jpg").write_bytes(buf.tobytes())


# ---------------------------------------------------------------- reading the log

def rows(ch, since, until=None):
    return conn().execute("SELECT * FROM room_log WHERE channel=? AND ts>=? AND ts<? ORDER BY ts",
                          (ch, since, until or time.time() + 1)).fetchall()


def latest(ch):
    return conn().execute("SELECT * FROM room_log WHERE channel=? ORDER BY ts DESC LIMIT 1", (ch,)).fetchone()


def logged_channels(since):
    return [r[0] for r in conn().execute("SELECT DISTINCT channel FROM room_log WHERE ts>=?", (since,))]


def episodes(rs, pred, gap=None):
    """[(start, end)] of runs where pred(row) holds; misses shorter than `gap` seconds are bridged."""
    gap = gap or max(2.5 * (ROOM_SAMPLE or 10), 25)
    out = []
    for r in rs:
        if not pred(r):
            continue
        if out and r["ts"] - out[-1][1] <= gap:
            out[-1][1] = r["ts"]
        else:
            out.append([r["ts"], r["ts"]])
    return [tuple(x) for x in out]


def bath_threshold(now=None):
    """Brightness above which the bathroom light counts as on: BATH_LIGHT, or night level + 30."""
    fixed = float(cfg("bath_light") or 0)
    if fixed > 0:
        return fixed
    now = now or time.time()
    vals = sorted(r["bright"] for r in rows(BATH_CHANNEL, now - 86400, now))
    base = vals[len(vals) // 5] if vals else 0  # 20th percentile: the dark hallway
    return base + 30


def bath_trips(since, until):
    """[(start, end)] the bathroom light was on, at least a minute."""
    thr = bath_threshold(until)
    rs = rows(BATH_CHANNEL, since, until)
    return [(s, e) for s, e in episodes(rs, lambda r: r["bright"] >= thr, gap=90) if e - s >= 60]


def minutes(ch, since, until):
    """One dict per minute: bed (someone in the bed zone), up (someone seen elsewhere), floor, bright, motion."""
    out = {}
    for r in rows(ch, since, until):
        m = int(r["ts"] // 60)
        b = out.setdefault(m, {"bed": 0, "up": 0, "floor": 0, "bright": [], "motion": 0.0})
        b["bed"] |= r["in_bed"] > 0
        b["up"] |= r["people"] - r["in_bed"] > 0
        b["floor"] |= r["floor"] > 0
        b["bright"].append(r["bright"])
        b["motion"] = max(b["motion"], r["motion"] or 0)
    for b in out.values():
        b["bright"] = sum(b["bright"]) / len(b["bright"])
        b["dark"] = b["bright"] < DARK
    return out


def night(day=None, now=None):
    """Last night of the person sleeping in the bedroom, or None when nobody was seen going to bed.

    Minute states: "bed" = someone in the bed zone, or dark with nobody seen up (the camera
    cannot see in the dark: the person is taken to lie where they were); otherwise awake.
    The sleep block is the longest stretch of "bed" minutes after 19:00, with breaks under
    90 minutes bridged (those breaks are the night exits). It counts only if a person was
    seen in the room shortly before it or in the bed during it.
    """
    now = now or time.time()
    day = day or date.today()
    start = datetime.combine(day - timedelta(days=1), datetime.min.time()).timestamp() + 19 * 3600
    end = min(now, datetime.combine(day, datetime.min.time()).timestamp() + 14 * 3600)
    mins = minutes(BED_CHANNEL, start, end)
    if not mins:
        return None
    keys = sorted(mins)
    is_bed = {m: (b["bed"] or (b["dark"] and not b["up"])) and not b["floor"] for m, b in mins.items()}
    blocks = []
    for m in keys:
        if not is_bed[m]:
            continue
        if blocks and m - blocks[-1][1] <= 90:
            blocks[-1][1] = m
        else:
            blocks.append([m, m])
    blocks = [b for b in blocks if b[1] - b[0] >= 120]
    if not blocks:
        return None
    s, e = max(blocks, key=lambda b: b[1] - b[0])
    seen_before = any(mins[m]["up"] or mins[m]["bed"] for m in keys if s - 30 <= m <= s + 5)
    seen_in_bed = sum(mins[m]["bed"] for m in keys if s <= m <= e)
    if not seen_before and not seen_in_bed:
        return None
    last = keys[-1]
    still_in_bed = last - e < 15 and end >= now - 120  # not out of bed for 15 min yet
    exits = []
    run = None
    for m in range(s, e + 1):
        awake = m in mins and not is_bed[m]
        if awake and run is None:
            run = m
        if not awake and run is not None:
            if m - run >= 2:
                exits.append((run * 60, m * 60))
            run = None
    in_bed = [m for m in keys if s <= m <= e and is_bed[m]]
    restless = sum(mins[m]["motion"] > RESTLESS for m in in_bed)
    dark = sum(mins[m]["dark"] and not mins[m]["bed"] for m in in_bed)
    until = now if still_in_bed else (e + 1) * 60
    hours = {}
    for m in in_bed:
        if mins[m]["motion"] > RESTLESS:
            h = datetime.fromtimestamp(m * 60).strftime("%H")
            hours[h] = hours.get(h, 0) + 1
    return {
        "bed": s * 60, "wake": None if still_in_bed else until, "lying": until - s * 60,
        "exits": exits, "bath": bath_trips(s * 60, until), "restless": restless, "in_bed_min": len(in_bed),
        "estimated": dark > len(in_bed) / 2, "restless_hours": hours,
        "people": night_people(s * 60, until),
    }


def night_people(since, until):
    """Everyone the cameras recognised while the focus person was in bed: [(name, time, channel)]."""
    a = datetime.fromtimestamp(since).isoformat(timespec="seconds")
    b = datetime.fromtimestamp(until).isoformat(timespec="seconds")
    rs = db.conn().execute("SELECT e.start, e.channel, p.id, p.name FROM events e JOIN people p ON p.id=e.person_id "
                           "WHERE e.start>=? AND e.start<? ORDER BY e.start", (a, b)).fetchall()
    out, seen = [], set()
    for r in rs:
        if r["id"] in seen:
            continue
        seen.add(r["id"])
        out.append((db.display_name(r), r["start"][11:16], r["channel"]))
    return out


def usual_wake():
    """Median wake time of the last 14 known nights (saved by the morning report), else WAKE_BY."""
    vals = []
    for i in range(1, 15):
        v = db.get_setting(f"home_woke_{(date.today() - timedelta(days=i)).isoformat()}")
        if v:
            h, m = map(int, v.split(":"))
            vals.append(h * 60 + m)
    if len(vals) >= 3:
        m = int(statistics.median(vals))
        return f"{m // 60:02d}:{m % 60:02d}", True
    return cfg("wake_by"), False


# ---------------------------------------------------------------- texts

def night_text(n, name):
    if not n:
        return f"🌙 Đêm qua không thấy {name} ngủ trong phòng (hoặc camera không có dữ liệu)."
    lines = [f"🌙 Đêm qua của {name}" + (" (ước tính theo ánh sáng và chuyển động, phòng tối)" if n["estimated"] else "")]
    lines.append(f"• Lên giường: {hm(n['bed'])}")
    lines.append(f"• Dậy: {hm(n['wake'])}" if n["wake"] else "• Dậy: chưa thấy dậy")
    lines.append(f"• Thời gian trên giường: {dur(n['lying'])}")
    if n["exits"]:
        lines.append(f"• Rời giường giữa đêm: {len(n['exits'])} lần ("
                     + ", ".join(f"{hm(s)} {dur(e - s)}" for s, e in n["exits"][:6]) + ")")
    else:
        lines.append("• Không rời giường giữa đêm")
    if n["bath"]:
        lines.append(f"• Đèn nhà vệ sinh bật: {len(n['bath'])} lần ("
                     + ", ".join(f"{hm(s)} {dur(e - s)}" for s, e in n["bath"][:6]) + ")")
    if n["in_bed_min"]:
        pct = round(100 * n["restless"] / n["in_bed_min"])
        top = sorted(n["restless_hours"].items(), key=lambda x: -x[1])[:2]
        lines.append(f"• Cử động khi nằm: {pct}% số phút" + (f", nhiều nhất lúc {', '.join(h + ' giờ' for h, _ in top)}" if top else ""))
    if n["people"]:
        lines.append("• Camera thấy trong đêm: " + ", ".join(f"{p} {t}" for p, t, _ in n["people"][:8]))
    return "\n".join(lines)


def bird_text():
    """BirdMonitor's own daily report (the parrot), or '' when it cannot be reached."""
    url = os.environ.get("BIRD_URL", "http://127.0.0.1:8787").rstrip("/")
    token = os.environ.get("BIRD_TOKEN", "")
    if not token:  # same token HomeCam already uses for the phone picture
        for part in os.environ.get("CHANNEL_HEADERS", "").split(";"):
            if "Bearer " in part:
                token = part.split("Bearer ", 1)[1].strip()
    try:
        req = urllib.request.Request(url + "/api/report", headers={"Authorization": f"Bearer {token}"} if token else {})
        ctx = None
        try:
            import certifi, ssl  # python.org builds ship without a CA bundle
            ctx = ssl.create_default_context(cafile=certifi.where())
        except ImportError:
            pass
        with urllib.request.urlopen(req, timeout=10, context=ctx) as r:
            return (json.load(r).get("text") or "").strip()
    except Exception as ex:
        log.info("bird report unavailable: %s", ex)
        return ""


def morning_text(day=None, n=None):
    """Night of the person in the bedroom + the parrot's day; the focus subject comes first."""
    person = night_text(n if n is not None else night(day), focus_name() if not focus_is_bird() else "người trong phòng ngủ")
    bird = bird_text()
    bird = f"🦜 {bird_label()}\n{bird}" if bird else ""
    parts = [bird, person] if focus_is_bird() else [person, bird]
    return "\n\n".join(p for p in parts if p)


# ---------------------------------------------------------------- rules

def _sent(key):
    return conn().execute("SELECT 1 FROM home_alerts WHERE key=?", (key,)).fetchone() is not None


def _send(key, kind, text, photos=(), dry_run=False):
    if _sent(key):
        return None
    if not dry_run:
        import lockwatch
        err = lockwatch.telegram_send(text, list(photos))
        if err:
            log.warning("telegram %s: %s", kind, err)
            return None
    c = conn()
    c.execute("INSERT OR IGNORE INTO home_alerts VALUES (?,?,?,?)", (key, kind, time.time(), text))
    c.commit()
    return text


def check(now=None, dry_run=False):
    """Run every rule once. Returns the texts sent."""
    now = now or time.time()
    out = []
    sample_gap = max(2.5 * (ROOM_SAMPLE or 10), 25)

    # floor: anyone, any camera
    import web  # channel names
    for ch in logged_channels(now - 600):
        eps = episodes(rows(ch, now - 6 * 3600, now), lambda r: r["floor"] > 0)
        if not eps or now - eps[-1][1] > sample_gap:
            continue
        s, e = eps[-1]
        snap = SNAP_DIR / f"floor_ch{ch}.jpg"
        photos = [str(snap)] if snap.exists() else []
        if e - s >= FLOOR_SECONDS:
            out.append(_send(f"floor:{ch}:{int(s)}", "floor",
                             f"🚨 CÓ NGƯỜI NẰM DƯỚI SÀN — {web.ch_name(ch)}\nTừ {hm(s)}, đã {int(e - s)} giây. Kiểm tra ngay!",
                             photos, dry_run))
        if e - s >= 300:
            out.append(_send(f"floor5:{ch}:{int(s)}", "floor",
                             f"🚨 Vẫn còn người nằm dưới sàn — {web.ch_name(ch)}, từ {hm(s)} ({dur(e - s)})", photos, dry_run))

    # bath: light on too long
    if in_hours(cfg("bath_hours"), datetime.fromtimestamp(now)):
        trips = bath_trips(now - 6 * 3600, now)
        if trips and now - trips[-1][1] <= 90:
            s, e = trips[-1]
            limit = float(cfg("bath_max")) * 60
            if e - s >= limit:
                out.append(_send(f"bath:{int(s)}", "bath",
                                 f"⚠️ Nhà vệ sinh sáng đèn liên tục {dur(e - s)} (từ {hm(s)}). Có ai trong đó lâu quá không?",
                                 (), dry_run))

    # wakeup: focus person still in bed well after the usual time
    t = datetime.fromtimestamp(now)
    usual, _ = usual_wake()
    h, m = map(int, usual.split(":"))
    deadline = datetime.combine(t.date(), datetime.min.time()) + timedelta(hours=h, minutes=m + int(cfg("wake_grace")))
    if deadline <= t < deadline + timedelta(hours=3) and not _sent(f"wakeup:{t.date()}"):
        n = night(t.date(), now)
        if n and n["wake"] is None:
            snap = SNAP_DIR / f"ch{BED_CHANNEL}.jpg"
            out.append(_send(f"wakeup:{t.date()}", "wakeup",
                             f"⏰ Đã {t:%H:%M}, quá giờ dậy thường ngày ({usual}) mà {focus_name()} vẫn nằm trên giường từ {hm(n['bed'])}.",
                             [str(snap)] if snap.exists() else [], dry_run))

    # report: once a day at REPORT_AT
    rh, rm = map(int, cfg("report_at").split(":"))
    report_at = datetime.combine(t.date(), datetime.min.time()) + timedelta(hours=rh, minutes=rm)
    # Only in the 3 hours after REPORT_AT: starting the server in the evening must not send this morning's report.
    if report_at <= t < report_at + timedelta(hours=3) and not _sent(f"report:{t.date()}"):
        n = night(t.date(), now)
        if n and n["wake"]:
            db.set_setting(f"home_woke_{t.date().isoformat()}", hm(n["wake"]))
        out.append(_send(f"report:{t.date()}", "report", morning_text(t.date(), n), (), dry_run))
    return [x for x in out if x]


def recent_alerts(limit=20):
    return conn().execute("SELECT * FROM home_alerts ORDER BY ts DESC LIMIT ?", (limit,)).fetchall()


def loop(interval=30):
    conn()
    while True:
        try:
            for text in check():
                log.info("home alert: %s", text.splitlines()[0])
        except Exception:
            log.exception("home rules failed")
        time.sleep(interval)
