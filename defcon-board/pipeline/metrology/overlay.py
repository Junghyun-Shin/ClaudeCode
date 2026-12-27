"""Overlay a render from a reference camera on the reference frame: edges of the render drawn on the frame,
and a checkerboard mix. Usage: overlay.py <fid> <render.png> <out_prefix>"""
import os
import sys

import cv2
import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))  # the defcon-board folder
R = ROOT + "/ref/"
fid, rp, out = sys.argv[1:4]
ref = cv2.imread(R + ("ref1.png" if fid == "f1" else "ref2.png"))
ren = cv2.imread(rp)
ren = cv2.resize(ren, (ref.shape[1], ref.shape[0]), interpolation=cv2.INTER_CUBIC)
g = cv2.cvtColor(ren, cv2.COLOR_BGR2GRAY)
e = cv2.Canny(cv2.GaussianBlur(g, (0, 0), 1.2), 40, 110)
ov = cv2.convertScaleAbs(ref, alpha=1.5)
ov[e > 0] = (0, 255, 0)
cv2.imwrite(out + "_edges.png", ov)
# checkerboard
h, w = ref.shape[:2]
yy, xx = np.mgrid[0:h, 0:w]
m = ((xx // 125 + yy // 125) % 2).astype(bool)
ck = np.where(m[..., None], cv2.convertScaleAbs(ref, alpha=1.3), ren)
cv2.imwrite(out + "_checker.png", ck)
