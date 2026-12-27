"""Recover focal length, row/column pitch ratio and camera pose per frame from the LED-plane homography.

Assumes square pixels, zero skew, principal point at the picture centre, and (measured, see edges.py)
that lattice columns are perpendicular to lattice rows in the real object.
"""
import json
import os

import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))  # the defcon-board folder
W = ROOT + "/ref/work/"
J = json.load(open(W + "led_homography.json"))


def solve(H, cx, cy):
    T = np.array([[1, 0, -cx], [0, 1, -cy], [0, 0, 1.0]])
    Hc = T @ H
    h1, h2, h3 = Hc[:, 0], Hc[:, 1], Hc[:, 2]
    f2 = -(h1[0] * h2[0] + h1[1] * h2[1]) / (h1[2] * h2[2])
    if f2 <= 0:
        return None
    f = np.sqrt(f2)
    Ki = np.diag([1 / f, 1 / f, 1.0])
    r1, r2, t = Ki @ h1, Ki @ h2, Ki @ h3
    py = np.linalg.norm(r2) / np.linalg.norm(r1)
    lam = 1 / np.linalg.norm(r1)
    r1n, r2n = r1 * lam, r2 / np.linalg.norm(r2)
    t = t * lam
    if t[2] < 0:
        r1n, r2n, t = -r1n, -r2n, -t
    r3 = np.cross(r1n, r2n)
    R = np.c_[r1n, r2n, r3]
    C = -R.T @ t  # camera centre in plane coordinates (X right, Y down, Z = cross -> into the wall)
    return dict(f=float(f), py=float(py), R=R.tolist(), t=t.tolist(), C=C.tolist())


for i, fid in enumerate(("f1", "f2")):
    H = np.array(J["H"][i])
    print("==", fid)
    for (cx, cy) in [(1000, 527), (1000, 500), (1000, 555), (960, 527), (1040, 527)]:
        s = solve(H, cx, cy)
        if s is None:
            print(f" pp ({cx},{cy}): no solution")
            continue
        hfov = 2 * np.degrees(np.arctan(1000 / s["f"]))
        C = np.array(s["C"])
        print(f" pp ({cx},{cy}): f = {s['f']:.0f} px (hfov {hfov:.1f} deg), py = {s['py']:.4f}, "
              f"camera at X={C[0]:.1f} Y={C[1]:.1f} Z={C[2]:.1f} pitches")
    json.dump(solve(H, 1000, 527), open(W + f"camera_{fid}.json", "w"), indent=1)
