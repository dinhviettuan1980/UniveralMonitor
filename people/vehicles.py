"""Who owns which motorbike.

Being next to a plate is not ownership: people move other bikes around to make
room. Evidence comes from passes (plate sightings of one person close in time):

  strong  plate seen with the person in the yard AND inside in the same pass:
          rode home and wheeled the bike in, or wheeled it out and rode off
  medium  plate seen with the person in the yard only (riding / wheeling it)
  weak    plate seen with the person inside only - possibly shifting someone
          else's bike; never counts towards ownership

An owner set by hand in the web UI always wins.
"""
import os
from datetime import datetime, timedelta

import db

YARD_CHANNELS = {int(c) for c in os.environ.get("YARD_CHANNELS", "2").split(",")}
PASS_GAP = timedelta(minutes=3)

SCHEMA = """
CREATE TABLE IF NOT EXISTS vehicle_owner (
    text TEXT PRIMARY KEY,          -- normalised plate
    person_id INTEGER REFERENCES people(id) ON DELETE CASCADE
);
"""


def conn():
    c = db.conn()
    c.executescript(SCHEMA)
    return c


def evidence(text):
    """{person_id: {"strong": n, "medium": n, "weak": n}} for one plate."""
    rows = conn().execute(
        "SELECT person_id, channel, ts FROM plates WHERE text=? AND parked=0 ORDER BY person_id, ts", (text,)
    ).fetchall()
    out = {}
    passes = []  # (person_id, last ts, channels)
    for r in rows:
        t = datetime.fromisoformat(r["ts"])
        if passes and passes[-1][0] == r["person_id"] and t - passes[-1][1] <= PASS_GAP:
            passes[-1][1] = t
            passes[-1][2].add(r["channel"])
        else:
            passes.append([r["person_id"], t, {r["channel"]}])
    for pid, _, chans in passes:
        yard = bool(chans & YARD_CHANNELS)
        inside = bool(chans - YARD_CHANNELS)
        kind = "strong" if yard and inside else "medium" if yard else "weak"
        out.setdefault(pid, {"strong": 0, "medium": 0, "weak": 0})[kind] += 1
    return out


def owner(text):
    """(person_id or None, how) where how is 'manual', 'auto' or None."""
    row = conn().execute("SELECT person_id FROM vehicle_owner WHERE text=?", (text,)).fetchone()
    if row and row["person_id"]:
        return row["person_id"], "manual"
    best, score = None, 0
    for pid, ev in evidence(text).items():
        s = ev["strong"] * 3 + ev["medium"]
        qualifies = ev["strong"] >= 1 or ev["medium"] >= 2
        if qualifies and s > score:
            best, score = pid, s
    return (best, "auto") if best else (None, None)


def set_owner(text, person_id):
    c = conn()
    if person_id:
        c.execute("INSERT INTO vehicle_owner(text, person_id) VALUES(?, ?) ON CONFLICT(text) DO UPDATE SET person_id=excluded.person_id",
                  (text, person_id))
    else:
        c.execute("DELETE FROM vehicle_owner WHERE text=?", (text,))
    c.commit()


def owned_by(person_id):
    """Plates this person owns (manual or auto)."""
    texts = [r["text"] for r in conn().execute(
        "SELECT DISTINCT text FROM plates WHERE person_id=? AND parked=0 AND text IS NOT NULL", (person_id,))]
    texts += [r["text"] for r in conn().execute("SELECT text FROM vehicle_owner WHERE person_id=?", (person_id,))]
    return [t for t in dict.fromkeys(texts) if owner(t)[0] == person_id]


def handled_by(person_id):
    """Plates seen with this person that are not theirs (moved or stood next to)."""
    mine = set(owned_by(person_id))
    return [r["text"] for r in conn().execute(
        "SELECT text, COUNT(*) n FROM plates WHERE person_id=? AND parked=0 AND text IS NOT NULL GROUP BY text ORDER BY n DESC",
        (person_id,)) if r["text"] not in mine]
