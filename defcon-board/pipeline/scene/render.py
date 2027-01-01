"""Render the board scene with Cycles.

Usage (from the repository's defcon-board directory, with the bpy virtualenv):
  python -m pipeline.scene.render --view front --res 960x600 --samples 64 --out /path/name
      [--state 03002234:3] [--emitters default|all|<comma list>|<prefix*>] [--denoise 1] [--crop x0,y0,x1,y1]
      [--groups 1] [--set key=value ...] [--seed 0] [--half 1]
Writes <out>.exr (multilayer, scene-linear Rec.2020), <out>.png (display transform) and <out>.json.
"""
import argparse
import glob
import hashlib
import json
import os
import shutil
import time

try:
    import fcntl
except ImportError:                             # no such lock on this system: the maps are drawn unguarded
    fcntl = None

t_start = time.perf_counter()
import bpy  # noqa: E402
import numpy as np  # noqa: E402

from ..common import display as D  # noqa: E402
from ..common import layout as L  # noqa: E402
from . import build, textures  # noqa: E402

REF_WORK = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "ref", "work")


def lit_groups(digits, level, sign=False, room=True, lamps=()):
    ids = []
    if room:
        ids += ["room.key", "room.fill", "label"]
    for k, d in enumerate(digits):
        if d is None:
            continue
        segs = L.SEGMENTS[d]
        for s in segs:
            ids.append(f"led.{k}.{s}")
        for j, adj in L.JUNCTIONS.items():
            if any(a in segs for a in adj):
                ids.append(f"led.{k}.{j}")
    if level:
        ids.append(f"level.{level}")
    if sign:
        ids.append("sign")
    ids += [f"lamp.{n}" for n in lamps]
    return ids


def parse_state(s):
    digs, lvl = s.split(":")
    return [None if c == "-" else int(c) for c in digs], int(lvl)


def read_exr(path):
    import OpenEXR
    f = OpenEXR.File(path, separate_channels=True)
    ch = {}
    for part in f.parts:
        for name, c in part.channels.items():
            ch[name] = np.asarray(c.pixels, dtype=np.float32)
    return ch


def passes(ch):
    """Group channels 'Layer.Pass.C' into {pass: HxWx3}."""
    out = {}
    names = {}
    for n in ch:
        base, c = n.rsplit(".", 1)
        names.setdefault(base, {})[c] = ch[n]
    for base, d in names.items():
        if all(k in d for k in "RGB"):
            out[base.split(".", 1)[1] if "." in base else base] = np.stack([d["R"], d["G"], d["B"]], -1)
    return out


def setup(scene, vl, args, cam):
    r, c = scene.render, scene.cycles
    rx, ry = (int(v) for v in args.res.lower().split("x"))
    r.resolution_x, r.resolution_y, r.resolution_percentage = rx, ry, 100
    nthreads = int(os.environ.get("DEFCON_THREADS", "0"))
    r.threads_mode = "FIXED" if nthreads > 0 else "AUTO"
    if nthreads > 0:
        r.threads = nthreads
    r.film_transparent = False
    c.device = "CPU"
    c.samples = args.samples
    c.use_adaptive_sampling = bool(args.adaptive)
    c.adaptive_threshold = args.adaptive_threshold
    c.seed = args.seed
    c.sample_clamp_direct = 0.0
    c.sample_clamp_indirect = 0.0
    c.max_bounces = args.bounces
    c.diffuse_bounces = min(args.bounces, 6)
    c.glossy_bounces = min(args.bounces, 6)
    c.transmission_bounces = args.bounces
    c.transparent_max_bounces = 16
    c.caustics_reflective = True
    c.caustics_refractive = True
    c.blur_glossy = 0.0
    c.use_light_tree = True
    c.pixel_filter_type = "BLACKMAN_HARRIS"
    c.filter_width = 1.5
    use_dn = bool(args.denoise)
    c.use_denoising = use_dn
    if use_dn:
        c.denoiser = "OPENIMAGEDENOISE"
        c.denoising_input_passes = "RGB_ALBEDO_NORMAL"
        c.denoising_prefilter = "ACCURATE"
    vl.cycles.denoising_store_passes = bool(args.store_denoising)
    if args.crop:
        x0, y0, x1, y1 = (float(v) for v in args.crop.split(","))
        r.use_border = True
        r.use_crop_to_border = True
        # Blender stores the border as 32-bit fractions and truncates fraction x size to pixels, so an exact
        # fraction can land one pixel low (0.59 x 1200 gives 707). A quarter pixel more makes the result exact.
        q = 0.25
        r.border_min_x, r.border_max_x = min((x0 + q) / rx, 1.0), min((x1 + q) / rx, 1.0)
        r.border_min_y, r.border_max_y = min((ry - y1 + q) / ry, 1.0), min((ry - y0 + q) / ry, 1.0)
    ims = r.image_settings
    ims.media_type = "MULTI_LAYER_IMAGE"
    ims.file_format = "OPEN_EXR_MULTILAYER"
    ims.color_depth = "16" if args.half else "32"
    ims.exr_codec = "ZIP"
    scene.camera = cam
    r.filepath = os.path.abspath(args.out) + ".exr"
    r.use_file_extension = False


def texture_cache(root):
    """{name: path} of the texture maps for this state of the lettering, drawn on first use.

    The maps depend on textures.py and on the fonts it reads (and on the libraries that draw them, which the
    key leaves out), so they lie in a folder named after a hash of those files: checkouts with different
    lettering share one root without reading each other's maps, and a change of textures.py needs no
    clean-up. (A cache that was taken whenever it existed gave the old lettering after such a change, without
    a message, and the bake's check renders with it.) A folder counts only when it holds every map: one that
    has lost a file is drawn again. One process draws at a time, under a lock file beside the folder: a render
    that starts meanwhile waits there and then finds the maps.
    """
    h = hashlib.sha256()
    fonts = {*textures.LABEL_FONTS.values(), textures.SMALL_FONT, textures.SIGN_FONT}
    # the project's own fonts before the system's, each by name: the same order wherever the checkout lies
    fonts = sorted(fonts, key=lambda p: (os.path.dirname(p) != textures.FONTS, os.path.basename(p)))
    for f in [textures.__file__, *fonts]:
        h.update(os.path.basename(f).encode())
        with open(f, "rb") as fh:
            h.update(fh.read())
    path = os.path.join(root, h.hexdigest()[:16])
    files = {name: os.path.join(path, name + ".png") for name in textures.names()}

    def complete():
        return all(os.path.isfile(f) for f in files.values())

    if not complete():
        os.makedirs(root, exist_ok=True)
        with open(path + ".lock", "w") as lock:
            if fcntl:
                fcntl.flock(lock, fcntl.LOCK_EX)
            if not complete():                  # not drawn by another process while this one waited
                for old in glob.glob(path + ".tmp*"):   # left by a process that was stopped while drawing
                    shutil.rmtree(old, ignore_errors=True)
                shutil.rmtree(path, ignore_errors=True)
                textures.build_all(path + ".tmp")
                os.rename(path + ".tmp", path)  # all or nothing
    return files


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--view", default="front")
    ap.add_argument("--res", default="960x600")
    ap.add_argument("--samples", type=int, default=64)
    ap.add_argument("--out", required=True)
    ap.add_argument("--state", default="03002234:3")
    ap.add_argument("--emitters", default="default")
    ap.add_argument("--denoise", type=int, default=1)
    ap.add_argument("--store-denoising", type=int, default=0)
    ap.add_argument("--crop", default="")
    ap.add_argument("--groups", type=int, default=0, help="keep the light-group passes in the view layer")
    ap.add_argument("--split-lights", type=int, default=0, help="one light group per rig light (calibration)")
    ap.add_argument("--sign", type=int, default=0, help="include the sign's internal backlight in --emitters default")
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--half", type=int, default=1)
    ap.add_argument("--bounces", type=int, default=8)
    ap.add_argument("--adaptive", type=int, default=0)
    ap.add_argument("--adaptive-threshold", type=float, default=0.01)
    ap.add_argument("--set", action="append", default=[], help="override a strength: emitter-or-class=value")
    ap.add_argument("--cfg", default="", help="JSON with build_scene keyword overrides")
    ap.add_argument("--exposure", type=float, default=1.0)
    ap.add_argument("--contrast", type=float, default=1.2)
    ap.add_argument("--glare", default="2.0:0.05,12.0:0.03")
    ap.add_argument("--outset", type=float, default=0.7,
                    help="outset strength of the display transform; the default is that of the plate (bake.py DISPLAY)")
    ap.add_argument("--save-blend", default="")
    ap.add_argument("--texcache", default=os.environ.get("DEFCON_TEXCACHE", "/tmp/defcon_texcache"),
                    help="root of the texture cache (one folder for each state of textures.py, see texture_cache)")
    args = ap.parse_args(argv)

    digits, level = parse_state(args.state)
    if args.emitters == "default":
        active = lit_groups(digits, level, sign=bool(args.sign))
    elif args.emitters == "all":
        active = L.emitter_ids()
    else:
        active = []
        for tok in args.emitters.split(","):
            if tok.endswith("*"):
                active += [e for e in L.emitter_ids() if e.startswith(tok[:-1])]
            else:
                active.append(tok)
    values = {}
    for kv in args.set:
        k, v = kv.split("=")
        values[k] = float(v)
    kw = json.loads(args.cfg) if args.cfg else {}
    if args.split_lights:
        kw["split_lights"] = True
    tex = texture_cache(args.texcache)
    t0 = time.perf_counter()
    scene, vl, cfg, sc = build.build_scene(active=active, values=values, textures=tex, **kw)
    if not args.groups:
        while len(vl.lightgroups):
            vl.lightgroups.remove(vl.lightgroups[0])
    t_build = time.perf_counter() - t0
    if args.view == "front":
        cam = build.add_camera(sc, "cam_front", "front")
    else:
        c = json.load(open(os.path.join(REF_WORK, "cameras.json")))[args.view]
        cam = build.add_camera(sc, "cam_" + args.view, (c["f"], c["rvec"], c["t"], c["cx"], c["cy"], 2000.0, 1054.0))
    setup(scene, vl, args, cam)
    if args.save_blend:
        bpy.ops.wm.save_as_mainfile(filepath=os.path.abspath(args.save_blend), check_existing=False)
    t0 = time.perf_counter()
    bpy.ops.render.render(write_still=True)
    t_render = time.perf_counter() - t0

    ch = read_exr(os.path.abspath(args.out) + ".exr")
    ps = passes(ch)
    comb = ps.get("Combined")
    if comb is None:
        comb = next(iter(ps.values()))
    glare = [[float(a), float(b)] for a, b in (g.split(":") for g in args.glare.split(","))] if args.glare else []
    # The glare of the whole frame, also in the picture of a crop (where it is made of the light inside the crop
    # alone, so light from beside it is missing): its width follows the frame, not the piece that was rendered.
    scale = int(args.res.lower().split("x")[0]) / (1920.0 if args.view == "front" else 2000.0)
    png = D.to_srgb8(comb, dict(exposure=args.exposure, contrast=args.contrast, glare=glare, outset_strength=args.outset),
                     plate_width=1920.0 * scale)
    from PIL import Image
    Image.fromarray(png).save(os.path.abspath(args.out) + ".png")
    rep = dict(view=args.view, res=args.res, samples=args.samples, active=len(active), seconds_build=round(t_build, 2),
               seconds_render=round(t_render, 2), seconds_total=round(time.perf_counter() - t_start, 2),
               passes=sorted(ps), mean=float(comb.mean()), max=float(comb.max()),
               values={k: v for k, v in cfg["values"].items() if k in active and not k.startswith("led.")},
               led=cfg["values"].get("led.0.a"),
               rss_mb=round(__import__("resource").getrusage(__import__("resource").RUSAGE_SELF).ru_maxrss / 1024.0, 1))
    json.dump(rep, open(os.path.abspath(args.out) + ".json", "w"), indent=1)
    print("RENDER_REPORT " + json.dumps(rep))


if __name__ == "__main__":
    main()
