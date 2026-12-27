/**
 * Board layout tables used by the simulation.
 *
 * This is a port of the parts of pipeline/common/layout.py that the runtime needs: the emitter ids and the
 * seven-segment tables of the LED digits. The Python file is the reference; app/tests/sim.test.mjs parses it
 * and fails when the two disagree. Pure data and pure functions, no DOM.
 */

/** Number of LED digits: days tens, days ones, hours tens, hours ones, minutes tens, ..., seconds ones. */
export const N_DIGITS = 8;

/** The 13 independently driven LED groups of one digit: seven segments and six junction LEDs. */
export const LED_GROUPS = Object.freeze(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'tl', 'tr', 'ml', 'mr', 'bl', 'br']);

/** (col, row) of each LED in a group; col 0..3, row 0..6. */
export const GROUP_DOTS = Object.freeze({
  a: [[1, 0], [2, 0]], g: [[1, 3], [2, 3]], d: [[1, 6], [2, 6]],
  f: [[0, 1], [0, 2]], e: [[0, 4], [0, 5]], b: [[3, 1], [3, 2]], c: [[3, 4], [3, 5]],
  tl: [[0, 0]], tr: [[3, 0]], ml: [[0, 3]], mr: [[3, 3]], bl: [[0, 6]], br: [[3, 6]],
});

/** Lit segments of each numeral. */
export const SEGMENTS = Object.freeze({
  0: 'abcdef', 1: 'bc', 2: 'abged', 3: 'abgcd', 4: 'fgbc', 5: 'afgcd', 6: 'afgedc', 7: 'abc',
  8: 'abcdefg', 9: 'abcdfg',
});

/** A junction LED is lit when ANY of its adjacent segments is lit. */
export const JUNCTIONS = Object.freeze({ tl: 'af', tr: 'ab', ml: 'feg', mr: 'bcg', bl: 'ed', br: 'cd' });

/** DEFCON number panels, left to right on the board. */
export const LEVELS = Object.freeze([5, 4, 3, 2, 1]);

/** Indicator lamps (emitter id = "lamp." + name). */
export const LAMPS = Object.freeze(['days.red', 'days.green', 'days.blue', 'seconds.red']);

/** Number of LEDs in each group, in LED_GROUPS order. */
export const LEDS_PER_GROUP = Object.freeze(LED_GROUPS.map((g) => GROUP_DOTS[g].length));

/** LEDs of one digit (20) and of the whole display (160). */
export const LEDS_PER_DIGIT = LEDS_PER_GROUP.reduce((s, n) => s + n, 0);
export const TOTAL_LEDS = N_DIGITS * LEDS_PER_DIGIT;

/** True when LED group `group` is lit while the digit shows `numeral` (0..9). */
export function groupIsLit(group, numeral) {
  const segs = SEGMENTS[numeral];
  if (segs === undefined) return false;
  const adjacent = JUNCTIONS[group];
  if (adjacent === undefined) return segs.includes(group);
  for (const s of adjacent) if (segs.includes(s)) return true;
  return false;
}

/** Names of the LED groups lit for a numeral, in LED_GROUPS order. */
export function litGroups(numeral) {
  return LED_GROUPS.filter((g) => groupIsLit(g, numeral));
}

/** Bit i is set when LED_GROUPS[i] is lit for the numeral (index 0..9). */
export const NUMERAL_MASK = Object.freeze(
  Array.from({ length: 10 }, (_, n) => LED_GROUPS.reduce((m, g, i) => (groupIsLit(g, n) ? m | (1 << i) : m), 0)),
);

/** Number of lit LEDs for each numeral (index 0..9). */
export const NUMERAL_LED_COUNT = Object.freeze(
  Array.from({ length: 10 }, (_, n) => LED_GROUPS.reduce((c, g, i) => (groupIsLit(g, n) ? c + LEDS_PER_GROUP[i] : c), 0)),
);

/** All emitter ids of the device, in the order of layout.emitter_ids() / the plate manifest. */
export function emitterIds() {
  const ids = ['room.key', 'room.fill'];
  for (let k = 0; k < N_DIGITS; k++) for (const g of LED_GROUPS) ids.push(`led.${k}.${g}`);
  for (const n of LEVELS) ids.push(`level.${n}`);
  ids.push('sign', 'label');
  for (const n of LAMPS) ids.push(`lamp.${n}`);
  return ids;
}
