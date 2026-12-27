"""Contact sheet: rectified reference labels vs candidate open fonts at the same cap height."""
import os
import sys

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))  # the defcon-board folder
sys.path.insert(0, ROOT + "/pipeline/metrology")
from rectify import rectify  # noqa: E402

FONTS = ROOT + "/pipeline/assets/fonts/"
S = 44


def ref_label(fid, a0, a1):
    img = rectify(fid, a0, a1, -6.6, -1.9, S)
    return cv2.cvtColor(img, cv2.COLOR_BGR2RGB)


def render(text, font_file, cap_px, width):
    # find the font size that gives the requested cap height
    size = 100
    f = ImageFont.truetype(font_file, size)
    bb = f.getbbox("H")
    size = int(round(size * cap_px / (bb[3] - bb[1])))
    f = ImageFont.truetype(font_file, size)
    im = Image.new("RGB", (width, int(cap_px * 1.42)), (8, 8, 8))
    d = ImageDraw.Draw(im)
    bb = d.textbbox((0, 0), text, font=f)
    x = (width - (bb[2] - bb[0])) // 2 - bb[0]
    y = (im.size[1] - cap_px) // 2 - f.getbbox("H")[1]
    d.text((x, y), text, font=f, fill=(215, 210, 180))
    return np.array(im), (bb[2] - bb[0]) / cap_px


def sheet(text, fid, a0, a1, fonts, out):
    ref = ref_label(fid, a0, a1)
    rows = [ref]
    cap_px = 3.3 * S
    for name in fonts:
        im, ratio = render(text, FONTS + name, cap_px, ref.shape[1])
        cv2.putText(im, f"{name} w/cap={ratio:.2f}", (4, 14), cv2.FONT_HERSHEY_PLAIN, 0.9, (120, 255, 120), 1)
        rows.append(im)
    cv2.imwrite(out, cv2.cvtColor(np.vstack(rows), cv2.COLOR_RGB2BGR))
    print(out, np.vstack(rows).shape)


if __name__ == "__main__":
    fonts = ["SairaCondensed-700.ttf", "SairaCondensed-800.ttf", "SairaExtraCondensed-800.ttf", "SairaSemiCondensed-700.ttf",
             "BigShouldersDisplay-800.ttf", "Quantico-700.ttf", "BarlowCondensed-700.ttf"]
    sheet("SECONDS", "f2", 51.9, 70.2, fonts, ROOT + "/ref/work/font_seconds.png")
    sheet("MINUTES", "f2", 33.0, 51.3, fonts, ROOT + "/ref/work/font_minutes.png")
