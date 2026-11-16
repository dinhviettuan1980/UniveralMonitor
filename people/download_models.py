"""Download the AI models into models/ (macOS, Linux, Windows).

Usage: python download_models.py
Sources: OpenCV's official Hugging Face repos (YuNet, SFace, YouTu ReID) and the
YOLOX GitHub release. Files already present are skipped. The licence-plate
models (fast-alpr) download themselves on first use.
"""
import ssl
import sys
import urllib.request
from pathlib import Path

MODELS = Path(__file__).resolve().parent / "models"
HF = "https://huggingface.co/opencv"
FILES = {
    "face_detection_yunet_2023mar.onnx": f"{HF}/face_detection_yunet/resolve/main/face_detection_yunet_2023mar.onnx",
    "face_recognition_sface_2021dec.onnx": f"{HF}/face_recognition_sface/resolve/main/face_recognition_sface_2021dec.onnx",
    "person_reid_youtu_2021nov.onnx": f"{HF}/person_reid_youtureid/resolve/main/person_reid_youtu_2021nov.onnx",
    "yolox_tiny.onnx": "https://github.com/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0/yolox_tiny.onnx",
}


def context():
    try:
        import certifi  # python.org builds may ship without a CA bundle
        return ssl.create_default_context(cafile=certifi.where())
    except ImportError:
        return None


def main():
    MODELS.mkdir(exist_ok=True)
    ctx = context()
    for name, url in FILES.items():
        target = MODELS / name
        if target.exists() and target.stat().st_size > 0:
            print(f"ok      {name} ({target.stat().st_size // 1_000_000} MB)")
            continue
        print(f"tải về  {name} ...", flush=True)
        tmp = target.with_suffix(".part")
        with urllib.request.urlopen(url, context=ctx, timeout=120) as r, open(tmp, "wb") as f:
            while chunk := r.read(1 << 20):
                f.write(chunk)
        tmp.replace(target)
        print(f"xong    {name} ({target.stat().st_size // 1_000_000} MB)")


if __name__ == "__main__":
    sys.exit(main())
