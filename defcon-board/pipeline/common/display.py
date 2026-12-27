"""Reference implementation of the display transform (numpy). The web runtime ports this exactly.

Input: scene-linear RGB in linear Rec.2020 (D65), the weighted sum of the emitter layers.
Output: display-linear RGB in the display's own primaries, range [0, peak]; peak = 1 for SDR.

    x = max(0, exposure * sum)
    x = glare(x)                                   optional veiling glare (energy conserving)
    d = M_display_from_2020 @ x                    may contain negative components
    d = gamut_compress(d)                          luminance-preserving desaturation until min(d) >= 0
    v = INSET @ d                                  rows sum to 1 (neutral axis preserved)
    v = pivot * (v / pivot) ** contrast
    v = peak * ((v/peak)**p / (1 + (v/peak)**p)) ** (1/p)
    o = clip(OUTSET @ v, 0, peak)

Encoding to the screen is the sRGB piecewise transfer function (also used unchanged for Display P3),
extended above 1.0 for HDR canvases.
"""
import numpy as np
from scipy import ndimage as ndi

M_2020_TO_SRGB = np.array([
    [1.6604910021084345, -0.5876411387885495, -0.07284986331988474],
    [-0.12455047452159074, 1.1328998971259603, -0.008349422604369515],
    [-0.01815076335490526, -0.10057889800800739, 1.11872966136291],
])
M_2020_TO_P3 = np.array([
    [1.3435782526, -0.2821796705, -0.0613985822],
    [-0.0652974528, 1.0757879158, -0.0104904631],
    [0.0028217873, -0.0195984945, 1.0167767073],
])
LUMA = {"srgb": np.array([0.2126729, 0.7151522, 0.0721750]), "p3": np.array([0.2289746, 0.6917385, 0.0792869])}
M_DISPLAY = {"srgb": M_2020_TO_SRGB, "p3": M_2020_TO_P3}

DEFAULTS = dict(
    exposure=1.0,
    contrast=1.0,
    pivot=0.18,
    shoulder=2.0,
    inset=[[0.860, 0.090, 0.050], [0.110, 0.800, 0.090], [0.035, 0.085, 0.880]],
    outset=None,  # None -> inverse of a weaker inset, see make_outset()
    outset_strength=1.0,
    glare=[],  # list of [sigma_px_at_1920, gain]; sum of gains < 1
)


def make_outset(inset, strength):
    """Outset = inverse of the matrix lerp(identity, inset, strength): restores part of the saturation."""
    inset = np.asarray(inset, float)
    return np.linalg.inv((1.0 - strength) * np.eye(3) + strength * inset)


def resolve(params=None):
    p = dict(DEFAULTS)
    p.update(params or {})
    if p.get("outset") is None:
        p["outset"] = make_outset(p["inset"], p["outset_strength"]).tolist()
    return p


def glare(x, kernels, plate_width):
    if not kernels:
        return x
    out = x * (1.0 - sum(g for _, g in kernels))
    for sigma, gain in kernels:
        s = sigma * plate_width / 1920.0
        out = out + gain * ndi.gaussian_filter(x, sigma=(s, s, 0), mode="nearest")
    return out


def gamut_compress(d, luma):
    y = d @ luma
    mn = d.min(axis=-1)
    t = np.where(mn < 0, y / np.maximum(y - mn, 1e-20), 1.0)
    t = np.clip(t, 0.0, 1.0)
    return y[..., None] + (d - y[..., None]) * t[..., None]


def tonescale(v, peak, pivot, contrast, shoulder):
    v = np.maximum(v, 0.0)
    v = pivot * (v / pivot) ** contrast
    r = (v / peak) ** shoulder
    return peak * (r / (1.0 + r)) ** (1.0 / shoulder)


def display_transform(img2020, params=None, display="srgb", peak=1.0, plate_width=None):
    p = resolve(params)
    x = np.maximum(np.asarray(img2020, np.float64) * p["exposure"], 0.0)
    x = glare(x, p["glare"], plate_width or x.shape[1])
    d = x @ M_DISPLAY[display].T
    d = gamut_compress(d, LUMA[display])
    v = d @ np.asarray(p["inset"], float).T
    v = tonescale(v, peak, p["pivot"], p["contrast"], p["shoulder"])
    o = v @ np.asarray(p["outset"], float).T
    return np.clip(o, 0.0, peak)


def srgb_oetf(x):
    x = np.asarray(x, np.float64)
    a = np.abs(x)
    return np.sign(x) * np.where(a <= 0.0031308, 12.92 * a, 1.055 * a ** (1 / 2.4) - 0.055)


def to_srgb8(img2020, params=None, display="srgb", plate_width=None):
    o = display_transform(img2020, params, display, 1.0, plate_width)
    return np.clip(np.round(srgb_oetf(o) * 255.0), 0, 255).astype(np.uint8)
