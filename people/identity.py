"""Assign captured faces to people and maintain each person's reference faces.

Matching compares the event's faces against every person's reference faces
(cosine similarity of SFace or ArcFace embeddings, max over pairs). Below the
match threshold a new
"Người lạ" is created: over-splitting is fixed with one merge click in the web
UI, while a wrong merge silently pollutes a person's references.
"""
import os
import shutil
from datetime import datetime

import numpy as np

import db

# Similarity scales differ per recognition model (EMBED_MODEL, see capture.Writer).
#   match:   same person; suggest: "có thể là cùng người" in the web UI
#   hint:    floor for a track continuing at the same spot (ingest)
#   group:   people pairs offered for merging (similar_groups)
# ArcFace at the office: with MATCH_ALL_FACES the best of hundreds of stored faces is taken,
# and side views of a different person reached 0.39-0.42 (Huyền -> Sơn, Phúc -> Giàu), each
# wrong face then pulling in more. Of 1135 named visits only 10 scored 0.38-0.45, so 0.45 costs
# little: those fall back to the seat hint or a new unnamed person, fixed with one move.
THRESHOLDS = {
    "sface": {"match": 0.47, "suggest": 0.30, "hint": 0.25, "group": 0.38},
    "arcface": {"match": 0.45, "suggest": 0.25, "hint": 0.20, "group": 0.30},
}


def threshold(kind):
    """Read at call time: capture.py imports this module before loading .env."""
    if kind == "match" and os.environ.get("MATCH_THRESHOLD"):
        return float(os.environ["MATCH_THRESHOLD"])
    return THRESHOLDS[os.environ.get("EMBED_MODEL", "sface")][kind]


REF_LIMIT = 12


def _norm(m):
    m = np.atleast_2d(m).astype(np.float32)
    return m / (np.linalg.norm(m, axis=1, keepdims=True) + 1e-9)


def reference_matrix():
    """(person_ids, normalised embeddings) for all reference faces.

    MATCH_ALL_FACES=1 compares against every face ever stored instead (office): the 12
    references are the sharpest frontal shots, so someone resting their chin on a hand
    at their desk scored 0.27-0.41 against them but 0.55-0.81 against all their faces.
    """
    where = "" if os.environ.get("MATCH_ALL_FACES") == "1" else " WHERE ref_path IS NOT NULL OR upload IS NOT NULL"
    rows = db.conn().execute("SELECT person_id, emb FROM faces" + where).fetchall()
    if not rows:
        return np.array([], dtype=int), np.zeros((0, 128), np.float32)
    ids = np.array([r["person_id"] for r in rows])
    return ids, _norm(np.stack([db.blob_to_emb(r["emb"]) for r in rows]))


def best_matches(embs, exclude=None):
    """[(person_id, similarity)] sorted best first, one entry per person."""
    ids, refs = reference_matrix()
    if len(ids) == 0:
        return []
    sims = (_norm(embs) @ refs.T).max(axis=0)
    best = {}
    for pid, s in zip(ids.tolist(), sims.tolist()):
        if pid != exclude and s > best.get(pid, -1):
            best[pid] = s
    return sorted(best.items(), key=lambda kv: -kv[1])


def event_matches(event_ids):
    """{event_id: [(person_id, similarity)] best first}: who each event's faces look like,
    compared with every stored face outside that event (its own faces would match themselves)."""
    rows = db.conn().execute("SELECT event_id, person_id, emb FROM faces").fetchall()
    if not rows or not event_ids:
        return {}
    evs = np.array([r["event_id"] or 0 for r in rows])
    pids = np.array([r["person_id"] for r in rows])
    m = _norm(np.stack([db.blob_to_emb(r["emb"]) for r in rows]))
    people = {pid: pids == pid for pid in set(pids.tolist())}
    out = {}
    for eid in event_ids:
        own = evs == eid
        if not own.any():
            out[eid] = []
            continue
        sims = (m[own] @ m.T).max(axis=0)
        sims[own] = -1
        best = {pid: float(sims[mask].max()) for pid, mask in people.items()}
        out[eid] = sorted(((p, v) for p, v in best.items() if v > -1), key=lambda kv: -kv[1])
    return out


def direction_for(channel, approach):
    """Channel setting says what walking toward the camera means: 'in' or 'out'."""
    toward = db.get_setting(f"ch{channel}_toward")
    if toward not in ("in", "out") or approach is None:
        return None
    if approach == "toward":
        return toward
    return "out" if toward == "in" else "in"


def ingest(rec):
    """Store one capture record (as written by capture.Writer) and assign a person.

    Returns (event_id, person_id), or (None, None) when the pass is dropped.
    """
    c = db.conn()
    embs = np.stack([np.asarray(f["embedding"], np.float32) for f in rec["faces"]])
    matches = best_matches(embs)
    now = datetime.now().isoformat(timespec="seconds")
    hint = rec.get("person_hint")
    hint_sim = dict(matches).get(hint, -1)
    if matches and matches[0][1] >= threshold("match"):
        pid = matches[0][0]  # a clear match wins even over a hint: someone else took the seat
    elif hint_sim >= threshold("hint"):
        # Same spot moments after this person's previous track (capture.hint_at): a chin on a
        # hand or a bowed head scores low, but it is still them. The floor keeps a stranger
        # who sits down right after out of their record.
        pid = hint
    # NEW_PERSON_MIN_FACE (px): an unmatched pass only creates a person when its best face is this wide.
    # The office uses 60: tiny faces behind a monitor never match anyone and flooded the list.
    # Read here, not at import: capture.py imports this module before loading .env.
    elif max(f["w"] for f in rec["faces"]) < int(os.environ.get("NEW_PERSON_MIN_FACE", "0")):
        return None, None  # too small to recognise later: a new "person" here would only be noise
    else:
        pid = c.execute("INSERT INTO people(created) VALUES(?)", (now,)).lastrowid

    approach = rec.get("approach")
    cur = c.execute(
        "INSERT INTO events(person_id, channel, start, end, hits, approach, direction, context) VALUES(?,?,?,?,?,?,?,?)",
        (pid, rec["channel"], rec["start"], rec["end"], rec["hits"], approach,
         direction_for(rec["channel"], approach), rec.get("context")),
    )
    eid = cur.lastrowid
    for f in rec["faces"]:
        c.execute(
            "INSERT INTO faces(event_id, person_id, path, w, score, quality, emb, mask, hat) VALUES(?,?,?,?,?,?,?,?,?)",
            (eid, pid, f["file"], f["w"], f["score"], f["quality"], db.emb_to_blob(f["embedding"]),
             None if f.get("mask") is None else int(f["mask"]), None if f.get("hat") is None else int(f["hat"])),
        )
    c.execute("UPDATE people SET last_seen=MAX(COALESCE(last_seen,''), ?) WHERE id=?", (rec["end"], pid))
    c.commit()
    refresh_references(pid)
    return eid, pid


def refresh_references(pid):
    """Keep the REF_LIMIT best faces (with an image on disk) as references."""
    c = db.conn()
    rows = c.execute(
        "SELECT id, path, ref_path, quality FROM faces WHERE person_id=? AND upload IS NULL ORDER BY quality DESC", (pid,)
    ).fetchall()
    keep, drop = [], []
    for r in rows:
        has_image = r["ref_path"] or (r["path"] and (db.CAPTURES / r["path"]).exists())
        (keep if has_image and len(keep) < REF_LIMIT else drop).append(r)
    pdir = db.PEOPLE_DIR / str(pid)
    for r in keep:
        target = f"{pid}/{r['id']}.jpg"
        if r["ref_path"] != target:
            pdir.mkdir(parents=True, exist_ok=True)
            src = db.PEOPLE_DIR / r["ref_path"] if r["ref_path"] else db.CAPTURES / r["path"]
            if src.exists():
                shutil.copy2(src, db.PEOPLE_DIR / target)
                if r["ref_path"]:
                    (db.PEOPLE_DIR / r["ref_path"]).unlink(missing_ok=True)
                c.execute("UPDATE faces SET ref_path=? WHERE id=?", (target, r["id"]))
    for r in drop:
        if r["ref_path"]:
            (db.PEOPLE_DIR / r["ref_path"]).unlink(missing_ok=True)
            c.execute("UPDATE faces SET ref_path=NULL WHERE id=?", (r["id"],))
    c.commit()


def prune_faces(pid, limit, same=0.95):
    """Keep at most `limit` faces of a person for matching (MATCH_ALL_FACES compares them all).

    Best quality first; a face nearly identical to one already kept (someone sitting still)
    adds nothing and goes first. References, and the best face of each visit whose photos
    are still on disk (shown on the web), are always kept. Returns how many were deleted.
    """
    c = db.conn()
    rows = c.execute("SELECT id, emb, path, ref_path, upload FROM faces WHERE person_id=? ORDER BY ref_path IS NULL, quality DESC",
                     (pid,)).fetchall()
    if len(rows) <= limit:
        return 0
    shown = {r[0] for r in c.execute(
        "SELECT (SELECT id FROM faces WHERE event_id=e.id ORDER BY quality DESC LIMIT 1) FROM events e "
        "WHERE e.person_id=? AND e.context IS NOT NULL", (pid,))}
    kept, drop = [], []
    for r in rows:
        e = _norm(db.blob_to_emb(r["emb"]))[0]
        if r["ref_path"] or r["upload"] or r["id"] in shown or (len(kept) < limit and (not kept or float((np.stack(kept) @ e).max()) < same)):
            kept.append(e)
        else:
            drop.append(r)
    # Too few distinct faces to fill the limit: top up with the best of the near-duplicates.
    spare = limit - len(kept)
    if spare > 0:
        drop = drop[spare:]
    for r in drop:
        if r["path"]:
            (db.CAPTURES / r["path"]).unlink(missing_ok=True)
    c.executemany("DELETE FROM faces WHERE id=?", [(r["id"],) for r in drop])
    c.commit()
    return len(drop)


def merge(source, target):
    """Move everything from person `source` into `target`, keeping target's details."""
    if source == target:
        return
    c = db.conn()
    src = c.execute("SELECT * FROM people WHERE id=?", (source,)).fetchone()
    tgt = c.execute("SELECT * FROM people WHERE id=?", (target,)).fetchone()
    if not src or not tgt:
        return
    for col in ("name", "apartment", "phone", "note"):
        if not tgt[col] and src[col]:
            c.execute(f"UPDATE people SET {col}=? WHERE id=?", (src[col], target))
    if src["name"] and tgt["name"] and src["name"] != tgt["name"]:
        # Keep the dropped name so a wrong choice can be undone by hand.
        note = c.execute("SELECT note FROM people WHERE id=?", (target,)).fetchone()["note"]
        extra = f"Đã gộp từ: {src['name']}" + (f" ({src['apartment']})" if src["apartment"] else "")
        c.execute("UPDATE people SET note=? WHERE id=?", ((note + "\n" if note else "") + extra, target))
    for table in ("events", "faces", "plates"):
        c.execute(f"UPDATE {table} SET person_id=? WHERE person_id=?", (target, source))
    c.execute(
        "UPDATE people SET last_seen=(SELECT MAX(end) FROM events WHERE person_id=?) WHERE id=?", (target, target)
    )
    c.execute("DELETE FROM people WHERE id=?", (source,))
    c.commit()
    # Reference files live under people/<pid>/: re-home them.
    for r in c.execute("SELECT id, ref_path FROM faces WHERE person_id=? AND ref_path IS NOT NULL", (target,)).fetchall():
        if not r["ref_path"].startswith(f"{target}/"):
            dst = db.PEOPLE_DIR / str(target) / f"{r['id']}.jpg"
            dst.parent.mkdir(parents=True, exist_ok=True)
            src_file = db.PEOPLE_DIR / r["ref_path"]
            if src_file.exists():
                shutil.move(src_file, dst)
            c.execute("UPDATE faces SET ref_path=? WHERE id=?", (f"{target}/{r['id']}.jpg", r["id"]))
    c.commit()
    shutil.rmtree(db.PEOPLE_DIR / str(source), ignore_errors=True)
    refresh_references(target)


def split_event(event_id):
    """Move one event (and its faces/plates) to a brand-new person: fixes a wrong grouping."""
    return move_event(event_id, None)


def move_event(event_id, target):
    """Move one event (and its faces/plates) to person `target`, or to a new person when None.
    Returns the person it now belongs to."""
    c = db.conn()
    ev = c.execute("SELECT person_id FROM events WHERE id=?", (event_id,)).fetchone()
    if not ev:
        return None
    old = ev["person_id"]
    if target == old:
        return old
    if target is not None and not c.execute("SELECT 1 FROM people WHERE id=?", (target,)).fetchone():
        return None
    new = target or c.execute("INSERT INTO people(created) VALUES(?)", (datetime.now().isoformat(timespec="seconds"),)).lastrowid
    for table in ("events", "faces", "plates"):
        col = "id" if table == "events" else "event_id"
        c.execute(f"UPDATE {table} SET person_id=? WHERE {col}=?", (new, event_id))
    for pid in (old, new):
        c.execute("UPDATE people SET last_seen=(SELECT MAX(end) FROM events WHERE person_id=?) WHERE id=?", (pid, pid))
    c.commit()
    for r in c.execute("SELECT id, ref_path FROM faces WHERE event_id=? AND ref_path IS NOT NULL", (event_id,)).fetchall():
        (db.PEOPLE_DIR / r["ref_path"]).unlink(missing_ok=True)
        c.execute("UPDATE faces SET ref_path=NULL WHERE id=?", (r["id"],))
    c.commit()
    refresh_references(old)
    refresh_references(new)
    if not c.execute("SELECT 1 FROM events WHERE person_id=? UNION SELECT 1 FROM faces WHERE person_id=?", (old, old)).fetchone():
        delete_person(old)  # nothing left; a person with uploaded photos stays
    return new


def delete_event(event_id):
    """Drop a false detection entirely."""
    c = db.conn()
    ev = c.execute("SELECT person_id FROM events WHERE id=?", (event_id,)).fetchone()
    if not ev:
        return
    for r in c.execute("SELECT ref_path, path FROM faces WHERE event_id=?", (event_id,)).fetchall():
        if r["ref_path"]:
            (db.PEOPLE_DIR / r["ref_path"]).unlink(missing_ok=True)
        if r["path"] and r["path"].startswith("keep/"):
            (db.CAPTURES / r["path"]).unlink(missing_ok=True)
    c.execute("DELETE FROM events WHERE id=?", (event_id,))
    c.commit()
    pid = ev["person_id"]
    if c.execute("SELECT 1 FROM events WHERE person_id=?", (pid,)).fetchone():
        c.execute("UPDATE people SET last_seen=(SELECT MAX(end) FROM events WHERE person_id=?) WHERE id=?", (pid, pid))
        c.commit()
        refresh_references(pid)
    elif not c.execute("SELECT 1 FROM faces WHERE person_id=?", (pid,)).fetchone():
        delete_person(pid)


def delete_person(pid):
    c = db.conn()
    for r in c.execute("SELECT path, upload FROM faces WHERE person_id=? AND (upload IS NOT NULL OR path LIKE 'keep/%')",
                       (pid,)).fetchall():
        (db.UPLOADS_DIR / r["upload"] if r["upload"] else db.CAPTURES / r["path"]).unlink(missing_ok=True)
    c.execute("DELETE FROM people WHERE id=?", (pid,))
    c.commit()
    shutil.rmtree(db.PEOPLE_DIR / str(pid), ignore_errors=True)


def recompute_directions(channel):
    c = db.conn()
    for r in c.execute("SELECT id, approach FROM events WHERE channel=?", (channel,)).fetchall():
        c.execute("UPDATE events SET direction=? WHERE id=?", (direction_for(channel, r["approach"]), r["id"]))
    c.commit()


def similar_groups(min_sim=None):
    """Groups of people whose reference faces look alike, for a human to confirm.

    Complete linkage: every pair inside a group must reach `min_sim` (default: the model's
    "group" threshold; pair score = best face-to-face similarity), so weak links cannot
    chain everyone together.
    Returns [(sorted person ids, {(a, b): similarity})], most similar groups first.
    """
    if min_sim is None:
        min_sim = threshold("group")
    rows = db.conn().execute("SELECT person_id, emb FROM faces WHERE ref_path IS NOT NULL").fetchall()
    by_person = {}
    for r in rows:
        by_person.setdefault(r["person_id"], []).append(db.blob_to_emb(r["emb"]))
    pids = sorted(by_person)
    mats = {p: _norm(np.stack(by_person[p])) for p in pids}
    sim = {}
    for i, a in enumerate(pids):
        for b in pids[i + 1:]:
            sim[(a, b)] = sim[(b, a)] = float((mats[a] @ mats[b].T).max())

    clusters = [[p] for p in pids]
    while True:
        best, pair = min_sim, None
        for i in range(len(clusters)):
            for j in range(i + 1, len(clusters)):
                link = min(sim[(a, b)] for a in clusters[i] for b in clusters[j])
                if link >= best:
                    best, pair = link, (i, j)
        if pair is None:
            break
        i, j = pair
        clusters[i] += clusters.pop(j)
    out = []
    for g in clusters:
        if len(g) > 1:
            g = sorted(g)
            out.append((g, {(a, b): sim[(a, b)] for k, a in enumerate(g) for b in g[k + 1:]}))
    return sorted(out, key=lambda g: -min(g[1].values()))


def merge_many(pids, target=None):
    """Merge several people into one and return its id.

    - `target` given (must be one of pids): everyone goes into it.
    - exactly one has a name: everyone goes into the named one.
    - none has a name: they become one brand-new stranger.
    - several have names and no target: refused (None) - the UI asks which name to keep.
    """
    c = db.conn()
    pids = sorted({int(p) for p in pids})
    rows = c.execute(f"SELECT id, name FROM people WHERE id IN ({','.join('?' * len(pids))})", pids).fetchall()
    if len(rows) < 2:
        return rows[0]["id"] if rows else None
    ids = [r["id"] for r in rows]
    named = [r["id"] for r in rows if r["name"]]
    if target is not None and int(target) in ids:
        target = int(target)
    elif len(named) == 1:
        target = named[0]
    elif not named:
        target = c.execute("INSERT INTO people(created) VALUES(?)", (datetime.now().isoformat(timespec="seconds"),)).lastrowid
        c.commit()
    else:
        return None
    for pid in ids:
        if pid != target:
            merge(pid, target)
    c.execute("UPDATE people SET created=(SELECT MIN(start) FROM events WHERE person_id=?) WHERE id=?", (target, target))
    c.commit()
    return target


def discard_unnamed(pids=None):
    """Drop stranger profiles (and their passes) so they are collected afresh.
    Named people are never discarded here. Returns how many were removed."""
    c = db.conn()
    q = "SELECT id FROM people WHERE (name IS NULL OR name='')"
    args = []
    if pids is not None:
        pids = [int(p) for p in pids]
        if not pids:
            return 0
        q += f" AND id IN ({','.join('?' * len(pids))})"
        args = pids
    ids = [r["id"] for r in c.execute(q, args).fetchall()]
    for pid in ids:
        delete_person(pid)
    return len(ids)


def delete_faces(face_ids):
    """Remove face crops (and their embeddings) a person should not be recognised by,
    e.g. someone else's face or a blurry/occluded shot. Pass history is kept."""
    c = db.conn()
    ids = [int(i) for i in face_ids]
    if not ids:
        return
    rows = c.execute(f"SELECT id, person_id, path, ref_path, upload FROM faces WHERE id IN ({','.join('?' * len(ids))})", ids).fetchall()
    for r in rows:
        if r["ref_path"]:
            (db.PEOPLE_DIR / r["ref_path"]).unlink(missing_ok=True)
        if r["upload"]:
            (db.UPLOADS_DIR / r["upload"]).unlink(missing_ok=True)
        if r["path"]:
            (db.CAPTURES / r["path"]).unlink(missing_ok=True)
    c.execute(f"DELETE FROM faces WHERE id IN ({','.join('?' * len(ids))})", ids)
    c.commit()
    for pid in {r["person_id"] for r in rows}:
        refresh_references(pid)
