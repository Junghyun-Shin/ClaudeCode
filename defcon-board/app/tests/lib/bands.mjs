// The band test plates (see bands.py): two small plates with the same pictures, one with layers split into
// bands by the pipeline's own plate writer, one with whole tiles. Built once and cached.

import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CACHE_DIR, PIPELINE_DIR, ensureDir } from "./paths.mjs";
import { pythonPath } from "./python.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "bands.py");

/** The one tier of each of the two plates. */
export const BANDS_TIER = "p";

/**
 * Build (or reuse) the two plates.
 * @returns {Promise<{dir: string, cached: boolean, made: object,
 *                    mounts: Object<string, string>,
 *                    split: {plateDir: string, platesUrl: string, manifest: object},
 *                    whole: {plateDir: string, platesUrl: string, manifest: object}}>}
 *          mounts: for openBrowser({ mounts }); platesUrl: the createEngine option, relative to the harness
 *          page; plateDir: the tier's directory (manifest.json and layers/); made: bands.json of bands.py
 */
export async function getBandPlates() {
  const h = crypto.createHash("sha256");
  for (const f of [SCRIPT, path.join(PIPELINE_DIR, "common", "plate_writer.py"), path.join(PIPELINE_DIR, "common", "codec.py"), path.join(PIPELINE_DIR, "common", "display.py")]) {
    h.update(fs.readFileSync(f));
  }
  const dir = path.join(ensureDir(CACHE_DIR), `bands-${h.digest("hex").slice(0, 20)}`);
  let cached = true;
  if (!fs.existsSync(path.join(dir, "bands.json"))) {
    cached = false;
    const tmp = `${dir}.tmp-${process.pid}`;
    fs.rmSync(tmp, { recursive: true, force: true });
    ensureDir(tmp);
    await new Promise((resolve, reject) => {
      execFile(
        pythonPath(),
        [SCRIPT, PIPELINE_DIR, tmp],
        { maxBuffer: 16 * 1024 * 1024, env: { ...process.env, OMP_NUM_THREADS: "1", OPENBLAS_NUM_THREADS: "1", PYTHONDONTWRITEBYTECODE: "1" } },
        (err, stdout, stderr) => (err ? reject(new Error(`bands.py failed: ${err.message}\n${stderr}`)) : resolve(stdout)),
      );
    });
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(tmp, dir);
  }
  const plate = (name) => {
    const plateDir = path.join(dir, name, BANDS_TIER);
    return {
      plateDir,
      platesUrl: `../../__mount/bands-${name}/`,
      manifest: JSON.parse(fs.readFileSync(path.join(plateDir, "manifest.json"), "utf8")),
    };
  };
  return {
    dir,
    cached,
    made: JSON.parse(fs.readFileSync(path.join(dir, "bands.json"), "utf8")),
    mounts: { "bands-split": path.join(dir, "split"), "bands-whole": path.join(dir, "whole") },
    split: plate("split"),
    whole: plate("whole"),
  };
}
