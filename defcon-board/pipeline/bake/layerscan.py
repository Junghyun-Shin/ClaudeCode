"""Was the light of every layer sampled well? Each pass file of a bake, denoised against its own raw image.

  python -m pipeline.bake.layerscan <work>/<tier> [--all] [prefix ...]

A layer whose light was found by chance alone reaches the denoiser as speckle, and comes back with less light
than went in and without its small shadows. So it was with the blue indicator lamp before its glass was sampled
as a light (mat_lens in the scene): 11 % of the light on the face beside it was lost. The gates of `bake verify`
do not see that, because the independent renders they compare with are made in the same way. The raw image of
the same render does: it is noisy but without bias.

Each layer is split into zones by its own level (3 x 3 mean) relative to its peak: A above 10 %, B 1 to 10 %,
C 0.1 to 1 %, D 0.01 to 0.1 %. Per zone: the share of the layer's energy, energy denoised / raw, noise (rms of
raw - denoised over the mean of the zone) and the share of raw pixels at zero. A layer fails when in A, B or C
the energy differs by more than 3 % or more than a fifth of the raw pixels are zero, or when the noise in A is
above 0.3. (Measured: LED layers 0.998, 0.98 and 0.98 in A, B and C, no zeros; the blue lamp before the change
0.94 in C with a noise of 0.56, and a third of the pixels of D at zero.) Prints the failing layers, with --all
every layer, and returns 1 when one fails.
"""
import glob
import os
import sys

import numpy as np

from ..scene.render import passes, read_exr

LUM = np.array([0.2627, 0.6780, 0.0593])
ZONES = (("A", 0.1, np.inf), ("B", 0.01, 0.1), ("C", 0.001, 0.01), ("D", 0.0001, 0.001))
ENERGY_TOL, ZERO_MAX, NOISE_A_MAX = 0.03, 0.2, 0.3


def mean3(a):
    p = np.pad(a, ((1, 1), (1, 1)), mode="edge")
    return sum(p[i:i + a.shape[0], j:j + a.shape[1]] for i in range(3) for j in range(3)) / 9.0


def scan(path):
    """(fails, text) for one pass file; None when it holds no raw image."""
    ps = passes(read_exr(path))
    if "Noisy Image" not in ps:
        return None
    d = ps["Combined"].astype(np.float64) @ LUM
    n = ps["Noisy Image"].astype(np.float64) @ LUM
    peak, total = mean3(d).max(), n.sum()
    out = [f"{os.path.basename(path)[:-4]:18s} {d.shape[1]:4d} x {d.shape[0]:<4d} all {d.sum() / total:.4f}"]
    fails = False
    for z, lo, hi in ZONES:
        m = (d > lo * peak) & (d <= hi * peak)
        if m.sum() < 16 or n[m].sum() <= 0:
            out.append(f"{z} -")
            continue
        ratio = d[m].sum() / n[m].sum()
        noise = np.sqrt(((n[m] - d[m]) ** 2).mean()) / d[m].mean()
        zero = float((n[m] <= 0).mean())
        bad = (z != "D" and (abs(ratio - 1.0) > ENERGY_TOL or zero > ZERO_MAX)) or (z == "A" and noise > NOISE_A_MAX)
        fails |= bad
        out.append(f"{z} {n[m].sum() / total:.3f} {ratio:.3f} noise {noise:.2f} zero {zero:.2f}{' !' if bad else ''}")
    return fails, "   ".join(out)


def main(argv):
    every = "--all" in argv
    argv = [a for a in argv if a != "--all"]
    work, prefixes = argv[0], tuple(argv[1:])
    rows = []
    for f in sorted(glob.glob(os.path.join(work, "*.exr"))):
        name = os.path.basename(f)[:-4]
        if name.startswith("check") or name.endswith(".part") or (prefixes and not name.startswith(prefixes)):
            continue
        r = scan(f)
        if r is None:
            print(f"{name}: no raw image in the file")
            continue
        rows.append(r)
    failed = sum(1 for bad, _ in rows if bad)
    print(f"{len(rows)} layers, {failed} failing (zone: share of energy, denoised / raw, noise, raw pixels at zero)")
    for bad, line in rows:
        if bad or every:
            print(line)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
