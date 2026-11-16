"""Photos of a person uploaded on the web: find the face, embed it, keep it for matching.

The browser shrinks each photo before sending it (web.UPLOAD_JS), so one request is one
photo of a few hundred KB. Uploaded faces are never pruned and never become references;
the crop is kept under db.UPLOADS_DIR and named in faces.upload.
"""
import threading

import cv2
import numpy as np

import db
import identity
from embedder import MODELS, Embedder

MAX_SIDE = 1600   # px; phone photos are shrunk to this before detection
MIN_FACE = 40     # px; smaller faces are too blurry to teach anything
SAME = 0.97       # an upload this close to one already stored is a duplicate

_lock = threading.Lock()
_models = None


def _load():
    """Loaded on the first upload: the web server does not need the models otherwise."""
    global _models
    if _models is None:
        det = cv2.FaceDetectorYN.create(str(MODELS / "face_detection_yunet_2023mar.onnx"), "", (320, 320), 0.7, 0.3, 50)
        _models = det, Embedder()
    return _models


def add_photo(pid, data):
    """Store the largest face in the photo for person `pid`. Returns an error message, or None."""
    img = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        return "không đọc được ảnh"
    scale = MAX_SIDE / max(img.shape[:2])
    if scale < 1:
        img = cv2.resize(img, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)
    with _lock:
        det, embed = _load()
        det.setInputSize((img.shape[1], img.shape[0]))
        _, faces = det.detect(img)
        if faces is None or not len(faces):
            return "không thấy khuôn mặt"
        face = max(faces, key=lambda f: f[2] * f[3])
        if face[2] < MIN_FACE:
            return "khuôn mặt quá nhỏ"
        vec = embed(img, face)

    c = db.conn()
    v = identity._norm(vec)[0]
    own = [db.blob_to_emb(r["emb"]) for r in c.execute("SELECT emb FROM faces WHERE person_id=? AND upload IS NOT NULL", (pid,))]
    if own and float((identity._norm(np.stack(own)) @ v).max()) >= SAME:
        return "trùng ảnh đã tải"
    # A photo of someone else would teach the system the wrong face: refuse it when the face
    # clearly belongs to another person and does not look like this one.
    matches = dict(identity.best_matches(vec[None]))
    other = max(((p, s) for p, s in matches.items() if p != pid), key=lambda kv: kv[1], default=None)
    if other and other[1] >= identity.threshold("match") and other[1] > matches.get(pid, -1) + 0.1:
        name = c.execute("SELECT * FROM people WHERE id=?", (other[0],)).fetchone()
        if name and name["name"]:
            return f"giống {name['name']} ({other[1]:.0%}) hơn người này"

    x, y, w, h = (int(t) for t in face[:4])
    px, py = int(w * 0.4), int(h * 0.4)
    crop = img[max(0, y - py):y + h + py, max(0, x - px):x + w + px]
    fid = c.execute(
        "INSERT INTO faces(person_id, w, score, quality, emb) VALUES(?,?,?,?,?)",
        (pid, w, float(face[14]), 1.0, db.emb_to_blob(vec)),
    ).lastrowid
    db.UPLOADS_DIR.mkdir(exist_ok=True)
    name = f"{fid}.jpg"
    cv2.imwrite(str(db.UPLOADS_DIR / name), crop, [cv2.IMWRITE_JPEG_QUALITY, 90])
    c.execute("UPDATE faces SET upload=? WHERE id=?", (name, fid))
    c.commit()
    return None
