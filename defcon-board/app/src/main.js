// DEFCON board: wiring (docs/RUNTIME_SPEC.md sections 2, 7 and 9).
//
// This module connects the four parts of the application and owns nothing else:
//
//   engine  (src/engine)  the picture: weighted sum of the plate's emitter images, display transform
//   sim     (src/sim)     the device: countdown, relays, lamps -> emitter weights and events
//   audio   (src/audio)   the sound of the events
//   ui      (src/ui)      controls, settings sheet, diagnostics, persistence, the main loop's scheduler
//
// Order of things: the interface and the simulation exist at once (the countdown runs and can be operated
// while the plate is still on its way), the engine follows when its modules and the plate manifest have
// arrived, the sound only when the user switches it on. Every part may fail without taking the page down:
// what is wrong is said in words on the page.
//
// For development and tests the address may carry  ?backend=webgpu|webgl2  ?tier=<name>  ?hdr=force|off .

import { createUI } from "./ui/index.js";
import { createStore } from "./ui/store.js";
import { aliveGuardIds, guardAtStart, guardFor, guardNoticeText, holdGuardLock, newGuardId } from "./ui/loadguard.js";
import { createLoop } from "./ui/loop.js";
import { soundProblemText, startHintText, tierFailureText } from "./ui/status.js";
import { SWITCH_MIN_INTERVAL_MS, createPictureLimiter } from "./ui/limiter.js";
import { SETTINGS, SETTING_KEYS, builtinDefaults, normalizeSetting } from "./ui/settings.js";
import { joinDuration } from "./ui/timefmt.js";
import { buildProbe, makeResultCode } from "./ui/resultcode.js";
import { safeAspectOf } from "./ui/layout.js";
import { h } from "./ui/dom.js";

const boot = typeof window.defconBoot === "object" && window.defconBoot ? window.defconBoot : null;
if (boot) boot.started();

/** The clock of the application: epoch milliseconds. The simulation and the sound are given this time. */
const now = () => Date.now();
/** A clock that never runs backwards, milliseconds: for the rate limits of the controls. */
const mono = () => (typeof performance === "object" && performance && typeof performance.now === "function" ? performance.now() : Date.now());

const messageOf = (err) => (err && typeof err.message === "string" && err.message ? err.message : String(err));

function readQuery() {
  const out = {};
  try {
    const q = new URLSearchParams(window.location.search);
    const backend = q.get("backend");
    if (backend === "webgpu" || backend === "webgl2") out.backend = backend;
    const tier = normalizeSetting("tier", q.get("tier") || "");
    if (tier) out.tier = tier;
    const hdr = q.get("hdr");
    if (hdr === "force" || hdr === "off") out.hdr = hdr;
  } catch {
    /* no usable address: no overrides */
  }
  return out;
}

function mediaMatches(query) {
  try {
    return typeof window.matchMedia === "function" && window.matchMedia(query).matches;
  } catch {
    return false;
  }
}

// -----------------------------------------------------------------------------------------------------------
// state

const query = readQuery();
const store = createStore();
const saved = store.read();

const defaults = builtinDefaults();
/** What the user chose (this is what is stored); everything else follows the defaults. */
const chosen = { ...saved.settings };
/** Effective values of all settings. */
const settings = { ...defaults, ...chosen };
// A tier in the address pins the tier of this page load: it is what "default" means here, and nothing is stored.
if (query.tier) settings.tier = defaults.tier = query.tier;
if (query.hdr === "off") settings.hdr = false;

// The load guard (ui/loadguard.js, prepareLoadGuard below).
const guardId = newGuardId(); // the name of this page's note and of its lock
let guardNote = null; // the large tier that this page's note names: the one that is on its way
let guardLock = null; // while this page has a note: { release, held } (the note is written once the lock is held)
let guardWhole = false; // a large tier is whole on screen
let heavyFailed = null; // the tier that did not finish loading in an earlier page, until a large tier arrives whole
let heavyPixels = 0; // plate pixels above which a tier is large (the engine's number, known once it is loaded)
let guardNews = null; // the tier to tell the user about at this start
/** A note without a page behind it is looked at once more after this long, before it counts as a failure. */
const GUARD_SECOND_LOOK_MS = 300;

let engine = null;
let sim = null;
let audio = null;
let simModule = null;
let audioUnavailable = false;
let fatal = null; // { code, message } once the picture cannot be shown
let muted = false;
let stripOn = false; // what was asked for; the strip on screen follows through the picture limiter
let plateSignature = null;
let shownWeights = null;
let lastProgress = null;
let tierToken = 0;
let startHint = null; // the loading line before the engine runs, once an attempt to load the plate failed
let tierAsked = null; // the request of the last press of a Quality key, while the engine works on it
let tierAskedAt = -Infinity; // when the engine was last asked for a tier (clock of mono())
let tierTimer = null; // a press that waits for its turn (requestTier)
let ui = null;
let loop = null;
let deviceTimer = null;

/**
 * How long a lost graphics device is waited for, milliseconds, before the page says that it has not come
 * back. (A WebGL context is given back by the browser when it sees fit, and sometimes never.)
 */
const DEVICE_PATIENCE_MS = 10000;

/**
 * The controls that act on the picture directly (not through the simulation) on their way to the engine:
 * faders are ramped and reverse at a limited rate, switches change at a limited rate (ui/limiter.js), so
 * that no control can make the picture flash faster than three times a second.
 */
const picture = createPictureLimiter({
  faders: { exposureEV: settings.exposureEV, headroom: settings.headroom },
  switches: { glare: settings.glare, hdr: settings.hdr, strip: false },
});
const DISPLAY_KEYS = ["exposureEV", "headroom", "glare", "hdr"];

/** While a fullscreen request is on its way, and for this long after a change, the fullscreen key rests. */
const FULLSCREEN_SETTLE_MS = 500;
let fullscreenBusy = false;
let fullscreenBusyTimer = null;
let fullscreenChangedAt = -Infinity;

/** The last second changes: when each was due and when it was drawn (for the tests and for diagnostics). */
const ticks = [];
const problems = []; // uncaught errors, for diagnostics

const canvas = document.getElementById("board");

// -----------------------------------------------------------------------------------------------------------
// environment

function fullscreenState() {
  const d = document;
  const root = d.documentElement;
  const request = root.requestFullscreen || root.webkitRequestFullscreen;
  const enabled = d.fullscreenEnabled !== undefined ? d.fullscreenEnabled : d.webkitFullscreenEnabled;
  return { active: !!(d.fullscreenElement || d.webkitFullscreenElement), available: typeof request === "function" && enabled !== false && enabled !== undefined };
}

function environment() {
  return {
    userAgent: navigator.userAgent,
    dpr: window.devicePixelRatio || 1,
    deviceMemory: typeof navigator.deviceMemory === "number" ? navigator.deviceMemory : null,
    media: { hdr: mediaMatches("(dynamic-range: high)"), p3: mediaMatches("(color-gamut: p3)") },
    decompressionStream: typeof window.DecompressionStream === "function",
    fullscreen: fullscreenState().available,
    gpu: !!navigator.gpu,
    time: now(),
  };
}

function engineInfo() {
  if (!engine) return null;
  try {
    return engine.info;
  } catch {
    return null;
  }
}

function audioInfo() {
  if (!audio) return audioUnavailable ? { state: "not available" } : null;
  try {
    return typeof audio.info === "function" ? audio.info() : { state: audio.state };
  } catch {
    return { state: "unknown" };
  }
}

function diagnostics() {
  const last = problems.length ? problems[problems.length - 1] : null;
  return { info: engineInfo(), audio: audioInfo(), storage: store.status(), error: fatal || last, env: environment() };
}

// -----------------------------------------------------------------------------------------------------------
// simulation

function simSettings() {
  const s = { roomLights: settings.roomLights, indicators: settings.indicators };
  if (Object.prototype.hasOwnProperty.call(chosen, "sign")) s.sign = chosen.sign; // else: the plate's default
  return s;
}

/** (Re)create the simulation, for the emitters of a plate when one is known. The countdown state carries over. */
function buildSim(manifest, state) {
  const opts = { settings: simSettings(), state: state || undefined, now: now() };
  const plateDefaults = manifest && manifest.defaults && typeof manifest.defaults === "object" ? manifest.defaults : {};
  if (manifest) {
    opts.emitterIds = manifest.emitters.map((e) => e.id);
    opts.defaults = plateDefaults;
  }
  sim = simModule.createSim(opts);
  // The default of the sign backlight belongs to the plate (0 when it has none).
  let sign = 0;
  try {
    const d = typeof simModule.defaultSettings === "function" ? simModule.defaultSettings(plateDefaults) : null;
    sign = d && typeof d.sign === "number" ? d.sign : typeof plateDefaults.sign === "number" ? plateDefaults.sign : 0;
  } catch {
    sign = 0;
  }
  const v = normalizeSetting("sign", sign);
  defaults.sign = v === undefined ? 0 : v;
  if (!Object.prototype.hasOwnProperty.call(chosen, "sign")) settings.sign = defaults.sign;
  shownWeights = null;
}

/** Remember the countdown. `atOnce` false: one of a stream of changes (a held arrow key), written within a moment. */
function persistCountdown(atOnce = true) {
  if (sim) store.setCountdown(sim.snapshot(), atOnce);
}

/** The plate on screen changed (first manifest, or a tier with other emitters): fit the simulation to it. */
function adoptPlate() {
  const info = engineInfo();
  const m = info && info.manifest;
  if (!m || !Array.isArray(m.emitters) || !simModule) return;
  const signature = `${m.emitters.map((e) => e.id).join(" ")}|${JSON.stringify(m.defaults || {})}`;
  if (signature === plateSignature) return;
  plateSignature = signature;
  buildSim(m, sim ? sim.snapshot() : saved.countdown);
  // Hand the state of the device to the engine now, before it draws its first frame: otherwise the board
  // would appear in the plate's default state and then jump to the stored level.
  try {
    step(now());
  } catch (err) {
    report(err, "first frame");
  }
  if (ui) ui.sync("all");
  if (loop) loop.kick();
}

// -----------------------------------------------------------------------------------------------------------
// the main loop

/**
 * One step of the device: advance the simulation to time `t`, hand its sound events on, show its state.
 * `viaFrame` false: the step comes from the loop's watchdog timer, not from an animation frame.
 */
function step(t, viaFrame = true) {
  const pic = runPicture();
  if (!sim) return { settled: pic.settled, wakeMs: Math.min(1000, pic.wakeMs) };
  const out = sim.advance(t);
  if (engine && out.weights !== shownWeights) {
    engine.setWeights(out.weights);
    shownWeights = out.weights;
  }
  if (audio) audio.handle(out.events, t);
  let tick = null;
  let expired = false;
  for (const e of out.events) {
    if (e.type === "tick") tick = e;
    else if (e.type === "expired") expired = true;
  }
  // Draw only in a frame the browser gave us. A step from the watchdog timer means that none was served in
  // time: the page sits in a frame that is not on screen, or the graphics device cannot keep up. Drawing from
  // the timer would then queue pictures faster than they can be shown and starve the loading of the plate;
  // the engine draws the newest state at the next frame it gets.
  let drawn = false;
  if (engine) {
    if (viaFrame) drawn = engine.render();
    else if (typeof engine.requestRender === "function") engine.requestRender();
  }
  if (tick) {
    // tick.time is the true second boundary (target - remaining * 1000), also when the change comes late
    ticks.push({ due: tick.time, at: t, lateMs: t - tick.time, drawn, remaining: tick.remaining });
    if (ticks.length > 120) ticks.splice(0, ticks.length - 120);
    ui.sync("tick");
  }
  if (expired) ui.sync("countdown");
  return { settled: out.settled && pic.settled, wakeMs: Math.min(sim.nextWake(t), pic.wakeMs) };
}

/**
 * Bring the picture controls up to date: hand to the engine what the limiter lets through at this moment.
 * Called from every step of the main loop, and right after a control was used (so that a change that is
 * allowed happens in the same event). Returns { changed, settled, wakeMs } of the limiter.
 */
function runPicture() {
  const r = picture.update(mono());
  const c = r.changed;
  if (!c) return r;
  const has = (key) => Object.prototype.hasOwnProperty.call(c, key);
  let any = false;
  if (engine) {
    const display = {};
    for (const key of DISPLAY_KEYS) {
      if (!has(key)) continue;
      display[key] = c[key];
      any = true;
    }
    try {
      if (any) engine.setDisplay(display);
    } catch (err) {
      report(err, "display settings");
    }
  }
  if (has("strip")) presentStrip();
  // What is written from the engine's state follows: HDR on or off changes what the sheet offers (headroom,
  // the strip's place), and the diagnostics name the display settings. While a fader is on its way they are
  // not rewritten for every frame; they are when it has arrived.
  if (ui && (has("hdr") || (any && r.settled))) ui.sync("engine");
  return r;
}

// -----------------------------------------------------------------------------------------------------------
// settings

/** The display settings as they are on screen at this moment (a fader may still be on its way). */
function displaySettings() {
  const out = {};
  for (const key of DISPLAY_KEYS) out[key] = picture.shown(key);
  return out;
}

/**
 * A Quality key was pressed (any of them, also the one that is chosen already: the engine then tries again
 * what it could not load before). The engine is asked at most once per SWITCH_MIN_INTERVAL_MS, with the
 * setting as it is then: a plate that fails at once makes the loading line and a notice come and go, and
 * however the keys are hammered, that stays under three times a second.
 */
function requestTier() {
  const wait = tierAskedAt + SWITCH_MIN_INTERVAL_MS - mono();
  if (wait <= 0) {
    applyTier();
  } else if (tierTimer === null) {
    // (a timer may fire a fraction of a millisecond early: it asks again how long is left)
    tierTimer = setTimeout(() => {
      tierTimer = null;
      requestTier();
    }, Math.ceil(wait));
  }
}

const pageLocks = () => {
  try {
    return globalThis.navigator && globalThis.navigator.locks ? globalThis.navigator.locks : null;
  } catch {
    return null;
  }
};

/**
 * What earlier pages have left behind (before the engine starts). A note that says that a large plate was
 * loading, with no page behind it that is alive, means that its page ended meanwhile: that is recorded, the
 * automatic choice then leaves such plates out (startEngine), and a setting that names the one that did not
 * arrive, stored or in the address, is not followed by itself. That takes a press of its key.
 */
async function prepareLoadGuard() {
  const locks = pageLocks();
  const look = async () => {
    const found = store.guardNotes();
    // (nobody is asked about locks when there is no note to ask about: the ordinary start)
    return guardAtStart(found, found.notes.length ? await aliveGuardIds(locks) : null);
  };
  let start = await look();
  if (start.fresh && locks) {
    // A page that finishes its plate takes its note away and gives its lock back, and this page may have
    // read the one before and the other after that moment. So look once more before calling it a failure.
    await new Promise((resolve) => setTimeout(resolve, GUARD_SECOND_LOOK_MS));
    start = await look();
  }
  for (const id of start.dead) store.setGuardNote(id, null);
  heavyFailed = start.failed;
  if (heavyFailed === null) return;
  if (start.fresh) store.setGuardFailed(heavyFailed);
  const named = settings.tier === heavyFailed;
  if (named) {
    // (an address pins one page load and stores nothing: only a stored setting that names the tier goes)
    if (chosen.tier === heavyFailed) {
      delete chosen.tier;
      store.clearSetting("tier", true);
    }
    defaults.tier = "auto";
    settings.tier = chosen.tier !== undefined ? chosen.tier : "auto";
  }
  if (start.fresh || named) guardNews = heavyFailed;
}

/**
 * The note of this page: the large plate that is on its way (null: none, the note goes). The page holds its
 * lock for as long as it has a note, and the note is written once the lock is held.
 */
function setGuardNote(tier) {
  if (tier === guardNote) return;
  guardNote = tier;
  if (tier === null) {
    store.setGuardNote(guardId, null);
    if (guardLock) guardLock.release();
    guardLock = null;
    return;
  }
  if (guardLock) {
    if (guardLock.held) store.setGuardNote(guardId, tier); // another large plate than before
    return;
  }
  const lock = { held: false, release: null };
  guardLock = lock;
  lock.release = holdGuardLock(pageLocks(), guardId, () => {
    lock.held = true;
    if (guardLock === lock && guardNote !== null) store.setGuardNote(guardId, guardNote);
  });
}

/**
 * Bring the load guard in line with what the engine is doing: the note is written before a large plate takes
 * its memory and taken away when the plate is whole on screen or no longer on its way; and when a large plate
 * is whole on screen, what was recorded about an earlier page is forgiven, for this page and for those to come.
 */
function syncLoadGuard() {
  if (!engine || !(heavyPixels > 0)) return;
  const now = guardFor(engineInfo(), heavyPixels);
  const arrived = now.whole && !guardWhole;
  guardWhole = now.whole;
  setGuardNote(now.loading);
  if (!arrived) return;
  store.setGuardFailed(null);
  if (heavyFailed !== null) forgetLoadFailure();
}

/** The failure of an earlier page no longer counts: the automatic choice is free again (the device's own rule stays). */
function forgetLoadFailure() {
  heavyFailed = null;
  try {
    engine.setAutoTierMax(undefined);
  } catch (err) {
    report(err, "load guard");
  }
}

/** The page is left in the ordinary way: a plate that is on its way did not fail. */
function leaveLoadGuard() {
  setGuardNote(null);
}

/** Ask the engine for the tier of the setting. */
function applyTier() {
  if (!engine) return;
  tierAskedAt = mono();
  const name = settings.tier;
  const token = ++tierToken;
  // While this request is open, a plate that cannot be loaded is reported by the engine (onEngineError), and
  // the notice names the key that was pressed as the way to try again.
  tierAsked = { token, name, reported: false };
  const mine = tierAsked;
  ui.status.clearNotice("tier");
  let pending;
  try {
    pending = Promise.resolve(engine.setTier(name));
  } catch (err) {
    pending = Promise.reject(err);
  }
  syncLoadGuard(); // (the engine has its target now: a large plate is noted before it loads)
  const done = () => {
    if (tierAsked === mine) tierAsked = null;
    syncLoadGuard();
    if (token !== tierToken) return;
    refreshLoading();
    ui.sync("engine");
  };
  pending.then(
    (r) => {
      // The engine has said why, in most cases; what is left are answers without a failed load (the device
      // is lost, the engine is not running).
      if (token === tierToken && r && r.ok === false && !r.superseded && !mine.reported) {
        ui.status.notice(`The ${name === "auto" ? "plate" : `${name} plate`} cannot be shown: ${r.reason || "unknown reason"}`, { kind: "error", key: "tier" });
      }
      done();
    },
    (err) => {
      if (token === tierToken && !mine.reported) ui.status.notice(`The ${name === "auto" ? "plate" : `${name} plate`} cannot be shown: ${messageOf(err)}`, { kind: "error", key: "tier" });
      done();
    },
  );
  refreshLoading(); // "Loading <tier> plate" while the engine tries
  ui.sync("engine");
}

/** Hand the current value of a setting to the part of the application it belongs to. */
function applySetting(key) {
  const where = SETTINGS[key].target;
  const value = settings[key];
  try {
    if (where === "engine") {
      if (key === "tier") {
        if (engine) requestTier();
      } else {
        // through the limiter: ramped, and no faster than the flash limit allows
        picture.request(key, value, mono());
        runPicture();
        if (loop) loop.kick();
      }
    } else if (where === "sim") {
      if (!sim) return;
      sim.setSetting(key, value, now());
      loop.kick();
    } else if (audio) {
      audio.setSetting(key, value);
    }
  } catch (err) {
    report(err, `setting ${key}`);
  }
}

function setSetting(key, value, commit = true) {
  const v = normalizeSetting(key, value);
  if (v === undefined) return false;
  const changed = settings[key] !== v;
  settings[key] = v;
  chosen[key] = v;
  // A Quality key acts on every press, also the one that is chosen already: that is how a plate that could
  // not be loaded is asked for again.
  if (changed || key === "tier") applySetting(key);
  store.setSetting(key, v, commit);
  // While a fader is dragged its own readout follows; everything else is brought in line at the end.
  if (commit) ui.sync(key === "hdr" || key === "tier" ? "engine" : "settings");
  return true;
}

function resetSetting(key, quiet = false) {
  if (!Object.prototype.hasOwnProperty.call(SETTINGS, key)) return;
  delete chosen[key];
  const changed = settings[key] !== defaults[key];
  settings[key] = defaults[key];
  if (changed) applySetting(key);
  store.clearSetting(key, !quiet);
  if (!quiet) ui.sync(key === "hdr" || key === "tier" ? "engine" : "settings");
}

function restoreDefaults() {
  for (const key of SETTING_KEYS) resetSetting(key, true);
  store.save(true);
  ui.sync("all");
  ui.status.notice("Settings are back to their defaults.");
}

// -----------------------------------------------------------------------------------------------------------
// countdown and level

function setLevel(n) {
  if (!sim) return;
  const t = now();
  const before = sim.view(t).level;
  if (!sim.setLevel(n, t) || before === n) return;
  persistCountdown();
  ui.sync("level");
  loop.kick();
}

function toggleHold() {
  if (!sim) return;
  const t = now();
  const v = sim.view(t);
  if (v.running) {
    if (v.expired) {
      ui.status.notice("The countdown has reached zero. Set a new time in the settings.");
      return;
    }
    sim.hold(t);
    ui.status.notice("Countdown on hold");
  } else {
    sim.resume(t);
    ui.status.notice("Countdown running");
  }
  persistCountdown();
  ui.sync("countdown");
  loop.kick();
}

function resetCountdown() {
  if (!sim) return;
  sim.reset(now());
  persistCountdown();
  ui.sync("countdown");
  loop.kick();
}

/** Count down to an absolute time. A countdown on hold starts running: a date only means something then. */
function setTarget(epochMs) {
  if (!sim || !Number.isFinite(epochMs)) return;
  const t = now();
  sim.setTarget(epochMs, t);
  if (!sim.view(t).running) sim.resume(t);
  persistCountdown();
  ui.sync("countdown");
  loop.kick();
}

/**
 * Change one field (days, hours, minutes, seconds) of the remaining time; the others stay as they are now.
 * `commit` false: more changes follow at once (a held arrow key); storage is then written once for all.
 */
function setRemainingField(name, value, commit = true) {
  if (!sim) return;
  const t = now();
  const v = sim.view(t);
  const parts = { days: v.days, hours: v.hours, minutes: v.minutes, seconds: v.seconds };
  if (!Object.prototype.hasOwnProperty.call(parts, name)) return;
  parts[name] = value;
  sim.setDuration(joinDuration(parts), t);
  persistCountdown(commit);
  ui.sync("countdown");
  loop.kick();
}

// -----------------------------------------------------------------------------------------------------------
// sound (only ever started from a click or a key press)

const SOUND_LOADING_NOTE_MS = 400; // files that arrive faster than this are not announced as on their way
let soundOpen = null; // a press asked for the sound and has not had its answer yet: { again }
let soundSaid = null; // what was last said about the files of the sound that is on: "on" | "incomplete"
let soundRetried = false; // a press asked for the missing files once more, in vain: the next one switches off
let soundLoadingTimer = null;

/** The files of the sounds that are switched on: { wanted, ready, failed, loading, reason }, or null. */
function soundFiles() {
  try {
    return audio && typeof audio.files === "function" ? audio.files() : null;
  } catch {
    return null;
  }
}

function soundRunning() {
  try {
    return !!audio && audio.state === "running";
  } catch {
    return false;
  }
}

function soundState() {
  if (!audio) return audioUnavailable ? "unsupported" : "off";
  let s;
  try {
    s = audio.state;
  } catch {
    s = "error";
  }
  if (s === "running") {
    if (muted) return "muted";
    // The output runs. Whether there is anything to play is another matter: "incomplete" when files of the
    // sounds that are switched on could not be loaded (after the retries of the loader).
    const f = soundFiles();
    return f && f.failed > 0 && !f.loading ? "incomplete" : "on";
  }
  return s === "off" || s === "starting" || s === "suspended" || s === "unsupported" || s === "error" ? s : "off";
}

/** What an "incomplete" sound lacks: { wanted, failed, reason, again }, or null. */
function soundProblem() {
  if (soundState() !== "incomplete") return null;
  const f = soundFiles();
  return f ? { wanted: f.wanted, failed: f.failed, reason: f.reason || "", again: soundRetried } : null;
}

function stopSoundLoadingNote() {
  if (soundLoadingTimer !== null) clearTimeout(soundLoadingTimer);
  soundLoadingTimer = null;
}

/**
 * Say what there is to say about the sound that is on. Called when a press has switched it on (or has asked
 * for its files again), and whenever the audio module reports a change: the files arrive after the output
 * has started, on a slow network long after.
 *
 * "Sound on" is said when it is true: the output runs and the files of the sounds that are switched on are
 * there. Files that could not be loaded are an error notice, and the sound key shows it (soundProblem()); the
 * same failure after an attempt of the audio module's own (the network came back) is not said again.
 */
function reportSound() {
  if (!ui || !audio) return;
  if (!soundRunning()) {
    // off, starting, interrupted, failed: said where it happens
    stopSoundLoadingNote();
    ui.status.clearNotice("sound-loading");
    return;
  }
  const f = soundFiles();
  if (f && f.loading > 0) {
    // On their way. Whoever pressed a key for them learns that, unless they are there right away.
    if (soundOpen && !muted && soundLoadingTimer === null) {
      const say = () => {
        soundLoadingTimer = null;
        const g = soundFiles();
        if (soundOpen && !muted && soundRunning() && g && g.loading > 0) ui.status.notice("Loading the sound\u2026", { sticky: true, key: "sound-loading" });
      };
      if (soundOpen.again) say();
      else soundLoadingTimer = setTimeout(say, SOUND_LOADING_NOTE_MS);
    }
    return;
  }
  stopSoundLoadingNote();
  ui.status.clearNotice("sound-loading");
  const asked = soundOpen;
  soundOpen = null;
  if (f && f.failed > 0) {
    if (asked) soundRetried = !!asked.again;
    if ((asked || soundSaid !== "incomplete") && !muted) {
      ui.status.notice(soundProblemText({ wanted: f.wanted, failed: f.failed, reason: f.reason, again: soundRetried }), { kind: "error", key: "sound" });
    }
    soundSaid = "incomplete";
  } else {
    soundRetried = false;
    if ((asked || soundSaid !== "on") && !muted) ui.status.notice("Sound on", { key: "sound" });
    soundSaid = "on";
  }
  ui.sync("audio");
}

/** After the mute went away: "Sound on", or what is wrong with it. */
function announceUnmuted() {
  if (soundRunning()) {
    soundOpen = { again: false };
    reportSound();
  } else {
    ui.status.notice("Sound on");
  }
}

function soundError() {
  const info = audioInfo();
  return info && info.lastError ? `The sound could not start: ${info.lastError}.` : "";
}

function setMuted(value) {
  muted = !!value;
  try {
    audio.setSetting("muted", muted);
  } catch (err) {
    report(err, "mute");
  }
}

/**
 * Called synchronously from a click or keydown handler.
 * @param {boolean} on
 * @param {boolean} [again] the sound is on and files of it are missing: ask for them once more (switching the
 *        sound on does that in any case; this says that the press was meant as another attempt)
 */
function setSound(on, again = false) {
  if (!audio || soundState() === "unsupported") {
    ui.status.notice("This browser cannot play the sound.");
    ui.sync("audio");
    return;
  }
  try {
    if (on) {
      if (muted) setMuted(false);
      const ask = { again: !!again };
      soundOpen = ask;
      if (!again) {
        soundSaid = null;
        soundRetried = false;
      }
      // (enable() also asks again for every file that could not be loaded before)
      const started = Promise.resolve(audio.enable());
      ui.sync("audio");
      started.then(
        (ok) => {
          ui.sync("audio");
          if (soundOpen !== ask) return; // answered already, or another press came in between
          if (ok) {
            reportSound(); // "Sound on" once the files are there; until then, and if they fail, what is true
          } else {
            soundOpen = null;
            ui.status.notice(soundError() || "The sound could not be started.", { kind: "error", key: "sound" });
          }
        },
        (err) => {
          ui.sync("audio");
          if (soundOpen !== ask) return;
          soundOpen = null;
          ui.status.notice(`The sound could not be started: ${messageOf(err)}`, { kind: "error", key: "sound" });
        },
      );
    } else {
      soundOpen = null;
      soundSaid = null;
      soundRetried = false;
      stopSoundLoadingNote();
      if (typeof audio.disable === "function") audio.disable();
      else audio.setSetting("enabled", false);
      ui.status.notice("Sound off");
      ui.sync("audio");
    }
  } catch (err) {
    report(err, "sound");
    ui.sync("audio");
  }
}

/**
 * The sound key. On, off; and between the two, when the sound is on and files of it could not be loaded, one
 * press that asks for them again. (If that does not help either, the next press switches the sound off: the
 * key never gets stuck on trying. Its title says each time what a press will do.)
 */
function toggleSound() {
  const s = soundState();
  if (s === "muted") {
    setMuted(false);
    announceUnmuted();
    ui.sync("audio");
  } else if (s === "incomplete" && !soundRetried) {
    setSound(true, true);
  } else {
    setSound(!(s === "on" || s === "incomplete" || s === "starting" || s === "suspended"));
  }
}

/** The M key. With the sound off it switches it on: whoever presses the mute key wants to change what is heard. */
function toggleMute() {
  const s = soundState();
  if (s === "on" || s === "incomplete" || s === "muted" || s === "suspended") {
    setMuted(!muted);
    if (muted) ui.status.notice("Muted");
    else announceUnmuted();
    ui.sync("audio");
  } else if (s !== "starting") {
    setSound(true);
  }
}

// -----------------------------------------------------------------------------------------------------------
// fullscreen, clipboard, test strip (user gestures; each one wrapped)

function fullscreenSettled() {
  fullscreenBusy = false;
  if (fullscreenBusyTimer !== null) clearTimeout(fullscreenBusyTimer);
  fullscreenBusyTimer = null;
}

/** The browser changed into or out of fullscreen (by our key, by Esc, by the browser's own controls). */
function onFullscreenChange() {
  fullscreenChangedAt = mono();
  fullscreenSettled();
  if (ui) ui.sync("fullscreen");
}

/**
 * One change at a time: while a request is on its way, and for FULLSCREEN_SETTLE_MS after the screen
 * changed, further presses do nothing. (Going in and out of fullscreen redraws the whole screen; a key that
 * is hammered must not turn that into a flicker.)
 */
function toggleFullscreen() {
  const d = document;
  const root = d.documentElement;
  const unavailable = () => ui.status.notice("Fullscreen is not available here.");
  if (fullscreenBusy || mono() < fullscreenChangedAt + FULLSCREEN_SETTLE_MS) return;
  try {
    const state = fullscreenState();
    let pending;
    if (state.active) {
      const exit = d.exitFullscreen || d.webkitExitFullscreen;
      pending = exit ? exit.call(d) : null;
    } else {
      if (!state.available) {
        unavailable();
        return;
      }
      const request = root.requestFullscreen || root.webkitRequestFullscreen;
      pending = request.call(root);
    }
    fullscreenBusy = true;
    // Browsers without a promise here say nothing when they refuse: do not stay busy for good.
    fullscreenBusyTimer = setTimeout(fullscreenSettled, 2 * FULLSCREEN_SETTLE_MS);
    if (pending && typeof pending.then === "function") {
      pending.then(fullscreenSettled, () => {
        fullscreenSettled();
        unavailable();
      });
    }
  } catch {
    fullscreenSettled();
    unavailable();
  }
}

/** Copy through a temporary field: still works where the asynchronous clipboard is not allowed. */
function legacyCopy(text) {
  let ok = false;
  const previous = document.activeElement;
  const field = h("textarea", { class: "visually-hidden", readOnly: true, "aria-hidden": "true", tabindex: "-1" });
  try {
    field.value = text;
    document.body.appendChild(field);
    field.select();
    ok = !!document.execCommand("copy");
  } catch {
    ok = false;
  }
  field.remove();
  try {
    if (previous && typeof previous.focus === "function") previous.focus({ preventScroll: true });
  } catch {
    /* focus is a convenience */
  }
  return ok;
}

/**
 * Whether this document may use the asynchronous clipboard. An embedding page can switch it off for its
 * frames, and browsers then log an error for every attempt: where the policy can be asked, it is asked first.
 */
function clipboardPermitted() {
  try {
    const policy = document.permissionsPolicy || document.featurePolicy;
    if (policy && typeof policy.allowsFeature === "function") return !!policy.allowsFeature("clipboard-write");
  } catch {
    /* it cannot be asked here: try the clipboard */
  }
  return true;
}

/**
 * Make the result code and put it on the clipboard. Call from a click handler.
 * @returns {{code: string, done: Promise<boolean>}} done: whether the clipboard took it
 */
function copyResultCode() {
  let code;
  try {
    code = makeResultCode(buildProbe(diagnostics())).code;
  } catch (err) {
    report(err, "result code");
    code = makeResultCode({ v: 1, be: null, err: messageOf(err) }).code;
  }
  let done;
  try {
    const clip = clipboardPermitted() ? navigator.clipboard : null;
    done = clip && typeof clip.writeText === "function"
      ? clip.writeText(code).then(
          () => true,
          () => legacyCopy(code),
        )
      : Promise.resolve(legacyCopy(code));
  } catch {
    done = Promise.resolve(legacyCopy(code));
  }
  return { code, done };
}

/** Put the strip on screen in the state the limiter has let through, with its legend. */
function presentStrip() {
  const on = picture.shown("strip") === true;
  let layout = null;
  if (engine) {
    try {
      layout = engine.showHdrStrip(on) || null;
    } catch (err) {
      report(err, "test strip");
    }
  }
  if (ui) ui.setStripLayout(on ? layout : null);
}

/**
 * Show or hide the HDR test strip. The key shows what was asked for at once; the strip itself (bright
 * patches across the picture) changes at most once per SWITCH_MIN_INTERVAL_MS of ui/limiter.js, the latest
 * request winning. Asking for what is already on screen lays the strip and its legend out again (the
 * window changed its size).
 */
function setStrip(on) {
  stripOn = !!on;
  picture.request("strip", stripOn, mono());
  const r = runPicture();
  const changed = !!r.changed && Object.prototype.hasOwnProperty.call(r.changed, "strip");
  if (!changed && stripOn && picture.shown("strip") === true) presentStrip();
  ui.sync("strip");
  if (loop) loop.kick();
}

// -----------------------------------------------------------------------------------------------------------
// messages

function report(err, where) {
  const message = `${where ? `${where}: ` : ""}${messageOf(err)}`;
  problems.push({ code: "page", message });
  if (problems.length > 20) problems.shift();
  console.error(`defcon-board: ${message}`);
}

/** What the reader can do about an error that stops the picture. */
function fatalHint(code) {
  if (code === "no-backend") {
    return "The board needs WebGPU or WebGL2. Use a current version of Chrome, Edge, Safari or Firefox, and switch hardware acceleration on if it is off. The result code tells the developer what this device offered.";
  }
  return "Reload the page. If it happens again, copy the result code and send it to the developer.";
}

/** The picture cannot be shown: say so in words, and offer what helps (reload, the result code). */
function showFatal(err) {
  fatal = { code: (err && err.code) || "error", message: messageOf(err) };
  stopDeviceWait();
  ui.status.clearNotice("device"); // the message says it now
  const codeField = h("textarea", { class: "well code", rows: "4", readOnly: true, spellcheck: "false", "aria-label": "Result code", hidden: true });
  const note = h("p", { class: "message-hint", role: "status", hidden: true });
  ui.status.setLoading(null);
  ui.status.showMessage({
    title: "The board cannot be shown",
    text: fatal.message,
    hint: fatalHint(fatal.code),
    actions: [
      {
        label: "Reload",
        onClick: () => {
          try {
            window.location.reload();
          } catch {
            /* a frame that may not navigate: the user reloads the outer page */
          }
        },
      },
      {
        label: "Copy result code",
        onClick: () => {
          const pending = copyResultCode();
          codeField.value = pending.code;
          codeField.hidden = false;
          pending.done.then((ok) => {
            note.textContent = ok ? "Copied." : "Select the code and copy it.";
            note.hidden = false;
          });
        },
      },
    ],
    detail: h("div", { class: "message-detail" }, codeField, note),
  });
}

function refreshLoading() {
  if (fatal) return;
  const info = engineInfo();
  if (!info) {
    ui.status.setLoading(lastProgress, lastProgress ? undefined : startHint || "Loading\u2026");
    return;
  }
  if (info.loading !== undefined) {
    // This engine says itself whether the indicator is needed (also when a tile is missing for good).
    if (info.loading) ui.status.setLoading(info.loading);
    else if (!info.tier) ui.status.setLoading(null, "Loading plate\u2026");
    else ui.status.setLoading(null);
    return;
  }
  const p = lastProgress;
  const done = !p || p.done === true || p.final === true || Number(p.fraction) >= 1;
  ui.status.setLoading(done && info.tier ? null : p, p ? undefined : "Loading plate\u2026");
}

function onEngineError(e) {
  if (e && e.fatal) {
    showFatal(e);
    return;
  }
  if (e && ui && typeof e.tier === "string" && typeof e.reason === "string" && (e.code === "tier" || e.code === "oom")) {
    // A plate that could not be loaded: said from its cause alone. (The engine's own sentence carries the
    // whole address of the file; it is in the diagnostics and in the result code.)
    const asked = tierAsked && tierAsked.token === tierToken ? tierAsked : null;
    if (asked) asked.reported = true;
    ui.status.notice(tierFailureText(e, asked ? asked.name : null), { kind: "error", key: "tier", count: true });
  } else if (e && e.code !== "option" && ui && !(typeof e.file === "string" && e.shown === false)) {
    // (A stored tier name that this plate does not have is corrected silently, see startEngine. A file of a
    // plate that is still on its way to the screen is not worth a notice either: if that plate cannot be
    // completed, this is said once, for the plate; the file is named in the diagnostics.)
    ui.status.notice(messageOf(e), { kind: "error", key: `engine:${e.code}`, count: true });
  }
  if (ui) {
    refreshLoading();
    ui.sync("engine");
  }
}

function stopDeviceWait() {
  if (deviceTimer !== null) clearTimeout(deviceTimer);
  deviceTimer = null;
}

function onEngineStatus(s) {
  if (!s || !ui) return;
  if (s.type === "lost") {
    if (!fatal) ui.status.notice("The graphics device was lost. Restoring the picture\u2026", { sticky: true, key: "device" });
    stopDeviceWait();
    deviceTimer = setTimeout(() => {
      deviceTimer = null;
      const info = engineInfo();
      if (fatal || !info || info.lost !== true) return;
      ui.status.notice("The graphics device has not come back. Reload the page if the picture stays away.", { kind: "error", sticky: true, key: "device" });
    }, DEVICE_PATIENCE_MS);
  } else if (s.type === "restored") {
    stopDeviceWait();
    ui.status.clearNotice("device");
    if (fatal && fatal.code === "device-lost") {
      // The engine had given up, and the device came back after all (a WebGL context that the browser
      // restored late): the picture is there again, so the message goes.
      fatal = null;
      ui.status.hideMessage();
    }
    ui.status.notice("Picture restored.");
    refreshLoading();
    ui.sync("engine");
    if (loop) loop.kick();
  } else if (s.type === "tier") {
    // another plate is on its way, or an attempt to load one is over: the loading text follows
    syncLoadGuard();
    refreshLoading();
    ui.sync("engine");
  } else if (s.type === "plate" && s.state === "retrying" && !engine) {
    // Before there is a picture: the server did not deliver the plate's index or its first manifest, and
    // the engine asks again. "Loading…" alone would look like a page that hangs.
    startHint = startHintText(s.reason);
    refreshLoading();
  }
}

// -----------------------------------------------------------------------------------------------------------
// the application object the interface talks to

const app = {
  settings,
  defaults,
  now,
  view: () => (sim ? sim.view(now()) : null),
  hitRegion(x, y) {
    if (!engine) return null;
    try {
      return engine.hitRegion(x, y);
    } catch {
      return null;
    }
  },
  soundState,
  soundError,
  soundProblem,
  tiers() {
    const info = engineInfo();
    return info && Array.isArray(info.tiers) ? info.tiers : info && info.tier ? [{ tier: info.tier }] : [];
  },
  engineInfo,
  /** The tier that did not finish loading in an earlier page on this device (load guard), or null. */
  tierFailedBefore: () => heavyFailed,
  hdrAvailable() {
    const info = engineInfo();
    return !!(info && info.hdrAvailable);
  },
  fullscreen: fullscreenState,
  diagnostics,
  safeAspect() {
    const info = engineInfo();
    return safeAspectOf(info && info.manifest);
  },
  get stripOn() {
    return stripOn;
  },
  act: {
    setLevel,
    toggleHold,
    reset: resetCountdown,
    setTarget,
    setRemainingField,
    setSetting,
    resetSetting,
    restoreDefaults,
    setSound,
    toggleSound,
    toggleMute,
    toggleFullscreen,
    copyResultCode,
    setStrip,
  },
};

// -----------------------------------------------------------------------------------------------------------
// start-up

async function startEngine(module) {
  heavyPixels = module.CAREFUL_AUTO_PIXELS;
  await prepareLoadGuard();
  engine = await module.createEngine(canvas, {
    platesUrl: "plates/",
    tier: settings.tier,
    backend: query.backend || "auto",
    hdr: query.hdr === "force" ? "force" : "auto",
    onProgress(p) {
      lastProgress = p;
      if (ui) refreshLoading();
    },
    onTierReady() {
      syncLoadGuard();
      adoptPlate();
      refreshLoading();
      ui.sync("engine");
    },
    onError: onEngineError,
    onStatus: onEngineStatus,
    // after a large plate did not arrive on this device (load guard): the automatic choice leaves them out
    ...(heavyFailed !== null ? { autoTierMaxPixels: heavyPixels, autoTierMaxWhy: "a device on which a larger plate did not finish loading before" } : {}),
  });
  // A tier name from storage (or from the address) that this plate does not have: back to automatic.
  // (The engine has done the same on its side and said so in its tier reason.)
  const names = app.tiers().map((t) => t.tier);
  if (settings.tier !== "auto" && names.length && !names.includes(settings.tier)) {
    delete chosen.tier;
    settings.tier = defaults.tier = "auto";
    store.clearSetting("tier");
  }
  // A record about a tier that this plate does not have is about another plate: it goes, unsaid.
  if (heavyFailed !== null && names.length && !names.includes(heavyFailed)) {
    guardNews = null;
    store.setGuardFailed(null);
    forgetLoadFailure();
  }
  syncLoadGuard();
  if (guardNews !== null) ui.status.notice(guardNoticeText(guardNews), { key: "guard", ms: 12000 });
  runPicture();
  engine.setDisplay(displaySettings());
  if (picture.shown("strip") === true) presentStrip();
  adoptPlate();
  refreshLoading();
  ui.sync("all");
  loop.kick();
}

async function main() {
  ui = createUI(app);
  loop = createLoop({
    step,
    now,
    onError(err, failures, gaveUp) {
      report(err, "main loop");
      if (gaveUp) showFatal(new Error(`The board stopped after repeated errors: ${messageOf(err)}`));
    },
  });
  ui.status.setLoading(null, "Loading\u2026");

  window.addEventListener("error", (e) => {
    if (e && e.message) problems.push({ code: "script", message: String(e.message) });
  });
  window.addEventListener("unhandledrejection", (e) => {
    problems.push({ code: "promise", message: messageOf(e && e.reason) });
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") store.flush();
    else loop.kick(); // the simulation catches up from the clock
  });
  window.addEventListener("pagehide", () => {
    leaveLoadGuard();
    store.flush();
  });
  window.addEventListener("pageshow", () => {
    syncLoadGuard(); // (a page that comes back from the browser's cache goes on loading)
    loop.kick();
  });
  for (const type of ["fullscreenchange", "webkitfullscreenchange"]) document.addEventListener(type, onFullscreenChange);
  for (const q of ["(dynamic-range: high)", "(color-gamut: p3)"]) {
    try {
      window.matchMedia(q).addEventListener("change", () => ui.sync("engine"));
    } catch {
      /* media query lists without events: the sheet reads the state when it opens */
    }
  }

  // The three parts are fetched side by side; each is used as soon as it is there.
  const simLoading = import("./sim/index.js");
  const audioLoading = import("./audio/index.js");
  const engineLoading = import("./engine/index.js");
  audioLoading.catch(() => {});
  engineLoading.catch(() => {});

  try {
    simModule = await simLoading;
    buildSim(null, saved.countdown);
    // First run: the countdown starts now, and a reload continues it.
    if (!saved.countdown) persistCountdown();
  } catch (err) {
    report(err, "simulation");
    showFatal(new Error(`The device simulation could not be loaded (${messageOf(err)}).`));
    return;
  }
  ui.sync("all");
  loop.start();

  try {
    const module = await audioLoading;
    audio = module.createAudio({ baseUrl: "audio/" });
    for (const key of SETTING_KEYS) if (SETTINGS[key].target === "audio") audio.setSetting(key, settings[key]);
    if (typeof audio.subscribe === "function") {
      audio.subscribe(() => {
        ui.sync("audio");
        reportSound(); // files arrive, or fail, long after the key was pressed
      });
    }
  } catch (err) {
    // The board works without sound; the sound button says why it does nothing.
    audio = null;
    audioUnavailable = true;
    report(err, "sound");
  }
  ui.sync("audio");

  let engineModule;
  try {
    engineModule = await engineLoading;
  } catch (err) {
    report(err, "picture engine");
    showFatal(new Error(`The picture engine could not be loaded (${messageOf(err)}).`));
    return;
  }
  try {
    await startEngine(engineModule);
  } catch (err) {
    if (!fatal) showFatal(err);
  }
}

// For tests and for looking at a running board from the console. Not an interface for other pages.
window.defconBoard = {
  version: 1,
  get engine() {
    return engine;
  },
  get sim() {
    return sim;
  },
  get audio() {
    return audio;
  },
  get ui() {
    return ui;
  },
  get loop() {
    return loop;
  },
  get fatal() {
    return fatal;
  },
  app,
  store,
  now,
  /** Second changes seen so far: [{ due, at, lateMs, drawn, remaining }]. */
  ticks: () => ticks.slice(),
  problems: () => problems.slice(),
  resultCode: () => makeResultCode(buildProbe(diagnostics())),
};

main().catch((err) => {
  report(err, "start-up");
  try {
    if (ui) showFatal(err);
    else if (boot && typeof boot.fail === "function") boot.fail("The page could not start", messageOf(err));
  } catch {
    /* nothing left to show it with */
  }
});
