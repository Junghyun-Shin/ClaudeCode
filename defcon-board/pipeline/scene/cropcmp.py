"""Side-by-side of a reference frame crop and a split-light render of the same crop (full reference resolution).

Usage: python -m pipeline.scene.cropcmp <fid> <crop.exr> <x0,y0> <out.png> [--w key_pool=1,...] [--zoom 2]
           [--psf 0] [--contrast 1.2] [--exposure 1]
The EXR must have been rendered with `render.py --view <fid> --res 2000x1054 --crop x0,y0,x1,y1 --groups 1
--split-lights 1`. Top: reference, bottom: render.
"""
import argparse

import cv2
import numpy as np
from scipy import ndimage as ndi

from ..common import display as D
from ..metrology import patches as P
from . import calib


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("fid")
    ap.add_argument("exr")
    ap.add_argument("origin")
    ap.add_argument("out")
    ap.add_argument("--w", default="")
    ap.add_argument("--zoom", type=float, default=2.0)
    ap.add_argument("--psf", type=float, default=0.0)
    ap.add_argument("--contrast", type=float, default=1.2)
    ap.add_argument("--exposure", type=float, default=1.0)
    ap.add_argument("--glare", default="2.0:0.05,12.0:0.03")
    ap.add_argument("--side", type=int, default=0, help="1: left/right instead of top/bottom")
    a = ap.parse_args()
    layers, _ = calib.load(a.exr)
    x = calib.compose(layers, calib.parse_w(a.w))
    if a.psf > 0:
        x = ndi.gaussian_filter(x, sigma=(a.psf, a.psf, 0), mode="nearest")
    glare = [[float(u), float(v)] for u, v in (g.split(":") for g in a.glare.split(","))] if a.glare else []
    png = D.to_srgb8(x, dict(exposure=a.exposure, contrast=a.contrast, glare=glare, outset_strength=0.7),
                     plate_width=1920.0)[:, :, ::-1]
    ox, oy = (int(float(v)) for v in a.origin.split(","))
    h, w = png.shape[:2]
    ref = cv2.imread(P.R + ("ref1.png" if a.fid == "f1" else "ref2.png"))[oy:oy + h, ox:ox + w]
    both = np.concatenate([ref, png], 1 if a.side else 0)
    if a.zoom != 1:
        both = cv2.resize(both, None, fx=a.zoom, fy=a.zoom, interpolation=cv2.INTER_CUBIC if a.zoom > 1 else cv2.INTER_AREA)
    cv2.imwrite(a.out, both)
    print(both.shape)


if __name__ == "__main__":
    main()
