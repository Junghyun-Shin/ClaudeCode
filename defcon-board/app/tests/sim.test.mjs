// T2 (docs/RUNTIME_SPEC.md section 10): device simulation.
//
//   node app/tests/sim.test.mjs
//
// Runs under plain Node, no dependencies. Prints TAP (app/tools/run_tests.mjs turns it into a table) and exits
// non-zero when a check fails.
// Covers: port of layout.py, segment/junction mapping for 0..9, countdown arithmetic at boundaries, supply sag,
// the filament model (steady state, monotonic rise, rise/fall times, colour while cooling, fixed 1 ms step,
// catch-up rule), level change sequencing (break before make), hold/resume, persistence, room-light ramps,
// the sign backlight setting, indicator lamps, the flash limit, the timing of the seconds after an edit and
// after a pause (phase sweeps), nextWake/settled, determinism and robustness against bad input.
//
// Two kinds of cases: the device logic is tested with the emitter ids of pipeline/common/layout.py and explicit
// defaults (independent of any plate); the "plate:" cases run against whatever plate is installed in
// app/plates/ and take everything from its manifest.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import { suite } from './lib/harness.mjs';
import { pythonAvailable, pythonPath } from './lib/python.mjs';
import * as S from '../src/sim/index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const T0 = 1_800_000_000_000; // an arbitrary epoch time, ms

// ---------------------------------------------------------------------------------------------------------
// cases: registered with test(), run in order by the shared harness (lib/harness.mjs, TAP 13)
// ---------------------------------------------------------------------------------------------------------
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
let current = null; // the context of the case that is running
/** A measured value or a remark for the report of the running case. */
function note(text) { current.numbers(String(text)); }
/** The running case cannot be checked here; it is reported as skipped, not as passed. */
function skip(reason) { current.skip(reason); }

async function run() {
  const t = suite('T2 sim');
  for (const { name, fn } of tests) {
    await t.test(name, async (c) => {
      current = c;
      await fn();
    });
  }
  await t.done();
}

// ---------------------------------------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------------------------------------
/** The emitters of the device as pipeline/common/layout.py lists them, with plain defaults (no sign entry). */
const DEVICE_IDS = S.emitterIds();
const DEVICE_DEFAULTS = Object.freeze({ 'room.key': 1, 'room.fill': 1 });

/**
 * The installed plate: the tier named by DEFCON_TEST_TIER, else "1k", else the smallest tier of
 * app/plates/index.json. null when no plate is installed (the "plate:" cases are then skipped).
 */
function loadPlate() {
  try {
    const dir = path.join(ROOT, 'app', 'plates');
    const index = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'));
    const tiers = index.tiers.slice().sort((a, b) => a.width * a.height - b.width * b.height);
    const wanted = process.env.DEFCON_TEST_TIER || '1k';
    const entry = tiers.find((t) => t.tier === wanted) || tiers[0];
    const manifestPath = path.join(dir, entry.path);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    return { tier: entry.tier, manifestPath, manifest, ids: manifest.emitters.map((e) => e.id), defaults: manifest.defaults || {} };
  } catch {
    return null;
  }
}
const PLATE = loadPlate();

function newSim(extra = {}) {
  return S.createSim({ emitterIds: DEVICE_IDS, defaults: DEVICE_DEFAULTS, now: T0, ...extra });
}

/** A simulation of the installed plate: ids and defaults straight from its manifest. */
function plateSim(extra = {}) {
  return S.createSim({ emitterIds: PLATE.ids, defaults: PLATE.defaults, now: T0, ...extra });
}

/** A manifest weight (number or [r, g, b]) as a triple. */
const triple = (v) => (Array.isArray(v) ? [v[0], v[1], v[2]] : [v, v, v]);

/** Run a Python snippet with the pipeline on its path; null when Python is not available. */
function python(code, args = []) {
  if (!pythonAvailable()) return null;
  const r = spawnSync(pythonPath(), ['-c', `import sys\nsys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'pipeline'))})\n${code}`, ...args], { encoding: 'utf8' });
  if (r.status !== 0) return { error: String(r.stderr).trim().split('\n').pop() };
  return { out: r.stdout };
}

/** Seeded PRNG (mulberry32) so that the fuzz tests are reproducible. */
function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function litLeds(weights) {
  const lit = [];
  for (const [id, w] of weights) if (id.startsWith('led.') && (w[0] > 0 || w[1] > 0 || w[2] > 0)) lit.push(id);
  return lit;
}

/** Numerals shown by the LED weights, decoded independently from the lit groups. */
function shownDigits(weights, table) {
  const out = [];
  for (let k = 0; k < 8; k++) {
    const lit = S.LED_GROUPS.filter((g) => weights.get(`led.${k}.${g}`)[0] > 0).join(',');
    const n = table.findIndex((groups) => groups.join(',') === lit);
    out.push(n);
  }
  return out;
}

/** Parse the reference tables out of pipeline/common/layout.py (the Python file is the contract). */
function parseLayoutPy() {
  const src = fs.readFileSync(path.join(ROOT, 'pipeline', 'common', 'layout.py'), 'utf8');
  const grab = (re) => {
    const m = re.exec(src);
    assert.ok(m, `layout.py: pattern ${re} not found`);
    return m[1];
  };
  const pyJson = (text) => JSON.parse(text.replace(/#.*$/gm, '').replace(/\(/g, '[').replace(/\)/g, ']').replace(/,\s*([}\]])/g, '$1'));
  const segments = {};
  for (const m of grab(/^SEGMENTS\s*=\s*\{([\s\S]*?)\}/m).matchAll(/(\d+)\s*:\s*"([a-g]+)"/g)) segments[m[1]] = m[2];
  return {
    N_DIGITS: Number(grab(/^N_DIGITS\s*=\s*(\d+)/m)),
    LED_GROUPS: pyJson('[' + grab(/^LED_GROUPS\s*=\s*\[([^\]]*)\]/m) + ']'),
    GROUP_DOTS: pyJson('{' + grab(/^GROUP_DOTS\s*=\s*\{([\s\S]*?)\n\}/m) + '}'),
    SEGMENTS: segments,
    JUNCTIONS: pyJson('{' + grab(/^JUNCTIONS\s*=\s*\{([^}]*)\}/m) + '}'),
    LEVELS: pyJson('[' + grab(/^LEVELS\s*=\s*\[([^\]]*)\]/m) + ']'),
    LAMPS: [...grab(/^LAMPS\s*=\s*\{([^}]*)\}/m).matchAll(/"([a-z.]+)"\s*:/g)].map((m) => m[1]),
  };
}

/** Lit groups per numeral, written out by hand from the seven-segment picture (independent of the code). */
const EXPECTED_LIT = [
  /* 0 */ ['a', 'b', 'c', 'd', 'e', 'f', 'tl', 'tr', 'ml', 'mr', 'bl', 'br'],
  /* 1 */ ['b', 'c', 'tr', 'mr', 'br'],
  /* 2 */ ['a', 'b', 'd', 'e', 'g', 'tl', 'tr', 'ml', 'mr', 'bl', 'br'],
  /* 3 */ ['a', 'b', 'c', 'd', 'g', 'tl', 'tr', 'ml', 'mr', 'bl', 'br'],
  /* 4 */ ['b', 'c', 'f', 'g', 'tl', 'tr', 'ml', 'mr', 'br'],
  /* 5 */ ['a', 'c', 'd', 'f', 'g', 'tl', 'tr', 'ml', 'mr', 'bl', 'br'],
  /* 6 */ ['a', 'c', 'd', 'e', 'f', 'g', 'tl', 'tr', 'ml', 'mr', 'bl', 'br'],
  /* 7 */ ['a', 'b', 'c', 'tl', 'tr', 'mr', 'br'],
  /* 8 */ ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'tl', 'tr', 'ml', 'mr', 'bl', 'br'],
  /* 9 */ ['a', 'b', 'c', 'd', 'f', 'g', 'tl', 'tr', 'ml', 'mr', 'bl', 'br'],
];
const EXPECTED_LED_COUNT = [18, 7, 16, 16, 13, 16, 18, 10, 20, 18];

const DAY = 86400, HOUR = 3600, MIN = 60;
const pad2 = (n) => String(n).padStart(2, '0');
const fmt = (v) => `${pad2(v.days)} ${pad2(v.hours)} ${pad2(v.minutes)} ${pad2(v.seconds)}`;

/** Independent 1 ms Euler integration of the filament equation, written straight from the spec text. */
function eulerLamp(theta, u, steps) {
  const thetaAmb = 300 / 2700, tau4 = 5.2 * 0.045, dt = 1e-3;
  const out = [];
  for (let i = 0; i < steps; i++) {
    theta += dt * (u * u * Math.pow(theta, -1.2) - Math.pow(theta, 4) + Math.pow(thetaAmb, 4)) / tau4;
    out.push(theta);
  }
  return out;
}

function planck(theta) {
  const c2 = 1.4388e-2, T0k = 2700;
  return [610e-9, 550e-9, 465e-9].map((l) => {
    const w = (Math.exp(c2 / (l * T0k)) - 1) / (Math.exp(c2 / (l * T0k * theta)) - 1);
    return w < 1e-5 ? 0 : w;
  });
}

/** Rising edges (dark -> lit) of a recorded brightness series; `level` is the "lit" threshold. */
function risingEdges(times, values, level) {
  const out = [];
  for (let i = 1; i < values.length; i++) if (values[i - 1] <= level && values[i] > level) out.push(times[i]);
  return out;
}

/** Largest number of entries of the sorted list `times` inside any window of `windowMs`. */
function maxInWindow(times, windowMs) {
  let best = 0;
  for (let i = 0, j = 0; i < times.length; i++) {
    while (times[i] - times[j] >= windowMs) j++;
    best = Math.max(best, i - j + 1);
  }
  return best;
}

// ---------------------------------------------------------------------------------------------------------
// layout
// ---------------------------------------------------------------------------------------------------------
test('layout tables match pipeline/common/layout.py', () => {
  const py = parseLayoutPy();
  assert.equal(S.N_DIGITS, py.N_DIGITS);
  assert.deepEqual([...S.LED_GROUPS], py.LED_GROUPS);
  assert.deepEqual({ ...S.SEGMENTS }, py.SEGMENTS);
  assert.deepEqual({ ...S.JUNCTIONS }, py.JUNCTIONS);
  assert.deepEqual([...S.LEVELS], py.LEVELS);
  assert.deepEqual([...S.LAMPS], py.LAMPS);
  for (const g of py.LED_GROUPS) {
    assert.deepEqual(S.GROUP_DOTS[g], py.GROUP_DOTS[g], `GROUP_DOTS.${g}`);
  }
  assert.equal(Object.keys(S.GROUP_DOTS).length, py.LED_GROUPS.length);
  // every LED position of the 4 x 7 outline is used exactly once
  const dots = py.LED_GROUPS.flatMap((g) => py.GROUP_DOTS[g].map(([c, r]) => `${c},${r}`));
  assert.equal(new Set(dots).size, dots.length);
  assert.equal(dots.length, 20);
  assert.equal(S.TOTAL_LEDS, 160);
});

test('emitter ids are those of layout.emitter_ids()', () => {
  assert.equal(DEVICE_IDS.length, 2 + 8 * 13 + 5 + 2 + 4); // room, LED groups, levels, sign and label, lamps
  assert.equal(new Set(DEVICE_IDS).size, DEVICE_IDS.length);
  // built from the tables parsed out of layout.py
  const py = parseLayoutPy();
  const want = ['room.key', 'room.fill'];
  for (let k = 0; k < py.N_DIGITS; k++) for (const g of py.LED_GROUPS) want.push(`led.${k}.${g}`);
  for (const n of py.LEVELS) want.push(`level.${n}`);
  want.push('sign', 'label');
  for (const n of py.LAMPS) want.push(`lamp.${n}`);
  assert.deepEqual(DEVICE_IDS, want);
  // and the function itself, when Python is there
  const r = python('import json\nfrom common import layout\nprint(json.dumps(layout.emitter_ids()))');
  if (!r) note('python not available: compared with the tables of layout.py only');
  else if (r.error) note(`python layout.emitter_ids() failed to run (${r.error}): compared with the tables only`);
  else {
    assert.deepEqual(DEVICE_IDS, JSON.parse(r.out));
    note(`${DEVICE_IDS.length} ids equal to python layout.emitter_ids()`);
  }
});

test('plate: the manifest has the emitters the device needs; every emitter gets a weight', () => {
  if (!PLATE) { skip('no plate installed in app/plates'); return; }
  const ids = PLATE.ids;
  assert.equal(new Set(ids).size, ids.length, 'emitter ids are unique');
  const have = new Set(ids);
  const required = DEVICE_IDS.filter((id) => id.startsWith('led.') || id.startsWith('level.'));
  assert.deepEqual(required.filter((id) => !have.has(id)), [], 'LED groups and number panels the simulation drives');
  const unknown = ids.filter((id) => !DEVICE_IDS.includes(id) && !id.startsWith('room.'));
  const absent = DEVICE_IDS.filter((id) => !have.has(id));
  const sim = plateSim();
  const { weights } = sim.advance(T0);
  assert.deepEqual([...weights.keys()], ids, 'one entry per emitter, manifest order');
  for (const [id, w] of weights) {
    assert.ok(Array.isArray(w) && w.length === 3 && w.every((c) => Number.isFinite(c) && c >= 0), id);
  }
  // an emitter the simulation does not know keeps its manifest default
  for (const id of unknown) assert.deepEqual(weights.get(id), triple(PLATE.defaults[id] ?? 0), id);
  // every room light of the manifest follows the room-lights setting
  sim.setSetting('roomLights', 0, T0 + 10);
  const dark = sim.advance(T0 + 10 + S.ROOM_RAMP_MS).weights;
  for (const id of ids.filter((x) => x.startsWith('room.'))) assert.deepEqual(dark.get(id), [0, 0, 0], id);
  note(`tier ${PLATE.tier}: ${ids.length} emitters, ${ids.filter((x) => x.startsWith('room.')).length} room lights`
    + (unknown.length ? `, not driven by the simulation: ${unknown.join(' ')}` : '')
    + (absent.length ? `, not in this plate: ${absent.join(' ')}` : ''));
});

test('segment and junction mapping for 0..9', () => {
  const py = parseLayoutPy();
  for (let n = 0; n <= 9; n++) {
    assert.deepEqual([...S.litGroups(n)].sort(), [...EXPECTED_LIT[n]].sort(), `numeral ${n}`);
    assert.equal(S.NUMERAL_LED_COUNT[n], EXPECTED_LED_COUNT[n], `LED count of ${n}`);
    // the rule itself, evaluated from the tables parsed out of layout.py
    for (const g of py.LED_GROUPS) {
      const segs = py.SEGMENTS[n];
      const want = g.length === 1 ? segs.includes(g) : [...py.JUNCTIONS[g]].some((s) => segs.includes(s));
      assert.equal(S.groupIsLit(g, n), want, `group ${g} of numeral ${n}`);
      assert.equal(Boolean(S.NUMERAL_MASK[n] & (1 << py.LED_GROUPS.indexOf(g))), want);
    }
  }
  // "1" lights b, c, tr, mr, br: a full column of seven LEDs
  const ones = S.litGroups(1).flatMap((g) => S.GROUP_DOTS[g]);
  assert.equal(ones.length, 7);
  assert.ok(ones.every(([c]) => c === 3));
  assert.deepEqual(ones.map(([, r]) => r).sort(), [0, 1, 2, 3, 4, 5, 6]);
  assert.equal(S.groupIsLit('a', 10), false);
});

test('the display lights exactly the groups of the shown numerals', () => {
  // 12 d 34 h is impossible; use 12 d 03 h 45 m 56 s, then 78 d 09 h ...: every numeral appears
  for (const [d, h, m, s] of [[12, 3, 45, 56], [78, 9, 0, 1], [99, 23, 59, 59], [0, 0, 0, 0]]) {
    const sim = newSim();
    const seconds = d * DAY + h * HOUR + m * MIN + s;
    sim.setDuration(seconds * 1000, T0);
    const { weights } = sim.advance(T0);
    const want = [Math.floor(d / 10), d % 10, Math.floor(h / 10), h % 10, Math.floor(m / 10), m % 10, Math.floor(s / 10), s % 10];
    assert.deepEqual(shownDigits(weights, EXPECTED_LIT), want);
    const expectLit = want.flatMap((n, k) => EXPECTED_LIT[n].map((g) => `led.${k}.${g}`)).sort();
    assert.deepEqual(litLeds(weights).sort(), expectLit);
  }
});

// ---------------------------------------------------------------------------------------------------------
// countdown
// ---------------------------------------------------------------------------------------------------------
test('countdown arithmetic at boundaries (ceil, fields, cap)', () => {
  const cases = [
    [0, '00 00 00 00'], [-5, '00 00 00 00'], [0.001, '00 00 00 01'], [1, '00 00 00 01'], [999, '00 00 00 01'],
    [1000, '00 00 00 01'], [1000.001, '00 00 00 02'], [1001, '00 00 00 02'], [59000, '00 00 00 59'],
    [59001, '00 00 01 00'], [60000, '00 00 01 00'], [60001, '00 00 01 01'], [3599000, '00 00 59 59'],
    [3599001, '00 01 00 00'], [3600000, '00 01 00 00'], [3600001, '00 01 00 01'],
    [86399000, '00 23 59 59'], [86399001, '01 00 00 00'], [86400000, '01 00 00 00'], [86400001, '01 00 00 01'],
    [(9 * DAY + 23 * HOUR + 59 * MIN + 59) * 1000, '09 23 59 59'], [(9 * DAY + 23 * HOUR + 59 * MIN + 59) * 1000 + 1, '10 00 00 00'],
    [S.MAX_REMAINING_SECONDS * 1000, '99 23 59 59'], [S.MAX_REMAINING_SECONDS * 1000 + 1, '99 23 59 59'],
    [1e15, '99 23 59 59'], [Infinity, '99 23 59 59'], [NaN, '00 00 00 00'],
  ];
  for (const [ms, want] of cases) {
    assert.equal(fmt(S.fieldsOf(S.remainingSeconds(ms))), want, `remaining ${ms} ms`);
  }
  assert.equal(S.MAX_REMAINING_SECONDS, 99 * DAY + 23 * HOUR + 59 * MIN + 59);
  assert.deepEqual(S.digitsOf(S.MAX_REMAINING_SECONDS), [9, 9, 2, 3, 5, 9, 5, 9]);
  assert.deepEqual(S.digitsOf(0), [0, 0, 0, 0, 0, 0, 0, 0]);
});

test('first run: 3 d 00 h 22 m 34 s from first load, running, DEFCON 3', () => {
  const sim = newSim();
  assert.equal(S.DEFAULT_DURATION_MS, (3 * DAY + 22 * MIN + 34) * 1000);
  assert.equal(fmt(sim.view(T0)), '03 00 22 34');
  assert.equal(sim.view(T0).running, true);
  assert.equal(sim.view(T0).expired, false);
  assert.equal(sim.view(T0).level, 3);
  assert.deepEqual(sim.snapshot(), { targetEpochMs: T0 + S.DEFAULT_DURATION_MS, running: true, heldRemainingMs: null, level: 3 });
  // the second changes exactly at the boundary, not before
  assert.equal(fmt(sim.view(T0 + 1)), '03 00 22 34');
  assert.equal(fmt(sim.view(T0 + 999.999)), '03 00 22 34');
  assert.equal(fmt(sim.view(T0 + 1000)), '03 00 22 33');
  assert.equal(fmt(sim.view(T0 + 34000)), '03 00 22 00');
  assert.equal(fmt(sim.view(T0 + 34001)), '03 00 22 00');
  assert.equal(fmt(sim.view(T0 + 35000)), '03 00 21 59');
  assert.equal(fmt(sim.view(T0 + S.DEFAULT_DURATION_MS - 1)), '00 00 00 01');
  assert.equal(fmt(sim.view(T0 + S.DEFAULT_DURATION_MS)), '00 00 00 00');
  assert.equal(sim.view(T0 + S.DEFAULT_DURATION_MS).expired, true);
  assert.equal(fmt(sim.view(T0 + S.DEFAULT_DURATION_MS + 1e9)), '00 00 00 00');
});

test('first-run weights: 03 00 22 34, DEFCON 3, room lights on, sign backlight and indicators off', () => {
  const sim = newSim();
  const { weights, events, settled } = sim.advance(T0);
  assert.equal(events.length, 0);
  assert.equal(settled, true);
  assert.deepEqual([...weights.keys()], DEVICE_IDS, 'one entry per emitter, in order');
  // independent expectation: sag from the LED counts written out by hand
  const digits = [0, 3, 0, 0, 2, 2, 3, 4];
  const nLit = digits.reduce((s, n) => s + EXPECTED_LED_COUNT[n], 0);
  assert.equal(nLit, 131);
  const sag = 1 - 0.04 * nLit / 160;
  const want = new Map(DEVICE_IDS.map((id) => [id, 0]));
  want.set('room.key', 1).set('room.fill', 1).set('level.3', 1);
  digits.forEach((n, k) => EXPECTED_LIT[n].forEach((g) => want.set(`led.${k}.${g}`, sag)));
  for (const [id, w] of weights) {
    const tol = id === 'level.3' ? 5e-4 : 0; // the energised filament settles 0.003 % above theta = 1
    for (const c of w) assert.ok(Math.abs(c - want.get(id)) <= tol, `${id}: ${w} vs ${want.get(id)}`);
  }
  assert.deepEqual(weights.get('sign'), [0, 0, 0], 'no manifest default for the sign: backlight off');
  note(`131 of 160 LEDs lit, LED weight ${sag}; level.3 = [${weights.get('level.3').map((x) => x.toFixed(6)).join(', ')}]`);
});

test('plate: first-run weights equal the reference state (reference_composite.default_weights)', () => {
  if (!PLATE) { skip('no plate installed in app/plates'); return; }
  const sim = plateSim();
  const { weights, events, settled } = sim.advance(T0);
  assert.equal(events.length, 0);
  assert.equal(settled, true);
  // independent expectation: digits 03 00 22 34, sag from the LED counts, level 3, the manifest defaults
  const digits = [0, 3, 0, 0, 2, 2, 3, 4];
  const sag = 1 - 0.04 * digits.reduce((s, n) => s + EXPECTED_LED_COUNT[n], 0) / 160;
  const want = new Map(PLATE.ids.map((id) => [id, [0, 0, 0]]));
  for (const [id, v] of Object.entries(PLATE.defaults)) if (want.has(id)) want.set(id, triple(v));
  digits.forEach((n, k) => EXPECTED_LIT[n].forEach((g) => want.set(`led.${k}.${g}`, [sag, sag, sag])));
  want.set('level.3', [1, 1, 1]);
  for (const [id, w] of weights) {
    const tol = id === 'level.3' ? 5e-4 : 0;
    for (let c = 0; c < 3; c++) assert.ok(Math.abs(w[c] - want.get(id)[c]) <= tol, `${id}: ${w} vs ${want.get(id)}`);
  }
  // the sign backlight setting starts at the manifest default (0 when the manifest has none)
  const signDefault = Object.hasOwn(PLATE.defaults, 'sign') ? Math.min(1, Math.max(...triple(PLATE.defaults.sign))) : 0;
  assert.equal(sim.settings().sign, signDefault);
  assert.deepEqual(S.defaultSettings(PLATE.defaults), { roomLights: 1, sign: signDefault, indicators: false });
  note(`tier ${PLATE.tier}: manifest defaults ${JSON.stringify(PLATE.defaults)}, sign backlight level ${signDefault}`);

  // cross-check with the Python reference when the toolchain is present
  const r = python('import json\nimport reference_composite as rc\nprint(json.dumps(rc.default_weights(json.load(open(sys.argv[1])))))', [PLATE.manifestPath]);
  if (!r) { note('python not available: cross-check skipped'); return; }
  if (r.error) { note(`python reference failed to run (${r.error}): cross-check skipped`); return; }
  const ref = JSON.parse(r.out);
  let maxErr = 0;
  for (const [id, w] of weights) {
    const v = triple(ref[id] ?? 0);
    for (let c = 0; c < 3; c++) maxErr = Math.max(maxErr, Math.abs(w[c] - v[c]));
  }
  assert.ok(maxErr <= 5e-4, `max difference to the reference weights ${maxErr}`);
  for (const id of Object.keys(ref)) assert.ok(weights.has(id), `reference id ${id} missing`);
  note(`python reference_composite.default_weights: max abs difference ${maxErr.toExponential(2)} (level.3 only)`);
});

test('supply sag: lit weight = 1 - 0.04 * lit / 160', () => {
  for (const [seconds, lit] of [[0, 8 * 18], [(88 * DAY + 8 * HOUR + 8 * MIN + 8), 20 * 4 + 20 + 18 * 3], [(11 * DAY + 11 * HOUR + 11 * MIN + 11), 56]]) {
    const sim = newSim();
    sim.setDuration(seconds * 1000, T0);
    const { weights } = sim.advance(T0);
    const digits = S.digitsOf(seconds);
    const n = digits.reduce((s, d) => s + EXPECTED_LED_COUNT[d], 0);
    assert.equal(n, lit);
    const want = 1 - 0.04 * n / 160;
    for (const id of litLeds(weights)) assert.deepEqual(weights.get(id), [want, want, want]);
    assert.equal(litLeds(weights).length > 0, true);
  }
  // all eights: every LED lit, weight exactly 0.96
  const sim = newSim();
  sim.setDuration((88 * DAY + 8 * HOUR + 8 * MIN + 8) * 1000, T0);
  // hours cannot show 88; build the all-lit case from the cap instead: 8 lit digits need 88 d 08 h 08 m 08 s
  const w = sim.advance(T0).weights;
  assert.ok(Math.abs(w.get('led.0.a')[0] - (1 - 0.04 * (20 * 5 + 18 * 3) / 160)) < 1e-15);
});

test('the display counts down in step with the clock and emits one tick per second', () => {
  const sim = newSim();
  sim.advance(T0);
  const ticks = [];
  for (let t = T0; t <= T0 + 5000; t += 50) {
    const r = sim.advance(t);
    for (const e of r.events) if (e.type === 'tick') ticks.push(e);
    const shown = shownDigits(r.weights, EXPECTED_LIT);
    assert.deepEqual(shown, S.digitsOf(S.remainingSeconds(T0 + S.DEFAULT_DURATION_MS - t)), `t = ${t - T0}`);
  }
  assert.deepEqual(ticks.map((e) => e.time - T0), [1000, 2000, 3000, 4000, 5000]);
  assert.deepEqual(ticks.map((e) => e.remaining), [260553, 260552, 260551, 260550, 260549]);
});

test('reaching zero: display stops at 00 00 00 00, one "expired" event', () => {
  const sim = newSim();
  sim.setDuration(2500, T0);
  const all = [];
  for (let t = T0; t <= T0 + 6000; t += 100) all.push(...sim.advance(t).events);
  assert.deepEqual(all.map((e) => [e.type, e.time - T0]), [['tick', 500], ['tick', 1500], ['tick', 2500], ['expired', 2500]]);
  const v = sim.view(T0 + 6000);
  assert.equal(fmt(v), '00 00 00 00');
  assert.equal(v.expired, true);
  const w = sim.advance(T0 + 6000).weights;
  assert.deepEqual(shownDigits(w, EXPECTED_LIT), [0, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(sim.nextWake(T0 + 6000), S.IDLE_WAKE_MS);
});

test('hold and resume', () => {
  const sim = newSim();
  sim.advance(T0);
  assert.equal(sim.hold(T0 + 2400), true);
  assert.equal(sim.hold(T0 + 2500), false, 'second hold is a no-op');
  let v = sim.view(T0 + 2400);
  assert.equal(v.running, false);
  assert.equal(v.remainingMs, S.DEFAULT_DURATION_MS - 2400);
  assert.equal(fmt(v), '03 00 22 32');
  // an hour later nothing has moved; the only tick reported is the second that passed before the hold
  const r = sim.advance(T0 + 3_600_000);
  assert.deepEqual(r.events, [{ type: 'tick', time: T0 + 2000, remaining: 260552 }]);
  assert.equal(fmt(sim.view(T0 + 3_600_000)), '03 00 22 32');
  assert.equal(sim.advance(T0 + 7_200_000).events.length, 0);
  assert.deepEqual(sim.snapshot(), {
    targetEpochMs: T0 + 7_200_000 + S.DEFAULT_DURATION_MS - 2400, running: false,
    heldRemainingMs: S.DEFAULT_DURATION_MS - 2400, level: 3,
  });
  // resume: the remaining time continues from where it stopped, the target moves by the length of the hold
  assert.equal(sim.resume(T0 + 7_200_000), true);
  assert.equal(sim.resume(T0 + 7_200_001), false, 'second resume is a no-op');
  v = sim.view(T0 + 7_200_000);
  assert.equal(v.running, true);
  assert.equal(v.remainingMs, S.DEFAULT_DURATION_MS - 2400);
  assert.equal(sim.snapshot().targetEpochMs, T0 + 7_200_000 + S.DEFAULT_DURATION_MS - 2400);
  assert.equal(sim.advance(T0 + 7_200_000).events.length, 0, 'resuming does not change the display');
  // the next second boundary comes 600 ms after the resume (2400 ms into the second when held)
  assert.equal(sim.nextWake(T0 + 7_200_000), 600);
  const e = sim.advance(T0 + 7_200_600).events;
  assert.deepEqual(e.map((x) => [x.type, x.time]), [['tick', T0 + 7_200_600]]);
  assert.equal(fmt(sim.view(T0 + 7_200_600)), '03 00 22 31');
});

test('hold/resume with a fractional clock never shows a second too many', () => {
  // exact multiples of a second are the dangerous case: now + duration is rounded by the floating point add
  const rnd = prng(11);
  for (let i = 0; i < 2000; i++) {
    const t = T0 + rnd() * 1e7;
    const seconds = 1 + Math.floor(rnd() * 5000);
    const sim = S.createSim({ now: t });
    sim.hold(t);
    sim.setDuration(seconds * 1000, t);
    assert.equal(sim.view(t).remainingSeconds, seconds);
    const t2 = t + rnd() * 1e5;
    sim.resume(t2);
    assert.equal(sim.view(t2).remainingSeconds, seconds, `resume at ${t2}`);
    const sim2 = S.createSim({ now: t });
    sim2.setDuration(seconds * 1000, t2);
    assert.equal(sim2.view(t2).remainingSeconds, seconds, `setDuration at ${t2}`);
    assert.ok(sim2.snapshot().targetEpochMs <= t2 + seconds * 1000);
  }
});

test('setTarget, setDuration, reset', () => {
  const sim = newSim();
  sim.advance(T0);
  assert.equal(sim.setTarget(T0 + 90_000, T0 + 10), true);
  assert.equal(fmt(sim.view(T0 + 10)), '00 00 01 30');
  let r = sim.advance(T0 + 10);
  assert.equal(r.events.length, 0, 'setting a target is not a tick');
  assert.deepEqual(shownDigits(r.weights, EXPECTED_LIT), [0, 0, 0, 0, 0, 1, 3, 0]);
  assert.equal(sim.setDuration(5 * 60_000, T0 + 500), true);
  assert.equal(sim.snapshot().targetEpochMs, T0 + 500 + 300_000);
  assert.equal(fmt(sim.view(T0 + 500)), '00 00 05 00');
  assert.equal(sim.setTarget(NaN, T0 + 600), false);
  assert.equal(sim.setDuration('soon', T0 + 600), false);
  assert.equal(sim.setDuration(-20, T0 + 600), true);
  assert.equal(sim.view(T0 + 600).expired, true);
  // a target in the past is an expired countdown, not an error
  sim.setTarget(T0 - 5, T0 + 700);
  assert.equal(sim.view(T0 + 700).expired, true);
  // on hold: both setters keep the hold and freeze the new remaining time
  sim.setDuration(60_000, T0 + 800);
  sim.hold(T0 + 900);
  sim.setTarget(T0 + 10_900, T0 + 900);
  assert.equal(sim.view(T0 + 5000).remainingMs, 10_000);
  sim.setDuration(42_000, T0 + 5000);
  assert.equal(sim.view(T0 + 9000).remainingMs, 42_000);
  assert.equal(sim.view(T0 + 9000).running, false);
  // reset: the first-run countdown again, running
  assert.equal(sim.reset(T0 + 10_000), true);
  const v = sim.view(T0 + 10_000);
  assert.equal(fmt(v), '03 00 22 34');
  assert.equal(v.running, true);
  assert.equal(sim.snapshot().targetEpochMs, T0 + 10_000 + S.DEFAULT_DURATION_MS);
  assert.equal(sim.view(T0 + 10_000).level, 3, 'reset does not touch the level');
});

test('snapshot / restore across a reload', () => {
  const a = newSim();
  a.advance(T0);
  a.setLevel(5, T0 + 100);
  a.advance(T0 + 100);
  const snap = JSON.parse(JSON.stringify(a.snapshot()));
  // reload 10 minutes later: the target is absolute, the countdown kept running
  const b = newSim({ state: snap, now: T0 + 600_000 });
  const r = b.advance(T0 + 600_000);
  assert.equal(fmt(b.view(T0 + 600_000)), '03 00 12 34');
  assert.equal(b.view(T0 + 600_000).level, 5);
  assert.equal(r.events.length, 0, 'no relay click and no tick on load');
  assert.equal(r.settled, true);
  assert.ok(r.weights.get('level.5')[1] > 0.999 && r.weights.get('level.3')[1] === 0);
  // held state survives the reload unchanged
  a.hold(T0 + 1000);
  const held = JSON.parse(JSON.stringify(a.snapshot()));
  assert.equal(held.running, false);
  const c = newSim({ state: held, now: T0 + 86_400_000 });
  assert.equal(c.view(T0 + 86_400_000).remainingMs, S.DEFAULT_DURATION_MS - 1000);
  assert.equal(c.view(T0 + 86_400_000).running, false);
  // a target that passed while the page was closed
  const d = newSim({ state: { targetEpochMs: T0 - 1, running: true, heldRemainingMs: null, level: 1 }, now: T0 });
  assert.equal(d.view(T0).expired, true);
  assert.equal(d.view(T0).level, 1);
  // garbage falls back to the first-run state
  for (const bad of [null, 'x', 7, {}, { targetEpochMs: 'tomorrow' }, { targetEpochMs: null, running: true }, { running: false, heldRemainingMs: -3 }, { level: 9 }]) {
    const e = newSim({ state: bad });
    assert.equal(fmt(e.view(T0)), '03 00 22 34', JSON.stringify(bad));
    assert.equal(e.view(T0).level, 3);
  }
});

// ---------------------------------------------------------------------------------------------------------
// filament model
// ---------------------------------------------------------------------------------------------------------
test('lamp: constants and Planck weights', () => {
  assert.equal(S.T0_KELVIN, 2700);
  assert.equal(S.THETA_AMB, 300 / 2700);
  assert.equal(S.TAU4_SECONDS, 5.2 * 0.045);
  assert.equal(S.STEP_MS, 1);
  assert.deepEqual([...S.WAVELENGTHS_M], [610e-9, 550e-9, 465e-9]);
  assert.deepEqual(S.lampWeights(1), [1, 1, 1], 'weight at theta = 1');
  for (const th of [0.2, 0.45, 0.6, 0.8, 0.95, 1.0000293]) {
    const w = S.lampWeights(th);
    const ref = planck(th);
    for (let c = 0; c < 3; c++) assert.ok(Math.abs(w[c] - ref[c]) <= 1e-12 * Math.max(1, ref[c]), `theta ${th} channel ${c}`);
  }
  // weights below 1e-5 are reported as exactly 0
  assert.deepEqual(S.lampWeights(S.THETA_AMB), [0, 0, 0]);
  const w = S.lampWeights(0.45);
  assert.ok(w[0] > 1e-5 && w[2] === 0, `theta 0.45: ${w}`);
  // the linearised time constant around theta = 1 is tau4 / 5.2 = 45 ms
  const slope = (S.thetaRate(1 + 1e-6, true) - S.thetaRate(1 - 1e-6, true)) / 2e-6;
  assert.ok(Math.abs(-1 / slope - 0.045) < 1e-6, `time constant ${-1 / slope}`);
});

test('lamp: steady state', () => {
  // energised: root of theta^-1.2 - theta^4 + theta_amb^4, a hair above 1 because the room radiates back
  const g = (th) => Math.pow(th, -1.2) - th ** 4 + (300 / 2700) ** 4;
  assert.ok(Math.abs(g(S.THETA_ON)) < 1e-15, `residual ${g(S.THETA_ON)}`);
  assert.ok(S.THETA_ON > 1 && S.THETA_ON < 1.0001);
  assert.equal(S.thetaRate(S.THETA_AMB, false), 0, 'a cold lamp stays cold');
  const on = S.lampWeights(S.THETA_ON);
  for (const c of on) assert.ok(Math.abs(c - 1) < 5e-4);
  // integrating for a long time ends exactly there, and at ambient when off
  const bank = S.createLampBank(2, -1, 0);
  bank.setEnergised(0, true);
  for (let t = 100; t <= 5000; t += 100) bank.integrateTo(t);
  assert.equal(bank.theta(0), S.THETA_ON);
  assert.equal(bank.isAtRest(0), true);
  assert.equal(bank.theta(1), S.THETA_AMB);
  bank.setEnergised(0, false);
  for (let t = 5100; t <= 1_200_000; t += 1000) bank.integrateTo(t);
  assert.equal(bank.theta(0), S.THETA_AMB);
  note(`theta_on = ${S.THETA_ON}, weights at rest [${on.map((x) => x.toFixed(6)).join(', ')}]`);
});

test('lamp: fixed 1 ms explicit Euler step, independent of how advance() is called', () => {
  const ref = eulerLamp(300 / 2700, 1, 400);
  for (const stride of [1, 7, 16.6667, 250, 400]) {
    const bank = S.createLampBank(1, -1, 0);
    bank.setEnergised(0, true);
    let checked = 0;
    for (let t = stride; t <= 400.0001; t += stride) {
      bank.integrateTo(t);
      const k = Math.floor(t + 1e-9);
      if (k >= 1 && ref[k - 1] < S.THETA_ON - 1e-6) {
        assert.ok(Math.abs(bank.theta(0) - ref[k - 1]) < 1e-12, `stride ${stride}, t ${t}: ${bank.theta(0)} vs ${ref[k - 1]}`);
        checked++;
      }
    }
    assert.ok(checked > 0);
  }
  // cooling
  const cool = eulerLamp(S.THETA_ON, 0, 900);
  const bank = S.createLampBank(1, 0, 0);
  bank.setEnergised(0, false);
  bank.integrateTo(900);
  assert.ok(Math.abs(bank.theta(0) - cool[899]) < 1e-12);
  // the 1 ms step is fine enough: compare with a 1 microsecond integration
  let fine = 300 / 2700, worst = 0;
  const euler = eulerLamp(300 / 2700, 1, 300);
  for (let ms = 0; ms < 300; ms++) {
    for (let i = 0; i < 1000; i++) fine += 1e-6 * S.thetaRate(fine, true);
    worst = Math.max(worst, Math.abs(euler[ms] - fine));
  }
  assert.ok(worst < 0.03, `Euler error ${worst}`);
  note(`largest difference of theta between the 1 ms and a 1 us integration while heating: ${worst.toFixed(4)}`);
});

test('lamp: monotonic rise, rise and fall times, colour while heating and cooling', () => {
  const sim = newSim();
  sim.advance(T0);
  sim.setLevel(1, T0);
  const tBreak = T0, tMake = T0 + 12;
  let prevOn = [0, 0, 0], prevOff = [Infinity, Infinity, Infinity], prevThetaOn = 0, prevThetaOff = Infinity;
  const mark = { rise10: null, rise50: null, rise90: null, rise99: null, fall50: null, fall10: null, fall1: null, dark: null };
  for (let t = T0; t <= T0 + 1500; t += 1) {
    const { weights } = sim.advance(t);
    const on = weights.get('level.1'), off = weights.get('level.3');
    const dbg = sim.debug();
    // new lamp: temperature and all three weights never decrease, never overshoot the steady state
    assert.ok(dbg.theta[0] >= prevThetaOn, `theta rises (t = ${t - T0})`);
    assert.ok(dbg.theta[0] <= S.THETA_ON);
    for (let c = 0; c < 3; c++) assert.ok(on[c] >= prevOn[c], `weight rises, channel ${c}, t = ${t - T0}`);
    // old lamp: never increases
    assert.ok(dbg.theta[2] <= prevThetaOff);
    for (let c = 0; c < 3; c++) assert.ok(off[c] <= prevOff[c]);
    // colour: a filament below T0 is redder, so red >= green >= blue (strict while visible)
    // (at rest the filament sits 0.003 % above T0, where the order is reversed by 1e-4: not tested)
    for (const [w, theta] of [[on, dbg.theta[0]], [off, dbg.theta[2]]]) {
      if (theta >= 1) continue;
      if (w[2] > 0) assert.ok(w[0] > w[1] && w[1] > w[2], `red > green > blue: ${w}`);
      else assert.ok(w[0] >= w[1] && w[1] >= w[2], `red >= green >= blue: ${w}`);
    }
    if (t < tMake) assert.deepEqual(on, [0, 0, 0], 'dark until the relay makes');
    const g = on[1], f = off[1];
    if (mark.rise10 === null && g >= 0.1) mark.rise10 = t - tMake;
    if (mark.rise50 === null && g >= 0.5) mark.rise50 = t - tMake;
    if (mark.rise90 === null && g >= 0.9) mark.rise90 = t - tMake;
    if (mark.rise99 === null && g >= 0.99) mark.rise99 = t - tMake;
    if (mark.fall50 === null && f <= 0.5) mark.fall50 = t - tBreak;
    if (mark.fall10 === null && f <= 0.1) mark.fall10 = t - tBreak;
    if (mark.fall1 === null && f <= 0.01) mark.fall1 = t - tBreak;
    if (mark.dark === null && off[0] === 0) mark.dark = t - tBreak;
    prevOn = on.slice(); prevOff = off.slice(); prevThetaOn = dbg.theta[0]; prevThetaOff = dbg.theta[2];
  }
  const end = sim.advance(T0 + 1500);
  assert.equal(end.settled, true);
  assert.equal(sim.debug().theta[0], S.THETA_ON);
  assert.deepEqual(end.weights.get('level.3'), [0, 0, 0]);
  // plausible for a small panel lamp: tens to a few hundred milliseconds, the fall quicker than the rise
  assert.ok(mark.rise90 >= 50 && mark.rise90 <= 400, `rise to 90 %: ${mark.rise90} ms`);
  assert.ok(mark.rise90 - mark.rise10 >= 30 && mark.rise90 - mark.rise10 <= 300, `10-90 % rise: ${mark.rise90 - mark.rise10} ms`);
  assert.ok(mark.fall10 >= 20 && mark.fall10 <= 250, `fall to 10 %: ${mark.fall10} ms`);
  assert.ok(mark.fall10 < mark.rise90);
  assert.ok(mark.dark > mark.fall1 && mark.dark < 2000);
  note(`green weight after make: 10 % at ${mark.rise10} ms, 50 % at ${mark.rise50} ms, 90 % at ${mark.rise90} ms, 99 % at ${mark.rise99} ms`);
  note(`green weight after break: 50 % at ${mark.fall50} ms, 10 % at ${mark.fall10} ms, 1 % at ${mark.fall1} ms; all channels 0 after ${mark.dark} ms`);
  // snapshot of the colour while cooling
  const s2 = newSim();
  s2.advance(T0);
  s2.setLevel(2, T0);
  const w = s2.advance(T0 + 40).weights.get('level.3');
  note(`40 ms after break: r ${w[0].toFixed(4)}, g ${w[1].toFixed(4)}, b ${w[2].toFixed(4)} (r/b = ${(w[0] / w[2]).toFixed(2)})`);
  assert.ok(w[0] > w[1] && w[1] > w[2] && w[2] > 0);
});

test('lamp: more than 2 s owed jumps to the steady state', () => {
  const sim = newSim();
  sim.advance(T0);
  sim.setLevel(4, T0 + 10);
  let r = sim.advance(T0 + 10);
  assert.equal(r.settled, false);
  // the tab is hidden in the middle of the transition and comes back 2.5 s later
  r = sim.advance(T0 + 2510);
  assert.deepEqual(r.events.filter((e) => e.type === 'relay').map((e) => [e.action, e.time - T0, e.level]), [['make', 22, 4]]);
  assert.deepEqual(sim.debug().theta, [S.THETA_AMB, S.THETA_AMB, S.THETA_AMB, S.THETA_ON, S.THETA_AMB]);
  assert.equal(r.settled, true);
  // ... while 1.9 s are stepped: the old filament is still warm (dark, but not at ambient)
  const s2 = newSim();
  s2.advance(T0);
  s2.setLevel(4, T0 + 10);
  s2.advance(T0 + 10);
  s2.advance(T0 + 1910);
  const th = s2.debug().theta[2];
  assert.ok(th > 0.3 && th < 0.4, `theta of the old lamp after 1.9 s: ${th}`);
  // a click after a long idle period still gets its full transition (the jump only covers the idle time)
  const s3 = newSim();
  s3.advance(T0);
  s3.hold(T0);
  s3.advance(T0 + 60_000);
  s3.setLevel(1, T0 + 60_000);
  r = s3.advance(T0 + 60_000);
  assert.ok(r.weights.get('level.3')[1] > 0.99, 'old lamp still bright at the instant of the break');
  r = s3.advance(T0 + 60_050);
  const w3 = r.weights.get('level.3')[1], w1 = r.weights.get('level.1')[1];
  assert.ok(w3 > 0.05 && w3 < 0.9 && w1 > 0 && w1 < 0.5, `mid transition: ${w3}, ${w1}`);
});

// ---------------------------------------------------------------------------------------------------------
// DEFCON level
// ---------------------------------------------------------------------------------------------------------
test('level change: break at t0, make at t0 + 12 ms, exactly one lamp energised', () => {
  const sim = newSim();
  assert.deepEqual(sim.debug().energised, [3]);
  sim.advance(T0);
  const t0 = T0 + 4321;
  assert.equal(sim.setLevel(2, t0), true);
  assert.equal(sim.view(t0).level, 2, 'the view shows the selected level at once');
  assert.equal(sim.nextWake(t0), 0, 'a setter leaves work for advance()');
  let r = sim.advance(t0);
  assert.deepEqual(r.events.filter((e) => e.type === 'relay'), [{ type: 'relay', time: t0, action: 'break', level: 3 }]);
  assert.deepEqual(sim.debug().energised, [], 'nothing energised during the gap');
  assert.equal(r.settled, false);
  assert.ok(Math.abs(sim.nextWake(t0) - S.RELAY_GAP_MS) < 1e-9);
  for (const dt of [1, 5, 11, 11.999]) {
    r = sim.advance(t0 + dt);
    assert.equal(r.events.length, 0, `no event at +${dt} ms`);
    assert.deepEqual(sim.debug().energised, []);
    assert.deepEqual(r.weights.get('level.2'), [0, 0, 0]);
    assert.ok(r.weights.get('level.3')[0] > 0);
  }
  r = sim.advance(t0 + 12);
  assert.deepEqual(r.events, [{ type: 'relay', time: t0 + 12, action: 'make', level: 2 }]);
  assert.deepEqual(sim.debug().energised, [2]);
  assert.deepEqual(r.weights.get('level.2'), [0, 0, 0], 'the new filament starts cold');
  r = sim.advance(t0 + 13);
  assert.ok(r.weights.get('level.2')[0] === 0 || r.weights.get('level.2')[0] > 0);
  r = sim.advance(t0 + 60);
  assert.ok(r.weights.get('level.2')[0] > 0, 'glowing 48 ms after make');
  // a late frame still reports both events with their exact times, in order
  const s2 = newSim();
  s2.advance(T0);
  s2.setLevel(5, T0 + 100);
  r = s2.advance(T0 + 140);
  assert.deepEqual(r.events, [
    { type: 'relay', time: T0 + 100, action: 'break', level: 3 },
    { type: 'relay', time: T0 + 112, action: 'make', level: 5 },
  ]);
  // selecting the level that is already on does nothing
  const s3 = newSim();
  s3.advance(T0);
  s3.setLevel(3, T0 + 5);
  r = s3.advance(T0 + 5);
  assert.equal(r.events.length, 0);
  assert.equal(r.settled, true);
  // changing one's mind before advance(): only the last request counts
  s3.setLevel(1, T0 + 10);
  s3.setLevel(4, T0 + 11);
  s3.setLevel(3, T0 + 12);
  assert.equal(s3.advance(T0 + 12).events.length, 0);
  // invalid levels are refused
  for (const bad of [0, 6, 2.5, NaN, null, undefined, 'three', {}]) assert.equal(s3.setLevel(bad, T0 + 20), false, String(bad));
  assert.equal(s3.setLevel('4', T0 + 20), true, 'numeric strings are accepted');
  assert.equal(s3.view(T0 + 20).level, 4);
});

test('level changes are limited to one per 200 ms; the last request wins', () => {
  const sim = newSim();
  sim.advance(T0);
  const events = [];
  const rnd = prng(5);
  let last = 3;
  // hammer the keys: a random level every 5..40 ms for 6 s, frames at ~60 Hz
  let nextKey = T0 + 10;
  for (let t = T0; t <= T0 + 8000; t += 16.667) {
    while (nextKey <= t && nextKey < T0 + 6000) {
      last = 1 + Math.floor(rnd() * 5);
      sim.setLevel(last, nextKey);
      nextKey += 5 + rnd() * 35;
    }
    const r = sim.advance(t);
    events.push(...r.events.filter((e) => e.type === 'relay'));
    assert.ok(sim.debug().energised.length <= 1);
  }
  const breaks = events.filter((e) => e.action === 'break');
  const makes = events.filter((e) => e.action === 'make');
  assert.equal(breaks.length, makes.length);
  assert.ok(breaks.length >= 20, `${breaks.length} changes`);
  for (let i = 0; i < breaks.length; i++) {
    assert.ok(Math.abs(makes[i].time - breaks[i].time - 12) < 1e-6, 'make follows its break by 12 ms');
    if (i) assert.ok(breaks[i].time - breaks[i - 1].time >= S.FLASH_MIN_INTERVAL_MS - 1e-6, `gap ${breaks[i].time - breaks[i - 1].time}`);
    if (i) assert.equal(breaks[i].level, makes[i - 1].level, 'the lamp that breaks is the one made before');
  }
  assert.equal(makes[makes.length - 1].level, last, 'the last request wins');
  assert.deepEqual(sim.debug().energised, [last]);
  assert.equal(sim.view(T0 + 8000).level, last);
  note(`${breaks.length} level changes from ${Math.round(6000 / 22)} key presses in 6 s, smallest gap ${Math.min(...breaks.slice(1).map((b, i) => b.time - breaks[i].time)).toFixed(1)} ms`);
});

// ---------------------------------------------------------------------------------------------------------
// room lights, sign, indicator lamps
// ---------------------------------------------------------------------------------------------------------
test('room lights: default from the manifest, changes ramped linearly over 150 ms', () => {
  const sim = S.createSim({ emitterIds: [...DEVICE_IDS, 'room.accent', 'room.strip'], defaults: { 'room.key': 1, 'room.fill': [0.5, 0.6, 0.7], 'room.strip': 0.25, sign: 1 }, now: T0 });
  let r = sim.advance(T0);
  assert.deepEqual(r.weights.get('room.key'), [1, 1, 1]);
  assert.deepEqual(r.weights.get('room.fill'), [0.5, 0.6, 0.7]);
  assert.deepEqual(r.weights.get('room.strip'), [0.25, 0.25, 0.25], 'any room.* id of the manifest is a room light');
  assert.deepEqual(r.weights.get('room.accent'), [0, 0, 0], 'a room light without a manifest default stays dark');
  assert.deepEqual(r.weights.get('sign'), [1, 1, 1]);
  assert.equal(sim.setSetting('roomLights', 0.2, T0 + 1000), true);
  assert.equal(sim.nextWake(T0 + 1000), 0);
  for (const [dt, want] of [[0, 1], [15, 0.92], [75, 0.6], [149, 1 - 0.8 * 149 / 150], [150, 0.2], [400, 0.2]]) {
    r = sim.advance(T0 + 1000 + dt);
    assert.ok(Math.abs(r.weights.get('room.key')[0] - want) < 1e-12, `+${dt} ms: ${r.weights.get('room.key')[0]} vs ${want}`);
    assert.ok(Math.abs(r.weights.get('room.fill')[2] - 0.7 * want) < 1e-12);
    assert.ok(Math.abs(r.weights.get('room.strip')[1] - 0.25 * want) < 1e-12);
    assert.deepEqual(r.weights.get('sign'), [1, 1, 1], 'the sign backlight does not follow the room lights');
    assert.equal(r.settled, dt >= 150, `settled at +${dt} ms`);
  }
  // a change during a ramp starts a new 150 ms ramp from the current value
  sim.setSetting('roomLights', 1, T0 + 2000);
  sim.advance(T0 + 2000);
  r = sim.advance(T0 + 2075);
  assert.ok(Math.abs(r.weights.get('room.key')[0] - 0.6) < 1e-12);
  sim.setSetting('roomLights', 2, T0 + 2075); // same direction: applied at once
  r = sim.advance(T0 + 2150);
  assert.ok(Math.abs(r.weights.get('room.key')[0] - 1.3) < 1e-12, String(r.weights.get('room.key')[0]));
  r = sim.advance(T0 + 2225);
  assert.deepEqual(r.weights.get('room.key'), [2, 2, 2]);
  // booleans, aliases, clamping, garbage
  assert.equal(sim.setSetting('room-lights', false, T0 + 3000), true);
  assert.equal(sim.settings().roomLights, 0);
  assert.equal(sim.setSetting('Room', true, T0 + 3000), true);
  assert.equal(sim.settings().roomLights, 1);
  assert.equal(sim.setSetting('roomLights', 1e9, T0 + 3000), true);
  assert.equal(sim.settings().roomLights, S.MAX_DIMMER);
  assert.equal(sim.setSetting('roomLights', -4, T0 + 3000), true);
  assert.equal(sim.settings().roomLights, 0);
  assert.equal(sim.setSetting('roomLights', 'bright', T0 + 3000), false);
  assert.equal(sim.setSetting('exposure', 1.5, T0 + 3000), false, 'unknown keys are ignored, not an error');
  assert.equal(sim.setSetting(undefined, 1, T0 + 3000), false);
  assert.equal(sim.setSetting('constructor', 1, T0 + 3000), false);
});

test('room lights: reversals are limited, slider drags are followed at once', () => {
  const sim = newSim();
  sim.advance(T0);
  // toggle the lights every 30 ms for 3 s
  const times = [], values = [];
  let on = true, nextToggle = T0 + 100;
  for (let t = T0; t <= T0 + 4000; t += 8) {
    while (nextToggle <= t && nextToggle < T0 + 3100) {
      on = !on;
      sim.setSetting('roomLights', on ? 1 : 0, nextToggle);
      nextToggle += 30;
    }
    const r = sim.advance(t);
    times.push(t); values.push(r.weights.get('room.key')[0]);
  }
  const turns = [];
  let dir = 0;
  for (let i = 1; i < values.length; i++) {
    const d = Math.sign(values[i] - values[i - 1]);
    if (d !== 0 && d !== dir) { if (dir !== 0) turns.push(times[i - 1]); dir = d; }
  }
  for (let i = 1; i < turns.length; i++) assert.ok(turns[i] - turns[i - 1] >= S.FLASH_MIN_INTERVAL_MS - 8 - 1e-6, `reversals ${turns[i] - turns[i - 1]} ms apart`);
  assert.ok(maxInWindow(turns, 1000) <= 6, `${maxInWindow(turns, 1000)} reversals in one second`);
  assert.equal(values[values.length - 1], on ? 1 : 0, 'ends at the last requested value');
  note(`toggling every 30 ms: ${turns.length} reversals in 3 s, at most ${maxInWindow(turns, 1000)} per second (= ${maxInWindow(turns, 1000) / 2} flashes)`);
  // a monotonic drag (new value every 10 ms) is never held back
  const s2 = newSim();
  s2.advance(T0);
  let worstLag = 0, prev = 1;
  for (let i = 1; i <= 100; i++) {
    const t = T0 + i * 10;
    s2.setSetting('roomLights', 1 - i / 100, t);
    const v = s2.advance(t).weights.get('room.key')[0];
    worstLag = Math.max(worstLag, v - (1 - i / 100));
    assert.ok(v <= prev && v >= 1 - i / 100, `step ${i}: ${v}`);
    if (i > 1) assert.ok(v < prev, 'moves on every frame of the drag');
    prev = v;
  }
  // every change starts a 150 ms ramp, so a drag at 1 unit per second is followed about 0.15 units behind
  assert.ok(worstLag > 0.05 && worstLag < 0.16, `lag ${worstLag}`);
  note(`slider dragged from 1 to 0 in 1 s: output follows on every frame, at most ${worstLag.toFixed(3)} behind`);
  assert.deepEqual(s2.advance(T0 + 1000 + 150).weights.get('room.key'), [0, 0, 0]);
});

test('sign backlight: a level 0..1, default manifest.defaults.sign (0 when absent)', () => {
  // no manifest default: off. The sign is painted and lit by the room; the backlight is an extra.
  const none = newSim();
  assert.equal(none.settings().sign, 0);
  assert.deepEqual(none.advance(T0).weights.get('sign'), [0, 0, 0]);
  assert.deepEqual(S.defaultSettings(DEVICE_DEFAULTS), { roomLights: 1, sign: 0, indicators: false });
  assert.deepEqual(S.defaultSettings(undefined), { roomLights: 1, sign: 0, indicators: false });
  assert.deepEqual(S.createSim({ now: T0 }).advance(T0).weights.get('sign'), [0, 0, 0], 'no defaults at all');
  // a manifest default is the default level, and the weight is the level itself
  for (const d of [0, 0.35, 1]) {
    const sim = newSim({ defaults: { ...DEVICE_DEFAULTS, sign: d } });
    assert.equal(sim.settings().sign, d);
    assert.equal(S.defaultSettings({ sign: d }).sign, d);
    assert.deepEqual(sim.advance(T0).weights.get('sign'), [d, d, d]);
  }
  // a stored setting overrides the manifest default
  const stored = newSim({ defaults: { ...DEVICE_DEFAULTS, sign: 1 }, settings: { sign: 0.25 } });
  assert.equal(stored.settings().sign, 0.25);
  assert.deepEqual(stored.advance(T0).weights.get('sign'), [0.25, 0.25, 0.25]);
  const undef = newSim({ defaults: { ...DEVICE_DEFAULTS, sign: 0.5 }, settings: { sign: undefined, roomLights: null } });
  assert.deepEqual(undef.settings(), { roomLights: 1, sign: 0.5, indicators: false }, 'missing values keep the defaults');
  // the level is clamped to 0..1; booleans, numeric strings and aliases are accepted
  const sim = newSim();
  for (const [key, value, want] of [['sign', 7, 1], ['sign', -3, 0], ['signBacklight', 0.4, 0.4], ['Sign backlight', '0.75', 0.75],
    ['sign_backlight', true, 1], ['sign-backlight', false, 0], ['backlight', 0.5, 0.5]]) {
    assert.equal(sim.setSetting(key, value, T0), true, `${key} = ${value}`);
    assert.equal(sim.settings().sign, want, `${key} = ${value}`);
  }
  assert.equal(S.MAX_SIGN_LEVEL, 1);
  for (const bad of ['bright', NaN, null, undefined, {}, [1]]) assert.equal(sim.setSetting('sign', bad, T0), false, String(bad));
  assert.equal(sim.settings().sign, 0.5, 'a refused value changes nothing');
  // unusual manifests (documented mapping): the default state always reproduces the manifest default
  const hot = newSim({ defaults: { ...DEVICE_DEFAULTS, sign: 2.5 } });
  assert.equal(hot.settings().sign, 1);
  assert.deepEqual(hot.advance(T0).weights.get('sign'), [2.5, 2.5, 2.5]);
  const tinted = newSim({ defaults: { ...DEVICE_DEFAULTS, sign: [0.9, 0.3, 0.1] } });
  assert.equal(tinted.settings().sign, 0.9);
  assert.deepEqual(tinted.advance(T0).weights.get('sign'), [0.9, 0.3, 0.1]);
  tinted.setSetting('sign', 0.45, T0);
  const w = tinted.advance(T0 + S.SIGN_RAMP_MS).weights.get('sign');
  for (const [c, want] of [[0, 0.45], [1, 0.15], [2, 0.05]]) assert.ok(Math.abs(w[c] - want) < 1e-12, `tint kept: ${w}`);
  for (const bad of [-1, 'on', [1, 2], { r: 1 }, NaN]) {
    const sim2 = newSim({ defaults: { ...DEVICE_DEFAULTS, sign: bad } });
    assert.equal(sim2.settings().sign, 0, `manifest default ${JSON.stringify(bad)}`);
    assert.deepEqual(sim2.advance(T0).weights.get('sign'), [0, 0, 0]);
  }
});

test('sign backlight: changes ramped linearly over 150 ms, like the room lights', () => {
  assert.equal(S.SIGN_RAMP_MS, 150);
  assert.equal(S.SIGN_RAMP_MS, S.ROOM_RAMP_MS);
  const sim = newSim();
  let r = sim.advance(T0);
  assert.equal(r.settled, true);
  assert.equal(sim.setSetting('sign', 0.8, T0 + 1000), true);
  assert.equal(sim.nextWake(T0 + 1000), 0, 'a setter leaves work for advance()');
  for (const [dt, want] of [[0, 0], [15, 0.08], [75, 0.4], [149, 0.8 * 149 / 150], [150, 0.8], [400, 0.8]]) {
    r = sim.advance(T0 + 1000 + dt);
    const w = r.weights.get('sign');
    assert.ok(Math.abs(w[0] - want) < 1e-12 && w[0] === w[1] && w[1] === w[2], `+${dt} ms: ${w} vs ${want}`);
    assert.equal(r.settled, dt >= 150, `settled at +${dt} ms`);
    if (dt < 150) assert.ok(sim.nextWake(T0 + 1000 + dt) <= S.FRAME_MS, 'animation frames during the ramp');
    assert.deepEqual(r.weights.get('room.key'), [1, 1, 1], 'the room lights do not follow the sign backlight');
  }
  assert.deepEqual(r.weights.get('sign'), [0.8, 0.8, 0.8]);
  // the ramp does not depend on the frame rate: one late frame shows the value of its own time
  const late = newSim();
  late.advance(T0);
  late.setSetting('sign', 1, T0 + 100);
  assert.ok(Math.abs(late.advance(T0 + 190).weights.get('sign')[0] - 0.6) < 1e-12);
  // a change during a ramp starts a new 150 ms ramp from the current value
  sim.setSetting('sign', 0.2, T0 + 2000);
  sim.advance(T0 + 2000);
  r = sim.advance(T0 + 2075);
  assert.ok(Math.abs(r.weights.get('sign')[0] - 0.5) < 1e-12);
  sim.setSetting('sign', 0, T0 + 2075); // same direction: applied at once
  r = sim.advance(T0 + 2150);
  assert.ok(Math.abs(r.weights.get('sign')[0] - 0.25) < 1e-12, String(r.weights.get('sign')[0]));
  assert.deepEqual(sim.advance(T0 + 2225).weights.get('sign'), [0, 0, 0]);
  // on / off / on in quick succession: the reversal waits for the flash interval, then ramps
  const s2 = newSim();
  s2.advance(T0);
  s2.setSetting('sign', true, T0 + 10);
  assert.ok(Math.abs(s2.advance(T0 + 40).weights.get('sign')[0] - 0.2) < 1e-12);
  s2.setSetting('sign', false, T0 + 40);
  r = s2.advance(T0 + 40);
  assert.ok(Math.abs(r.weights.get('sign')[0] - 0.2) < 1e-12, 'still rising');
  assert.deepEqual(s2.advance(T0 + 160).weights.get('sign'), [1, 1, 1]);
  assert.ok(Math.abs(s2.nextWake(T0 + 160) - 80) < 1e-9, `the reversal is due 200 ms after the turn-on was shown (${s2.nextWake(T0 + 160)})`);
  assert.deepEqual(s2.advance(T0 + 239.9).weights.get('sign'), [1, 1, 1]);
  assert.ok(Math.abs(s2.advance(T0 + 315).weights.get('sign')[0] - 0.5) < 1e-12);
  assert.deepEqual(s2.advance(T0 + 400).weights.get('sign'), [0, 0, 0]);
  // toggled every 30 ms for 3 s: at most 2.5 flashes per second
  const s3 = newSim();
  s3.advance(T0);
  const times = [], values = [];
  let on = false, nextToggle = T0 + 100;
  for (let t = T0; t <= T0 + 4000; t += 8) {
    while (nextToggle <= t && nextToggle < T0 + 3100) {
      on = !on;
      s3.setSetting('sign', on, nextToggle);
      nextToggle += 30;
    }
    times.push(t); values.push(s3.advance(t).weights.get('sign')[0]);
  }
  const turns = [];
  let dir = 0;
  for (let i = 1; i < values.length; i++) {
    const d = Math.sign(values[i] - values[i - 1]);
    if (d !== 0 && d !== dir) { if (dir !== 0) turns.push(times[i - 1]); dir = d; }
  }
  assert.ok(turns.length >= 8, `${turns.length} reversals`);
  assert.ok(maxInWindow(turns, 1000) <= 6, `${maxInWindow(turns, 1000)} reversals in one second`);
  assert.equal(values[values.length - 1], on ? 1 : 0, 'ends at the last requested value');
  note(`0 -> 0.8 in 150 ms, linear; toggled every 30 ms: ${turns.length} reversals in 3 s, at most ${maxInWindow(turns, 1000) / 2} flashes per second`);
});

test('indicator lamps: off by default; green running, blue on hold, red at zero, seconds pulse of 120 ms', () => {
  const off = newSim();
  for (let t = T0; t < T0 + 3000; t += 20) {
    const w = off.advance(t).weights;
    for (const id of ['lamp.days.red', 'lamp.days.green', 'lamp.days.blue', 'lamp.seconds.red']) assert.deepEqual(w.get(id), [0, 0, 0]);
  }
  const sim = newSim({ settings: { indicators: true } });
  sim.setDuration(3000, T0);
  const lamp = (w, id) => w.get('lamp.' + id)[0];
  let r = sim.advance(T0);
  assert.deepEqual([lamp(r.weights, 'days.green'), lamp(r.weights, 'days.blue'), lamp(r.weights, 'days.red'), lamp(r.weights, 'seconds.red')], [1, 0, 0, 0]);
  // the seconds lamp: lit from each second change for 120 ms
  const litAt = [];
  for (let t = T0; t <= T0 + 2990; t += 10) {
    r = sim.advance(t);
    if (lamp(r.weights, 'seconds.red')) litAt.push(t - T0);
  }
  const want = [];
  for (const b of [1000, 2000]) for (let d = 0; d < 120; d += 10) want.push(b + d);
  assert.deepEqual(litAt, want);
  // woken by the timer only: nextWake announces the end of the pulse
  r = sim.advance(T0 + 3000);
  assert.equal(lamp(r.weights, 'seconds.red'), 1);
  assert.ok(Math.abs(sim.nextWake(T0 + 3000) - 120) < 1e-9);
  assert.equal(lamp(sim.advance(T0 + 3120).weights, 'seconds.red'), 0);
  // zero reached at +3000: red on, green off (after the flash interval since the last lamp change)
  r = sim.advance(T0 + 3300);
  assert.deepEqual([lamp(r.weights, 'days.green'), lamp(r.weights, 'days.blue'), lamp(r.weights, 'days.red')], [0, 0, 1]);
  // hold / resume
  const h = newSim({ settings: { indicators: true } });
  h.advance(T0);
  h.hold(T0 + 500);
  r = h.advance(T0 + 500);
  assert.deepEqual([lamp(r.weights, 'days.green'), lamp(r.weights, 'days.blue'), lamp(r.weights, 'days.red')], [0, 1, 0]);
  h.resume(T0 + 900);
  r = h.advance(T0 + 900);
  assert.deepEqual([lamp(r.weights, 'days.green'), lamp(r.weights, 'days.blue'), lamp(r.weights, 'days.red')], [1, 0, 0]);
  // switching the setting off kills everything, also a pulse in progress
  h.advance(T0 + 1400);
  r = h.advance(T0 + 1500);
  assert.equal(lamp(r.weights, 'seconds.red'), 1);
  assert.equal(h.setSetting('Indicator lamps', false, T0 + 1510), true);
  r = h.advance(T0 + 1510);
  for (const id of ['days.red', 'days.green', 'days.blue', 'seconds.red']) assert.equal(lamp(r.weights, id), 0, id);
  h.setSetting('indicators', true, T0 + 1520);
  assert.equal(lamp(h.advance(T0 + 1520).weights, 'seconds.red'), 0, 'the pulse does not come back');
});

// ---------------------------------------------------------------------------------------------------------
// flash limit
// ---------------------------------------------------------------------------------------------------------
test('nothing flashes faster than 3 times per second under random input (fuzz, with stalled frames)', () => {
  let worst = { led: 0, lamp: 0, level: 0, sign: 0, room: 0 };
  let actions = 0, frames = 0;
  for (const seed of [1, 2, 3, 4]) {
    const rnd = prng(seed);
    const sim = newSim({ settings: { indicators: true } });
    const times = [];
    const series = new Map(DEVICE_IDS.map((id) => [id, []]));
    let t = T0;
    let nextAct = T0 + 50;
    const end = T0 + 30_000;
    while (t <= end) {
      while (nextAct <= t) {
        actions++;
        const a = rnd();
        if (a < 0.30) sim.setLevel(1 + Math.floor(rnd() * 5), nextAct);
        else if (a < 0.42) sim.hold(nextAct);
        else if (a < 0.54) sim.resume(nextAct);
        // remaining times a few milliseconds above a second boundary provoke a tick right after the jump
        else if (a < 0.66) sim.setDuration(Math.floor(rnd() * 200) * 1000 + (rnd() < 0.5 ? 3 : 0), nextAct);
        else if (a < 0.74) sim.setTarget(nextAct + Math.floor(rnd() * 9e6) + 2, nextAct);
        else if (a < 0.78) sim.reset(nextAct);
        else if (a < 0.86) sim.setSetting('roomLights', rnd() < 0.5 ? Math.round(rnd()) : rnd() * 2, nextAct);
        else if (a < 0.93) sim.setSetting('sign', rnd() < 0.5 ? Math.round(rnd()) : rnd(), nextAct);
        else sim.setSetting('indicators', rnd() < 0.5, nextAct);
        nextAct += 2 + rnd() * (seed === 4 ? 400 : 60);
      }
      const r = sim.advance(t);
      frames++;
      times.push(t);
      for (const [id, w] of r.weights) series.get(id).push(Math.max(w[0], w[1], w[2]));
      assert.ok(sim.debug().energised.length <= 1);
      // mostly 60 Hz frames, sometimes a stalled main thread
      const stall = rnd();
      t += stall < 0.01 ? 250 + rnd() * 400 : stall < 0.05 ? 40 + rnd() * 80 : 16.667;
    }
    for (const [id, values] of series) {
      let kind, edges;
      if (id.startsWith('room.') || id === 'sign') {
        // the two dimmers: count reversals of direction; two reversals make one flash
        kind = id === 'sign' ? 'sign' : 'room';
        edges = [];
        let dir = 0;
        for (let i = 1; i < values.length; i++) {
          const d = Math.sign(values[i] - values[i - 1]);
          if (d !== 0 && d !== dir) { if (dir !== 0) edges.push(times[i]); dir = d; }
        }
        const perSecond = maxInWindow(edges, 1000);
        worst[kind] = Math.max(worst[kind], perSecond / 2);
        assert.ok(perSecond <= 6, `${id}: ${perSecond} reversals within one second (seed ${seed})`);
        continue;
      } else if (id.startsWith('level.')) {
        kind = 'level';
        edges = risingEdges(times, values, 0.5);
      } else {
        kind = id.startsWith('led.') ? 'led' : 'lamp';
        edges = risingEdges(times, values, 0);
      }
      const perSecond = maxInWindow(edges, 1000);
      worst[kind] = Math.max(worst[kind], perSecond);
      assert.ok(perSecond <= 3, `${id}: lit ${perSecond} times within one second (seed ${seed})`);
    }
  }
  note(`${actions} random actions, ${frames} frames; most flashes within any one second: LED group ${worst.led}, indicator lamp ${worst.lamp}, number panel ${worst.level}, sign backlight ${worst.sign}, room lights ${worst.room}`);
});

test('an undisturbed countdown is never delayed by the flash limit', () => {
  const sim = newSim({ settings: { indicators: true } });
  let t = T0;
  let ticks = 0;
  while (t < T0 + 30_000) {
    const r = sim.advance(t);
    for (const e of r.events) {
      if (e.type === 'tick') { ticks++; assert.equal((e.time - T0) % 1000, 0); assert.ok(t - e.time < 17); }
    }
    t += 16.667;
  }
  assert.equal(ticks, 29);
});

/** The number of seconds the LED weights show, decoded from the lit groups. */
function shownSecondsOf(weights) {
  const d = shownDigits(weights, EXPECTED_LIT);
  assert.ok(d.every((n) => n >= 0), 'the display shows something that is not a numeral');
  return ((d[0] * 10 + d[1]) * 24 + d[2] * 10 + d[3]) * 3600 + (d[4] * 10 + d[5]) * 60 + d[6] * 10 + d[7];
}

test('a countdown value set by hand never delays the next second (setTarget at each of 999 phases)', () => {
  // The edit comes 500 ms or 50 ms after a second change of the countdown that was running, and `phase` ms
  // before the first second boundary of the new countdown. The simulation is stepped every millisecond up to
  // that boundary, then around the boundary after it.
  const old = S.remainingSeconds(S.DEFAULT_DURATION_MS - 3000);
  const seconds = 7777;
  let steps = 0, ticks = 0, heldBack = 0;
  for (const sinceChange of [500, 50]) {
    for (let phase = 1; phase <= 999; phase++) {
      const sim = newSim();
      sim.advance(T0);
      let shown = shownSecondsOf(sim.advance(T0 + 3000).weights);
      assert.equal(shown, old);
      const edit = T0 + 3000 + sinceChange;
      sim.advance(edit - 1);
      const boundary = edit + phase;
      const target = boundary + (seconds - 1) * 1000;
      // a value set by hand keeps 200 ms from the change before it; nothing else may hold the display back
      const free = Math.max(edit, T0 + 3000 + S.FLASH_MIN_INTERVAL_MS);
      assert.equal(sim.setTarget(target, edit), true);
      const where = `edit ${sinceChange} ms after a second change, ${phase} ms before the next boundary`;
      const check = (t) => {
        const r = sim.advance(t);
        steps++;
        if (r.changed) shown = shownSecondsOf(r.weights);
        assert.equal(sim.debug().shownSeconds, shown);
        const truth = S.remainingSeconds(target - t);
        if (t >= free) {
          assert.equal(shown, truth, `${where}: ${t - edit} ms after the edit the display shows ${shown}, the countdown is at ${truth}`);
          // the next wake is the true boundary, to the millisecond
          assert.equal(sim.nextWake(t), target - (truth - 1) * 1000 - t, `${where}: nextWake ${t - edit} ms after the edit`);
        } else {
          heldBack++;
          assert.equal(shown, old, `${where}: the display changed ${t - (T0 + 3000)} ms after its last change`);
          assert.equal(sim.nextWake(t), free - t, `${where}: nextWake while the value waits`);
        }
        for (const e of r.events) {
          assert.equal(e.type, 'tick');
          ticks++;
          // a tick is a second that passed on the display by itself: reported in the step of its boundary,
          // with the boundary as its time
          assert.equal(e.time, target - e.remaining * 1000, `${where}: tick time`);
          assert.equal(e.time, t, `${where}: the second of ${e.time - edit} ms after the edit was shown ${t - e.time} ms late`);
          assert.equal(e.remaining, truth);
        }
      };
      for (let t = edit; t <= boundary + 3; t++) check(t);
      for (const t of [boundary + 500, boundary + 999, boundary + 1000, boundary + 1001]) check(t);
    }
  }
  // per phase: the boundary `phase` ms after the edit and the one a second later. Where the first one fell
  // into the 200 ms in which the value set by hand was still waiting (149 phases), or onto their end (one
  // phase), it was never on the display by itself and is not a tick.
  assert.equal(ticks, 2 * 999 + 999 + (999 - 150));
  note(`${steps} steps: every second boundary after the edit shown in its own millisecond (${ticks} ticks); a value set within 200 ms of the previous change waited for the rest of the 200 ms (${heldBack} steps), then the display was right`);
});

test('coming back from a pause never delays the next second (10 s without advance() at each of 999 phases; 1 h, 3 d)', () => {
  let steps = 0;
  for (const gap of [10_000, 3_600_000, 3 * 86_400_000]) {
    // every phase after 10 s; every ninth one after the long pauses (the arithmetic is the same)
    for (let phase = 1; phase <= 999; phase += gap === 10_000 ? 1 : 9) {
      const indicators = phase % 2 === 0;
      const sim = newSim({ settings: { indicators } });
      sim.setDuration(5 * 86_400_000, T0);
      const target = T0 + 5 * 86_400_000;
      sim.advance(T0);
      assert.equal(sim.advance(T0 + 1000).events.length, 1);
      // nothing is called for `gap`; the page comes back `phase` ms before a second boundary
      const boundary = T0 + 1000 + gap;
      const back = boundary - phase;
      const where = `back after ${gap / 1000} s, ${phase} ms before a boundary`;
      let r = sim.advance(back);
      steps++;
      // caught up at once: one tick for the last second that passed, timed at its boundary
      assert.deepEqual(r.events, [{ type: 'tick', time: boundary - 1000, remaining: S.remainingSeconds(target - back) }], where);
      let shown = shownSecondsOf(r.weights);
      assert.equal(shown, S.remainingSeconds(target - back), where);
      // the next wake is the boundary (or the end of the seconds lamp's pulse, when that is still lit)
      const pulseLeft = indicators ? S.SECONDS_PULSE_MS - (1000 - phase) : 0;
      assert.equal(sim.nextWake(back), pulseLeft > 0 ? pulseLeft : phase, `${where}: nextWake`);
      const check = (t) => {
        r = sim.advance(t);
        steps++;
        if (r.changed) {
          const lit = shownSecondsOf(r.weights);
          if (lit !== shown) assert.ok(t === boundary || t === boundary + 1000, `${where}: the display changed ${t - boundary} ms after the boundary`);
          shown = lit;
        }
        assert.equal(sim.debug().shownSeconds, S.remainingSeconds(target - t), `${where}: ${t - boundary} ms after the boundary`);
        for (const e of r.events) assert.deepEqual(e, { type: 'tick', time: t, remaining: S.remainingSeconds(target - t) }, where);
        if (t === boundary || t === boundary + 1000) assert.equal(r.events.length, 1, `${where}: no tick in the millisecond of the boundary`);
      };
      for (let t = back + 1; t <= boundary + 3; t++) check(t);
      for (const t of [boundary + 500, boundary + 999, boundary + 1000, boundary + 1001]) check(t);
      assert.equal(shown, S.remainingSeconds(target - boundary - 1000));
    }
  }
  // a stalled main thread: the change is shown late, but the tick still names its boundary and the next
  // wake is the next boundary, not 200 ms after the late change
  const sim = newSim();
  sim.advance(T0);
  assert.deepEqual(sim.advance(T0 + 1970).events, [{ type: 'tick', time: T0 + 1000, remaining: 260553 }]);
  assert.equal(sim.nextWake(T0 + 1970), 30);
  assert.equal(sim.advance(T0 + 1999).events.length, 0);
  assert.deepEqual(sim.advance(T0 + 2000).events, [{ type: 'tick', time: T0 + 2000, remaining: 260552 }]);
  note(`${steps} steps: after the pause the current second is shown at once, the next one in the millisecond of its boundary`);
});

/**
 * Drive a simulation and count what an eye would count on the display: how often each LED group goes from
 * dark to lit, and how often the lit pattern changes at all. `act(sim, t)` runs before the step at time t;
 * `next(t)` gives the time of the following step (1 ms later when omitted). The simulation must have been
 * advanced once before `from`.
 */
function watchDisplay(sim, from, to, act, next) {
  const edges = new Map(); // LED id -> times at which it went from dark to lit
  const changes = []; // times at which the lit pattern changed
  let lit = new Set(litLeds(sim.advance().weights));
  let steps = 0;
  for (let t = from; t <= to; t = next ? next(t) : t + 1) {
    if (act) act(sim, t);
    const r = sim.advance(t);
    steps++;
    if (!r.changed) continue;
    const now = new Set(litLeds(r.weights));
    let any = false;
    for (const id of now) {
      if (lit.has(id)) continue;
      any = true;
      if (!edges.has(id)) edges.set(id, []);
      edges.get(id).push(t);
    }
    for (const id of lit) if (!now.has(id)) any = true;
    if (any) changes.push(t);
    lit = now;
  }
  let flashes = 0;
  for (const list of edges.values()) flashes = Math.max(flashes, maxInWindow(list, 1000));
  return { flashes, changesPerSecond: maxInWindow(changes, 1000), changes, steps };
}

test('flash limit of the display: values set next to a second boundary cannot make it flash more than 3 times a second', () => {
  // Since a second that passes by itself is not held back, a value set by hand can be followed by a second
  // change a few milliseconds later. These inputs try to turn that into a fast flash.
  const ms = (shown, ahead) => (shown - 1) * 1000 + ahead; // a remaining time that shows `shown` for `ahead` ms
  const turn = (t, every) => (((t - T0) / every) % 2 ? 9 : 2); // 9 and 2 in turn: most groups of the last digit change
  const attacks = {
    // the same value again and again, each time 10 ms before its second boundary
    'setTarget(now + 7010 ms) every 200 ms': (sim, t) => { if ((t - T0) % 200 === 0) sim.setTarget(t + 7010, t); },
    '9 and 2 in turn every 200 ms, each 5 ms before its boundary': (sim, t) => { if ((t - T0) % 200 === 0) sim.setTarget(t + ms(turn(t, 200), 5), t); },
    'the same every 100 ms': (sim, t) => { if ((t - T0) % 100 === 0) sim.setTarget(t + ms(turn(t, 100), 5), t); },
    'the same every 13 ms': (sim, t) => { if ((t - T0) % 13 === 0) sim.setTarget(t + ms(turn(t, 13), 5), t); },
    // the shown number stays, only the phase moves: every call puts the next boundary 3 ms ahead
    'boundary moved to 3 ms ahead every 7 ms, shown value unchanged': (sim, t) => {
      if ((t - T0) % 7 === 0) sim.setTarget(t + ms(sim.debug().shownSeconds, 3), t);
    },
    // on hold a value is shown at once; resuming puts its boundary 3 ms ahead
    'hold, setDuration(n s + 3 ms), resume, every 210 ms': (sim, t) => {
      const k = (t - T0) % 210;
      if (k === 0) { sim.hold(t); sim.setDuration(ms(turn(t, 210), 3), t); }
      if (k === 1) sim.resume(t);
    },
    'setDuration(n s + 2 ms) every 201 ms': (sim, t) => { if ((t - T0) % 201 === 0) sim.setDuration(ms(turn(t, 201), 2), t); },
    'reset and setDuration(8 s + 4 ms) in turn every 150 ms': (sim, t) => {
      if ((t - T0) % 300 === 0) sim.reset(t);
      else if ((t - T0) % 150 === 0) sim.setDuration(8004, t);
    },
  };
  let worstFlashes = 0, worstChanges = 0, steps = 0;
  const lines = [];
  for (const [name, act] of Object.entries(attacks)) {
    const sim = newSim({ settings: { indicators: true } });
    sim.advance(T0);
    const end = T0 + 8000;
    const w = watchDisplay(sim, T0 + 1, end, act);
    steps += w.steps;
    lines.push(`${name}: ${w.flashes} flashes, ${w.changesPerSecond} changes`);
    assert.ok(w.flashes <= S.MAX_FLASHES_PER_WINDOW, `${name}: an LED group lit ${w.flashes} times within one second`);
    assert.ok(w.changesPerSecond <= 2 * S.MAX_FLASHES_PER_WINDOW, `${name}: the display changed ${w.changesPerSecond} times within one second`);
    worstFlashes = Math.max(worstFlashes, w.flashes);
    worstChanges = Math.max(worstChanges, w.changesPerSecond);
    // left alone, the display is right again within a second and then keeps time to the millisecond
    const target = sim.snapshot().targetEpochMs;
    assert.equal(sim.view(end).running, true);
    let wrongUntil = end;
    for (let t = end + 1; t <= end + 4000; t++) {
      const r = sim.advance(t);
      const truth = S.remainingSeconds(target - t);
      if (sim.debug().shownSeconds !== truth) {
        wrongUntil = t;
        assert.ok(t < end + S.FLASH_WINDOW_MS, `${name}: ${t - end} ms after the input stopped the display still shows ${sim.debug().shownSeconds} instead of ${truth}`);
      }
      for (const e of r.events) {
        if (e.type !== 'tick') continue;
        assert.equal(e.time, target - e.remaining * 1000, `${name}: tick time`);
        if (t > wrongUntil + 1) assert.equal(e.time, t, `${name}: a second came ${t - e.time} ms late after the input had stopped`);
      }
    }
  }
  // the limit is reached, not just approached: these inputs are as bad as input can be
  assert.equal(worstFlashes, S.MAX_FLASHES_PER_WINDOW, 'none of the attacks reached the limit: the test is too weak');
  assert.equal(worstChanges, 2 * S.MAX_FLASHES_PER_WINDOW);

  // random input of the same kind, sometimes with a stalled main thread (40 runs of 6 s)
  let fuzzFlashes = 0, fuzzChanges = 0, actions = 0;
  for (let seed = 1; seed <= 40; seed++) {
    const rnd = prng(1000 + seed);
    const sim = newSim({ settings: { indicators: seed % 2 === 0 } });
    sim.advance(T0);
    let nextAct = T0 + 1;
    const act = (s, t) => {
      while (nextAct <= t) {
        actions++;
        const a = rnd();
        const ahead = 1 + Math.floor(rnd() * 12); // ms from the edit to the next boundary
        const n = 1 + Math.floor(rnd() * 10);
        if (a < 0.35) s.setTarget(t + ms(n, ahead), t);
        else if (a < 0.6) s.setDuration(ms(n, ahead), t);
        else if (a < 0.7) s.setTarget(t + ms(Math.max(1, s.debug().shownSeconds), ahead), t);
        else if (a < 0.82) s.hold(t);
        else if (a < 0.94) s.resume(t);
        else s.reset(t);
        nextAct = t + 1 + Math.floor(rnd() * (seed % 4 === 0 ? 260 : seed % 4 === 1 ? 40 : 210));
      }
    };
    const next = (t) => t + (rnd() < 0.002 ? 300 + Math.floor(rnd() * 1500) : rnd() < 0.02 ? 17 : 1);
    const w = watchDisplay(sim, T0 + 1, T0 + 6000, act, next);
    steps += w.steps;
    assert.ok(w.flashes <= S.MAX_FLASHES_PER_WINDOW, `seed ${seed}: an LED group lit ${w.flashes} times within one second`);
    assert.ok(w.changesPerSecond <= 2 * S.MAX_FLASHES_PER_WINDOW, `seed ${seed}: the display changed ${w.changesPerSecond} times within one second`);
    fuzzFlashes = Math.max(fuzzFlashes, w.flashes);
    fuzzChanges = Math.max(fuzzChanges, w.changesPerSecond);
  }
  note(`${lines.join('; ')}; random input (${actions} actions in 40 runs): ${fuzzFlashes} flashes, ${fuzzChanges} changes; ${steps} steps`);
});

test('flash limit of the display: edits a person can make never hold a second back', () => {
  // What the page can send: whole-second targets (the date field), whole-second durations counted from the
  // key press (the remaining-time fields, with key repeat), Hold / Resume and Reset. The seconds in between
  // have to stay on time: the budget of six changes per second must not get in their way.
  const kinds = ['date field', 'remaining field', 'hold / resume', 'reset'];
  const rnd = prng(77);
  let edits = 0, worstFlashes = 0, worstChanges = 0;
  const ticks = [0, 0, 0, 0]; // per kind
  for (let run = 0; run < 96; run++) {
    const sim = newSim();
    const start = T0 + 1 + Math.floor(rnd() * 1000);
    sim.advance(start - 1);
    let nextAct = start + Math.floor(rnd() * 400);
    const repeatMs = [33, 120, 400][run % 3]; // key repeat, fast clicks, slow clicks
    const kind = run % 4;
    const where = `run ${run} (${kinds[kind]}, every ${repeatMs} ms)`;
    let held = false;
    let lastChange = -Infinity;
    let shown = sim.debug().shownSeconds;
    const act = (s, t) => {
      if (t < nextAct) return;
      edits++;
      if (kind === 0) s.setTarget(Math.ceil(t / 1000) * 1000 + (5 + Math.floor(rnd() * 5000)) * 1000, t);
      else if (kind === 1) s.setDuration((5 + Math.floor(rnd() * 5000)) * 1000, t);
      else if (kind === 2) { if (held) s.resume(t); else s.hold(t); held = !held; }
      else s.reset(t);
      nextAct = t + repeatMs + Math.floor(rnd() * 20);
    };
    const after = (s, t, r) => {
      for (const e of r.events) {
        if (e.type !== 'tick') continue;
        ticks[kind]++;
        assert.equal(e.time, s.snapshot().targetEpochMs - e.remaining * 1000, `${where}: the time of a tick is its second boundary`);
        assert.equal(e.time, t, `${where}: a second came ${t - e.time} ms late`);
      }
      const now = s.debug().shownSeconds;
      if (now !== shown) { lastChange = t; shown = now; }
      // whenever the display is not inside the 200 ms that a value set by hand keeps from the change before
      // it, it shows the countdown
      if (t >= lastChange + S.FLASH_MIN_INTERVAL_MS) {
        const truth = s.view(t).remainingSeconds;
        assert.equal(shown, truth, `${where}: the display shows ${shown}, the countdown is at ${truth}, ${t - lastChange} ms after its last change`);
      }
    };
    // the same loop as in the attacks above, with the checks of `after` run on every step
    const checked = {
      advance: (now) => {
        if (now === undefined) return sim.advance();
        const r = sim.advance(now);
        after(sim, now, r);
        return r;
      },
    };
    const w = watchDisplay(checked, start, start + 5000, (s, now) => act(sim, now));
    worstFlashes = Math.max(worstFlashes, w.flashes);
    worstChanges = Math.max(worstChanges, w.changesPerSecond);
  }
  // seconds did pass between the edits, in every kind of run that leaves the countdown running
  const total = ticks.reduce((a, b) => a + b, 0);
  assert.ok(ticks[0] >= 10 && ticks[1] >= 1 && ticks[2] >= 30, `ticks per kind: ${ticks.join(', ')}`);
  assert.ok(worstFlashes <= S.MAX_FLASHES_PER_WINDOW, `${worstFlashes} flashes within one second`);
  assert.ok(worstChanges <= 2 * S.MAX_FLASHES_PER_WINDOW, `${worstChanges} changes within one second`);
  note(`${edits} edits in 96 runs of 5 s (key repeat every 33 ms, clicks every 120 ms and 400 ms): ${total} seconds passed on the display by themselves (${kinds.map((k, i) => `${k} ${ticks[i]}`).join(', ')}), none late; most within one second: ${worstFlashes} flashes of an LED group, ${worstChanges} changes of the display`);
});

// ---------------------------------------------------------------------------------------------------------
// scheduling
// ---------------------------------------------------------------------------------------------------------
test('nextWake / settled drive a main loop: every second shows within one frame, idle costs one wake per second', () => {
  const sim = newSim();
  const rnd = prng(9);
  let t = T0 + 137.25; // first frame at an arbitrary phase
  let calls = 0, rafCalls = 0, worstLate = 0, changes = 0;
  let shown = sim.view(T0).remainingSeconds;
  const actAt = [T0 + 3300, T0 + 7700];
  while (t < T0 + 12_000) {
    while (actAt.length && actAt[0] <= t) { sim.setLevel(actAt.length === 2 ? 1 : 4, actAt[0]); actAt.shift(); }
    const r = sim.advance(t);
    calls++;
    const d = shownDigits(r.weights, EXPECTED_LIT);
    const now = ((d[0] * 10 + d[1]) * 24 + d[2] * 10 + d[3]) * 3600 + (d[4] * 10 + d[5]) * 60 + d[6] * 10 + d[7];
    if (now !== shown) {
      changes++;
      const boundary = T0 + S.DEFAULT_DURATION_MS - now * 1000;
      worstLate = Math.max(worstLate, t - boundary);
      assert.ok(t >= boundary, 'never early');
      shown = now;
    }
    const wake = sim.nextWake(t);
    assert.ok(Number.isFinite(wake) && wake >= 0 && wake <= S.IDLE_WAKE_MS);
    if (!r.settled) {
      rafCalls++;
      assert.ok(wake <= S.FRAME_MS);
      t += 16.667; // requestAnimationFrame
    } else {
      assert.ok(wake > 0, 'no busy loop while settled');
      t += wake + rnd() * 4; // a timer, up to 4 ms late
    }
    // user input arrives between frames and wakes the loop
    if (actAt.length && actAt[0] < t) t = actAt[0];
  }
  assert.equal(changes, 11);
  assert.ok(worstLate <= 16.667 + 4, `display late by ${worstLate} ms`);
  const idleCalls = calls - rafCalls;
  assert.ok(idleCalls <= 14, `${idleCalls} timer wakes in 12 s`);
  note(`12 s with two level changes: ${calls} advance() calls (${rafCalls} animation frames during lamp transitions, ${idleCalls} timer wakes); latest second change ${worstLate.toFixed(2)} ms after its boundary`);
  // on hold and settled: only the idle heartbeat
  sim.hold(t);
  sim.advance(t);
  let guard = 0;
  while (!sim.advance(t).settled && guard++ < 200) t += 16.667;
  assert.equal(sim.nextWake(t), S.IDLE_WAKE_MS);
  // a timer that fires a hair early does not spin: the remaining time is reported
  const s2 = newSim();
  s2.advance(T0);
  assert.equal(s2.nextWake(T0 + 999.5), 0.5);
  assert.equal(s2.advance(T0 + 999.5).events.length, 0);
  assert.equal(s2.advance(T0 + 1000).events.length, 1);
  // without a time the last known time is used
  assert.equal(s2.nextWake(), 1000);
});

test('weights map: every emitter present, immutable, same object while nothing changes', () => {
  const sim = newSim();
  const a = sim.advance(T0);
  assert.equal(a.changed, true);
  assert.equal(a.weights.size, DEVICE_IDS.length);
  for (const [id, w] of a.weights) {
    assert.ok(Array.isArray(w) && w.length === 3 && w.every((c) => Number.isFinite(c) && c >= 0), id);
  }
  const b = sim.advance(T0 + 500);
  assert.equal(b.changed, false);
  assert.equal(b.weights, a.weights, 'identical Map while idle');
  const copy = JSON.stringify([...a.weights]);
  const c = sim.advance(T0 + 1000);
  assert.equal(c.changed, true);
  assert.notEqual(c.weights, a.weights);
  assert.equal(JSON.stringify([...a.weights]), copy, 'an earlier result is never mutated');
  // default emitter list when none is given
  const d = S.createSim({ now: T0 }).advance(T0);
  assert.deepEqual([...d.weights.keys()], S.emitterIds());
  assert.deepEqual(d.weights.get('room.key'), [1, 1, 1]);
  // unknown ids: manifest default or dark, never an error; ids that collide with Object.prototype are plain ids
  const e = S.createSim({
    emitterIds: ['mystery', 'led.9.a', 'level.7', 'sign', 'sign', 42, 'lamp.x', 'constructor', 'toString', '__proto__'],
    defaults: { mystery: [0.1, 0.2, 0.3], unused: 5, 'lamp.x': -2 }, now: T0,
  }).advance(T0);
  assert.deepEqual([...e.weights], [['mystery', [0.1, 0.2, 0.3]], ['led.9.a', [0, 0, 0]], ['level.7', [0, 0, 0]], ['sign', [0, 0, 0]],
    ['lamp.x', [0, 0, 0]], ['constructor', [0, 0, 0]], ['toString', [0, 0, 0]], ['__proto__', [0, 0, 0]]]);
  // a plate without the optional emitters (sign backlight, indicator lamps) works; their settings are accepted
  const few = DEVICE_IDS.filter((id) => id !== 'sign' && !id.startsWith('lamp.'));
  const f = S.createSim({ emitterIds: few, defaults: DEVICE_DEFAULTS, settings: { indicators: true }, now: T0 });
  assert.equal(f.setSetting('sign', 1, T0), true);
  const fw = f.advance(T0 + 2000);
  assert.deepEqual([...fw.weights.keys()], few);
  assert.equal(fw.weights.has('sign'), false);
});

test('API contract shared with the UI: names and shapes', () => {
  assert.equal(typeof S.createSim, 'function');
  assert.equal(S.default, S.createSim);
  const sim = S.createSim({ emitterIds: DEVICE_IDS, defaults: DEVICE_DEFAULTS, settings: {}, state: undefined, now: T0 });
  for (const name of ['advance', 'nextWake', 'setLevel', 'setTarget', 'setDuration', 'hold', 'resume', 'reset', 'setSetting', 'snapshot', 'view']) {
    assert.equal(typeof sim[name], 'function', `sim.${name}`);
  }
  const r = sim.advance(T0);
  assert.ok(r.weights instanceof Map);
  assert.ok(Array.isArray(r.events));
  assert.equal(typeof r.settled, 'boolean');
  assert.equal(typeof sim.nextWake(T0), 'number');
  const v = sim.view(T0);
  for (const key of ['days', 'hours', 'minutes', 'seconds', 'level']) assert.equal(typeof v[key], 'number', `view().${key}`);
  for (const key of ['running', 'expired']) assert.equal(typeof v[key], 'boolean', `view().${key}`);
  const snap = sim.snapshot();
  assert.deepEqual(Object.keys(snap).sort(), ['heldRemainingMs', 'level', 'running', 'targetEpochMs']);
  assert.deepEqual(JSON.parse(JSON.stringify(snap)), snap, 'the snapshot is plain JSON');
  // every event carries a type and an exact time
  sim.setLevel(1, T0 + 5);
  const ev = [...sim.advance(T0 + 5).events, ...sim.advance(T0 + 1000).events];
  assert.deepEqual(ev.map((e) => e.type), ['relay', 'relay', 'tick']);
  for (const e of ev) assert.ok(typeof e.type === 'string' && Number.isFinite(e.time), JSON.stringify(e));
  // setters with the documented argument order
  assert.equal(sim.setTarget(T0 + 60_000, T0 + 1000), true);
  assert.equal(sim.setDuration(5000, T0 + 1000), true);
  assert.equal(sim.hold(T0 + 1000), true);
  assert.equal(sim.resume(T0 + 1000), true);
  assert.equal(sim.reset(T0 + 1000), true);
  assert.equal(sim.setSetting('roomLights', 0.5, T0 + 1000), true);
});

// ---------------------------------------------------------------------------------------------------------
// determinism and robustness
// ---------------------------------------------------------------------------------------------------------
function scriptedRun(seed, frameMs) {
  const rnd = prng(seed);
  const sim = newSim({ settings: { indicators: true } });
  const log = [];
  let nextAct = T0 + 40;
  for (let i = 0; i <= Math.round(6000 / frameMs); i++) {
    const t = T0 + i * frameMs;
    for (;;) {
      // actions happen on a 100 ms grid so that runs with different frame lengths see the same input
      const at = Math.ceil(nextAct / 100) * 100;
      if (at > t) break;
      const a = rnd();
      if (a < 0.4) sim.setLevel(1 + Math.floor(rnd() * 5), at);
      else if (a < 0.55) sim.hold(at);
      else if (a < 0.7) sim.resume(at);
      else if (a < 0.85) sim.setSetting('roomLights', rnd(), at);
      else sim.setDuration(Math.floor(rnd() * 1e6), at);
      nextAct = at + 100 + Math.floor(rnd() * 8) * 100;
    }
    const r = sim.advance(t);
    log.push({ t, weights: [...r.weights], events: r.events, settled: r.settled, wake: sim.nextWake(t), view: sim.view(t), snap: sim.snapshot() });
  }
  return log;
}

test('determinism: same inputs, same outputs', () => {
  const a = JSON.stringify(scriptedRun(42, 10));
  const b = JSON.stringify(scriptedRun(42, 10));
  assert.equal(a, b);
  assert.notEqual(a, JSON.stringify(scriptedRun(43, 10)));
  note(`two runs of 601 frames with ${DEVICE_IDS.length} emitters: ${a.length} bytes of output, identical`);
  // the outputs at a given time do not depend on the frame rate: 100 Hz, 50 Hz and 10 Hz loops agree bit for bit
  // wherever they all have a frame (the actions fall on those common frames)
  const fine = scriptedRun(7, 10), mid = scriptedRun(7, 20), coarse = scriptedRun(7, 100);
  let compared = 0;
  for (const [other, step] of [[mid, 2], [coarse, 10]]) {
    for (let i = 0; i < other.length; i++) {
      assert.equal(other[i].t, fine[i * step].t);
      assert.deepEqual(other[i].weights, fine[i * step].weights, `weights at t = ${other[i].t - T0} ms`);
      assert.deepEqual(other[i].view, fine[i * step].view);
      compared++;
    }
  }
  const relays = (log) => log.flatMap((f) => f.events.filter((e) => e.type === 'relay'));
  assert.deepEqual(relays(mid), relays(fine));
  assert.deepEqual(relays(coarse), relays(fine));
  assert.ok(relays(fine).length >= 8);
  note(`frame-rate independence: ${compared} frames of 50 Hz and 10 Hz loops equal the 100 Hz loop, ${relays(fine).length} relay events identical`);
});

test('pure core: no clock, timer, random or DOM access in app/src/sim', () => {
  const dir = path.join(ROOT, 'app', 'src', 'sim');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.js'));
  assert.ok(files.includes('index.js'));
  for (const f of files) {
    const code = fs.readFileSync(path.join(dir, f), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
    for (const banned of [/\bDate\b/, /\bperformance\b/, /Math\.random/, /\bsetTimeout\b/, /\bsetInterval\b/, /\brequestAnimationFrame\b/,
      /\bwindow\b/, /\bdocument\b/, /\bnavigator\b/, /\blocalStorage\b/, /\bglobalThis\b/, /\bprocess\b/, /\brequire\s*\(/, /\bfetch\b/]) {
      assert.ok(!banned.test(code), `${f} uses ${banned}`);
    }
    for (const m of code.matchAll(/from\s+['"]([^'"]+)['"]/g)) assert.ok(m[1].startsWith('./'), `${f}: only relative imports (${m[1]})`);
  }
  note(`checked ${files.join(', ')}`);
});

test('robustness: bad times, a clock that jumps backwards, a tab that was hidden for days', () => {
  assert.throws(() => S.createSim({}), TypeError);
  assert.throws(() => S.createSim(), TypeError);
  assert.throws(() => S.createSim({ now: NaN }), TypeError);
  const sim = newSim();
  sim.advance(T0);
  // a missing or invalid time keeps the clock where it was instead of poisoning the state
  for (const bad of [undefined, NaN, Infinity, 'now', null]) {
    const r = sim.advance(bad);
    assert.equal(r.weights.size, DEVICE_IDS.length);
    assert.equal(r.events.length, 0);
  }
  sim.setLevel(2, undefined);
  let r = sim.advance(T0 + 1);
  assert.deepEqual(r.events.map((e) => [e.action, e.time]), [['break', T0]]);
  // clock set back by an hour in the middle of a level change: the sequence continues, nothing freezes
  r = sim.advance(T0 + 1 - 3_600_000);
  assert.equal(r.events.length, 0);
  const back = T0 + 1 - 3_600_000;
  r = sim.advance(back + 11);
  assert.deepEqual(r.events.map((e) => e.action), ['make']);
  assert.ok(Math.abs(r.events[0].time - (back + 11)) < 1e-6);
  let guard = 0, t = back + 11;
  while (!r.settled && guard++ < 500) { t += 16; r = sim.advance(t); }
  assert.ok(guard < 100, `settles after a backward jump (${guard} frames)`);
  assert.deepEqual(sim.debug().energised, [2]);
  assert.equal(fmt(sim.view(t)), fmt(S.fieldsOf(S.remainingSeconds(T0 + S.DEFAULT_DURATION_MS - t))));
  assert.equal(sim.view(t).hours, 1, 'the countdown follows the wall clock: one hour more to go');
  assert.deepEqual(shownDigits(r.weights, EXPECTED_LIT), sim.view(t).digits);
  // hidden for three days: one call, no flood of events, lamps settled, display right
  const s2 = newSim();
  s2.advance(T0);
  s2.setLevel(5, T0 + 10);
  const started = performance.now();
  r = s2.advance(T0 + 3 * 86_400_000 + 500);
  assert.ok(performance.now() - started < 50, 'catching up is cheap');
  assert.ok(r.events.length <= 4, `${r.events.length} events`);
  assert.equal(r.settled, true);
  assert.equal(fmt(s2.view(T0 + 3 * 86_400_000 + 500)), '00 00 22 34');
  assert.deepEqual(shownDigits(r.weights, EXPECTED_LIT), [0, 0, 0, 0, 2, 2, 3, 4]);
  assert.deepEqual(s2.debug().energised, [5]);
  // settings given at creation, with aliases; unknown ones ignored
  const s3 = newSim({ settings: { room_lights: 0.25, signOn: false, indicatorLamps: 'on', level: 4, volume: 3, exposure: -1 } });
  assert.deepEqual(s3.settings(), { roomLights: 0.25, sign: 0, indicators: true });
  assert.equal(s3.view(T0).level, 4);
  r = s3.advance(T0);
  assert.deepEqual(r.weights.get('room.key'), [0.25, 0.25, 0.25]);
  assert.ok(r.weights.get('level.4')[0] > 0.99);
  assert.equal(r.settled, true);
});

await run();
