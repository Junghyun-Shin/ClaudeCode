// Locations used by the tests that need the installed plate (importing this file reads app/plates/index.json).
// The Python interpreter of the reference implementation is found by lib/python.mjs.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const APP_ROOT = path.resolve(HERE, "..", "..");
export const PROJECT_ROOT = path.resolve(APP_ROOT, "..");
export const PIPELINE_DIR = path.join(PROJECT_ROOT, "pipeline");
export const PLATES_DIR = path.join(APP_ROOT, "plates");

export function readIndex() {
  return JSON.parse(fs.readFileSync(path.join(PLATES_DIR, "index.json"), "utf8"));
}

/**
 * The tier the tests run on: "1k" when the plate has one (RUNTIME_SPEC section 10), otherwise the smallest
 * tier of whatever plate is installed. DEFCON_TEST_TIER overrides.
 */
function pickTestTier() {
  const tiers = readIndex().tiers.slice().sort((a, b) => a.width * a.height - b.width * b.height);
  const wanted = process.env.DEFCON_TEST_TIER || "1k";
  return tiers.find((t) => t.tier === wanted) || tiers[0];
}

const TIER_ENTRY = pickTestTier();
/** Browser tests and the codec test use this tier only. */
export const TEST_TIER = TIER_ENTRY.tier;
export const PLATE_DIR = path.join(PLATES_DIR, path.dirname(TIER_ENTRY.path));

/** Scratch directory for reference data and temporary files (override with DEFCON_TEST_CACHE). */
export const CACHE_DIR = process.env.DEFCON_TEST_CACHE || path.join(os.tmpdir(), "defcon-board-tests");

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Manifest of the test tier, exactly as stored on disk. */
export function readManifest(plateDir = PLATE_DIR) {
  return JSON.parse(fs.readFileSync(path.join(plateDir, "manifest.json"), "utf8"));
}
