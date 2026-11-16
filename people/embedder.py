"""Face embeddings for recognition: SFace or ArcFace.

EMBED_MODEL picks the model:
  sface    (default) OpenCV Zoo SFace, 128-d, Apache-2.0.
  arcface  InsightFace w600k_mbf (models/w600k_mbf.onnx from the buffalo_s pack), 512-d.
           Separates different people far better (office: 0.35 vs 0.50 for the most
           alike pair of colleagues). InsightFace's licence allows non-commercial
           research use only.
Embeddings of the two models are not comparable: switch with reembed.py.
"""
import os
from pathlib import Path

import cv2
import numpy as np

MODELS = Path(__file__).parent / "models"
# ArcFace's 112x112 alignment template for the 5 landmarks (insightface face_align).
ARC_DST = np.array([[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366],
                    [41.5493, 92.3655], [70.7299, 92.2041]], np.float32)


class Embedder:
    def __init__(self):
        self.kind = os.environ.get("EMBED_MODEL", "sface")
        if self.kind == "arcface":
            import onnxruntime as ort
            opts = ort.SessionOptions()
            opts.intra_op_num_threads = 1  # one face at a time; leave the other core to ffmpeg
            self.sess = ort.InferenceSession(str(MODELS / "w600k_mbf.onnx"), opts, providers=["CPUExecutionProvider"])
            self.inp = self.sess.get_inputs()[0].name
        else:
            self.sf = cv2.FaceRecognizerSF.create(str(MODELS / "face_recognition_sface_2021dec.onnx"), "")

    def __call__(self, frame, face):
        """Embedding of one YuNet detection row (box, 5 landmarks, score) in `frame`."""
        if self.kind != "arcface":
            return self.sf.feature(self.sf.alignCrop(frame, face)).flatten()
        m, _ = cv2.estimateAffinePartial2D(face[4:14].reshape(5, 2).astype(np.float32), ARC_DST, method=cv2.LMEDS)
        crop = cv2.warpAffine(frame, m, (112, 112))
        x = ((cv2.cvtColor(crop, cv2.COLOR_BGR2RGB).astype(np.float32) - 127.5) / 127.5).transpose(2, 0, 1)[None]
        return self.sess.run(None, {self.inp: x})[0][0]
