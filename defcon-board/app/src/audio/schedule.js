/**
 * Pure parts of the audio engine: which sound an event makes, at which instant of the audio clock it has to
 * start, and the random variation of every single sound. No Web Audio and no DOM in this file, so all of it is
 * tested under Node (app/tests/audio.test.mjs).
 *
 * Time mapping. Simulation events carry exact times on the caller's clock (epoch milliseconds), the sound has
 * to be started on the clock of the AudioContext (seconds). Every handle(events, now) call is one simultaneous
 * reading of both clocks. A single reading is not exact: AudioContext.currentTime advances in steps of one
 * audio callback (3 ms to 40 ms depending on the device), so it is late by a varying amount. The largest
 * difference "context time - wall time" seen over the last few seconds is the reading taken right after a step
 * and therefore the true offset; createClockMap() keeps that. A sound is then started at
 *
 *     context time of its event + LOOKAHEAD_S
 *
 * The constant look-ahead is what makes the timing exact: an event is always reported a little after it
 * happened (at the next animation frame or timer wake-up), and as long as that delay is shorter than the
 * look-ahead the start can still be scheduled sample-accurately. Sounds therefore keep their true spacing (the
 * 12 ms between a relay dropping out and the next one pulling in, the second between two ticks) whatever the
 * frame timing is. Events reported later than the look-ahead start at once; a relay sound that follows
 * another one closely is then placed relative to that one, so the pair still keeps its distance when both
 * are late.
 *
 * 40 ms covers a frame of a 30 Hz display loop (33 ms) plus the uncertainty of a single clock reading. With
 * the 6 ms of the limiter and the latency of the audio device a click is heard about 80 ms after its event,
 * the same order as the display latency of the picture.
 *
 * A page at rest. While nothing moves the page wakes up once a second, so there is one reading per second,
 * and with a countdown running every reading comes at nearly the same instant after a second boundary. Two
 * things follow. (1) Readings are kept longer when they are rare (the newest CLOCK_MIN_READINGS of them, up to
 * CLOCK_MAX_WINDOW_MS), otherwise the estimate would be the largest of three readings and change with every
 * one of them. (2) When the audio callback period divides a second (10 ms, 20 ms, 40 ms are common), all
 * readings fall on the same spot of the staircase, the estimate is low by an unknown constant, and it jumps by
 * up to one callback when the slow drift between the two clocks carries that spot over a step. For a click
 * that is of no consequence (it is early by less than the look-ahead). For the tick it would be one second
 * that is too long or too short by up to a callback, and from about 25 ms on (2.5 % of the beat) a practised
 * ear picks that out of an even beat. The tick train therefore follows a change of the estimate by at most
 * TICK_SLEW (1 ms per second: a twenty-fifth of that, and ten times the drift of real clocks), and only a
 * change above TICK_RELOCK_S, which means that a clock was set or stood still, moves it at once.
 */

/** Constant delay between an event and the start of its sound, seconds. */
export const LOOKAHEAD_S = 0.04;
/** A tick reported later than this is not played at all: a late tick is worse than a missing one. */
export const TICK_MAX_AGE_MS = 120;
/** A relay event reported later than this is not played (the tab was asleep; nobody connects it to the click). */
export const RELAY_MAX_AGE_MS = 2000;
/** A relay event this close after the previous one keeps its exact distance to it, even when both are late. */
export const ANCHOR_WINDOW_MS = 100;
/** Readings of the two clocks older than this are forgotten ... */
export const CLOCK_WINDOW_MS = 2500;
/** ... except the newest ones while there are fewer than this many (a page at rest reports once a second) ... */
export const CLOCK_MIN_READINGS = 24;
/** ... and those only up to this age: the two clocks drift apart by up to 0.1 ms per second. */
export const CLOCK_MAX_WINDOW_MS = 30000;
/** Largest change of the tick train against the countdown, seconds of audio clock per second of countdown. */
export const TICK_SLEW = 0.001;
/** A change of the clock estimate above this is not smoothed: the next tick is placed by the new estimate. */
export const TICK_RELOCK_S = 0.06;
/** A reading that differs by more than this from the current estimate means the clocks were stopped or set. */
export const CLOCK_JUMP_S = 0.12;
/** Event times further than this from `now` are not on the caller's clock at all; such events play at once. */
export const CLOCK_MISMATCH_MS = 3600e3;
/** Per-event variation (spec section 8): playback rate 1 +- PITCH_SPREAD, level +- LEVEL_SPREAD_DB. */
export const PITCH_SPREAD = 0.02;
export const LEVEL_SPREAD_DB = 1.5;

const finite = (v) => typeof v === 'number' && Number.isFinite(v);

/**
 * Sound of a simulation event, or null when the event is silent.
 *   { type: 'relay', action: 'break' } -> 'relayOff'   the relay of the old panel drops out
 *   { type: 'relay', action: 'make' }  -> 'relayOn'    the relay of the new panel pulls in
 *   { type: 'tick' }                   -> 'tick'
 */
export function soundOfEvent(event) {
  if (!event || typeof event !== 'object') return null;
  if (event.type === 'relay') return event.action === 'break' ? 'relayOff' : 'relayOn';
  if (event.type === 'tick') return 'tick';
  return null;
}

/** Name of the setting (and of the mixer bus) a sound belongs to. */
export function busOfSound(sound) {
  return sound === 'relayOn' || sound === 'relayOff' ? 'relay' : sound;
}

/**
 * Relation between the caller's clock (milliseconds) and the clock of the audio context (seconds), estimated
 * from simultaneous readings of both (see the head of this file).
 */
export function createClockMap({
  windowMs = CLOCK_WINDOW_MS, jumpS = CLOCK_JUMP_S, minReadings = CLOCK_MIN_READINGS, maxWindowMs = CLOCK_MAX_WINDOW_MS,
} = {}) {
  const keep = finite(minReadings) && minReadings >= 1 ? Math.floor(minReadings) : 1;
  const longest = finite(maxWindowMs) && maxWindowMs > windowMs ? maxWindowMs : windowMs;
  let ref = 0; // wall-clock origin, so that the numbers stay small and exact
  let readings = []; // { now, d } with d = contextTime - (now - ref) / 1000
  let estimate = NaN;

  function reset() {
    readings = [];
    estimate = NaN;
  }

  /**
   * Add one reading; returns the context time that belongs to `nowMs` (never less than `contextTime`).
   * Readings that are not finite numbers are ignored and `contextTime` is returned.
   */
  function observe(nowMs, contextTime) {
    if (!finite(nowMs) || !finite(contextTime)) return contextTime;
    let d = contextTime - (nowMs - ref) / 1000;
    const last = readings.length ? readings[readings.length - 1] : null;
    if (!last || nowMs < last.now || Math.abs(d - estimate) > jumpS) {
      // first reading, the wall clock went backwards, or one of the clocks stood still: start again
      readings = [];
      ref = nowMs;
      d = contextTime;
    } else {
      // forget what is old: everything beyond the longest window, and beyond the short one whatever the
      // newest `keep` readings can spare
      while (readings.length && (readings[0].now < nowMs - longest
        || (readings.length >= keep && readings[0].now < nowMs - windowMs))) readings.shift();
    }
    // keep the list short: a reading that is not a new maximum and comes within 10 ms of the last one adds nothing
    const newest = readings.length ? readings[readings.length - 1] : null;
    if (!newest || nowMs - newest.now >= 10 || d > estimate || !(estimate === estimate)) readings.push({ now: nowMs, d });
    estimate = -Infinity;
    for (const r of readings) if (r.d > estimate) estimate = r.d;
    if (d > estimate) estimate = d;
    return (nowMs - ref) / 1000 + estimate;
  }

  /** Context time of an instant of the caller's clock; NaN before the first reading. */
  function toContextTime(timeMs) {
    return (timeMs - ref) / 1000 + estimate;
  }

  return { observe, toContextTime, reset, get size() { return readings.length; } };
}

/**
 * Turns batches of simulation events into start times on the audio clock.
 *
 *   const scheduler = createScheduler();
 *   const plan = scheduler.plan(events, now, context.currentTime);
 *   // plan: [{ sound, bus, when, late, age, event } | { sound, bus, drop: 'stale', age, event }]
 *
 * `when` is the context time at which the event itself (the switching instant) has to sound; `late` (seconds)
 * is greater than 0 when that could not be met and the sound starts at once instead.
 */
export function createScheduler({ lookahead = LOOKAHEAD_S, clock = createClockMap() } = {}) {
  const lead = finite(lookahead) && lookahead >= 0 ? lookahead : LOOKAHEAD_S;
  let anchor = null; // the last relay sound: { time (ms, caller's clock), when (s, audio clock) }
  let beat = null; // the last tick: { time (ms, caller's clock), at (s, audio clock: where its second boundary was put) }

  function reset() {
    clock.reset();
    anchor = null;
    beat = null;
  }

  /**
   * Context time of the second boundary of a tick: the clock estimate, but moving against the previous tick
   * by no more than TICK_SLEW (see "A page at rest" at the head of this file).
   */
  function tickTime(time, estimated) {
    let at = estimated;
    if (beat !== null && time > beat.time) {
      const elapsed = (time - beat.time) / 1000;
      const expected = beat.at + elapsed;
      const change = estimated - expected;
      const most = TICK_SLEW * elapsed;
      if (Math.abs(change) <= TICK_RELOCK_S) at = expected + Math.max(-most, Math.min(most, change));
    }
    beat = { time, at };
    return at;
  }

  /** Feed a reading of the clocks without events (keeps the estimate fresh between sounds). */
  function observe(now, contextTime) {
    clock.observe(now, contextTime);
  }

  function plan(events, now, contextTime) {
    const out = [];
    if (!events || typeof events.length !== 'number' || !finite(contextTime)) return out;
    const nowOk = finite(now);
    const nowOnAudioClock = nowOk ? clock.observe(now, contextTime) : contextTime;
    for (let i = 0; i < events.length; i++) {
      const event = events[i];
      const sound = soundOfEvent(event);
      if (!sound) continue;
      const bus = busOfSound(sound);
      // how long ago the event happened; 0 when that cannot be known
      let time = finite(event.time) ? event.time : NaN;
      let age = nowOk && time === time ? now - time : 0;
      if (Math.abs(age) > CLOCK_MISMATCH_MS) { age = 0; time = NaN; }
      if (age > (sound === 'tick' ? TICK_MAX_AGE_MS : RELAY_MAX_AGE_MS)) {
        out.push({ sound, bus, drop: 'stale', age, event });
        continue;
      }
      let when;
      const anchored = bus === 'relay' && anchor !== null && time === time
        && time >= anchor.time && time - anchor.time <= ANCHOR_WINDOW_MS;
      if (anchored) when = anchor.when + (time - anchor.time) / 1000;
      else if (sound === 'tick' && nowOk && time === time) when = tickTime(time, nowOnAudioClock - age / 1000) + lead;
      else when = nowOnAudioClock - age / 1000 + lead;
      let late = 0;
      if (when < contextTime) { late = contextTime - when; when = contextTime; }
      if (bus === 'relay') anchor = time === time ? { time, when } : null;
      out.push({ sound, bus, when, late, age, event });
    }
    return out;
  }

  return { plan, observe, reset, lookahead: lead };
}

/**
 * Index of the take to play: a random one of `available` (indices of the takes that are loaded), but not
 * `last` (the take played before) when there is a choice. Returns -1 when nothing is available.
 */
export function pickTake(available, last, random = Math.random) {
  const n = available ? available.length : 0;
  if (n === 0) return -1;
  if (n === 1) return available[0];
  const lastPos = available.indexOf(last);
  if (lastPos < 0) return available[Math.min(n - 1, Math.floor(unit(random) * n))];
  // choose among the n - 1 others
  const pos = Math.min(n - 2, Math.floor(unit(random) * (n - 1)));
  return available[pos >= lastPos ? pos + 1 : pos];
}

/** Random variation of one sound: playback rate within 1 +- PITCH_SPREAD, level within +- LEVEL_SPREAD_DB. */
export function variation(random = Math.random) {
  const rate = 1 + (2 * unit(random) - 1) * PITCH_SPREAD;
  const gainDb = (2 * unit(random) - 1) * LEVEL_SPREAD_DB;
  return { rate, gainDb, gain: Math.pow(10, gainDb / 20) };
}

/** A number in [0, 1) from a random source that may misbehave. */
function unit(random) {
  let v;
  try { v = random(); } catch { v = 0.5; }
  if (!(v >= 0 && v < 1)) v = v >= 1 ? 1 - Number.EPSILON : 0.5;
  return v;
}
