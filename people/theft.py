"""Suspected bike theft.

Normal: coming home masked (only an "in" pass), or leaving masked from inside
(only an "out" pass). Suspicious: someone in a face mask comes IN from outside
and soon goes back OUT, taking a bike - the pattern of walking in to steal one.

A candidate is an "in" event followed within WINDOW by an "out" event, where
  - both belong to the same person and either pass shows a face mask, or
  - they were split into two people (face matching is weak on masked faces),
    both passes show a face mask, both people are barely known, the bike is
    not the leaver's own, and the faces still look somewhat alike - otherwise
    a masked rider coming home and a masked neighbour leaving would pair up.
Bikes are plates read on the way out (or within a minute of it). Only
candidates with a bike are reported on Telegram; the rest are listed to review.

Second pattern, from whole-body tracking (bodies.py): a person walks IN toward
the camera with no face detected (helmet / face fully covered), and within
WINDOW someone with the same clothes and build (ReID >= REID_MIN) goes OUT
with a bike - read plate, or a motorbike that moved along with them. Leaving
without a visible face is normal (backs to the door camera), so only the
arrival has to be faceless.

Score (for ordering): mask 2, bike out 3, someone else's bike +3, stranger /
barely seen +2, night +1, cap/hat +1.
"""
from datetime import datetime, timedelta

import numpy as np

import bodies
import db
import strangers
import vehicles

REID_MIN = 0.70  # across two cameras, similar dark clothes reach 0.6+; 0.55 paired residents

WINDOW = timedelta(minutes=20)
# In and out closer than this are one person manoeuvring (a body track split in two
# while turning a bike), not someone who went in and came back with a bike.
MIN_GAP = timedelta(seconds=45)
SPLIT_MIN_SIMILARITY = 0.25
BARELY_SEEN = 2


def _face_similarity(e1, e2):
    c = db.conn()
    def embs(eid):
        rows = c.execute("SELECT emb FROM faces WHERE event_id=?", (eid,)).fetchall()
        m = np.stack([db.blob_to_emb(r["emb"]) for r in rows]) if rows else np.zeros((0, 128), np.float32)
        return m / (np.linalg.norm(m, axis=1, keepdims=True) + 1e-9)
    a, b = embs(e1), embs(e2)
    return float((a @ b.T).max()) if len(a) and len(b) else 0.0
NIGHT = ("23:00", "05:00")


def evaluate(days_back=30):
    """Suspicious in→out sequences, newest first."""
    c = db.conn()
    since = (datetime.now() - timedelta(days=days_back + 1)).isoformat()
    evs = c.execute("SELECT * FROM events WHERE start>=? AND direction IS NOT NULL ORDER BY start", (since,)).fetchall()
    if not evs:
        return []
    marks = ",".join("?" * len(evs))
    ids = [e["id"] for e in evs]
    masked = {r[0] for r in c.execute(f"SELECT DISTINCT event_id FROM faces WHERE mask=1 AND event_id IN ({marks})", ids)}
    hatted = {r[0] for r in c.execute(f"SELECT DISTINCT event_id FROM faces WHERE hat=1 AND event_id IN ({marks})", ids)}
    stranger_events = {i for a in strangers.appearances(days_back=days_back) for i in a["event_ids"]}
    seen = dict(c.execute("SELECT person_id, COUNT(*) FROM events GROUP BY person_id").fetchall())
    cutoff = (datetime.now() - timedelta(days=days_back)).isoformat()

    out, used_out = [], set()
    ins = [e for e in evs if e["direction"] == "in"]
    outs = [e for e in evs if e["direction"] == "out"]
    for e2 in outs:
        t2 = datetime.fromisoformat(e2["start"])
        if e2["start"] < cutoff or e2["id"] in used_out:
            continue
        best = None
        for e1 in ins:
            t1 = datetime.fromisoformat(e1["start"])
            if not (MIN_GAP <= t2 - t1 <= WINDOW):
                continue
            same = e1["person_id"] == e2["person_id"]
            ok = same and (e1["id"] in masked or e2["id"] in masked)
            if not same and e1["id"] in masked and e2["id"] in masked \
                    and seen.get(e1["person_id"], 0) <= BARELY_SEEN and seen.get(e2["person_id"], 0) <= BARELY_SEEN:
                bikes = [r["text"] for r in c.execute(
                    "SELECT DISTINCT text FROM plates WHERE event_id=? AND parked=0 AND text IS NOT NULL", (e2["id"],))]
                own_bike = any(vehicles.owner(t)[0] == e2["person_id"] for t in bikes)
                ok = not own_bike and _face_similarity(e1["id"], e2["id"]) >= SPLIT_MIN_SIMILARITY
            if ok:
                # Prefer the same person, then the most recent "in".
                rank = (same, t1)
                if best is None or rank > best[0]:
                    best = (rank, e1)
        if best is None:
            continue
        e1 = best[1]
        used_out.add(e2["id"])
        lo = (t2 - timedelta(minutes=1)).isoformat()
        hi = (datetime.fromisoformat(e2["end"]) + timedelta(minutes=1)).isoformat()
        plates = [r["text"] for r in c.execute(
            "SELECT DISTINCT p.text FROM plates p JOIN events e ON e.id=p.event_id"
            " WHERE e.person_id=? AND e.start>=? AND e.start<=? AND p.parked=0 AND p.text IS NOT NULL",
            (e2["person_id"], lo, hi))]
        others_bike = []
        for t in plates:
            own, _ = vehicles.owner(t)
            if own and own not in (e1["person_id"], e2["person_id"]):
                others_bike.append((t, own))

        score, reasons = 2, ["đeo khẩu trang, vào rồi ra trong " + f"{int((t2 - datetime.fromisoformat(e1['start'])).total_seconds() // 60)} phút"]
        if plates:
            score += 3
            reasons.append("dắt xe ra")
        else:
            reasons.append("không đọc được xe")
        if others_bike:
            score += 3
            reasons.append("xe của người khác")
        if e1["id"] in stranger_events or e2["id"] in stranger_events or seen.get(e2["person_id"], 0) <= 2:
            score += 2
            reasons.append("người lạ / hiếm khi thấy")
        hm = e1["start"][11:16]
        if hm >= NIGHT[0] or hm < NIGHT[1]:
            score += 1
            reasons.append("ban đêm")
        if e1["id"] in hatted or e2["id"] in hatted:
            score += 1
            reasons.append("đội mũ")
        out.append({
            "person_id": e2["person_id"],
            "in_person_id": e1["person_id"],
            "in_time": e1["start"],
            "start": e1["start"],
            "end": e2["end"],
            "out_time": e2["start"],
            "event_ids": [e2["id"], e1["id"]],   # first id is the alert key
            "channels": sorted({e1["channel"], e2["channel"]}),
            "direction": "out",
            "plates": plates,
            "others_bike": others_bike,
            "with_bike": bool(plates),
            "score": score,
            "reasons": reasons,
        })
    out += _faceless(c, cutoff, seen)
    return sorted(out, key=lambda a: a["out_time"], reverse=True)


def _faceless(c, cutoff, seen):
    """Faceless arrival, then an exit with a bike by someone dressed the same."""
    rows = bodies.conn().execute(
        "SELECT * FROM bodies WHERE start>=? AND direction IS NOT NULL AND reid IS NOT NULL ORDER BY start", (cutoff,)
    ).fetchall()
    arrivals = [b for b in rows if b["direction"] == "in" and b["approach"] == "toward" and b["face_event"] is None]
    found = []
    for b2 in rows:
        if b2["direction"] != "out":
            continue
        plates = []
        if b2["face_event"]:
            plates = [r["text"] for r in c.execute(
                "SELECT DISTINCT text FROM plates WHERE event_id=? AND parked=0 AND text IS NOT NULL", (b2["face_event"],))]
        if not (b2["with_bike"] or plates):
            continue
        t2 = datetime.fromisoformat(b2["start"])
        v2 = np.frombuffer(b2["reid"], np.float32)
        best = None
        for b1 in arrivals:
            dt = t2 - datetime.fromisoformat(b1["end"])
            if not (MIN_GAP <= dt <= WINDOW):
                continue
            sim = float(np.frombuffer(b1["reid"], np.float32) @ v2)
            if sim >= REID_MIN and (best is None or sim > best[0]):
                best = (sim, b1)
        if not best:
            continue
        sim, b1 = best
        leaver = c.execute("SELECT person_id FROM events WHERE id=?", (b2["face_event"],)).fetchone() if b2["face_event"] else None
        pid = leaver["person_id"] if leaver else None
        if pid and seen.get(pid, 0) > 2 and any(vehicles.owner(t)[0] == pid for t in plates):
            continue  # a known resident leaving on their own bike
        others_bike = [(t, vehicles.owner(t)[0]) for t in plates if vehicles.owner(t)[0] not in (None, pid)]
        mins = int((t2 - datetime.fromisoformat(b1["start"])).total_seconds() // 60)
        score = 2 + 3 + (3 if others_bike else 0)
        reasons = [f"vào không thấy mặt, cùng dáng người ra sau {mins} phút (giống {sim:.0%})",
                   "dắt xe ra" if plates else "có xe máy đi cùng khi ra"]
        if others_bike:
            reasons.append("xe của người khác")
        hm = b1["start"][11:16]
        if hm >= NIGHT[0] or hm < NIGHT[1]:
            score += 1
            reasons.append("ban đêm")
        found.append({
            "person_id": pid,
            "in_person_id": None,
            "in_time": b1["start"],
            "start": b1["start"],
            "end": b2["end"],
            "out_time": b2["start"],
            "event_ids": [-b2["id"]] + ([b2["face_event"]] if b2["face_event"] else []),  # negative = body id
            "body_ids": [b1["id"], b2["id"]],
            "channels": sorted({b1["channel"], b2["channel"]}),
            "direction": "out",
            "plates": plates,
            "others_bike": others_bike,
            "with_bike": True,
            "score": score,
            "reasons": reasons,
        })
    return found
