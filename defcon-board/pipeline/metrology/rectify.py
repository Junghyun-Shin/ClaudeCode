"""Warp a reference frame into canonical LED-lattice coordinates (a: column pitches, b: row pitches).

Usage: rectify.py <fid> <a0> <a1> <b0> <b1> <px_per_unit> <out.png> [grid_step]
"""
import json
import os
import sys

import cv2
import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))  # the defcon-board folder
W = ROOT + "/ref/work/"
R = ROOT + "/ref/"


def rectify(fid, a0, a1, b0, b1, s, grid=0, sy=None):
    sy = sy or s
    J = json.load(open(W + "led_homography.json"))
    H = np.array(J["H"][0 if fid == "f1" else 1])
    img = cv2.imread(R + ("ref1.png" if fid == "f1" else "ref2.png"))
    # output pixel (u, v) -> canonical (a, b) = (a0 + u / s, b0 + v / sy) -> image via H
    T = np.array([[1 / s, 0, a0], [0, 1 / sy, b0], [0, 0, 1]])
    M = H @ T
    w, h = int(round((a1 - a0) * s)), int(round((b1 - b0) * sy))
    out = cv2.warpPerspective(img, M, (w, h), flags=cv2.INTER_CUBIC | cv2.WARP_INVERSE_MAP,
                              borderMode=cv2.BORDER_CONSTANT)
    if grid:
        ov = out.copy()
        for a in np.arange(np.ceil(a0 / grid) * grid, a1, grid):
            x = int(round((a - a0) * s))
            cv2.line(ov, (x, 0), (x, h - 1), (255, 255, 0), 1)
            cv2.putText(ov, f"{a:g}", (x + 2, 12), cv2.FONT_HERSHEY_PLAIN, 0.9, (255, 255, 0), 1)
        for b in np.arange(np.ceil(b0 / grid) * grid, b1, grid):
            y = int(round((b - b0) * sy))
            cv2.line(ov, (0, y), (w - 1, y), (255, 255, 0), 1)
            cv2.putText(ov, f"{b:g}", (2, y - 2), cv2.FONT_HERSHEY_PLAIN, 0.9, (255, 255, 0), 1)
        out = cv2.addWeighted(out, 0.72, ov, 0.28, 0)
    return out


if __name__ == "__main__":
    fid = sys.argv[1]
    a0, a1, b0, b1, s = map(float, sys.argv[2:7])
    grid = float(sys.argv[8]) if len(sys.argv) > 8 else 0
    out = rectify(fid, a0, a1, b0, b1, s, grid)
    cv2.imwrite(sys.argv[7], out)
    print(out.shape)
