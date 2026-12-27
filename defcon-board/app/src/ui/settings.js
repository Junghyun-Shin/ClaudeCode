// The settings of the page (docs/RUNTIME_SPEC.md section 9): what each one is, its range, and how a stored or
// typed value becomes a usable one. Pure data and pure functions, no DOM.
//
// A setting has a built-in default (below). Two defaults come from elsewhere once that is known: `sign` from
// the plate (manifest.defaults.sign), the sound settings from the audio engine. Only values the user chose
// are stored, so a new plate or a new default reaches everyone who never touched the control.

/**
 * @typedef {object} SettingSpec
 * @property {"number"|"boolean"|"string"} type
 * @property {number} [min]
 * @property {number} [max]
 * @property {number} [step]  granularity of the control (values are rounded to it)
 * @property {*} fallback     default when nothing else says otherwise
 * @property {"engine"|"sim"|"audio"} target  which part of the application receives it
 */

/** @type {Readonly<Record<string, SettingSpec>>} */
export const SETTINGS = Object.freeze({
  // Display
  exposureEV: Object.freeze({ type: "number", min: -2, max: 2, step: 0.05, fallback: 0, target: "engine" }),
  roomLights: Object.freeze({ type: "number", min: 0, max: 2, step: 0.01, fallback: 1, target: "sim" }),
  sign: Object.freeze({ type: "number", min: 0, max: 1, step: 0.01, fallback: 0, target: "sim" }),
  glare: Object.freeze({ type: "boolean", fallback: true, target: "engine" }),
  hdr: Object.freeze({ type: "boolean", fallback: true, target: "engine" }),
  headroom: Object.freeze({ type: "number", min: 1, max: 8, step: 0.1, fallback: 2, target: "engine" }),
  tier: Object.freeze({ type: "string", fallback: "auto", target: "engine" }),
  // Sound
  volume: Object.freeze({ type: "number", min: 0, max: 1, step: 0.01, fallback: 0.9, target: "audio" }),
  relay: Object.freeze({ type: "boolean", fallback: true, target: "audio" }),
  tick: Object.freeze({ type: "boolean", fallback: false, target: "audio" }),
  roomTone: Object.freeze({ type: "boolean", fallback: true, target: "audio" }),
  // Indicators
  indicators: Object.freeze({ type: "boolean", fallback: false, target: "sim" }),
});

export const SETTING_KEYS = Object.freeze(Object.keys(SETTINGS));

/** Longest tier name that is accepted from storage or from the address bar. */
export const MAX_TIER_NAME = 24;

const isNum = (v) => typeof v === "number" && Number.isFinite(v);

/** Round to the granularity of a setting without accumulating binary noise (0.30000000000000004 -> 0.3). */
function snap(value, spec) {
  if (!(spec.step > 0)) return value;
  const n = Math.round((value - spec.min) / spec.step);
  const v = spec.min + n * spec.step;
  return Number(v.toFixed(6));
}

/**
 * A usable value for setting `key`, or undefined when `value` cannot be used (unknown key, wrong type, not a
 * number). Numbers are clamped to the range and rounded to the step. Strings from form controls are accepted
 * for numbers ("0.5") and booleans ("true" / "false" / "on" / "off").
 */
export function normalizeSetting(key, value) {
  const spec = Object.prototype.hasOwnProperty.call(SETTINGS, key) ? SETTINGS[key] : null;
  if (!spec) return undefined;
  if (spec.type === "number") {
    let v = value;
    if (typeof v === "string" && v.trim() !== "") v = Number(v);
    if (!isNum(v)) return undefined;
    return snap(Math.min(spec.max, Math.max(spec.min, v)), spec);
  }
  if (spec.type === "boolean") {
    if (typeof value === "boolean") return value;
    if (value === "true" || value === "on") return true;
    if (value === "false" || value === "off") return false;
    return undefined;
  }
  // tier: "auto" or a tier name of the plate (which names exist is the engine's business)
  if (typeof value !== "string") return undefined;
  const s = value.trim();
  if (!s || s.length > MAX_TIER_NAME || !/^[A-Za-z0-9._-]+$/.test(s)) return undefined;
  return s;
}

/** The built-in defaults: { exposureEV: 0, roomLights: 1, ... }. */
export function builtinDefaults() {
  const out = {};
  for (const key of SETTING_KEYS) out[key] = SETTINGS[key].fallback;
  return out;
}

/** Keep the valid entries of a stored settings object (anything else is dropped without complaint). */
export function normalizeSettings(obj) {
  const out = {};
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return out;
  for (const key of SETTING_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
    const v = normalizeSetting(key, obj[key]);
    if (v !== undefined) out[key] = v;
  }
  return out;
}

/** Longest countdown that is kept from storage: anything beyond is not a state this page ever wrote. */
const MAX_EPOCH_MS = 8.64e15;

/**
 * A stored countdown state { targetEpochMs, running, heldRemainingMs, level } made safe for createSim(), or
 * null when it is not usable at all. Unusable parts are left out (the simulation then uses its own default
 * for them), so a damaged level does not cost the user the countdown.
 */
export function normalizeCountdown(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const out = {};
  const target = obj.targetEpochMs;
  const held = obj.heldRemainingMs;
  if (obj.running === false && isNum(held) && held >= 0 && held <= MAX_EPOCH_MS) {
    out.running = false;
    out.heldRemainingMs = held;
    if (isNum(target) && Math.abs(target) <= MAX_EPOCH_MS) out.targetEpochMs = target;
  } else if (isNum(target) && Math.abs(target) <= MAX_EPOCH_MS) {
    out.targetEpochMs = target;
    out.running = obj.running !== false;
    out.heldRemainingMs = null;
  }
  if (Number.isInteger(obj.level) && obj.level >= 1 && obj.level <= 5) out.level = obj.level;
  return Object.keys(out).length ? out : null;
}

/** "+0.30 EV", "100 %", "2.0 x": the text shown next to a fader, also used as aria-valuetext. */
export function formatSetting(key, value) {
  if (!isNum(value)) return "";
  if (key === "exposureEV") {
    const v = Math.abs(value) < 0.005 ? 0 : value;
    return `${v > 0 ? "+" : v < 0 ? "\u2212" : "\u00b1"}${Math.abs(v).toFixed(2)} EV`;
  }
  if (key === "headroom") return `${value.toFixed(1)}\u00d7`;
  if (key === "roomLights" || key === "sign" || key === "volume") return `${Math.round(value * 100)} %`;
  return String(value);
}
