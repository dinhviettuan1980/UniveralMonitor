"""Telegram reports for stranger appearances, suspected theft and (office) presence.

Runs as a background loop inside the web server. Each finished visit is
reported once (alerts_sent). On the very first run everything already known
is marked as sent without sending, so enabling this does not flood the chat.
"""
import logging
import os
import time
from collections import Counter
from datetime import datetime, timedelta

import db
import lockwatch
import casing
import strangers
import theft
from plates import pretty

log = logging.getLogger("alerts")

SCHEMA = """
CREATE TABLE IF NOT EXISTS alerts_sent (
    kind TEXT NOT NULL,       -- 'stranger' / 'theft'
    key INTEGER NOT NULL,     -- first event id of the visit
    ts TEXT,
    PRIMARY KEY (kind, key)
);
"""
SETTLE = timedelta(minutes=3)   # wait until the visit is over before reporting
MAX_AGE = timedelta(hours=6)    # never report stale visits (e.g. after downtime)
PRESENCE_MAX_AGE = timedelta(minutes=30)
DIR = {"in": "Vào", "out": "Ra"}


def conn():
    c = db.conn()
    c.executescript(SCHEMA)
    return c


def enabled(kind):
    return db.get_setting(f"alert_{kind}", "1") == "1"


def _url(path):
    base = os.environ.get("PUBLIC_URL", "").rstrip("/")
    return f"\nXem: {base}{path}" if base else ""


def _photos(event_ids, plates=(), body_ids=()):
    c = db.conn()
    out = []
    for bid in body_ids:
        r = c.execute("SELECT crop FROM bodies WHERE id=?", (bid,)).fetchone()
        if r and r["crop"] and (db.ROOT / "bodies" / r["crop"]).exists():
            out.append(str(db.ROOT / "bodies" / r["crop"]))
    event_ids = [i for i in event_ids if i > 0]
    if not event_ids:
        return out
    marks = ",".join("?" * len(event_ids))
    faces = c.execute(f"SELECT path, ref_path FROM faces WHERE event_id IN ({marks}) ORDER BY quality DESC LIMIT 3", event_ids).fetchall()
    for f in faces:
        if f["path"] and (db.CAPTURES / f["path"]).exists():
            out.append(str(db.CAPTURES / f["path"]))
        elif f["ref_path"] and (db.PEOPLE_DIR / f["ref_path"]).exists():
            out.append(str(db.PEOPLE_DIR / f["ref_path"]))
    ctx = c.execute(f"SELECT context FROM events WHERE id IN ({marks}) AND context IS NOT NULL LIMIT 1", event_ids).fetchone()
    if ctx and (db.CAPTURES / ctx["context"]).exists():
        out.append(str(db.CAPTURES / ctx["context"]))
    for t in plates[:2]:
        crop = c.execute("SELECT crop FROM plates WHERE text=? AND crop IS NOT NULL ORDER BY conf DESC LIMIT 1", (t,)).fetchone()
        if crop and (db.PLATES_DIR / crop["crop"]).exists():
            out.append(str(db.PLATES_DIR / crop["crop"]))
    return out


def _person(pid):
    if pid is None:
        return "Người không rõ mặt"
    p = db.conn().execute("SELECT * FROM people WHERE id=?", (pid,)).fetchone()
    if not p:
        return f"Người lạ #{pid}"
    return db.display_name(p) + (f" ({p['apartment']})" if p["apartment"] else "")


def stranger_report(a):
    d = Counter(a["directions"]).most_common(1)
    reason = "Lần đầu xuất hiện" if a["reason"] == "first" else f"Quay lại sau {a['gap_days']} ngày không đến"
    text = (f"🆕 NGƯỜI LẠ — {_person(a['person_id'])}\n{reason}\n"
            f"{a['start'][11:16]} {a['start'][8:10]}/{a['start'][5:7]} · {DIR.get(d[0][0], 'không rõ hướng') if d else 'không rõ hướng'}"
            f" · {', '.join(f'Kênh {ch}' for ch in a['channels'])}" + _url(f"/person/{a['person_id']}"))
    return text, _photos(a["event_ids"])


def theft_report(s):
    bikes = []
    for t in s["plates"]:
        owner = next((o for txt, o in s["others_bike"] if txt == t), None)
        bikes.append(pretty(t) + (f" (chủ: {_person(owner)})" if owner else ""))
    who = _person(s["person_id"])
    if s["in_person_id"] not in (None, s["person_id"]):
        who += f" / {_person(s['in_person_id'])}"
    text = (f"🚨 NGHI VẤN TRỘM XE ({s['score']} điểm) — {who}\n"
            f"Vào {s['in_time'][11:16]} → Ra {s['out_time'][11:16]} {s['out_time'][8:10]}/{s['out_time'][5:7]}\n"
            f"Dấu hiệu: {', '.join(s['reasons'])}\n"
            + (f"Xe: {', '.join(bikes)}\n" if bikes else "")
            + f"{', '.join(f'Kênh {ch}' for ch in s['channels'])}" + _url("/suspects"))
    return text, _photos(s["event_ids"], s["plates"], s.get("body_ids", ()))


def casing_report(a):
    who = ", ".join(_person(p) for p in a["persons"]) or "Người không rõ mặt"
    text = (f"👀 NGHI TRỘM — mức {a['level']} ({a['score']} điểm) — {who}\n"
            f"Lảng vảng ngoài cửa {a['start'][11:16]}–{a['end'][11:16]} {a['start'][8:10]}/{a['start'][5:7]}\n"
            f"Dấu hiệu: {', '.join(a['reasons'])}\n"
            f"{', '.join(f'Kênh {ch}' for ch in a['channels'])}" + _url("/casing"))
    crops = [str(db.ROOT / "bodies" / c) for c in a["crops"] if (db.ROOT / "bodies" / c).exists()]
    return text, crops[:6] + _photos([], (), ())


def presence():
    """Each named person's first event today: "X đã có mặt" (office deployment).

    Unnamed people are left to the web page: in an office they are mostly split-off
    faces of colleagues, and a message for each one is just noise.
    """
    today = f"{datetime.now().date().isoformat()}T{db.work_hours()[0]}"  # the work day starts at WORK_HOURS
    rows = db.conn().execute(
        "SELECT e.* FROM events e JOIN people p ON p.id = e.person_id WHERE COALESCE(p.name, '') != '' AND e.start >= ? AND e.id = "
        "(SELECT MIN(id) FROM events WHERE person_id = e.person_id AND start >= ?) ORDER BY e.start", (today, today)).fetchall()
    return [{"event_ids": [r["id"]], "person_id": r["person_id"], "start": r["start"], "end": r["end"]} for r in rows]


def presence_report(a):
    # Rank = order of the reports already sent today, so the chat reads 1, 2, 3... even when
    # a track that started earlier is saved a little later.
    today = datetime.now().date().isoformat()
    rank = conn().execute("SELECT COUNT(*) FROM alerts_sent WHERE kind='presence' AND ts >= ?", (today,)).fetchone()[0] + 1
    who, at = _person(a["person_id"]), a["start"][11:16]
    head = f"🥇 {who} đến sớm nhất hôm nay — {at}" if rank == 1 else f"✅ #{rank} {who} đã có mặt lúc {at}"
    return head + _url(f"/person/{a['person_id']}"), _photos(a["event_ids"])[:1]  # one face is proof enough


def afterhours():
    """Anyone seen outside WORK_HOURS (office): nobody should be there, named or not."""
    start, end = db.work_hours()
    since = (datetime.now() - MAX_AGE).isoformat(timespec="seconds")
    rows = db.conn().execute(
        "SELECT * FROM events WHERE start >= ? AND (substr(start,12,5) < ? OR substr(start,12,5) >= ?) ORDER BY start",
        (since, start, end)).fetchall()
    return [{"event_ids": [r["id"]], "person_id": r["person_id"], "start": r["start"], "end": r["end"]} for r in rows]


def afterhours_report(a):
    return (f"🌙 Có người ở văn phòng ngoài giờ — {_person(a['person_id'])}, "
            f"{a['start'][11:16]} {a['start'][8:10]}/{a['start'][5:7]}" + _url(f"/person/{a['person_id']}"),
            _photos(a["event_ids"])[:2])


def watched():
    """Watched people (db.watch_ids): every appearance of them, not just the first of the day."""
    ids = db.watch_ids()
    if not ids:
        return []
    since = (datetime.now() - PRESENCE_MAX_AGE).isoformat(timespec="seconds")
    rows = db.conn().execute(f"SELECT * FROM events WHERE person_id IN ({','.join('?' * len(ids))}) AND start >= ? ORDER BY start",
                             (*ids, since)).fetchall()
    return [{"event_ids": [r["id"]], "person_id": r["person_id"], "start": r["start"], "end": r["end"]} for r in rows]


def watch_report(a):
    return (f"🔔 {_person(a['person_id'])} vừa xuất hiện lúc {a['start'][11:16]}" + _url(f"/person/{a['person_id']}"),
            _photos(a["event_ids"])[:2])


# ALERT_KINDS picks the reports this deployment sends: the building uses the default, the office "presence".
KINDS = os.environ.get("ALERT_KINDS", "stranger,theft,casing").split(",")


def run_once(dry_run=False):
    """Send reports for new finished visits. Returns list of (kind, text) sent."""
    c = conn()
    # "First run" is remembered explicitly: an empty table can also just mean nothing happened yet.
    first_run = db.get_setting("alerts_initialized") != "1"
    now = datetime.now()
    sent = []
    sources = {"stranger": (lambda: strangers.appearances(days_back=1), stranger_report),
               "theft": (lambda: theft.evaluate(days_back=1), theft_report),
               "casing": (lambda: casing.evaluate(days_back=1), casing_report),
               "presence": (presence, presence_report),
               "afterhours": (afterhours, afterhours_report),
               "watch": (watched, watch_report)}
    batches = [(k, sources[k][0](), sources[k][1]) for k in KINDS if k in sources]
    for kind, items, report in batches:
        for item in items:
            key = item["event_ids"][0]
            if c.execute("SELECT 1 FROM alerts_sent WHERE kind=? AND key=?", (kind, key)).fetchone():
                continue
            end = datetime.fromisoformat(item["end"])
            # A loiterer may still be around: wait until they have been gone 5 minutes.
            # Presence is about arrival: the saved event is already finished, report it right away.
            settle = timedelta(minutes=5) if kind == "casing" else timedelta(0) if kind in ("presence", "afterhours", "watch") else SETTLE
            if now - end < settle:
                continue  # visit may still be going on: wait for all photos
            # An arrival is news only while it is recent: naming someone in the afternoon
            # must not announce their morning arrival.
            fresh = now - end <= (PRESENCE_MAX_AGE if kind in ("presence", "watch") else MAX_AGE)
            # Only a masked in→out that took a bike is worth a message; the rest stay on the page.
            worth = (kind != "theft" or item.get("with_bike")) and (kind != "casing" or item.get("level") == "Cao")
            # One after-hours message per 10 minutes: someone moving around makes a track every few seconds.
            if kind == "afterhours" and c.execute("SELECT 1 FROM alerts_sent WHERE kind='afterhours' AND ts >= ?",
                                                  ((now - timedelta(minutes=10)).isoformat(timespec="seconds"),)).fetchone():
                worth = False
            # Every appearance of a watched person, but not each 5-minute event of them sitting in view
            # (seen less than VISIT_GAP before), nor the event their "đã có mặt" message just covered.
            if kind == "watch":
                start = datetime.fromisoformat(item["start"])
                if c.execute("SELECT 1 FROM events WHERE person_id = ? AND id != ? AND start < ? AND end >= ?",
                             (item["person_id"], item["event_ids"][0], item["start"],
                              (start - timedelta(minutes=3)).isoformat(timespec="seconds"))).fetchone() \
                        or c.execute("SELECT 1 FROM alerts_sent WHERE kind = 'presence' AND key = ?", (item["event_ids"][0],)).fetchone():
                    worth = False
            send = not first_run and fresh and enabled(kind) and worth
            if kind == "presence" and not send and not first_run:
                continue  # record only sent arrivals: their count is the rank in the next message
            if send:
                text, photos = report(item)
                if not dry_run:
                    err = lockwatch.telegram_send(text, photos[:10])
                    if err:
                        log.warning("telegram %s: %s", kind, err)
                        continue  # retry next round
                sent.append((kind, text))
            c.execute("INSERT OR IGNORE INTO alerts_sent(kind, key, ts) VALUES(?,?,?)",
                      (kind, key, now.isoformat(timespec="seconds")))
            c.commit()
    if first_run and not dry_run:
        db.set_setting("alerts_initialized", "1")
    return sent


def loop(interval=60):
    while True:
        try:
            for kind, text in run_once():
                log.info("telegram %s sent: %s", kind, text.splitlines()[0])
        except Exception:
            log.exception("alerts loop failed")
        time.sleep(interval)
