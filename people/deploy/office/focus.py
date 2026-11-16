"""Focus assist for the Luckfox's manual-focus lens: turn the lens slowly, stop at the peak.

Prints the sharpness of the centre of the frame twice a second, with the best value so far.
Hold a printed page (or stand) at the distance people will pass, 2-3 m.

    venv/bin/python deploy/office/focus.py [rtsp://192.168.1.72/live/0]
"""
import subprocess
import sys
import time

import cv2
import numpy as np

URL = sys.argv[1] if len(sys.argv) > 1 else "rtsp://192.168.1.72/live/0"
W, H = 1152, 648

proc = subprocess.Popen(
    ["ffmpeg", "-loglevel", "error", "-rtsp_transport", "tcp", "-i", URL,
     "-vf", f"fps=2,scale={W}:{H}", "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1"],
    stdout=subprocess.PIPE)
best = 0.0
try:
    while True:
        buf = proc.stdout.read(W * H)
        if len(buf) < W * H:
            sys.exit("stream ended")
        g = np.frombuffer(buf, np.uint8).reshape(H, W)
        centre = g[H // 4:3 * H // 4, W // 4:3 * W // 4]
        s = cv2.Laplacian(centre, cv2.CV_64F).var()
        best = max(best, s)
        bar = "#" * int(40 * s / best)
        print(f"{time.strftime('%H:%M:%S')}  nét {s:7.1f}  cao nhất {best:7.1f}  {bar}", flush=True)
finally:
    proc.kill()
