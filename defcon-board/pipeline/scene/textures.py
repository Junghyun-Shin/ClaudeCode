"""Texture maps generated in code (numpy + PIL): label lettering, the sign face, noise fields.

All maps are written as 16-bit PNG (masks) under a cache directory and loaded by the scene builder.
Board units: 1 = one LED pitch.
"""
import os

import numpy as np
from PIL import Image, ImageDraw, ImageFont
from scipy import ndimage as ndi

HERE = os.path.dirname(os.path.abspath(__file__))
FONTS = os.path.join(os.path.dirname(HERE), "assets", "fonts")
LABEL_FONT = os.path.join(FONTS, "SairaCondensed-500.ttf")
SIGN_FONT = "/usr/share/fonts/truetype/freefont/FreeSansBold.ttf"
SMALL_FONT = os.path.join(FONTS, "BarlowCondensed-700.ttf")

LABEL_PLATE = (17.1, 4.3)             # plate size
LABEL_CAP_H = 3.3                     # cap height
LABEL_BAR_GROW = 0.09                 # the film's letters are monoline: its bars are this much thicker than the font's
# Per word, from both reference frames rectified onto the plate: width of the ink box, offset of its centre
# from the centre of the plate, cap top below the top edge of the plate. MINUTES sits higher than the others.
LABEL_WORDS = {"DAYS": (8.5, -0.10, 0.50), "HOURS": (10.3, 0.18, 0.50), "MINUTES": (16.2, -0.04, 0.28),
               "SECONDS": (15.8, -0.08, 0.50)}
SIGN_OUTER = (32.8, 6.6)
# Cap top / bottom inside the outer rect. Between the members of the frame the letter block lies below the
# middle: over the stems of D, E, F and N the red above the letters is 0.70 and 0.66 units high in the two
# reference frames and the red below them 0.49 and 0.47 (edges of R - G fitted under a blur; a block in the
# middle reads 0.48 above and 0.47 to 0.54 below). The block is 0.13 below the middle (frame 1: 0.126, frame
# 2: 0.132, five stems each).
SIGN_CAP = (1.13, 5.73)
SIGN_TEXT_X = (2.6, 30.2)             # text left / right inside the outer rect


def _text_image(text, font_path, cap_px, tracking=0.0, ss=1):
    """Render text with the given cap height in pixels. Returns a float mask cropped to the ink box
    horizontally and to the cap box vertically (baseline at the bottom row)."""
    size = 400
    f = ImageFont.truetype(font_path, size)
    cb = f.getbbox("H")
    cap = cb[3] - cb[1]
    size = int(round(size * cap_px / cap))
    f = ImageFont.truetype(font_path, size)
    cb = f.getbbox("H")
    top, base = cb[1], cb[3]
    # lay out glyph by glyph to allow tracking
    x = 0.0
    pos = []
    for ch in text:
        pos.append(x)
        x += f.getlength(ch) + tracking * cap_px
    w = int(np.ceil(x)) + size
    img = Image.new("L", (w, size * 2), 0)
    d = ImageDraw.Draw(img)
    for ch, px in zip(text, pos):
        d.text((size // 2 + px, size // 2), ch, font=f, fill=255)
    a = np.asarray(img, dtype=np.float32) / 255.0
    cols = np.where(a.max(0) > 0.02)[0]
    y0, y1 = size // 2 + top, size // 2 + base
    # overshoot of round letters: keep 3 % margin above and below the cap box
    m = int(round(0.04 * cap_px))
    a = a[y0 - m:y1 + m, cols[0]:cols[-1] + 1]
    return a, m


def _resize(a, w, h):
    im = Image.fromarray(np.clip(a * 65535.0, 0, 65535).astype(np.uint16))
    im = im.resize((int(w), int(h)), Image.LANCZOS)
    return np.clip(np.asarray(im, dtype=np.float32) / 65535.0, 0, 1)


def label_mask(word, ppu=128):
    pw, ph = LABEL_PLATE
    W, H = int(round(pw * ppu)), int(round(ph * ppu))
    width, dx, top = LABEL_WORDS[word]
    cap_px = (LABEL_CAP_H - LABEL_BAR_GROW) * ppu
    a, m = _text_image(word, LABEL_FONT, cap_px * 2)  # 2x supersample
    a = ndi.maximum_filter1d(a, size=int(round(LABEL_BAR_GROW * ppu * 2)) | 1, axis=0)
    tw = width * ppu
    natural = a.shape[1] / 2.0
    a = _resize(a, tw, a.shape[0] / 2.0)
    out = np.zeros((H, W), np.float32)
    x0 = int(round((W - a.shape[1]) / 2 + dx * ppu))
    y0 = int(round((top + LABEL_BAR_GROW / 2) * ppu - m / 2.0))
    out[y0:y0 + a.shape[0], x0:x0 + a.shape[1]] = a
    return out, tw / natural


def sign_mask(ppu=96):
    pw, ph = SIGN_OUTER
    W, H = int(round(pw * ppu)), int(round(ph * ppu))
    cap_px = (SIGN_CAP[1] - SIGN_CAP[0]) * ppu
    a, m = _text_image("DEFCON", SIGN_FONT, cap_px * 2, tracking=0.03)
    tw = (SIGN_TEXT_X[1] - SIGN_TEXT_X[0]) * ppu
    natural = a.shape[1] / 2.0
    a = _resize(a, tw, a.shape[0] / 2.0)
    out = np.zeros((H, W), np.float32)
    x0 = int(round(SIGN_TEXT_X[0] * ppu))
    y0 = int(round(SIGN_CAP[0] * ppu - m / 2.0))
    out[y0:y0 + a.shape[0], x0:x0 + a.shape[1]] = a
    return out, tw / natural


def nameplate_mask(ppu=256):
    """Maker's print (generic wording): a small mark above two lines of text. 3.8 x 1.35 units."""
    W, H = int(round(3.8 * ppu)), int(round(1.35 * ppu))
    img = Image.new("L", (W, H), 0)
    d = ImageDraw.Draw(img)
    u = ppu / 100.0
    d.polygon([(22 * u, 46 * u), (37 * u, 8 * u), (52 * u, 46 * u)], outline=255, width=int(round(6 * u)))
    f = ImageFont.truetype(SMALL_FONT, int(round(0.40 * ppu)))
    d.text((int(0.10 * ppu), int(0.50 * ppu)), "COUNTDOWN UNIT 4D-7", font=f, fill=255)
    d.text((int(0.10 * ppu), int(0.90 * ppu)), "SERIAL 00417  24 V DC", font=f, fill=255)
    return np.asarray(img, dtype=np.float32) / 255.0


def fractal_noise(shape, beta=2.2, seed=0, lo=None, hi=None):
    """Tileable 1/f^beta noise, normalised to zero mean and unit variance."""
    rng = np.random.default_rng(seed)
    h, w = shape
    fy = np.fft.fftfreq(h)[:, None]
    fx = np.fft.fftfreq(w)[None, :]
    f = np.sqrt(fx * fx + fy * fy)
    f[0, 0] = 1.0
    amp = f ** (-beta / 2.0)
    amp[0, 0] = 0.0
    if lo is not None:                      # remove very low frequencies (cycles per image below lo)
        amp[f * max(h, w) < lo] = 0.0
    if hi is not None:                      # and roll the high ones off (to 1/e at hi cycles per image)
        amp *= np.exp(-(f * max(h, w) / hi) ** 2)
    ph = rng.random((h, w)) * 2 * np.pi
    spec = amp * np.exp(1j * ph)
    n = np.fft.ifft2(spec).real
    n -= n.mean()
    n /= n.std() + 1e-12
    return n.astype(np.float32)


SIGN_MOTTLE_SEED = 108       # of 150 seeds the one whose blotches lie most like the film's (both frames)
SIGN_STAIN_SEED = 70         # the same for the stains
SIGN_SOFT = 22.0             # blotches of the sign: nothing finer than about one unit (cycles per width of the sign)


def sign_mottle(ppu=96, seed=SIGN_MOTTLE_SEED):
    """How far the red of the sign has paled, 0..1 (docs/SPEC.md, "DEFCON sign"). Both reference frames: the
    green share of the red field (G/R, display-linear, frame 1) is lowest at the two ends (0.13 left of X 20,
    0.15 to 0.18 right of X 38) and highest in a zone around the letters E, F and C (0.33 at X 29 .. 32, 0.27 to
    0.29 at X 25 .. 29 and at X 32 .. 35, 0.19 to 0.22 at X 20 .. 25), where it does not go beyond 0.37 to
    0.40; over that it varies in soft blotches of one to five units (by a sixth of itself), with nothing finer
    than the grain of the film. Frame 1 alone has it rise from the upper to the lower edge (0.14 to 0.27); frame
    2 shows the same height even (0.19 at the ends, 0.21 right of the zone), so that is not in the paint: it is
    the image of a lamp in the coat (build.py, mat_sign_face)."""
    pw, ph = SIGN_OUTER
    W, H = int(round(pw * ppu)), int(round(ph * ppu))
    big = fractal_noise((H, W), beta=3.0, seed=seed, lo=3.0, hi=SIGN_SOFT)
    u = np.linspace(0.0, 1.0, W, dtype=np.float32)[None, :]
    zone = np.exp(-((u - 0.405) / np.where(u < 0.405, 0.20, 0.15)) ** 2)
    base = 0.02 + 0.15 * u + 0.55 * zone
    a = 0.50                                                           # log-normal: no flat patches
    return (0.85 * np.tanh(base * np.exp(a * big - 0.5 * a * a) / 0.85)).astype(np.float32)


def sign_stain(ppu=96, seed=SIGN_STAIN_SEED):
    """Lighter and darker stains in the red of the sign, as half the factor on its colour (0.5: none).
    Both reference frames: the red channel of the field is darker in the two margins outside the lettering
    than the paling there accounts for (left of X 19.8 by a tenth, right of X 46.2 by a sixth; the letters D and
    N by a quarter of that). Frame 1: it varies by 6 % (rms) in patches of one to five units and by no more than
    the grain of the film in finer ones; a paler patch is also a lighter one (correlation of R with G/R at that
    size 0.6 in frame 1 and 0.3 in frame 2), more so than the colour of the paling accounts for, so a part of
    the stains follows the blotches of sign_mottle."""
    pw, ph = SIGN_OUTER
    W, H = int(round(pw * ppu)), int(round(ph * ppu))
    big = 0.04 * fractal_noise((H, W), beta=3.0, seed=SIGN_MOTTLE_SEED, lo=3.0, hi=SIGN_SOFT) \
        + 0.045 * fractal_noise((H, W), beta=3.0, seed=seed, lo=3.0, hi=SIGN_SOFT)
    x = np.linspace(0.0, pw, W, dtype=np.float32)[None, :]             # units from the left edge of the sign
    margin = 0.10 * 0.5 * (1.0 - np.tanh((x - 3.25) / 0.6)) + 0.17 * 0.5 * (1.0 - np.tanh((pw - 3.25 - x) / 0.6))
    return np.clip(0.5 * (1.0 + big) * (1.0 - margin), 0, 1).astype(np.float32)


def save16(a, path):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    Image.fromarray(np.clip(a * 65535.0 + 0.5, 0, 65535).astype(np.uint16)).save(path)


def build_all(cache):
    """Write every map into `cache` and return {name: path}."""
    out = {}
    info = {}
    for word in LABEL_WORDS:
        m, sc = label_mask(word)
        p = os.path.join(cache, f"label_{word.lower()}.png")
        save16(m, p)
        out[f"label_{word.lower()}"] = p
        info[f"label_{word.lower()}_hscale"] = float(sc)
    m, sc = sign_mask()
    p = os.path.join(cache, "sign_mask.png")
    save16(m, p)
    out["sign_mask"] = p
    info["sign_hscale"] = float(sc)
    p = os.path.join(cache, "sign_mottle.png")
    save16(sign_mottle(), p)
    out["sign_mottle"] = p
    p = os.path.join(cache, "sign_stain.png")
    save16(sign_stain(), p)
    out["sign_stain"] = p
    p = os.path.join(cache, "nameplate.png")
    save16(nameplate_mask(), p)
    out["nameplate"] = p
    return out, info


if __name__ == "__main__":
    import json
    import sys
    o, i = build_all(sys.argv[1])
    print(json.dumps(i, indent=1))
    print("\n".join(sorted(o)))
