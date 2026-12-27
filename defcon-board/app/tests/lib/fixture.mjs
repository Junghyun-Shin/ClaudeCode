// The multi-tier test plate (see fixture.py): built once with the pipeline's own plate writer and cached.

import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CACHE_DIR, PIPELINE_DIR, ensureDir } from "./paths.mjs";
import { pythonPath } from "./python.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "fixture.py");

/** Tiers of the default fixture: small enough that a software GPU handles all of them in well under a second. */
export const FIXTURE_TIERS = [
  { tier: "s", width: 96, height: 60 },
  { tier: "m", width: 192, height: 120 },
  { tier: "l", width: 384, height: 240 },
];

/** Name under which openBrowser({ mounts: { [FIXTURE_MOUNT]: fixture.dir } }) serves the fixture. */
export const FIXTURE_MOUNT = "fixture";
/** platesUrl of the mounted fixture, relative to the harness page. */
export const FIXTURE_PLATES_URL = `../../__mount/${FIXTURE_MOUNT}/`;

/**
 * Build (or reuse) the fixture plate.
 * @param {Array<{tier: string, width: number, height: number}>} [tiers]
 * @returns {Promise<{dir: string, tiers: object[], index: object, manifest(tier: string): object,
 *                    tierDir(tier: string): string, cached: boolean}>}
 */
export async function getFixture(tiers = FIXTURE_TIERS) {
  const spec = { tiers };
  const h = crypto.createHash("sha256");
  for (const f of [SCRIPT, path.join(PIPELINE_DIR, "common", "plate_writer.py"), path.join(PIPELINE_DIR, "common", "codec.py"), path.join(PIPELINE_DIR, "common", "display.py")]) {
    h.update(fs.readFileSync(f));
  }
  h.update(JSON.stringify(spec));
  const dir = path.join(ensureDir(CACHE_DIR), `fixture-${h.digest("hex").slice(0, 20)}`);
  let cached = true;
  if (!fs.existsSync(path.join(dir, "index.json"))) {
    cached = false;
    const tmp = `${dir}.tmp-${process.pid}`;
    fs.rmSync(tmp, { recursive: true, force: true });
    ensureDir(tmp);
    const specFile = path.join(tmp, "spec.json");
    fs.writeFileSync(specFile, JSON.stringify(spec));
    await new Promise((resolve, reject) => {
      execFile(
        pythonPath(),
        [SCRIPT, PIPELINE_DIR, tmp, specFile],
        { maxBuffer: 16 * 1024 * 1024, env: { ...process.env, OMP_NUM_THREADS: "1", OPENBLAS_NUM_THREADS: "1", PYTHONDONTWRITEBYTECODE: "1" } },
        (err, stdout, stderr) => (err ? reject(new Error(`fixture.py failed: ${err.message}\n${stderr}`)) : resolve(stdout)),
      );
    });
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(tmp, dir);
  }
  const manifests = new Map();
  return {
    dir,
    tiers,
    cached,
    index: JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8")),
    tierDir: (tier) => path.join(dir, tier),
    manifest(tier) {
      if (!manifests.has(tier)) manifests.set(tier, JSON.parse(fs.readFileSync(path.join(dir, tier, "manifest.json"), "utf8")));
      return manifests.get(tier);
    },
  };
}

/** A lighting state of the fixture that uses every kind of tile, with RGB weights. */
export function fixtureWeights() {
  return {
    "room.key": 1,
    "room.fill": [0.6, 0.55, 0.7],
    sign: 0.4,
    "level.2": [1, 0.9, 0.8],
    "led.0.a": 0.96,
    "led.0.c": 0.96,
    "led.1.b": [0.96, 0.9, 0.9],
    "lamp.spot": 0.5,
    "lamp.wide": [0.3, 0.6, 0.9],
    "lamp.none": 1,
  };
}
