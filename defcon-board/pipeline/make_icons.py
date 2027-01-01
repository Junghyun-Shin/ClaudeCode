"""Home screen and tab icons of the page: the lit number panel of the first-run state.

They are cut from one render of the front view at 36 pixels per board unit, a square of 19 units round the
middle of the panel of level 3 (pipeline/common/layout.py):

    python -m pipeline.scene.render --view front --res 4320x2700 --samples 256 --state 03002234:3 --denoise 1 \\
        --crop 1814,1591,2498,2275 --out /some/dir/panel3
    python -m pipeline.make_icons /some/dir/panel3.png app/icons

The maskable icon is the whole square, so the digit lies inside the circle that a launcher may cut out (its
corners 0.37 of the width from the middle; the safe circle has a radius of 0.40). The other icons are the
middle 16 units, which shows the panel with its frame.
"""
import os
import sys

import cv2

SIDE, INNER = 684, 576                       # pixels of the render: 19 and 16 board units at 36 px per unit
ICONS = (("icon-maskable-512.png", SIDE, 512), ("icon-512.png", INNER, 512), ("icon-192.png", INNER, 192),
         ("apple-touch-icon.png", INNER, 180))


def main(src, out):
    im = cv2.imread(src, cv2.IMREAD_COLOR)
    if im is None or im.shape[:2] != (SIDE, SIDE):
        sys.exit(f"{src}: expected a picture of {SIDE} x {SIDE} pixels")
    os.makedirs(out, exist_ok=True)
    for name, cut, size in ICONS:
        o = (SIDE - cut) // 2
        icon = cv2.resize(im[o:o + cut, o:o + cut], (size, size), interpolation=cv2.INTER_AREA)
        cv2.imwrite(os.path.join(out, name), icon, [cv2.IMWRITE_PNG_COMPRESSION, 9])
        print(f"{name}: {size} x {size}, {os.path.getsize(os.path.join(out, name))} bytes")


if __name__ == "__main__":
    main(*sys.argv[1:3])
