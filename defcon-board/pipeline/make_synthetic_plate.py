"""Generate a SYNTHETIC stand-in plate (schematic board drawn with numpy) in the exact runtime format.

It exists so the web runtime can be developed and tested before the path-traced bake is available. It uses the
measured board layout, every emitter id, cropped near tiles, quarter-resolution far tiles and several tiers.

Usage: make_synthetic_plate.py <plates_dir> [tiers...]
"""
import sys

import numpy as np
from scipy import ndimage as ndi

sys.path.insert(0, __file__.rsplit("/", 1)[0])
from common import layout as L  # noqa: E402
from common import display as D  # noqa: E402
from common.plate_writer import PlateWriter, write_index  # noqa: E402

LED_RGB = np.array([1.0, 0.02, 0.0])
WARM = np.array([1.0, 0.86, 0.62])
LAMP_RGB = {"days.red": [1, 0.03, 0.0], "days.green": [0.1, 1, 0.1], "days.blue": [0.05, 0.2, 1], "seconds.red": [1, 0.03, 0]}


def grids(g):
    ys, xs = np.mgrid[0:g["height"], 0:g["width"]].astype(np.float32)
    return (xs + 0.5 - g["origin"][0]) / g["ppu"], (ys + 0.5 - g["origin"][1]) / g["ppu"]


def box(X, Y, r, soft=0.08):
    fx = np.clip((X - r[0]) / soft, 0, 1) * np.clip((r[2] - X) / soft, 0, 1)
    fy = np.clip((Y - r[1]) / soft, 0, 1) * np.clip((r[3] - Y) / soft, 0, 1)
    return fx * fy


def disc(X, Y, cx, cy, rad, soft=0.08):
    return np.clip((rad - np.hypot(X - cx, Y - cy)) / soft, 0, 1)


def feather(X, Y, r, width):
    """1 inside rect r, falling smoothly to 0 at its border over `width` units."""
    d = np.minimum.reduce([X - r[0], r[2] - X, Y - r[1], r[3] - Y])
    t = np.clip(d / width, 0, 1)
    return t * t * (3 - 2 * t)


def near_far(g, X, Y, field, near_rect, far_scale=4, feather_w=1.5):
    """Split a full-plate field into a full-resolution near tile and a low-resolution far tile."""
    m = feather(X, Y, near_rect, feather_w)[..., None]
    px = L.rect_px(g, near_rect)
    x0, y0 = int(np.floor(px[0])), int(np.floor(px[1]))
    x1, y1 = int(np.ceil(px[0] + px[2])), int(np.ceil(px[1] + px[3]))
    x0, y0, x1, y1 = max(x0, 0), max(y0, 0), min(x1, g["width"]), min(y1, g["height"])
    near = (field * m)[y0:y1, x0:x1]
    far_full = field * (1 - m)
    h, w = far_full.shape[:2]
    far = far_full.reshape(h // far_scale, far_scale, w // far_scale, far_scale, 3).mean(axis=(1, 3))
    return [(near, [x0, y0, x1 - x0, y1 - y0]), (far, [0, 0, w, h])]


def build(plates_dir, tier):
    g = L.plate_geometry(tier)
    X, Y = grids(g)
    W, H = g["width"], g["height"]
    pw = PlateWriter(f"{plates_dir}/{tier}", tier, W, H)
    rng = np.random.default_rng(7)

    # ---- albedo-like schematic of the scene (used by the room lights) ----
    wall = 0.10 + 0.02 * np.sin(X * 2.6) * np.sin(Y * 3.9)
    slots = (np.abs(((X / 2.45) % 1) - 0.5) < 0.22) & (np.abs(((Y / 1.63) % 1) - 0.5) < 0.12)
    alb = np.repeat(wall[..., None], 3, 2) * np.array([0.8, 0.95, 1.0])
    alb[slots] *= 0.25
    unit = box(X, Y, (L.UNIT_X0, L.UNIT_Y0, L.UNIT_X1, L.UNIT_Y1))[..., None]
    alb = alb * (1 - unit) + unit * np.array([0.06, 0.07, 0.08])
    for m in range(4):
        x0 = L.UNIT_X0 + m * L.MODULE_DX
        plate = box(X, Y, (x0 + 0.7, -6.4, x0 + 17.8, -2.05))[..., None]
        alb = alb * (1 - plate) + plate * 0.012
        text = box(X, Y, (x0 + 3.5, -5.8, x0 + 15.0, -2.6))[..., None] * (np.sin(X * 4.0) > -0.3)[..., None]
        alb = alb * (1 - text) + text * np.array([0.62, 0.60, 0.50])
        win = box(X, Y, (x0 + 2.5, -1.4, x0 + 16.2, 6.9))[..., None]
        alb = alb * (1 - win) + win * 0.006
        rail = box(X, Y, (x0 - 0.35, L.UNIT_Y0, x0 + 0.35, L.UNIT_Y1 - 0.5))[..., None]
        alb = alb * (1 - rail) + rail * 0.22
    sign = box(X, Y, L.SIGN)[..., None]
    alb = alb * (1 - sign) + sign * np.array([0.35, 0.03, 0.02])
    for i in range(5):
        r = L.panel_rect(i)
        fr = box(X, Y, r)[..., None]
        inner = box(X, Y, (r[0] + 0.4, r[1] + 0.4, r[2] - 0.4, r[3] - 0.4))[..., None]
        alb = alb * (1 - fr) + fr * np.array([0.20, 0.21, 0.16])
        alb = alb * (1 - inner) + inner * 0.012
        gl = box(X, Y, (r[0] + 3.2, r[1] + 1.8, r[2] - 3.2, r[3] - 1.8))[..., None] * (np.abs(((Y - r[1]) % 3.2) - 1.6) > 0.5)[..., None]
        alb = alb * (1 - gl) + gl * np.array([0.30, 0.36, 0.42])
    key_shade = np.clip(0.75 - 0.012 * (Y - 14) + 0.004 * (X - 33), 0.15, 1.2)[..., None]
    pw.add_emitter("room.key", "room", [((alb * key_shade * np.array([0.95, 1.0, 1.0])).astype(np.float32), [0, 0, W, H])], name="key")
    pw.add_emitter("room.fill", "room", [((alb * 0.35 * np.array([0.6, 0.85, 1.0])).astype(np.float32), [0, 0, W, H])], name="fill")

    # ---- LED groups ----
    for k in range(L.N_DIGITS):
        m = k // 2
        near_rect = (L.UNIT_X0 + m * L.MODULE_DX - 1.5, L.UNIT_Y0 - 1.5, L.UNIT_X0 + (m + 1) * L.MODULE_DX + 1.5, L.UNIT_Y1 + 3.0)
        for grp in L.LED_GROUPS:
            f = np.zeros((H, W), np.float32)
            for (c, r) in L.GROUP_DOTS[grp]:
                cx, cy = L.digit_x(k) + c, float(r)
                tol = 1.0 + 0.08 * rng.standard_normal()
                d2 = (X - cx) ** 2 + (Y - cy) ** 2
                f += tol * (6.0 * disc(X, Y, cx, cy, 0.30, 0.10) + 0.5 * np.exp(-d2 / (2 * 0.35 ** 2))
                            + 0.012 * np.exp(-d2 / (2 * 3.0 ** 2)) + 0.0025 / (1 + d2 / 60.0))
            pw.add_emitter(f"led.{k}.{grp}", "led", near_far(g, X, Y, f[..., None] * LED_RGB, near_rect), digit=k, group=grp)

    # ---- number panels ----
    for i, lvl in enumerate(L.LEVELS):
        r = L.panel_rect(i)
        gl = box(X, Y, (r[0] + 3.2, r[1] + 1.8, r[2] - 3.2, r[3] - 1.8)) * (np.abs(((Y - r[1]) % 3.2) - 1.6) > 0.5)
        cx, cy = (r[0] + r[2]) / 2, (r[1] + r[3]) / 2
        d2 = (X - cx) ** 2 + (Y - cy) ** 2
        f = 2.2 * gl + 0.02 * np.exp(-d2 / (2 * 9.0 ** 2)) + 0.004 / (1 + d2 / 300.0)
        near_rect = (r[0] - 4, r[1] - 4, r[2] + 4, r[3] + 4)
        pw.add_emitter(f"level.{lvl}", "level", near_far(g, X, Y, f[..., None] * WARM, near_rect), level=lvl)

    # ---- sign ----
    s = L.SIGN
    face = box(X, Y, (s[0] + 0.4, s[1] + 0.4, s[2] - 0.4, s[3] - 0.4))
    letters = box(X, Y, (s[0] + 2.6, s[1] + 1.1, s[2] - 2.6, s[3] - 1.1)) * (np.sin((X - s[0]) * 1.37) > -0.2)
    cx, cy = (s[0] + s[2]) / 2, (s[1] + s[3]) / 2
    d2 = ((X - cx) / 2.5) ** 2 + (Y - cy) ** 2
    f = (face * (1 - letters))[..., None] * np.array([0.9, 0.05, 0.03]) + letters[..., None] * np.array([1.6, 1.45, 1.2]) \
        + (0.015 * np.exp(-d2 / (2 * 6.0 ** 2)) + 0.003 / (1 + d2 / 200.0))[..., None] * np.array([1.0, 0.25, 0.2])
    pw.add_emitter("sign", "sign", near_far(g, X, Y, f, (s[0] - 5, s[1] - 5, s[2] + 5, s[3] + 5)))

    # ---- label lights: the lamps behind the four label plates of the unit ----
    f = np.zeros((H, W), np.float32)
    for m in range(4):
        cx = L.UNIT_X0 + (m + 0.5) * L.MODULE_DX
        f += box(X, Y, (cx - 7.5, -5.4, cx + 7.5, -2.4)) * (np.sin((X - cx) * 2.1) > -0.1)
    row = (L.UNIT_X0, -7.5, L.UNIT_X1, -0.3)
    pw.add_emitter("label", "label", near_far(g, X, Y, f[..., None] * np.array([0.30, 0.27, 0.20]), row)[:1])

    # ---- indicator lamps ----
    for name, (cx, cy) in L.LAMPS.items():
        d2 = (X - cx) ** 2 + (Y - cy) ** 2
        f = 3.0 * disc(X, Y, cx, cy, 0.5, 0.15) + 0.3 * np.exp(-d2 / (2 * 0.6 ** 2)) + 0.004 * np.exp(-d2 / (2 * 4.0 ** 2))
        near_rect = (cx - 9, cy - 9, cx + 9, cy + 9)
        pw.add_emitter(f"lamp.{name}", "lamp", near_far(g, X, Y, f[..., None] * np.array(LAMP_RGB[name]), near_rect)[:1], name=name)

    regions = {f"level.{lvl}": L.rect_px(g, L.panel_rect(i)) for i, lvl in enumerate(L.LEVELS)}
    regions["sign"] = L.rect_px(g, L.SIGN)
    for m, nm in enumerate(["days", "hours", "minutes", "seconds"]):
        x0 = L.UNIT_X0 + m * L.MODULE_DX
        regions[f"module.{nm}"] = L.rect_px(g, (x0, L.UNIT_Y0, x0 + L.MODULE_DX, L.UNIT_Y1))
    safe = (L.UNIT_X0 - L.SAFE_MARGIN, L.UNIT_Y0 - L.SAFE_MARGIN, L.UNIT_X1 + L.SAFE_MARGIN, L.PANEL_Y1 + L.SAFE_MARGIN)
    disp = D.resolve(dict(exposure=1.0, glare=[[2.0, 0.05], [12.0, 0.03]]))
    return pw.write(synthetic=True, board=dict(px_per_unit=g["ppu"], origin_px=list(g["origin"])),
                    safe_rect=L.rect_px(g, safe), regions=regions, display=disp,
                    defaults={"room.key": 1.0, "room.fill": 1.0, "sign": 1.0, "label": 1.0})


if __name__ == "__main__":
    plates_dir = sys.argv[1]
    tiers = sys.argv[2:] or ["1k", "2k"]
    for t in tiers:
        man = build(plates_dir, t)
        print(t, man["width"], man["height"], "emitters", len(man["emitters"]), "bytes", man["bytes"])
    write_index(plates_dir, tiers)
