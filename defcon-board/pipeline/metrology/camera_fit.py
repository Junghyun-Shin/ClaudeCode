"""Pinhole camera fit per frame to the LED dots with the metric lattice (equal row / column pitch, upright).

Board coordinates: X right, Y down, Z into the wall, unit = LED pitch, origin = top-left dot of the first digit.
"""
import json
import os

import numpy as np
from scipy.optimize import least_squares
from scipy.spatial.transform import Rotation as Rot

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))  # the defcon-board folder
W = ROOT + "/ref/work/"
J = json.load(open(W + "led_homography.json"))
DD, DM = J["dd"], J["dm"]
CX, CY = 1000.0, 527.0


def load(fid):
    recs = json.load(open(W + f"{fid}_lattice.json"))
    P, xy = [], []
    for r in recs:
        k = r["digit_index"]
        P.append([(k // 2) * DM + (k % 2) * DD + r["col"], r["row"], 0.0])
        xy.append([r["x"], r["y"]])
    return np.array(P), np.array(xy)


def project(p, P):
    f, rv, t = p[0], p[1:4], p[4:7]
    Xc = Rot.from_rotvec(rv).apply(P) + t
    return np.c_[f * Xc[:, 0] / Xc[:, 2] + CX, f * Xc[:, 1] / Xc[:, 2] + CY]


def fit(fid, f_fixed=None):
    P, xy = load(fid)
    init = json.load(open(W + f"camera_{fid}.json"))
    R0 = np.array(init["R"])
    # re-orthonormalise
    U, _, Vt = np.linalg.svd(R0)
    R0 = U @ Vt
    p0 = np.r_[init["f"], Rot.from_matrix(R0).as_rotvec(), init["t"]]

    def res(p):
        if f_fixed is not None:
            p = np.r_[f_fixed, p[1:]]
        return (project(p, P) - xy).ravel()

    r = least_squares(res, p0, method="lm", xtol=1e-13, ftol=1e-13)
    p = r.x.copy()
    if f_fixed is not None:
        p[0] = f_fixed
    rr = res(p).reshape(-1, 2)
    rms = float(np.sqrt((rr ** 2).sum(1).mean()))
    Rm = Rot.from_rotvec(p[1:4]).as_matrix()
    C = -Rm.T @ p[4:7]
    return p, rms, C


if __name__ == "__main__":
    out = {}
    for fid in ("f1", "f2"):
        p, rms, C = fit(fid)
        print(f"{fid}: f = {p[0]:.0f} px, rms {rms:.3f} px, camera centre X={C[0]:.1f} Y={C[1]:.1f} Z={C[2]:.1f}, "
              f"dist {np.linalg.norm(C - np.array([33, 3, 0])):.1f}")
        out[fid] = dict(f=float(p[0]), rvec=p[1:4].tolist(), t=p[4:7].tolist(), C=C.tolist(), rms=rms, cx=CX, cy=CY)
        for ff in (0.5, 0.7, 0.85, 1.0, 1.2, 1.5, 2.0, 3.0):
            p2, rms2, C2 = fit(fid, f_fixed=p[0] * ff)
            d = C2 - np.array([33, 3, 0])
            print(f"   f x{ff:<4} = {p[0]*ff:7.0f}: rms {rms2:.3f}  C=({C2[0]:.1f},{C2[1]:.1f},{C2[2]:.1f})  "
                  f"dir az {np.degrees(np.arctan2(d[0], -d[2])):.1f} el {np.degrees(np.arctan2(d[1], np.hypot(d[0], d[2]))):.1f}")
    json.dump(out, open(W + "cameras.json", "w"), indent=1)
