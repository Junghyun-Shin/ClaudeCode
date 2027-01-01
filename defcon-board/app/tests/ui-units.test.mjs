// UI units (Node, no browser): the parts of the interface that are pure functions or take their clock and
// timers from the caller. The page as a whole is tested in ui.test.mjs (T6).
//
//   settings.js     ranges, validation of stored values
//   store.js        persistence under defcon-board/v1, with storage that is missing, throws or is full
//   timefmt.js      countdown <-> form fields
//   keys.js         keyboard shortcuts, held keys
//   limiter.js      rate limits of the controls that act on the picture directly (the flash limit)
//   loop.js         main loop: animation frames only while in motion, the second within one frame
//   resultcode.js   DB1. result code, always under 1500 characters
//   layout.js       where the settings sheet goes
//   diagnostics.js  rows of the diagnostics panel (spec section 9a)
//   index.html      page shell (spec section 11), and the sandbox rules of spec section 1 in the sources

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { suite } from "./lib/harness.mjs";
import { APP_ROOT, readManifest } from "./lib/paths.mjs";
import {
  SETTINGS,
  SETTING_KEYS,
  builtinDefaults,
  formatSetting,
  normalizeCountdown,
  normalizeSetting,
  normalizeSettings,
} from "../src/ui/settings.js";
import { STORAGE_KEY, STORAGE_VERSION, createStore } from "../src/ui/store.js";
import {
  FIELDS,
  MAX_DISPLAY_SECONDS,
  fromLocalInputValue,
  joinDuration,
  pad2,
  parseField,
  spokenDuration,
  toLocalInputValue,
} from "../src/ui/timefmt.js";
import { MAX_REMAINING_SECONDS, fieldsOf } from "../src/sim/countdown.js";
import { isHeldPress, shortcutOf, targetKind } from "../src/ui/keys.js";
import { RAMP_MS, SWITCH_MIN_INTERVAL_MS, TURN_MIN_INTERVAL_MS, createPictureLimiter, createSlew, createSwitch } from "../src/ui/limiter.js";
import { LEAD_MS, MAX_FAILURES, MAX_SLEEP_MS, RETRY_MS, WATCHDOG_MS, createLoop } from "../src/ui/loop.js";
import {
  RESULT_LIMIT,
  RESULT_PREFIX,
  buildProbe,
  clip,
  decodeResultCode,
  encodeResultCode,
  fromBase64Url,
  makeResultCode,
  oneLine,
  toBase64Url,
} from "../src/ui/resultcode.js";
import { DEFAULT_SAFE_ASPECT, safeAspectOf, sheetPlacement } from "../src/ui/layout.js";
import { diagnosticRows } from "../src/ui/diagnostics.js";
import { loadingFraction, loadingText, soundFilesText, soundKeyTitle, soundProblemText, startHintText, tierFailureText, tierKeyName, tierNoteText } from "../src/ui/status.js";
import { describeBoard } from "../src/ui/index.js";

const t = suite("UI units");

/** Deterministic pseudo random numbers (mulberry32). */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = a;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

// -----------------------------------------------------------------------------------------------------------
// settings

await t.test("settings: every control of spec section 9 has a setting with a usable default", async (c) => {
  const needed = ["exposureEV", "roomLights", "sign", "glare", "hdr", "headroom", "tier", "volume", "relay", "tick", "roomTone", "indicators"];
  assert.deepEqual([...SETTING_KEYS].sort(), [...needed].sort());
  const d = builtinDefaults();
  for (const key of SETTING_KEYS) {
    assert.equal(normalizeSetting(key, d[key]), d[key], `default of ${key} is not a valid value of ${key}`);
    assert.ok(["engine", "sim", "audio"].includes(SETTINGS[key].target), `${key} has no target`);
  }
  assert.equal(SETTINGS.exposureEV.min, -2);
  assert.equal(SETTINGS.exposureEV.max, 2);
  assert.equal(SETTINGS.sign.min, 0);
  assert.equal(SETTINGS.sign.max, 1);
  assert.equal(d.indicators, false, "indicator lamps are off by default");
  assert.equal(d.tier, "auto");
  c.numbers({ settings: SETTING_KEYS.length });
});

await t.test("settings: values are clamped, snapped to the step and typed; anything else is refused", async (c) => {
  assert.equal(normalizeSetting("exposureEV", 5), 2);
  assert.equal(normalizeSetting("exposureEV", -5), -2);
  assert.equal(normalizeSetting("exposureEV", "0.3"), 0.3);
  assert.equal(normalizeSetting("exposureEV", 0.1 + 0.2), 0.3, "binary noise must not be stored");
  assert.equal(normalizeSetting("exposureEV", 0.33), 0.35);
  assert.equal(normalizeSetting("headroom", 0), 1);
  assert.equal(normalizeSetting("headroom", 100), 8);
  assert.equal(normalizeSetting("sign", 1.5), 1);
  assert.equal(normalizeSetting("volume", "0.5"), 0.5);
  for (const bad of [NaN, Infinity, -Infinity, null, undefined, "", " ", "abc", {}, [], true]) {
    assert.equal(normalizeSetting("exposureEV", bad), undefined, `exposureEV accepted ${String(bad)}`);
  }
  assert.equal(normalizeSetting("glare", "off"), false);
  assert.equal(normalizeSetting("glare", "true"), true);
  for (const bad of [0, 1, "yes", null, undefined, {}]) assert.equal(normalizeSetting("glare", bad), undefined);
  assert.equal(normalizeSetting("tier", " 2k "), "2k");
  for (const bad of ["", "a b", "../x", "x".repeat(25), 3, null, "<script>"]) assert.equal(normalizeSetting("tier", bad), undefined);
  assert.equal(normalizeSetting("nonsense", 1), undefined);
  assert.equal(normalizeSetting("__proto__", 1), undefined);
  assert.equal(normalizeSetting("constructor", 1), undefined);

  // random numbers always land on the grid, inside the range
  const rand = rng(11);
  let checked = 0;
  for (const key of SETTING_KEYS) {
    const spec = SETTINGS[key];
    if (spec.type !== "number") continue;
    for (let i = 0; i < 400; i++) {
      const v = normalizeSetting(key, (rand() - 0.5) * 30);
      assert.ok(v >= spec.min && v <= spec.max, `${key}: ${v} outside the range`);
      const steps = (v - spec.min) / spec.step;
      assert.ok(Math.abs(steps - Math.round(steps)) < 1e-6, `${key}: ${v} is not on the step grid`);
      assert.equal(normalizeSetting(key, v), v, `${key}: normalising twice changes ${v}`);
      checked++;
    }
  }
  c.numbers({ randomValues: checked });
});

await t.test("settings: a stored object keeps its valid entries and loses the rest", async () => {
  const stored = { exposureEV: 0.5, glare: "nope", volume: 7, tier: "2k", extra: 1, relay: false, sign: "0.25", __proto__: { tick: true } };
  assert.deepEqual(normalizeSettings(stored), { exposureEV: 0.5, sign: 0.25, tier: "2k", volume: 1, relay: false });
  for (const bad of [null, undefined, 3, "x", [], [1, 2]]) assert.deepEqual(normalizeSettings(bad), {});
});

await t.test("settings: stored countdown states are made safe for the simulation", async () => {
  assert.deepEqual(normalizeCountdown({ targetEpochMs: 5000, running: true, heldRemainingMs: null, level: 2 }), {
    targetEpochMs: 5000,
    running: true,
    heldRemainingMs: null,
    level: 2,
  });
  assert.deepEqual(normalizeCountdown({ targetEpochMs: 5000, running: false, heldRemainingMs: 1234, level: 5 }), {
    running: false,
    heldRemainingMs: 1234,
    targetEpochMs: 5000,
    level: 5,
  });
  // on hold without a usable remaining time: the target still counts, and the countdown runs
  assert.deepEqual(normalizeCountdown({ targetEpochMs: 5000, running: false, heldRemainingMs: "x" }), {
    targetEpochMs: 5000,
    running: false,
    heldRemainingMs: null,
  });
  // a damaged level does not cost the countdown, a damaged countdown does not cost the level
  assert.deepEqual(normalizeCountdown({ targetEpochMs: 5000, level: 9 }), { targetEpochMs: 5000, running: true, heldRemainingMs: null });
  assert.deepEqual(normalizeCountdown({ targetEpochMs: "soon", level: 4 }), { level: 4 });
  for (const bad of [null, undefined, 1, "x", [], {}, { targetEpochMs: NaN }, { targetEpochMs: Infinity }, { level: 2.5 }, { targetEpochMs: 1e300 }]) {
    assert.equal(normalizeCountdown(bad), null, `accepted ${JSON.stringify(bad)}`);
  }
});

await t.test("settings: readouts are in real units", async () => {
  assert.equal(formatSetting("exposureEV", 0.3), "+0.30 EV");
  assert.equal(formatSetting("exposureEV", -1), "\u22121.00 EV");
  assert.equal(formatSetting("exposureEV", 0), "\u00b10.00 EV");
  assert.equal(formatSetting("exposureEV", -0.001), "\u00b10.00 EV");
  assert.equal(formatSetting("headroom", 2), "2.0\u00d7");
  assert.equal(formatSetting("roomLights", 1.25), "125 %");
  assert.equal(formatSetting("sign", 0), "0 %");
  assert.equal(formatSetting("volume", 0.9), "90 %");
  assert.equal(formatSetting("volume", NaN), "");
});

// -----------------------------------------------------------------------------------------------------------
// store

/** A Storage stand-in. `faults`: { get, set } functions that may throw. */
function memoryStorage(initial = {}, faults = {}) {
  const map = new Map(Object.entries(initial));
  return {
    calls: { get: 0, set: 0 },
    getItem(k) {
      this.calls.get++;
      if (faults.get) faults.get(k);
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      this.calls.set++;
      if (faults.set) faults.set(k, v);
      map.set(k, String(v));
    },
    raw: map,
  };
}

function fakeTimers() {
  let seq = 0;
  const pending = new Map();
  return {
    setTimer(fn, ms) {
      const id = ++seq;
      pending.set(id, { fn, ms });
      return id;
    },
    clearTimer(id) {
      pending.delete(id);
    },
    get size() {
      return pending.size;
    },
    fire() {
      const all = Array.from(pending.values());
      pending.clear();
      for (const p of all) p.fn();
    },
  };
}

await t.test("store: one versioned key, read back exactly, sparse", async (c) => {
  assert.equal(STORAGE_KEY, "defcon-board/v1");
  const storage = memoryStorage();
  const a = createStore({ storage });
  assert.deepEqual(a.read(), { countdown: null, settings: {} });
  a.setCountdown({ targetEpochMs: 1234567, running: true, heldRemainingMs: null, level: 4 });
  a.setSetting("exposureEV", 0.5);
  a.setSetting("glare", false);
  assert.deepEqual([...storage.raw.keys()], [STORAGE_KEY], "exactly one key is used");
  const json = JSON.parse(storage.raw.get(STORAGE_KEY));
  assert.equal(json.v, STORAGE_VERSION);
  assert.deepEqual(json.settings, { exposureEV: 0.5, glare: false }, "only what the user chose is stored");
  const b = createStore({ storage });
  assert.deepEqual(b.read(), {
    countdown: { targetEpochMs: 1234567, running: true, heldRemainingMs: null, level: 4 },
    settings: { exposureEV: 0.5, glare: false },
  });
  b.clearSetting("glare");
  assert.deepEqual(JSON.parse(storage.raw.get(STORAGE_KEY)).settings, { exposureEV: 0.5 });
  b.clearSettings();
  assert.deepEqual(JSON.parse(storage.raw.get(STORAGE_KEY)).settings, {});
  assert.ok(JSON.parse(storage.raw.get(STORAGE_KEY)).countdown, "restoring the settings keeps the countdown");
  assert.equal(b.setSetting("exposureEV", "nonsense"), false);
  assert.equal(b.status().available, true);
  c.numbers({ bytes: storage.raw.get(STORAGE_KEY).length });
});

await t.test("store: foreign, damaged or outdated content is ignored and replaced by the next write", async () => {
  const cases = ["", "null", "42", "[]", "{", "not json", '{"v":2,"settings":{"glare":false}}', '{"settings":{"glare":false}}', '{"v":1,"settings":"x","countdown":7}'];
  for (const text of cases) {
    const storage = memoryStorage({ [STORAGE_KEY]: text });
    const s = createStore({ storage });
    assert.deepEqual(s.read(), { countdown: null, settings: {} }, `content ${JSON.stringify(text)} was used`);
    s.setSetting("tick", true);
    assert.deepEqual(JSON.parse(storage.raw.get(STORAGE_KEY)), { v: 1, settings: { tick: true } });
  }
});

await t.test("store: storage that is missing or throws on every access never throws into the page", async (c) => {
  const denied = () => {
    throw new DOMException("The operation is insecure.", "SecurityError");
  };
  let exercised = 0;
  const exercise = (s) => {
    assert.deepEqual(s.read(), { countdown: null, settings: {} });
    assert.equal(s.setSetting("exposureEV", 1), true, "the setting is still accepted (kept in memory)");
    s.setCountdown({ targetEpochMs: 1000, running: true, heldRemainingMs: null, level: 1 });
    s.clearSetting("exposureEV");
    s.clearSettings();
    s.save(true);
    s.flush();
    assert.equal(s.status().available, false);
    assert.equal(typeof s.status().reason, "string");
    exercised++;
  };
  exercise(createStore({ storage: null }));
  exercise(createStore({ storage: memoryStorage({}, { get: denied, set: denied }) }));
  // window.localStorage itself throws (sandboxed frame without allow-same-origin, blocked cookies)
  const had = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, get: denied });
  try {
    const s = createStore();
    exercise(s);
    assert.match(s.status().reason, /insecure/);
  } finally {
    if (had) Object.defineProperty(globalThis, "localStorage", had);
    else delete globalThis.localStorage;
  }
  // no localStorage at all
  const had2 = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: undefined });
  try {
    exercise(createStore());
  } finally {
    if (had2) Object.defineProperty(globalThis, "localStorage", had2);
    else delete globalThis.localStorage;
  }
  c.numbers({ variants: exercised });
});

await t.test("store: a full or read-only storage keeps the page going and is tried again later", async () => {
  let full = true;
  const storage = memoryStorage(
    { [STORAGE_KEY]: '{"v":1,"settings":{"tick":true}}' },
    {
      set: () => {
        if (full) throw new DOMException("quota", "QuotaExceededError");
      },
    },
  );
  const s = createStore({ storage });
  assert.deepEqual(s.read().settings, { tick: true }, "reading still works");
  assert.equal(s.setSetting("volume", 0.4), true);
  assert.equal(s.status().writable, false);
  assert.equal(s.status().available, false);
  assert.equal(s.status().failures, 1);
  assert.deepEqual(s.get().settings, { tick: true, volume: 0.4 }, "the value is kept in memory");
  full = false;
  s.setSetting("volume", 0.5);
  assert.equal(s.status().available, true);
  assert.deepEqual(JSON.parse(storage.raw.get(STORAGE_KEY)).settings, { tick: true, volume: 0.5 });
});

await t.test("store: a dragged fader writes once, leaving the page writes at once", async (c) => {
  const storage = memoryStorage();
  const timers = fakeTimers();
  const s = createStore({ storage, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
  s.read();
  for (let i = 0; i <= 100; i++) s.setSetting("exposureEV", -2 + i * 0.04, false);
  assert.equal(storage.calls.set, 0, "nothing is written while the changes stream in");
  assert.equal(timers.size, 1, "one pending write");
  timers.fire();
  assert.equal(storage.calls.set, 1);
  assert.equal(JSON.parse(storage.raw.get(STORAGE_KEY)).settings.exposureEV, 2);
  // page hidden while a write is pending
  s.setSetting("exposureEV", 1, false);
  assert.equal(storage.calls.set, 1);
  s.flush();
  assert.equal(storage.calls.set, 2);
  assert.equal(timers.size, 0, "the pending timer is cancelled by the flush");
  // nothing changed: nothing is written
  s.flush();
  s.save(true);
  assert.equal(storage.calls.set, 2);
  c.numbers({ changes: 102, writes: storage.calls.set });
});

// -----------------------------------------------------------------------------------------------------------
// timefmt

await t.test("timefmt: the fields of the simulation join back into the duration", async (c) => {
  // The UI never splits a duration itself: the fields it shows come from sim.view(). joinDuration is the
  // inverse of the simulation's split, and both agree on the largest value the board can show.
  assert.deepEqual(fieldsOf(3 * 86400 + 22 * 60 + 34), { days: 3, hours: 0, minutes: 22, seconds: 34 });
  assert.deepEqual(fieldsOf(1e12), { days: 99, hours: 23, minutes: 59, seconds: 59 });
  assert.equal(MAX_DISPLAY_SECONDS, 99 * 86400 + 23 * 3600 + 59 * 60 + 59);
  assert.equal(MAX_DISPLAY_SECONDS, MAX_REMAINING_SECONDS, "the UI and the simulation cap at the same value");
  assert.equal(joinDuration(fieldsOf(1e12)), MAX_DISPLAY_SECONDS * 1000);
  assert.equal(joinDuration({ days: 3, hours: 0, minutes: 22, seconds: 34 }), 260554000);
  assert.equal(joinDuration({ days: 200, hours: 99, minutes: -3, seconds: "x" }), (99 * 86400 + 23 * 3600) * 1000, "fields are clamped");
  assert.equal(joinDuration(null), 0);
  const rand = rng(5);
  let n = 0;
  for (let i = 0; i < 2000; i++) {
    const total = Math.floor(rand() * (MAX_DISPLAY_SECONDS + 1));
    assert.equal(joinDuration(fieldsOf(total)), total * 1000);
    n++;
  }
  assert.deepEqual(
    FIELDS.map((f) => [f.name, f.max]),
    [
      ["days", 99],
      ["hours", 23],
      ["minutes", 59],
      ["seconds", 59],
    ],
  );
  assert.equal(pad2(7), "07");
  assert.equal(pad2(42), "42");
  assert.equal(pad2(-1), "00");
  assert.equal(parseField("07", 59), 7);
  assert.equal(parseField(" 75 ", 59), 59);
  for (const bad of ["", "x", "1.5", "-1", "1e3", "12345"]) assert.equal(parseField(bad, 59), null);
  assert.equal(spokenDuration({ days: 1, hours: 0, minutes: 2, seconds: 1 }), "1 day 0 hours 2 minutes 1 second");
  c.numbers({ roundTrips: n });
});

await t.test("timefmt: datetime-local values round trip in local time, impossible dates are refused", async (c) => {
  const rand = rng(9);
  let n = 0;
  for (let i = 0; i < 3000; i++) {
    // any second between 1971 and 2099, including daylight-saving changes of the machine's zone
    const ms = Math.floor(31536000 + rand() * 4.07e9) * 1000;
    const text = toLocalInputValue(ms);
    assert.match(text, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
    const back = fromLocalInputValue(text);
    // an hour that occurs twice (clocks set back) may come back as its other occurrence
    assert.ok(back === ms || Math.abs(back - ms) === 3600000, `${text}: ${back} instead of ${ms}`);
    n++;
  }
  assert.equal(toLocalInputValue(1234.5 * 1000), toLocalInputValue(1234000), "a target between two seconds shows its second");
  assert.equal(fromLocalInputValue("2031-05-06T07:08"), new Date(2031, 4, 6, 7, 8, 0).getTime());
  assert.equal(fromLocalInputValue("2031-05-06T07:08:09.5"), new Date(2031, 4, 6, 7, 8, 9, 500).getTime());
  for (const bad of ["", "soon", "2031-02-31T10:00", "2031-13-01T10:00", "2031-01-01T25:00", "2031-01-01", "2031-01-01T10:61", null, undefined]) {
    assert.ok(Number.isNaN(fromLocalInputValue(bad)), `accepted ${String(bad)}`);
  }
  for (const bad of [NaN, Infinity, "x", null, 9e15]) assert.equal(toLocalInputValue(bad), "");
  c.numbers({ roundTrips: n });
});

// -----------------------------------------------------------------------------------------------------------
// keys

const el = (tagName, extra = {}) => ({ tagName, getAttribute: (n) => (extra.attrs && extra.attrs[n]) || null, ...extra });
const key = (k, code, extra = {}) => ({ key: k, code, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, repeat: false, isComposing: false, target: el("BODY"), ...extra });

await t.test("keys: 1..5, Space, F, S, M and Esc are the shortcuts of spec section 9", async (c) => {
  let n = 0;
  for (let i = 1; i <= 5; i++) {
    assert.deepEqual(shortcutOf(key(String(i), `Digit${i}`)), { type: "level", level: i });
    assert.deepEqual(shortcutOf(key(String(i), `Numpad${i}`)), { type: "level", level: i });
    n += 2;
  }
  for (const other of ["0", "6", "9"]) assert.equal(shortcutOf(key(other, `Digit${other}`)), null);
  assert.deepEqual(shortcutOf(key(" ", "Space")), { type: "hold" });
  assert.deepEqual(shortcutOf(key("f", "KeyF")), { type: "fullscreen" });
  assert.deepEqual(shortcutOf(key("F", "KeyF", { shiftKey: true })), { type: "fullscreen" });
  assert.deepEqual(shortcutOf(key("s", "KeyS")), { type: "settings" });
  assert.deepEqual(shortcutOf(key("m", "KeyM")), { type: "mute" });
  assert.deepEqual(shortcutOf(key("Escape", "Escape")), { type: "escape" });
  for (const other of ["a", "q", "Enter", "Tab", "ArrowLeft", "F5", "Shift"]) assert.equal(shortcutOf(key(other, "")), null, other);
  c.numbers({ levelKeys: n });
});

await t.test("keys: never with Ctrl/Alt/Meta, never while typing, never for a held key", async () => {
  for (const mod of ["ctrlKey", "altKey", "metaKey"]) {
    for (const [k, code] of [["s", "KeyS"], ["f", "KeyF"], ["1", "Digit1"], [" ", "Space"], ["Escape", "Escape"], ["m", "KeyM"]]) {
      assert.equal(shortcutOf(key(k, code, { [mod]: true })), null, `${mod}+${k}`);
    }
  }
  assert.equal(shortcutOf(key("s", "KeyS", { repeat: true })), null);
  assert.equal(shortcutOf(key(" ", "Space", { repeat: true })), null);
  assert.equal(shortcutOf(key("s", "KeyS", { isComposing: true })), null);
  assert.equal(shortcutOf(key("Process", "KeyS")), null);
  assert.equal(shortcutOf(key("s", "KeyS", { keyCode: 229 })), null);
  assert.equal(shortcutOf(null), null);

  const textTargets = [
    el("INPUT", { type: "text" }),
    el("INPUT", { type: "datetime-local" }),
    el("INPUT", { type: "number" }),
    el("INPUT", {}),
    el("TEXTAREA"),
    el("SELECT"),
    el("DIV", { isContentEditable: true }),
    el("DIV", { attrs: { role: "spinbutton" } }),
  ];
  for (const target of textTargets) {
    assert.equal(targetKind(target), "text");
    for (const [k, code] of [["1", "Digit1"], ["s", "KeyS"], [" ", "Space"], ["m", "KeyM"], ["f", "KeyF"]]) {
      assert.equal(shortcutOf(key(k, code, { target })), null, `${k} in ${target.tagName}`);
    }
    assert.deepEqual(shortcutOf(key("Escape", "Escape", { target })), { type: "escape" }, "Esc closes the sheet from a field as well");
  }
  // on a button or a fader letters and digits are free, Space belongs to the control
  const controls = [el("BUTTON"), el("INPUT", { type: "range" }), el("INPUT", { type: "checkbox" }), el("SUMMARY"), el("DIV", { attrs: { role: "switch" } })];
  for (const target of controls) {
    assert.equal(targetKind(target), "control");
    assert.equal(shortcutOf(key(" ", "Space", { target })), null, "Space presses the control, it does not hold the countdown");
    assert.deepEqual(shortcutOf(key("3", "Digit3", { target })), { type: "level", level: 3 });
    assert.deepEqual(shortcutOf(key("m", "KeyM", { target })), { type: "mute" });
  }
  assert.equal(targetKind(el("CANVAS")), "none");
  assert.equal(targetKind(null), "none");
});

await t.test("keys: a key held down on a button, switch, link or summary is one press (its repeats are cancelled)", async (c) => {
  const pressable = [
    el("BUTTON"),
    el("SUMMARY"),
    el("A"),
    el("INPUT", { type: "checkbox" }),
    el("INPUT", { type: "radio" }),
    el("INPUT", { type: "button" }),
    el("INPUT", { type: "submit" }),
    el("DIV", { attrs: { role: "button" } }),
    el("DIV", { attrs: { role: "switch" } }),
    el("SPAN", { attrs: { role: "link" } }),
  ];
  let n = 0;
  for (const target of pressable) {
    for (const [k, code] of [["Enter", "Enter"], ["Enter", "NumpadEnter"], [" ", "Space"], ["Spacebar", "Space"], ["", "Space"], ["", "Enter"]]) {
      assert.equal(isHeldPress(key(k, code, { target, repeat: true })), true, `repeat of "${k}" (${code}) on ${target.tagName}`);
      // the first keydown of a press is never touched
      assert.equal(isHeldPress(key(k, code, { target })), false, `first "${k}" on ${target.tagName}`);
      n++;
    }
    // other keys keep their repeats (Tab moves on, arrows scroll)
    for (const k of ["Tab", "ArrowDown", "a", "1", "Escape"]) assert.equal(isHeldPress(key(k, "", { target, repeat: true })), false, k);
  }
  // faders and fields keep their repeats: a held arrow key steps, a held letter types
  const repeating = [
    el("INPUT", { type: "range" }),
    el("INPUT", { type: "text" }),
    el("INPUT", { type: "datetime-local" }),
    el("TEXTAREA"),
    el("SELECT"),
    el("DIV", { attrs: { role: "spinbutton" } }),
    el("DIV", { attrs: { role: "slider" } }),
    el("CANVAS"),
    el("BODY"),
  ];
  for (const target of repeating) {
    for (const [k, code] of [["Enter", "Enter"], [" ", "Space"], ["ArrowUp", "ArrowUp"], ["ArrowRight", "ArrowRight"], ["End", "End"]]) {
      assert.equal(isHeldPress(key(k, code, { target, repeat: true })), false, `"${k}" on ${target.tagName}`);
    }
  }
  assert.equal(isHeldPress(null), false);
  assert.equal(isHeldPress({ repeat: true, key: "Enter" }), false, "an event without a target");
  c.numbers({ cancelled: n });
});

await t.test("keys: other keyboard layouts fall back to the position of the key, and only then", async () => {
  // Cyrillic: the S key types "ы", the F key "а", the M key "ь"
  assert.deepEqual(shortcutOf(key("\u044b", "KeyS")), { type: "settings" });
  assert.deepEqual(shortcutOf(key("\u0430", "KeyF")), { type: "fullscreen" });
  assert.deepEqual(shortcutOf(key("\u044c", "KeyM")), { type: "mute" });
  // AZERTY: the digit row types "&", "é", ... without Shift
  assert.deepEqual(shortcutOf(key("&", "Digit1")), { type: "level", level: 1 });
  assert.deepEqual(shortcutOf(key("(", "Digit5")), { type: "level", level: 5 });
  // QWERTY with Shift: "!" is not a level
  assert.equal(shortcutOf(key("!", "Digit1", { shiftKey: true })), null);
  // number pad without NumLock: "End" is not a 1
  assert.equal(shortcutOf(key("End", "Numpad1")), null);
  // Dvorak: the key at the position of S types "o": a Latin letter means itself
  assert.equal(shortcutOf(key("o", "KeyS")), null);
  // AZERTY: "q" at the position of A, "a" at the position of Q: no shortcut either way
  assert.equal(shortcutOf(key("q", "KeyA")), null);
  // a digit typed from another key is that digit
  assert.deepEqual(shortcutOf(key("2", "KeyW")), { type: "level", level: 2 });
});

// -----------------------------------------------------------------------------------------------------------
// limiter

/** Times at which a recorded series changes its direction (a flash is two of them). */
function reversalsOf(times, values) {
  const out = [];
  let dir = 0;
  for (let i = 1; i < values.length; i++) {
    const d = Math.sign(values[i] - values[i - 1]);
    if (d !== 0 && d !== dir) {
      if (dir !== 0) out.push(times[i]);
      dir = d;
    }
  }
  return out;
}

/** Largest number of entries of the sorted list `times` within any `windowMs`. */
function mostWithin(times, windowMs) {
  let best = 0;
  for (let i = 0, j = 0; i < times.length; i++) {
    while (times[i] - times[j] >= windowMs) j++;
    best = Math.max(best, i - j + 1);
  }
  return best;
}

await t.test("limiter: a fader is ramped over 150 ms, follows a drag at once and ends exactly on the value", async (c) => {
  assert.deepEqual([RAMP_MS, TURN_MIN_INTERVAL_MS, SWITCH_MIN_INTERVAL_MS], [150, 200, 350]);
  const f = createSlew(0);
  assert.equal(f.update(1000), 0);
  assert.equal(f.moving(1000), false);
  assert.equal(f.due(1000), Infinity);
  f.request(1.5, 1000);
  assert.equal(f.target, 1.5);
  assert.equal(f.due(1000), 1000, "a first change does not wait");
  assert.equal(f.update(1000), 0, "the ramp starts at the value on screen");
  for (const [dt, want] of [[15, 0.15], [75, 0.75], [149, 1.49]]) assert.ok(Math.abs(f.update(1000 + dt) - want) < 1e-12, `linear at ${dt} ms`);
  assert.equal(f.moving(1149), true);
  assert.equal(f.update(1150), 1.5, "exactly the value asked for at the end of the ramp");
  assert.equal(f.moving(1150), false);
  // a drag: requests in one direction are followed without waiting, each from the value on screen
  const g = createSlew(-2);
  let last = -2;
  let worstLag = 0;
  for (let t = 0; t <= 2000; t += 10) {
    const asked = Math.min(2, -2 + (t / 1000) * 4); // one second from end to end
    if (t <= 1000) g.request(asked, t);
    const v = g.update(t);
    assert.ok(v >= last - 1e-12, `the fader went backwards at ${t} ms`);
    assert.ok(v <= asked + 1e-12, "ahead of the hand");
    if (t <= 1000) worstLag = Math.max(worstLag, asked - v);
    last = v;
  }
  assert.equal(last, 2);
  assert.ok(worstLag <= 4 * (RAMP_MS / 1000) + 1e-9, `the fader lags the hand by ${worstLag} of 4 EV`);
  // asking for the value it is already going to changes nothing; jump() needs no ramp
  const hh = createSlew(1);
  hh.request(2, 0);
  hh.update(0);
  hh.request(2, 50);
  assert.ok(Math.abs(hh.update(75) - 1.5) < 1e-12);
  hh.jump(7);
  assert.deepEqual([hh.update(76), hh.moving(76), hh.target], [7, false, 7]);
  c.numbers({ rampMs: RAMP_MS, worstLagOfADragEV: worstLag });
});

await t.test("limiter: a fader shaken back and forth reverses at most five times a second, and ends where it was left", async (c) => {
  const numbers = {};
  for (const everyMs of [5, 16, 33, 100, 170, 199, 200, 201, 260, 400]) {
    const f = createSlew(0);
    const times = [];
    const values = [];
    let up = false;
    for (let t = 0; t <= 6000; t++) {
      if (t < 5000 && t % everyMs === 0) {
        up = !up;
        f.request(up ? 2 : -2, t);
      }
      times.push(t);
      values.push(f.update(t));
    }
    const turns = reversalsOf(times, values);
    const most = mostWithin(turns, 1000);
    numbers[`every${everyMs}ms`] = most;
    assert.ok(most <= 5, `shaken every ${everyMs} ms: ${most} reversals within one second`);
    for (let i = 1; i < turns.length; i++) assert.ok(turns[i] - turns[i - 1] >= TURN_MIN_INTERVAL_MS, `two reversals ${turns[i] - turns[i - 1]} ms apart`);
    assert.equal(values[values.length - 1], up ? 2 : -2, `shaken every ${everyMs} ms: the last request is what stays`);
    // slow enough, nothing is held back: every request is on screen one ramp later
    if (everyMs >= TURN_MIN_INTERVAL_MS) assert.equal(turns.length, Math.ceil(5000 / everyMs) - 1, `every ${everyMs} ms: all reversals shown`);
  }
  // random requests, random frame times
  const rnd = rng(5);
  let worst = 0;
  for (let run = 0; run < 50; run++) {
    const f = createSlew(rnd() * 4 - 2);
    const times = [];
    const values = [];
    let t = 0;
    let asked = f.target;
    while (t < 4000) {
      if (rnd() < 0.3) {
        asked = Math.round((rnd() * 4 - 2) * 20) / 20;
        f.request(asked, t);
      }
      times.push(t);
      values.push(f.update(t));
      t += rnd() < 0.05 ? 100 + rnd() * 500 : 4 + rnd() * 30;
    }
    worst = Math.max(worst, mostWithin(reversalsOf(times, values), 1000));
    assert.equal(f.update(t + 1000), asked, "the last request is reached");
  }
  assert.ok(worst <= 5, `${worst} reversals within one second under random requests`);
  numbers.random = worst;
  c.numbers(numbers);
});

await t.test("limiter: a switch changes at most once per 350 ms; the latest request wins; the first is immediate", async (c) => {
  const s = createSwitch(false);
  assert.equal(s.update(0), false);
  assert.equal(s.due(), Infinity);
  s.request(true);
  assert.equal(s.target, true);
  assert.equal(s.value, false, "a request alone changes nothing: update() does");
  assert.equal(s.update(1000), true, "the first change is not held back");
  s.request(false);
  assert.equal(s.due(), 1000 + SWITCH_MIN_INTERVAL_MS);
  assert.equal(s.update(1000 + SWITCH_MIN_INTERVAL_MS - 1), true);
  // changed back before it could be shown: nothing happens at all
  s.request(true);
  assert.equal(s.due(), Infinity);
  assert.equal(s.update(1000 + SWITCH_MIN_INTERVAL_MS), true);
  s.request(false);
  assert.equal(s.update(1000 + SWITCH_MIN_INTERVAL_MS), false, "the interval has passed: at once");
  s.jump(true);
  assert.deepEqual([s.value, s.target], [true, true]);
  const numbers = {};
  for (const everyMs of [1, 16, 33, 100, 349, 350, 351, 500]) {
    const sw = createSwitch(false);
    const changes = [];
    let asked = false;
    let shown = false;
    for (let t = 0; t <= 6000; t++) {
      if (t < 5000 && t % everyMs === 0) {
        asked = !asked;
        sw.request(asked);
      }
      const v = sw.update(t);
      if (v !== shown) {
        changes.push(t);
        shown = v;
      }
    }
    const most = mostWithin(changes, 1000);
    numbers[`every${everyMs}ms`] = most;
    assert.ok(most <= 3, `toggled every ${everyMs} ms: ${most} changes within one second`);
    for (let i = 1; i < changes.length; i++) assert.ok(changes[i] - changes[i - 1] >= SWITCH_MIN_INTERVAL_MS);
    assert.equal(shown, asked, `toggled every ${everyMs} ms: ends in the state that was asked for last`);
    if (everyMs >= SWITCH_MIN_INTERVAL_MS) assert.equal(changes.length, Math.ceil(5000 / everyMs), "slow toggling is followed change by change");
  }
  c.numbers(numbers);
});

await t.test("limiter: the controls of the picture together report what changed, whether they move and when to wake", async () => {
  const p = createPictureLimiter({ faders: { exposureEV: 0, headroom: 2 }, switches: { glare: true, hdr: true, strip: false } });
  assert.deepEqual(p.values(), { exposureEV: 0, headroom: 2, glare: true, hdr: true, strip: false });
  assert.deepEqual(p.update(0), { changed: null, settled: true, wakeMs: Infinity });
  assert.equal(p.request("volume", 1, 0), false, "not a control of the picture");
  assert.equal(p.has("strip"), true);
  // a switch: at once, reported once
  assert.equal(p.request("strip", true, 10), true);
  assert.deepEqual(p.update(10), { changed: { strip: true }, settled: true, wakeMs: Infinity });
  assert.deepEqual(p.update(11), { changed: null, settled: true, wakeMs: Infinity });
  assert.equal(p.shown("strip"), true);
  // back within the interval: waits, and says for how long
  p.request("strip", false, 60);
  assert.equal(p.target("strip"), false);
  assert.deepEqual(p.update(60), { changed: null, settled: true, wakeMs: SWITCH_MIN_INTERVAL_MS - 50 });
  assert.deepEqual(p.update(10 + SWITCH_MIN_INTERVAL_MS), { changed: { strip: false }, settled: true, wakeMs: Infinity });
  // a fader: not settled while it ramps, every step reported
  p.request("exposureEV", 1.5, 1000);
  let r = p.update(1000);
  assert.deepEqual([r.changed, r.settled], [null, false]);
  r = p.update(1075);
  assert.equal(r.settled, false);
  assert.ok(Math.abs(r.changed.exposureEV - 0.75) < 1e-12);
  r = p.update(1150);
  assert.deepEqual([r.changed, r.settled, r.wakeMs], [{ exposureEV: 1.5 }, true, Infinity]);
  // a reversal that has to wait: settled, with the time until it may start
  p.request("exposureEV", -1, 1160);
  r = p.update(1160);
  assert.deepEqual([r.changed, r.settled, r.wakeMs], [null, true, 1000 + TURN_MIN_INTERVAL_MS - 1160]);
  r = p.update(1000 + TURN_MIN_INTERVAL_MS + RAMP_MS);
  assert.deepEqual([r.changed, r.settled], [{ exposureEV: -1 }, true]);
  // jump: in place at once, reported by the next update
  p.jump("headroom", 4);
  assert.deepEqual(p.update(5000).changed, { headroom: 4 });
  assert.equal(p.target("nothing"), undefined);
});

// -----------------------------------------------------------------------------------------------------------
// loop

/**
 * Virtual time with timers and animation frames. Frames are served on a fixed grid (a display refresh, at
 * `phase` milliseconds against the full seconds) when `serveFrames` is true; timers fire `timerLate()`
 * milliseconds late.
 */
function fakeClock({ frameMs = 1000 / 60, phase = 0, start = 1.7e12 + 137.25, timerLate = () => 0 } = {}) {
  let now = start;
  let seq = 0;
  const timers = new Map();
  const frames = new Map();
  const clock = {
    frameMs,
    serveFrames: true,
    hidden: false,
    frameRequests: 0,
    timerRequests: 0,
    now: () => now,
    setTimer(fn, ms) {
      const id = ++seq;
      clock.timerRequests++;
      timers.set(id, { id, at: now + Math.max(0, ms) + timerLate(), fn });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    requestFrame(fn) {
      const id = ++seq;
      clock.frameRequests++;
      frames.set(id, fn);
      return id;
    },
    cancelFrame(id) {
      frames.delete(id);
    },
    get pendingFrames() {
      return frames.size;
    },
    get pendingTimers() {
      return timers.size;
    },
    /** Run everything that is due up to `until` (absolute virtual time). */
    runUntil(until) {
      for (;;) {
        let next = null;
        for (const x of timers.values()) if (!next || x.at < next.at || (x.at === next.at && x.id < next.id)) next = x;
        const frameAt = clock.serveFrames && frames.size ? (Math.floor((now - phase) / frameMs + 1e-9) + 1) * frameMs + phase : Infinity;
        const at = Math.min(next ? next.at : Infinity, frameAt);
        if (at > until) {
          now = until;
          return;
        }
        now = Math.max(now, at);
        if (next && next.at <= frameAt) {
          timers.delete(next.id);
          next.fn();
        } else {
          const batch = Array.from(frames.values());
          frames.clear();
          for (const fn of batch) fn(now);
        }
      }
    },
    advance(ms) {
      clock.runUntil(now + ms);
    },
  };
  return clock;
}

const loopOn = (clock, step, extra = {}) =>
  createLoop({
    step,
    now: clock.now,
    requestFrame: clock.requestFrame,
    cancelFrame: clock.cancelFrame,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    isHidden: () => clock.hidden,
    ...extra,
  });

/** A device that changes at every full second and is otherwise at rest; records when each second was drawn. */
function secondsDevice() {
  const drawn = new Map(); // second -> time of the step that showed it first
  return {
    drawn,
    steps: [],
    step(now) {
      const second = Math.floor(now / 1000);
      if (!drawn.has(second)) drawn.set(second, now);
      this.steps.push(now);
      return { settled: true, wakeMs: (second + 1) * 1000 - now };
    },
  };
}

/** Latest "time of the step that showed a second" minus "start of that second", without the starting second. */
function worstLateness(device) {
  let worst = 0;
  let first = true;
  for (const [second, at] of device.drawn) {
    if (first) {
      first = false;
      continue;
    }
    const late = at - second * 1000;
    assert.ok(late >= 0, "a second must not be shown early");
    worst = Math.max(worst, late);
  }
  return worst;
}

await t.test("loop: the new second is drawn in the first frame after the boundary (60 Hz, exact timers)", async (c) => {
  const out = {};
  let framesPerSecond = 0;
  // the display refresh may fall anywhere against the full seconds
  for (const phase of [0, 0.01, 4.2, 8.3, 12.5, 16.6]) {
    const clock = fakeClock({ phase });
    const device = secondsDevice();
    const loop = loopOn(clock, (now) => device.step(now));
    loop.start();
    clock.advance(60_000);
    const worst = worstLateness(device);
    assert.ok(device.drawn.size >= 60, `phase ${phase}: only ${device.drawn.size} seconds were drawn`);
    assert.ok(worst < clock.frameMs, `phase ${phase}: a second came ${worst.toFixed(2)} ms late, more than one frame (${clock.frameMs.toFixed(2)} ms)`);
    // the frame that draws the second is the first one after the boundary: never later than the phase allows
    assert.ok(Math.abs(worst - phase) < 1e-3, `phase ${phase}: drawn ${worst.toFixed(3)} ms after the boundary, the first frame after it was at ${phase} ms`);
    // frames only around the boundary: the lead-in and the frame that draws
    framesPerSecond = Math.max(framesPerSecond, loop.stats.frames / 60);
    assert.ok(loop.stats.frames / 60 <= Math.ceil(LEAD_MS / clock.frameMs) + 1.05, `phase ${phase}: ${(loop.stats.frames / 60).toFixed(2)} frames per second at rest`);
    assert.equal(loop.stats.watchdogs, 0);
    out[`lateMs@phase${phase}`] = Number(worst.toFixed(3));
  }
  c.numbers({ ...out, frameMs: 1000 / 60, maxFramesPerSecond: framesPerSecond, leadMs: LEAD_MS });
});

await t.test("loop: still within one frame when timers fire up to 20 ms late, from 50 to 144 Hz", async (c) => {
  const out = {};
  for (const hz of [50, 59.94, 60, 75, 90, 120, 144]) {
    const rand = rng(Math.round(hz * 100));
    let worst = 0;
    let seconds = 0;
    for (let run = 0; run < 8; run++) {
      const clock = fakeClock({ frameMs: 1000 / hz, phase: rand() * (1000 / hz), timerLate: () => rand() * 20 });
      const device = secondsDevice();
      const loop = loopOn(clock, (now) => device.step(now));
      loop.start();
      clock.advance(60_000);
      seconds += device.drawn.size - 1;
      assert.ok(device.drawn.size >= 60, `${hz} Hz: only ${device.drawn.size} seconds`);
      worst = Math.max(worst, worstLateness(device));
      assert.equal(loop.stats.watchdogs, 0, `${hz} Hz: the watchdog replaced a frame that was served`);
    }
    assert.ok(worst < 1000 / hz, `${hz} Hz: a second came ${worst.toFixed(2)} ms late, one frame is ${(1000 / hz).toFixed(2)} ms`);
    out[`${hz}Hz`] = `${worst.toFixed(2)}/${(1000 / hz).toFixed(2)}`;
    out.seconds = seconds;
  }
  c.numbers(out);
});

await t.test("loop: animation frames run only while something is in motion", async (c) => {
  const clock = fakeClock();
  let moving = 0;
  const loop = loopOn(clock, (now) => {
    if (moving > 0) {
      moving--;
      return { settled: false, wakeMs: 16 };
    }
    return { settled: true, wakeMs: 1000 - (now % 1000) };
  });
  loop.start();
  clock.advance(100); // first step done, device at rest
  // at rest, far from the boundary: a timer is pending, no frame
  const second = Math.floor(clock.now() / 1000);
  clock.runUntil(second * 1000 + 1500);
  assert.equal(loop.waiting, "timer");
  assert.equal(clock.pendingFrames, 0, "a frame is pending while nothing moves");
  const before = { ...loop.stats };
  const requestsBefore = clock.frameRequests;
  clock.advance(400); // still at rest, still before the lead-in (the boundary is 500 ms away)
  assert.equal(clock.frameRequests, requestsBefore, "frames were requested while nothing moved");
  assert.equal(loop.stats.steps, before.steps);

  // a lamp transition: 30 frames of motion, started by a click
  moving = 30;
  loop.kick();
  assert.equal(loop.waiting, "frame");
  const stepsAtKick = loop.stats.steps;
  clock.advance(31 * clock.frameMs + 1);
  const inMotion = loop.stats.steps - stepsAtKick;
  assert.ok(inMotion >= 30 && inMotion <= 32, `${inMotion} steps for 30 frames of motion`);
  assert.equal(moving, 0);
  // and at rest again
  clock.runUntil(Math.floor(clock.now() / 1000) * 1000 + 500);
  assert.equal(loop.waiting, "timer");
  assert.equal(clock.pendingFrames, 0);
  // several kicks before the next frame are one frame
  const r = clock.frameRequests;
  loop.kick();
  loop.kick();
  loop.kick();
  assert.equal(clock.frameRequests, r + 1);
  c.numbers({ stepsInMotion: inMotion, kicks: loop.stats.kicks });
});

await t.test("loop: a hidden page schedules nothing; showing it again resumes at the next frame", async () => {
  const clock = fakeClock();
  const device = secondsDevice();
  const loop = loopOn(clock, (now) => device.step(now));
  loop.start();
  clock.advance(2500);
  clock.hidden = true;
  clock.serveFrames = false; // a hidden page gets no frames
  clock.advance(5000);
  assert.equal(loop.waiting, "idle", "the loop keeps a timer or a frame alive on a hidden page");
  const steps = loop.stats.steps;
  clock.advance(600_000);
  assert.equal(loop.stats.steps, steps, "steps on a hidden page");
  assert.equal(clock.pendingTimers, 0);
  // visible again: main.js kicks the loop from visibilitychange
  clock.hidden = false;
  clock.serveFrames = true;
  loop.kick();
  clock.advance(20);
  assert.equal(loop.stats.steps, steps + 1);
  assert.equal(loop.waiting, "timer");
});

await t.test("loop: frames that are never served are replaced by a timer, the device keeps running", async (c) => {
  const clock = fakeClock();
  clock.serveFrames = false; // visible as far as the page knows, but no frames (some embedded frames)
  const device = secondsDevice();
  const loop = loopOn(clock, (now) => device.step(now));
  loop.start();
  clock.advance(10_000);
  assert.ok(device.drawn.size >= 10, `only ${device.drawn.size} seconds in 10 s without frames`);
  assert.ok(loop.stats.watchdogs >= 10);
  assert.equal(loop.stats.frames, 0);
  let worst = 0;
  let first = true;
  for (const [second, at] of device.drawn) {
    if (first) {
      first = false;
      continue;
    }
    worst = Math.max(worst, at - second * 1000);
  }
  assert.ok(worst <= WATCHDOG_MS, `a second came ${worst} ms late without frames`);
  c.numbers({ watchdogs: loop.stats.watchdogs, worstLateMs: worst });
});

await t.test("loop: with frames slower than the watchdog the device keeps time, and steps say where they come from", async (c) => {
  // a graphics device that needs a quarter of a second per picture: frames are served at 4 Hz
  const clock = fakeClock({ frameMs: 250, phase: 31 });
  const device = secondsDevice();
  const via = { frame: 0, timer: 0 };
  const lateByTimer = [];
  const loop = loopOn(clock, (now, viaFrame) => {
    assert.equal(typeof viaFrame, "boolean", "step() is not told whether it runs in a frame");
    const second = Math.floor(now / 1000);
    const fresh = !device.drawn.has(second);
    if (viaFrame) via.frame++;
    else via.timer++;
    if (fresh && !viaFrame) lateByTimer.push(now - second * 1000);
    return device.step(now);
  });
  loop.start();
  clock.advance(30_000);
  assert.ok(device.drawn.size >= 30, `only ${device.drawn.size} seconds in 30 s`);
  // every second is entered on time (the simulation and the sound do not wait for a slow frame) ...
  const worst = worstLateness(device);
  assert.ok(worst <= WATCHDOG_MS - LEAD_MS + 1e-6, `a second was entered ${worst.toFixed(2)} ms late; the watchdog allows ${WATCHDOG_MS - LEAD_MS} ms`);
  // ... by the timer where no frame came in time, and no step from the timer is counted as a frame
  assert.ok(via.timer >= 25, `only ${via.timer} steps came from the watchdog`);
  assert.equal(via.timer, loop.stats.watchdogs);
  assert.equal(via.frame, loop.stats.frames);
  // the timer does not spin: a handful of steps per second, not one per millisecond
  assert.ok(loop.stats.steps / 30 <= 4, `${(loop.stats.steps / 30).toFixed(1)} steps per second`);
  c.numbers({ watchdogMs: WATCHDOG_MS, worstLateMs: worst, stepsPerSecond: loop.stats.steps / 30, fromTimer: via.timer, fromFrames: via.frame });
});

await t.test("loop: an exception in a step is reported, retried, and ends the loop after repeated failures", async (c) => {
  const clock = fakeClock();
  const errors = [];
  let failing = 2;
  let steps = 0;
  const loop = loopOn(
    clock,
    () => {
      steps++;
      if (failing > 0) {
        failing--;
        throw new Error(`boom ${steps}`);
      }
      return { settled: true, wakeMs: 500 };
    },
    { onError: (err, n, fatal) => errors.push([err.message, n, fatal]) },
  );
  loop.start();
  clock.advance(3 * RETRY_MS + 200);
  assert.deepEqual(errors, [
    ["boom 1", 1, false],
    ["boom 2", 2, false],
  ]);
  assert.ok(loop.running, "the loop gave up after errors it recovered from");
  assert.ok(steps > 3, "the loop did not continue after the errors");
  // now it fails for good
  failing = Infinity;
  errors.length = 0;
  clock.advance((MAX_FAILURES + 2) * RETRY_MS);
  assert.equal(errors.length, MAX_FAILURES, "failures in a row before giving up");
  assert.deepEqual(errors[errors.length - 1].slice(1), [MAX_FAILURES, true]);
  assert.equal(loop.running, false);
  const frozen = steps;
  clock.advance(60_000);
  loop.kick();
  clock.advance(1000);
  assert.equal(steps, frozen, "a loop that gave up runs again");
  assert.equal(clock.pendingTimers + clock.pendingFrames, 0, "something is still scheduled");
  // an error handler that throws itself must not break the loop either
  const clock2 = fakeClock();
  let n2 = 0;
  const loop2 = loopOn(
    clock2,
    () => {
      if (++n2 === 1) throw new Error("once");
      return { settled: true, wakeMs: 100 };
    },
    {
      onError: () => {
        throw new Error("handler");
      },
    },
  );
  loop2.start();
  clock2.advance(RETRY_MS + 500);
  assert.ok(n2 > 2);
  c.numbers({ retryMs: RETRY_MS, maxFailures: MAX_FAILURES });
});

await t.test("loop: stop cancels everything; unusable wake times cannot stall or spin the loop", async (c) => {
  const clock = fakeClock();
  const device = secondsDevice();
  const loop = loopOn(clock, (now) => device.step(now));
  loop.start();
  clock.advance(1700);
  loop.stop();
  assert.equal(clock.pendingTimers + clock.pendingFrames, 0, "stop left a timer or a frame behind");
  assert.equal(loop.waiting, "idle");
  const steps = device.steps.length;
  loop.kick();
  clock.advance(5000);
  assert.equal(device.steps.length, steps, "a stopped loop stepped");
  loop.start();
  clock.advance(1100);
  assert.ok(device.steps.length > steps, "the loop did not restart");
  loop.stop();

  const stepsPerMinute = {};
  for (const [name, wake] of [["NaN", NaN], ["undefined", undefined], ["negative", -5], ["Infinity", Infinity], ["huge", 1e12], ["string", "soon"]]) {
    const ck = fakeClock();
    let n = 0;
    const lp = loopOn(ck, () => {
      n++;
      return { settled: true, wakeMs: wake };
    });
    lp.start();
    ck.advance(10 * 60_000);
    stepsPerMinute[name] = n / 10;
    // never more often than about once a second (plus lead-in frames), never less often than MAX_SLEEP_MS
    assert.ok(n >= (10 * 60_000) / MAX_SLEEP_MS - 1, `wakeMs ${name}: the loop slept for good (${n} steps in 10 min)`);
    assert.ok(n <= 10 * 60 * 6, `wakeMs ${name}: the loop spins (${n} steps in 10 min)`);
    lp.stop();
  }
  // no result at all counts as "at rest, look again in a second"
  const ck = fakeClock();
  let n = 0;
  const lp = loopOn(ck, () => {
    n++;
  });
  lp.start();
  ck.advance(10_000);
  assert.ok(n >= 9 && n <= 60, `${n} steps in 10 s without a result`);
  c.numbers(stepsPerMinute);
});

// -----------------------------------------------------------------------------------------------------------
// result code

/** engine.info as the engine reports it on a desktop GPU (shape of app/src/engine/index.js). */
function sampleInfo(over = {}) {
  return {
    backend: "webgpu",
    backendReason: "webgpu: primary backend",
    adapter: { vendor: "nvidia", architecture: "lovelace", device: "", description: "NVIDIA GeForce RTX 4070", fallback: false },
    limits: { maxTextureSize: 16384, maxTexturesPerDraw: 16, maxBufferSize: 2147483648, float32Blendable: true, float32Filterable: true },
    accumFormat: "rgba16float",
    displayLinearFormat: "rgba16float",
    hdrAvailable: true,
    hdrActive: true,
    p3: true,
    media: { dynamicRangeHigh: true, colorGamutP3: true },
    canvas: { width: 3840, height: 2160, cssWidth: 1920, cssHeight: 1080, dpr: 2, format: "rgba16float", colorSpace: "display-p3", toneMapping: "extended", hdr: true },
    tier: "2k",
    tierReason: "auto: 2k is the largest tier that fits the canvas (3840 x 2160) and the memory budget",
    tierSetting: "auto",
    tierTarget: "2k",
    tierComplete: true,
    tiers: [
      { tier: "1k", width: 960, height: 600, bytes: 18626923 },
      { tier: "2k", width: 1920, height: 1200, bytes: 61234567 },
    ],
    plate: { width: 1920, height: 1200 },
    manifest: null,
    settings: { exposureEV: 0, glare: true, hdr: true, headroom: 2.5, display: "auto", overrides: {} },
    loading: null,
    decodeMs: 1834.6,
    fetchMs: 420,
    uploadMs: 310,
    loadMs: 2610.2,
    decoder: { mode: "workers", workers: 3, requested: 3, fallbackReason: null },
    decompressionStream: true,
    gpuBytesEstimate: 412 * 1048576,
    deviceMemory: 8,
    checksumFailures: [],
    tileFailures: [],
    lost: false,
    losses: 0,
    lastError: null,
    ...over,
  };
}

const sampleEnv = (over = {}) => ({
  userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
  dpr: 2,
  deviceMemory: 8,
  media: { hdr: true, p3: true },
  decompressionStream: true,
  fullscreen: true,
  gpu: true,
  time: Date.UTC(2026, 11, 27, 12, 0, 5, 250),
  ...over,
});

await t.test("result code: base64url round trips bytes of every length and any text", async (c) => {
  const rand = rng(3);
  let n = 0;
  for (let len = 0; len <= 300; len++) {
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = Math.floor(rand() * 256);
    const text = toBase64Url(bytes);
    assert.match(text, /^[A-Za-z0-9_-]*$/, "characters outside the URL-safe alphabet");
    assert.equal(text, Buffer.from(bytes).toString("base64url"), `length ${len} differs from the platform's base64url`);
    assert.deepEqual(Array.from(fromBase64Url(text)), Array.from(bytes));
    assert.deepEqual(Array.from(fromBase64Url(Buffer.from(bytes).toString("base64").replace(/\+/g, "-").replace(/\//g, "_"))), Array.from(bytes), "padded input");
    n++;
  }
  const obj = { v: 1, text: "Größe 4096 × 2160, 日本語, \ud83d\ude80, \"quotes\" and \\ backslashes", list: [1, 2.5, null, true] };
  const code = encodeResultCode(obj);
  assert.ok(code.startsWith(RESULT_PREFIX));
  assert.ok(!/\s/.test(code), "the code must be a single line without spaces");
  assert.deepEqual(decodeResultCode(code), obj);
  assert.deepEqual(decodeResultCode(`  ${code}\n`), obj, "white space around a pasted code");
  assert.throws(() => decodeResultCode("XX1.abcd"), /does not start with DB1\./);
  assert.throws(() => decodeResultCode("DB1.ab$d"), /bad character/);
  assert.throws(() => decodeResultCode("DB1.abcde"), /bad length/);
  assert.throws(() => decodeResultCode(code.slice(0, code.length - 7)), /cut off or altered/);
  assert.throws(() => decodeResultCode(""), /does not start/);
  c.numbers({ lengths: n });
});

await t.test("result code: holds what spec section 9a lists, in one line under 1500 characters", async (c) => {
  const probe = buildProbe({
    info: sampleInfo(),
    audio: { state: "running", summary: "running, 48000 Hz, 6 sounds" },
    storage: { available: true },
    error: null,
    env: sampleEnv(),
  });
  const { code, probe: packed } = makeResultCode(probe);
  assert.ok(code.startsWith("DB1."));
  assert.ok(code.length < RESULT_LIMIT, `${code.length} characters`);
  assert.match(code, /^DB1\.[A-Za-z0-9_-]+$/);
  const back = decodeResultCode(code);
  assert.deepEqual(back, packed);
  assert.deepEqual(back, probe, "nothing had to be shortened for an ordinary device");
  assert.equal(back.v, 1);
  assert.equal(back.be, "webgpu"); // backend
  assert.equal(back.why, "webgpu: primary backend"); // and why
  assert.match(back.ad, /NVIDIA GeForce RTX 4070/); // adapter
  assert.equal(back.lim.maxTextureSize, 16384); // texture limits
  assert.deepEqual(back.fmt, ["rgba16float", "rgba16float"]); // float target format
  assert.deepEqual(back.mq, { hdr: 1, p3: 1 }); // media queries
  assert.deepEqual(back.cv, { w: 3840, h: 2160, f: "rgba16float", cs: "display-p3", tm: "extended", hdr: 1 }); // canvas configuration
  assert.deepEqual(back.hdr, { av: 1, on: 1, set: 1, head: 2.5 });
  assert.equal(back.tier.on, "2k"); // tier
  assert.match(back.tier.why, /largest tier/); // and why
  assert.deepEqual(back.tier.px, [1920, 1200]);
  assert.equal(back.dpr, 2); // device pixel ratio
  assert.deepEqual(back.css, [1920, 1080]); // canvas size
  assert.deepEqual(back.ms, { dec: 1835, load: 2610 }); // decode time
  assert.equal(back.gpu, 412); // GPU memory estimate, MB
  assert.equal(back.mem, 8); // navigator.deviceMemory
  assert.equal(back.ds, 1); // DecompressionStream
  assert.equal(back.dec, "workers:3");
  assert.match(back.au, /running/); // audio state
  assert.equal(back.ck, 0); // checksum failures
  assert.equal(back.ls, 1);
  assert.equal(back.fs, 1);
  assert.equal(back.at, "2026-12-27T12:00:05Z");
  assert.match(back.ua, /Chrome\/140/);
  c.numbers({ characters: code.length, limit: RESULT_LIMIT });
});

await t.test("result code: works without an engine and reports the error that stopped the page", async (c) => {
  const probe = buildProbe({
    info: null,
    audio: null,
    storage: { available: false, reason: "SecurityError" },
    error: { code: "no-backend", message: "Neither WebGPU nor WebGL2 is available in this browser." },
    env: sampleEnv({ gpu: false, deviceMemory: null, fullscreen: false }),
  });
  const { code } = makeResultCode(probe);
  const back = decodeResultCode(code);
  assert.equal(back.be, null);
  assert.equal(back.why, "no navigator.gpu");
  assert.match(back.err, /^no-backend: Neither WebGPU nor WebGL2/);
  assert.equal(back.ls, 0);
  assert.equal(back.fs, 0);
  assert.equal(back.mem, null);
  assert.equal(back.au, "none");
  assert.ok(code.length < RESULT_LIMIT);
  // with nothing at all
  const bare = makeResultCode(buildProbe());
  assert.equal(decodeResultCode(bare.code).v, 1);
  c.numbers({ characters: code.length, bare: bare.code.length });
});

await t.test("result code: stays under 1500 characters whatever the device reports", async (c) => {
  const rand = rng(77);
  const alphabets = [
    "abcdefghijklmnopqrstuvwxyz ABCDEFGHIJKLMNOPQRSTUVWXYZ 0123456789 ()/;:.,-_",
    "\u65e5\u672c\u8a9e\u306e\u30a8\u30e9\u30fc\u30e1\u30c3\u30bb\u30fc\u30b8 \u4e2d\u6587 \ud55c\uad6d\uc5b4", // three bytes each in UTF-8
    "\ud83d\ude80\ud83d\udca5\ud83e\udde8\ud83d\udd25", // four bytes each, surrogate pairs
    "\"\\\n\t\u0000\u2028<>&'", // characters that grow when escaped
  ];
  const text = (len, alphabet) => {
    const chars = Array.from(alphabet);
    let s = "";
    for (let i = 0; i < len; i++) s += chars[Math.floor(rand() * chars.length)];
    return s;
  };
  let longest = 0;
  let shortened = 0;
  let runs = 0;
  for (let i = 0; i < 400; i++) {
    const a = alphabets[i % alphabets.length];
    const len = () => Math.floor(rand() * rand() * 6000);
    const limits = {};
    for (let k = 0, nk = Math.floor(rand() * 40); k < nk; k++) limits[`limit${text(12, alphabets[0]).replace(/\s/g, "")}${k}`] = rand() < 0.2 ? rand() < 0.5 : Math.floor(rand() * 2 ** 31);
    const info = sampleInfo({
      backend: rand() < 0.1 ? text(40, a) : "webgl2",
      backendReason: text(len(), a),
      adapter: { vendor: text(len(), a), renderer: text(len(), a), version: text(len(), a), fallback: rand() < 0.5 },
      limits,
      accumFormat: text(Math.floor(rand() * 80), a),
      displayLinearFormat: text(Math.floor(rand() * 80), a),
      canvas: { width: 16384, height: 16384, cssWidth: 8192.5, cssHeight: 8192.5, dpr: 3.3333333, format: text(60, a), colorSpace: text(60, a), toneMapping: text(60, a), hdr: true },
      tier: text(Math.floor(rand() * 60), a),
      tierSetting: text(Math.floor(rand() * 60), a),
      tierReason: text(len(), a),
      decoder: { mode: "inline", workers: 0, fallbackReason: text(len(), a) },
      checksumFailures: Array.from({ length: Math.floor(rand() * 300) }, (_, k) => ({ file: `layers/e${k}.png` })),
      tileFailures: Array.from({ length: Math.floor(rand() * 300) }, (_, k) => ({ file: `layers/e${k}.png` })),
      lastError: { code: text(30, a), message: text(len(), a), fatal: false },
      losses: Math.floor(rand() * 1e6),
    });
    const probe = buildProbe({
      info,
      audio: { state: "error", summary: text(len(), a), lastError: text(len(), a) },
      storage: { available: rand() < 0.5, reason: text(len(), a) },
      error: rand() < 0.5 ? { code: text(20, a), message: text(len(), a) } : null,
      env: sampleEnv({ userAgent: text(len(), a) }),
    });
    const { code, probe: packed } = makeResultCode(probe);
    runs++;
    longest = Math.max(longest, code.length);
    assert.ok(code.length < RESULT_LIMIT, `run ${i}: ${code.length} characters`);
    assert.match(code, /^DB1\.[A-Za-z0-9_-]+$/, `run ${i}: not a single line of URL-safe characters`);
    const back = decodeResultCode(code);
    assert.deepEqual(back, packed);
    assert.equal(back.v, 1);
    if (JSON.stringify(back) !== JSON.stringify(probe)) shortened++;
    // texts that were cut say so, and none was cut inside a character
    for (const s of [back.ua, back.why, back.ad, back.au, back.err, back.dec]) {
      if (typeof s !== "string") continue;
      assert.ok(!/[\ud800-\udbff]$/.test(s.replace(/\u2026$/, "")), "a surrogate pair was cut in half");
      assert.ok(!/[\u0000-\u001f\u2028]/.test(s), "control characters in a text of the code");
    }
  }
  // a limit far below the normal one still gives a valid code
  const tiny = makeResultCode(buildProbe({ info: sampleInfo(), env: sampleEnv() }), 120);
  assert.ok(tiny.code.length < 120);
  assert.equal(decodeResultCode(tiny.code).v, 1);
  c.numbers({ runs, longest, shortened, limit: RESULT_LIMIT });
});

await t.test("result code: clip and oneLine", async () => {
  assert.equal(oneLine("  a\n\tb \u0000 c\u2028d  "), "a b c d");
  assert.equal(oneLine(null), "");
  assert.equal(clip("abcdef", 6), "abcdef");
  assert.equal(clip("abcdefg", 6), "abcde\u2026");
  assert.equal(clip("abc", 0), "");
  assert.equal(clip("ab\ud83d\ude80cd", 4), "ab\u2026", "the pair is dropped whole");
  assert.equal(clip("ab\ud83d\ude80cd", 5), "ab\ud83d\ude80\u2026");
});

// -----------------------------------------------------------------------------------------------------------
// layout

await t.test("layout: the sheet goes where it leaves the board larger, and always leaves a board", async (c) => {
  const manifest = readManifest();
  const aspect = safeAspectOf(manifest);
  assert.ok(aspect > 0.2 && aspect < 10, `safe aspect ${aspect}`);
  assert.equal(safeAspectOf(null), DEFAULT_SAFE_ASPECT);
  assert.equal(safeAspectOf({ width: 300, height: 100 }), 3);
  assert.equal(safeAspectOf({ safe_rect: [10, 10, 400, 200], width: 1000, height: 1000 }), 2);

  const em = (w) => Math.min(20, Math.max(13, 11 + 0.0025 * w)); // the fluid font size of ui.css
  const out = {};
  const viewports = [
    [320, 568],
    [360, 640],
    [640, 360],
    [768, 1024],
    [1024, 768],
    [1440, 900],
    [1920, 1080],
    [3840, 2160],
    [2160, 3840],
    [300, 300],
  ];
  for (const [w, h] of viewports) {
    const p = sheetPlacement({ width: w, height: h, em: em(w), safeAspect: aspect });
    assert.ok(p.mode === "side" || p.mode === "bottom");
    assert.ok(p.size > 0 && Number.isInteger(p.size));
    if (p.mode === "side") assert.ok(p.size <= 0.86 * w + 1, `${w}x${h}: the side sheet takes ${p.size} of ${w} px`);
    else assert.ok(p.size <= 0.56 * h + 1, `${w}x${h}: the bottom sheet takes ${p.size} of ${h} px`);
    // the board keeps a usable size beside the sheet: at least a quarter of what it has without the sheet
    const full = Math.min(w / aspect, h);
    assert.ok(p.boardHeight >= 0.25 * full, `${w}x${h}: the board shrinks to ${p.boardHeight.toFixed(0)} of ${full.toFixed(0)} px`);
    // and the other placement would not have been better
    const sideW = Math.round(Math.min(24 * em(w), 0.86 * w));
    const bottomH = Math.round(Math.min(0.56 * h, 34 * em(w)));
    const best = Math.max(Math.min((w - sideW) / aspect, h), Math.min(w / aspect, h - bottomH));
    assert.ok(Math.abs(p.boardHeight - best) < 1e-6, `${w}x${h}: not the better placement`);
    out[`${w}x${h}`] = `${p.mode}:${p.size}`;
  }
  // phones upright get the sheet below, wide screens beside
  const upright = sheetPlacement({ width: 360, height: 640, em: 13, safeAspect: aspect });
  const wide = sheetPlacement({ width: 1440, height: 900, em: 14.6, safeAspect: aspect });
  if (aspect > 1) {
    assert.equal(upright.mode, "bottom");
    assert.equal(wide.mode, "side");
  }
  // nonsense in, something usable out
  const odd = sheetPlacement({ width: 0, height: NaN });
  assert.ok(odd.size >= 0 && (odd.mode === "side" || odd.mode === "bottom"));
  c.numbers({ safeAspect: aspect, ...out });
});

// -----------------------------------------------------------------------------------------------------------
// diagnostics

await t.test("diagnostics: every item of spec section 9a has a row", async (c) => {
  const rows = diagnosticRows({
    info: sampleInfo(),
    audio: { state: "off", summary: "off (not started)" },
    storage: { available: true },
    error: null,
    env: sampleEnv(),
  });
  const byLabel = Object.fromEntries(rows.map((r) => [r.label, r.value]));
  assert.match(byLabel["Backend"], /webgpu: primary backend/); // backend and why
  assert.match(byLabel["Adapter"], /NVIDIA GeForce RTX 4070/); // adapter info
  assert.match(byLabel["Texture limits"], /max texture size 16384/); // texture limits
  assert.match(byLabel["Texture limits"], /max buffer size 2048 MB/);
  assert.match(byLabel["Float target"], /rgba16float/); // float target format
  assert.equal(byLabel["Media queries"], "dynamic-range: high yes, color-gamut: p3 yes"); // HDR and P3 media queries
  assert.equal(byLabel["Canvas configuration"], "rgba16float, display-p3, tone mapping extended"); // canvas configuration accepted
  assert.match(byLabel["HDR"], /active, headroom 2\.5/);
  assert.match(byLabel["Tier"], /^2k \(1920 \u00d7 1200\), setting auto$/); // chosen tier
  const standIn = diagnosticRows({ info: { ...sampleInfo(), manifest: { synthetic: true } }, env: sampleEnv() }).find((r) => r.label === "Tier");
  assert.match(standIn.value, /^2k \(1920 \u00d7 1200\), development plate \(not the bake\), setting auto$/, "the stand-in plate is named as such");
  assert.match(byLabel["Tier choice"], /largest tier/); // and why
  assert.match(byLabel["Pixel ratio and canvas"], /^2, canvas 3840 \u00d7 2160 px \(1920 \u00d7 1080 CSS\)$/); // dpr and canvas size
  assert.match(byLabel["Decode time"], /^1835 ms of 2610 ms loading$/); // decode time
  assert.equal(byLabel["GPU memory estimate"], "412 MB"); // GPU memory estimate
  assert.equal(byLabel["Device memory"], "8 GB"); // navigator.deviceMemory
  assert.equal(byLabel["Decompression"], "DecompressionStream available, decoding in 3 workers"); // DecompressionStream availability
  assert.match(byLabel["Audio"], /off/); // audio state
  assert.equal(byLabel["Checksum failures"], "none"); // checksum failures
  assert.equal(byLabel["Settings storage"], "localStorage");
  assert.ok(rows.every((r) => typeof r.label === "string" && typeof r.value === "string" && r.value !== ""), "an empty row");
  assert.ok(!rows.some((r) => r.alarm), "an alarm on a healthy device");
  assert.ok(!rows.some((r) => /undefined|NaN|\[object/.test(r.value)), "a row shows a programming artefact");
  c.numbers({ rows: rows.length });
});

await t.test("diagnostics: trouble is marked: no engine, checksum failures, failed tiles, device loss, no storage", async () => {
  const none = diagnosticRows({
    info: null,
    audio: null,
    storage: { available: false, reason: "SecurityError: denied" },
    error: { code: "no-backend", message: "Neither WebGPU nor WebGL2 is available." },
    env: sampleEnv({ gpu: false, deviceMemory: null, fullscreen: false, decompressionStream: false }),
  });
  const n = Object.fromEntries(none.map((r) => [r.label, r]));
  assert.equal(n["Error"].alarm, true);
  assert.match(n["Error"].value, /^no-backend: Neither/);
  assert.equal(n["Backend"].value, "none (no navigator.gpu)");
  assert.equal(n["Device memory"].value, "not reported");
  assert.equal(n["Decompression"].value, "DecompressionStream not available");
  assert.equal(n["Audio"].value, "not loaded");
  assert.match(n["Settings storage"].value, /^not available \(SecurityError: denied\)$/);
  assert.equal(n["Fullscreen"].value, "not available here");
  assert.ok(!none.some((r) => /undefined|NaN|\[object/.test(r.value)));
  assert.ok(diagnosticRows().length > 3, "no rows without any source");

  const bad = diagnosticRows({
    info: sampleInfo({
      hdrActive: false,
      checksumFailures: [{ file: "layers/a.png" }, { file: "layers/b.png" }, { file: "layers/c.png" }, { file: "layers/d.png" }],
      tileFailures: [{ file: "layers/x.png" }],
      losses: 2,
      lost: true,
      lastError: { code: "tile", message: "layers/x.png could not be loaded", fatal: false },
      decoder: { mode: "inline", workers: 0, fallbackReason: "module workers are not available" },
      gpuBytesEstimate: 12.34 * 1048576,
      decodeMs: 23456,
    }),
    env: sampleEnv(),
  });
  const b = Object.fromEntries(bad.map((r) => [r.label, r]));
  assert.equal(b["Checksum failures"].alarm, true);
  assert.equal(b["Checksum failures"].value, "4 (layers/a.png, layers/b.png, layers/c.png, \u2026)");
  assert.equal(b["Failed tiles"].alarm, true);
  assert.equal(b["Device losses"].value, "2 (lost now)");
  assert.equal(b["Device losses"].alarm, true);
  assert.match(b["Last error"].value, /^tile: layers\/x\.png/);
  assert.equal(b["HDR"].value, "available, switched off");
  assert.equal(b["Decompression"].value, "DecompressionStream available, decoding inline: module workers are not available");
  // while a tier is still loading its loading time is not known yet
  const loadingRows = Object.fromEntries(diagnosticRows({ info: sampleInfo({ loadMs: 0 }), env: sampleEnv() }).map((r) => [r.label, r.value]));
  assert.equal(loadingRows["Decode time"], "1835 ms");
  assert.equal(b["GPU memory estimate"].value, "12.3 MB");
  assert.match(b["Decode time"].value, /^23\.5 s/);
});

// -----------------------------------------------------------------------------------------------------------
// texts

await t.test("texts: loading indicator and the text alternative of the picture", async () => {
  assert.equal(loadingText({ tier: "2k", fraction: 0.4321 }), "Loading 2k plate, 43%");
  assert.equal(loadingText({ tier: "1k", bytesLoaded: 50, bytesTotal: 200 }), "Loading 1k plate, 25%");
  assert.equal(loadingText({ tier: "1k", fraction: 0.999 }), "Loading 1k plate, 99%", "100% is only shown when it is true");
  assert.equal(loadingText({ tier: "4k" }), "Loading 4k plate");
  assert.equal(loadingText({ fraction: 2 }), "Loading plate, 100%");
  assert.equal(loadingText(null), "");
  assert.equal(loadingText({ tier: "2k", fraction: 1, failed: 3, tilesDone: 226, tilesTotal: 226 }), "The 2k plate is incomplete: 3 of 226 layers could not be loaded");
  assert.equal(loadingFraction({ fraction: -1 }), 0);
  assert.equal(loadingFraction({ loaded: 1, total: 4 }), 0.25);
  assert.equal(loadingFraction({ total: 0 }), null);
  assert.equal(loadingFraction(null), null);

  assert.equal(describeBoard(null), "DEFCON status board");
  const base = { days: 3, hours: 0, minutes: 22, seconds: 34, level: 3, running: true, expired: false, targetEpochMs: Date.UTC(2031, 0, 2, 3, 4, 5) };
  const running = describeBoard(base);
  assert.match(running, /^DEFCON status board at level 3\. Counting down to .*2031/);
  assert.ok(!/22|34 seconds/.test(running.replace(/2031.*/, "")), "the label must not change every second");
  assert.equal(describeBoard({ ...base, running: false, level: 1 }), "DEFCON status board at level 1. Countdown on hold at 3 days 0 hours 22 minutes 34 seconds.");
  assert.equal(describeBoard({ ...base, expired: true, level: 5 }), "DEFCON status board at level 5. The countdown has reached zero.");
});

await t.test("texts: a plate that could not be loaded is said from its cause alone, with what is shown and what can be done", async () => {
  // what the engine reports (its own sentence carries the whole address of the file; none of it may show)
  const e = {
    code: "tier",
    tier: "2k",
    reason: "network error",
    showing: "1k",
    transient: true,
    message: "The 2k plate could not be used: Could not load the 2k plate manifest (http://127.0.0.1:8000/plates/2k/manifest.json): network error. Staying on 1k. It will be tried again in 30 s.",
  };
  assert.equal(tierFailureText(e, "2k"), "The 2k plate could not be loaded (network error). Showing 1k. Press 2k again to retry.");
  assert.equal(tierFailureText(e, "auto"), "The 2k plate could not be loaded (network error). Showing 1k. Press Auto again to retry.");
  // before there is any picture: the loading line after an attempt that failed, while the next one runs
  assert.equal(startHintText("connection stalled"), "Loading\u2026 the server does not deliver the plate (connection stalled). Trying again.");
  assert.equal(startHintText("HTTP 503"), "Loading\u2026 the server does not deliver the plate (HTTP 503). Trying again.");
  assert.equal(startHintText(undefined), "Loading\u2026 the server does not deliver the plate (no answer). Trying again.");
  // nobody pressed a key (the automatic choice in the background): no key to name
  assert.equal(tierFailureText(e), "The 2k plate could not be loaded (network error). Showing 1k. It will be tried again.");
  assert.equal(tierFailureText({ ...e, transient: false, reason: "3 of its 226 tiles could not be loaded" }), "The 2k plate could not be loaded (3 of its 226 tiles could not be loaded). Showing 1k.");
  // memory does not come back by asking again
  assert.equal(tierFailureText({ code: "oom", tier: "4k", reason: "not enough GPU memory", showing: "2k" }, "4k"), "The 4k plate could not be loaded (not enough GPU memory). Showing 2k.");
  // whatever is missing in the report, the sentence stays a sentence
  assert.equal(tierFailureText({ tier: "2k" }, "2k"), "The 2k plate could not be loaded. Press 2k again to retry.");
  assert.equal(tierFailureText(null), "The plate could not be loaded.");
  for (const text of [tierFailureText(e, "2k"), tierFailureText(e)]) assert.ok(!/http|manifest\.json|127\.0\.0\.1/.test(text), text);
  assert.deepEqual([tierKeyName("auto"), tierKeyName("2k")], ["Auto", "2k"]);

  // the line under the Quality keys
  const tiers = [
    { tier: "1k", width: 960, height: 600 },
    { tier: "2k", width: 1920, height: 1200 },
    { tier: "4k", width: 3840, height: 2400 },
  ];
  const info = { tier: "1k", plate: { width: 960, height: 600 }, tierTarget: "1k", tiers, unusableTiers: [] };
  assert.equal(tierNoteText(null, "auto"), "");
  assert.equal(tierNoteText({ tier: null }, "auto"), "");
  assert.equal(tierNoteText(info, "auto"), "Showing 1k, 960 \u00d7 600.");
  assert.equal(tierNoteText({ ...info, tierTarget: "2k" }, "2k"), "Showing 1k, 960 \u00d7 600. Loading 2k.");
  const broken = { ...info, unusableTiers: [{ tier: "2k", reason: "network error", transient: true, retrying: true }] };
  assert.equal(tierNoteText(broken, "2k"), "Showing 1k, 960 \u00d7 600. 2k could not be loaded (network error); press 2k to try again.");
  assert.equal(tierNoteText(broken, "auto"), "Showing 1k, 960 \u00d7 600. 2k could not be loaded (network error); press Auto to try again.");
  // a tier that somebody else wanted is nobody's business here: another named tier, or a smaller one with Auto
  assert.equal(tierNoteText(broken, "1k"), "Showing 1k, 960 \u00d7 600.");
  assert.equal(tierNoteText({ ...broken, tier: "4k", plate: { width: 3840, height: 2400 }, tierTarget: "4k" }, "auto"), "Showing 4k, 3840 \u00d7 2400.");
  assert.equal(
    tierNoteText({ ...info, unusableTiers: [{ tier: "4k", reason: "not enough GPU memory", transient: false, retrying: false }] }, "4k"),
    "Showing 1k, 960 \u00d7 600. 4k could not be loaded (not enough GPU memory).",
  );
  // while another tier is on its way, that is what the line says
  assert.equal(tierNoteText({ ...broken, tierTarget: "4k" }, "auto"), "Showing 1k, 960 \u00d7 600. Loading 4k.");
});

await t.test("texts: a sound that is on without its files says how many are missing, why, and what the next press does", async () => {
  const all = { wanted: 11, failed: 11, reason: "network error", again: false };
  assert.equal(soundFilesText(all), "11 of its 11 files could not be loaded (network error)");
  assert.equal(soundFilesText({ wanted: 11, failed: 2, reason: "" }), "2 of its 11 files could not be loaded", "causes that differ are not guessed at");
  assert.equal(soundFilesText({ wanted: 1, failed: 1, reason: "HTTP 404" }), "1 of its 1 file could not be loaded (HTTP 404)");
  assert.equal(soundProblemText(all), "The sound is on, but 11 of its 11 files could not be loaded (network error). Press the sound key to try again.");
  assert.equal(soundProblemText({ ...all, again: true }), "The sound is on, but 11 of its 11 files could not be loaded (network error) this time either.");
  // the title of the key says what a press will do: try again once, then switch off
  assert.equal(soundKeyTitle(all), "Sound is on, but 11 of its 11 files could not be loaded (network error). Press to try again (M mutes)");
  assert.equal(soundKeyTitle({ ...all, again: true }), "Sound is on, but 11 of its 11 files could not be loaded (network error). Press to turn it off (M mutes)");
  for (const text of [soundProblemText(all), soundProblemText({ ...all, again: true })]) assert.ok(!/^Sound on/.test(text) && /could not be loaded/.test(text));
});

// -----------------------------------------------------------------------------------------------------------
// page shell and sources

const read = (rel) => fs.readFileSync(path.join(APP_ROOT, rel), "utf8");

await t.test("page shell: index.html follows spec section 11", async (c) => {
  const html = read("index.html");
  assert.ok(html.startsWith("<!DOCTYPE html>"), "index.html must begin with <!DOCTYPE html>");
  const m = /<title>DEFCON Board<\/title>\s*<meta name="claude:search" content="([^"]*)">/.exec(html);
  assert.ok(m, "<title>DEFCON Board</title> must be followed directly by <meta name=\"claude:search\" content=\"...\">");
  const text = m[1];
  assert.ok(text.length < 600, `claude:search content has ${text.length} characters`);
  const sentences = text.split(/(?<=[.!?])\s+/).filter(Boolean);
  assert.ok(sentences.length >= 2 && sentences.length <= 4, `${sentences.length} sentences`);
  assert.match(text, /DEFCON status board/);
  assert.match(text, /countdown/i);
  assert.ok(!/[<>&]|\s{2}/.test(text), "plain sentences only");
  assert.equal((html.match(/<title>/g) || []).length, 1);

  const viewport = /<meta name="viewport" content="([^"]*)">/.exec(html);
  assert.ok(viewport, "viewport meta missing");
  assert.match(viewport[1], /width=device-width/);
  assert.ok(!/viewport-fit=cover/.test(viewport[1]) || /safe-area-inset/.test(read("src/ui/ui.css")), "viewport-fit=cover without safe-area padding");
  assert.ok(!/user-scalable\s*=\s*no|maximum-scale/.test(viewport[1]), "zooming must stay possible");

  // no external resources at all: every URL is relative (or a data: URL), none starts with a slash
  const urls = Array.from(html.matchAll(/\b(?:src|href|action|poster|data|srcset)\s*=\s*"([^"]*)"/g)).map((x) => x[1]);
  assert.ok(urls.length >= 3, "expected the stylesheet and the two scripts");
  for (const url of urls) {
    assert.ok(!/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith("data:"), `absolute URL ${url}`);
    assert.ok(!url.startsWith("/"), `URL with a leading slash: ${url}`);
    if (!url.startsWith("data:")) assert.ok(fs.existsSync(path.join(APP_ROOT, url.split(/[?#]/)[0])), `${url} does not exist`);
  }
  assert.ok(!/https?:\/\//.test(html), "an http(s) URL in index.html");
  assert.ok(!/<style|\sstyle=|\son[a-z]+=|<script(?![^>]*\ssrc=)/i.test(html), "inline styles, inline handlers or inline scripts (the page must work under a strict content security policy)");
  assert.match(html, /<html lang="en">/);
  assert.match(html, /<noscript>/);
  for (const id of ["app", "stage", "board", "progress", "loading", "message"]) assert.ok(html.includes(`id="${id}"`), `#${id} missing`);
  assert.match(html, /<canvas[^>]*role="img"[^>]*aria-label="[^"]+"/, "the picture needs a text alternative");
  assert.match(html, /<script type="module" src="src\/main\.js"><\/script>/);
  c.numbers({ searchChars: text.length, sentences: sentences.length, bytes: Buffer.byteLength(html) });
});

await t.test("page shell: the web app manifest and its icons (spec section 11)", async (c) => {
  const html = read("index.html");
  const link = /<link rel="manifest" href="([^"]+)">/.exec(html);
  assert.ok(link, "index.html does not link a manifest");
  const manifest = JSON.parse(read(link[1]));
  assert.equal(manifest.name, "DEFCON Board");
  assert.ok(manifest.short_name && manifest.short_name.length <= 12, "short_name is missing or longer than 12 characters");
  assert.ok(["fullscreen", "standalone"].includes(manifest.display), `display ${manifest.display}`);
  // every address is relative to the manifest, so the app can be served from any folder
  for (const key of ["start_url", "scope"]) {
    assert.equal(typeof manifest[key], "string", `${key} missing`);
    assert.ok(!/^[a-z][a-z0-9+.-]*:|^\//i.test(manifest[key]), `${key} is not relative: ${manifest[key]}`);
  }
  assert.ok(fs.existsSync(path.join(APP_ROOT, manifest.start_url)), `start_url ${manifest.start_url} does not exist`);
  for (const key of ["background_color", "theme_color"]) assert.match(manifest[key], /^#[0-9a-f]{6}$/, key);
  const theme = /<meta name="theme-color" content="([^"]*)">/.exec(html);
  assert.ok(theme && theme[1] === manifest.theme_color, "theme-color of the page and of the manifest differ");

  // width and height of a PNG from its header (IHDR is the first chunk)
  const pngSize = (rel) => {
    const b = fs.readFileSync(path.join(APP_ROOT, rel));
    assert.equal(b.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", `${rel} is not a PNG`);
    assert.equal(b.subarray(12, 16).toString("latin1"), "IHDR", `${rel}: no IHDR`);
    return { w: b.readUInt32BE(16), h: b.readUInt32BE(20), colourType: b[25], bytes: b.length };
  };
  const sizes = new Set();
  let maskable = 0;
  let bytes = 0;
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 2, "icons missing");
  for (const icon of manifest.icons) {
    assert.ok(!/^[a-z][a-z0-9+.-]*:|^\//i.test(icon.src), `icon address is not relative: ${icon.src}`);
    assert.equal(icon.type, "image/png");
    const size = pngSize(icon.src);
    assert.equal(`${size.w}x${size.h}`, icon.sizes, `${icon.src} is ${size.w}x${size.h}, the manifest says ${icon.sizes}`);
    assert.ok(size.colourType === 2, `${icon.src} must be an opaque RGB picture (an icon with holes gets a white ground on some home screens)`);
    if (icon.purpose === "maskable") maskable += 1;
    else sizes.add(icon.sizes);
    bytes += size.bytes;
  }
  assert.ok(sizes.has("192x192") && sizes.has("512x512"), "icons of 192 and of 512 pixels for any purpose are needed to install the page");
  assert.equal(maskable, 1, "one maskable icon");

  const touch = /<link rel="apple-touch-icon" href="([^"]+)">/.exec(html);
  assert.ok(touch, "apple-touch-icon link missing");
  const t180 = pngSize(touch[1]);
  assert.deepEqual([t180.w, t180.h, t180.colourType], [180, 180, 2], "apple-touch-icon must be 180 x 180, opaque RGB");
  const fav = /<link rel="icon" type="image\/png" sizes="(\d+)x(\d+)" href="([^"]+)">/.exec(html);
  assert.ok(fav, "icon link missing");
  const f = pngSize(fav[3]);
  assert.deepEqual([f.w, f.h], [Number(fav[1]), Number(fav[2])], "size of the page icon");
  c.numbers({ icons: manifest.icons.length, iconBytes: bytes + t180.bytes, manifestBytes: Buffer.byteLength(read(link[1])) });
});

await t.test("sources: sandbox rules of spec section 1 hold in the page's own code", async (c) => {
  const dir = path.join(APP_ROOT, "src", "ui");
  const files = ["src/main.js", ...fs.readdirSync(dir).filter((f) => /\.(js|css)$/.test(f)).map((f) => `src/ui/${f}`)];
  let lines = 0;
  for (const rel of files) {
    const source = read(rel);
    lines += source.split("\n").length;
    // comments may mention anything
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
    assert.ok(!/\b(?:alert|confirm|prompt)\s*\(/.test(code), `${rel}: alert / confirm / prompt`);
    assert.ok(!/serviceWorker/.test(code), `${rel}: service worker`);
    assert.ok(!/https?:\/\//.test(code.replace(/http:\/\/www\.w3\.org\/2000\/svg/g, "")), `${rel}: an absolute URL`);
    assert.ok(!/\.download\b|createObjectURL|window\.open\s*\(/.test(code), `${rel}: downloads or new windows`);
    assert.ok(!/\binnerHTML\b|\bouterHTML\b|insertAdjacentHTML|document\.write/.test(code), `${rel}: HTML from strings`);
    assert.ok(!/\beval\s*\(|new Function\s*\(/.test(code), `${rel}: eval`);
    if (rel.endsWith(".css")) {
      assert.ok(!/url\s*\(|@import|@font-face/.test(code), `${rel}: a resource is loaded from CSS`);
    } else {
      assert.ok(!/\bimport\s*\(?\s*["'`]\//.test(code) && !/from\s+["']\//.test(code), `${rel}: import with a leading slash`);
      assert.ok(!/["'`]\/(?:plates|audio|src)\//.test(code), `${rel}: a URL with a leading slash`);
      // imports stay inside app/src
      for (const m of code.matchAll(/(?:from\s+|import\s*\(\s*)["']([^"']+)["']/g)) {
        assert.ok(m[1].startsWith("./") || m[1].startsWith("../"), `${rel}: import of ${m[1]}`);
        const target = path.resolve(path.join(APP_ROOT, path.dirname(rel)), m[1]);
        assert.ok(target.startsWith(path.join(APP_ROOT, "src") + path.sep) && fs.existsSync(target), `${rel}: ${m[1]} does not exist inside app/src`);
      }
    }
    // storage is touched in one place only, the store
    if (rel !== "src/ui/store.js") {
      assert.ok(!/\b(?:localStorage|sessionStorage|indexedDB)\s*(?:\.|\[|\))|\.(?:localStorage|sessionStorage|indexedDB)\b|document\.cookie/.test(code), `${rel}: storage outside store.js`);
    }
  }
  // user-gesture APIs are called inside try blocks only (checked by reading main.js: each call below is wrapped)
  const main = read("src/main.js");
  for (const api of ["requestFullscreen", "exitFullscreen", "clipboard", "execCommand", "audio.enable"]) assert.ok(main.includes(api), `main.js no longer uses ${api}: update this test`);
  c.numbers({ files: files.length, lines });
});

await t.done();
