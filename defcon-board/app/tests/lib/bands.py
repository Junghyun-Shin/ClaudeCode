"""Test plates with emitters whose layer is stored as several full-resolution tiles, one above the other
("bands"), written with the pipeline's own PlateWriter:

    bands.py <pipeline_dir> <out_dir>

The writer (pipeline/common/plate_writer.py) splits a tile into two bands of half its height when its PNG is
larger than plate_writer.MAX_TILE_BYTES (28 MiB), and each band again while it is still too large and has 64
rows or more. Every band is a tile of its own: its own file, rectangle and value scale (vmax). On the baked
plates only one layer is that large (room.fill of the 4k tier). Here the limit is lowered while an emitter
is written, so that the writer's own code splits pictures of a few thousand pixels. Nothing in the writer
is changed, and the limit is put back after each emitter.

Two plates with the same pictures are written, each with an index.json and one tier named "p":

    <out_dir>/split/    the pictures below, split into bands as listed
    <out_dir>/whole/    the same pictures written with the writer's own limit: one tile each

    room.key, room.fill  full plate, two bands each. Their bands share rectangles (as on the 4k plate), so
                         the engine draws the upper bands in one batch and the lower bands in another.
    tri                  full plate, three bands: the upper half compresses well and stays whole, the lower
                         half is split again
    quad                 a cropped layer in four bands (both halves are split again); every border lies on
                         an odd row
    crop                 a cropped layer with an odd left edge, width and height: bands of 65 and 66 rows
    mix                  an emitter with two tiles: a layer in two bands (of 64 and 65 rows) and a
                         low-resolution tile stretched over the whole plate
    one.full, one.band, one.low, one.spot
                         emitters with a single 1:1 tile beside them: over the whole plate, over exactly the
                         rectangle of an upper band and of a lower band (they join those batches), and a small
                         one across the border of the bands
    one.far, one.wide    emitters with a single stretched tile (one.far shares its geometry with the
                         stretched tile of mix)

The bands of an emitter differ in brightness (up to 40 times), so each has a vmax of its own. Most pictures
are noise: every pixel and channel has its own value, so a band that is drawn one row or one column off, or
decoded with the vmax of its neighbour, gives an error as large as the picture. It is not a picture of the
device and nothing in the runtime depends on it.
"""
import json
import os
import sys

import numpy as np

W, H = 96, 150

# Emitter id -> heights of the bands its layer must come out in on the "split" plate.
BANDS = {
    "room.key": [75, 75],
    "room.fill": [75, 75],
    "tri": [75, 37, 38],
    "quad": [36, 36, 36, 36],
    "crop": [65, 66],
    "mix": [64, 65],
}


def noise(rng, h, w, lo, hi):
    return rng.uniform(lo, hi, (h, w, 3)).astype(np.float32)


def plaid(rng, h, w, lo, hi, bx=3, by=5):
    """Blocks of bx x by pixels of one value: compresses well and still shows a shift by one pixel."""
    v = rng.uniform(lo, hi, ((h + by - 1) // by, (w + bx - 1) // bx, 3))
    return np.repeat(np.repeat(v, by, axis=0), bx, axis=1)[:h, :w].astype(np.float32)


def smooth(h, w, a, b, colour):
    ys, xs = np.mgrid[0:h, 0:w].astype(np.float64)
    f = 0.03 + 0.05 * (np.sin(a * (xs + 0.5) / w) * np.cos(b * (ys + 0.5) / h)) ** 2
    return (f[..., None] * np.array(colour, float)).astype(np.float32)


def pictures():
    """[(emitter id, kind, [(image, rect [x, y, w, h])])], the same for both plates."""
    rng = np.random.default_rng(20240607)
    rows = lambda parts: np.concatenate(parts, axis=0)  # noqa: E731
    key = rows([noise(rng, 75, W, 0.5, 2.0), noise(rng, 75, W, 0.01, 0.05)])
    fill = noise(rng, H, W, 0.2, 0.4) * np.linspace(1.0, 0.25, H, dtype=np.float32)[:, None, None]
    tri = rows([plaid(rng, 75, W, 0.05, 0.3), noise(rng, 37, W, 0.1, 0.9), noise(rng, 38, W, 0.03, 0.27)])
    quad = rows([noise(rng, 36, 86, 0.1, 1.0) * g for g in (1.2, 0.03, 0.4, 0.1)]).astype(np.float32)
    crop = rows([noise(rng, 65, 71, 0.05, 0.6), noise(rng, 66, 71, 0.15, 1.8)])
    near = rows([noise(rng, 64, 60, 0.02, 0.2), noise(rng, 65, 60, 0.3, 0.8)])
    return [
        ("room.key", "room", [(key, [0, 0, W, H])]),
        ("room.fill", "room", [(fill, [0, 0, W, H])]),
        ("tri", "lamp", [(tri, [0, 0, W, H])]),
        ("quad", "lamp", [(quad, [5, 3, 86, 144])]),
        ("crop", "lamp", [(crop, [13, 8, 71, 131])]),
        ("mix", "lamp", [(near, [20, 11, 60, 129]), (smooth(30, 24, 5.0, 3.0, [1.0, 0.5, 0.2]), [0, 0, W, H])]),
        ("one.full", "lamp", [(plaid(rng, H, W, 0.01, 0.08), [0, 0, W, H])]),
        ("one.band", "lamp", [(noise(rng, 75, W, 0.05, 0.25), [0, 0, W, 75])]),
        ("one.low", "lamp", [(noise(rng, 75, W, 0.05, 0.25), [0, 75, W, 75])]),
        ("one.spot", "lamp", [(noise(rng, 31, 41, 0.1, 1.0), [30, 60, 41, 31])]),
        ("one.far", "lamp", [(smooth(30, 24, 2.0, 7.0, [0.3, 0.6, 1.0]), [0, 0, W, H])]),
        ("one.wide", "lamp", [(smooth(21, 19, 4.0, 4.0, [0.4, 1.0, 0.4]), [10, 20, 70, 100])]),
    ]


def main():
    pipeline_dir, out_dir = sys.argv[1:3]
    sys.path.insert(0, pipeline_dir)
    from common import codec, display, plate_writer  # noqa: E402

    sizes_seen = {}

    def png_bytes(img):
        """Size of the PNG the writer stores for a tile (PlateWriter._write_tile)."""
        key = (img.__array_interface__["data"][0], img.shape)  # the rows of one picture, looked at many times
        if key not in sizes_seen:
            sizes_seen[key] = len(codec.png16_bytes(codec.encode_log16(img, float(max(img.max(), 1e-6)))))
        return sizes_seen[key]

    def parts(img, depth=0):
        """The tile, its halves and their halves: everything the writer may come to look at."""
        out = [img]
        if depth < 2 and img.shape[0] >= 64:
            hh = img.shape[0] // 2
            out += parts(img[:hh], depth + 1) + parts(img[hh:], depth + 1)
        return out

    def heights_at(img, limit):
        """Heights of the bands the writer makes of a tile at a byte limit (PlateWriter.add_emitter)."""
        if png_bytes(img) > limit and img.shape[0] >= 64:
            hh = img.shape[0] // 2
            return heights_at(img[:hh], limit) + heights_at(img[hh:], limit)
        return [img.shape[0]]

    def limit_for(eid, img, heights):
        """A byte limit at which the writer splits `img` into bands of these heights."""
        sizes = sorted({png_bytes(p) for p in parts(img)})
        for a, b in zip(sizes, sizes[1:]):
            limit = (a + b) // 2
            if heights_at(img, limit) == heights:
                return limit
        raise SystemExit(f"{eid}: no byte limit splits this picture into bands of {heights} rows (PNG sizes {sizes})")

    default_limit = plate_writer.MAX_TILE_BYTES
    summary = {}
    for plate in ("split", "whole"):
        pw = plate_writer.PlateWriter(os.path.join(out_dir, plate, "p"), "p", W, H)
        sizes_seen.clear()  # (the pictures of the last plate are gone, and with them their addresses)
        for eid, kind, tiles in pictures():
            want = BANDS[eid] if plate == "split" and eid in BANDS else [tiles[0][0].shape[0]]
            limit = limit_for(eid, tiles[0][0], want) if len(want) > 1 else default_limit
            plate_writer.MAX_TILE_BYTES = limit
            try:
                pw.add_emitter(eid, kind, tiles)
            finally:
                plate_writer.MAX_TILE_BYTES = default_limit
            written = pw.emitters[-1]["tiles"]
            got = [t["size"][1] for t in written[:len(want)]]
            if got != want or len(written) != len(want) + len(tiles) - 1:
                raise SystemExit(f"{plate}/{eid}: the writer made bands of {[t['size'][1] for t in written]} rows, wanted {want}")
            if plate == "split" and len(want) > 1:
                summary[eid] = {"limit": int(limit), "bytes": [t["bytes"] for t in written[:len(want)]]}
        pw.write(synthetic=True, test_fixture=True, safe_rect=[8, 8, W - 16, H - 16], regions={},
                 display=display.resolve(dict(glare=[])), defaults={"room.key": 1.0, "room.fill": 0.6})
        plate_writer.write_index(os.path.join(out_dir, plate), ["p"])
    assert plate_writer.MAX_TILE_BYTES == default_limit
    # how the bands were made, for the test's report
    with open(os.path.join(out_dir, "bands.json"), "w") as f:
        json.dump({"writer_limit": int(default_limit), "emitters": summary}, f)


if __name__ == "__main__":
    main()
