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
# edge of the ink from the middle of the plate, width of the upright strokes and thickness of the horizontal bars.
# The strokes: median length of the runs of ink along X through the middle half of the letter's height; for A, R,
# M, N and E, whose strokes join there, the mean width of the strokes where they stand free. The bars: median of the
# runs of ink along Y that are shorter than a fifth of the height (None: the letter has none; for the Y the
# width of its stem below the arms, which are 0.53 wide along X). Every number is the mean of the two frames.
# They agree within 0.014 on the strokes, 0.025 on the bars and 0.03 on the widths of the letters; on where a
# word lies they differ by up to 0.13 (DAYS, along X) and 0.12 (HOURS and MINUTES, along Y), which is what the
# camera fits leave open. The film's face is squarish and condensed like the font's, but every word was set with
# its own widths: the strokes are 0.45 to 0.50 wide in DAYS and HOURS and 0.51 to 0.59 in MINUTES and SECONDS,
# the bars 0.47 to 0.61 thick, C is as wide as O, E and T are wider and O, U, R, A narrower than the font draws
# them. The I is narrower than its box (0.59): its edges are not quite straight.
LABEL_LETTERS = {
    "DAYS": (("D", -4.40, -2.71, 0.469, 0.552), ("A", -2.00, -0.03, 0.446, 0.542), ("Y", 0.10, 2.25, 0.544, 0.513),
             ("S", 2.51, 4.15, 0.460, 0.535)),
    "HOURS": (("H", -5.03, -3.09, 0.503, 0.576), ("O", -2.64, -0.89, 0.486, 0.590), ("U", -0.41, 1.31, 0.490, 0.589),
              ("R", 1.67, 3.35, 0.455, 0.534), ("S", 3.68, 5.33, 0.446, 0.519)),
    "MINUTES": (("M", -8.19, -5.61, 0.535, None), ("I", -4.86, -4.27, 0.564, None), ("N", -3.53, -1.33, 0.586, None),
                ("U", -0.76, 1.21, 0.577, 0.609), ("T", 1.55, 3.53, 0.569, 0.555), ("E", 3.89, 5.81, 0.563, 0.537),
                ("S", 6.25, 8.11, 0.526, 0.522)),
    "SECONDS": (("S", -8.10, -6.26, 0.513, 0.498), ("E", -5.80, -3.94, 0.513, 0.530), ("C", -3.50, -1.59, 0.553, 0.562),
                ("O", -1.16, 0.74, 0.522, 0.554), ("N", 1.16, 3.30, 0.552, None), ("D", 3.72, 5.59, 0.522, 0.542),
                ("S", 6.03, 7.89, 0.531, 0.474)),
}
LABEL_BLUR = 0.05                     # sharpness of the film at the labels (sigma of its edges, 0.04 to 0.07)
# The film's edges are rough. The edges of the table are those of the outermost ink of a letter; along a straight
# side (27 sides of 15 letters, both frames) the middle of the edge, the median over the rows, lies 0.012 (left
# sides) and 0.018 (right sides) further in. Every letter is drawn that much narrower on either side.
LABEL_ROUGH = 0.015
# The A is widest at the outer corners of its feet and the Y at the ends of its arms. A render rounds such a corner
# off, and the edge read there lies further in than along a straight side: set into their boxes like the other
# letters, the two read 0.09 and 0.11 narrower than the film's in frame 1 and 0.06 and 0.06 in frame 2, alike on
# both sides; drawn 0.04 wider on either side they read 0.025 and 0.015 wider than the film's. They are drawn
# 0.03 wider on either side.
LABEL_CORNER = 0.03
# Per word: cap top below the top edge of the plate (letters with flat tops and feet: frame 1 has them at 0.50,
# 0.51, 0.29, 0.50 and frame 2 at 0.57, 0.39, 0.15, 0.51; 3.26 to 3.29 high in both), fall of the baseline per
# unit of X, lean of the upright strokes over the cap height (negative: the feet lie further left) and growth of
# the ink on every side of a stroke. SECONDS falls to the right with its plate in both frames (0.009 and 0.015
# per unit). The upright strokes lean in both frames, while the rails and the upright edges of the plates beside
# them stand within 0.03. The growth: a rendered stroke reads thinner than the mask has it, by 0.002 at half
# the letter's own brightness and by 0.006 where the level is taken from the brightest point nearby, as the
# check of the stroke widths takes it; and the two frames do not agree (frame 2, which shows MINUTES and SECONDS
# larger than frame 1 does, reads their strokes 0.004 and 0.009 wider). With these growths the median stroke of
# a word, read like that in renders of both frames, is the film's (0.45, 0.475, 0.55 and 0.575, 0.525), except
# SECONDS in frame 1, where the film reads 0.50 and a render 0.525. MINUTES has the least: the film reads its
# median one step of that reading (0.025) wider in frame 2 than in frame 1 (53 % of its runs are 0.55 or shorter
# in frame 1 and 40 % in frame 2), a render reads the two frames nearly alike, and with this growth it stands on
# the step between them: 51 % in frame 1 and 50 % in frame 2 with 64 samples, 57 % in frame 1 with 48 and 55 % in
# frame 2 with 96, so the median of frame 2 is 0.575 or 0.55 with the noise of the render. With a growth of
# 0.004 a render read 49 % and 47 %, and the median of frame 1 was 0.575. SECONDS has the most: its
# C and S are the font's, which have less ink through the middle of the letters than the film's (no ends turned
# in, a slanted spine), and with less growth the share of letter along its rows falls short of the film's in
# frame 2.
LABEL_WORDS = {"DAYS": (0.52, 0.0, -0.10, 0.005), "HOURS": (0.45, 0.0, -0.055, 0.005),
               "MINUTES": (0.20, 0.0, -0.025, 0.003), "SECONDS": (0.49, 0.012, -0.08, 0.007)}
# The M of the film is not the font's: the strokes of its V leave the stems at their inner top corners, about as
# wide along X as the stems, meet 0.43 of the cap height below the cap line (font: 0.73) and end in a point at
# 0.75 (font: cut off flat on the baseline). Read row by row in both frames, the gap between the two strokes
# closes at 0.43 of the height, and where they have merged the V is 1.08 wide at 0.42 and 0.27 wide at 0.66: its
# sides meet at 0.740. A rendered V reads 0.012 short (one drawn to 0.737 read 1.03 and 0.22 there). Below the V
# the left stem is 0.516 wide in both frames and the right 0.553 and 0.554, 1.07 times as much; the V stands in
# the middle between them.
LABEL_M = (0.43, 0.751, 1.07)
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


@functools.lru_cache(maxsize=None)
def _glyph(ch, weight, size=2400):
    """Ink of one capital of the label font as a float mask, cropped to its ink box."""
    f = ImageFont.truetype(LABEL_FONTS[weight], size)
    img = Image.new("L", (size * 3 // 2, size * 2), 0)
    ImageDraw.Draw(img).text((size // 4, size // 4), ch, font=f, fill=255)
    a = np.asarray(img, dtype=np.float32) / 255.0
    ys, xs = np.where(a > 0.5)
    return a[ys.min():ys.max() + 1, xs.min():xs.max() + 1]


def _runs(v):
    """Lengths of the runs of ink along a row or a column of a boolean mask."""
    d = np.diff(np.concatenate(([0], v.astype(np.int8), [0])))
    return np.where(d == -1)[0] - np.where(d == 1)[0]


def _measure(a, ss, ch=None):
    """Stroke and bar of a letter mask (ss pixels per unit) read as LABEL_LETTERS was read from the film: blurred
    to the film's sharpness, at the half level. Stroke: median run of ink along X through the middle half of the
    letter's height; for the A the mean run in the rows that cut its two legs only. Bar: median of the runs along
    Y that are shorter than a fifth of its height (None: none); for the Y the median run along X through its
    stem, 78 to 95 % down."""
    pad = int(3 * LABEL_BLUR * ss) + 2
    m = ndi.gaussian_filter(np.pad(a, pad), LABEL_BLUR * ss) > 0.5
    h = a.shape[0]
    rows = [_runs(m[y]) for y in range(pad + h // 4, pad + h - h // 4)]
    if ch == "A":                           # its two legs where they stand free of the crossbar
        stroke = np.mean(np.concatenate([r for r in rows if len(r) == 2]))
    else:
        stroke = np.median(np.concatenate(rows))
    if ch == "Y":
        foot = range(pad + int(0.78 * h), pad + int(0.95 * h))
        return float(stroke), float(np.median(np.concatenate([_runs(m[y]) for y in foot])))
    r = np.concatenate([_runs(m[:, x]) for x in range(m.shape[1])])
    r = r[r < 0.2 * h]
    return float(stroke), (float(np.median(r)) if len(r) else None)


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


def _m_glyph(w, h, stem, ss=2):
    """The M of the film (LABEL_M) as a mask of w by h pixels; `stem` is the mean width of its two stems."""
    crotch, tip, ratio = LABEL_M
    W, H = w * ss, h * ss
    sl = 2.0 * stem * ss / (1.0 + ratio)
    sr = ratio * sl
    xm = (sl + W - sr) / 2.0                # the V stands in the middle between the stems
    notch = (tip - crotch) * H              # where the lower edge of a stroke of the V leaves the stem
    pts = [(0, 0), (sl, 0), (xm, crotch * H), (W - sr, 0), (W, 0), (W, H), (W - sr, H), (W - sr, notch),
           (xm, tip * H), (sl, notch), (sl, H), (0, H)]
    img = Image.new("L", (W, H), 0)
    ImageDraw.Draw(img).polygon(pts, fill=255)
    return np.asarray(img, dtype=np.float32).reshape(h, ss, w, ss).mean((1, 3)) / 255.0


def _letter(ch, w, h, stem, bar, ss):
    """One letter of a label as a mask of w by h pixels (ss per unit), and how it was set: font weight, growth of
    the ink along X and along Y in pixels. The glyph of the font is stretched to the width of the letter; its
    ink is then grown or shrunk along X until the strokes are `stem` wide and along Y until the bars are `bar`
    thick, both read like the film's (_measure). Of the weights of the font the one that needs the least of
    that is taken. A letter without bars (`bar` None) is not grown along Y: that would only fatten its
    diagonals. That is what the Y needs: growth along Y fattens its arms and leaves its stem, so it is grown
    along Y until arms and stem both have their widths. Round letters lose their overshoot: every letter
    fills the cap height."""
    if ch == "M":
        return _m_glyph(w, h, stem), (0, 0, 0)
    k = -1.7 if ch == "Y" else 1.0          # an arm of the Y runs 0.58 along X per unit of Y

    def make(weight, dh, dv):
        return _grow(_grow(_resize(_glyph(ch, weight), w - dh, h - dv), dv, 0), dh, 1)

    best = None
    for weight in LABEL_FONTS:
        s0, b0 = _measure(make(weight, 0, 0), ss, ch)
        dv = 0.0 if bar is None else k * (bar - b0) / (1.0 - b0 / h)
        dh = (stem - s0) / (1.0 - s0 / w) if s0 < 0.9 * w else 0.0           # an I is all stem
        if best is None or abs(dh) + abs(dv) < best[0]:
            best = (abs(dh) + abs(dv), weight, dh, dv)
    _, weight, dh, dv = best
    for _ in range(8):                      # growth along one axis changes slanted and round strokes along the other
        a = make(weight, int(round(dh)), int(round(dv)))
        s1, b1 = _measure(a, ss, ch)
        es, eb = (stem - s1 if s1 < 0.9 * w else 0.0), (0.0 if bar is None else bar - b1)
        if abs(es) <= 0.5 and abs(eb) <= 0.5:
            break
        dh, dv = dh + es, dv + k * eb
    return a, (weight, int(round(dh)), int(round(dv)))


def label_mask(word, ppu=128):
    """Mask of a label sheet (1 = letter), and per letter the font weight and the growth of its ink along X and
    Y in units."""
    pw, ph = LABEL_PLATE
    up = 4                                  # the letters are set at 4 times the resolution of the map: 0.002 a pixel
    ss = up * ppu
    W, H = up * int(round(pw * ppu)), up * int(round(ph * ppu))
    top, fall, lean, edge = LABEL_WORDS[word]
    h, y0 = int(round(LABEL_CAP_H * ss)), int(round(top * ss))
    out = np.zeros((H, W), np.float32)
    how = []
    for ch, x0, x1, stem, bar in LABEL_LETTERS[word]:
        x0, x1 = x0 + LABEL_ROUGH - edge, x1 - LABEL_ROUGH + edge
        stem, bar = stem + 2 * edge, bar and bar + 2 * edge
        if ch in "AY":
            x0, x1 = x0 - LABEL_CORNER, x1 + LABEL_CORNER
        if ch == "I":                       # all stem: as wide as its stroke, in the middle of its box
            x0, x1 = (x0 + x1 - stem) / 2, (x0 + x1 + stem) / 2
        w, c0 = int(round((x1 - x0) * ss)), int(round(W / 2 + x0 * ss))
        a, (weight, dh, dv) = _letter(ch, w, h, stem * ss, None if bar is None else bar * ss, ss)
        out[y0:y0 + h, c0:c0 + w] = np.maximum(out[y0:y0 + h, c0:c0 + w], a)
        how.append((ch, weight, round(dh / ss, 3), round(dv / ss, 3)))
    # fall of the baseline and lean of the upright strokes, about the middle of the plate: a point of the upright
    # word goes to x + lean / cap * y, y + fall * x
    m = np.linalg.inv(np.array([[1.0, lean / LABEL_CAP_H], [fall, 1.0]]))
    xc, yc = W / 2.0, H / 2.0
    coef = (m[0, 0], m[0, 1], xc - m[0, 0] * xc - m[0, 1] * yc, m[1, 0], m[1, 1], yc - m[1, 0] * xc - m[1, 1] * yc)
    out = np.asarray(Image.fromarray(out, mode="F").transform((W, H), Image.AFFINE, coef, resample=Image.BICUBIC))
    return _resize(np.clip(out, 0, 1), W // up, H // up), how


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


def names():
    """Names of the maps that build_all writes (each a file <name>.png)."""
    return (*(f"label_{word.lower()}" for word in LABEL_WORDS), "sign_mask", "sign_mottle", "sign_stain", "nameplate")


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
    assert sorted(out) == sorted(names()), (sorted(out), names())
    return out, info


if __name__ == "__main__":
    import json
    import sys
    o, i = build_all(sys.argv[1])
    print(json.dumps(i, indent=1))
    print("\n".join(sorted(o)))
