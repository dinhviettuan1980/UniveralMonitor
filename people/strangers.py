"""Stranger detection: appearances by someone not seen for a long time.

A visit counts as a stranger appearance when the person
  - was last seen STRANGER_DAYS or more before it ("quay lại sau N ngày"), or
  - had never been seen before ("lần đầu"), once the system has been
    collecting for STRANGER_DAYS - before that everyone is a first-timer.
Merges/splits are reflected immediately since this is computed from events.
"""
from datetime import datetime, timedelta

import db

SCHEMA = """
CREATE TABLE IF NOT EXISTS stranger_ack (
    event_id INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
    ts TEXT
);
"""
VISIT_GAP = timedelta(minutes=3)


def conn():
    c = db.conn()
    c.executescript(SCHEMA)
    return c


def threshold_days():
    try:
        return max(1, int(db.get_setting("stranger_days", "10")))
    except ValueError:
        return 10


def appearances(days_back=30, include_acked=False):
    """Stranger appearances in the last `days_back` days, newest first.

    Each: {person_id, start, end, event_ids, channels, directions, reason, gap_days, acked}
    """
    c = conn()
    days = threshold_days()
    rows = c.execute("SELECT * FROM events ORDER BY person_id, start").fetchall()
    if not rows:
        return []
    learning_until = datetime.fromisoformat(min(r["start"] for r in rows)) + timedelta(days=days)
    since = datetime.now() - timedelta(days=days_back)
    acked = {r["event_id"] for r in c.execute("SELECT event_id FROM stranger_ack")}

    # Group each person's events into visits (same rule as the web UI).
    visits = []
    for r in rows:
        t, end = datetime.fromisoformat(r["start"]), datetime.fromisoformat(r["end"])
        if visits and visits[-1]["person_id"] == r["person_id"] and t - visits[-1]["_end"] <= VISIT_GAP:
            v = visits[-1]
            v["events"].append(r)
            v["_end"] = max(v["_end"], end)
        else:
            visits.append({"person_id": r["person_id"], "_start": t, "_end": end, "events": [r]})

    out, prev = [], {}
    for v in visits:
        pid = v["person_id"]
        last = prev.get(pid)
        prev[pid] = v["_end"]
        if last is None:
            if v["_start"] < learning_until:
                continue
            reason, gap = "first", None
        else:
            gap = (v["_start"] - last).total_seconds() / 86400
            if gap < days:
                continue
            reason = "return"
        if v["_start"] < since:
            continue
        ids = [e["id"] for e in v["events"]]
        is_acked = ids[0] in acked
        if is_acked and not include_acked:
            continue
        out.append({
            "person_id": pid,
            "start": v["_start"].isoformat(timespec="seconds"),
            "end": v["_end"].isoformat(timespec="seconds"),
            "event_ids": ids,
            "channels": sorted({e["channel"] for e in v["events"]}),
            "directions": [e["direction"] for e in v["events"] if e["direction"]],
            "reason": reason,
            "gap_days": int(gap) if gap is not None else None,
            "acked": is_acked,
        })
    return sorted(out, key=lambda a: a["start"], reverse=True)


def learning_status():
    """(learning?, date it ends) - first-time appearances are ignored until then."""
    first = conn().execute("SELECT MIN(start) FROM events").fetchone()[0]
    if not first:
        return True, None
    until = datetime.fromisoformat(first) + timedelta(days=threshold_days())
    return datetime.now() < until, until


def ack(event_id, on=True):
    c = conn()
    if on:
        c.execute("INSERT OR IGNORE INTO stranger_ack(event_id, ts) VALUES(?, ?)",
                  (event_id, datetime.now().isoformat(timespec="seconds")))
    else:
        c.execute("DELETE FROM stranger_ack WHERE event_id=?", (event_id,))
    c.commit()
