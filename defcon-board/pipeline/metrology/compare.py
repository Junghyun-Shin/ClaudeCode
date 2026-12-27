"""Side-by-side comparison of a reference frame and a render from the same camera.
Usage: compare.py <fid> <render.png> <out.png> [x0 y0 x1 y1 (reference pixels)] [scale]"""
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
if len(sys.argv) >= 8:
    x0, y0, x1, y1 = (int(v) for v in sys.argv[4:8])
else:
    x0, y0, x1, y1 = 0, 108, 2000, 946
sc = float(sys.argv[8]) if len(sys.argv) > 8 else 1.0
a, b = ref[y0:y1, x0:x1], ren[y0:y1, x0:x1]
if sc != 1.0:
    a = cv2.resize(a, None, fx=sc, fy=sc, interpolation=cv2.INTER_CUBIC)
    b = cv2.resize(b, None, fx=sc, fy=sc, interpolation=cv2.INTER_CUBIC)
img = np.vstack([a, np.zeros((6, a.shape[1], 3), np.uint8), b]) if a.shape[1] > a.shape[0] * 1.2 else \
    np.hstack([a, np.zeros((a.shape[0], 6, 3), np.uint8), b])
cv2.imwrite(out, img)
print(img.shape)
