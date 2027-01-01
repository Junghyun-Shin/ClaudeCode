"""Light balance calibration against the reference frames.

Input: renders made with `render.py --view f1|f2 --groups 1 --split-lights 1`, i.e. one scene-linear pass per rig
light and per emitter, from the fitted camera of each reference frame. Because light transport is linear, any
balance of the lights is a weighted sum of those passes; this tool finds the weights whose display image matches
the reference frame in a set of matched patches (pipeline/metrology/patches.py), and prints the comparison.

Usage:
  python -m pipeline.scene.calib table f1=<f1.exr> f2=<f2.exr> [--w key_pool=1,led=0.3,...] [--contrast 1.2]
  python -m pipeline.scene.calib fit   f1=<f1.exr> f2=<f2.exr> [--free key_pool,wall_wash,...] [--w ...]
  python -m pipeline.scene.calib png   f2=<f2.exr> --out <file.png> [--w ...]
"""
import argparse

import cv2
import numpy as np

from ..common import display as D
from ..metrology import patches as P
from .render import passes, read_exr

CLASSES = ["key_pool", "fill_room", "wall_wash", "long_lamp", "led", "level", "sign", "label", "lamp"]
# rig lights that are one lamp with another (build.RIG): their passes are added to that lamp's
SAME_LAMP = {"key_frames": "key_pool", "wash_frames": "wall_wash"}


def load(path):
    """Return {class: HxWx3 scene-linear sum} and the noisy combined image."""
    ps = passes(read_exr(path))
    out = {}
    for name, img in ps.items():
        if not name.startswith("Combined_"):
            continue
        g = name[len("Combined_"):]
        if g.startswith("cal_"):
            c = SAME_LAMP.get(g[4:], g[4:])
        elif g.startswith("led_"):
            c = "led"
        elif g.startswith("level_"):
            c = "level"
        elif g.startswith("lamp_"):
            c = "lamp"
        elif g in ("sign", "label"):
            c = g
        else:
            continue            # room_key / room_fill are empty when the rig is split
        out[c] = out.get(c, 0.0) + img.astype(np.float64)
    noisy = ps.get("Noisy Image", ps.get("Combined"))
    return out, noisy


FILL = ("fill_room",)


KEY = ("key_pool",)


def compose(layers, w):
    """Weighted sum of the light classes. Besides one gain per class there are joint parameters: `fill` (gain
    of the fill lights), `key` (one more gain of `key_pool`, which holds `key_frames`: NOT of the whole emitter
    room.key, whose other lamps `wall_wash` and `long_lamp` have their own gains) and `keycol_r`, `keycol_b`,
    `fillcol_r`, `fillcol_b`, `washcol_r`, `washcol_b` (red and blue multipliers of the colour of the key pool /
    the fill / the wall wash, green fixed)."""
    img = None
    kc = np.array([w.get("keycol_r", 1.0), 1.0, w.get("keycol_b", 1.0)])
    fc = np.array([w.get("fillcol_r", 1.0), 1.0, w.get("fillcol_b", 1.0)])
    wc = np.array([w.get("washcol_r", 1.0), 1.0, w.get("washcol_b", 1.0)])
    for c, L in layers.items():
        k = w.get(c, 1.0)
        if c == "wall_wash":
            k = k * wc
        elif c in FILL:
            k = k * w.get("fill", 1.0) * fc
        elif c in KEY:
            k = k * w.get("key", 1.0) * kc
        img = L * k if img is None else img + L * k
    return img


OUTSET = 0.7
GLARE = ((2.0, 0.05), (12.0, 0.03))


def to_png(img, contrast=1.2, exposure=1.0, glare=None, width=2000.0):
    scale = img.shape[1] / width
    glare = GLARE if glare is None else glare
    return D.to_srgb8(img, dict(exposure=exposure, contrast=contrast, glare=[list(g) for g in glare],
                                outset_strength=OUTSET), plate_width=1920.0 * scale)


def patch_table(fid, png_rgb):
    """[(name, ref (code, Y), render (code, Y))] at the render's resolution."""
    ref = cv2.imread(P.R + ("ref1.png" if fid == "f1" else "ref2.png"))
    h, w = png_rgb.shape[:2]
    ref = cv2.resize(ref, (w, h), interpolation=cv2.INTER_AREA)
    ren = png_rgb[:, :, ::-1]
    cam = P.camera(fid)
    k = w / 2000.0
    rows = []
    for name, (x0, y0, x1, y1, z, mode) in P.REGIONS.items():
        uv = P.project(cam, [(x0, y0, z), (x1, y0, z), (x1, y1, z), (x0, y1, z)])
        if uv[:, 0].min() < 2 or uv[:, 0].max() > 1998 or uv[:, 1].min() < 110 or uv[:, 1].max() > 944:
            continue
        mask = np.zeros((h, w), np.uint8)
        cv2.fillConvexPoly(mask, np.round(uv * k).astype(np.int32), 255)
        m = mask > 0
        if m.sum() < 6:
            continue
        rows.append((name, P.stat(ref, m, mode), P.stat(ren, m, mode)))
    return rows


def print_table(fid, rows):
    print(f"== {fid}")
    print(f"{'region':24s} {'reference sRGB':>17s} {'Y':>7s}   {'render sRGB':>17s} {'Y':>7s} {'ratio':>6s}")
    for name, (ca, ya), (cb, yb) in rows:
        print(f"{name:24s} ({ca[0]:4.0f},{ca[1]:4.0f},{ca[2]:4.0f}) {ya:7.4f}   ({cb[0]:4.0f},{cb[1]:4.0f},{cb[2]:4.0f}) {yb:7.4f} "
              f"{yb / max(ya, 1e-6):6.2f}")


def parse_w(s):
    w = {}
    if s:
        for kv in s.split(","):
            k, v = kv.split("=")
            w[k] = float(v)
    return w


FIT_PATCHES = {  # patch -> weight in the fit
    "label text DAYS": 2.0, "label text SECONDS": 2.0, "cell paint HOURS low": 1.0, "cell paint SECONDS low": 1.0,
    "cell paint MIN side": 1.0, "rail 2": 0.5, "rail 3": 0.5, "sign letters": 1.5, "sign red": 0.7,
    "sign red right": 0.7, "panel 5 numeral": 1.0, "panel 1 numeral": 1.0, "panel 3 numeral": 1.5,
    "wall right near": 1.5, "wall left": 1.5, "wall low left": 1.0, "wall above unit": 1.0,
    "wall L 20-34": 2.0, "wall L 44-54": 1.5, "wall L -8-4": 1.0, "wall R 20-26": 1.5, "wall L 8-14": 1.0,
    "wall rims mid L": 0.7, "wall rims mid R": 0.7, "wall rims low L": 0.5,
    "led core SECONDS": 1.0, "led core DAYS": 1.0, "window dark DAYS": 0.5, "window dark SECONDS": 0.5,
    "panel 5 black": 0.5, "panel 2 black": 0.5,
}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("mode", choices=["table", "fit", "png", "contrib"])
    ap.add_argument("views", nargs="+")
    ap.add_argument("--w", default="")
    ap.add_argument("--free", default="key_pool,fill_room,wall_wash,keycol_r,keycol_b,fillcol_r,fillcol_b,washcol_r,"
                                       "washcol_b")
    ap.add_argument("--contrast", type=float, default=1.2)
    ap.add_argument("--exposure", type=float, default=1.0)
    ap.add_argument("--outset", type=float, default=0.7)
    ap.add_argument("--out", default="")
    ap.add_argument("--glare", default="", help="sigma:gain,... (pixels at a 1920 px wide plate)")
    a = ap.parse_args()
    global OUTSET, GLARE
    OUTSET = a.outset
    if a.glare:
        GLARE = tuple((float(u), float(v)) for u, v in (g.split(":") for g in a.glare.split(",")))
    w = parse_w(a.w)
    data = {}
    for v in a.views:
        fid, path = v.split("=")
        layers, noisy = load(path)
        tot = compose(layers, {})
        err = float(np.abs(tot - noisy).max()) if noisy is not None else float("nan")
        print(f"{fid}: classes {sorted(layers)}; max |sum of groups - noisy combined| = {err:.3g}")
        data[fid] = layers

    def tables(wts):
        return {fid: patch_table(fid, to_png(compose(L, wts), a.contrast, a.exposure)) for fid, L in data.items()}

    if a.mode == "contrib":
        # scene-linear luminance of every patch per light class at the given weights (plain means)
        lum = np.array([0.2627, 0.6780, 0.0593])
        for fid, layers in data.items():
            cam = P.camera(fid)
            h, wd = next(iter(layers.values())).shape[:2]
            k = wd / 2000.0
            cls = [c for c in CLASSES if c in layers]
            print(f"== {fid} scene-linear luminance per light (x1000)")
            print(f"{'region':24s} " + " ".join(f"{c[:9]:>9s}" for c in cls) + f" {'total':>9s}")
            for name, (x0, y0, x1, y1, z, mode) in P.REGIONS.items():
                uv = P.project(cam, [(x0, y0, z), (x1, y0, z), (x1, y1, z), (x0, y1, z)])
                if uv[:, 0].min() < 2 or uv[:, 0].max() > 1998 or uv[:, 1].min() < 110 or uv[:, 1].max() > 944:
                    continue
                mask = np.zeros((h, wd), np.uint8)
                cv2.fillConvexPoly(mask, np.round(uv * k).astype(np.int32), 255)
                m = mask > 0
                if m.sum() < 6:
                    continue
                vals = [float((layers[c][m] @ lum).mean()) * w.get(c, 1.0) * 1000.0 for c in cls]
                print(f"{name:24s} " + " ".join(f"{v:9.2f}" for v in vals) + f" {sum(vals):9.2f}")
        return
    if a.mode == "png":
        fid = next(iter(data))
        cv2.imwrite(a.out, to_png(compose(data[fid], w), a.contrast, a.exposure)[:, :, ::-1])
        return
    if a.mode == "fit":
        free = [c for c in a.free.split(",") if c]

        def resid(x):
            wts = dict(w)
            for c, lx in zip(free, x):
                wts[c] = w.get(c, 1.0) * float(np.exp(lx))
            r = []
            for fid, rows in tables(wts).items():
                for name, (ca, ya), (cb, yb) in rows:
                    if name in FIT_PATCHES:
                        # per channel in display-linear, so that the colour of the light counts too
                        la, lb = P.lin(np.asarray(ca)), P.lin(np.asarray(cb))
                        r += list(FIT_PATCHES[name] * np.log((lb + 0.002) / (la + 0.002)))
            return np.array(r)

        from scipy.optimize import minimize

        def cost(x):
            r = resid(x)
            return float(np.mean(r ** 2))

        # the patch statistics are percentiles, so the cost is not smooth: use a derivative-free search,
        # started from the best common scale
        best = min((cost(np.full(len(free), g)), g) for g in np.linspace(-5.0, 3.0, 33))
        res = minimize(cost, np.full(len(free), best[1]), method="Powell",
                       options=dict(xtol=0.02, ftol=1e-4, maxfev=1500))
        for c, lx in zip(free, res.x):
            w[c] = w.get(c, 1.0) * float(np.exp(lx))
        print("fitted weights:", ",".join(f"{c}={w[c]:.4g}" for c in free), f"  rms log error {np.sqrt(res.fun):.3f}",
              f"({res.nfev} evaluations)")
    for fid, rows in tables(w).items():
        print_table(fid, rows)


if __name__ == "__main__":
    main()
