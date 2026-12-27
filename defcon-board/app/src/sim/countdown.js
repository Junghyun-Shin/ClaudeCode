/**
 * Countdown arithmetic (docs/RUNTIME_SPEC.md section 7). Pure functions, no clock access.
 *
 *   R = ceil(max(0, target - now) / 1000), capped at 99 d 23 h 59 m 59 s
 *   days = floor(R / 86400), then hours, minutes, seconds; every field is shown with two digits.
 */

export const MS_PER_SECOND = 1000;
export const SECONDS_PER_DAY = 86400;

/** Largest value the display can show: 99 d 23 h 59 m 59 s. */
export const MAX_REMAINING_SECONDS = 99 * SECONDS_PER_DAY + 23 * 3600 + 59 * 60 + 59;

/** First-run countdown: 3 d 00 h 22 m 34 s. */
export const DEFAULT_DURATION_MS = (3 * SECONDS_PER_DAY + 0 * 3600 + 22 * 60 + 34) * MS_PER_SECOND;

/** Whole seconds shown for a remaining time in milliseconds (NaN and negative values count as 0). */
export function remainingSeconds(remainingMs) {
  if (!(remainingMs > 0)) return 0;
  const r = Math.ceil(remainingMs / MS_PER_SECOND);
  return r > MAX_REMAINING_SECONDS ? MAX_REMAINING_SECONDS : r;
}

/** Split whole seconds into the four display fields. */
export function fieldsOf(seconds) {
  const r = seconds > 0 ? Math.min(Math.floor(seconds), MAX_REMAINING_SECONDS) : 0;
  return {
    days: Math.floor(r / SECONDS_PER_DAY),
    hours: Math.floor((r % SECONDS_PER_DAY) / 3600),
    minutes: Math.floor((r % 3600) / 60),
    seconds: r % 60,
  };
}

/**
 * The eight numerals of the display for whole seconds `seconds`:
 * [days tens, days ones, hours tens, hours ones, minutes tens, minutes ones, seconds tens, seconds ones].
 */
export function digitsOf(seconds, out = new Array(8)) {
  const f = fieldsOf(seconds);
  out[0] = Math.floor(f.days / 10); out[1] = f.days % 10;
  out[2] = Math.floor(f.hours / 10); out[3] = f.hours % 10;
  out[4] = Math.floor(f.minutes / 10); out[5] = f.minutes % 10;
  out[6] = Math.floor(f.seconds / 10); out[7] = f.seconds % 10;
  return out;
}

const view64 = new DataView(new ArrayBuffer(8));

/** Largest double below a positive finite double. */
function nextDown(x) {
  view64.setFloat64(0, x);
  let hi = view64.getUint32(0);
  let lo = view64.getUint32(4);
  if (lo === 0) { lo = 0xffffffff; hi -= 1; } else lo -= 1;
  view64.setUint32(0, hi);
  view64.setUint32(4, lo);
  return view64.getFloat64(0);
}

/**
 * a + b rounded toward minus infinity (for a > 0, 0 <= b <= a).
 *
 * A target computed as "now + duration" must never lie after the exact sum: otherwise a duration of exactly
 * n seconds, read back at the same instant through a clock with a fractional part, would show n + 1 for one
 * frame. With integer milliseconds the sum is exact and this is a plain addition.
 */
export function addDown(a, b) {
  const t = a + b;
  return t > 0 && t - a > b ? nextDown(t) : t;
}
