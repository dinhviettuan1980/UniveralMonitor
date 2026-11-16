"""Numbers behind the Tổng quan dashboard, computed from people.db on request.

Everything is derived from events/bodies/plates (no summary tables), so merges,
splits and deletions show up immediately. Sections:
  kpi       today's people / in / out, estimated at home, strangers, suspects
  system    camera and alert health
  hourly    today's in/out per hour + 7-day average
  heatmap   visits per weekday x hour (last 28 days)
  daily     in/out/unknown per day and distinct people (last 30 days)
  habits    per person: usual leave / return time, days present, 7-day strip
  timeline  per person away-from-home spans for one day
  anomalies deviations from a person's own routine
  night     who is active 23:00-05:00 (7 days)
  coverage  share of passes by named people / strangers / faceless (7 days)
  bikes     bikes in/out per hour today, plates without owner, bikes not seen lately
"""
import os
import re
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta
from statistics import median

import bodies
import casing
import db
import strangers
import theft
import vehicles
from plates import pretty

VISIT_GAP = timedelta(minutes=3)
NIGHT = ("23:00", "05:00")


def _visits(rows):
    out = []
    for r in rows:
        t, end = datetime.fromisoformat(r["start"]), datetime.fromisoformat(r["end"])
        if out and out[-1]["person_id"] == r["person_id"] and t - out[-1]["_end"] <= VISIT_GAP:
            v = out[-1]
            v["events"].append(r)
            v["_end"] = max(v["_end"], end)
        else:
            out.append({"person_id": r["person_id"], "_start": t, "_end": end, "events": [r]})
    for v in out:
        dirs = Counter(e["direction"] for e in v["events"] if e["direction"])
        v["dir"] = dirs.most_common(1)[0][0] if dirs else None
        v["start"] = v["_start"]
    return out


def _minutes(t):
    return t.hour * 60 + t.minute


def _hm(m):
    m = int(round(m)) % 1440
    return f"{m // 60:02d}:{m % 60:02d}"


def _cover(c, pid):
    r = c.execute("SELECT ref_path FROM faces WHERE person_id=? AND ref_path IS NOT NULL ORDER BY quality DESC LIMIT 1", (pid,)).fetchone()
    return r["ref_path"] if r else None


def _system():
    """Camera health from the last 'stats' line in capture.log, plus alert config."""
    log = db.ROOT / "capture.log"
    out = {"stats_at": None, "channels": {}, "telegram": bool(os.environ.get("TELEGRAM_BOT_TOKEN") and os.environ.get("TELEGRAM_CHAT_ID"))}
    if log.exists():
        with open(log, "rb") as f:
            f.seek(0, 2)
            f.seek(max(0, f.tell() - 60000))
            tail = f.read().decode(errors="replace").splitlines()
        stats = [l for l in tail if " stats " in l]
        if stats:
            out["stats_at"] = stats[-1][:19]
            for ch, frames in re.findall(r"(\d+): \{'frames': (\d+)", stats[-1]):
                out["channels"][int(ch)] = int(frames)
    return out


def build(day=None):
    c = db.conn()
    now = datetime.now()
    day = day or date.today()
    d0 = datetime.combine(day, datetime.min.time())
    d1 = d0 + timedelta(days=1)
    since60 = (d0 - timedelta(days=60)).isoformat()
    rows = c.execute("SELECT * FROM events WHERE start>=? ORDER BY person_id, start", (since60,)).fetchall()
    visits = _visits(rows)
    people = {r["id"]: r for r in c.execute("SELECT * FROM people")}
    name = lambda pid: (people[pid]["name"] or f"Người lạ #{pid}") if pid in people else f"#{pid}"

    today = [v for v in visits if d0 <= v["start"] < d1]
    # ---------------------------------------------------------------- kpi
    last_dir = {}
    for v in sorted((v for v in visits if v["dir"] and v["start"] >= now - timedelta(hours=48) and v["start"] < d1),
                    key=lambda v: v["start"]):
        last_dir[v["person_id"]] = v["dir"]
    t7 = (now - timedelta(days=7))
    strangers_24 = [a for a in strangers.appearances(days_back=1) if datetime.fromisoformat(a["start"]) >= now - timedelta(hours=24)]
    suspects_7 = theft.evaluate(days_back=7)
    suspects_24 = [s for s in suspects_7 if datetime.fromisoformat(s["out_time"]) >= now - timedelta(hours=24)]
    kpi = {
        "people": len({v["person_id"] for v in today}),
        "in": sum(v["dir"] == "in" for v in today),
        "out": sum(v["dir"] == "out" for v in today),
        "unknown": sum(v["dir"] is None for v in today),
        "home": sum(1 for d in last_dir.values() if d == "in"),
        "strangers24": len(strangers_24),
        "suspects24": len(suspects_24),
        "named_total": sum(1 for p in people.values() if p["name"]),
        "people_total": len(people),
    }

    # ---------------------------------------------------------------- hourly
    hourly = [{"h": h, "in": 0, "out": 0, "unk": 0, "avg": 0.0} for h in range(24)]
    for v in today:
        hourly[v["start"].hour][{"in": "in", "out": "out"}.get(v["dir"], "unk")] += 1
    prev7 = [v for v in visits if d0 - timedelta(days=7) <= v["start"] < d0]
    active_days = max(1, len({v["start"].date() for v in prev7}))
    for v in prev7:
        hourly[v["start"].hour]["avg"] += 1 / active_days

    # ---------------------------------------------------------------- heatmap
    heat = [[0] * 24 for _ in range(7)]
    for v in visits:
        if v["start"] >= d1 - timedelta(days=28) and v["start"] < d1:
            heat[v["start"].weekday()][v["start"].hour] += 1

    # ---------------------------------------------------------------- daily (30 days)
    daily = []
    for i in range(29, -1, -1):
        dd = day - timedelta(days=i)
        vs = [v for v in visits if v["start"].date() == dd]
        daily.append({"d": dd.isoformat(), "in": sum(v["dir"] == "in" for v in vs), "out": sum(v["dir"] == "out" for v in vs),
                      "unk": sum(v["dir"] is None for v in vs), "people": len({v["person_id"] for v in vs})})

    # ---------------------------------------------------------------- habits (14 days)
    by_person = defaultdict(list)
    for v in visits:
        if d1 - timedelta(days=14) <= v["start"] < d1:
            by_person[v["person_id"]].append(v)
    habits = []
    routine = {}
    for pid, vs in by_person.items():
        days = defaultdict(list)
        for v in vs:
            days[v["start"].date()].append(v)
        first_out = [_minutes(min(x["start"] for x in dv if x["dir"] == "out")) for dv in days.values() if any(x["dir"] == "out" for x in dv)]
        last_in = [_minutes(max(x["start"] for x in dv if x["dir"] == "in")) for dv in days.values() if any(x["dir"] == "in" for x in dv)]
        hours = [_minutes(v["start"]) for v in vs]
        routine[pid] = {"out": median(first_out) if first_out else None, "in": median(last_in) if last_in else None,
                        "n_in_days": len(last_in), "days": len(days), "hours": hours}
        strip = [(day - timedelta(days=6 - i)) in days for i in range(7)]
        habits.append({
            "pid": pid, "name": name(pid), "named": bool(people.get(pid) and people[pid]["name"]),
            "apartment": people[pid]["apartment"] if pid in people else None, "cover": _cover(c, pid),
            "out": _hm(routine[pid]["out"]) if routine[pid]["out"] is not None else None,
            "in": _hm(routine[pid]["in"]) if routine[pid]["in"] is not None else None,
            "days7": sum(strip), "strip": strip, "visits14": len(vs),
            "last": max(v["start"] for v in vs).isoformat(timespec="minutes"),
        })
    habits.sort(key=lambda h: (-h["days7"], not h["named"], -h["visits14"]))

    # ---------------------------------------------------------------- timeline (one day)
    timeline = []
    for pid in sorted({v["person_id"] for v in today}, key=lambda p: (not (p in people and people[p]["name"]), p)):
        pv = sorted((v for v in visits if v["person_id"] == pid and v["start"] < d1), key=lambda v: v["start"])
        before = [v for v in pv if v["start"] < d0 and v["dir"]]
        away_from = d0 if before and before[-1]["dir"] == "out" else None
        spans, marks = [], []
        for v in (v for v in pv if v["start"] >= d0):
            marks.append({"t": _minutes(v["start"]), "dir": v["dir"]})
            if v["dir"] == "out" and away_from is None:
                away_from = v["start"]
            elif v["dir"] == "in" and away_from is not None:
                spans.append([_minutes(away_from) if away_from > d0 else 0, _minutes(v["start"])])
                away_from = None
        if away_from is not None:
            end = min(now, d1)
            spans.append([_minutes(away_from) if away_from > d0 else 0, 1440 if end >= d1 else _minutes(end)])
        timeline.append({"pid": pid, "name": name(pid), "named": bool(pid in people and people[pid]["name"]),
                         "spans": spans, "marks": marks})
    timeline = timeline[:40]

    # ---------------------------------------------------------------- anomalies
    anomalies = []
    if day == date.today():
        nowm = _minutes(now)
        for pid, r in routine.items():
            if r["days"] < 3:
                continue
            tv = sorted((v for v in today if v["person_id"] == pid), key=lambda v: v["start"])
            dirs = [v["dir"] for v in tv if v["dir"]]
            if r["in"] is not None and r["n_in_days"] >= 3 and dirs and dirs[-1] == "out" and nowm > r["in"] + 90:
                anomalies.append({"pid": pid, "name": name(pid), "kind": "late",
                                  "text": f"Chưa về — thường về khoảng {_hm(r['in'])}, ra lúc {tv[-1]['start']:%H:%M}"})
            past = [m for v in by_person[pid] if v["start"] < d0 for m in [_minutes(v["start"])]]
            for v in tv:
                m = _minutes(v["start"])
                if len(past) >= 5 and all(min(abs(m - p), 1440 - abs(m - p)) > 90 for p in past):
                    anomalies.append({"pid": pid, "name": name(pid), "kind": "odd",
                                      "text": f"Xuất hiện lúc {v['start']:%H:%M} — giờ chưa từng thấy ở người này"})
                    break
        for pid, r in routine.items():
            last = max(v["start"] for v in by_person[pid])
            if r["days"] >= 5 and now - last >= timedelta(days=2):
                anomalies.append({"pid": pid, "name": name(pid), "kind": "absent",
                                  "text": f"Không thấy {(now - last).days} ngày (thường có mặt {r['days']}/14 ngày)"})

    # ---------------------------------------------------------------- night (7 days)
    night = Counter()
    for v in visits:
        hm = v["start"].strftime("%H:%M")
        if v["start"] >= t7 and (hm >= NIGHT[0] or hm < NIGHT[1]):
            night[v["person_id"]] += 1
    night_list = [{"pid": p, "name": name(p), "n": n} for p, n in night.most_common(10)]

    # ---------------------------------------------------------------- coverage (7 days)
    v7 = [v for v in visits if v["start"] >= t7]
    named = sum(1 for v in v7 if v["person_id"] in people and people[v["person_id"]]["name"])
    faceless = bodies.conn().execute(
        "SELECT COUNT(*) FROM bodies WHERE start>=? AND face_event IS NULL AND direction IS NOT NULL", (t7.isoformat(),)).fetchone()[0]
    coverage = {"named": named, "strangers": len(v7) - named, "faceless": faceless}

    # ---------------------------------------------------------------- bikes
    bike_hourly = [{"h": h, "in": 0, "out": 0} for h in range(24)]
    for b in bodies.conn().execute("SELECT start, direction FROM bodies WHERE with_bike=1 AND start>=? AND start<?",
                                   (d0.isoformat(), d1.isoformat())):
        if b["direction"] in ("in", "out"):
            bike_hourly[int(b["start"][11:13])][b["direction"]] += 1
    plate_rows = c.execute(
        "SELECT text, COUNT(*) n, MAX(ts) last FROM plates WHERE parked=0 AND text IS NOT NULL GROUP BY text").fetchall()
    no_owner, stale = [], []
    for r in plate_rows:
        own, how = vehicles.owner(r["text"])
        if own is None and r["n"] >= 2:
            no_owner.append({"text": r["text"], "pretty": pretty(r["text"]), "n": r["n"], "last": r["last"][:16]})
        elif own and datetime.fromisoformat(r["last"]) < now - timedelta(days=7):
            stale.append({"text": r["text"], "pretty": pretty(r["text"]), "owner": name(own), "pid": own, "last": r["last"][:10]})
    no_owner.sort(key=lambda x: -x["n"])

    # ---------------------------------------------------------------- security list (7 days)
    security = []
    for a in strangers.appearances(days_back=7):
        security.append({"kind": "stranger", "time": a["start"], "pid": a["person_id"], "name": name(a["person_id"]),
                         "text": "Lần đầu xuất hiện" if a["reason"] == "first" else f"Quay lại sau {a['gap_days']} ngày",
                         "cover": _cover(c, a["person_id"])})
    for s in suspects_7:
        security.append({"kind": "theft", "time": s["out_time"], "pid": s["person_id"],
                         "name": name(s["person_id"]) if s["person_id"] else "Người không rõ mặt",
                         "text": f"Nghi vấn ({s['score']} điểm): " + ", ".join(s["reasons"]),
                         "cover": _cover(c, s["person_id"]) if s["person_id"] else None})
    for a in casing.evaluate(days_back=7):
        pid = a["persons"][0] if a["persons"] else None
        security.append({"kind": "theft", "time": a["start"], "pid": pid,
                         "name": name(pid) if pid else "Người không rõ mặt",
                         "text": f"Nghi trộm ({a['level']}): " + ", ".join(a["reasons"]), "cover": _cover(c, pid) if pid else None})
    security.sort(key=lambda x: x["time"], reverse=True)

    return {
        "day": day.isoformat(), "now": now.isoformat(timespec="minutes"), "is_today": day == date.today(),
        "kpi": kpi, "system": _system(), "hourly": hourly, "heatmap": heat, "daily": daily,
        "habits": habits[:40], "timeline": timeline, "anomalies": anomalies[:20], "night": night_list,
        "coverage": coverage, "bike_hourly": bike_hourly, "no_owner": no_owner[:12], "stale": stale[:12],
        "security": security[:15],
    }
