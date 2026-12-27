"""Numpy reference of the runtime picture: weighted sum of emitter tiles, then the display transform.

Usage:
  reference_composite.py <plate_dir> <weights.json|default> <out.npz> [--display srgb|p3] [--peak 1] [--no-glare]
                         [--png preview.png]

weights.json: {"emitter id": number | [r, g, b], ...}; missing ids are zero. "default" lights the reference
state (countdown 03 00 22 34, DEFCON 3, room lights and sign on).
Outputs in the npz: acc (H x W x 3 float32, linear Rec.2020), disp (display-linear), srgb8.
"""
import json
import sys

import cv2
import numpy as np

sys.path.insert(0, __file__.rsplit("/", 1)[0])
from common import codec, display, layout  # noqa: E402


def default_weights(man, digits=(0, 3, 0, 0, 2, 2, 3, 4), level=3):
    w = dict(man.get("defaults", {}))
    n_lit = 0
    lit = []
    for k, n in enumerate(digits):
        segs = layout.SEGMENTS[n]
        for g in layout.LED_GROUPS:
            on = (g in segs) if len(g) == 1 else any(s in segs for s in layout.JUNCTIONS[g])
            if on:
                lit.append(f"led.{k}.{g}")
                n_lit += len(layout.GROUP_DOTS[g])
    sag = 1.0 - 0.04 * n_lit / 160.0
    for i in lit:
        w[i] = sag
    w[f"level.{level}"] = 1.0
    return w


def load_tile(plate_dir, t, eps):
    code = codec.read_png16(f"{plate_dir}/{t['file']}")
    assert codec.checksum(code) == t["sum"], t["file"]
    return codec.decode_log16(code, t["vmax"], eps)


def accumulate(plate_dir, weights):
    man = json.load(open(f"{plate_dir}/manifest.json"))
    eps = man["codec"]["eps"]
    acc = np.zeros((man["height"], man["width"], 3), np.float64)
    for e in man["emitters"]:
        w = weights.get(e["id"], 0.0)
        w = np.array([w, w, w], float) if np.isscalar(w) else np.array(w, float)
        if not w.any():
            continue
        for t in e["tiles"]:
            img = load_tile(plate_dir, t, eps).astype(np.float64)
            x, y, rw, rh = t["rect"]
            if [img.shape[1], img.shape[0]] != [rw, rh]:
                img = cv2.resize(img, (rw, rh), interpolation=cv2.INTER_LINEAR)
            acc[y:y + rh, x:x + rw] += img * w
    return man, acc


if __name__ == "__main__":
    plate_dir, wfile, out = sys.argv[1:4]
    args = sys.argv[4:]
    disp = args[args.index("--display") + 1] if "--display" in args else "srgb"
    peak = float(args[args.index("--peak") + 1]) if "--peak" in args else 1.0
    man = json.load(open(f"{plate_dir}/manifest.json"))
    weights = default_weights(man) if wfile == "default" else json.load(open(wfile))
    man, acc = accumulate(plate_dir, weights)
    params = dict(man["display"])
    if "--no-glare" in args:
        params["glare"] = []
    d = display.display_transform(acc, params, disp, peak, man["width"])
    s8 = np.clip(np.round(display.srgb_oetf(np.clip(d, 0, 1)) * 255), 0, 255).astype(np.uint8)
    np.savez_compressed(out, acc=acc.astype(np.float32), disp=d.astype(np.float32), srgb8=s8)
    if "--png" in args:
        cv2.imwrite(args[args.index("--png") + 1], s8[..., ::-1])
    print("acc max", float(acc.max()), "mean", float(acc.mean()), "disp mean", float(d.mean()))
