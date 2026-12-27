"""Fit one homography per frame from canonical LED-lattice coordinates to the image.

Canonical coordinates: a = column index (+ digit / module offsets), b = row index. Shared unknowns:
dd = offset between the two digits of a window, dm = offset between windows (both in column pitches).
Variants test how regular the layout really is (free per-digit origins).
"""
import json
import os
import sys

import numpy as np
from scipy.optimize import least_squares

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))  # the defcon-board folder
W = ROOT + "/ref/work/"


def load(fid):
    recs = json.load(open(W + f"{fid}_lattice.json"))
    d = np.array([[r["digit_index"], r["col"], r["row"], r["x"], r["y"]] for r in recs], float)
    return d


def proj(H, ab):
    p = np.c_[ab, np.ones(len(ab))] @ H.T
    return p[:, :2] / p[:, 2:3]


def dlt(ab, xy):
    A = []
    for (a, b), (x, y) in zip(ab, xy):
        A.append([a, b, 1, 0, 0, 0, -x * a, -x * b, -x])
        A.append([0, 0, 0, a, b, 1, -y * a, -y * b, -y])
    _, _, vt = np.linalg.svd(np.array(A))
    H = vt[-1].reshape(3, 3)
    return H / H[2, 2]


def canon(d, origins):
    k = d[:, 0].astype(int)
    return np.c_[origins[k, 0] + d[:, 1], origins[k, 1] + d[:, 2]]


def origins_regular(dd, dm):
    o = np.zeros((8, 2))
    for k in range(8):
        o[k, 0] = (k // 2) * dm + (k % 2) * dd
    return o


def fit(data, mode):
    """mode: 'regular' (dd, dm shared), 'free' (each digit has a free origin, digit 0 fixed)."""
    def unpack(p):
        Hs = [np.append(p[i * 8:(i + 1) * 8], 1.0).reshape(3, 3) for i in range(len(data))]
        g = p[len(data) * 8:]
        if mode == "regular":
            o = origins_regular(g[0], g[1])
        else:
            o = np.zeros((8, 2))
            o[1:, 0] = g[:7]
            o[1:, 1] = g[7:14]
        return Hs, o

    def res(p):
        Hs, o = unpack(p)
        out = []
        for H, d in zip(Hs, data):
            out.append((proj(H, canon(d, o)) - d[:, 3:5]).ravel())
        return np.concatenate(out)

    o0 = origins_regular(5.6, 14.5)
    p0 = []
    for d in data:
        p0 += list(dlt(canon(d, o0), d[:, 3:5]).ravel()[:8])
    if mode == "regular":
        p0 += [5.6, 14.5]
    else:
        p0 += list(o0[1:, 0]) + [0.0] * 7
    r = least_squares(res, np.array(p0), method="lm", xtol=1e-12, ftol=1e-12)
    Hs, o = unpack(r.x)
    rr = res(r.x).reshape(-1, 2)
    rms = np.sqrt((rr ** 2).sum(1).mean())
    return Hs, o, rms, rr, r


if __name__ == "__main__":
    data = [load("f1"), load("f2")]
    for mode in ("regular", "free"):
        Hs, o, rms, rr, r = fit(data, mode)
        n1 = len(data[0])
        print(f"== mode {mode}: rms reprojection {rms:.3f} px (f1 {np.sqrt((rr[:n1]**2).sum(1).mean()):.3f}, "
              f"f2 {np.sqrt((rr[n1:]**2).sum(1).mean()):.3f}), max {np.abs(rr).max():.2f}")
        print("origins a:", np.round(o[:, 0], 3))
        print("origins b:", np.round(o[:, 1], 3))
        if mode == "regular":
            print("dd, dm =", r.x[-2:])
            np.save(W + "H_regular.npy", np.array(Hs))
            json.dump(dict(dd=float(r.x[-2]), dm=float(r.x[-1]), H=[H.tolist() for H in Hs], rms=float(rms)),
                      open(W + "led_homography.json", "w"), indent=1)
        else:
            da = np.diff(o[:, 0])
            print("digit steps:", np.round(da, 3))
    # single-frame fits to see whether each frame alone agrees on dd, dm
    for i, fid in enumerate(("f1", "f2")):
        Hs, o, rms, rr, r = fit([data[i]], "regular")
        print(f"single {fid}: dd, dm = {r.x[-2]:.3f}, {r.x[-1]:.3f} rms {rms:.3f}")
        Hs, o, rms, rr, r = fit([data[i]], "free")
        print(f"single {fid} free: origins a {np.round(o[:,0],3)} b {np.round(o[:,1],3)} rms {rms:.3f}")
