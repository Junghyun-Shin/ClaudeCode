"""Report scene-linear values of named board regions in a front-view render (EXR from render.py).
Usage: python -m pipeline.scene.probe <render.exr>"""
import sys

import numpy as np

from ..common import layout as L
from .render import passes, read_exr


def region(img, x0, y0, x1, y1):
    h, w = img.shape[:2]
    ppu = w / L.PLATE_W_UNITS
    ox, oy = w / 2 - L.PLATE_CX * ppu, h / 2 - L.PLATE_CY * ppu
    a = img[int(round(oy + y0 * ppu)):int(round(oy + y1 * ppu)), int(round(ox + x0 * ppu)):int(round(ox + x1 * ppu))]
    return a.reshape(-1, 3)


def main():
    ps = passes(read_exr(sys.argv[1]))
    img = ps["Combined"]
    lum = np.array([0.2627, 0.6780, 0.0593])
    R = {
        "label text (max 2%)": (61.14 - 8, -5.9, 61.14 + 8, -2.6, "hi"),
        "label plate (min 20%)": (61.14 - 8, -6.3, 61.14 + 8, -2.2, "lo"),
        "cell paint": (15.0, 7.6, 31.0, 9.0, "mean"),
        "rail": (13.75, -1.0, 14.2, 6.0, "mean"),
        "lip": (0.0, 9.5, 60.0, 9.9, "mean"),
        "wall right": (75.0, -8.0, 90.0, 14.0, "mean"),
        "wall left": (-25.0, -8.0, -8.0, 14.0, "mean"),
        "wall low": (-25.0, 22.0, -3.0, 38.0, "mean"),
        "shadow under unit": (20.0, 10.6, 45.0, 12.6, "mean"),
        "sign red": (17.4, 13.9, 19.0, 19.0, "mean"),
        "sign letters (max 5%)": (19.2, 14.2, 46.8, 18.7, "hi5"),
        "panel 3 numeral (max 5%)": (26.3, 24.3, 39.4, 37.4, "hi5"),
        "panel 5 numeral (max 5%)": (-0.5, 24.3, 12.6, 37.4, "hi5"),
        "panel 5 black (min 30%)": (-0.5 + 0.6, 24.9, 12.0, 36.8, "lo30"),
        "olive frame": (26.3, 24.32, 39.4, 24.7, "mean"),
        "led window (max 0.5%)": (-2.0, -1.2, 11.5, 6.8, "hi05"),
        "window dark (min 30%)": (-2.0, -1.2, 11.5, 6.8, "lo30"),
    }
    for name, (x0, y0, x1, y1, mode) in R.items():
        a = region(img, x0, y0, x1, y1)
        y = a @ lum
        if mode == "mean":
            sel = np.ones(len(y), bool)
        elif mode.startswith("hi"):
            q = {"hi": 98, "hi5": 95, "hi05": 99.5}[mode]
            sel = y >= np.percentile(y, q)
        else:
            q = {"lo": 20, "lo30": 30}[mode]
            sel = y <= np.percentile(y, q)
        m = a[sel].mean(0)
        print(f"{name:28s} Y={float(m @ lum):8.4f}  rgb=({m[0]:.4f}, {m[1]:.4f}, {m[2]:.4f})")


if __name__ == "__main__":
    main()
