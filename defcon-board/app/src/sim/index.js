/**
 * Device simulation of the DEFCON board (docs/RUNTIME_SPEC.md section 7).
 *
 * Pure JavaScript: no DOM, no timers, no Date.now(), no random numbers. Every method that depends on time
 * takes `now` (epoch milliseconds, any monotonic source with the epoch as origin). The same sequence of calls
 * with the same arguments always produces the same output.
 *
 *   const sim = createSim({ emitterIds, defaults, settings, state, now });
 *   const { weights, events, settled, changed } = sim.advance(now);
 *
 * createSim options
 *   emitterIds  ids of the plate manifest (manifest.emitters[].id). Default: every id of the device.
 *   defaults    manifest.defaults: default weights of the room lights (room.*) and of the sign backlight
 *               (sign). Number or [r, g, b].
 *   settings    { roomLights, sign, indicators }, each optional (see setSetting). Defaults: roomLights 1,
 *               sign = manifest.defaults.sign (0 when the manifest has none), indicators false;
 *               defaultSettings(manifest.defaults) returns them.
 *   state       a value returned earlier by snapshot(), or undefined for the first run
 *               (3 d 00 h 22 m 34 s from `now`, running, DEFCON 3)
 *   now         epoch ms, required
 *
 * Methods
 *   advance(now)            -> { weights, events, settled, changed }
 *       weights   Map: emitter id -> [r, g, b] with an entry for EVERY emitter id (dark emitters are
 *                 [0, 0, 0]). The Map and its arrays are never mutated afterwards; when nothing changed
 *                 since the previous call the very same Map is returned and `changed` is false.
 *       events    what happened since the previous call, oldest first:
 *                   { type: 'relay', time, action: 'break' | 'make', level }   a panel relay switched
 *                   { type: 'tick', time, remaining }       the display counted down by itself
 *                   { type: 'expired', time }               the countdown reached zero
 *                 `time` is the exact instant in epoch ms (it may lie a little before `now`).
 *       settled   false while something moves continuously (a filament heating or cooling, a room-light
 *                 ramp, a relay sequence in progress): call advance() every animation frame. When true the
 *                 picture stays as it is until nextWake().
 *   nextWake(now)           -> milliseconds until advance() has something to do: the next second boundary
 *                 or another scheduled change, about one frame while unsettled, at most IDLE_WAKE_MS
 *                 (never Infinity, so it can be passed to setTimeout directly).
 *   setLevel(n, now)        select DEFCON level 1..5 (break before make, see below)
 *   setTarget(epochMs, now) count down to an absolute time
 *   setDuration(ms, now)    count down a duration starting now
 *   hold(now), resume(now)  freeze / continue the countdown; the remaining time is kept while on hold
 *   reset(now)              back to the first-run countdown (3 d 00 h 22 m 34 s from now, running)
 *   setSetting(key, value, now) -> true when the key is known and the value usable. Keys (case and
 *                 punctuation are ignored, so 'roomLights', 'room-lights' and 'Room lights' are the same):
 *       roomLights  "Room lights": number >= 0 (true = 1, false = 0). Scales the manifest default of every
 *                   room.* emitter; changes are ramped linearly over 150 ms.
 *       sign        "Sign backlight" (alias signBacklight): level 0..1 (true = 1, false = 0), ramped linearly
 *                   over 150 ms. The weight of the `sign` emitter IS this level. The sign itself is painted
 *                   and lit by the room; the backlight is an extra, off unless the manifest says otherwise.
 *       indicators  "Indicator lamps": boolean, off by default (as in the reference photographs)
 *       level       same as setLevel
 *   snapshot()              -> { targetEpochMs, running, heldRemainingMs, level }  plain JSON for persistence
 *   view(now)               -> { days, hours, minutes, seconds, level, running, expired, remainingSeconds,
 *                               remainingMs, targetEpochMs, digits }
 *   settings()              -> { roomLights, sign, indicators }
 *   debug()                 -> internal state for tests and diagnostics
 *
 * Setters only record what was asked for; every change of the outputs happens inside advance(), in time
 * order. Call advance() right after a setter (or wake up after nextWake(), which is then 0).
 *
 * Flash limit. Nothing may flash faster than three times per second, whatever the input. Changes that are
 * asked for by hand (a DEFCON level, a countdown value, the indicator setting) are shown at most once per
 * FLASH_MIN_INTERVAL_MS, measured between the advance() calls that reveal the changes; a request that comes
 * too early is kept (the latest one wins) and applied as soon as the interval has passed. The two dimmers
 * (room lights, sign backlight) follow monotonic changes at once and only wait before reversing direction.
 *
 * The countdown display. A second that passes by itself is shown by the first advance() at or after its
 * boundary: it does not wait for the interval above, neither after a value that was set by hand nor after
 * the catching up that follows a pause (hidden tab, stalled main thread). Only a value set by hand keeps
 * FLASH_MIN_INTERVAL_MS from the change before it. What makes this safe is a budget: the display changes at
 * most 2 * MAX_FLASHES_PER_WINDOW (6) times within any FLASH_WINDOW_MS (1 s), so no LED group can light
 * more than three times in a second. One countdown uses one change per second; the budget only runs out
 * when values are set by hand five or more times within a second with second boundaries in between, and
 * then the next change waits for the oldest of the six to be a second old. tick.time is always the true
 * boundary (target - remaining * 1000), also when the change was shown late; nextWake() announces it.
 *
 * Sign backlight and manifests. The setting is a level 0..1 and normally equal to the emitter weight. So that
 * the default state reproduces ANY manifest exactly (pipeline/reference_composite.py: weight = manifest
 * default), a manifest default that is not a number in 0..1 is mapped like this: a default above 1 becomes
 * level 1 (weight = level x default); a tinted default [r, g, b] becomes level max(r, g, b) and keeps its tint.
 */

import {
  N_DIGITS, LED_GROUPS, TOTAL_LEDS, NUMERAL_MASK, NUMERAL_LED_COUNT, emitterIds as allEmitterIds,
} from './layout.js';
import {
  MS_PER_SECOND, DEFAULT_DURATION_MS, remainingSeconds, fieldsOf, digitsOf, addDown,
} from './countdown.js';
import { createLampBank } from './lamp.js';

export * from './layout.js';
export * from './countdown.js';
export * from './lamp.js';

/** Break-before-make gap of a level change. */
export const RELAY_GAP_MS = 12;
/** Duration of a room-light ramp. */
export const ROOM_RAMP_MS = 150;
/** Duration of a sign-backlight ramp ("like the room lights"). */
export const SIGN_RAMP_MS = 150;
/** lamp.seconds.red stays lit this long after a second change. */
export const SECONDS_PULSE_MS = 120;
/** Minimum time between two changes of one switching group that are set by hand (see "Flash limit" above). */
export const FLASH_MIN_INTERVAL_MS = 200;
/** The flash limit: at most MAX_FLASHES_PER_WINDOW flashes of anything within FLASH_WINDOW_MS. */
export const FLASH_WINDOW_MS = 1000;
export const MAX_FLASHES_PER_WINDOW = 3;
/** nextWake() while something moves continuously. */
export const FRAME_MS = 16;
/** Upper bound of nextWake(). */
export const IDLE_WAKE_MS = 60000;
/** Supply sag: a lit LED group has weight 1 - SUPPLY_SAG * (lit LEDs / all LEDs). */
export const SUPPLY_SAG = 0.04;
export const DEFAULT_LEVEL = 3;
export const N_LEVELS = 5;
/** Largest accepted value of the room-lights setting. */
export const MAX_DIMMER = 8;
/** Largest accepted value of the sign-backlight setting (a level 0..1). */
export const MAX_SIGN_LEVEL = 1;

const MIN = FLASH_MIN_INTERVAL_MS;
/** A flash is two changes (off, on): the display may change this often within FLASH_WINDOW_MS. */
const DISPLAY_CHANGES = 2 * MAX_FLASHES_PER_WINDOW;

const KIND_CONST = 0, KIND_LED = 1, KIND_LEVEL = 2, KIND_SIGN = 3, KIND_ROOM = 4, KIND_LAMP = 5;
const LAMP_DAYS_RED = 0, LAMP_DAYS_GREEN = 1, LAMP_DAYS_BLUE = 2, LAMP_SECONDS_RED = 3;
const LAMP_INDEX = {
  'lamp.days.red': LAMP_DAYS_RED, 'lamp.days.green': LAMP_DAYS_GREEN, 'lamp.days.blue': LAMP_DAYS_BLUE,
  'lamp.seconds.red': LAMP_SECONDS_RED,
};
/** State of the three "days" lamps: all off, green (running), blue (on hold), red (reached zero). */
const LAMPS_OFF = 'off', LAMPS_RUN = 'run', LAMPS_HOLD = 'hold', LAMPS_ZERO = 'zero';

const SETTING_ALIASES = {
  roomlights: 'roomLights', roomlight: 'roomLights', room: 'roomLights', roomlevel: 'roomLights',
  roomlighting: 'roomLights', roombrightness: 'roomLights', lights: 'roomLights',
  sign: 'sign', signbacklight: 'sign', signbacklightlevel: 'sign', backlight: 'sign', signlight: 'sign',
  signlights: 'sign', signlevel: 'sign', signon: 'sign', signbrightness: 'sign',
  indicators: 'indicators', indicator: 'indicators', indicatorlamps: 'indicators', indicatorlamp: 'indicators',
  indicatorson: 'indicators', lamps: 'indicators',
  level: 'level', defcon: 'level', defconlevel: 'level',
};

function canonicalSetting(key) {
  if (typeof key !== 'string') return undefined;
  const k = SETTING_ALIASES[key.toLowerCase().replace(/[^a-z0-9]/g, '')];
  return typeof k === 'string' ? k : undefined;
}

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

/** Dimmer value from a setting: booleans are 1 / 0, numbers (also numeric strings) are clamped to [0, max]. */
function toDimmer(value, max) {
  if (value === true) return 1;
  if (value === false) return 0;
  const v = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (!isNum(v)) return undefined;
  return v < 0 ? 0 : v > max ? max : v;
}

const DIMMER_MAX = { roomLights: MAX_DIMMER, sign: MAX_SIGN_LEVEL };

/**
 * How the sign-backlight level maps to the weight of the `sign` emitter for a manifest default `def`
 * (manifest.defaults.sign: a number, [r, g, b] or absent). weight = level x gain, and exactly `base` at the
 * default level. For a default s in 0..1 (the normal case) the gain is 1: the weight is the level itself.
 */
function signScale(def) {
  let base = null;
  if (isNum(def)) base = [def, def, def];
  else if (Array.isArray(def) && def.length >= 3 && isNum(def[0]) && isNum(def[1]) && isNum(def[2])) base = [def[0], def[1], def[2]];
  if (base) base = base.map((c) => (c > 0 ? c : 0));
  const top = base ? Math.max(base[0], base[1], base[2]) : 0;
  if (!(top > 0)) return { level: 0, gain: [1, 1, 1], base: [0, 0, 0] };
  const level = top < MAX_SIGN_LEVEL ? top : MAX_SIGN_LEVEL;
  return { level, gain: [base[0] / level, base[1] / level, base[2] / level], base };
}

/**
 * Default settings for a plate: defaultSettings(manifest.defaults) -> { roomLights, sign, indicators }.
 * `sign` is the default level of the "Sign backlight" setting: manifest.defaults.sign, 0 when absent.
 */
export function defaultSettings(manifestDefaults) {
  const d = manifestDefaults && typeof manifestDefaults === 'object' ? manifestDefaults : {};
  return { roomLights: 1, sign: signScale(d.sign).level, indicators: false };
}

function toBoolean(value) {
  if (typeof value === 'string') return !/^(|0|false|off|no)$/i.test(value.trim());
  return Boolean(value);
}

function toLevel(value) {
  const v = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return Number.isInteger(v) && v >= 1 && v <= N_LEVELS ? v : undefined;
}

/** A manifest weight (number or [r, g, b]) as a triple; anything else gives the fallback. Never negative. */
function toTriple(value, fallback) {
  const pos = (c) => (c > 0 ? c : 0);
  if (isNum(value)) return [pos(value), pos(value), pos(value)];
  if (Array.isArray(value) && value.length >= 3 && isNum(value[0]) && isNum(value[1]) && isNum(value[2])) {
    return [pos(value[0]), pos(value[1]), pos(value[2])];
  }
  return [fallback, fallback, fallback];
}

/**
 * A setting that behaves like a dimmer: the output follows the requested value, optionally through a linear
 * ramp. A request that continues in the direction of the previous change is applied at once; a request that
 * reverses the direction waits until `minTurnMs` have passed since the last reversal was revealed.
 */
function createDimmer(initial, rampMs, minTurnMs) {
  let from = initial, to = initial, start = -Infinity;
  let pending = null; // { value, at }
  let dir = 0;
  let turnRevealAt = -Infinity;

  function valueAt(t) {
    if (from === to || t >= start + rampMs) return to;
    if (t <= start) return from;
    return from + (to - from) * ((t - start) / rampMs);
  }

  return {
    valueAt,
    /** The value the dimmer is asked to reach. */
    target() { return pending ? pending.value : to; },
    request(value, t) {
      pending = value === to ? null : { value, at: t };
    },
    /** Apply the pending request if it is allowed at `now` (called from advance). */
    update(now) {
      if (!pending) return;
      const d = Math.sign(pending.value - valueAt(now));
      if (d === 0) {
        from = to = pending.value;
        start = now;
        pending = null;
        return;
      }
      const turn = d !== dir;
      const gate = turnRevealAt + minTurnMs;
      if (turn && now < gate) return;
      const s = Math.min(now, turn ? Math.max(pending.at, gate) : pending.at);
      from = valueAt(s);
      to = pending.value;
      start = s;
      pending = null;
      if (turn) { dir = d; turnRevealAt = now; }
    },
    /** Time at which update() will apply the pending request (Infinity when there is none). */
    due(t) {
      if (!pending) return Infinity;
      const d = Math.sign(pending.value - valueAt(t));
      return d === 0 || d === dir ? pending.at : Math.max(pending.at, turnRevealAt + minTurnMs);
    },
    moving(t) { return from !== to && t < start + rampMs; },
    shift(delta) {
      start += delta;
      turnRevealAt += delta;
      if (pending) pending.at += delta;
    },
  };
}

/**
 * Create the simulation. See the file header for the API.
 */
export function createSim(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const t0 = opts.now;
  if (!isNum(t0)) throw new TypeError('createSim({ now }): `now` must be a finite time in epoch milliseconds');

  // ---- manifest defaults and settings ---------------------------------------------------------------------
  const defaults = opts.defaults && typeof opts.defaults === 'object' ? opts.defaults : {};
  const haveDefaults = Object.keys(defaults).length > 0;
  const defaultOf = (id) => (Object.prototype.hasOwnProperty.call(defaults, id) ? defaults[id] : undefined);
  const signMap = signScale(defaultOf('sign'));
  const cfg = { roomLights: 1, sign: signMap.level, indicators: false };
  let initialLevel;
  if (opts.settings && typeof opts.settings === 'object') {
    for (const key of Object.keys(opts.settings)) {
      const name = canonicalSetting(key);
      const value = opts.settings[key];
      if (name === 'roomLights' || name === 'sign') {
        const v = toDimmer(value, DIMMER_MAX[name]);
        if (v !== undefined) cfg[name] = v;
      } else if (name === 'indicators') cfg.indicators = toBoolean(value);
      else if (name === 'level') initialLevel = toLevel(value);
    }
  }

  // ---- emitters ----------------------------------------------------------------------------------------
  const ids = [];
  {
    const seen = new Set();
    const src = Array.isArray(opts.emitterIds) && opts.emitterIds.length ? opts.emitterIds : allEmitterIds();
    for (const id of src) {
      if (typeof id === 'string' && !seen.has(id)) { seen.add(id); ids.push(id); }
    }
  }
  const plan = ids.map((id) => {
    let m;
    if ((m = /^led\.(\d+)\.([a-z]+)$/.exec(id))) {
      const digit = Number(m[1]);
      const g = LED_GROUPS.indexOf(m[2]);
      if (digit < N_DIGITS && g >= 0) return { kind: KIND_LED, digit, bit: 1 << g };
    } else if ((m = /^level\.(\d+)$/.exec(id))) {
      const n = Number(m[1]);
      if (n >= 1 && n <= N_LEVELS) return { kind: KIND_LEVEL, lamp: n - 1 };
    } else if (id === 'sign') {
      return { kind: KIND_SIGN };
    } else if (id.startsWith('room.')) {
      // A room light that the manifest does not list as always-on stays dark.
      return { kind: KIND_ROOM, base: toTriple(defaultOf(id), haveDefaults ? 0 : 1) };
    } else if (Object.prototype.hasOwnProperty.call(LAMP_INDEX, id)) {
      return { kind: KIND_LAMP, lamp: LAMP_INDEX[id] };
    }
    // An emitter this device model does not know: it keeps the weight the manifest gives it (dark otherwise).
    return { kind: KIND_CONST, base: toTriple(defaultOf(id), 0) };
  });

  // ---- countdown ---------------------------------------------------------------------------------------
  let clock = t0;
  let running = true;
  let targetMs = addDown(t0, DEFAULT_DURATION_MS);
  let heldMs = 0;
  const st = opts.state && typeof opts.state === 'object' ? opts.state : null;
  if (st) {
    if (st.running === false && isNum(st.heldRemainingMs) && st.heldRemainingMs >= 0) {
      running = false;
      heldMs = st.heldRemainingMs;
      targetMs = t0 + heldMs;
    } else if (isNum(st.targetEpochMs)) {
      targetMs = st.targetEpochMs;
      if (st.running === false) {
        running = false;
        heldMs = Math.max(0, targetMs - t0);
      }
    }
  }
  const remainingAt = (t) => (running ? Math.max(0, targetMs - t) : heldMs);

  // The number on the display. It follows remainingSeconds(); see "The countdown display" above.
  let shownR = remainingSeconds(remainingAt(t0));
  let displayRevealAt = -Infinity; // the last change of the display
  // Times of the last DISPLAY_CHANGES changes, as a ring; displayOldest is the index of the oldest one.
  const displayTimes = new Float64Array(DISPLAY_CHANGES).fill(-Infinity);
  let displayOldest = 0;
  let userJump = false; // the countdown was changed by hand since the display last agreed with it

  // ---- DEFCON level, relays and lamps -----------------------------------------------------------------
  const level0 = (st && toLevel(st.level)) || initialLevel || DEFAULT_LEVEL;
  let levelSelected = level0; // what was asked for
  let levelCommanded = level0; // what the relays have been switched to
  let levelRequestAt = t0;
  let levelRevealAt = -Infinity;
  let make = null; // { level, at }: the relay that closes after the break-before-make gap
  const bank = createLampBank(N_LEVELS, level0 - 1, t0);

  // ---- room lights and sign backlight ------------------------------------------------------------------
  const room = createDimmer(cfg.roomLights, ROOM_RAMP_MS, MIN);
  const sign = createDimmer(cfg.sign, SIGN_RAMP_MS, MIN);

  // ---- indicator lamps ---------------------------------------------------------------------------------
  const desiredLamps = (t) => {
    if (!cfg.indicators) return LAMPS_OFF;
    if (remainingSeconds(remainingAt(t)) === 0) return LAMPS_ZERO;
    return running ? LAMPS_RUN : LAMPS_HOLD;
  };
  let lampsShown = desiredLamps(t0);
  let lampsRevealAt = -Infinity;
  let pulseEnd = -Infinity; // lamp.seconds.red is lit until this time
  let pulseRevealAt = -Infinity;

  // ---- output ------------------------------------------------------------------------------------------
  let lampMotion = false;
  let buf = new Float64Array(ids.length * 3);
  let prevBuf = new Float64Array(ids.length * 3);
  let lastWeights = null;
  const digits = new Array(N_DIGITS);
  const lampRgb = [[0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0]];

  /** Accept the caller's time; a missing or invalid time keeps the clock, a backward jump re-bases it. */
  function sync(now) {
    if (!isNum(now)) return clock;
    if (now < clock) {
      const delta = now - clock;
      levelRequestAt += delta;
      levelRevealAt += delta;
      if (make) make.at += delta;
      displayRevealAt += delta;
      for (let i = 0; i < DISPLAY_CHANGES; i++) displayTimes[i] += delta;
      lampsRevealAt += delta;
      pulseEnd += delta;
      pulseRevealAt += delta;
      room.shift(delta);
      sign.shift(delta);
      bank.shiftClock(delta);
    }
    clock = now;
    return now;
  }

  function runRelays(now, events) {
    let revealed = false;
    for (;;) {
      let at = Infinity;
      let isMake = false;
      if (make) { at = make.at; isMake = true; }
      if (levelSelected !== levelCommanded) {
        const t = Math.max(levelRequestAt, levelRevealAt + MIN);
        if (t < at) { at = t; isMake = false; }
      }
      if (!(at <= now)) break;
      bank.integrateTo(at);
      if (isMake) {
        bank.setEnergised(make.level - 1, true);
        events.push({ type: 'relay', time: at, action: 'make', level: make.level });
        make = null;
      } else {
        for (let i = 0; i < N_LEVELS; i++) bank.setEnergised(i, false);
        events.push({ type: 'relay', time: at, action: 'break', level: levelCommanded });
        levelCommanded = levelSelected;
        make = { level: levelSelected, at: at + RELAY_GAP_MS };
        // Only one change per advance: the next one needs MIN after this call.
        levelRevealAt = Infinity;
        revealed = true;
      }
    }
    if (revealed) levelRevealAt = now;
    bank.integrateTo(now);
  }

  /**
   * Earliest time at which the display may change. A second that passed by itself (`natural`) only needs
   * room in the budget of DISPLAY_CHANGES changes per FLASH_WINDOW_MS, which one countdown never uses up;
   * a value set by hand also keeps MIN from the change before it.
   */
  function displayDue(natural) {
    const budget = displayTimes[displayOldest] + FLASH_WINDOW_MS;
    return natural ? budget : Math.max(budget, displayRevealAt + MIN);
  }

  function updateDisplay(now, events) {
    const r = remainingSeconds(remainingAt(now));
    if (r === shownR) { userJump = false; return; }
    // A tick is the display counting down by itself: not a value set by hand, not a clock that was set back.
    // (While on hold the target is kept, so a second that passed just before the hold still counts.)
    const natural = !userJump && r < shownR;
    if (now < displayDue(natural)) return;
    shownR = r;
    displayRevealAt = now;
    displayTimes[displayOldest] = now;
    displayOldest = (displayOldest + 1) % DISPLAY_CHANGES;
    userJump = false;
    if (!natural) return;
    // The instant the display should have changed: the second boundary, however late this call comes.
    const at = Math.min(now, targetMs - r * MS_PER_SECOND);
    events.push({ type: 'tick', time: at, remaining: r });
    if (r === 0) events.push({ type: 'expired', time: at });
    if (cfg.indicators && now >= pulseRevealAt + 2 * MIN && now < at + SECONDS_PULSE_MS) {
      pulseEnd = at + SECONDS_PULSE_MS;
      pulseRevealAt = now;
    }
  }

  function updateLamps(now) {
    if (now >= pulseEnd || !cfg.indicators) pulseEnd = -Infinity;
    const want = desiredLamps(now);
    if (want !== lampsShown && now >= lampsRevealAt + MIN) {
      lampsShown = want;
      lampsRevealAt = now;
    }
  }

  function buildWeights(now) {
    digitsOf(shownR, digits);
    let lit = 0;
    for (let k = 0; k < N_DIGITS; k++) lit += NUMERAL_LED_COUNT[digits[k]];
    const led = 1 - SUPPLY_SAG * (lit / TOTAL_LEDS);
    const roomLevel = room.valueAt(now);
    const signLevel = sign.valueAt(now);
    lampMotion = false;
    for (let i = 0; i < N_LEVELS; i++) {
      const w = bank.weights(i, lampRgb[i]);
      if (!bank.isAtRest(i) && (bank.isEnergised(i) || w[0] > 0 || w[1] > 0 || w[2] > 0)) lampMotion = true;
    }
    const out = buf;
    for (let i = 0, j = 0; i < plan.length; i++, j += 3) {
      const p = plan[i];
      let r = 0, g = 0, b = 0;
      switch (p.kind) {
        case KIND_LED:
          if (NUMERAL_MASK[digits[p.digit]] & p.bit) r = g = b = led;
          break;
        case KIND_LEVEL: {
          const w = lampRgb[p.lamp];
          r = w[0]; g = w[1]; b = w[2];
          break;
        }
        case KIND_SIGN:
          if (signLevel === signMap.level) {
            // the default level reproduces the manifest default exactly
            r = signMap.base[0]; g = signMap.base[1]; b = signMap.base[2];
          } else {
            r = signMap.gain[0] * signLevel; g = signMap.gain[1] * signLevel; b = signMap.gain[2] * signLevel;
          }
          break;
        case KIND_ROOM:
          r = p.base[0] * roomLevel; g = p.base[1] * roomLevel; b = p.base[2] * roomLevel;
          break;
        case KIND_LAMP: {
          let on = false;
          if (p.lamp === LAMP_SECONDS_RED) on = pulseEnd > now;
          else if (p.lamp === LAMP_DAYS_RED) on = lampsShown === LAMPS_ZERO;
          else if (p.lamp === LAMP_DAYS_GREEN) on = lampsShown === LAMPS_RUN;
          else on = lampsShown === LAMPS_HOLD;
          if (on) r = g = b = 1;
          break;
        }
        default:
          r = p.base[0]; g = p.base[1]; b = p.base[2];
      }
      out[j] = r; out[j + 1] = g; out[j + 2] = b;
    }
    if (lastWeights) {
      let same = true;
      for (let j = 0; j < out.length; j++) if (out[j] !== prevBuf[j]) { same = false; break; }
      if (same) return false;
    }
    const map = new Map();
    for (let i = 0, j = 0; i < ids.length; i++, j += 3) map.set(ids[i], [out[j], out[j + 1], out[j + 2]]);
    lastWeights = map;
    buf = prevBuf;
    prevBuf = out;
    return true;
  }

  function inMotion(t) {
    return lampMotion || make !== null || levelSelected !== levelCommanded || room.moving(t) || sign.moving(t);
  }

  function advance(now) {
    const t = sync(now);
    const events = [];
    runRelays(t, events);
    updateDisplay(t, events);
    updateLamps(t);
    room.update(t);
    sign.update(t);
    const changed = buildWeights(t);
    return { weights: lastWeights, events, settled: !inMotion(t), changed };
  }

  function nextWake(now) {
    const t = isNum(now) ? now : clock;
    let due = Infinity;
    if (make) due = make.at;
    if (levelSelected !== levelCommanded) due = Math.min(due, Math.max(levelRequestAt, levelRevealAt + MIN));
    const r = remainingSeconds(remainingAt(t));
    // a change that is owed: as soon as it may be shown; otherwise the next second boundary itself
    if (r !== shownR) due = Math.min(due, displayDue(!userJump && r < shownR));
    else if (running && r > 0) due = Math.min(due, targetMs - (r - 1) * MS_PER_SECOND);
    if (desiredLamps(t) !== lampsShown) due = Math.min(due, lampsRevealAt + MIN);
    if (pulseEnd > -Infinity) due = Math.min(due, pulseEnd);
    due = Math.min(due, room.due(t), sign.due(t));
    let ms = due - t;
    if (inMotion(t) && !(ms <= FRAME_MS)) ms = FRAME_MS;
    if (!(ms > 0)) return 0;
    return ms > IDLE_WAKE_MS ? IDLE_WAKE_MS : ms;
  }

  function setLevel(n, now) {
    const t = sync(now);
    const v = toLevel(n);
    if (v === undefined) return false;
    if (v !== levelSelected) {
      levelSelected = v;
      levelRequestAt = t;
    }
    return true;
  }

  function setTarget(epochMs, now) {
    const t = sync(now);
    if (!isNum(epochMs)) return false;
    targetMs = epochMs;
    if (!running) heldMs = Math.max(0, epochMs - t);
    userJump = true;
    return true;
  }

  function setDuration(ms, now) {
    const t = sync(now);
    if (!isNum(ms)) return false;
    const d = ms > 0 ? ms : 0;
    targetMs = addDown(t, d);
    if (!running) heldMs = d;
    userJump = true;
    return true;
  }

  function hold(now) {
    const t = sync(now);
    if (!running) return false;
    heldMs = Math.max(0, targetMs - t);
    running = false;
    return true;
  }

  function resume(now) {
    const t = sync(now);
    if (running) return false;
    targetMs = addDown(t, heldMs);
    running = true;
    return true;
  }

  function reset(now) {
    const t = sync(now);
    targetMs = addDown(t, DEFAULT_DURATION_MS);
    running = true;
    heldMs = 0;
    userJump = true;
    return true;
  }

  function setSetting(key, value, now) {
    const t = sync(now);
    const name = canonicalSetting(key);
    if (name === 'roomLights' || name === 'sign') {
      const v = toDimmer(value, DIMMER_MAX[name]);
      if (v === undefined) return false;
      cfg[name] = v;
      (name === 'sign' ? sign : room).request(v, t);
      return true;
    }
    if (name === 'indicators') {
      cfg.indicators = toBoolean(value);
      return true;
    }
    if (name === 'level') return setLevel(value, t);
    return false;
  }

  function snapshot() {
    return {
      targetEpochMs: running ? targetMs : clock + heldMs,
      running,
      heldRemainingMs: running ? null : heldMs,
      level: levelSelected,
    };
  }

  function view(now) {
    const t = isNum(now) ? now : clock;
    const remainingMs = remainingAt(t);
    const r = remainingSeconds(remainingMs);
    const f = fieldsOf(r);
    return {
      days: f.days, hours: f.hours, minutes: f.minutes, seconds: f.seconds,
      level: levelSelected,
      running,
      expired: r === 0,
      remainingSeconds: r,
      remainingMs,
      targetEpochMs: running ? targetMs : t + heldMs,
      digits: digitsOf(r),
    };
  }

  function debug() {
    const theta = [];
    const energised = [];
    for (let i = 0; i < N_LEVELS; i++) {
      theta.push(bank.theta(i));
      if (bank.isEnergised(i)) energised.push(i + 1);
    }
    return {
      clock, running, targetMs, heldMs, shownSeconds: shownR,
      levelSelected, levelCommanded, energised, theta, makePending: make ? { ...make } : null,
      room: room.valueAt(clock), roomTarget: room.target(), sign: sign.valueAt(clock), signTarget: sign.target(),
      lamps: lampsShown, secondsPulse: pulseEnd > clock, lampClock: bank.clock,
    };
  }

  return Object.freeze({
    advance, nextWake, setLevel, setTarget, setDuration, hold, resume, reset, setSetting, snapshot, view, debug,
    settings: () => ({ ...cfg }),
    emitterIds: () => ids.slice(),
  });
}

export default createSim;
