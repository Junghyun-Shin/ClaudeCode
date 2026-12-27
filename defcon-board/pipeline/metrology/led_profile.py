"""Radial profile of the lit LED dots, in a reference frame and in a render from the fitted camera of that frame.

For every LED that is lit in the given state, the image is sampled on circles around the LED centre in board
coordinates (so perspective is taken out), in display-linear RGB. The mean over all LEDs is the profile.

Usage:
  led_profile.py <fid> <digits> ref
  led_profile.py <fid> <digits> <split.exr> [--w key_pool=2,led=0.2 --psf 0.8 --crop x0,y0 --contrast 1.2]

The EXR is a split-light render (render.py --groups 1 --split-lights 1) at the reference resolution (2000 px
wide), optionally cropped (give the crop origin); --w are light weights as in pipeline/scene/calib.py. `--psf` is a Gaussian blur (sigma in pixels) applied in scene-linear before the display transform,
standing in for the softness of the film frame.
"""
import argparse
import os
import sys

import cv2
import numpy as np
from scipy import ndimage as ndi

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))  # the defcon-board folder
sys.path.insert(0, ROOT)
from pipeline.common import display as D  # noqa: E402
from pipeline.common import layout as L  # noqa: E402
from pipeline.metrology import patches as P  # noqa: E402

RADII = np.arange(0.0, 0.951, 0.05)
NPHI = 24


def lit_leds(digits):
    out = []
    for k, ch in enumerate(digits):
        if ch == "-":
            continue
        segs = L.SEGMENTS[int(ch)]
        groups = list(segs) + [j for j, adj in L.JUNCTIONS.items() if any(a in segs for a in adj)]
        for g in groups:
            for (c, r) in L.GROUP_DOTS[g]:
                out.append((L.digit_x(k) + c, float(r), k))
    return out


def sample(img, uv):
    """Bilinear sample of HxWx3 float image at pixel coordinates uv (N,2) (pixel centres at integers + 0.5)."""
    m = [ndi.map_coordinates(img[..., c], [uv[:, 1] - 0.5, uv[:, 0] - 0.5], order=1, mode="nearest") for c in range(3)]
    return np.stack(m, -1)


def profiles(img, cam, leds, origin=(0.0, 0.0), refine=True):
    """Mean radial profile (len(RADII), 3) and per-LED peak values."""
    phi = np.linspace(0, 2 * np.pi, NPHI, endpoint=False)
    prof = np.zeros((len(RADII), 3))
    peaks = []
    n = 0
    for (x, y, k) in leds:
        cx, cy = x, y
        if refine:
            # centroid of the red excess within +-0.3 units
            gx, gy = np.meshgrid(np.linspace(-0.3, 0.3, 13), np.linspace(-0.3, 0.3, 13))
            pts = np.c_[x + gx.ravel(), y + gy.ravel(), np.zeros(gx.size)]
            uv = P.project(cam, pts) - np.array(origin)
            v = sample(img, uv)
            w = np.clip(v[:, 0] - v[:, 0].min(), 0, None) ** 2
            if w.sum() > 0:
                cx = x + float((w * gx.ravel()).sum() / w.sum())
                cy = y + float((w * gy.ravel()).sum() / w.sum())
        ok = True
        rows = []
        for r in RADII:
            pts = np.c_[cx + r * np.cos(phi), cy + r * np.sin(phi), np.zeros(NPHI)]
            uv = P.project(cam, pts) - np.array(origin)
            if uv.min() < 1 or uv[:, 0].max() > img.shape[1] - 2 or uv[:, 1].max() > img.shape[0] - 2:
                ok = False
                break
            rows.append(sample(img, uv).mean(0))
        if not ok:
            continue
        rows = np.array(rows)
        prof += rows
        peaks.append(rows[0])
        n += 1
    return prof / max(n, 1), np.array(peaks), n


def lin(v):
    v = v.astype(np.float64) / 255.0
    return np.where(v <= 0.04045, v / 12.92, ((v + 0.055) / 1.055) ** 2.4)


def load_ref(fid):
    bgr = cv2.imread(P.R + ("ref1.png" if fid == "f1" else "ref2.png"))
    return lin(bgr[:, :, ::-1])


def load_render(exr, weights, psf, contrast, outset, glare):
    """Display-linear image of a split-light render (`render.py --groups 1 --split-lights 1`) at the given
    light weights (see pipeline/scene/calib.py)."""
    from pipeline.scene import calib
    layers, _ = calib.load(exr)
    x = calib.compose(layers, weights)
    if psf > 0:
        x = ndi.gaussian_filter(x, sigma=(psf, psf, 0), mode="nearest")
    return D.display_transform(x, dict(contrast=contrast, outset_strength=outset, glare=glare), "srgb", 1.0,
                               plate_width=1920.0)


def describe(name, prof, peaks, n):
    y = prof @ P.LUM
    half = y[0] / 2
    fw = np.interp(half, y[::-1], RADII[::-1]) * 2 if (y < half).any() else float("nan")
    flux = float(np.trapezoid(prof[:, 0] * 2 * np.pi * RADII, RADII))
    print(f"{name}: {n} LEDs; centre RGB ({prof[0, 0]:.3f}, {prof[0, 1]:.3f}, {prof[0, 2]:.3f}); FWHM {fw:.2f} units; "
          f"R flux within r<0.95: {flux:.3f}; peak R spread (p10..p90) {np.percentile(peaks[:, 0], 10):.3f}..{np.percentile(peaks[:, 0], 90):.3f}")
    return flux


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("fid")
    ap.add_argument("digits")
    ap.add_argument("src", nargs="+")
    ap.add_argument("--w", default="")
    ap.add_argument("--psf", type=float, default=0.0)
    ap.add_argument("--crop", default="0,0")
    ap.add_argument("--contrast", type=float, default=1.2)
    ap.add_argument("--outset", type=float, default=0.7)
    ap.add_argument("--glare", default="2.0:0.05,12.0:0.03")
    ap.add_argument("--digits-only", default="", help="restrict to these digit indices, e.g. 6,7")
    a = ap.parse_args()
    cam = P.camera(a.fid)
    leds = lit_leds(a.digits)
    if a.digits_only:
        keep = {int(v) for v in a.digits_only.split(",")}
        leds = [l for l in leds if l[2] in keep]
    ref = load_ref(a.fid)
    pr, pk, n = profiles(ref, cam, leds)
    describe("reference", pr, pk, n)
    out = [("ref", pr)]
    if a.src[0] != "ref":
        glare = [[float(u), float(v)] for u, v in (g.split(":") for g in a.glare.split(","))] if a.glare else []
        from pipeline.scene.calib import parse_w
        img = load_render(a.src[0], parse_w(a.w), a.psf, a.contrast, a.outset, glare)
        ox, oy = (float(v) for v in a.crop.split(","))
        pq, qk, m = profiles(img, cam, leds, origin=(ox, oy))
        describe("render   ", pq, qk, m)
        out.append(("ren", pq))
    print("   r   " + "   ".join(f"{nm}:   R      G      B  " for nm, _ in out))
    for i, r in enumerate(RADII):
        print(f"{r:5.2f}  " + "   ".join(f"     {p[i, 0]:.3f}  {p[i, 1]:.3f}  {p[i, 2]:.3f}" for _, p in out))


if __name__ == "__main__":
    main()
