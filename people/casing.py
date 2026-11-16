"""Nghi trộm: someone hanging around outside the door without going in.

Uses whole-body tracks on the yard / alley camera(s) (YARD_CHANNELS, default 2),
so it works without a visible face. Passes are grouped into one "presence"
when they look alike (ReID >= REID_MIN) and are less than GAP apart. A
presence is dropped when the same person is seen inside (channels 1/3) around
that time - a resident coming home or leaving.

Score:
  lingering: >= 3 passes or >= 5 min  +2   (>= 5 passes or >= 10 min: +3)
  back and forth (>= 2 direction changes)  +2
  never went in                            +2
  quiet hours (nap / night, configurable)  +2
  face covered or never seen               +1
  not a named resident                     +1   (a named resident: -3)
Level: Trung bình >= 6, Cao >= 8; listed only with quiet hours or back-and-forth,
and only "Cao" is sent to Telegram. Clusters shorter than MIN_SPAN are dropped.
"""
from datetime import datetime, timedelta

import numpy as np

import bodies
import db
import vehicles  # noqa: F401  (keeps import order consistent with other rule modules)

GAP = timedelta(minutes=10)
AROUND = timedelta(minutes=5)       # inside sightings this close mean "went in / came out"
REID_MIN = 0.55
INSIDE_MIN = 0.45   # the indoor cameras see people from another angle: be lenient about "went in"
MIN_SPAN = timedelta(minutes=3)  # shorter clusters are one walk-by split into pieces (occlusion)
LEVELS = ((8, "Cao"), (6, "Trung bình"))
DEFAULT_QUIET = "12:00-14:00,23:00-05:00"


def yard_channels():
    return list(vehicles.YARD_CHANNELS)


def quiet_ranges():
    raw = db.get_setting("quiet_hours", DEFAULT_QUIET) or ""
    out = []
    for part in raw.split(","):
        if "-" in part:
            a, b = part.strip().split("-", 1)
            if len(a) == 5 and len(b) == 5:
                out.append((a, b))
    return out


def in_quiet(t: datetime):
    hm = t.strftime("%H:%M")
    for a, b in quiet_ranges():
        if (a <= hm < b) if a < b else (hm >= a or hm < b):
            return True
    return False


def _unit(v):
    return v / (np.linalg.norm(v) + 1e-9)


def evaluate(days_back=7):
    """Suspicious presences outside, newest first."""
    c = bodies.conn()
    since = (datetime.now() - timedelta(days=days_back)).isoformat()
    yard = yard_channels()
    marks = ",".join("?" * len(yard))
    rows = c.execute(
        f"SELECT * FROM bodies WHERE channel IN ({marks}) AND start>=? AND reid IS NOT NULL ORDER BY start",
        (*yard, since)).fetchall()

    clusters = []
    for b in rows:
        v = np.frombuffer(b["reid"], np.float32)
        t0 = datetime.fromisoformat(b["start"])
        best = None
        for cl in clusters:
            if t0 - cl["end"] > GAP:
                continue
            sim = float(cl["centroid"] @ v)
            if sim >= REID_MIN and (best is None or sim > best[0]):
                best = (sim, cl)
        if best:
            cl = best[1]
            cl["items"].append(b)
            cl["end"] = max(cl["end"], datetime.fromisoformat(b["end"]))
            cl["centroid"] = _unit(cl["centroid"] * (len(cl["items"]) - 1) + v)
        else:
            clusters.append({"items": [b], "start": t0, "end": datetime.fromisoformat(b["end"]), "centroid": _unit(v)})

    inside = c.execute(
        f"SELECT start, reid FROM bodies WHERE channel NOT IN ({marks}) AND start>=? AND reid IS NOT NULL",
        (*yard, (datetime.now() - timedelta(days=days_back + 1)).isoformat())).fetchall()
    inside = [(datetime.fromisoformat(r["start"]), np.frombuffer(r["reid"], np.float32)) for r in inside]

    out = []
    dbc = db.conn()
    for cl in clusters:
        items = cl["items"]
        span = cl["end"] - cl["start"]
        if span < MIN_SPAN or (len(items) < 3 and span < timedelta(minutes=5)):
            continue
        went_in = any(cl["start"] - AROUND <= t <= cl["end"] + AROUND and float(cl["centroid"] @ v) >= INSIDE_MIN
                      for t, v in inside)
        # Face events linked to these passes: who it was, and whether the face was covered.
        events = [b["face_event"] for b in items if b["face_event"]]
        persons, masked = set(), False
        if events:
            em = ",".join("?" * len(events))
            for r in dbc.execute(f"SELECT person_id FROM events WHERE id IN ({em})", events):
                persons.add(r["person_id"])
            masked = bool(dbc.execute(f"SELECT 1 FROM faces WHERE event_id IN ({em}) AND mask=1 LIMIT 1", events).fetchone())
        # Same person seen inside by face during the presence also counts as going in.
        if persons and not went_in:
            pm = ",".join("?" * len(persons))
            went_in = bool(dbc.execute(
                f"SELECT 1 FROM events WHERE person_id IN ({pm}) AND channel NOT IN ({marks}) AND start>=? AND start<=? LIMIT 1",
                (*persons, *yard, (cl["start"] - AROUND).isoformat(), (cl["end"] + AROUND).isoformat())).fetchone())
        if went_in:
            continue
        named = [p for p in persons if dbc.execute("SELECT name FROM people WHERE id=? AND name IS NOT NULL AND name!=''", (p,)).fetchone()]
        approaches = [b["approach"] for b in items if b["approach"]]
        flips = sum(1 for a, b in zip(approaches, approaches[1:]) if a != b)

        score, reasons = 0, []
        mins = span.total_seconds() / 60
        if len(items) >= 5 or mins >= 10:
            score += 3
            reasons.append(f"loanh quanh {len(items)} lần trong {mins:.0f} phút")
        else:
            score += 2
            reasons.append(f"qua lại {len(items)} lần trong {mins:.0f} phút")
        if flips >= 2:
            score += 2
            reasons.append(f"quay đi quay lại ({flips} lần đổi hướng)")
        score += 2
        reasons.append("không vào nhà")
        quiet = in_quiet(cl["start"]) or in_quiet(cl["end"])
        if quiet:
            score += 2
            reasons.append("giờ vắng")
        if masked or not events:
            score += 1
            reasons.append("che mặt" if masked else "không thấy mặt")
        if named:
            score -= 3
            reasons.append("là cư dân đã đặt tên")
        else:
            score += 1
        level = next((name for th, name in LEVELS if score >= th), None)
        # Hanging around in the yard at busy hours is normal (parking, chatting): without quiet
        # hours or back-and-forth it is never listed, whatever the other points add up to.
        if not level or not (quiet or flips >= 2):
            continue
        out.append({
            "start": cl["start"].isoformat(timespec="seconds"),
            "end": cl["end"].isoformat(timespec="seconds"),
            "minutes": round(mins, 1),
            "passes": len(items),
            "flips": flips,
            "body_ids": [b["id"] for b in items],
            "crops": [b["crop"] for b in items if b["crop"]][:8],
            "channels": sorted({b["channel"] for b in items}),
            "persons": sorted(persons),
            "event_ids": [-items[0]["id"]],   # alert key: first body id (negative, like theft body keys)
            "score": score,
            "level": level,
            "reasons": reasons,
        })
    return sorted(out, key=lambda a: a["start"], reverse=True)
