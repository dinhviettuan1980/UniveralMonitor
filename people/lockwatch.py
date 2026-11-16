"""Watch the front-door fingerprint lock on one channel and alert on Telegram.

Every LOCK_INTERVAL seconds the lock region (ROI, in 1920x1080 frame coords) is
cropped and stored. The owner labels crops in the web UI (locked / unlocked /
open / blocked); new crops are classified by nearest labelled examples, since
the bolt is only a few pixels wide and lighting differs day and night. A crop
unlike every example is "unknown" and never triggers anything.

If both leaves are closed but the bolt is not engaged ("unlocked") for
LOCK_ALERT_MINUTES, a Telegram message with photos is sent, repeated every
LOCK_REPEAT_MINUTES, and a follow-up when it is locked again. An open door
(people passing through) does not alert and restarts the count.
"""
import json
import logging
import mimetypes
import os
import threading
import time
import urllib.request
import uuid
from datetime import datetime

import cv2
import numpy as np

import db

log = logging.getLogger("lock")

LOCK_DIR = db.ROOT / "lock"
LOCK_CHANNEL = int(os.environ.get("LOCK_CHANNEL", "3"))
LOCK_INTERVAL = int(os.environ.get("LOCK_INTERVAL", "120"))
ALERT_MINUTES = float(os.environ.get("LOCK_ALERT_MINUTES", "5"))
REPEAT_MINUTES = float(os.environ.get("LOCK_REPEAT_MINUTES", "30"))
DEFAULT_ROI = "1300,200,300,220"  # x,y,w,h around the lock in the 1920x1080 frame
LABELS = {"locked": "Đã khoá", "unlocked": "Khép, chưa khoá", "open": "Cửa đang mở", "blocked": "Bị che"}
NOT_LOCKED = ("unlocked",)  # only "closed but not locked" alerts
MIN_SIMILARITY = 0.80  # below this to every example the crop is "unknown"
FEATURE_SIZE = (96, 72)

SCHEMA = """
CREATE TABLE IF NOT EXISTS lock_obs (
    id INTEGER PRIMARY KEY,
    ts TEXT NOT NULL,
    path TEXT NOT NULL,       -- under lock/
    feat BLOB NOT NULL,
    pred TEXT,                -- classifier output, NULL until examples exist
    score REAL,
    label TEXT                -- owner's label (training example)
);
CREATE INDEX IF NOT EXISTS lock_obs_ts ON lock_obs(ts);
CREATE INDEX IF NOT EXISTS lock_obs_label ON lock_obs(label) WHERE label IS NOT NULL;
CREATE TABLE IF NOT EXISTS lock_incidents (
    id INTEGER PRIMARY KEY,
    start TEXT NOT NULL,      -- first observation of closed-but-not-locked
    last_ok TEXT,             -- last observation before it that was locked/open
    alerted TEXT,             -- when Telegram was first sent
    ended TEXT,               -- when it was seen locked again
    photo TEXT,               -- lock crop under lock/
    suspects TEXT             -- JSON list from suspects()
);
"""


def conn():
    c = db.conn()
    c.executescript(SCHEMA)
    return c


def roi():
    try:
        x, y, w, h = (int(v) for v in (db.get_setting("lock_roi") or DEFAULT_ROI).split(","))
        return x, y, w, h
    except ValueError:
        return tuple(int(v) for v in DEFAULT_ROI.split(","))


def features(crop):
    """Lighting-robust appearance vector: equalised grey + gradient magnitude."""
    g = cv2.cvtColor(cv2.resize(crop, FEATURE_SIZE, interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY)
    g = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(4, 4)).apply(g).astype(np.float32)
    gx, gy = cv2.Sobel(g, cv2.CV_32F, 1, 0), cv2.Sobel(g, cv2.CV_32F, 0, 1)
    v = np.concatenate([(g - g.mean()).ravel(), cv2.magnitude(gx, gy).ravel() * 0.5])
    return (v / (np.linalg.norm(v) + 1e-6)).astype(np.float32)


def classify(feat):
    """(label, similarity) from the 3 most similar labelled examples, or (None, s)."""
    rows = conn().execute("SELECT label, feat FROM lock_obs WHERE label IS NOT NULL").fetchall()
    if len({r["label"] for r in rows}) < 2:
        return None, 0.0
    labels = [r["label"] for r in rows]
    mat = np.stack([np.frombuffer(r["feat"], np.float32) for r in rows])
    sims = mat @ feat
    top = np.argsort(-sims)[:3]
    if sims[top[0]] < MIN_SIMILARITY:
        return "unknown", float(sims[top[0]])
    votes = {}
    for i in top:
        votes[labels[i]] = votes.get(labels[i], 0) + float(sims[i])
    best = max(votes, key=votes.get)
    return best, float(max(sims[i] for i in top if labels[i] == best))


def reclassify_recent(hours=24):
    """Re-run the classifier after labels change, so the status page updates at once."""
    c = conn()
    since = datetime.fromtimestamp(time.time() - hours * 3600).isoformat(timespec="seconds")
    for r in c.execute("SELECT id, feat FROM lock_obs WHERE ts>=?", (since,)).fetchall():
        pred, score = classify(np.frombuffer(r["feat"], np.float32))
        c.execute("UPDATE lock_obs SET pred=?, score=? WHERE id=?", (pred, round(score, 4), r["id"]))
    c.commit()


# ------------------------------------------------------------------ who left it unlocked

SUSPECT_SLACK = 90  # seconds around the transition window


def suspects(last_ok, first_bad, limit=3):
    """People who passed between the last good observation and the first unlocked one.

    The door changed state inside (last_ok, first_bad], so whoever went through then
    most likely closed it without locking. Closest to the transition first; the
    door camera (LOCK_CHANNEL) wins ties.
    """
    lo = (last_ok or first_bad - 600) - SUSPECT_SLACK
    hi = first_bad + SUSPECT_SLACK
    fmt = lambda t: datetime.fromtimestamp(t).isoformat(timespec="seconds")
    c = db.conn()
    rows = c.execute(
        "SELECT e.*, p.name, p.apartment FROM events e JOIN people p ON p.id=e.person_id"
        " WHERE e.start>=? AND e.start<=? ORDER BY e.start DESC", (fmt(lo), fmt(hi)),
    ).fetchall()
    out, seen = [], set()
    for r in sorted(rows, key=lambda r: (r["channel"] != LOCK_CHANNEL, -datetime.fromisoformat(r["end"]).timestamp())):
        if r["person_id"] in seen:
            continue
        seen.add(r["person_id"])
        face = c.execute(
            "SELECT path, ref_path FROM faces WHERE event_id=? ORDER BY quality DESC LIMIT 1", (r["id"],)
        ).fetchone()
        photo = None
        if face and face["path"] and (db.CAPTURES / face["path"]).exists():
            photo = str(db.CAPTURES / face["path"])
        elif face and face["ref_path"]:
            photo = str(db.PEOPLE_DIR / face["ref_path"])
        out.append({
            "person_id": r["person_id"],
            "name": r["name"] or f"Người lạ #{r['person_id']}",
            "apartment": r["apartment"],
            "time": r["start"],
            "channel": r["channel"],
            "direction": r["direction"],
            "photo": photo,
        })
        if len(out) >= limit:
            break
    return out


def suspects_text(items):
    if not items:
        return "Không thấy ai đi qua camera quanh thời điểm đó."
    word = {"in": "vào", "out": "ra"}
    lines = ["Người đi qua ngay trước đó (có thể đã quên khoá):"]
    for s in items:
        apt = f" ({s['apartment']})" if s["apartment"] else ""
        d = f" — {word[s['direction']]}" if s["direction"] in word else ""
        lines.append(f"• {s['time'][11:16]} {s['name']}{apt}{d}, Kênh {s['channel']}")
    return "\n".join(lines)


# ------------------------------------------------------------------ telegram

def telegram_config():
    return os.environ.get("TELEGRAM_BOT_TOKEN", ""), os.environ.get("TELEGRAM_CHAT_ID", "")


def telegram_send(text, photos=()):
    """Send a message, with up to 2 photos (paths) as an album. Returns error text or ''."""
    token, chat = telegram_config()
    if not token or not chat:
        return "Chưa cấu hình TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID trong .env"
    base = f"https://api.telegram.org/bot{token}"
    try:
        if not photos:
            data = json.dumps({"chat_id": chat, "text": text}).encode()
            req = urllib.request.Request(f"{base}/sendMessage", data, {"Content-Type": "application/json"})
        else:
            fields = {"chat_id": chat}
            files = {}
            media = []
            for i, path in enumerate(photos):
                key = f"p{i}"
                files[key] = path
                media.append({"type": "photo", "media": f"attach://{key}", **({"caption": text} if i == 0 else {})})
            if len(media) == 1:
                fields["caption"] = text
                url, files = f"{base}/sendPhoto", {"photo": photos[0]}
            else:
                fields["media"] = json.dumps(media)
                url = f"{base}/sendMediaGroup"
            body, ctype = _multipart(fields, files)
            req = urllib.request.Request(url, body, {"Content-Type": ctype})
        ctx = None
        try:
            import certifi, ssl  # python.org builds ship without a CA bundle
            ctx = ssl.create_default_context(cafile=certifi.where())
        except ImportError:
            pass
        with urllib.request.urlopen(req, timeout=30, context=ctx) as r:
            ok = json.loads(r.read()).get("ok")
        return "" if ok else "Telegram trả lỗi"
    except Exception as ex:  # network errors must never break capture
        return f"Lỗi gửi Telegram: {ex}"


def _multipart(fields, files):
    boundary = uuid.uuid4().hex
    out = []
    for k, v in fields.items():
        out.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode())
    for k, path in files.items():
        ctype = mimetypes.guess_type(str(path))[0] or "image/jpeg"
        out.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"; filename="{os.path.basename(path)}"\r\n'
                   f"Content-Type: {ctype}\r\n\r\n".encode())
        out.append(open(path, "rb").read() + b"\r\n")
    out.append(f"--{boundary}--\r\n".encode())
    return b"".join(out), f"multipart/form-data; boundary={boundary}"


# ------------------------------------------------------------------ watcher

class LockWatcher:
    """Fed frames by the capture thread of LOCK_CHANNEL; does its own rate limiting."""

    def __init__(self):
        LOCK_DIR.mkdir(exist_ok=True)
        self.next_t = 0.0
        self.bad_since = None      # first time the door was seen not locked
        self.last_ok = None        # last time it was seen locked or open
        self.last_alert = None
        self.alerting = False
        self.incident = None       # lock_incidents row id of the current episode

    def observe(self, frame, now):
        if now < self.next_t:
            return
        self.next_t = now + LOCK_INTERVAL
        if db.get_setting("lock_enabled", "1") != "1":
            # Switched off from the Cửa page (e.g. the bolt is not visible from this angle).
            self.bad_since, self.alerting, self.last_alert, self.incident = None, False, None, None
            return
        x, y, w, h = roi()
        crop = frame[y:y + h, x:x + w]
        if crop.size == 0:
            return
        ts = datetime.fromtimestamp(now)
        rel = f"{ts:%Y-%m-%d}/{ts:%H%M%S}.jpg"
        (LOCK_DIR / rel).parent.mkdir(parents=True, exist_ok=True)
        cv2.imwrite(str(LOCK_DIR / rel), crop, [cv2.IMWRITE_JPEG_QUALITY, 90])
        # Latest scene with the ROI drawn, for the ROI setting in the web UI.
        scene = cv2.resize(frame, (960, 540))
        cv2.rectangle(scene, (x // 2, y // 2), ((x + w) // 2, (y + h) // 2), (0, 200, 255), 2)
        cv2.imwrite(str(LOCK_DIR / "scene.jpg"), scene, [cv2.IMWRITE_JPEG_QUALITY, 80])
        feat = features(crop)
        pred, score = classify(feat)
        c = conn()
        c.execute("INSERT INTO lock_obs(ts, path, feat, pred, score) VALUES(?,?,?,?,?)",
                  (ts.isoformat(timespec="seconds"), rel, feat.tobytes(), pred, round(score, 4)))
        c.commit()
        self.update_alert(pred, now, rel, frame)

    def update_alert(self, pred, now, rel, frame):
        stamp = lambda t: datetime.fromtimestamp(t).isoformat(timespec="seconds")
        if pred in NOT_LOCKED:
            self.bad_since = self.bad_since or now
        elif pred in ("locked", "open"):
            if self.alerting and pred == "locked":
                self.send(f"✅ Cửa đã khoá lại lúc {datetime.fromtimestamp(now):%H:%M}.", [LOCK_DIR / rel])
            if self.incident:
                c = conn()
                c.execute("UPDATE lock_incidents SET ended=? WHERE id=?", (stamp(now), self.incident))
                c.commit()
            # Open = someone is going through: count again once it is closed.
            self.bad_since, self.alerting, self.last_alert, self.incident = None, False, None, None
            self.last_ok = now
            return
        # blocked / unknown / no model: keep the current timer, decide nothing new.
        if self.bad_since is None or db.get_setting("lock_alerts", "1") != "1":
            return
        minutes = (now - self.bad_since) / 60
        due = (not self.alerting and minutes >= ALERT_MINUTES) or (
            self.alerting and self.last_alert and (now - self.last_alert) / 60 >= REPEAT_MINUTES)
        if due:
            scene = LOCK_DIR / "last_scene.jpg"
            cv2.imwrite(str(scene), cv2.resize(frame, (960, 540)), [cv2.IMWRITE_JPEG_QUALITY, 80])
            who = suspects(self.last_ok, self.bad_since)
            text = (f"⚠️ Cửa đã khép nhưng CHƯA KHOÁ {int(minutes)} phút (từ {datetime.fromtimestamp(self.bad_since):%H:%M}).\n"
                    + suspects_text(who))
            url = os.environ.get("PUBLIC_URL", "")
            if url:
                text += f"\nXem: {url.rstrip('/')}/door"
            photos = [LOCK_DIR / rel, scene] + [s["photo"] for s in who if s["photo"]]
            self.send(text, photos)
            c = conn()
            if not self.incident:
                self.incident = c.execute(
                    "INSERT INTO lock_incidents(start, last_ok, alerted, photo, suspects) VALUES(?,?,?,?,?)",
                    (stamp(self.bad_since), stamp(self.last_ok) if self.last_ok else None, stamp(now), rel,
                     json.dumps([{k: v for k, v in s.items() if k != "photo"} for s in who], ensure_ascii=False)),
                ).lastrowid
                c.commit()
            self.alerting, self.last_alert = True, now

    def send(self, text, photos):
        # Never block the capture thread on the network.
        def run():
            err = telegram_send(text, [str(p) for p in photos])
            if err:
                log.warning("telegram: %s", err)
            else:
                log.info("telegram sent: %s", text)
        threading.Thread(target=run, daemon=True).start()
