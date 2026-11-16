"""Is a detected face covered by a mask or a hat?

Uses YuNet's landmarks to place three bands on the face and measures skin
(YCrCb thresholds) in each:
  eyes    a band across both eyes - left open by masks and caps: the reference
  mouth   around the mouth - not skin under a face mask
  brow    just above the eyes - not skin under a cap/helmet brim
Needs colour: at night the camera switches to infrared greyscale, where skin
cannot be told apart, so the result is None ("unknown").
"""
import cv2
import numpy as np

MIN_CHEEK_SKIN = 0.30
MASK_MOUTH_SKIN = 0.12
HAT_BROW_SKIN = 0.10
MIN_SATURATION = 18  # mean HSV saturation below this = infrared / greyscale


def _skin_fraction(img, x0, y0, x1, y1):
    h, w = img.shape[:2]
    x0, x1 = max(0, int(x0)), min(w, int(x1))
    y0, y1 = max(0, int(y0)), min(h, int(y1))
    if x1 - x0 < 3 or y1 - y0 < 3:
        return None
    roi = cv2.cvtColor(img[y0:y1, x0:x1], cv2.COLOR_BGR2YCrCb)
    cr, cb = roi[..., 1], roi[..., 2]
    skin = (cr >= 133) & (cr <= 178) & (cb >= 75) & (cb <= 130)
    return float(skin.mean())


def covered(frame, face):
    """(mask, hat) as True/False, or (None, None) when it cannot be judged."""
    x, y, w, h = (float(v) for v in face[:4])
    re_, le_, nose = face[4:6], face[6:8], face[8:10]
    mr, ml = face[10:12], face[12:14]
    crop = frame[max(0, int(y - h * 0.3)):int(y + h * 1.1), max(0, int(x - w * 0.1)):int(x + w * 1.1)]
    if crop.size == 0 or cv2.cvtColor(crop, cv2.COLOR_BGR2HSV)[..., 1].mean() < MIN_SATURATION:
        return None, None
    eye_y = (re_[1] + le_[1]) / 2
    eye_l, eye_r = min(re_[0], le_[0]), max(re_[0], le_[0])
    mouth_y = (mr[1] + ml[1]) / 2
    span = eye_r - eye_l
    cheeks = _skin_fraction(frame, eye_l - 0.25 * span, eye_y - 0.06 * h, eye_r + 0.25 * span, eye_y + 0.08 * h)
    mouth = _skin_fraction(frame, min(mr[0], ml[0]) - 0.05 * w, nose[1] + 0.06 * h,
                           max(mr[0], ml[0]) + 0.05 * w, mouth_y + 0.12 * h)
    brow = _skin_fraction(frame, eye_l, y + 0.06 * h, eye_r, eye_y - 0.08 * h)
    if cheeks is None or cheeks < MIN_CHEEK_SKIN:
        return None, None  # cannot trust skin colour on this face (lighting, angle)
    mask = None if mouth is None else mouth < MASK_MOUTH_SKIN
    hat = None if brow is None else brow < HAT_BROW_SKIN
    return mask, hat
