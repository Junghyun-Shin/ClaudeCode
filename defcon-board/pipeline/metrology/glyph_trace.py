"""Trace the five stencil numerals from the rectified frame 1 (and frame 2 where visible).

Prints simplified polygons in panel-relative units (x from the panel's left outer edge, y from its top outer edge).
"""
import os
import sys

import cv2
import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))  # the defcon-board folder
sys.path.insert(0, ROOT + "/pipeline/metrology")
from rectify import rectify  # noqa: E402

S = 40
PANELS = {5: -0.5, 4: 12.9, 3: 26.3, 2: 39.7, 1: 53.1}  # left outer edge of each panel (board X)
Y0 = 24.3


def trace(fid, level, out_png):
    x0 = PANELS[level]
    img = rectify(fid, x0, x0 + 13.4, Y0, Y0 + 13.4, S).astype(np.float32)
    g = img.max(axis=2)
    g = cv2.GaussianBlur(g, (0, 0), 1.5)
    inner = g[int(0.8 * S):int(12.6 * S), int(0.8 * S):int(12.6 * S)]
    lo, hi = np.percentile(inner, 20), np.percentile(inner, 99)
    thr = lo + 0.45 * (hi - lo)
    mask = (g > thr).astype(np.uint8)
    mask[:int(0.55 * S)] = 0; mask[-int(0.55 * S):] = 0; mask[:, :int(0.55 * S)] = 0; mask[:, -int(0.55 * S):] = 0
    cs, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    vis = np.clip(img * 2.0, 0, 255).astype(np.uint8)
    polys = []
    for c in cs:
        if cv2.contourArea(c) < 0.25 * S * S:
            continue
        ap = cv2.approxPolyDP(c, 0.12 * S, True)[:, 0, :]
        polys.append(np.round(ap / S, 2))
        cv2.polylines(vis, [ap.reshape(-1, 1, 2)], True, (0, 255, 0), 1)
    for k in range(1, 14):
        cv2.line(vis, (k * S, 0), (k * S, 6), (255, 255, 0), 1)
        cv2.line(vis, (0, k * S), (6, k * S), (255, 255, 0), 1)
    cv2.imwrite(out_png, vis)
    return polys


if __name__ == "__main__":
    tiles = []
    for fid in ("f1",):
        for lvl in (5, 4, 3, 2, 1):
            out = ROOT + f"/ref/work/glyph_{fid}_{lvl}.png"
            polys = trace(fid, lvl, out)
            print(f"== {fid} level {lvl}: {len(polys)} pieces")
            for p in sorted(polys, key=lambda q: (q[:, 1].min(), q[:, 0].min())):
                print("  ", " ".join(f"({x:.2f},{y:.2f})" for x, y in p))
            tiles.append(cv2.imread(out))
    cv2.imwrite(ROOT + "/ref/work/glyphs_f1.png", np.hstack(tiles))
