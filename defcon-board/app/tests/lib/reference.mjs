// Reference data from the numpy reference implementation (pipeline/), computed once and cached on disk.

import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CACHE_DIR, PIPELINE_DIR, PLATE_DIR, ensureDir, readManifest } from "./paths.mjs";
import { pythonPath } from "./python.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DRIVER = path.join(HERE, "reference.py");

/** Deterministic PRNG (mulberry32). */
export function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The weight sets of test T3: the reference state, random scalar weights and random RGB weights, plus a
 * fourth one with the room lights off (only the device's own lamps; most of the plate is then far-field light
 * that is orders of magnitude darker than a lit LED).
 * Random weights are uniform in [0, 1.5); about one emitter in eight is left out (missing ids mean 0) and
 * the RGB sets have some zero channels, so the "skip zero weight" paths are exercised too.
 */
export function makeWeightSets(manifest = readManifest()) {
  const r1 = prng(0x5eed0001);
  const r2 = prng(0x5eed0002);
  const r3 = prng(0x5eed0003);
  const round = (v) => Math.round(v * 1e6) / 1e6;
  const scalar = {};
  const rgb = {};
  const dark = {};
  for (const e of manifest.emitters) {
    if (r1() > 0.125) scalar[e.id] = round(r1() * 1.5);
    if (r2() > 0.125) rgb[e.id] = [0, 1, 2].map(() => (r2() < 0.1 ? 0 : round(r2() * 1.5)));
    const room = e.kind === "room" || e.id.startsWith("room.");
    if (!room && r3() > 0.5) dark[e.id] = [0, 1, 2].map(() => (r3() < 0.1 ? 0 : round(r3() * 1.5)));
  }
  return { default: "default", scalar, rgb, dark: { weights: dark, acc_only: true } };
}

/**
 * Display variants for test T4 that leave the defaults: the general tone-scale branches (contrast != 1,
 * shoulder != 2), an exposure change, an outset derived from a custom inset, a non-default peak and other
 * glare kernels (wide ones that run on other pyramid levels, a narrow one at full resolution).
 * `params` are overrides of manifest.display for the Python reference; `read` are the matching arguments of
 * engine.readDisplayLinear(); `exposureEV` (when present) is applied with engine.setDisplay().
 */
export function makeVariants(manifest = readManifest()) {
  const exposure = manifest.display && typeof manifest.display.exposure === "number" ? manifest.display.exposure : 1;
  const inset = [
    [0.9, 0.06, 0.04],
    [0.08, 0.84, 0.08],
    [0.03, 0.07, 0.9],
  ];
  const wide = [
    [8, 0.05],
    [48, 0.04],
  ];
  const narrow = [
    [3, 0.06],
    [5.9, 0.03],
    [24, 0.02],
  ];
  const v = [
    {
      name: "tone",
      set: "rgb",
      display: "srgb",
      peak: 1,
      glare: false,
      exposureEV: 0.75,
      params: { contrast: 1.18, shoulder: 1.6, pivot: 0.2, exposure: exposure * 2 ** 0.75, glare: [] },
      read: { contrast: 1.18, shoulder: 1.6, pivot: 0.2, glare: false },
    },
    {
      name: "outset",
      set: "default",
      display: "p3",
      peak: 2.5,
      glare: false,
      params: { inset, outset: null, outset_strength: 0.6, exposure: exposure * 0.5, glare: [] },
      read: { inset, outset: null, outset_strength: 0.6, exposure: exposure * 0.5, glare: false },
    },
    {
      name: "glarewide",
      set: "default",
      display: "srgb",
      peak: 1,
      glare: true,
      params: { glare: wide },
      read: { glare: wide },
    },
    {
      name: "glarenarrow",
      set: "scalar",
      display: "p3",
      peak: 4,
      glare: true,
      params: { glare: narrow },
      read: { glare: narrow },
    },
  ];
  return v;
}

function sha(parts) {
  const h = crypto.createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest("hex").slice(0, 20);
}

/**
 * Run the reference driver for `job` (see reference.py) or reuse a cached run.
 * @returns {Promise<{dir: string, meta: object, f32(name): Float32Array, u8(name): Uint8Array, u16(name): Uint16Array,
 *                    json(name): any, cached: boolean, seconds: number}>}
 */
export async function getReference(job, plateDir = PLATE_DIR) {
  const sources = [
    DRIVER,
    path.join(PIPELINE_DIR, "reference_composite.py"),
    path.join(PIPELINE_DIR, "common", "codec.py"),
    path.join(PIPELINE_DIR, "common", "display.py"),
    path.join(PIPELINE_DIR, "common", "layout.py"),
    path.join(plateDir, "manifest.json"),
  ];
  const keyParts = sources.map((f) => fs.readFileSync(f));
  keyParts.push(Buffer.from(JSON.stringify(job)));
  if (job.half_values) keyParts.push(fs.readFileSync(job.half_values));
  const key = sha(keyParts);
  const dir = path.join(ensureDir(CACHE_DIR), `ref-${key}`);
  let cached = true;
  const t0 = Date.now();
  if (!fs.existsSync(path.join(dir, "meta.json"))) {
    cached = false;
    const tmp = `${dir}.tmp-${process.pid}`;
    fs.rmSync(tmp, { recursive: true, force: true });
    ensureDir(tmp);
    const jobFile = path.join(tmp, "job.json");
    fs.writeFileSync(jobFile, JSON.stringify(job));
    await new Promise((resolve, reject) => {
      execFile(
        pythonPath(),
        [DRIVER, PIPELINE_DIR, plateDir, jobFile, tmp],
        { maxBuffer: 16 * 1024 * 1024, env: { ...process.env, OMP_NUM_THREADS: "1", OPENBLAS_NUM_THREADS: "1", PYTHONDONTWRITEBYTECODE: "1" } },
        (err, stdout, stderr) => {
          if (err) reject(new Error(`reference.py failed: ${err.message}\n${stderr}`));
          else resolve(stdout);
        },
      );
    });
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(tmp, dir);
  }
  const meta = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8"));
  const raw = (name) => {
    const b = fs.readFileSync(path.join(dir, name));
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  };
  return {
    dir,
    meta,
    cached,
    seconds: (Date.now() - t0) / 1000,
    has: (name) => fs.existsSync(path.join(dir, name)),
    f32: (name) => new Float32Array(raw(name)),
    u16: (name) => new Uint16Array(raw(name)),
    u8: (name) => new Uint8Array(raw(name)),
    json: (name) => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")),
  };
}

/** The reference shared by the sum, display, present and recovery tests (test tier of the installed plate). */
export function getMainReference() {
  const manifest = readManifest();
  const variants = makeVariants(manifest).map(({ name, set, display, peak, params }) => ({ name, set, display, peak, params }));
  return getReference({ sets: makeWeightSets(manifest), displays: ["srgb", "p3"], peaks: [1, 4], variants, sixteen_bit_floor: ["default"] });
}

/**
 * Error statistics of the section 4 exactness gate: relative error on reference values above `floor`.
 * @returns {{meanRel: number, maxRel: number, count: number, maxAbsBelow: number}}
 */
export function relativeError(got, ref, floor = 1e-3) {
  if (got.length !== ref.length) throw new Error(`size mismatch: ${got.length} vs ${ref.length}`);
  let sum = 0;
  let max = 0;
  let count = 0;
  let maxAbsBelow = 0;
  let bad = 0;
  for (let i = 0; i < ref.length; i++) {
    const r = ref[i];
    const g = got[i];
    if (!Number.isFinite(g)) {
      bad++;
      continue;
    }
    const d = Math.abs(g - r);
    if (r > floor) {
      const rel = d / r;
      sum += rel;
      if (rel > max) max = rel;
      count++;
    } else if (d > maxAbsBelow) {
      maxAbsBelow = d;
    }
  }
  if (bad) throw new Error(`${bad} non-finite values in the readback`);
  return { meanRel: count ? sum / count : 0, maxRel: max, count, maxAbsBelow };
}

/** Absolute error statistics. */
export function absoluteError(got, ref) {
  if (got.length !== ref.length) throw new Error(`size mismatch: ${got.length} vs ${ref.length}`);
  let sum = 0;
  let max = 0;
  let bad = 0;
  for (let i = 0; i < ref.length; i++) {
    const g = got[i];
    if (!Number.isFinite(g)) {
      bad++;
      continue;
    }
    const d = Math.abs(g - ref[i]);
    sum += d;
    if (d > max) max = d;
  }
  if (bad) throw new Error(`${bad} non-finite values in the readback`);
  return { meanAbs: sum / ref.length, maxAbs: max };
}

/** Largest absolute difference of two arrays (cross-backend comparisons). */
export function maxDifference(a, b) {
  if (a.length !== b.length) throw new Error(`size mismatch: ${a.length} vs ${b.length}`);
  let max = 0;
  let differing = 0;
  for (let i = 0; i < a.length; i++) {
    const d = Math.abs(a[i] - b[i]);
    if (d > 0) differing++;
    if (d > max) max = d;
  }
  return { max, differing };
}
