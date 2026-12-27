// Rate limits for the controls that change the picture without passing through the device simulation
// (docs/RUNTIME_SPEC.md section 7: "Nothing in the app may flash faster than 3 times per second").
//
// The simulation limits what the device does: digits, lamps, room lights, sign backlight. Exposure and
// headroom, the HDR and glare switches and the HDR test strip act on the display transform itself, so a
// control that is hammered (a key that is held down, fast clicks, a fader shaken back and forth, a script)
// could make the whole picture flash. They get the same treatment as the device, here:
//
//   faders    follow like the room lights: every request starts a linear ramp of RAMP_MS from the value on
//             screen to the value asked for. A request that continues in the direction of the last change
//             is followed at once; one that reverses the direction waits until TURN_MIN_INTERVAL_MS have
//             passed since the last reversal was shown. At most five reversals, two and a half flashes, a
//             second.
//   switches  change at most once per SWITCH_MIN_INTERVAL_MS. A request that comes too early is kept (the
//             latest one wins) and shown when the interval has passed: at most three changes, one and a
//             half flashes, a second.
//
// Pure functions of the times the caller passes (milliseconds of any clock that does not run backwards):
// no timers, no DOM, testable under Node.

/** Length of a fader's ramp, as for the room lights (spec section 7: "ramped over 150 ms"). */
export const RAMP_MS = 150;
/** A fader changes direction at most once in this time. */
export const TURN_MIN_INTERVAL_MS = 200;
/** A switch changes at most once in this time. */
export const SWITCH_MIN_INTERVAL_MS = 350;

/**
 * A value that follows requests through a ramp and reverses its direction at a limited rate.
 * @param {number} initial
 * @param {{rampMs?: number, minTurnMs?: number}} [o]
 */
export function createSlew(initial, o = {}) {
  const rampMs = o.rampMs >= 0 ? o.rampMs : RAMP_MS;
  const minTurnMs = o.minTurnMs >= 0 ? o.minTurnMs : TURN_MIN_INTERVAL_MS;
  let from = initial;
  let to = initial;
  let start = -Infinity;
  let pending = null; // { value, at }: what was asked for and cannot be shown yet (or has not been looked at)
  let dir = 0; // direction of the last change that was shown
  let turnAt = -Infinity; // when the last reversal was shown

  function valueAt(t) {
    if (from === to || t >= start + rampMs) return to;
    if (t <= start) return from;
    return from + (to - from) * ((t - start) / rampMs);
  }

  return {
    /** The value on screen at time t. */
    valueAt,
    /** The value that was asked for. */
    get target() {
      return pending ? pending.value : to;
    },
    request(value, t) {
      pending = value === to ? null : { value, at: t };
    },
    /** Put a value in place without a ramp (nothing is on screen that could flash, e.g. before the picture exists). */
    jump(value) {
      from = to = value;
      start = -Infinity;
      pending = null;
      dir = 0;
    },
    /** Apply what may be applied at `now`; returns the value to show. */
    update(now) {
      if (pending) {
        const d = Math.sign(pending.value - valueAt(now));
        if (d === 0) {
          from = to = pending.value;
          start = now;
          pending = null;
        } else {
          const turn = d !== dir;
          const gate = turnAt + minTurnMs;
          if (!turn || now >= gate) {
            // the ramp runs from the moment of the request (or from the moment it was allowed)
            const s = Math.min(now, turn ? Math.max(pending.at, gate) : pending.at);
            from = valueAt(s);
            to = pending.value;
            start = s;
            pending = null;
            if (turn) {
              dir = d;
              turnAt = now;
            }
          }
        }
      }
      return valueAt(now);
    },
    /** Whether a ramp is running at time t. */
    moving(t) {
      return from !== to && t < start + rampMs;
    },
    /** When update() will start the request that waits (Infinity: nothing waits). */
    due(t) {
      if (!pending) return Infinity;
      const d = Math.sign(pending.value - valueAt(t));
      return d === 0 || d === dir ? pending.at : Math.max(pending.at, turnAt + minTurnMs);
    },
  };
}

/**
 * A switch (any value compared with ===) that changes at a limited rate; the latest request wins.
 * @param {any} initial
 * @param {{minIntervalMs?: number}} [o]
 */
export function createSwitch(initial, o = {}) {
  const minIntervalMs = o.minIntervalMs >= 0 ? o.minIntervalMs : SWITCH_MIN_INTERVAL_MS;
  let shown = initial;
  let wanted = initial;
  let changedAt = -Infinity;
  return {
    /** The state on screen. */
    get value() {
      return shown;
    },
    /** The state that was asked for. */
    get target() {
      return wanted;
    },
    request(value) {
      wanted = value;
    },
    jump(value) {
      shown = wanted = value;
    },
    /** Apply what may be applied at `now`; returns the state to show. */
    update(now) {
      if (wanted !== shown && now >= changedAt + minIntervalMs) {
        shown = wanted;
        changedAt = now;
      }
      return shown;
    },
    /** When update() will show the request that waits (Infinity: nothing waits). */
    due() {
      return wanted === shown ? Infinity : changedAt + minIntervalMs;
    },
  };
}

/**
 * The picture controls of the page together: faders and switches by name.
 *
 *   const picture = createPictureLimiter({ faders: { exposureEV: 0 }, switches: { strip: false } });
 *   picture.request("exposureEV", 1.5, now);       // from a control
 *   const r = picture.update(now);                 // from the main loop, and right after a request
 *   r.changed   { name: value } of what differs from the last update(), or null
 *   r.settled   false while a fader is on its way (draw every frame)
 *   r.wakeMs    milliseconds until a request that waits can be shown (Infinity: none waits)
 *
 * @param {{faders?: Object<string, number>, switches?: Object<string, any>}} initial
 * @param {{rampMs?: number, minTurnMs?: number, minIntervalMs?: number}} [o]
 */
export function createPictureLimiter(initial, o = {}) {
  const faders = new Map();
  const switches = new Map();
  const shown = {};
  for (const [name, value] of Object.entries((initial && initial.faders) || {})) {
    faders.set(name, createSlew(value, o));
    shown[name] = value;
  }
  for (const [name, value] of Object.entries((initial && initial.switches) || {})) {
    switches.set(name, createSwitch(value, o));
    shown[name] = value;
  }
  const control = (name) => faders.get(name) || switches.get(name) || null;

  return {
    has: (name) => control(name) !== null,
    /** Ask for a value. Returns false for a name that is not a control of the picture. */
    request(name, value, now) {
      const c = control(name);
      if (!c) return false;
      c.request(value, now);
      return true;
    },
    /** Put a value in place at once; the next update() reports it as changed. */
    jump(name, value) {
      const c = control(name);
      if (!c) return false;
      c.jump(value);
      return true;
    },
    /** What was asked for. */
    target(name) {
      const c = control(name);
      return c ? c.target : undefined;
    },
    /** What the last update() gave: the state on screen. */
    shown(name) {
      return shown[name];
    },
    /** All states as of the last update(). */
    values() {
      return { ...shown };
    },
    update(now) {
      let changed = null;
      let settled = true;
      let due = Infinity;
      const note = (name, v) => {
        if (v === shown[name]) return;
        shown[name] = v;
        (changed || (changed = {}))[name] = v;
      };
      for (const [name, f] of faders) {
        note(name, f.update(now));
        if (f.moving(now)) settled = false;
        due = Math.min(due, f.due(now));
      }
      for (const [name, s] of switches) {
        note(name, s.update(now));
        due = Math.min(due, s.due());
      }
      return { changed, settled, wakeMs: due === Infinity ? Infinity : Math.max(0, due - now) };
    },
  };
}
