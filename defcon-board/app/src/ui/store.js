// Persistence (docs/RUNTIME_SPEC.md section 9): the settings the user chose and the countdown state, in
// localStorage under one versioned key, and what the load guard keeps (loadguard.js) under keys of its own.
// Storage may be missing, may throw on every access (sandboxed frames, blocked cookies) or only on writing
// (quota, private windows): every access is wrapped, and the page works the same without it, only without
// memory.

import { normalizeCountdown, normalizeSettings, normalizeSetting } from "./settings.js";
import { guardIdOk, normalizeGuard } from "./loadguard.js";

export const STORAGE_KEY = "defcon-board/v1";
/**
 * The load guard has keys of its own: the settings entry is written whole by every page that is open, and a
 * page that writes its settings must not bring back what another page has taken away. Under this key: the
 * record that a large plate did not finish loading. Under this key, a slash and the id of a page: the note
 * of that page, for as long as it loads a large plate.
 */
export const GUARD_KEY = `${STORAGE_KEY}/guard`;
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
  const guardKey = `${key}/guard`;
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

  /**
   * What is stored under one of the guard's keys, made safe: an entry, null when what is there is none, and
   * undefined when storage itself would not say.
   */
  function readGuard(k) {
    let text;
    try {
      text = storage.getItem(k);
    } catch {
      return undefined;
    }
    try {
      return typeof text === "string" && text !== "" ? normalizeGuard(JSON.parse(text)) : null;
    } catch {
      return null;
    }
  }

  /** Write one of the guard's entries, or take it away (anything that is not an entry). False when that failed. */
  function writeGuard(k, value) {
    if (!storage) return false;
    const note = normalizeGuard(value);
    try {
      if (note) storage.setItem(k, JSON.stringify(note));
      else if (typeof storage.removeItem === "function") storage.removeItem(k);
      else storage.setItem(k, "");
      return true;
    } catch {
      return false; // (the settings entry reports what is wrong with this storage)
    }
  }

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
    /**
     * What the load guard finds in storage: the record of a failure ({ tier }, or null) and the notes of the
     * pages that said they were loading a large plate ([{ id, tier }]). What lies under the guard's keys and
     * is neither is taken away.
     */
    guardNotes() {
      const out = { failed: null, notes: [] };
      if (!storage) return out;
      const failed = readGuard(guardKey);
      if (failed && failed.state === "failed") out.failed = { tier: failed.tier };
      const prefix = `${guardKey}/`;
      const keys = [];
      try {
        const n = Math.min(Number(storage.length) || 0, 100000);
        for (let i = 0; i < n; i++) {
          const k = storage.key(i);
          if (typeof k === "string" && k.startsWith(prefix)) keys.push(k);
        }
      } catch {
        return out; // a storage that cannot be listed: no notes
      }
      for (const k of keys) {
        const id = k.slice(prefix.length);
        const note = readGuard(k);
        if (note === undefined) continue; // not readable now: it may be the note of a page that is alive
        if (guardIdOk(id) && note && note.state === "loading") out.notes.push({ id, tier: note.tier });
        else writeGuard(k, null);
      }
      return out;
    },
    /**
     * Record that the plate `tier` did not finish loading (null: take the record away). Written at once,
     * like everything of the guard. Returns false when it could not be written.
     */
    setGuardFailed(tier) {
      return writeGuard(guardKey, tier === null ? null : { tier, state: "failed" });
    },
    /** The note of the page `id`: it is loading the large plate `tier` (null: take the note away). */
    setGuardNote(id, tier) {
      if (!guardIdOk(id)) return false;
      return writeGuard(`${guardKey}/${id}`, tier === null ? null : { tier, state: "loading" });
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
