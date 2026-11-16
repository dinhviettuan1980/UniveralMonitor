"""Read Vietnamese motorbike plates near a person and link them to that person.

The detector works on a crop around/below the face (the full 1920x1080 frame is
downscaled too far for these small plates). OCR output is normalised to the VN
format (2-digit province, series, 4-5 digits) and voted across frames.
Plates of parked bikes show up in everyone's passes, so a plate seen at the same
spot with other people recently is flagged `parked` and not linked.
"""
import logging
import os
import re
import threading
from collections import defaultdict
from datetime import datetime, timedelta

import cv2

import db

log = logging.getLogger("plates")

PLATE_RE = re.compile(r"^\d{2}[A-Z][A-Z0-9]?\d{4,5}$")
TO_DIGIT = {"O": "0", "D": "0", "Q": "0", "I": "1", "L": "1", "T": "1", "Z": "2", "S": "5", "B": "8", "G": "6", "A": "4"}
TO_LETTER = {"0": "D", "1": "T", "2": "Z", "4": "A", "5": "S", "6": "G", "8": "B"}
MIN_DET = 0.6
PARKED_RADIUS = 40  # px in the 1920x1080 frame
PARKED_WINDOW = timedelta(hours=12)


def normalise(raw):
    """Best-effort fix of OCR output into a VN plate string, or None."""
    s = re.sub(r"[^A-Z0-9]", "", (raw or "").upper())
    if len(s) < 7 or len(s) > 10:
        return None
    s = list(s)
    for i in (0, 1):
        s[i] = TO_DIGIT.get(s[i], s[i])
    s[2] = TO_LETTER.get(s[2], s[2])
    for i in range(4, len(s)):
        s[i] = TO_DIGIT.get(s[i], s[i])
    s = "".join(s)
    return s if PLATE_RE.match(s) else None


def pretty(text):
    """29L543541 -> 29-L5 435.41 (two-line motorbike layout)."""
    if not text:
        return ""
    m = re.match(r"^(\d{2})([A-Z][A-Z0-9]?)(\d+)$", text)
    if not m:
        return text
    head, num = f"{m[1]}-{m[2]}", m[3]
    return f"{head} {num[:3]}.{num[3:]}" if len(num) == 5 else f"{head} {num}"


class PlateReader:
    def __init__(self):
        self._alpr = None
        self.lock = threading.Lock()
        db.PLATES_DIR.mkdir(exist_ok=True)

    def alpr(self):
        if self._alpr is None:
            os.environ.setdefault("SSL_CERT_FILE", __import__("certifi").where())
            from fast_alpr import ALPR

            self._alpr = ALPR(detector_model="yolo-v9-t-384-license-plate-end2end", ocr_model="cct-xs-v1-global-model")
        return self._alpr

    def region(self, frame, face):
        """Area where this person's bike plate would be: wide and below the face."""
        x, y, w, h = [int(v) for v in face[:4]]
        cx = x + w // 2
        x0, x1 = max(0, cx - 5 * w), min(frame.shape[1], cx + 5 * w)
        y0, y1 = max(0, y - h), min(frame.shape[0], y + 14 * h)
        return x0, y0, frame[y0:y1, x0:x1]

    def read(self, shots):
        """shots: [(frame, face_row)] -> list of candidate dicts (unvoted)."""
        out = []
        with self.lock:
            alpr = self.alpr()
            for frame, face in shots:
                x0, y0, crop = self.region(frame, face)
                if crop.size == 0:
                    continue
                for r in alpr.predict(crop):
                    if r.detection.confidence < MIN_DET or not r.ocr:
                        continue
                    b = r.detection.bounding_box
                    conf = r.ocr.confidence
                    conf = sum(conf) / len(conf) if isinstance(conf, list) else float(conf or 0)
                    out.append({
                        "raw": r.ocr.text,
                        "text": normalise(r.ocr.text),
                        "conf": conf * r.detection.confidence,
                        "cx": x0 + (b.x1 + b.x2) // 2,
                        "cy": y0 + (b.y1 + b.y2) // 2,
                        "img": crop[max(0, b.y1 - 6):b.y2 + 6, max(0, b.x1 - 6):b.x2 + 6].copy(),
                    })
        return out

    def store(self, event_id, person_id, channel, ts, candidates):
        """Vote per physical plate (by position), save one row + crop per plate."""
        if not candidates:
            return []
        groups = []
        for cand in sorted(candidates, key=lambda c: -c["conf"]):
            for g in groups:
                if abs(g[0]["cx"] - cand["cx"]) < PARKED_RADIUS * 2 and abs(g[0]["cy"] - cand["cy"]) < PARKED_RADIUS * 2:
                    g.append(cand)
                    break
            else:
                groups.append([cand])
        c = db.conn()
        saved = []
        since = (datetime.fromisoformat(ts) - PARKED_WINDOW).isoformat()
        for g in groups:
            votes = defaultdict(float)
            for cand in g:
                if cand["text"]:
                    votes[cand["text"]] += cand["conf"]
            text = max(votes, key=votes.get) if votes else None
            best = max(g, key=lambda cand: cand["conf"])
            parked = c.execute(
                "SELECT COUNT(DISTINCT person_id) FROM plates WHERE channel=? AND ts>=? AND person_id!=?"
                " AND ABS(cx-?)<? AND ABS(cy-?)<?",
                (channel, since, person_id, best["cx"], PARKED_RADIUS, best["cy"], PARKED_RADIUS),
            ).fetchone()[0] >= 2
            cur = c.execute(
                "INSERT INTO plates(event_id, person_id, channel, ts, text, raw, conf, cx, cy, parked) VALUES(?,?,?,?,?,?,?,?,?,?)",
                (event_id, person_id, channel, ts, text, best["raw"], round(best["conf"], 3), best["cx"], best["cy"], int(parked)),
            )
            name = f"{cur.lastrowid}.jpg"
            cv2.imwrite(str(db.PLATES_DIR / name), best["img"], [cv2.IMWRITE_JPEG_QUALITY, 92])
            c.execute("UPDATE plates SET crop=? WHERE id=?", (name, cur.lastrowid))
            saved.append((text, parked))
        c.commit()
        return saved
