"""Colour of a small filament lamp seen through the coloured glass of an indicator lamp.

    python -m pipeline.metrology.jewel

Neither reference frame shows an indicator lamp lit, so their lit colours cannot be measured. They are derived
instead: one and the same lamp (a black body at LAMP_K) behind each glass, and for every glass the transmission
of an ordinary signal glass of its colour (GLASS, my choice). The result is the colour of each lit lamp in linear
Rec.2020 on one scale, the red lamp at peak 1. build.py carries these numbers as the last entry of each lamp in
the dictionary `lens` of build_scene. The lamp built there is a clear dome over a dark coloured body in a well;
the light that leaves the dome of a lit lamp has the colour computed here.

CIE 1931 observer: the analytic fit of Wyman, Sloan and Shirley (2013). The script checks the fit against the
chromaticities of the equal-energy spectrum and of black bodies at 2856 K and 6500 K before it prints anything
else.
"""

import numpy as np

LAMP_K = 2500.0           # small signal lamp, run below its rated voltage for a long life
LAM = np.arange(380.0, 781.0, 1.0)


def _lobe(mu, s1, s2):
    return np.exp(-0.5 * ((LAM - mu) / np.where(LAM < mu, s1, s2)) ** 2)


XBAR = 1.056 * _lobe(599.8, 37.9, 31.0) + 0.362 * _lobe(442.0, 16.0, 26.7) - 0.065 * _lobe(501.1, 20.4, 26.2)
YBAR = 0.821 * _lobe(568.8, 46.9, 40.5) + 0.286 * _lobe(530.9, 16.3, 31.1)
ZBAR = 1.217 * _lobe(437.0, 11.8, 36.0) + 0.681 * _lobe(459.0, 26.0, 13.8)
XYZ_TO_2020 = np.array([[1.7166512, -0.3556708, -0.2533663],
                        [-0.6666844, 1.6164812, 0.0157685],
                        [0.0176399, -0.0427706, 0.9421031]])


def planck(kelvin):
    lam = LAM * 1e-9
    return 1.0 / (lam ** 5 * (np.exp(1.438777e-2 / (lam * kelvin)) - 1.0))


def xyz(spd):
    return np.array([(spd * XBAR).sum(), (spd * YBAR).sum(), (spd * ZBAR).sum()])


def xy(spd):
    v = xyz(spd)
    return v[:2] / v.sum()


def _edge(nm, width):
    return 1.0 / (1.0 + np.exp(-(LAM - nm) / width))


def _band(nm, sigma):
    return np.exp(-0.5 * ((LAM - nm) / sigma) ** 2)


# Transmission of the four glasses. Red: a ruby glass, long pass from 610 nm. Amber-red (the lamp of SECONDS, whose
# unlit glass is browner than the red one of DAYS): long pass from 590 nm. Green: a signal green, a band around
# 528 nm. Blue: a cobalt glass, a band around 450 nm that also passes the far red.
GLASS = {
    "days.red": 0.90 * _edge(612.0, 7.0),
    "seconds.red": 0.90 * _edge(592.0, 8.0),
    "days.green": 0.60 * _band(528.0, 34.0) + 0.01,
    "days.blue": 0.70 * _band(450.0, 39.0) + 0.25 * _edge(700.0, 10.0) + 0.007,
}


def lamp_on():
    """{lamp id: (r, g, b)} in linear Rec.2020, the red lamp of DAYS at peak 1."""
    src = planck(LAMP_K)
    rgb = {k: np.maximum(XYZ_TO_2020 @ xyz(src * t), 0.0) for k, t in GLASS.items()}
    scale = 1.0 / rgb["days.red"].max()
    return {k: tuple(float(x) for x in v * scale) for k, v in rgb.items()}


def main():
    checks = (("equal energy", np.ones_like(LAM), (0.3333, 0.3333)),
              ("black body 2856 K", planck(2856.0), (0.4476, 0.4074)),
              ("black body 6500 K", planck(6500.0), (0.3135, 0.3237)))
    for name, spd, want in checks:
        got = xy(spd)
        print(f"check {name:18s} xy ({got[0]:.4f}, {got[1]:.4f})  known ({want[0]:.4f}, {want[1]:.4f})")
        assert abs(got[0] - want[0]) < 0.002 and abs(got[1] - want[1]) < 0.002, name
    src = planck(LAMP_K)
    white = xyz(src)[1]
    red = xyz(src * GLASS["days.red"])[1]
    on = lamp_on()
    for k, t in GLASS.items():
        v = xyz(src * t)
        c = v[:2] / v.sum()
        print(f"{k:12s} xy ({c[0]:.3f}, {c[1]:.3f})  luminous transmittance {100 * v[1] / white:4.1f} %"
              f" ({v[1] / red:4.2f} of the red lamp)  Rec.2020 ({on[k][0]:.3f}, {on[k][1]:.3f}, {on[k][2]:.3f})")


if __name__ == "__main__":
    main()
