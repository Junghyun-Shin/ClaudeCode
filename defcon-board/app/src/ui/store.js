// Persistence (docs/RUNTIME_SPEC.md section 9): the settings the user chose and the countdown state, in
// localStorage under one versioned key. Storage may be missing, may throw on every access (sandboxed frames,
// blocked cookies) or only on writing (quota, private windows): every access is wrapped, and the page works
// the same without it, only without memory.

import { normalizeCountdown, normalizeSettings, normalizeSetting } from "./settings.js";

export const STORAGE_KEY = "defcon-board/v1";
export const STORAGE_VERSION = 1;
/** Changes that arrive in a stream (a fader being dragged) are written at most this often. */
export const WRITE_DELAY_MS = 250;

const messageOf = (err) => (err && typeof err.message === "string" && err.message ? `${err.name || "Error"}: ${err.message}` : String(err));

/**
 * @param {object} [options]
 * @param {Storage|null} [options.storage] default: window.localStorage (null: run without storage)
 * @param {string} [options.key]
 * @param {number} [options.delayMs]
 * @param {(fn: () => void, ms: number) => any} [options.setTimer]
 * @param {(id: any) => void} [options.clearTimer]
 */
export function createStore(options = {}) {
  const key = typeof options.key === "string" ? options.key : STORAGE_KEY;
  const delayMs = options.delayMs >= 0 ? options.delayMs : WRITE_DELAY_MS;
  const setTimer = options.setTimer || ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer || ((id) => clearTimeout(id));
  let storage = null;
  let reason = null; // why storage does not work, in words
  let readable = false;
  let writable = null; // unknown until the first write
  let writes = 0;
  let failures = 0;
  let lastJson = null;
  let timer = null;
  let dirty = false;

  if (options.storage === null) {
    reason = "switched off";
  } else if (options.storage !== undefined) {
    storage = options.storage;
  } else {
    try {
      const s = globalThis.localStorage; // the getter itself throws where storage is denied
      if (s && typeof s.getItem === "function" && typeof s.setItem === "function") storage = s;
      else reason = "this browser has no localStorage";
    } catch (err) {
      reason = messageOf(err);
    }
  }

  const data = { countdown: null, settings: {} };

  function read() {
    data.countdown = null;
    data.settings = {};
    if (!storage) return snapshot();
    let text = null;
    try {
      text = storage.getItem(key);
      readable = true;
    } catch (err) {
      readable = false;
      reason = messageOf(err);
      return snapshot();
    }
    if (typeof text !== "string" || text === "") return snapshot();
    let obj = null;
    try {
      obj = JSON.parse(text);
    } catch {
      obj = null; // not ours, or cut off: start over (the next write replaces it)
    }
    if (obj && typeof obj === "object" && !Array.isArray(obj) && obj.v === STORAGE_VERSION) {
      data.countdown = normalizeCountdown(obj.countdown);
      data.settings = normalizeSettings(obj.settings);
      lastJson = text;
    }
    return snapshot();
  }

  function snapshot() {
    return { countdown: data.countdown ? { ...data.countdown } : null, settings: { ...data.settings } };
  }

  function serialise() {
    const out = { v: STORAGE_VERSION };
    if (data.countdown) out.countdown = data.countdown;
    out.settings = data.settings;
    return JSON.stringify(out);
  }

  function writeNow() {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    if (!dirty) return writable !== false;
    dirty = false;
    if (!storage) return false;
    let json;
    try {
      json = serialise();
    } catch (err) {
      failures++;
      reason = messageOf(err);
      return false;
    }
    if (json === lastJson) return true;
    try {
      storage.setItem(key, json);
      lastJson = json;
      writable = true;
      writes++;
      reason = null;
      return true;
    } catch (err) {
      // Quota, private mode, storage revoked while the page is open. Keep going in memory; a later write
      // tries again (the user may have freed space), so nothing is latched here.
      writable = false;
      failures++;
      reason = messageOf(err);
      return false;
    }
  }

  /**
   * Write what changed. `now` true: at once (a click, the end of a drag, leaving the page). Otherwise within
   * WRITE_DELAY_MS, however many changes arrive.
   */
  function save(now = false) {
    dirty = true;
    if (now || delayMs === 0) return writeNow();
    if (timer === null) {
      timer = setTimer(() => {
        timer = null;
        writeNow();
      }, delayMs);
    }
    return true;
  }

  return {
    key,
    read,
    /** The data as last read or set: { countdown, settings }. */
    get: snapshot,
    /** Countdown state as returned by sim.snapshot(). */
    setCountdown(state, now = true) {
      data.countdown = normalizeCountdown(state);
      return save(now);
    },
    /** Remember a setting the user chose. Returns false when the value is not usable (nothing changes). */
    setSetting(name, value, now = true) {
      const v = normalizeSetting(name, value);
      if (v === undefined) return false;
      data.settings[name] = v;
      save(now);
      return true;
    },
    /** Forget a setting (it follows its default again). */
    clearSetting(name, now = true) {
      if (!Object.prototype.hasOwnProperty.call(data.settings, name)) return;
      delete data.settings[name];
      save(now);
    },
    clearSettings(now = true) {
      data.settings = {};
      save(now);
    },
    save,
    /** Write pending changes now (page hidden, page closing). */
    flush: () => (dirty ? writeNow() : true),
    /** For the diagnostics panel. */
    status() {
      return {
        available: !!storage && readable && writable !== false,
        present: !!storage,
        readable,
        writable,
        reason,
        writes,
        failures,
        bytes: lastJson ? lastJson.length : 0,
      };
    },
  };
}
