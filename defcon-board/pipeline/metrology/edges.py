"""Measure straight edges in the canonical (LED-lattice) rectified frames.

For a near-vertical edge: for every sampled row b, find the sub-pixel position a of the strongest
luminance gradient of the requested polarity inside [a_lo, a_hi]; robust-fit a = alpha + k * b.
For near-horizontal edges the roles are swapped.
"""
import json
import os
import sys

import cv2
import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))  # the defcon-board folder
sys.path.insert(0, ROOT + "/pipeline/metrology")
from rectify import rectify  # noqa: E402

S = 24.0


def lum(img):
    return img[..., 0] * 0.114 + img[..., 1] * 0.587 + img[..., 2] * 0.299


def robust_line(t, v, tol=0.08, iters=300, seed=1):
    rng = np.random.default_rng(seed)
    best = None
    n = len(t)
    for _ in range(iters):
        i, j = rng.choice(n, 2, replace=False)
        if abs(t[i] - t[j]) < 1e-6:
            continue
        k = (v[i] - v[j]) / (t[i] - t[j])
        a = v[i] - k * t[i]
        inl = np.abs(v - (a + k * t)) < tol
        if best is None or inl.sum() > best.sum():
            best = inl
    A = np.c_[np.ones(best.sum()), t[best]]
    coef, *_ = np.linalg.lstsq(A, v[best], rcond=None)
    rms = float(np.sqrt(np.mean((v[best] - A @ coef) ** 2)))
    return float(coef[0]), float(coef[1]), int(best.sum()), n, rms


def edge(fid, lo, hi, t0, t1, pol, axis, smooth=1.2):
    """axis 'v': edge runs along b; search across a in [lo, hi] for b in [t0, t1]. axis 'h': swapped."""
    if axis == "v":
        img = rectify(fid, lo - 1, hi + 1, t0, t1, S).astype(np.float32)
        L = cv2.GaussianBlur(lum(img), (0, 0), smooth)
        g = np.gradient(L, axis=1) * pol
        g = g[:, int(S):-int(S)]
        idx = g.argmax(axis=1)
        rows = np.arange(g.shape[0])
    else:
        img = rectify(fid, t0, t1, lo - 1, hi + 1, S).astype(np.float32)
        L = cv2.GaussianBlur(lum(img), (0, 0), smooth)
        g = (np.gradient(L, axis=0) * pol).T
        g = g[:, int(S):-int(S)]
        idx = g.argmax(axis=1)
        rows = np.arange(g.shape[0])
    ok = (idx > 0) & (idx < g.shape[1] - 1)
    rows, idx = rows[ok], idx[ok]
    y0, y1, y2 = g[rows, idx - 1], g[rows, idx], g[rows, idx + 1]
    den = y0 - 2 * y1 + y2
    sub = np.where(den < 0, 0.5 * (y0 - y2) / np.where(den == 0, 1, den), 0.0)
    pos = lo + (idx + sub) / S
    t = t0 + rows / S
    strength = y1
    keep = strength > 0.35 * np.median(strength[strength > 0]) if (strength > 0).any() else np.ones_like(strength, bool)
    a, k, ninl, n, rms = robust_line(t[keep], pos[keep])
    return dict(alpha=a, k=k, inliers=ninl, n=int(keep.sum()), rms=rms)


if __name__ == "__main__":
    spec = json.load(open(sys.argv[1]))
    out = {}
    for name, e in spec.items():
        for fid in e.get("frames", ["f1", "f2"]):
            try:
                r = edge(fid, e["lo"], e["hi"], e["t0"], e["t1"], e["pol"], e["axis"])
            except Exception as ex:  # noqa
                print(name, fid, "failed", ex)
                continue
            mid = 0.5 * (e["t0"] + e["t1"])
            out[f"{name}:{fid}"] = r
            print(f"{name:26s} {fid} at mid {r['alpha'] + r['k'] * mid:8.3f}  slope {r['k']:+.4f}  "
                  f"inl {r['inliers']}/{r['n']} rms {r['rms']:.3f}")
    json.dump(out, open(sys.argv[2], "w"), indent=1)
