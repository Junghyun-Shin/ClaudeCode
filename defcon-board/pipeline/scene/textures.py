"""Texture maps generated in code (numpy + PIL): label lettering, the sign face, noise fields.

All maps are written as 16-bit PNG (masks) under a cache directory and loaded by the scene builder.
Board units: 1 = one LED pitch.
"""
import functools
import os

import numpy as np
from PIL import Image, ImageDraw, ImageFont
from scipy import ndimage as ndi

HERE = os.path.dirname(os.path.abspath(__file__))
FONTS = os.path.join(os.path.dirname(HERE), "assets", "fonts")
LABEL_FONTS = {500: os.path.join(FONTS, "SairaCondensed-500.ttf"), 600: os.path.join(FONTS, "SairaCondensed-600.ttf")}
SIGN_FONT = "/usr/share/fonts/truetype/freefont/FreeSansBold.ttf"
SMALL_FONT = os.path.join(FONTS, "BarlowCondensed-700.ttf")

LABEL_PLATE = (17.1, 4.3)             # plate size
LABEL_CAP_H = 3.3                     # cap height
# The lettering of the four labels, read from both reference frames rectified onto the sheet (44 pixels per unit),
# at the half level between the plate and the letters' own brightness at that place. Per letter: left and right
# edge of the ink from the middle of the plate, width of the upright strokes (median length of the runs of ink
# along X through the middle half of the letter's height) and thickness of the horizontal bars (runs of ink
# along Y through them; None: the letter has none). Every number is the mean of the two frames. They agree
# within 0.014 on the strokes, 0.023 on the bars and 0.03 on the widths of the letters; on where a word lies
# they differ by up to 0.13 (DAYS, along X) and 0.12 (HOURS and MINUTES, along Y), which is what the camera
# fits leave open. The film's face is squarish and condensed like the font's, but every word was set with its own
# widths: the strokes are 0.45 to 0.50 wide in DAYS and HOURS and 0.52 to 0.60 in MINUTES and SECONDS, the bars
# 0.46 to 0.61 thick, C is as wide as O, E and T are wider and O, U, R, A narrower than the font draws them.
LABEL_LETTERS = {
    "DAYS": (("D", -4.40, -2.71, 0.469, 0.548), ("A", -2.00, -0.03, 0.455, 0.543), ("Y", 0.10, 2.25, 0.544, None),
             ("S", 2.51, 4.15, 0.460, 0.512)),
    "HOURS": (("H", -5.03, -3.09, 0.503, 0.577), ("O", -2.64, -0.89, 0.486, 0.583), ("U", -0.41, 1.31, 0.490, 0.590),
              ("R", 1.67, 3.35, 0.458, 0.577), ("S", 3.68, 5.33, 0.446, 0.541)),
    "MINUTES": (("M", -8.19, -5.61, 0.550, None), ("I", -4.86, -4.27, 0.564, None), ("N", -3.53, -1.33, 0.603, None),
                ("U", -0.76, 1.21, 0.577, 0.608), ("T", 1.55, 3.53, 0.569, 0.555), ("E", 3.89, 5.81, 0.578, 0.534),
                ("S", 6.25, 8.11, 0.526, 0.502)),
    "SECONDS": (("S", -8.10, -6.26, 0.513, 0.491), ("E", -5.80, -3.94, 0.527, 0.531), ("C", -3.50, -1.59, 0.553, 0.562),
                ("O", -1.16, 0.74, 0.522, 0.547), ("N", 1.16, 3.30, 0.581, None), ("D", 3.72, 5.59, 0.522, 0.535),
                ("S", 6.03, 7.89, 0.531, 0.462)),
}
# Per word: cap top below the top edge of the plate (letters with flat tops and feet: frame 1 has them at 0.50,
# 0.51, 0.29, 0.50 and frame 2 at 0.57, 0.39, 0.15, 0.51; 3.26 to 3.29 high in both), fall of the baseline per
# unit of X and lean of the upright strokes over the cap height (negative: the feet lie further left). SECONDS
# falls to the right with its plate in both frames (0.009 and 0.015 per unit). The upright strokes lean in both
# frames, while the rails and the upright edges of the plates beside them stand within 0.03.
LABEL_WORDS = {"DAYS": (0.52, 0.0, -0.10), "HOURS": (0.45, 0.0, -0.055), "MINUTES": (0.20, 0.0, -0.025),
               "SECONDS": (0.49, 0.012, -0.08)}
# The M of the film is not the font's: the strokes of its V leave the stems at their inner top corners, as wide
# along X as the stems, meet 0.43 of the cap height below the cap line (font: 0.73) and end in a point at 0.745
# (font: cut off flat on the baseline). Frame 1 / frame 2, straight lines through the edges: 0.427 / 0.434 and
# 0.749 / 0.740.
LABEL_M = (0.43, 0.745)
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


@functools.lru_cache(maxsize=None)
def _glyph(ch, weight, size=1600):
    """Ink of one capital of the label font as a float mask, cropped to its ink box."""
    f = ImageFont.truetype(LABEL_FONTS[weight], size)
    img = Image.new("L", (size * 3 // 2, size * 2), 0)
    ImageDraw.Draw(img).text((size // 4, size // 4), ch, font=f, fill=255)
    a = np.asarray(img, dtype=np.float32) / 255.0
    ys, xs = np.where(a > 0.5)
    return a[ys.min():ys.max() + 1, xs.min():xs.max() + 1]


def _runs(v):
    """Lengths of the runs of ink (above one half) along a row or a column."""
    d = np.diff(np.concatenate(([0], (v > 0.5).astype(np.int8), [0])))
    return np.where(d == -1)[0] - np.where(d == 1)[0]


def _stem(a):
    """Width of the upright strokes of a letter, as LABEL_LETTERS has it: median run of ink along X through the
    middle half of its height."""
    h = a.shape[0]
    return float(np.median(np.concatenate([_runs(a[y]) for y in range(h // 4, h - h // 4)])))


def _bar(a):
    """Thickness of the horizontal bars of a letter: median of the runs of ink along Y that are shorter than a
    fifth of its height."""
    r = np.concatenate([_runs(a[:, x]) for x in range(a.shape[1])])
    return float(np.median(r[r < 0.2 * a.shape[0]]))


def _grow(a, n, axis):
    """Lengthen (n > 0) or shorten (n < 0) every run of ink along an axis by |n| pixels, half at either end. The
    array grows or shrinks with it, so a mask cropped to its ink box stays cropped to it."""
    if n > 0:
        pad = [(0, 0), (0, 0)]
        pad[axis] = (n // 2, n - n // 2)
        return ndi.maximum_filter1d(np.pad(a, pad), size=n + 1, axis=axis)
    if n < 0:
        a = ndi.minimum_filter1d(a, size=1 - n, axis=axis, mode="constant")
        cut = [slice(None), slice(None)]
        cut[axis] = slice((1 - n) // 2, a.shape[axis] - (-n) // 2)
        return a[tuple(cut)]
    return a


def _m_glyph(w, h, stem, ss=4):
    """The M of the film (LABEL_M) as a mask of w by h pixels with stems `stem` wide."""
    crotch, tip = LABEL_M
    W, H, s = w * ss, h * ss, stem * ss
    notch = (tip - crotch) * H              # where the lower edge of a stroke of the V leaves the stem
    pts = [(0, 0), (s, 0), (W / 2, crotch * H), (W - s, 0), (W, 0), (W, H), (W - s, H), (W - s, notch),
           (W / 2, tip * H), (s, notch), (s, H), (0, H)]
    img = Image.new("L", (W, H), 0)
    ImageDraw.Draw(img).polygon(pts, fill=255)
    return np.asarray(img, dtype=np.float32).reshape(h, ss, w, ss).mean((1, 3)) / 255.0


def _letter(ch, w, h, stem, bar, own_bar=True):
    """One letter of a label as a mask of w by h pixels, and how it was set (font weight, growth along X and Y in
    pixels). The glyph of the font is stretched along X to the width of the letter and its strokes are then made
    as wide (runs of ink along X) and its bars as thick (along Y) as `stem` and `bar` ask, by growing or
    shrinking the ink; the weight of the font that needs the least of that is taken. Round letters lose their
    overshoot: every letter fills the cap height. `own_bar`: the letter has bars (else `bar` only sets how much
    the ink grows along Y, like the font's E)."""
    if ch == "M":
        return _m_glyph(w, h, stem), (0, 0, 0)
    best = None
    for weight in LABEL_FONTS:
        g = _glyph(ch, weight)
        h0, w0 = g.shape
        s0 = _stem(g)
        b0 = _bar(g) if own_bar else _bar(_glyph("E", weight)) * h0 / _glyph("E", weight).shape[0]
        dv = (bar - b0 * h / h0) / (1.0 - b0 / h0)
        dh = (stem - s0 * w / w0) / (1.0 - s0 / w0) if s0 < 0.8 * w0 else 0.0      # an I is all stem
        if best is None or abs(dh) + abs(dv) < best[0]:
            best = (abs(dh) + abs(dv), weight, int(round(dh)), int(round(dv)))
    _, weight, dh, dv = best
    a = _resize(_glyph(ch, weight), w - dh, h - dv)
    return _grow(_grow(a, dv, 0), dh, 1), (weight, dh, dv)


def label_mask(word, ppu=128):
    """Mask of a label sheet (1 = letter), and per letter the font weight and the growth of its ink along X and
    Y in units."""
    pw, ph = LABEL_PLATE
    ss = 2 * ppu                                                       # 2x supersample
    W, H = 2 * int(round(pw * ppu)), 2 * int(round(ph * ppu))
    top, fall, lean = LABEL_WORDS[word]
    bars = [b for *_, b in LABEL_LETTERS[word] if b is not None]
    h, y0 = int(round(LABEL_CAP_H * ss)), int(round(top * ss))
    out = np.zeros((H, W), np.float32)
    how = []
    for ch, x0, x1, stem, bar in LABEL_LETTERS[word]:
        w, c0 = int(round((x1 - x0) * ss)), int(round(W / 2 + x0 * ss))
        a, (weight, dh, dv) = _letter(ch, w, h, stem * ss, (bar or sum(bars) / len(bars)) * ss, bar is not None)
        out[y0:y0 + h, c0:c0 + w] = np.maximum(out[y0:y0 + h, c0:c0 + w], a)
        how.append((ch, weight, round(dh / ss, 3), round(dv / ss, 3)))
    # fall of the baseline and lean of the upright strokes, about the middle of the plate: a point of the upright
    # word goes to x + lean / cap * y, y + fall * x
    m = np.linalg.inv(np.array([[1.0, lean / LABEL_CAP_H], [fall, 1.0]]))
    xc, yc = W / 2.0, H / 2.0
    coef = (m[0, 0], m[0, 1], xc - m[0, 0] * xc - m[0, 1] * yc, m[1, 0], m[1, 1], yc - m[1, 0] * xc - m[1, 1] * yc)
    out = np.asarray(Image.fromarray(out, mode="F").transform((W, H), Image.AFFINE, coef, resample=Image.BICUBIC))
    return _resize(np.clip(out, 0, 1), W // 2, H // 2), how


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
    2 shows the same height even (0.19 at the ends, 0.21 right of the zone), so that is not in the paint."""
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
        m, how = label_mask(word)
        p = os.path.join(cache, f"label_{word.lower()}.png")
        save16(m, p)
        out[f"label_{word.lower()}"] = p
        info[f"label_{word.lower()}_letters"] = how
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
