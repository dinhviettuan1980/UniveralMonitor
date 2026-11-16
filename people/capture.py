"""Phase 1: watch every channel, detect faces, keep the best crops per passer-by.

Each face is tracked across frames; when a track ends its best crops are saved
under captures/<date>/ch<N>/ together with a context frame and an SFace
embedding, and one line is appended to captures/index.jsonl.
"""
import json
import logging
import os
import queue
import subprocess
import threading
import time
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path

import cv2
import numpy as np

import db
import homewatch
import identity
from coverage import covered
from embedder import Embedder
import bodies
from lockwatch import LOCK_CHANNEL, LockWatcher
from plates import PlateReader, pretty

ROOT = Path(__file__).parent
MODELS = ROOT / "models"
OUT = ROOT / "captures"


def load_env():
    for line in (ROOT / ".env").read_text(encoding="utf-8").splitlines():
        if "=" in line and not line.startswith("#"):
            k, v = line.split("=", 1)
            os.environ.setdefault(k.strip(), v.strip())


load_env()

RTSP_HOST = os.environ.get("RTSP_HOST", "127.0.0.1:1554")
# Non-Dahua camera: full URL template, e.g. rtsp://127.0.0.1:8554/live/0 ({ch} is the channel).
RTSP_URL = os.environ.get("RTSP_URL", "")
# Cameras of different kinds side by side, one full URL per channel, separated by ";":
#   CHANNEL_URLS=10=rtsp://192.168.1.50:8080/h264_aac.sdp;11=rtsp://192.168.1.60:8554/cam
# (phone running IP Webcam, Pi + USB webcam through mediamtx). Listed channels are also
# added to CHANNELS. Their picture keeps its shape (black bars) instead of the DVR stretch.
CHANNEL_URLS = {
    int(k): v.strip()
    for k, _, v in (p.partition("=") for p in os.environ.get("CHANNEL_URLS", "").split(";") if "=" in p)
}
# Extra HTTP header per channel, e.g. BirdMonitor's phone picture on the same VPS:
#   CHANNEL_URLS=10=http://127.0.0.1:8787/api/stream?fps=2   CHANNEL_HEADERS=10=Authorization: Bearer <API_TOKEN>
CHANNEL_HEADERS = {
    int(k): v.strip()
    for k, _, v in (p.partition("=") for p in os.environ.get("CHANNEL_HEADERS", "").split(";") if "=" in p)
}
CHANNELS = [int(c) for c in os.environ.get("CHANNELS", "1,2,3").split(",") if c.strip()]
CHANNELS += [c for c in CHANNEL_URLS if c not in CHANNELS]
DETECT_FPS = float(os.environ.get("DETECT_FPS", "10"))  # more frames per pass = more chances at a sharp frontal face
MIN_FACE = int(os.environ.get("MIN_FACE", "36"))  # px, measured on the 1920-wide frame
MIN_SCORE = float(os.environ.get("MIN_SCORE", "0.75"))  # detection threshold (keeps tracks alive)
# A track is saved only if its best detection reaches this; shirts/hands score ~0.8.
TRACK_MIN_SCORE = float(os.environ.get("TRACK_MIN_SCORE", "0.88"))
TRACK_TIMEOUT = 2.0  # seconds without a detection before a track is closed
# Someone sitting in view never leaves the frame: close their track after this many seconds (0 = never).
TRACK_MAX = float(os.environ.get("TRACK_MAX", "0"))
# A new face where a known person's track ended this recently is taken as that person (identity.ingest).
# Office: 60 (people sit at desks). Off by default: in the building another passer-by is likely.
CONTINUE_SECONDS = float(os.environ.get("CONTINUE_SECONDS", "0"))
# Analyse only inside this daily window, e.g. "06:00-20:00" (empty = always).
ACTIVE_HOURS = os.environ.get("ACTIVE_HOURS", "")
# Width of the frame compared for motion. 192 suits close doorway cameras; a wide office view
# needs more (480): someone walking across the far side changes too few pixels at 192.
MOTION_WIDTH = int(os.environ.get("MOTION_WIDTH", "192"))
KEEP_PER_TRACK = 3


def active(now):
    if not ACTIVE_HOURS:
        return True
    start, end = ACTIVE_HOURS.split("-")
    return start <= datetime.fromtimestamp(now).strftime("%H:%M") < end
# The DVR records 1080N (960x1080); stretch back to 16:9 before detection.
FRAME_SIZE = (1920, 1080)

log = logging.getLogger("capture")

# Person/motorbike detection is shared by all channels (BODIES=0 turns it off).
BODY_LOCK = threading.Lock()
BODY_DETECTOR = BODY_REID = None
if os.environ.get("BODIES", "1") == "1":
    try:
        BODY_DETECTOR, BODY_REID = bodies.Detector(), bodies.ReID()
    except Exception:
        logging.getLogger("capture").exception("body models unavailable, running faces only")


def rtsp_url(ch):
    if ch in CHANNEL_URLS:
        return CHANNEL_URLS[ch]
    if RTSP_URL:
        return RTSP_URL.format(ch=ch)
    user = os.environ["DAHUA_USER"]
    pw = os.environ["DAHUA_PASS"].replace("@", "%40")
    return f"rtsp://{user}:{pw}@{RTSP_HOST}/cam/realmonitor?channel={ch}&subtype=0"


@dataclass
class Shot:
    quality: float
    face: np.ndarray  # raw detection row from YuNet
    crop: np.ndarray
    frame: np.ndarray
    ts: float


@dataclass
class Track:
    id: int
    box: np.ndarray
    first: float
    last: float
    hits: int = 0
    shots: list = field(default_factory=list)
    widths: list = field(default_factory=list)  # face width per detection, for approach
    body_id: int = None                          # BodyTracker track this face belongs to
    person_hint: int = None  # person of the track this one continues (same place, moments later)
    person_id: int = None    # set once saved


def approach_of(widths):
    """A face growing over the track walks toward the camera; shrinking walks away.
    With too little movement, a visible face still most likely faces its walk."""
    if len(widths) < 3:
        return "toward"
    k = max(1, len(widths) // 3)
    ratio = (sum(widths[-k:]) / k) / (sum(widths[:k]) / k)
    return "away" if ratio < 0.85 else "toward"


def iou(a, b):
    ax2, ay2, bx2, by2 = a[0] + a[2], a[1] + a[3], b[0] + b[2], b[1] + b[3]
    w = max(0, min(ax2, bx2) - max(a[0], b[0]))
    h = max(0, min(ay2, by2) - max(a[1], b[1]))
    inter = w * h
    return inter / (a[2] * a[3] + b[2] * b[3] - inter + 1e-6)


def assign_faces(track_boxes, face_boxes):
    """For each face box, the index of the track it continues (or None for a new track).

    One face per track per frame: two people walking side by side must not feed the same
    track (it would mix their faces and pollute the references). Best IoU pairs first;
    faces left over fall back to the nearest unused track by centre distance (faces move
    fast at low fps).
    """
    out = [None] * len(face_boxes)
    used = set()
    pairs = sorted(((iou(t, f), ti, fi) for ti, t in enumerate(track_boxes) for fi, f in enumerate(face_boxes)),
                   key=lambda p: -p[0])
    for v, ti, fi in pairs:
        if v < 0.1:
            break
        if ti not in used and out[fi] is None:
            out[fi] = ti
            used.add(ti)
    for fi, f in enumerate(face_boxes):
        if out[fi] is not None:
            continue
        cx, cy = f[0] + f[2] / 2, f[1] + f[3] / 2
        near = [(np.hypot(t[0] + t[2] / 2 - cx, t[1] + t[3] / 2 - cy), ti) for ti, t in enumerate(track_boxes)
                if ti not in used]
        near = [n for n in near if n[0] < 2.5 * f[2]]
        if near:
            out[fi] = min(near)[1]
            used.add(out[fi])
    return out


def crop_face(frame, box, pad=0.4):
    x, y, w, h = box
    px, py = w * pad, h * pad
    x0, y0 = int(max(0, x - px)), int(max(0, y - py))
    x1, y1 = int(min(frame.shape[1], x + w + px)), int(min(frame.shape[0], y + h + py))
    return frame[y0:y1, x0:x1].copy()


SHARP_SIZE = 96  # faces are rescaled to this before measuring blur so sizes compare fairly


def quality(frame, face):
    """Prefer large, sharp, confident, frontal faces (yaw, pitch and roll all count)."""
    x, y, w, h = face[:4].astype(int)
    roi = cv2.cvtColor(frame[max(0, y):y + h, max(0, x):x + w], cv2.COLOR_BGR2GRAY)
    if roi.size == 0:
        return 0.0
    # Laplacian variance depends on crop size; measure at a fixed size. Motion blur and
    # codec smearing both flatten it.
    roi = cv2.resize(roi, (SHARP_SIZE, SHARP_SIZE), interpolation=cv2.INTER_AREA)
    sharp = min(cv2.Laplacian(roi, cv2.CV_64F).var() / 100.0, 3.0)
    re, le, nose, rm, lm = face[4:6], face[6:8], face[8:10], face[10:12], face[12:14]
    eye_dx = abs(le[0] - re[0]) + 1e-6
    # Yaw: nose tip should sit between the eyes horizontally.
    yaw = 1.0 - min(abs(nose[0] - (re[0] + le[0]) / 2) / eye_dx, 1.0)
    # Roll: eyes level.
    roll = 1.0 - min(abs(le[1] - re[1]) / eye_dx, 1.0)
    # Pitch: nose sits roughly midway between the eye line and the mouth line.
    eye_y, mouth_y = (re[1] + le[1]) / 2, (rm[1] + lm[1]) / 2
    span = mouth_y - eye_y
    pitch = 0.0 if span <= 1e-6 else 1.0 - min(abs((nose[1] - eye_y) / span - 0.55) / 0.45, 1.0)
    frontal = yaw * (0.5 + 0.5 * roll) * (0.5 + 0.5 * pitch)
    # float(): with NumPy 2 a float32 width keeps the product float32, which json cannot write.
    return float(float(face[14]) * (0.5 + sharp) * (0.3 + frontal) * min(w / 80.0, 2.0))


class Writer:
    """Serialises disk writes and embedding extraction across channel threads."""

    def __init__(self):
        self.lock = threading.Lock()
        self.embed = Embedder()  # EMBED_MODEL: SFace or ArcFace
        self.index = OUT / "index.jsonl"
        OUT.mkdir(exist_ok=True)
        self.plates = PlateReader() if os.environ.get("PLATES", "1") == "1" else None
        self.plate_jobs = queue.Queue(maxsize=50)
        threading.Thread(target=self.plate_worker, daemon=True, name="plates").start()

    def plate_worker(self):
        while True:
            eid, pid, ch, ts, shots = self.plate_jobs.get()
            try:
                found = self.plates.read(shots)
                saved = self.plates.store(eid, pid, ch, ts, found)
                if saved:
                    log.info("ch%d event %d plates %s", ch, eid, [(pretty(t), "parked" if p else "linked") for t, p in saved])
            except Exception:
                log.exception("plate reading failed")

    def save(self, ch, track: Track):
        start = datetime.fromtimestamp(track.first)
        d = OUT / start.strftime("%Y-%m-%d") / f"ch{ch}"
        d.mkdir(parents=True, exist_ok=True)
        stem = f"{start:%H%M%S}_{track.id}"
        best = sorted(track.shots, key=lambda s: -s.quality)
        faces = []
        with self.lock:
            for i, s in enumerate(best):
                path = d / f"{stem}_{i}.jpg"
                cv2.imwrite(str(path), s.crop, [cv2.IMWRITE_JPEG_QUALITY, 92])
                mask, hat = covered(s.frame, s.face)
                emb = self.embed(s.frame, s.face)
                faces.append({
                    "file": path.relative_to(OUT).as_posix(),  # "/" also on Windows: used in URLs and in the DB
                    "w": int(s.face[2]),
                    "h": int(s.face[3]),
                    "score": round(float(s.face[14]), 3),
                    "quality": round(s.quality, 3),
                    "ts": round(s.ts, 2),
                    "embedding": [round(float(v), 5) for v in emb],
                    "mask": None if mask is None else bool(mask),
                    "hat": None if hat is None else bool(hat),
                })
            ctx = best[0].frame.copy()
            x, y, w, h = best[0].face[:4].astype(int)
            cv2.rectangle(ctx, (x, y), (x + w, y + h), (0, 255, 0), 3)
            ctx_path = d / f"{stem}_ctx.jpg"
            cv2.imwrite(str(ctx_path), cv2.resize(ctx, (960, 540)), [cv2.IMWRITE_JPEG_QUALITY, 80])
            rec = {
                "channel": ch,
                "track": track.id,
                "start": start.isoformat(timespec="seconds"),
                "end": datetime.fromtimestamp(track.last).isoformat(timespec="seconds"),
                "hits": track.hits,
                "context": ctx_path.relative_to(OUT).as_posix(),
                "faces": faces,
                "person_hint": track.person_hint,
            }
            rec["approach"] = approach_of(track.widths)
            with self.index.open("a") as f:
                f.write(json.dumps(rec) + "\n")
            eid, pid = identity.ingest(rec)
        if eid is None:
            log.info("ch%d dropped track %d: unmatched and best face only %dpx", ch, track.id, faces[0]["w"])
            return None
        track.person_id = pid
        log.info("ch%d saved track %d (%d hits, best face %dpx) -> person %d", ch, track.id, track.hits, faces[0]["w"], pid)
        if self.plates:
            try:
                self.plate_jobs.put_nowait((eid, pid, ch, rec["start"], [(s.frame, s.face) for s in best]))
            except queue.Full:
                log.warning("plate queue full, skipping event %d", eid)
        return eid


class Channel(threading.Thread):
    def __init__(self, ch, writer: Writer):
        super().__init__(daemon=True, name=f"ch{ch}")
        self.ch = ch
        self.writer = writer
        self.detector = cv2.FaceDetectorYN.create(
            str(MODELS / "face_detection_yunet_2023mar.onnx"), "", FRAME_SIZE, MIN_SCORE, 0.3, 50
        )
        self.tracks: list[Track] = []
        self.recent = []  # (box, end time, person id) of tracks that just ended, for hint_at
        self.next_id = 1
        self.prev_small = None
        self.stats = {"frames": 0, "detected": 0, "skipped_still": 0}
        self.live_checked = self.live_until = 0.0
        self.lockwatch = LockWatcher() if ch == LOCK_CHANNEL else None
        self.bodies = bodies.BodyTracker(ch, BODY_DETECTOR, BODY_REID) if BODY_DETECTOR else None
        # Home version: one room_log row every ROOM_SAMPLE s, also when still or dark (homewatch.py).
        self.room = homewatch.RoomSampler(ch, BODY_DETECTOR, BODY_LOCK) if homewatch.ROOM_SAMPLE > 0 else None

    def run(self):
        # ffmpeg decodes, drops to DETECT_FPS and undoes the 1080N squeeze;
        # the pip OpenCV wheel ships without an FFmpeg backend.
        w, h = FRAME_SIZE
        url = rtsp_url(self.ch)
        transport = ["-rtsp_transport", "tcp"] if url.startswith("rtsp") else []  # http(s) MJPEG also works
        if url.startswith("http"):
            # MJPEG has no timestamps: without wall-clock ones ffmpeg assumes 25 fps and the fps filter
            # drops almost every frame of a 2 fps stream.
            transport += ["-use_wallclock_as_timestamps", "1"]
            if self.ch in CHANNEL_HEADERS:
                transport += ["-headers", CHANNEL_HEADERS[self.ch] + "\r\n"]
        scale = f"scale={w}:{h}:flags=area"
        if self.ch in CHANNEL_URLS:  # phone / webcam: keep the shape, pad to the 16:9 frame
            scale += f":force_original_aspect_ratio=decrease,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2"
        cmd = [
            "ffmpeg", "-loglevel", "error", "-timeout", "20000000", *transport,
            "-i", url,
            "-vf", f"fps={DETECT_FPS},{scale}", "-f", "rawvideo", "-pix_fmt", "bgr24", "pipe:1",
        ]
        frame_bytes = w * h * 3
        fails = 0  # a camera that is off (e.g. the Pi) is retried less and less often, up to once a minute
        while True:
            started = time.time()
            proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=frame_bytes)
            if fails < 3:
                log.info("ch%d: stream started", self.ch)
            try:
                while True:
                    buf = proc.stdout.read(frame_bytes)
                    if len(buf) < frame_bytes:
                        if fails < 3:
                            log.warning("ch%d: stream ended", self.ch)
                        break
                    frame = np.frombuffer(buf, np.uint8).reshape(h, w, 3)
                    self.process(frame, time.time())
            except Exception:
                log.exception("ch%d: error", self.ch)
            proc.kill()
            proc.wait()
            self.flush(force=True)
            fails = fails + 1 if time.time() - started < 30 else 0
            if fails == 3:
                log.warning("ch%d: camera not answering, retrying once a minute", self.ch)
            time.sleep(min(60, 5 * fails) if fails else 5)

    def moving(self, frame):
        size = (MOTION_WIDTH, MOTION_WIDTH * frame.shape[0] // frame.shape[1])
        small = cv2.GaussianBlur(cv2.cvtColor(cv2.resize(frame, size, interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY), (5, 5), 0)
        prev, self.prev_small = self.prev_small, small
        if prev is None:
            return True
        return np.count_nonzero(cv2.absdiff(small, prev) > 18) > 30

    def live(self, frame, now):
        """Write the frame for the web's live view, only while someone is watching (db.LIVE_DIR)."""
        if now - self.live_checked >= 2:
            self.live_checked = now
            want = db.LIVE_DIR / f"ch{self.ch}.want"
            self.live_until = want.stat().st_mtime + db.LIVE_WANT_SECONDS if want.exists() else 0
        if now > self.live_until:
            return
        img = cv2.resize(frame, (1280, 720), interpolation=cv2.INTER_AREA)
        cv2.putText(img, datetime.fromtimestamp(now).strftime("%d/%m/%Y %H:%M:%S"), (28, 44),
                    cv2.FONT_HERSHEY_SIMPLEX, 1, (255, 255, 255), 2, cv2.LINE_AA)
        ok, buf = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, 80])
        if ok:
            tmp = db.LIVE_DIR / f"ch{self.ch}.tmp"
            tmp.write_bytes(buf.tobytes())
            os.replace(tmp, db.LIVE_DIR / f"ch{self.ch}.jpg")

    def process(self, frame, now):
        self.stats["frames"] += 1
        try:
            self.live(frame, now)
        except OSError:
            log.exception("live view write failed")
        if self.room:
            try:
                self.room.observe(frame, now)
            except Exception:
                log.exception("ch%d room sample failed", self.ch)
        if not active(now):
            self.stats["off_hours"] = self.stats.get("off_hours", 0) + 1
            if self.tracks:
                self.flush(force=True)
            return
        if self.lockwatch:
            try:
                self.lockwatch.observe(frame, now)
            except Exception:
                log.exception("lock watch failed")
        # Body tracks alone must not keep analysis running: a static object mistaken for a
        # person would never time out. Without motion they expire and are dropped as static.
        if not self.moving(frame) and not self.tracks:
            self.stats["skipped_still"] += 1
            if self.bodies and self.bodies.tracks:
                with BODY_LOCK:
                    self.bodies.flush(now)
            return
        if self.bodies:
            try:
                with BODY_LOCK:  # one ONNX session shared by all channels
                    for bid, t in self.bodies.update(frame, now):
                        log.info("ch%d body %d saved (%s, bike=%s, face_event=%s)", self.ch, bid,
                                 t.path and self.bodies.approach(t), t.bike_moved >= bodies.BIKE_MOVE_PX, t.face_event)
                self.stats["bodies"] = self.stats.get("bodies", 0) + 1
            except Exception:
                log.exception("ch%d body tracking failed", self.ch)
        _, faces = self.detector.detect(frame)
        faces = [] if faces is None else [f for f in faces if f[2] >= MIN_FACE]
        self.stats["detected"] += len(faces)
        existing = list(self.tracks)
        for f, ti in zip(faces, assign_faces([t.box for t in existing], [f[:4] for f in faces])):
            box = f[:4]
            match = existing[ti] if ti is not None else None
            if match is None:
                match = Track(self.next_id, box, now, now, person_hint=self.hint_at(box, now))
                self.next_id += 1
                self.tracks.append(match)
            match.box, match.last = box, now
            match.hits += 1
            match.widths.append(float(f[2]))
            if self.bodies and match.body_id is None:
                bt = self.bodies.track_at(box)
                if bt:
                    match.body_id = bt.id
            q = quality(frame, f)
            if len(match.shots) < KEEP_PER_TRACK or q > min(s.quality for s in match.shots):
                match.shots.append(Shot(q, f.copy(), crop_face(frame, box), frame, now))
                match.shots = sorted(match.shots, key=lambda s: -s.quality)[:KEEP_PER_TRACK]
        self.flush()

    def hint_at(self, box, now):
        """Person of a track that just ended at this spot: the same person looked away
        for a moment, or their long track was cut by TRACK_MAX."""
        if not CONTINUE_SECONDS:
            self.recent.clear()
            return None
        self.recent = [r for r in self.recent if now - r[1] <= CONTINUE_SECONDS]
        best = max(self.recent, key=lambda r: iou(r[0], box), default=None)
        return best[2] if best and iou(best[0], box) > 0.3 else None

    def flush(self, force=False):
        now = time.time()
        keep = []
        for t in self.tracks:
            timed_out = force or now - t.last > TRACK_TIMEOUT
            if timed_out or (TRACK_MAX and now - t.first > TRACK_MAX):
                # Single-frame or low-confidence tracks are mostly false positives.
                if t.hits >= 2 and max(float(s.face[14]) for s in t.shots) >= TRACK_MIN_SCORE:
                    eid = self.writer.save(self.ch, t)
                    if self.bodies and t.body_id is not None and eid:
                        self.bodies.set_face(t.body_id, eid)
                if t.person_id is not None:
                    if timed_out:
                        self.recent.append((t.box, now, t.person_id))
                    else:  # cut while still in view: carry on as the same person
                        keep.append(Track(self.next_id, t.box, now, now, person_hint=t.person_id))
                        self.next_id += 1
            else:
                keep.append(t)
        self.tracks = keep


def main():
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(threadName)s %(message)s",
        handlers=[logging.StreamHandler(), logging.FileHandler(ROOT / "capture.log")],
    )
    writer = Writer()
    chans = [Channel(ch, writer) for ch in CHANNELS]
    for c in chans:
        c.start()
    while True:
        time.sleep(60)
        log.info("stats %s", {c.ch: c.stats for c in chans})


if __name__ == "__main__":
    main()
