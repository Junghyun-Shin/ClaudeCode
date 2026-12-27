"""Matched colour patches: sample the same board regions in a reference frame and in a render made with the
fitted camera of that frame, and print display values side by side.

Usage: patches.py <fid> <render.png> [debug_overlay.png]

Regions are rectangles on planes parallel to the LED plane, given in board units (X0, Y0, X1, Y1, Z), with a
statistic: "mean", "hiNN" (mean of the pixels above the NN-th luminance percentile) or "loNN".
Values are 8-bit sRGB code values; "Y" is relative luminance after the sRGB EOTF (display-linear, 0..1).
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

CX = [4.735, 23.455, 42.41, 61.14]
REGIONS = {
    # unit
    "label text DAYS": (CX[0] - 4.2, -5.48, CX[0] + 4.2, -2.23, -0.42, "hi90"),
    "label text SECONDS": (CX[3] - 7.9, -5.48, CX[3] + 7.9, -2.23, -0.42, "hi80"),
    "label plate SECONDS": (CX[3] - 8.3, -5.93, CX[3] + 8.3, -1.83, -0.42, "lo25"),
    "label plate DAYS": (CX[0] - 8.3, -5.93, CX[0] + 8.3, -1.83, -0.42, "lo25"),
    "cell paint HOURS low": (17.0, 7.9, 30.0, 9.4, -0.42, "mean"),
    "cell paint SECONDS low": (62.6, 7.9, 67.0, 9.3, -0.42, "mean"),
    "cell paint MIN side": (34.2, -0.6, 35.2, 6.9, -0.42, "mean"),
    "rail 2": (32.94 - 0.25, -1.0, 32.94 + 0.25, 6.0, -0.50, "mean"),
    "rail 3": (51.88 - 0.25, -1.0, 51.88 + 0.25, 6.0, -0.50, "mean"),
    "window dark DAYS": (CX[0] - 6.3, -0.6, CX[0] + 6.3, 6.9, -0.26, "lo30"),
    "window dark SECONDS": (CX[3] - 6.3, -0.6, CX[3] + 6.3, 6.9, -0.26, "lo30"),
    "led core SECONDS": (CX[3] - 6.3, -1.0, CX[3] + 6.3, 6.5, 0.0, "hi98"),
    "led core DAYS": (CX[0] - 6.3, -1.0, CX[0] + 6.3, 6.5, 0.0, "hi98"),
    # sign and panels
    "sign red": (17.5, 14.0, 19.0, 18.9, -0.25, "mean"),
    "sign red right": (47.0, 14.0, 48.5, 18.9, -0.25, "mean"),
    "sign letters": (19.4, 14.3, 46.6, 18.6, -0.25, "hi85"),
    "stand bay left": (18.0, 20.75, 31.5, 23.7, 0.4, "mean"),
    "panel 3 numeral": (27.0, 25.0, 38.7, 36.7, 0.20, "hi90"),
    "panel 5 numeral": (0.2, 25.0, 11.9, 36.7, 0.20, "hi90"),
    "panel 1 numeral": (53.8, 25.0, 65.5, 36.7, 0.20, "hi93"),
    "panel 5 black": (0.2, 25.0, 11.9, 36.7, 0.20, "lo40"),
    "panel 2 black": (40.4, 25.0, 52.1, 36.7, 0.20, "lo40"),
    # wall
    "wall right near": (72.0, -9.0, 88.0, 14.0, 5.0, "mean"),
    "wall right far": (98.0, -9.0, 120.0, 14.0, 5.0, "mean"),
    "wall above unit": (20.0, -30.0, 50.0, -18.0, 5.0, "mean"),
    "wall left": (-24.0, -9.0, -8.0, 14.0, 5.0, "mean"),
    "wall low left": (-24.0, 22.0, -6.0, 38.0, 5.0, "mean"),
    "wall low right": (70.0, 22.0, 90.0, 38.0, 5.0, "mean"),
    # vertical profile of the wall beside the board (clear of the flag in frame 1)
    "wall L -8-4": (-30.0, -8.0, -10.0, 4.0, 5.0, "mean"),
    "wall L 8-14": (-30.0, 8.0, -10.0, 14.0, 5.0, "mean"),
    "wall L 20-34": (-18.0, 20.0, -10.0, 34.0, 5.0, "mean"),
    "wall L 44-54": (-18.0, 44.0, -10.0, 54.0, 5.0, "mean"),
    "wall R 20-26": (76.0, 20.0, 84.0, 26.0, 5.0, "mean"),
    # the two light rims at a channel between sheet rows: a band over both, brightest quarter
    "wall rims mid L": (-30.0, 15.9, -8.0, 19.3, 5.0, "hi78"),
    "wall rims mid R": (72.0, 16.1, 86.0, 19.5, 5.0, "hi78"),
    "wall rims low L": (-30.0, 40.6, -8.0, 44.0, 5.0, "hi78"),
    "wall rims top R": (74.0, -14.2, 80.0, -10.9, 5.0, "hi75"),
    # frames, poles, brackets
    "sign frame top": (18.0, 13.2, 48.0, 13.55, -0.25, "mean"),
    "stand top member": (18.0, 20.17, 48.0, 20.43, 0.2, "mean"),
    "panel frame 5|4": (12.25, 25.5, 13.25, 36.5, 0.2, "mean"),
    "panel frame 4|3": (25.65, 25.5, 26.65, 36.5, 0.2, "mean"),
    "panel frame top 4": (14.0, 24.35, 25.0, 24.7, 0.2, "mean"),
    "pole left": (3.30, 11.0, 4.20, 23.5, 1.3, "hi60"),
    "pole right": (61.25, 11.0, 62.15, 23.5, 1.3, "hi60"),
    "pole left top": (3.30, -22.0, 4.20, -12.0, 1.3, "hi60"),
    "bracket mid 65.8": (65.2, 16.6, 66.4, 19.0, 5.0, "mean"),
    "bracket mid -19.1": (-19.7, 16.3, -18.5, 18.7, 5.0, "mean"),
    "bracket top 81.4": (80.8, -13.6, 82.0, -11.4, 5.0, "mean"),
    "unit top strip": (0.0, -7.95, 66.0, -7.45, -0.5, "mean"),
    "unit band above labels": (0.0, -7.2, 66.0, -6.25, -0.42, "mean"),
    "unit lip": (0.0, 9.85, 66.0, 10.3, -0.54, "mean"),
    "trim right": (70.15, -6.0, 70.55, 8.0, -0.5, "mean"),
    "trim left": (-4.65, -6.0, -4.25, 8.0, -0.5, "mean"),
}


def camera(fid):
    c = json.load(open(W + "cameras.json"))[fid]
    return c, Rot.from_rotvec(c["rvec"]).as_matrix(), np.array(c["t"])


def project(cam, P):
    c, Rm, t = cam
    q = (Rm @ np.asarray(P, float).T).T + t
    return np.c_[q[:, 0] / q[:, 2] * c["f"] + c["cx"], q[:, 1] / q[:, 2] * c["f"] + c["cy"]]


def lin(v):
    v = v.astype(np.float64) / 255.0
    return np.where(v <= 0.04045, v / 12.92, ((v + 0.055) / 1.055) ** 2.4)


LUM = np.array([0.2126729, 0.7151522, 0.0721750])


def stat(img, mask, mode):
    a = img[mask].astype(np.float64)[:, ::-1]  # BGR -> RGB
    if len(a) == 0:
        return None
    y = lin(a) @ LUM
    if mode == "mean":
        sel = np.ones(len(y), bool)
    elif mode.startswith("hi"):
        sel = y >= np.percentile(y, float(mode[2:]))
    else:
        sel = y <= np.percentile(y, float(mode[2:]))
    m = lin(a[sel]).mean(0)
    code = np.where(m <= 0.0031308, 12.92 * m, 1.055 * m ** (1 / 2.4) - 0.055) * 255.0
    return code, float(m @ LUM)


def main():
    fid, rp = sys.argv[1:3]
    ref = cv2.imread(R + ("ref1.png" if fid == "f1" else "ref2.png"))
    ren = cv2.imread(rp)
    ren = cv2.resize(ren, (ref.shape[1], ref.shape[0]), interpolation=cv2.INTER_AREA)
    cam = camera(fid)
    dbg = ref.copy()
    rows = []
    for name, (x0, y0, x1, y1, z, mode) in REGIONS.items():
        uv = project(cam, [(x0, y0, z), (x1, y0, z), (x1, y1, z), (x0, y1, z)])
        if uv[:, 0].min() < 2 or uv[:, 0].max() > ref.shape[1] - 2 or uv[:, 1].min() < 110 or uv[:, 1].max() > 944:
            rows.append((name, None, None))
            continue
        mask = np.zeros(ref.shape[:2], np.uint8)
        cv2.fillConvexPoly(mask, np.round(uv).astype(np.int32), 255)
        if mode == "mean":
            mask = cv2.erode(mask, np.ones((3, 3), np.uint8))
        m = mask > 0
        rows.append((name, stat(ref, m, mode), stat(ren, m, mode)))
        cv2.polylines(dbg, [np.round(uv).astype(np.int32)], True, (0, 255, 255), 1)
    print(f"{'region':26s} {'reference sRGB':>18s} {'Y':>7s}   {'render sRGB':>18s} {'Y':>7s}  {'Y ratio':>7s}")
    for name, a, b in rows:
        if a is None or b is None:
            print(f"{name:26s} (outside the frame)")
            continue
        (ca, ya), (cb, yb) = a, b
        print(f"{name:26s} ({ca[0]:5.0f},{ca[1]:4.0f},{ca[2]:4.0f}) {ya:7.4f}   ({cb[0]:5.0f},{cb[1]:4.0f},{cb[2]:4.0f}) {yb:7.4f}  "
              f"{yb / max(ya, 1e-6):7.2f}")
    if len(sys.argv) > 3:
        cv2.imwrite(sys.argv[3], dbg)


if __name__ == "__main__":
    main()
