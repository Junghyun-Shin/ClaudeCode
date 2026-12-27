"""Write an emitter-basis plate (manifest + log16 PNG tiles) for the web runtime."""
import json
import os

import numpy as np

from . import codec

MAX_TILE_BYTES = 28 * (1 << 20)


class PlateWriter:
    def __init__(self, out_dir, tier, width, height):
        self.dir, self.tier, self.w, self.h = out_dir, tier, width, height
        os.makedirs(os.path.join(out_dir, "layers"), exist_ok=True)
        self.emitters = []

    def _write_tile(self, name, img, rect):
        vmax = float(max(img.max(), 1e-6))
        code = codec.encode_log16(img, vmax)
        data = codec.png16_bytes(code)
        if len(data) > MAX_TILE_BYTES and img.shape[0] >= 64:
            return None
        rel = f"layers/{name}.png"
        with open(os.path.join(self.dir, rel), "wb") as f:
            f.write(data)
        return dict(file=rel, rect=[int(round(v)) for v in rect], size=[int(img.shape[1]), int(img.shape[0])],
                    vmax=vmax, sum=codec.checksum(code), bytes=len(data))

    def add_emitter(self, eid, kind, tiles, **info):
        """tiles: list of (img float HxWx3 linear Rec.2020, rect [x, y, w, h] in plate px). The image is
        stretched over the rect with bilinear filtering (texel centres at half-integer positions)."""
        out = []
        for ti, (img, rect) in enumerate(tiles):
            img = np.ascontiguousarray(np.maximum(img, 0.0), np.float32)
            if img.max() <= 0:
                continue
            pending = [(img, rect)]
            n = 0
            while pending:
                im, rc = pending.pop(0)
                t = self._write_tile(f"{eid}.{ti}.{n}", im, rc)
                if t is None:  # too large: split into two horizontal bands
                    hh = im.shape[0] // 2
                    sy = rc[3] / im.shape[0]
                    pending.insert(0, (im[hh:], [rc[0], rc[1] + hh * sy, rc[2], rc[3] - hh * sy]))
                    pending.insert(0, (im[:hh], [rc[0], rc[1], rc[2], hh * sy]))
                    continue
                out.append(t)
                n += 1
        self.emitters.append(dict(id=eid, kind=kind, **info, tiles=out))

    def write(self, **top):
        man = dict(format="emitter-basis/1", device="defcon-board", tier=self.tier, width=self.w, height=self.h,
                   colorspace="rec2020-linear", codec=dict(name="log16", eps=codec.EPS))
        man.update(top)
        man["emitters"] = self.emitters
        man["bytes"] = int(sum(t["bytes"] for e in self.emitters for t in e["tiles"]))
        with open(os.path.join(self.dir, "manifest.json"), "w") as f:
            json.dump(man, f, separators=(",", ":"))
        return man


def crop_to_support(img, thr, pad=2):
    """Return (cropped image, [x, y, w, h]) of the bounding box where max channel > thr."""
    m = img.max(axis=2) > thr
    if not m.any():
        return None, None
    ys, xs = np.where(m.any(1))[0], np.where(m.any(0))[0]
    y0, y1 = max(0, ys[0] - pad), min(img.shape[0], ys[-1] + 1 + pad)
    x0, x1 = max(0, xs[0] - pad), min(img.shape[1], xs[-1] + 1 + pad)
    return img[y0:y1, x0:x1], [x0, y0, x1 - x0, y1 - y0]


def write_index(plates_dir, tiers):
    idx = []
    for t in tiers:
        man = json.load(open(os.path.join(plates_dir, t, "manifest.json")))
        idx.append(dict(tier=t, path=f"{t}/manifest.json", width=man["width"], height=man["height"], bytes=man["bytes"]))
    with open(os.path.join(plates_dir, "index.json"), "w") as f:
        json.dump(dict(format="emitter-basis-index/1", tiers=idx), f, indent=1)
