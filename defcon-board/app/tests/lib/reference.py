"""Reference data for the engine tests, computed with the pipeline's own reference implementation.

    reference.py <pipeline_dir> <plate_dir> <job.json> <out_dir>

job.json:
    {"sets": {"default": "default",                         reference state: default_weights(manifest)
              "scalar": {"room.key": 0.7, ...},             weights: id -> number | [r, g, b]
              "broken": {"weights": "default", "skip_tiles": ["layers/sign.0.0.png"]},    tiles left out
              "dark": {"weights": {...}, "acc_only": true}},           only acc_<set>.f32 is written
     "displays": ["srgb", "p3"], "peaks": [1, 4],
     "variants": [{"name": "soft", "set": "default", "display": "srgb", "peak": 1,
                   "params": {"contrast": 1.1, "outset": null}}],       overrides of manifest.display
     "glare": true,                                         also write the image after glare (default true)
     "sixteen_bit_floor": ["default"],                      sets for which the best result of a 16-bit
                                                            accumulation target is measured (see below)
     "codec_samples": ["layers/room.key.0.0.png", ...],
     "half_values": "/path/values.f32"}

For every weight set this writes (little-endian raw arrays, rows top to bottom, RGB interleaved):

    weights_<set>.json                       the weights that were used
    acc_<set>.f32                            reference_composite.accumulate()
    glare_<set>.f32                          display.glare(max(0, exposure * acc), manifest kernels)
    disp_<set>_<display>_p<peak>_g<0|1>.f32  display.display_transform(), glare off / on
    srgb8_<set>_<display>.u8                 display.to_srgb8() with the manifest's display parameters

for every variant:      var_<name>.f32       display.display_transform() with the overridden parameters,
                        varglare_<name>.f32  display.glare() with the overridden parameters
for every codec sample: codes_<n>.u16 (codec.read_png16), half_<n>.u16 (decode_log16 -> float16 bits).

"sixteen_bit_floor" adds meta.sets[<set>].sixteen_bit_floor[<display>_p<peak>] = {"tiles": e1, "once": e2}:
the largest absolute difference to disp_<set>_<display>_p<peak>_g0 of the image developed (glare off) from

    tiles   the exact sum of the tiles after they were rounded to half floats (the tile textures of spec
            section 4): what a 32-bit accumulation target holds,
    once    that sum rounded once to the nearest half float: the best a 16-bit accumulation target can hold.

Everything is computed by pipeline/reference_composite.py and pipeline/common/*; this file only drives them
(tiles are decoded once and reused for all weight sets).
"""
import json
import os
import sys

import numpy as np


def main():
    pipeline_dir, plate_dir, job_path, out_dir = sys.argv[1:5]
    sys.path.insert(0, pipeline_dir)
    import reference_composite as rc  # noqa: E402
    from common import codec, display  # noqa: E402

    job = json.load(open(job_path))
    os.makedirs(out_dir, exist_ok=True)
    man = json.load(open(f"{plate_dir}/manifest.json"))
    width, height = man["width"], man["height"]
    eps = man["codec"]["eps"]

    # Decode every tile once with the reference decoder; accumulate() calls load_tile per weight set.
    original_load_tile = rc.load_tile
    cache = {}
    skip = set()

    def load_tile_cached(pdir, t, e):
        key = t["file"]
        if key not in cache:
            cache[key] = original_load_tile(pdir, t, e)
        if key in skip:  # "the picture without it": a tile that failed its checksum contributes nothing
            return np.zeros_like(cache[key])
        return cache[key]

    rc.load_tile = load_tile_cached

    displays = job.get("displays", [])
    peaks = job.get("peaks", [])
    meta = {"width": width, "height": height, "sets": {}, "displays": displays, "peaks": peaks,
            "display": man["display"], "codec_samples": [], "variants": {}}
    accs = {}
    for name, spec in job.get("sets", {}).items():
        skip.clear()
        acc_only = False
        if isinstance(spec, dict) and "weights" in spec:  # wrapper form (no emitter is called "weights")
            skip.update(spec.get("skip_tiles", []))
            acc_only = bool(spec.get("acc_only"))
            spec = spec["weights"]
        weights = rc.default_weights(man) if spec == "default" else spec
        json.dump(weights, open(f"{out_dir}/weights_{name}.json", "w"))
        _, acc = rc.accumulate(plate_dir, weights)
        skip.clear()
        accs[name] = acc
        acc.astype("<f4").tofile(f"{out_dir}/acc_{name}.f32")
        params = display.resolve(man["display"])
        x = np.maximum(acc * params["exposure"], 0.0)
        info = {"acc_max": float(acc.max()), "acc_mean": float(acc.mean()), "disp": {}}
        if acc_only:
            meta["sets"][name] = info
            print(f"set {name}: acc max {info['acc_max']:.4f} mean {info['acc_mean']:.5f} (accumulation only)", flush=True)
            continue
        if job.get("glare", True):
            g = display.glare(x, params["glare"], width)
            g.astype("<f4").tofile(f"{out_dir}/glare_{name}.f32")
            info["energy_ratio"] = float(g.sum() / x.sum()) if x.sum() > 0 else 1.0
            info["glare_effect"] = float(np.abs(g - x).mean())
        for disp in displays:
            for peak in peaks:
                for glare_on in (0, 1):
                    p = dict(man["display"])
                    if not glare_on:
                        p["glare"] = []
                    d = display.display_transform(acc, p, disp, float(peak), width)
                    key = f"{disp}_p{peak}_g{glare_on}"
                    d.astype("<f4").tofile(f"{out_dir}/disp_{name}_{key}.f32")
                    info["disp"][key] = {"mean": float(d.mean()), "max": float(d.max())}
            s8 = display.to_srgb8(acc, man["display"], disp, width)
            s8.tofile(f"{out_dir}/srgb8_{name}_{disp}.u8")
        meta["sets"][name] = info
        print(f"set {name}: acc max {info['acc_max']:.4f} mean {info['acc_mean']:.5f}", flush=True)

    def to_half(a):
        with np.errstate(over="ignore"):
            return np.clip(a, -65504.0, 65504.0).astype(np.float16).astype(np.float32)

    for name in job.get("sixteen_bit_floor", []):
        rc.load_tile = lambda pdir, t, e: to_half(load_tile_cached(pdir, t, e))
        _, exact = rc.accumulate(plate_dir, json.load(open(f"{out_dir}/weights_{name}.json")))
        rc.load_tile = load_tile_cached
        once = to_half(exact).astype(np.float64)
        floor = {}
        for disp in displays:
            for peak in peaks:
                p = dict(man["display"])
                p["glare"] = []
                d0 = display.display_transform(accs[name], p, disp, float(peak), width)
                floor[f"{disp}_p{peak}"] = {
                    "tiles": float(np.abs(display.display_transform(exact, p, disp, float(peak), width) - d0).max()),
                    "once": float(np.abs(display.display_transform(once, p, disp, float(peak), width) - d0).max()),
                }
        meta["sets"][name]["sixteen_bit_floor"] = floor
        print(f"set {name}: 16-bit floor " + " ".join(f"{k}={v['once']:.3e}" for k, v in floor.items()), flush=True)

    for v in job.get("variants", []):
        acc = accs[v["set"]]
        p = dict(man["display"])
        p.update(v.get("params", {}))
        d = display.display_transform(acc, p, v.get("display", "srgb"), float(v.get("peak", 1)), width)
        d.astype("<f4").tofile(f"{out_dir}/var_{v['name']}.f32")
        r = display.resolve(p)
        x = np.maximum(acc * r["exposure"], 0.0)
        g = display.glare(x, r["glare"], width)
        g.astype("<f4").tofile(f"{out_dir}/varglare_{v['name']}.f32")
        meta["variants"][v["name"]] = {
            "mean": float(d.mean()), "max": float(d.max()), "outset": np.asarray(r["outset"], float).tolist(),
            "energy_ratio": float(g.sum() / x.sum()) if x.sum() > 0 else 1.0,
            "glare_effect": float(np.abs(g - x).mean()),
        }
        print(f"variant {v['name']}: mean {d.mean():.5f}", flush=True)

    for n, rel in enumerate(job.get("codec_samples", [])):
        tile = next(t for e in man["emitters"] for t in e["tiles"] if t["file"] == rel)
        code = codec.read_png16(f"{plate_dir}/{rel}")
        code.astype("<u2").tofile(f"{out_dir}/codes_{n}.u16")
        value = codec.decode_log16(code, tile["vmax"], eps)  # float32, as the reference decodes it
        value.astype(np.float16).view(np.uint16).astype("<u2").tofile(f"{out_dir}/half_{n}.u16")
        meta["codec_samples"].append({"file": rel, "shape": list(code.shape), "sum": codec.checksum(code)})

    half_in = job.get("half_values")
    if half_in:
        v = np.fromfile(half_in, dtype="<f4")
        with np.errstate(over="ignore"):
            v.astype(np.float16).view(np.uint16).astype("<u2").tofile(f"{out_dir}/half_values.u16")

    json.dump(meta, open(f"{out_dir}/meta.json", "w"))


if __name__ == "__main__":
    main()
