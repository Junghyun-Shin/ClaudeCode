// The Python interpreter that runs the reference implementation in pipeline/ (numpy, scipy, cv2).
// No other dependency, so that tests which do not need a plate can use it too.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/**
 * Interpreters that are tried when DEFCON_PYTHON is not set: a virtual environment in the project, then
 * whatever `python3` is.
 */
const PYTHON_CANDIDATES = [path.join(PROJECT_ROOT, ".venv", "bin", "python")];

/** The interpreter to use (override with DEFCON_PYTHON). */
export function pythonPath() {
  if (process.env.DEFCON_PYTHON) return process.env.DEFCON_PYTHON;
  return PYTHON_CANDIDATES.find((p) => fs.existsSync(p)) || "python3";
}

let pythonChecked = null;

/**
 * True when pythonPath() starts and has numpy. Tests of the gates that are defined against the numpy reference
 * (T3, T4, T5, the end-to-end check) fail without it; cross-checks on top of a gate report themselves as
 * skipped or say in their numbers what was left out.
 */
export function pythonAvailable() {
  if (pythonChecked === null) {
    const r = spawnSync(pythonPath(), ["-c", "import numpy"], { encoding: "utf8", timeout: 60000 });
    pythonChecked = !r.error && r.status === 0;
  }
  return pythonChecked;
}
