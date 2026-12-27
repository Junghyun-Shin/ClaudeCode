"""Detect the lit LED dots in a reference frame.

Output: JSON list of sub-pixel dot centres, plus an overlay PNG for visual checking.
Usage: led_detect.py <frame.png> <out_prefix> [threshold]
"""
import json
import sys

import cv2
import numpy as np
from scipy import ndimage as ndi


def detect(path, thr=45.0, sigma=1.1, min_sep=5):
    bgr = cv2.imread(path, cv2.IMREAD_COLOR).astype(np.float32)
    b, g, r = bgr[..., 0], bgr[..., 1], bgr[..., 2]
    red = r - np.maximum(g, b)
    sm = ndi.gaussian_filter(red, sigma)
    mx = ndi.maximum_filter(sm, size=2 * min_sep + 1)
    peaks = np.argwhere((sm == mx) & (sm > thr))
    # reject peaks inside large red areas (the lightbox): count red pixels in a 31x31 box
    big = ndi.uniform_filter((red > thr * 0.6).astype(np.float32), size=31)
    out = []
    for y, x in peaks:
        if big[y, x] > 0.42:
            continue
        y0, y1 = max(0, y - 4), min(red.shape[0], y + 5)
        x0, x1 = max(0, x - 4), min(red.shape[1], x + 5)
        w = np.clip(sm[y0:y1, x0:x1] - 0.5 * sm[y, x], 0, None)
        yy, xx = np.mgrid[y0:y1, x0:x1]
        s = w.sum()
        if s <= 0:
            continue
        out.append(dict(x=float((w * xx).sum() / s), y=float((w * yy).sum() / s),
                        peak=float(sm[y, x]), r=float(r[y, x]), g=float(g[y, x]), b=float(b[y, x])))
    return bgr, out


if __name__ == "__main__":
    path, prefix = sys.argv[1], sys.argv[2]
    thr = float(sys.argv[3]) if len(sys.argv) > 3 else 45.0
    bgr, dots = detect(path, thr)
    json.dump(dots, open(prefix + "_dots.json", "w"), indent=1)
    xs = np.array([d["x"] for d in dots]); ys = np.array([d["y"] for d in dots])
    print(len(dots), "dots; bbox", xs.min(), ys.min(), xs.max(), ys.max())
    # overlay on a 4x enlargement of the bounding region
    pad = 40
    x0, x1 = int(xs.min()) - pad, int(xs.max()) + pad
    y0, y1 = int(ys.min()) - pad, int(ys.max()) + pad
    k = 3
    crop = cv2.resize(bgr[y0:y1, x0:x1].astype(np.uint8), None, fx=k, fy=k, interpolation=cv2.INTER_CUBIC)
    for i, d in enumerate(dots):
        cx, cy = int(round((d["x"] - x0 + 0.5) * k)), int(round((d["y"] - y0 + 0.5) * k))
        cv2.circle(crop, (cx, cy), 5, (0, 255, 0), 1)
    cv2.imwrite(prefix + "_dots_overlay.png", crop)
    print("overlay", crop.shape, "origin", x0, y0, "scale", k)
