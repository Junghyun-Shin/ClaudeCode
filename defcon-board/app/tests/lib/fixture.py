"""A small multi-tier test plate, written with the pipeline's own PlateWriter (so it is in the exact runtime
format), for the engine tests that need more than one tier or a picture with known structure:

    fixture.py <pipeline_dir> <out_dir> <spec.json>

spec.json: {"tiers": [{"tier": "s", "width": 96, "height": 60}, ...]}   (width and height multiples of 4)

Every tier shows the same procedural picture at its own resolution, with every kind of tile the format has:

    room.key, room.fill      full-plate 1:1 tiles (kind "room"); room.key carries a one-pixel checkerboard
                             patch (region "checker") for the minification test
    sign                     cropped near tile + quarter-resolution far tile over the whole plate
    level.1 .. level.3       the same; the far tiles of all emitters share rect and size (group path)
    led.0.a .. led.1.c       near tiles that share one rect per module (batch path) + far tiles
    lamp.spot                near tile only
    lamp.wide                one tile stretched over a sub-rectangle by a non-integer factor (single path)
    lamp.none                an emitter whose image is zero: the writer stores no tile for it

It is not a picture of the device and nothing in the runtime depends on it.
"""
import json
import os
import sys

import numpy as np


def main():
    pipeline_dir, out_dir, spec_path = sys.argv[1:4]
    sys.path.insert(0, pipeline_dir)
    from common import display  # noqa: E402
    from common.plate_writer import PlateWriter, write_index  # noqa: E402

    spec = json.load(open(spec_path))
    names = []
    for t in spec["tiers"]:
        build(PlateWriter, display, os.path.join(out_dir, t["tier"]), t["tier"], int(t["width"]), int(t["height"]))
        names.append(t["tier"])
    write_index(out_dir, names)


def blob(u, v, cu, cv, su, sv=None):
    sv = su if sv is None else sv
    return np.exp(-0.5 * (((u - cu) / su) ** 2 + ((v - cv) / sv) ** 2))


def smooth_mask(u, v, r, width):
    """1 inside the normalized rect r = (u0, v0, u1, v1), falling to 0 over `width` towards its border."""
    d = np.minimum.reduce([u - r[0], r[2] - u, v - r[1], r[3] - v])
    t = np.clip(d / width, 0.0, 1.0)
    return t * t * (3 - 2 * t)


def px_rect(r, W, H):
    x0, y0 = int(np.floor(r[0] * W)), int(np.floor(r[1] * H))
    x1, y1 = int(np.ceil(r[2] * W)), int(np.ceil(r[3] * H))
    x0, y0, x1, y1 = max(x0, 0), max(y0, 0), min(x1, W), min(y1, H)
    return x0, y0, x1, y1


def near_far(field, u, v, r, W, H, scale=4):
    """Full-resolution near tile cropped to r plus a low-resolution far tile over the whole plate."""
    m = smooth_mask(u, v, r, 0.04)[..., None]
    x0, y0, x1, y1 = px_rect(r, W, H)
    near = (field * m)[y0:y1, x0:x1]
    far_full = field * (1 - m)
    far = far_full.reshape(H // scale, scale, W // scale, scale, 3).mean(axis=(1, 3))
    return [(near, [x0, y0, x1 - x0, y1 - y0]), (far, [0, 0, W, H])]


def build(PlateWriter, display, out_dir, tier, W, H):
    assert W % 4 == 0 and H % 4 == 0
    ys, xs = np.mgrid[0:H, 0:W].astype(np.float64)
    u, v = (xs + 0.5) / W, (ys + 0.5) / H
    pw = PlateWriter(out_dir, tier, W, H)
    rgb = lambda f, c: (f[..., None] * np.array(c, float)).astype(np.float32)  # noqa: E731

    # ---- room lights: full-plate 1:1 tiles ----
    key = 0.10 + 0.08 * u + 0.04 * np.sin(6 * np.pi * v) * np.cos(4 * np.pi * u)
    checker = (0.06, 0.62, 0.26, 0.92)
    cx0, cy0, cx1, cy1 = px_rect(checker, W, H)
    cx0, cy0 = cx0 + (cx0 & 1), cy0 + (cy0 & 1)  # even origin and even size: every 2x2 block has the same mean
    cx1, cy1 = cx1 - ((cx1 - cx0) & 1), cy1 - ((cy1 - cy0) & 1)
    key[cy0:cy1, cx0:cx1] = np.where(((xs + ys) % 2 == 0)[cy0:cy1, cx0:cx1], 0.02, 0.30)
    pw.add_emitter("room.key", "room", [(rgb(key, [1.0, 0.95, 0.85]), [0, 0, W, H])], name="key")
    fill = 0.03 + 0.03 * v + 0.01 * u * v
    pw.add_emitter("room.fill", "room", [(rgb(fill, [0.7, 0.85, 1.0]), [0, 0, W, H])], name="fill")

    # ---- sign and number panels: near + far ----
    sign_rect = (0.30, 0.34, 0.70, 0.56)
    f = 1.5 * blob(u, v, 0.5, 0.45, 0.10, 0.035) + 0.01 / (1 + ((u - 0.5) ** 2 + (v - 0.45) ** 2) / 0.02)
    pw.add_emitter("sign", "sign", near_far(rgb(f, [1.0, 0.18, 0.12]), u, v, (0.22, 0.26, 0.78, 0.64), W, H))
    level_rects = {}
    for n, cu in ((1, 0.74), (2, 0.5), (3, 0.26)):
        r = (cu - 0.09, 0.70, cu + 0.09, 0.90)
        level_rects[n] = r
        f = 2.0 * blob(u, v, cu, 0.80, 0.035, 0.05) + 0.008 / (1 + ((u - cu) ** 2 + (v - 0.8) ** 2) / 0.03)
        pw.add_emitter(f"level.{n}", "level", near_far(rgb(f, [1.0, 0.86, 0.62]), u, v, (cu - 0.16, 0.60, cu + 0.16, 1.0), W, H), level=n)

    # ---- LED groups: two modules, three groups each; near tiles of a module share one rect ----
    modules = {0: (0.10, 0.06, 0.50, 0.32), 1: (0.50, 0.06, 0.90, 0.32)}
    for k, mr in modules.items():
        for gi, g in enumerate("abc"):
            cu = mr[0] + (mr[2] - mr[0]) * (0.25 + 0.25 * gi)
            cv = 0.19 + 0.03 * (gi - 1)
            d2 = (u - cu) ** 2 + ((v - cv) * H / W) ** 2
            f = 6.0 * np.exp(-d2 / (2 * 0.012 ** 2)) + 0.4 * np.exp(-d2 / (2 * 0.03 ** 2)) + 0.004 / (1 + d2 / 0.01)
            near = (mr[0] - 0.06, mr[1] - 0.05, mr[2] + 0.06, mr[3] + 0.08)
            pw.add_emitter(f"led.{k}.{g}", "led", near_far(rgb(f, [1.0, 0.03, 0.0]), u, v, near, W, H), digit=k, group=g)

    # ---- lamps ----
    spot = (0.80, 0.36, 0.96, 0.60)
    f = 3.0 * blob(u, v, 0.88, 0.48, 0.015, 0.024) * smooth_mask(u, v, spot, 0.03)
    x0, y0, x1, y1 = px_rect(spot, W, H)
    pw.add_emitter("lamp.spot", "lamp", [(rgb(f, [0.1, 1.0, 0.1])[y0:y1, x0:x1], [x0, y0, x1 - x0, y1 - y0])], name="spot")
    # one tile at a lower resolution over a sub-rectangle, with a non-integer scale factor in both directions
    wide = (0.04, 0.30, 0.40, 0.62)
    x0, y0, x1, y1 = px_rect(wide, W, H)
    tw, th = max(2, int(round((x1 - x0) / 2.7))), max(2, int(round((y1 - y0) / 3.3)))
    yy, xx = np.mgrid[0:th, 0:tw].astype(np.float64)
    f = 0.05 + 0.25 * np.sin(np.pi * (xx + 0.5) / tw) * np.sin(np.pi * (yy + 0.5) / th) ** 2
    pw.add_emitter("lamp.wide", "lamp", [(rgb(f, [0.2, 0.3, 1.0]), [x0, y0, x1 - x0, y1 - y0])], name="wide")
    pw.add_emitter("lamp.none", "lamp", [(np.zeros((4, 4, 3), np.float32), [0, 0, 4, 4])], name="none")

    # ---- regions (deliberately not on whole pixels), with one nested pair ----
    to_px = lambda r: [r[0] * W, r[1] * H, (r[2] - r[0]) * W, (r[3] - r[1]) * H]  # noqa: E731
    regions = {f"level.{n}": to_px(r) for n, r in level_rects.items()}
    regions["sign"] = to_px(sign_rect)
    regions["module.0"] = to_px(modules[0])
    regions["module.1"] = to_px(modules[1])
    regions["led.0.b"] = to_px((0.27, 0.15, 0.33, 0.23))  # inside module.0: the smaller region wins
    regions["checker"] = [cx0, cy0, cx1 - cx0, cy1 - cy0]
    safe = to_px((0.085, 0.045, 0.915, 0.925))
    disp = display.resolve(dict(exposure=1.2, glare=[[40.0, 0.06]]))
    pw.write(synthetic=True, test_fixture=True, safe_rect=safe, regions=regions, display=disp,
             defaults={"room.key": 1.0, "room.fill": 0.6, "sign": 0.4})


if __name__ == "__main__":
    main()
