"""Whole-body tracking: people (with or without a visible face) and motorbikes.

- Detector: YOLOX-tiny (Apache-2.0, COCO): person and motorcycle boxes.
- Appearance: YouTu person ReID (Apache-2.0) - clothes/build embedding, good
  for linking passes within the same day (not across days: clothes change).
- BodyTracker: per channel, IoU tracking of people; for each track it records
  the box path (to tell walking toward / away from the camera), its best crops,
  an averaged ReID vector, and whether a motorbike moved along with it.

A finished track is stored in the `bodies` table, linked to the face event
of the same pass when a face was captured inside the body box.
"""
import os
from dataclasses import dataclass, field
from datetime import datetime

import cv2
import numpy as np
import onnxruntime as ort

import db

ROOT = db.ROOT
MODELS = ROOT / "models"
BODIES_DIR = ROOT / "bodies"
PERSON, MOTORCYCLE = 0, 3
DET_SIZE = 416
DET_SCORE = float(os.environ.get("BODY_SCORE", "0.45"))
PERSON_SCORE = float(os.environ.get("PERSON_SCORE", "0.55"))
MIN_TRAVEL_PX = 40         # a "person" that never moves is a parked bike / object
MAX_TRACK_SECONDS = 600
TRACK_TIMEOUT = 2.5        # seconds without detection before a track ends
MIN_HITS = 3               # shorter tracks are noise
BIKE_MOVE_PX = 60          # a bike must travel this far (1920-wide frame) to count as taken/brought
KEEP_CROPS = 3

SCHEMA = """
CREATE TABLE IF NOT EXISTS bodies (
    id INTEGER PRIMARY KEY,
    channel INTEGER NOT NULL,
    start TEXT NOT NULL,
    end TEXT NOT NULL,
    hits INTEGER,
    approach TEXT,           -- 'toward' / 'away' / NULL
    direction TEXT,          -- 'in' / 'out' / NULL (channel setting)
    with_bike INTEGER,       -- a motorbike moved along with this person
    face_event INTEGER REFERENCES events(id) ON DELETE SET NULL,
    reid BLOB,
    crop TEXT                -- best body crop under bodies/
);
CREATE INDEX IF NOT EXISTS bodies_start ON bodies(start);
CREATE INDEX IF NOT EXISTS bodies_face_event ON bodies(face_event);
"""


def conn():
    c = db.conn()
    c.executescript(SCHEMA)
    return c


def _session(name):
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 2
    return ort.InferenceSession(str(MODELS / name), opts, providers=["CPUExecutionProvider"])


class Detector:
    def __init__(self):
        self.sess = _session("yolox_tiny.onnx")
        grids, strides = [], []
        for s in (8, 16, 32):
            n = DET_SIZE // s
            yv, xv = np.meshgrid(np.arange(n), np.arange(n), indexing="ij")
            grids.append(np.stack((xv, yv), 2).reshape(-1, 2))
            strides.append(np.full((n * n, 1), s))
        self.grid = np.concatenate(grids).astype(np.float32)
        self.stride = np.concatenate(strides).astype(np.float32)

    def __call__(self, frame):
        """[(cls, score, x, y, w, h)] in frame coordinates, for persons and motorcycles."""
        h, w = frame.shape[:2]
        r = min(DET_SIZE / h, DET_SIZE / w)
        img = np.full((DET_SIZE, DET_SIZE, 3), 114, np.uint8)
        img[: int(h * r), : int(w * r)] = cv2.resize(frame, (int(w * r), int(h * r)))
        out = self.sess.run(None, {"images": img.transpose(2, 0, 1)[None].astype(np.float32)})[0][0]
        xy = (out[:, :2] + self.grid) * self.stride
        wh = np.exp(out[:, 2:4]) * self.stride
        scores = out[:, 4:5] * out[:, 5:]
        results = []
        for cls in (PERSON, MOTORCYCLE):
            sc = scores[:, cls]
            keep = sc >= DET_SCORE
            if not keep.any():
                continue
            boxes = np.concatenate([xy[keep] - wh[keep] / 2, wh[keep]], 1) / r
            idx = cv2.dnn.NMSBoxes(boxes.tolist(), sc[keep].tolist(), DET_SCORE, 0.45)
            for i in np.array(idx).flatten():
                x, y, bw, bh = boxes[i]
                results.append((cls, float(sc[keep][i]), float(x), float(y), float(bw), float(bh)))
        return results


class ReID:
    MEAN = np.array([0.485, 0.456, 0.406], np.float32)
    STD = np.array([0.229, 0.224, 0.225], np.float32)

    def __init__(self):
        self.sess = _session("person_reid_youtu_2021nov.onnx")

    def __call__(self, crops):
        if not crops:
            return np.zeros((0, 768), np.float32)
        batch = np.stack([
            ((cv2.cvtColor(cv2.resize(c, (128, 256)), cv2.COLOR_BGR2RGB).astype(np.float32) / 255 - self.MEAN) / self.STD).transpose(2, 0, 1)
            for c in crops
        ])
        v = self.sess.run(None, {"input": batch})[0].reshape(len(crops), -1)
        return v / (np.linalg.norm(v, axis=1, keepdims=True) + 1e-9)


def iou(a, b):
    ax2, ay2, bx2, by2 = a[0] + a[2], a[1] + a[3], b[0] + b[2], b[1] + b[3]
    w = max(0.0, min(ax2, bx2) - max(a[0], b[0]))
    h = max(0.0, min(ay2, by2) - max(a[1], b[1]))
    inter = w * h
    return inter / (a[2] * a[3] + b[2] * b[3] - inter + 1e-6)


@dataclass
class BodyTrack:
    id: int
    box: tuple
    first: float
    last: float
    path: list = field(default_factory=list)      # (t, box)
    crops: list = field(default_factory=list)     # (quality, crop)
    bike: tuple = None                            # box of the bike moving with this person
    bike_start: tuple = None
    bike_moved: float = 0.0
    face_event: int = None


class BodyTracker:
    def __init__(self, channel, detector, reid):
        self.ch = channel
        self.detector = detector
        self.reid = reid
        self.tracks: list[BodyTrack] = []
        self.next_id = 1
        self.saved = {}  # track id -> bodies row id, for links that arrive after saving
        BODIES_DIR.mkdir(exist_ok=True)

    def update(self, frame, now):
        dets = self.detector(frame)
        persons = [d[2:] for d in dets if d[0] == PERSON and d[1] >= PERSON_SCORE]
        bikes = [d[2:] for d in dets if d[0] == MOTORCYCLE]
        used = set()
        for t in self.tracks:
            best, best_iou = None, 0.25
            for i, b in enumerate(persons):
                if i not in used and iou(t.box, b) > best_iou:
                    best, best_iou = i, iou(t.box, b)
            if best is not None:
                used.add(best)
                self._hit(t, persons[best], frame, now, bikes)
        for i, b in enumerate(persons):
            if i not in used:
                t = BodyTrack(self.next_id, b, now, now)
                self.next_id += 1
                self.tracks.append(t)
                self._hit(t, b, frame, now, bikes)
        return self.flush(now)

    def _hit(self, t, box, frame, now, bikes):
        t.box, t.last = box, now
        t.path.append((now, box))
        x, y, w, h = (int(v) for v in box)
        crop = frame[max(0, y):y + h, max(0, x):x + w]
        if crop.size and h > 2 * w * 0.8:  # mostly upright, whole-ish body
            gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
            q = h * min(cv2.Laplacian(gray, cv2.CV_64F).var() / 100, 3)
            t.crops.append((q, crop.copy()))
            t.crops = sorted(t.crops, key=lambda c: -c[0])[:KEEP_CROPS]
        # A bike "goes with" the person when it overlaps their lower body and keeps moving.
        lower = (box[0] - box[2] * 0.3, box[1] + box[3] * 0.4, box[2] * 1.6, box[3] * 0.8)
        near = [b for b in bikes if iou(lower, b) > 0.05]
        if near:
            b = max(near, key=lambda b: iou(lower, b))
            if t.bike_start is None:
                t.bike_start = b
            t.bike = b
            t.bike_moved = max(t.bike_moved, float(np.hypot(b[0] + b[2] / 2 - t.bike_start[0] - t.bike_start[2] / 2,
                                                           b[1] + b[3] / 2 - t.bike_start[1] - t.bike_start[3] / 2)))

    def flush(self, now, force=False):
        done, keep = [], []
        for t in self.tracks:
            ended = force or now - t.last > TRACK_TIMEOUT or now - t.first > MAX_TRACK_SECONDS
            (done if ended else keep).append(t)
        self.tracks = keep
        return [self.save(t) for t in done if len(t.path) >= MIN_HITS and self.travel(t) >= MIN_TRAVEL_PX]

    @staticmethod
    def travel(t):
        x0, y0, w0, h0 = t.path[0][1]
        return max(float(np.hypot(x + w / 2 - x0 - w0 / 2, y + h - y0 - h0)) for _, (x, y, w, h) in t.path)

    def track_at(self, face_box):
        """The active body track whose upper part contains this face box."""
        fx, fy = face_box[0] + face_box[2] / 2, face_box[1] + face_box[3] / 2
        for t in self.tracks:
            x, y, w, h = t.box
            if x <= fx <= x + w and y - h * 0.1 <= fy <= y + h * 0.45:
                return t
        return None

    def approach(self, t):
        """Toward the camera = box grows / its feet move down the frame."""
        k = max(1, len(t.path) // 3)
        first = np.mean([b[3] for _, b in t.path[:k]])
        last = np.mean([b[3] for _, b in t.path[-k:]])
        if last / first > 1.12:
            return "toward"
        if last / first < 0.89:
            return "away"
        foot0 = np.mean([b[1] + b[3] for _, b in t.path[:k]])
        foot1 = np.mean([b[1] + b[3] for _, b in t.path[-k:]])
        if abs(foot1 - foot0) > 40:
            return "toward" if foot1 > foot0 else "away"
        return None

    def save(self, t):
        import identity  # local: identity imports nothing from here, avoids a cycle at import time

        approach = self.approach(t)
        emb = self.reid([c for _, c in t.crops]) if t.crops else None
        reid = emb.mean(0) if emb is not None and len(emb) else None
        start = datetime.fromtimestamp(t.first)
        crop_rel = None
        if t.crops:
            crop_rel = f"{start:%Y-%m-%d}/ch{self.ch}_{start:%H%M%S}_{t.id}.jpg"
            (BODIES_DIR / crop_rel).parent.mkdir(parents=True, exist_ok=True)
            cv2.imwrite(str(BODIES_DIR / crop_rel), t.crops[0][1], [cv2.IMWRITE_JPEG_QUALITY, 88])
        c = conn()
        bid = c.execute(
            "INSERT INTO bodies(channel, start, end, hits, approach, direction, with_bike, face_event, reid, crop) VALUES(?,?,?,?,?,?,?,?,?,?)",
            (self.ch, start.isoformat(timespec="seconds"), datetime.fromtimestamp(t.last).isoformat(timespec="seconds"),
             len(t.path), approach, identity.direction_for(self.ch, approach), int(t.bike_moved >= BIKE_MOVE_PX),
             t.face_event, None if reid is None else reid.astype(np.float32).tobytes(), crop_rel),
        ).lastrowid
        c.commit()
        self.saved[t.id] = bid
        return bid, t

    def set_face(self, track_id, event_id):
        """Record that body track `track_id` is the pass of face event `event_id`."""
        for t in self.tracks:
            if t.id == track_id:
                t.face_event = event_id
                return
        bid = self.saved.get(track_id)
        if bid:
            c = conn()
            c.execute("UPDATE bodies SET face_event=? WHERE id=?", (event_id, bid))
            c.commit()
