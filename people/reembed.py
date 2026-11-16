"""Recompute every stored face embedding with the current EMBED_MODEL (see embedder.py).

Stop capture first and back up people.db. Each face is re-detected on its saved crop
(captures/) or reference copy (people/) to get the landmarks; faces with neither, or
where no face is found again, are deleted: a database must not mix two models.

    EMBED_MODEL=arcface venv/bin/python reembed.py
"""
import os

import cv2
import numpy as np

import db
import identity
from embedder import MODELS, Embedder


def load_env():
    env = db.ROOT / ".env"
    if env.exists():
        for line in env.read_text(encoding="utf-8").splitlines():
            if "=" in line and not line.startswith("#"):
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip())


def main():
    load_env()
    embed = Embedder()
    det = cv2.FaceDetectorYN.create(str(MODELS / "face_detection_yunet_2023mar.onnx"), "", (320, 320), 0.5)
    c = db.conn()
    done = dropped = 0
    for r in c.execute("SELECT id, path, ref_path FROM faces").fetchall():
        src = next((p for p in (r["path"] and db.CAPTURES / r["path"], r["ref_path"] and db.PEOPLE_DIR / r["ref_path"])
                    if p and p.exists()), None)
        img = cv2.imread(str(src)) if src else None
        faces = None
        if img is not None:
            # Crops are tight around the face: pad so the detector sees the whole head.
            p = img.shape[1] // 2
            img = cv2.copyMakeBorder(img, p, p, p, p, cv2.BORDER_REPLICATE)
            det.setInputSize((img.shape[1], img.shape[0]))
            _, faces = det.detect(img)
        if faces is None:
            c.execute("DELETE FROM faces WHERE id=?", (r["id"],))
            dropped += 1
            continue
        f = max(faces, key=lambda x: x[2] * x[3])
        c.execute("UPDATE faces SET emb=? WHERE id=?", (db.emb_to_blob(np.asarray(embed(img, f), np.float32)), r["id"]))
        done += 1
    c.commit()
    for (pid,) in c.execute("SELECT id FROM people").fetchall():
        identity.refresh_references(pid)
    print(f"{embed.kind}: {done} faces re-embedded, {dropped} dropped")


if __name__ == "__main__":
    main()
