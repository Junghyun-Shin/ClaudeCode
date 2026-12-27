"""Rectify a reference frame onto a plane parallel to the LED plane at depth Z0 (board units), using the
pinhole camera fits in ref/work/cameras.json.

Usage: rectify_z.py <fid> <z0> <x0> <x1> <y0> <y1> <px_per_unit> <out.png> [grid_step]
"""
import json
import os
import sys

import cv2
import numpy as np
from scipy.spatial.transform import Rotation as Rot

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))  # the defcon-board folder
W = ROOT + "/ref/work/"
R = ROOT + "/ref/"


def plane_h(fid, z0):
    c = json.load(open(W + "cameras.json"))[fid]
    K = np.array([[c["f"], 0, c["cx"]], [0, c["f"], c["cy"]], [0, 0, 1.0]])
    Rm = Rot.from_rotvec(c["rvec"]).as_matrix()
    t = np.array(c["t"])
    # board (X, Y, z0) -> image: K (R [X, Y, z0] + t) = K [r1 r2 (r3 z0 + t)] [X, Y, 1]
    return K @ np.c_[Rm[:, 0], Rm[:, 1], Rm[:, 2] * z0 + t]


def rectify_z(fid, z0, x0, x1, y0, y1, s, grid=0):
    H = plane_h(fid, z0)
    img = cv2.imread(R + ("ref1.png" if fid == "f1" else "ref2.png"))
    T = np.array([[1 / s, 0, x0], [0, 1 / s, y0], [0, 0, 1]])
    w, h = int(round((x1 - x0) * s)), int(round((y1 - y0) * s))
    out = cv2.warpPerspective(img, H @ T, (w, h), flags=cv2.INTER_CUBIC | cv2.WARP_INVERSE_MAP)
    if grid:
        ov = out.copy()
        for a in np.arange(np.ceil(x0 / grid) * grid, x1, grid):
            x = int(round((a - x0) * s))
            cv2.line(ov, (x, 0), (x, h - 1), (255, 255, 0), 1)
            cv2.putText(ov, f"{a:g}", (x + 2, 12), cv2.FONT_HERSHEY_PLAIN, 0.9, (255, 255, 0), 1)
        for b in np.arange(np.ceil(y0 / grid) * grid, y1, grid):
            y = int(round((b - y0) * s))
            cv2.line(ov, (0, y), (w - 1, y), (255, 255, 0), 1)
            cv2.putText(ov, f"{b:g}", (2, y - 2), cv2.FONT_HERSHEY_PLAIN, 0.9, (255, 255, 0), 1)
        out = cv2.addWeighted(out, 0.7, ov, 0.3, 0)
    return out


if __name__ == "__main__":
    fid = sys.argv[1]
    z0, x0, x1, y0, y1, s = map(float, sys.argv[2:8])
    grid = float(sys.argv[9]) if len(sys.argv) > 9 else 0
    out = rectify_z(fid, z0, x0, x1, y0, y1, s, grid)
    # brighten for reading dark wall detail
    g = np.clip((out.astype(np.float32) / 255.0) ** 0.6 * 255.0 * 1.25, 0, 255).astype(np.uint8)
    cv2.imwrite(sys.argv[8], g)
    print(out.shape)
