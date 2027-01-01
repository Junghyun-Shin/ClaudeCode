"""Bake the emitter-basis plate: one path-traced, scene-linear layer per emitter from the fixed front view.

Light transport is linear, so the picture for any state of the device is a weighted sum of these layers
(docs/RUNTIME_SPEC.md). Each layer is rendered with only its own emitter switched on:

  room.key, room.fill     full plate, denoised (Open Image Denoise guided by albedo and normal)
  led.<k>.<g>             one render per LED group, cropped to the neighbourhood of its LEDs inside the window
                          of that module (measured: nothing of an LED's light leaves the window by more than
                          one LED pitch), denoised. One group per render, because the halo of an LED on the
                          glass is found by light sampling, and 13 groups in one render share those samples
                          (measured: 13 % noise in the halo at 2048 samples)
  level.<n>, sign         cropped to the panel / the sign, denoised
  label                   the lamps behind the four labels of the unit, cropped to the row of labels, denoised
  lamp.*                  cropped to the neighbourhood of the lamp, denoised

The denoiser was checked against 4096-sample renders: it keeps the LED dots (core within 0.4 %) and lowers the
faint halo around them by 2 to 4 % (it removes fireflies, which carry energy). Of a lit indicator lamp it keeps
the glass within 1 % and the ring and the face with the screws beside it within 2.5 % (the blue and the SECONDS
lamp at 512 samples), provided the glass is sampled as a light (mat_lens in the scene): before that the blue
lamp lost 11 % on the face beside it, and the shadows of its screws. The gates of `verify` do not see such a
loss, because the check renders are made in the same way; `python -m pipeline.bake.layerscan <work>/<tier>`
does, by comparing every layer with the raw image of its own render.

Usage (from the defcon-board directory, with the bpy virtualenv):
  python -m pipeline.bake.bake render   --tier 2k --work <dir> [--quality final|draft|final4k] [--only name,name]
                                        [--skip prefix,prefix] [--no-check] [--force]
  python -m pipeline.bake.bake assemble --tier 2k --work <dir> --plates <plates_dir> [--from-tier 2k]
  python -m pipeline.bake.bake verify   --tier 2k --work <dir> --plates <plates_dir> [--png out.png]
  python -m pipeline.bake.bake index    --plates <plates_dir> 1k 2k

`render` skips passes whose EXR already exists, so it can be interrupted and resumed. `assemble --tier 1k
--from-tier 2k` writes a smaller tier by exact box filtering of the linear layers of a larger one. With the
4k tier: `render --tier 4k --quality final4k`, `assemble --tier 4k` and `verify --tier 4k`, then `assemble` and
`verify` for 2k and 1k with `--from-tier 4k`, and `index` with all three.
"""
import argparse
import json
import math
import os
import subprocess
import sys
import time

import numpy as np

from ..common import display as D
from ..common import layout as L
from ..common.plate_writer import PlateWriter, write_index

ALIGN = 4                      # crop rectangles are multiples of this many pixels (exact 2x / 4x box filtering)
WIN_W, WIN_Y0, WIN_Y1 = 13.7, -1.03, 7.27        # pipeline/scene/build.py
LABEL_W, LABEL_Y0, LABEL_Y1 = 17.1, -6.03, -1.73
RAIL_X = [13.97, 32.94, 51.88]
RAIL_W, TRIM_W = 0.70, 0.60
DISPLAY = dict(exposure=1.0, contrast=1.2, outset_strength=0.7, glare=[[2.0, 0.05], [12.0, 0.03]])
DEFAULTS = {"room.key": 1.0, "room.fill": 1.0, "sign": 0.0, "label": 1.0}
REF_STATE = "03002234:3"
LED_REACH = 3.5                # LED pitches around the LEDs of a group that its layer covers
REGION_TOL = 0.02              # gate: energy of every region of the recomposed state against the check render

QUALITY = {
    #          room spp, local denoised spp, led spp, lamp spp, check spp
    "draft": dict(room=96, local=128, led=96, lamp=128, check=64),
    "final": dict(room=320, local=768, led=512, lamp=512, check=128),
    # for the 4k tier: half the samples of "final" on four times the pixels, so twice the samples on every
    # part of the picture; the tiers made from it by box filtering have 4 and 16 of its pixels in one
    "final4k": dict(room=160, local=384, led=256, lamp=256, check=64),
}


def window_rect(m):
    cells = [(L.UNIT_X0 + TRIM_W, RAIL_X[0] - RAIL_W / 2), (RAIL_X[0] + RAIL_W / 2, RAIL_X[1] - RAIL_W / 2),
             (RAIL_X[1] + RAIL_W / 2, RAIL_X[2] - RAIL_W / 2), (RAIL_X[2] + RAIL_W / 2, L.UNIT_X1 - TRIM_W)]
    c = (cells[m][0] + cells[m][1]) / 2
    return (c - WIN_W / 2, WIN_Y0, c + WIN_W / 2, WIN_Y1)


def crop_px(g, rect, margin):
    """Board rectangle plus margin -> integer pixel crop (x0, y0, x1, y1), aligned to ALIGN, inside the plate."""
    x0, y0 = L.to_px(g, rect[0] - margin, rect[1] - margin)
    x1, y1 = L.to_px(g, rect[2] + margin, rect[3] + margin)
    x0 = max(0, int(math.floor(x0 / ALIGN)) * ALIGN)
    y0 = max(0, int(math.floor(y0 / ALIGN)) * ALIGN)
    x1 = min(g["width"], int(math.ceil(x1 / ALIGN)) * ALIGN)
    y1 = min(g["height"], int(math.ceil(y1 / ALIGN)) * ALIGN)
    return (x0, y0, x1, y1)


def plan(tier, quality):
    """List of render passes: dict(name, emitters, crop, samples, denoise, groups)."""
    g = L.plate_geometry(tier)
    q = QUALITY[quality]
    out = [dict(name="room.key", emitters=["room.key"], crop=None, samples=q["room"], denoise=1, groups=0),
           dict(name="room.fill", emitters=["room.fill"], crop=None, samples=q["room"], denoise=1, groups=0)]
    for k in range(L.N_DIGITS):
        wx0, wy0, wx1, wy1 = crop_px(g, window_rect(k // 2), 1.0)
        for grp in L.LED_GROUPS:
            xs = [L.digit_x(k) + c for c, r in L.GROUP_DOTS[grp]]
            ys = [float(r) for c, r in L.GROUP_DOTS[grp]]
            x0, y0, x1, y1 = crop_px(g, (min(xs), min(ys), max(xs), max(ys)), LED_REACH)
            out.append(dict(name=f"led.{k}.{grp}", emitters=[f"led.{k}.{grp}"],
                            crop=(max(x0, wx0), max(y0, wy0), min(x1, wx1), min(y1, wy1)), samples=q["led"],
                            denoise=1, groups=0))
    for i, n in enumerate(L.LEVELS):
        out.append(dict(name=f"level.{n}", emitters=[f"level.{n}"], crop=crop_px(g, L.panel_rect(i), 1.0),
                        samples=q["local"], denoise=1, groups=0))
    out.append(dict(name="sign", emitters=["sign"], crop=crop_px(g, L.SIGN, 1.0), samples=q["local"], denoise=1,
                    groups=0))
    label_row = (window_rect(0)[0] + (WIN_W - LABEL_W) / 2, LABEL_Y0, window_rect(3)[2] - (WIN_W - LABEL_W) / 2, LABEL_Y1)
    out.append(dict(name="label", emitters=["label"], crop=crop_px(g, label_row, 1.5), samples=q["local"], denoise=1,
                    groups=0))
    for nm, (cx, cy) in L.LAMPS.items():
        out.append(dict(name=f"lamp.{nm}", emitters=[f"lamp.{nm}"], crop=crop_px(g, (cx, cy, cx, cy), 6.0),
                        samples=q["lamp"], denoise=1, groups=0))
    return g, out


def exr_path(work, tier, name):
    return os.path.join(work, tier, name + ".exr")


def run_render(out_prefix, res, emitters, crop, samples, denoise, groups, seed=0, state=None, log=None):
    cmd = [sys.executable, "-m", "pipeline.scene.render", "--view", "front", "--res", f"{res[0]}x{res[1]}",
           "--samples", str(samples), "--denoise", str(denoise), "--groups", str(groups), "--half", "0",
           "--seed", str(seed), "--out", out_prefix]
    if emitters is not None:
        cmd += ["--emitters", ",".join(emitters)]
    if state:
        cmd += ["--state", state]
    if crop:
        cmd += ["--crop", ",".join(str(v) for v in crop)]
    t0 = time.time()
    p = subprocess.run(cmd, capture_output=True, text=True)
    if p.returncode != 0 or not os.path.exists(out_prefix + ".exr"):
        sys.stderr.write(p.stdout[-3000:] + "\n" + p.stderr[-3000:] + "\n")
        raise SystemExit(f"render failed: {' '.join(cmd)}")
    dt = time.time() - t0
    if log:
        log(f"{os.path.basename(out_prefix):22s} {samples:5d} spp  {dt:7.1f} s")
    return dt


def cmd_render(a):
    g, passes_ = plan(a.tier, a.quality)
    os.makedirs(os.path.join(a.work, a.tier), exist_ok=True)
    only = set(a.only.split(",")) if a.only else None
    skip = tuple(x for x in a.skip.split(",") if x)
    res = (g["width"], g["height"])
    logf = open(os.path.join(a.work, a.tier, "render.log"), "a")

    def log(s):
        print(s, flush=True)
        logf.write(s + "\n")
        logf.flush()

    for p in passes_:
        if (only and p["name"] not in only) or (skip and p["name"].startswith(skip)):
            continue
        path = exr_path(a.work, a.tier, p["name"])
        if os.path.exists(path) and not a.force:
            continue
        tmp = path[:-4] + ".part"
        run_render(tmp, res, p["emitters"], p["crop"], p["samples"], p["denoise"], p["groups"], log=log)
        os.replace(tmp + ".exr", path)
        for ext in (".png", ".json"):
            if os.path.exists(tmp + ext):
                os.replace(tmp + ext, path[:-4] + ext)
    if (not only or "check" in only) and not a.no_check:
        path = exr_path(a.work, a.tier, "check")
        if not os.path.exists(path) or a.force:
            tmp = path[:-4] + ".part"
            run_render(tmp, res, None, None, QUALITY[a.quality]["check"], 1, 0, seed=7, state=REF_STATE, log=log)
            os.replace(tmp + ".exr", path)
            for ext in (".png", ".json"):
                if os.path.exists(tmp + ext):
                    os.replace(tmp + ext, path[:-4] + ext)
    if (not only or "check_all" in only) and not a.no_check:
        # second independent render: every emitter on (all LED groups, all five numerals, sign, indicator lamps)
        path = exr_path(a.work, a.tier, "check_all")
        if not os.path.exists(path) or a.force:
            tmp = path[:-4] + ".part"
            run_render(tmp, res, ["all"], None, QUALITY[a.quality]["check"], 1, 0, seed=11, log=log)
            os.replace(tmp + ".exr", path)
            for ext in (".png", ".json"):
                if os.path.exists(tmp + ext):
                    os.replace(tmp + ext, path[:-4] + ext)
    json.dump(dict(tier=a.tier, quality=a.quality, passes=passes_), open(os.path.join(a.work, a.tier, "plan.json"), "w"),
              indent=1)


def load_pass(work, tier, p):
    """Return {emitter id: float32 HxWx3} for one render pass (the crop region only)."""
    from ..scene.render import passes as exr_passes, read_exr
    ps = exr_passes(read_exr(exr_path(work, tier, p["name"])))
    out = {}
    if p["groups"]:
        for eid in p["emitters"]:
            out[eid] = ps["Combined_" + eid.replace(".", "_")]
    else:
        out[p["emitters"][0]] = ps["Combined"]
    return out


def box_down(img, f):
    h, w = img.shape[:2]
    assert h % f == 0 and w % f == 0, (img.shape, f)
    return img.reshape(h // f, f, w // f, f, 3).mean(axis=(1, 3))


def support(img, thr, pad, align):
    """Bounding box (x0, y0, x1, y1) of max channel > thr, padded and aligned; None when empty."""
    m = img.max(axis=2) > thr
    if not m.any():
        return None
    ys, xs = np.where(m.any(1))[0], np.where(m.any(0))[0]
    y0, y1 = max(0, ys[0] - pad), min(img.shape[0], ys[-1] + 1 + pad)
    x0, x1 = max(0, xs[0] - pad), min(img.shape[1], xs[-1] + 1 + pad)
    x0, y0 = (x0 // align) * align, (y0 // align) * align
    x1 = min(img.shape[1], -(-x1 // align) * align)
    y1 = min(img.shape[0], -(-y1 // align) * align)
    return x0, y0, x1, y1


KIND = {"room": "room", "led": "led", "level": "level", "sign": "sign", "label": "label", "lamp": "lamp"}
THRESH = 2e-6                   # scene-linear; below this a layer is treated as empty (cropped away)


def cmd_assemble(a):
    src = a.from_tier or a.tier
    f = int(round(L.TIERS[src] / L.TIERS[a.tier]))
    assert abs(L.TIERS[src] / L.TIERS[a.tier] - f) < 1e-9 and f >= 1
    g = L.plate_geometry(a.tier)
    plan_src = json.load(open(os.path.join(a.work, src, "plan.json")))
    out_dir = os.path.join(a.plates, a.tier)
    if os.path.isdir(os.path.join(out_dir, "layers")):
        for fn in os.listdir(os.path.join(out_dir, "layers")):
            os.remove(os.path.join(out_dir, "layers", fn))
    pw = PlateWriter(out_dir, a.tier, g["width"], g["height"])
    stats = []
    layers = {}
    for p in plan_src["passes"]:
        imgs = load_pass(a.work, src, p)
        crop = p["crop"] or (0, 0, g["width"] * f, g["height"] * f)
        for eid, img in imgs.items():
            assert img.shape[0] == crop[3] - crop[1] and img.shape[1] == crop[2] - crop[0], (eid, img.shape, crop)
            img = np.nan_to_num(np.maximum(img.astype(np.float64), 0.0))
            layers[eid] = (img, crop)
    for eid in L.emitter_ids():
        img, crop = layers[eid]
        if eid.startswith("room."):
            sub, rect = img, (0, 0, img.shape[1], img.shape[0])
        else:
            b = support(img, THRESH, pad=2 * f, align=ALIGN)
            if b is None:
                raise SystemExit(f"layer {eid} is empty")
            sub, rect = img[b[1]:b[3], b[0]:b[2]], b
        if f > 1:
            sub = box_down(sub, f)
        x0, y0 = (crop[0] + rect[0]) // f, (crop[1] + rect[1]) // f
        kind = KIND[eid.split(".")[0]]
        info = {}
        if kind == "led":
            _, k, grp = eid.split(".")
            info = dict(digit=int(k), group=grp)
        elif kind == "level":
            info = dict(level=int(eid.split(".")[1]))
        elif kind in ("lamp", "room"):
            info = dict(name=eid.split(".", 1)[1])
        pw.add_emitter(eid, kind, [(sub.astype(np.float32), [x0, y0, sub.shape[1], sub.shape[0]])], **info)
        stats.append((eid, sub.shape[1], sub.shape[0], float(sub.max())))
    def rpx(rect):
        return [round(float(v), 3) for v in L.rect_px(g, rect)]

    regions = {f"level.{lvl}": rpx(L.panel_rect(i)) for i, lvl in enumerate(L.LEVELS)}
    regions["sign"] = rpx(L.SIGN)
    for m, nm in enumerate(["days", "hours", "minutes", "seconds"]):
        x0 = L.UNIT_X0 + m * L.MODULE_DX
        regions[f"module.{nm}"] = rpx((x0, L.UNIT_Y0, x0 + L.MODULE_DX, L.UNIT_Y1))
    safe = (L.UNIT_X0 - L.SAFE_MARGIN, L.UNIT_Y0 - L.SAFE_MARGIN, L.UNIT_X1 + L.SAFE_MARGIN, L.PANEL_Y1 + L.SAFE_MARGIN)
    man = pw.write(board=dict(px_per_unit=g["ppu"], origin_px=list(g["origin"])), safe_rect=rpx(safe),
                   regions=regions, display=D.resolve(DISPLAY), defaults=DEFAULTS,
                   bake=dict(source_tier=src, quality=plan_src["quality"], renderer="Cycles (path tracing)",
                             reference_state=REF_STATE))
    print(f"{a.tier}: {man['width']} x {man['height']}, {len(man['emitters'])} emitters, {man['bytes'] / 1e6:.1f} MB")
    for eid, w, h, mx in stats:
        if not eid.startswith("led.") or eid.endswith(".a"):
            print(f"  {eid:18s} {w:5d} x {h:4d}  max {mx:9.4f}")


def compare(label, acc, chk, man, png=""):
    """Recomposed state `acc` against an independent render `chk` (both scene-linear, plate size). True = pass."""
    b = 16
    H, W = acc.shape[:2]
    A = acc[:H // b * b, :W // b * b].reshape(H // b, b, W // b, b, 3).mean(axis=(1, 3))
    C = chk[:H // b * b, :W // b * b].reshape(H // b, b, W // b, b, 3).mean(axis=(1, 3))
    lum = np.array([0.2627, 0.6780, 0.0593])
    ya, yc = A @ lum, C @ lum
    m = yc > 2e-3
    rel = (ya[m] - yc[m]) / yc[m]
    print(f"{label}: recomposition vs independent render ({b} px block means, {int(m.sum())} blocks above 0.002):")
    print(f"  mean rel {rel.mean():+.4f}  rms {np.sqrt((rel ** 2).mean()):.4f}  p99 |rel| {np.percentile(np.abs(rel), 99):.4f}  "
          f"max |rel| {np.abs(rel).max():.4f}")
    print(f"  total energy ratio {ya.sum() / yc.sum():.5f}")
    # Region by region: a layer that is wrong as a whole (for example a lamp whose light group is biased) shows
    # here even when the plate-wide numbers look fine.
    yaf, ycf = acc @ lum, chk @ lum
    worst = 0.0
    for name, rect in sorted(man["regions"].items()):
        x, y, rw, rh = (int(round(v)) for v in rect)
        ra = yaf[y:y + rh, x:x + rw].sum() / max(ycf[y:y + rh, x:x + rw].sum(), 1e-12)
        worst = max(worst, abs(ra - 1.0))
        print(f"  region {name:16s} recomposed / rendered {ra:.4f}")
    da = D.to_srgb8(acc, man["display"], plate_width=W).astype(np.float64)
    dc = D.to_srgb8(chk, man["display"], plate_width=W).astype(np.float64)
    print(f"  display image: mean abs difference {np.abs(da - dc).mean():.3f} / 255, p99 {np.percentile(np.abs(da - dc), 99):.1f}")
    if png:
        from PIL import Image
        Image.fromarray(D.to_srgb8(acc, man["display"], plate_width=W)).save(png)
        print("  wrote", png)
    ok = abs(rel.mean()) < 0.01 and np.sqrt((rel ** 2).mean()) < 0.03 and worst < REGION_TOL
    print(f"GATE {label} (mean < 1 %, rms < 3 %, every region within {REGION_TOL * 100:.0f} %):", "PASS" if ok else "FAIL")
    return ok


def cmd_verify(a):
    """Gates: (1) every tile decodes to its checksum, (2) the reference state recomposed from the plate equals
    an independent render of that state (block means and regions), (3) the same with every emitter on, which
    exercises every layer of the plate."""
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    from .. import reference_composite as RC
    from ..scene.render import passes as exr_passes, read_exr
    plate = os.path.join(a.plates, a.tier)
    man = json.load(open(os.path.join(plate, "manifest.json")))
    src = a.from_tier or man.get("bake", {}).get("source_tier", a.tier)
    f = int(round(L.TIERS[src] / L.TIERS[a.tier]))

    def check(name):
        chk = exr_passes(read_exr(exr_path(a.work, src, name)))["Combined"].astype(np.float64)
        return box_down(chk, f) if f > 1 else chk

    digs, lvl = REF_STATE.split(":")
    w = RC.default_weights(man, tuple(int(c) for c in digs), int(lvl))
    # the independent check render has no supply sag: use weight 1 for the lit LEDs
    w = {k: (1.0 if k.startswith("led.") else v) for k, v in w.items()}
    man, acc = RC.accumulate(plate, w)                    # asserts every checksum of the tiles it reads
    ok = compare(f"state {REF_STATE}", acc, check("check"), man, a.png)
    if os.path.exists(exr_path(a.work, src, "check_all")):
        man, acc = RC.accumulate(plate, {e["id"]: 1.0 for e in man["emitters"]})
        png = (os.path.splitext(a.png)[0] + "_all.png") if a.png else ""
        ok = compare("every emitter on", acc, check("check_all"), man, png) and ok
    else:
        print("no check_all render in the work directory: the all-on gate was not run")
    return 0 if ok else 1


def cmd_index(a):
    write_index(a.plates, a.tiers)
    print(open(os.path.join(a.plates, "index.json")).read())


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("render")
    r.add_argument("--tier", default="2k")
    r.add_argument("--work", required=True)
    r.add_argument("--quality", default="final", choices=sorted(QUALITY))
    r.add_argument("--only", default="", help="comma-separated pass names")
    r.add_argument("--skip", default="", help="comma-separated name prefixes to leave out, e.g. room.")
    r.add_argument("--force", action="store_true")
    r.add_argument("--no-check", action="store_true")
    s = sub.add_parser("assemble")
    s.add_argument("--tier", default="2k")
    s.add_argument("--from-tier", default="")
    s.add_argument("--work", required=True)
    s.add_argument("--plates", required=True)
    v = sub.add_parser("verify")
    v.add_argument("--tier", default="2k")
    v.add_argument("--from-tier", default="")
    v.add_argument("--work", required=True)
    v.add_argument("--plates", required=True)
    v.add_argument("--png", default="")
    i = sub.add_parser("index")
    i.add_argument("--plates", required=True)
    i.add_argument("tiers", nargs="+")
    a = ap.parse_args()
    return {"render": cmd_render, "assemble": cmd_assemble, "verify": cmd_verify, "index": cmd_index}[a.cmd](a)


if __name__ == "__main__":
    sys.exit(main() or 0)
