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
SIGN_CAP = (1.0, 5.6)                 # cap top / bottom inside the outer rect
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


def fractal_noise(shape, beta=2.2, seed=0, lo=None):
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
    ph = rng.random((h, w)) * 2 * np.pi
    spec = amp * np.exp(1j * ph)
    n = np.fft.ifft2(spec).real
    n -= n.mean()
    n /= n.std() + 1e-12
    return n.astype(np.float32)


SIGN_MOTTLE_SEED = 118       # of 120 seeds the one whose blotches lie most like the film's (zones of frame 1)


def sign_mottle(ppu=96, seed=SIGN_MOTTLE_SEED):
    """How far the red of the sign has paled on its surface, 0..1 (docs/SPEC.md, "DEFCON sign"). Reference frame 1:
    the green share of the red field (G/R, display-linear) varies in soft blotches of one to five units all over
    the field (by a fifth of itself at that size) and in finer ones; under them it rises towards the lower edge
    (0.21, 0.26, 0.28 in the lower three quarters of the height) and towards a zone around the letters E, F and C
    that is wider to the left (0.25 to 0.32 at X 23 .. 36, 0.22 at X 20 and 0.20 at X 38, against 0.13 to 0.17
    at the two ends)."""
    pw, ph = SIGN_OUTER
    W, H = int(round(pw * ppu)), int(round(ph * ppu))
    big = fractal_noise((H, W), beta=3.0, seed=seed, lo=3.0)           # blotches up to five units across
    small = fractal_noise((H, W), beta=2.2, seed=seed + 1, lo=12.0)    # and up to one and a half
    u = np.linspace(0.0, 1.0, W, dtype=np.float32)[None, :]
    v = np.linspace(0.0, 1.0, H, dtype=np.float32)[:, None]            # 0 at the top edge
    zone = np.exp(-((u - 0.43) / np.where(u < 0.43, 0.28, 0.19)) ** 2)
    base = 0.015 + 0.095 * v + (0.13 + 0.04 * v) * zone
    a, b = 0.50, 0.05                                                  # log-normal: no flat patches
    return np.clip(base * np.exp(a * big + b * small - 0.5 * (a * a + b * b)), 0, 0.45).astype(np.float32)


def sign_stain(ppu=96, seed=7):
    """Lighter and darker stains in the red of the sign, as half the factor on its colour (0.5: none).
    Reference frame 1: the red channel of the field varies by 7 % (rms) in patches of one to five units and by
    less in finer ones (6 % with the grain of the film); where the red has paled it is also lighter (correlation
    of R with G/R at that size 0.4), so the large stains follow the blotches of sign_mottle by half."""
    pw, ph = SIGN_OUTER
    W, H = int(round(pw * ppu)), int(round(ph * ppu))
    big = 0.5 * fractal_noise((H, W), beta=3.0, seed=SIGN_MOTTLE_SEED, lo=3.0) \
        + 0.866 * fractal_noise((H, W), beta=3.0, seed=seed, lo=3.0)
    small = fractal_noise((H, W), beta=2.2, seed=seed + 1, lo=12.0)
    return np.clip(0.5 * (1.0 + 0.125 * big + 0.03 * small), 0, 1).astype(np.float32)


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
