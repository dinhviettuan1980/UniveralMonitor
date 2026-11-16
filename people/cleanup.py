"""Retention: delete raw captures older than RETENTION_DAYS.

Kept forever: people/ (each person's reference faces), plates/ (plate crops),
captures/keep/ (every stored face crop, so a person's photos can be reviewed) and every row in people.db (events, embeddings, plates), so recognition and
day/week/month/year statistics keep working after the photos are gone.
"""
import json
import os
import shutil
from datetime import date, timedelta

import db

RETENTION_DAYS = int(os.environ.get("RETENTION_DAYS", "7"))


def load_env():
    """Cron starts this without the service environment; MAX_FACES_PER_PERSON lives in .env."""
    env = db.ROOT / ".env"
    if env.exists():
        for line in env.read_text(encoding="utf-8").splitlines():
            if "=" in line and not line.startswith("#"):
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip())


def prune_faces():
    """MAX_FACES_PER_PERSON (0 = unlimited): cap the faces matched per person (identity.prune_faces)."""
    limit = int(os.environ.get("MAX_FACES_PER_PERSON", "0"))
    if not limit:
        return 0
    import identity
    return sum(identity.prune_faces(pid, limit) for (pid,) in db.conn().execute("SELECT id FROM people").fetchall())


def keep_faces(c, cutoff):
    """Move face crops out of day folders about to be deleted, into captures/keep/<face id>.jpg."""
    keep = db.CAPTURES / "keep"
    keep.mkdir(parents=True, exist_ok=True)
    for r in c.execute("SELECT id, path FROM faces WHERE path < ?", (cutoff,)).fetchall():
        src = db.CAPTURES / r["path"]
        if src.exists():
            shutil.move(src, keep / f"{r['id']}.jpg")
            c.execute("UPDATE faces SET path=? WHERE id=?", (f"keep/{r['id']}.jpg", r["id"]))
    c.commit()


def main():
    load_env()
    pruned = prune_faces()
    cutoff = (date.today() - timedelta(days=RETENTION_DAYS)).isoformat()
    c = db.conn()
    keep_faces(c, cutoff)
    removed = []
    for d in sorted(db.CAPTURES.glob("20??-??-??")):
        if d.is_dir() and d.name < cutoff:
            shutil.rmtree(d)
            removed.append(d.name)

    c.execute("UPDATE faces SET path=NULL WHERE path < ?", (cutoff,))
    c.execute("UPDATE events SET context=NULL WHERE context < ?", (cutoff,))
    c.commit()

    # Lock crops: keep labelled examples forever, drop the rest after retention.
    import lockwatch
    lc = lockwatch.conn()
    for r in lc.execute("SELECT id, path FROM lock_obs WHERE label IS NULL AND ts < ?", (cutoff,)).fetchall():
        (lockwatch.LOCK_DIR / r["path"]).unlink(missing_ok=True)
    lc.execute("DELETE FROM lock_obs WHERE label IS NULL AND ts < ?", (cutoff,))
    lc.commit()

    # Body crops: same retention; rows (direction, bike, ReID) stay for history.
    import bodies
    for d in sorted(bodies.BODIES_DIR.glob("20??-??-??")):
        if d.is_dir() and d.name < cutoff:
            shutil.rmtree(d)
    bc = bodies.conn()
    bc.execute("UPDATE bodies SET crop=NULL WHERE crop < ?", (cutoff,))
    bc.commit()

    index = db.CAPTURES / "index.jsonl"
    if index.exists():
        lines = [l for l in index.read_text(encoding="utf-8").splitlines() if l and json.loads(l)["start"][:10] >= cutoff]
        index.write_text("".join(l + "\n" for l in lines), encoding="utf-8")

    if removed:
        print("removed", removed)
    if pruned:
        print("pruned faces", pruned)


if __name__ == "__main__":
    main()
