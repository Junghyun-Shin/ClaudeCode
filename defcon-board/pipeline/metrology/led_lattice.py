"""Detect LED dots per display window and assign each dot to its (digit, column, row) lattice position.

Each digit is a 4 x 7 dot lattice in a 7-segment arrangement. Corner / junction dots are lit when
either adjacent segment is lit. The displayed values are known for both reference frames, so the set
of lit positions is known and is used to lock the lattice assignment.

Usage: led_lattice.py <frame.png> <frame_id> <out_prefix>
"""
import itertools
import json
import sys

import cv2
import numpy as np
from scipy import ndimage as ndi

SEG = {  # segments lit for each numeral
    0: "abcdef", 1: "bc", 2: "abged", 3: "abgcd", 4: "fgbc",
    5: "afgcd", 6: "afgedc", 7: "abc", 8: "abcdefg", 9: "abcdfg",
}
SEG_DOTS = {  # (col, row) positions owned by each segment, including its end junctions
    "a": [(c, 0) for c in range(4)],
    "g": [(c, 3) for c in range(4)],
    "d": [(c, 6) for c in range(4)],
    "f": [(0, r) for r in range(0, 4)],
    "e": [(0, r) for r in range(3, 7)],
    "b": [(3, r) for r in range(0, 4)],
    "c": [(3, r) for r in range(3, 7)],
}


def lit_positions(n):
    s = set()
    for seg in SEG[n]:
        s.update(SEG_DOTS[seg])
    return s


FRAMES = {
    "f1": dict(values=[0, 3, 0, 0, 2, 2, 3, 4],
               rois=[(652, 272, 842, 398), (892, 345, 1060, 466), (1130, 415, 1308, 538), (1370, 488, 1540, 612)]),
    "f2": dict(values=[0, 3, 0, 0, 1, 4, 1, 2],
               rois=[(440, 325, 586, 440), (610, 338, 812, 467), (830, 352, 1066, 502), (1099, 378, 1351, 545)]),
}


def log_peaks(red, roi, sigma, thr_rel=0.22):
    x0, y0, x1, y1 = roi
    pad = int(4 * sigma) + 2
    sub = red[y0 - pad:y1 + pad, x0 - pad:x1 + pad]
    resp = -(sigma ** 2) * ndi.gaussian_laplace(sub, sigma)
    size = max(3, int(round(sigma * 1.6)) * 2 + 1)
    mx = ndi.maximum_filter(resp, size=size)
    thr = thr_rel * resp.max()
    pk = np.argwhere((resp == mx) & (resp > thr))
    pts = []
    for y, x in pk:
        if not (pad <= y < sub.shape[0] - pad and pad <= x < sub.shape[1] - pad):
            continue
        # quadratic sub-pixel refinement
        dx = dy = 0.0
        if 1 <= x < resp.shape[1] - 1 and 1 <= y < resp.shape[0] - 1:
            cxx = resp[y, x - 1] - 2 * resp[y, x] + resp[y, x + 1]
            cyy = resp[y - 1, x] - 2 * resp[y, x] + resp[y + 1, x]
            if cxx < 0:
                dx = float(np.clip(-0.5 * (resp[y, x + 1] - resp[y, x - 1]) / cxx, -0.5, 0.5))
            if cyy < 0:
                dy = float(np.clip(-0.5 * (resp[y + 1, x] - resp[y - 1, x]) / cyy, -0.5, 0.5))
        pts.append((x + dx + x0 - pad, y + dy + y0 - pad, float(resp[y, x])))
    return np.array(pts) if pts else np.zeros((0, 3))


def lattice_vectors(P):
    """Estimate the two lattice step vectors (u ~ along a row, v ~ down a column) from neighbour offsets."""
    d = P[None, :, :2] - P[:, None, :2]
    dist = np.hypot(d[..., 0], d[..., 1])
    np.fill_diagonal(dist, np.inf)
    nn = np.median(dist.min(axis=1))
    sel = dist < 1.55 * nn
    v = d[sel]
    v = np.where((v[:, 0:1] < 0), -v, v)  # fold to x >= 0
    ang = np.arctan2(v[:, 1], v[:, 0])  # in (-pi/2, pi/2]
    # split by angle: row steps near 0, column steps near +-pi/2. Use 2-means on doubled angle.
    z = np.c_[np.cos(2 * ang), np.sin(2 * ang)]
    c = np.array([[1.0, 0.0], [-1.0, 0.0]])
    for _ in range(20):
        lab = np.argmin(((z[:, None, :] - c[None]) ** 2).sum(-1), axis=1)
        for k in range(2):
            if (lab == k).any():
                c[k] = z[lab == k].mean(0)
    u = np.median(v[lab == 0], axis=0)
    w = v[lab == 1]
    w = np.where(w[:, 1:2] < 0, -w, w)  # fold to y >= 0 (down)
    vv = np.median(w, axis=0)
    return u, vv, nn


def assign(P, values):
    u, v, nn = lattice_vectors(P)
    M = np.c_[u, v]  # columns
    ab = np.linalg.solve(M, (P[:, :2] - P[:, :2].mean(0)).T).T
    order = np.argsort(ab[:, 0])
    gaps = np.diff(ab[order, 0])
    gi = int(np.argmax(gaps))
    left = order[:gi + 1]
    right = order[gi + 1:]
    recs = []
    quality = 0
    for di, idx in enumerate([left, right]):
        want = lit_positions(values[di])
        Q = P[idx]
        best = None
        for ref in range(len(Q)):
            abq = np.linalg.solve(M, (Q[:, :2] - Q[ref, :2]).T).T
            ij = np.rint(abq).astype(int)
            for (c0, r0) in want:
                cand = {(int(i + c0), int(j + r0)) for i, j in ij}
                hit = len(cand & want)
                extra = len(cand - want)
                score = hit - 2 * extra
                if best is None or score > best[0]:
                    best = (score, ref, c0, r0, ij + np.array([c0, r0]))
            # one reference is enough when the lattice is clean, but keep searching a few
            if best and best[0] == len(want):
                break
        score, ref, c0, r0, ij = best
        quality += score - len(want)
        for k, (c, r) in enumerate(ij):
            if (int(c), int(r)) in want:
                recs.append(dict(digit=di, col=int(c), row=int(r), x=float(Q[k, 0]), y=float(Q[k, 1]), w=float(Q[k, 2])))
    # remove duplicate assignments (keep the strongest)
    uniq = {}
    for r in recs:
        key = (r["digit"], r["col"], r["row"])
        if key not in uniq or uniq[key]["w"] < r["w"]:
            uniq[key] = r
    recs = list(uniq.values())
    nwant = sum(len(lit_positions(v_)) for v_ in values)
    return recs, nwant, u, v


def main():
    path, fid, prefix = sys.argv[1:4]
    cfg = FRAMES[fid]
    bgr = cv2.imread(path, cv2.IMREAD_COLOR).astype(np.float32)
    red = bgr[..., 2] - np.maximum(bgr[..., 1], bgr[..., 0])
    all_recs = []
    vis = bgr.copy()
    for wi, roi in enumerate(cfg["rois"]):
        vals = cfg["values"][2 * wi:2 * wi + 2]
        best = None
        for sigma in (1.6, 2.0, 2.4, 2.8, 3.2, 3.6):
            for thr_rel in (0.15, 0.22, 0.3):
                P = log_peaks(red, roi, sigma, thr_rel)
                if len(P) < 8:
                    continue
                try:
                    recs, nwant, u, v = assign(P, vals)
                except Exception as e:  # noqa
                    continue
                miss = nwant - len(recs)
                key = (miss, abs(len(P) - nwant))
                if best is None or key < best[0]:
                    best = (key, sigma, thr_rel, recs, nwant, u, v, len(P))
        key, sigma, thr_rel, recs, nwant, u, v, npk = best
        print(f"window {wi} values {vals}: sigma {sigma} thr {thr_rel} peaks {npk} assigned {len(recs)}/{nwant} "
              f"u=({u[0]:.2f},{u[1]:.2f}) v=({v[0]:.2f},{v[1]:.2f})")
        for r in recs:
            r["window"] = wi
            r["digit_index"] = 2 * wi + r["digit"]
        all_recs += recs
    json.dump(all_recs, open(prefix + "_lattice.json", "w"), indent=1)
    # overlay
    xs = np.array([r["x"] for r in all_recs]); ys = np.array([r["y"] for r in all_recs])
    pad, k = 30, 3
    x0, x1 = int(xs.min()) - pad, int(xs.max()) + pad
    y0, y1 = int(ys.min()) - pad, int(ys.max()) + pad
    crop = cv2.resize(vis[y0:y1, x0:x1].astype(np.uint8), None, fx=k, fy=k, interpolation=cv2.INTER_CUBIC)
    for r in all_recs:
        cx, cy = int(round((r["x"] - x0 + 0.5) * k)), int(round((r["y"] - y0 + 0.5) * k))
        col = (0, 255, 0) if r["digit"] == 0 else (255, 255, 0)
        cv2.circle(crop, (cx, cy), 4, col, 1)
        cv2.putText(crop, f"{r['col']}{r['row']}", (cx + 4, cy - 3), cv2.FONT_HERSHEY_PLAIN, 0.7, (255, 255, 255), 1)
    cv2.imwrite(prefix + "_lattice_overlay.png", crop)
    print("total", len(all_recs), "overlay", crop.shape, "origin", x0, y0)


if __name__ == "__main__":
    main()
