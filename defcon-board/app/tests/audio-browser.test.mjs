// T7, browser part (docs/RUNTIME_SPEC.md sections 8 and 10): what the audio engine really puts out.
//
//   node app/tests/audio-browser.test.mjs
//
// Starts its own small static server on 127.0.0.1 and ONE headless Chromium (Playwright, preinstalled). Prints
// TAP (app/tools/run_tests.mjs turns it into a table) and exits non-zero when a check fails. The companion
// app/tests/audio.test.mjs covers the sound files and the engine's logic under Node.
//
// What is covered here:
//   - T7: every event sound (relay drop-out, relay pull-in, tick; every take, the extremes of the random
//     variation) rendered through the real engine into an OfflineAudioContext: not silent, no clipping,
//     bounded duration, right level, right instant, and the numbers of what comes out
//   - the 12 ms between drop-out and pull-in, the gain staging in the worst realistic case, the start-up of
//     the limiter (also where a browser does not run silent nodes), the limiter and soft clipper under
//     overload, the room-tone loop across its seam, mute / volume / off / on
//   - the files in the browser's own decoder (decodeAudioData) against the engine's WAV reader
//   - loading over a real HTTP connection from a server that fails, cuts, truncates, crawls, stalls or lies
//   - real time: nothing before a user gesture (the engine's own rule, and the browser's autoplay policy
//     alone), a real click starts sound, off and on again, a context suspended or closed from outside comes
//     back at the next gesture, the same inside a sandboxed iframe, and the simulation driving the engine
//     from a requestAnimationFrame loop.
//
// CPU use is small: short offline renders and a few seconds of real time, no picture.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { suite } from './lib/harness.mjs';
import { TICK_SLEW } from '../src/audio/schedule.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP = path.resolve(HERE, '..');
const AUDIO_DIR = path.join(APP, 'audio');

// ---------------------------------------------------------------------------------------------------------
// cases: registered with test(), run in order by the shared harness (lib/harness.mjs, TAP 13)
// ---------------------------------------------------------------------------------------------------------
const tests = [];
const ONLY = process.env.AUDIO_TEST_ONLY || ''; // run only the cases whose title contains this text (development)
function test(name, fn, timeoutMs = 120000) { if (!ONLY || name.includes(ONLY)) tests.push({ name, fn, timeoutMs }); }
let current = null; // the context of the case that is running
/** A measured value or a remark for the report of the running case. */
function note(text) { current.numbers(String(text)); }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const fmt = (v, digits = 2) => Number(v).toFixed(digits);
const toDb = (a) => (a > 0 ? 20 * Math.log10(a) : -Infinity);
const dbToGain = (db) => Math.pow(10, db / 20);
const range = (list, digits = 2) => `${fmt(Math.min(...list), digits)}..${fmt(Math.max(...list), digits)}`;

async function until(probe, timeoutMs, what) {
  const started = Date.now();
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(25);
  }
}

/** Seeded PRNG (mulberry32). */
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

// ---------------------------------------------------------------------------------------------------------
// the server: app/ as it is, test pages, and a few ways in which a network fails
// ---------------------------------------------------------------------------------------------------------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.wav': 'audio/wav', '.png': 'image/png', '.css': 'text/css; charset=utf-8',
};
const PAGES = new Map();
const hits = new Map(); // pathname -> number of requests
let server = null;
let base = '';

function serveFaulty(mode, file, nth, res, head) {
  let bytes;
  try { bytes = fs.readFileSync(path.join(AUDIO_DIR, file)); } catch { res.writeHead(404, head); res.end('not found'); return; }
  const wav = { ...head, 'content-type': 'audio/wav' };
  const whole = () => { res.writeHead(200, { ...wav, 'content-length': bytes.length }); res.end(bytes); };
  const half = bytes.subarray(0, bytes.length >> 1);
  if (mode === 'flaky') {
    // the first request for every file is refused
    if (nth === 1) { res.writeHead(503, { ...head, 'content-type': 'text/plain' }); res.end('busy'); } else whole();
  } else if (mode === 'cut') {
    // the first transfer of every file breaks off in the middle
    if (nth === 1) { res.writeHead(200, { ...wav, 'content-length': bytes.length }); res.write(half, () => res.destroy()); } else whole();
  } else if (mode === 'short') {
    // the first answer is complete as far as HTTP goes, but holds only half the file
    if (nth === 1) { res.writeHead(200, { ...wav, 'content-length': half.length }); res.end(half); } else whole();
  } else if (mode === 'slow') {
    // a thin line: the file arrives in pieces, the long room tone much later than the clicks
    const pieces = 10;
    const pauseMs = file === 'room_tone.wav' ? 120 : 12;
    const step = Math.ceil(bytes.length / pieces);
    res.writeHead(200, { ...wav, 'content-length': bytes.length });
    let sent = 0;
    const next = () => {
      if (res.destroyed) return;
      if (sent >= bytes.length) { res.end(); return; }
      res.write(bytes.subarray(sent, sent + step));
      sent += step;
      setTimeout(next, pauseMs);
    };
    next();
  } else if (mode === 'stall') {
    // the answer begins and then nothing more comes
    res.writeHead(200, { ...wav, 'content-length': bytes.length });
    res.write(bytes.subarray(0, 1000));
  } else if (mode === 'html') {
    // a server that answers every path with its page
    res.writeHead(200, { ...head, 'content-type': 'text/html; charset=utf-8' });
    res.end('<!DOCTYPE html><title>DEFCON Board</title>');
  } else if (mode === 'missing') {
    res.writeHead(404, { ...head, 'content-type': 'text/plain' });
    res.end('not found');
  } else {
    whole();
  }
}

function startServer() {
  server = http.createServer((req, res) => {
    // no caching, so that every request is seen here; any origin, for the sandboxed iframe (origin "null")
    const head = { 'cache-control': 'no-store', 'access-control-allow-origin': '*' };
    let pathname;
    try { pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname); } catch { res.writeHead(400, head); res.end(); return; }
    const nth = (hits.get(pathname) || 0) + 1;
    hits.set(pathname, nth);
    if (PAGES.has(pathname)) {
      const body = Buffer.from(PAGES.get(pathname));
      res.writeHead(200, { ...head, 'content-type': MIME['.html'], 'content-length': body.length });
      res.end(body);
      return;
    }
    const net = /^\/net\/([a-z]+)\/audio\/([a-z0-9_]+\.wav)$/.exec(pathname);
    if (net) { serveFaulty(net[1], net[2], nth, res, head); return; }
    const file = path.join(APP, path.normalize(pathname));
    if (!file.startsWith(APP + path.sep)) { res.writeHead(403, head); res.end('forbidden'); return; }
    fs.stat(file, (err, stat) => {
      if (err || !stat.isFile()) { res.writeHead(404, { ...head, 'content-type': 'text/plain' }); res.end('not found'); return; }
      res.writeHead(200, { ...head, 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'content-length': stat.size });
      fs.createReadStream(file).pipe(res);
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${server.address().port}/`;
      resolve();
    });
  });
}

const hitsOf = (prefix) => [...hits].filter(([p]) => p.startsWith(prefix)).map(([, n]) => n);

// ---------------------------------------------------------------------------------------------------------
// code that runs in the page
// ---------------------------------------------------------------------------------------------------------

/** Installs window.T: the engine, the measurements and an offline renderer. */
async function installHelpers() {
  const A = await import('./src/audio/index.js');
  const M = await import('./src/audio/measure.js');
  const W = await import('./src/audio/wav.js');
  const SR = A.SAMPLE_RATE;
  const cache = new Map();

  /** A sound file read with the engine's WAV reader, and its numbers. */
  async function asset(file) {
    if (!cache.has(file)) {
      const response = await fetch('audio/' + file);
      if (!response.ok) throw new Error(file + ': HTTP ' + response.status);
      const bytes = new Uint8Array(await response.arrayBuffer());
      const wav = W.parseWav(bytes);
      cache.set(file, { file, bytes, wav, channels: wav.channelData, frames: wav.frames, info: M.describe(wav.channelData, wav.sampleRate) });
    }
    return cache.get(file);
  }

  /** A random source that replays a list, then gives 0.5 (no variation). */
  function replay(list) {
    let i = 0;
    const fn = () => (i < list.length ? list[i++] : 0.5);
    fn.used = () => i;
    return fn;
  }

  /**
   * Render what the engine puts out. events/now go to handle() at time 0; steps: [{ at (s), setting: [key,
   * value] | call: 'disable' | 'enable' | events: [...] }] are applied at that time of the rendering.
   * bypass: the context has no compressor and no wave shaper, so the engine leaves its output stage out.
   * noDelay: the context has no DelayNode, so the limiter is in the path from the first sample on.
   * sampleRate: of the context (the files stay at 48 kHz; the browser converts while playing).
   */
  async function render({ events = [], now = 0, settings = {}, seconds = 1, randoms = [], bypass = false, noDelay = false, baseUrl = 'audio/', steps = [], load, sampleRate = SR }) {
    const context = new OfflineAudioContext(2, Math.round(seconds * sampleRate), sampleRate);
    if (bypass) {
      context.createDynamicsCompressor = undefined;
      context.createWaveShaper = undefined;
    }
    if (noDelay) context.createDelay = undefined;
    const voices = [];
    const random = replay(randoms);
    const audio = A.createAudio({
      context, baseUrl, settings, random, load,
      onVoice: (v) => voices.push({ sound: v.sound, file: v.file, take: v.take, rate: v.rate, gainDb: v.gainDb, when: v.when, start: v.start, late: v.late, time: v.event.time }),
    });
    const loaded = await audio.preload();
    const on = await audio.enable();
    const stateAfterEnable = audio.state;
    const started = audio.handle(events, now);
    const stepResults = [];
    for (const step of steps) {
      context.suspend(step.at).then(() => {
        const r = { at: step.at, currentTime: context.currentTime };
        if (step.setting) r.ok = audio.setSetting(step.setting[0], step.setting[1]);
        if (step.call === 'disable') audio.disable();
        if (step.call === 'enable') audio.enable().then((ok) => { r.ok = ok; });
        if (step.events) r.started = audio.handle(step.events, step.at * 1000);
        r.state = audio.state;
        stepResults.push(r);
        context.resume();
      });
    }
    const buffer = await context.startRendering();
    const channels = [];
    for (let c = 0; c < buffer.numberOfChannels; c++) channels.push(buffer.getChannelData(c));
    return { audio, channels, voices, loaded, on, started, stateAfterEnable, stepResults, info: audio.info(), randomsUsed: random.used() };
  }

  /** Largest |a[i + shift] - b[i]| over both channels for i in [from, to) of b. */
  function maxDiff(a, b, shift, from, to) {
    let worst = 0;
    let at = -1;
    for (let c = 0; c < a.length; c++) {
      const x = a[c];
      const y = b[c];
      for (let i = from; i < to; i++) {
        const d = Math.abs(x[i + shift] - y[i]);
        if (d > worst) { worst = d; at = i; }
      }
    }
    return { value: worst, at };
  }

  const slice = (channels, from, to) => channels.map((x) => x.subarray(Math.max(0, from), Math.min(x.length, to)));

  /**
   * x played `rate` times as fast, starting at the fractional sample position `frac`: `count` samples,
   * band-limited interpolation (Hann-windowed sinc over +-32 samples). The yardstick for the browser's resampler.
   */
  function resampleIdeal(x, rate, frac, count, half = 32) {
    const out = new Float64Array(count);
    for (let j = 0; j < count; j++) {
      const pos = (frac + j) * rate;
      const i0 = Math.floor(pos);
      const t = pos - i0;
      let sum = 0;
      for (let k = -half + 1; k <= half; k++) {
        const i = i0 + k;
        if (i < 0 || i >= x.length) continue;
        const d = t - k;
        const sinc = d === 0 ? 1 : Math.sin(Math.PI * d) / (Math.PI * d);
        sum += x[i] * sinc * (0.5 + 0.5 * Math.cos(Math.PI * d / half));
      }
      out[j] = sum;
    }
    return out;
  }

  /** Power of a spectrum between two frequencies. */
  function bandPower(spec, loHz, hiHz) {
    let sum = 0;
    for (let b = Math.max(1, Math.ceil(loHz / spec.binHz)); b < spec.power.length && b * spec.binHz < hiHz; b++) sum += spec.power[b];
    return sum;
  }

  window.T = { A, M, W, SR, asset, replay, render, maxDiff, slice, resampleIdeal, bandPower, D: Math.round(A.LIMITER_LOOKAHEAD_S * SR) };
  return { sounds: Object.fromEntries(Object.entries(A.SOUNDS).map(([name, def]) => [name, def.files.length])), delayFrames: window.T.D };
}

/**
 * The script of the real-time test page. It tries to start sound without a gesture while the page loads,
 * reports with console.log (the test must not touch the page before that: a script evaluated by the test
 * runner counts as a user gesture), and then offers the things a real page has: a sound button, key presses,
 * a simulation loop.
 */
async function gesturePageMain() {
  const out = (step, data) => console.log('AUDIO-TEST ' + JSON.stringify(Object.assign({ step }, data)));
  try {
    const params = new URLSearchParams(location.search);
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    // every AudioContext this page makes is counted
    const Real = window.AudioContext;
    const made = [];
    window.AudioContext = class extends Real {
      constructor(...args) { super(...args); made.push(this); }
    };
    const A = await import('./src/audio/index.js');
    const S = await import('./src/sim/index.js');
    const voices = [];
    const options = {
      baseUrl: 'audio/',
      settings: { tick: true },
      onVoice: (v) => voices.push({ sound: v.sound, file: v.file, when: v.when, start: v.start, late: v.late, time: v.event.time, rate: v.rate, gainDb: v.gainDb }),
    };
    const browserOnly = params.get('guard') === 'browser';
    if (browserOnly) {
      // as in a browser without navigator.userActivation: the engine cannot know, the browser's policy decides
      options.isUserActive = () => undefined;
      options.startTimeoutMs = 600;
    }
    const audio = A.createAudio(options);
    const brief = () => {
      const info = audio.info();
      return {
        state: audio.state, made: made.length, contextState: info.contextState, sampleRate: info.sampleRate,
        contextStates: made.map((c) => c.state), currentTime: audio.context ? audio.context.currentTime : null,
        refused: info.refusedWithoutGesture, lastError: info.lastError, fetched: performance.getEntriesByType('resource').filter((e) => /\.wav$/.test(e.name)).length,
        active: navigator.userActivation ? navigator.userActivation.isActive : null,
        hasBeenActive: navigator.userActivation ? navigator.userActivation.hasBeenActive : null,
      };
    };
    window.__audio = audio;
    window.__brief = brief;
    window.__voices = voices;
    window.__info = () => audio.info();
    /**
     * How unevenly currentTime advances, watched for `ms` milliseconds: the audio device asks for a buffer at
     * a time, and the clock then jumps by that much at once. Returns the largest jump within 0.5 ms of wall
     * time and how far the audio clock strays from a straight line against the wall clock (both in ms).
     */
    window.__clockSteps = (ms) => {
      const context = audio.context;
      const begin = performance.now();
      let last = context.currentTime;
      let lastAt = begin;
      let burst = 0;
      let largest = 0;
      let lo = Infinity;
      let hi = -Infinity;
      let updates = 0;
      for (;;) {
        const at = performance.now();
        if (at - begin >= ms) break;
        const t = context.currentTime;
        if (t !== last) {
          updates++;
          burst = at - lastAt < 0.5 ? burst + (t - last) * 1000 : (t - last) * 1000;
          if (burst > largest) largest = burst;
          last = t;
          lastAt = at;
        }
        const d = t * 1000 - at;
        if (d < lo) lo = d;
        if (d > hi) hi = d;
      }
      return { updates, largest, stray: hi - lo };
    };

    // 1. while the page loads: there has been no gesture
    const atLoad = await audio.enable();
    const started = audio.handle([{ type: 'relay', action: 'make', time: Date.now(), level: 3 }], Date.now());
    out('load', Object.assign({ ok: atLoad, started }, brief()));
    // 2. later, from a timer, and through the setting: still no gesture
    await wait(200);
    const fromTimer = await audio.enable();
    const viaSetting = audio.setSetting('sound', true);
    await wait(browserOnly ? 900 : 300); // (without its own check the engine waits startTimeoutMs for the browser)
    audio.handle([{ type: 'tick', time: Date.now() }], Date.now());
    out('timer', Object.assign({ ok: fromTimer, viaSetting, voices: voices.length }, brief()));

    // 3. the sound button: enable() inside the click
    let clicks = 0;
    document.getElementById('sound').addEventListener('click', async (event) => {
      const n = ++clicks;
      const before = audio.state;
      let promise;
      if (before === 'running' || before === 'starting') { audio.disable(); promise = Promise.resolve(false); } else promise = audio.enable();
      const sync = brief(); // right after the call, still inside the click
      const ok = await promise;
      out('click', Object.assign({ n, ok, trusted: event.isTrusted, before, sync }, brief()));
    });

    // 4. a simulation driven the way the app drives it: animation frames while something moves, otherwise a
    //    timer to the next change; level keys 1..5
    let plate = null;
    try {
      // the smallest plate tier says which emitters exist; any plate will do
      const index = await (await fetch('plates/index.json')).json();
      const tier = index.tiers.slice().sort((a, b) => a.width - b.width)[0];
      const manifest = await (await fetch('plates/' + tier.path)).json();
      plate = { tier: tier.tier, emitterIds: manifest.emitters.map((e) => e.id), defaults: manifest.defaults || {} };
    } catch (err) {
      plate = null; // the device's own emitter list
    }
    let sim = null;
    let raf = 0;
    let timer = 0;
    let log = null;
    const clock = () => Date.now();
    const step = (kind) => {
      if (!sim) return;
      const now = clock();
      const r = sim.advance(now);
      const n = audio.handle(r.events, now);
      log.count[kind]++;
      log.sounds += n;
      for (const e of r.events) log.events.push({ type: e.type, action: e.action, time: e.time, seen: now });
      cancelAnimationFrame(raf);
      clearTimeout(timer);
      if (!r.settled) raf = requestAnimationFrame(() => step('frame'));
      else timer = setTimeout(() => step('wake'), sim.nextWake(now));
    };
    window.addEventListener('keydown', (event) => {
      if (sim && event.key >= '1' && event.key <= '5') {
        const now = clock();
        log.keys.push({ key: event.key, at: now });
        sim.setLevel(Number(event.key), now);
        step('key');
      }
    });
    window.__loop = {
      start() {
        voices.length = 0;
        log = { count: { start: 0, frame: 0, wake: 0, key: 0 }, keys: [], sounds: 0, events: [], startedAt: clock(), contextStart: audio.context.currentTime, wallStart: performance.now() };
        sim = S.createSim(plate ? { now: clock(), emitterIds: plate.emitterIds, defaults: plate.defaults } : { now: clock() });
        step('start');
        return { plate: plate ? plate.tier : null, emitters: plate ? plate.emitterIds.length : null, level: sim.view(clock()).level };
      },
      stop() {
        cancelAnimationFrame(raf);
        clearTimeout(timer);
        const result = Object.assign({}, log, {
          voices: voices.slice(), wallMs: performance.now() - log.wallStart, contextS: audio.context.currentTime - log.contextStart,
          level: sim.view(clock()).level, info: audio.info(),
        });
        sim = null;
        return result;
      },
    };
    out('ready', brief());
  } catch (err) {
    out('error', { message: String((err && err.stack) || err) });
  }
}

const PAGE_HEAD = '<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8"><title>audio test</title></head>\n<body style="background:#111;color:#ccc">\n';
PAGES.set('/__audio_test.html', `${PAGE_HEAD}<button id="sound" type="button">Sound</button>\n</body></html>\n`);
PAGES.set('/__audio_gesture.html', `${PAGE_HEAD}<button id="sound" type="button">Sound</button> <button id="other" type="button">Something else</button>\n`
  + `<script type="module">\n(${gesturePageMain.toString()})();\n</script>\n</body></html>\n`);
PAGES.set('/__audio_frame.html', `${PAGE_HEAD}<p>host page</p>\n`
  + '<iframe id="frame" sandbox="allow-scripts" src="__audio_gesture.html?frame=1" style="width:600px;height:160px;border:1px solid #444"></iframe>\n</body></html>\n');

// ---------------------------------------------------------------------------------------------------------
// browser
// ---------------------------------------------------------------------------------------------------------
let browser = null;
let browserError = null;
let shared = null; // the page of the offline tests

async function openPage(pathname, { helpers = false } = {}) {
  if (!browser) throw new Error(`no browser: ${browserError || 'not started'}`);
  const context = await browser.newContext({ viewport: { width: 800, height: 400 } });
  const page = await context.newPage();
  const problems = [];
  const messages = [];
  page.on('console', (message) => {
    const text = message.text();
    if (text.startsWith('AUDIO-TEST ')) {
      try { messages.push(JSON.parse(text.slice(11))); } catch { problems.push(`unreadable message: ${text}`); }
    } else if (message.type() === 'error') problems.push(`console: ${text}`);
  });
  page.on('pageerror', (err) => problems.push(`page error: ${err.message}`));
  await page.goto(base + pathname);
  let facts = null;
  if (helpers) facts = await page.evaluate(installHelpers);
  const message = (step, timeoutMs = 15000, nth = 1) => until(() => {
    const failed = messages.find((m) => m.step === 'error');
    if (failed) throw new Error(`the test page failed: ${failed.message}`);
    return messages.filter((m) => m.step === step)[nth - 1];
  }, timeoutMs, `the page to report "${step}"`);
  return { context, page, problems, messages, message, facts, close: () => context.close() };
}

/** Open a real-time test page, run the case, close the page; a failure carries what the page reported. */
async function withPage(pathname, fn) {
  const p = await openPage(pathname);
  try {
    return await fn(p);
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    error.message += ` | the page reported: ${JSON.stringify(p.messages).slice(0, 2500)} | page problems: ${JSON.stringify(p.problems).slice(0, 600)}`;
    throw error;
  } finally {
    await p.close();
  }
}

async function sharedPage() {
  if (!shared) shared = await openPage('__audio_test.html', { helpers: true });
  return shared;
}

/** No errors in the console, no uncaught exceptions; `allowed` matches the ones a case provokes on purpose. */
function assertClean(p, allowed = null) {
  const bad = p.problems.filter((text) => !(allowed && allowed.test(text)));
  p.problems.length = 0;
  assert.deepEqual(bad, [], 'errors in the page');
}

// ---------------------------------------------------------------------------------------------------------
// cases
// ---------------------------------------------------------------------------------------------------------
test('headless Chromium runs the engine modules; Web Audio renders offline at 48 kHz', async () => {
  const p = await sharedPage();
  const facts = await p.page.evaluate(async () => {
    const { A, SR } = window.T;
    const context = new OfflineAudioContext(2, 480, SR);
    const buffer = await context.startRendering();
    return {
      userAgent: navigator.userAgent, sampleRate: buffer.sampleRate, length: buffer.length,
      userActivation: typeof navigator.userActivation, compressor: typeof context.createDynamicsCompressor, shaper: typeof context.createWaveShaper,
      suspend: typeof context.suspend, defaults: A.DEFAULT_SETTINGS, buses: A.BUS_GAIN_DB, lookahead: A.LOOKAHEAD_S,
      secure: window.isSecureContext,
    };
  });
  assert.equal(facts.sampleRate, 48000);
  assert.equal(facts.length, 480);
  assert.deepEqual([facts.userActivation, facts.compressor, facts.shaper, facts.suspend], ['object', 'function', 'function', 'function']);
  assert.ok(p.facts.sounds.relayOn >= 3 && p.facts.sounds.relayOff >= 3 && p.facts.sounds.tick >= 3 && p.facts.sounds.roomTone === 1);
  assert.equal(p.facts.delayFrames, 288);
  assertClean(p);
  note(`${(/(HeadlessChrome|Chrome)\/[\d.]+/.exec(facts.userAgent) || [facts.userAgent])[0]}, launch flag --autoplay-policy=document-user-activation-required`);
  note(`defaults ${JSON.stringify(facts.defaults)}, bus gains ${JSON.stringify(facts.buses)} dB, look-ahead ${facts.lookahead * 1000} ms`);
});

test('T7: every event sound through the engine (each take, extremes of the variation): not silent, no clipping, bounded', async () => {
  const p = await sharedPage();
  const variants = [
    { name: 'neutral', uRate: 0.5, uGain: 0.5 },
    { name: 'high and loud', uRate: 1 - 2 ** -53, uGain: 1 - 2 ** -53 },
    { name: 'low and quiet', uRate: 0, uGain: 0 },
  ];
  const rows = await p.page.evaluate(async ({ variants }) => {
    const { A, M, SR, D, asset, render, slice, resampleIdeal, bandPower } = window.T;
    // 400 ms after the start of the context: the limiter is in the path (it is bypassed for the first 270 ms)
    const EVENTS = {
      relayOff: { type: 'relay', action: 'break', time: 400, level: 3 },
      relayOn: { type: 'relay', action: 'make', time: 400, level: 3 },
      tick: { type: 'tick', time: 400, remaining: 1000 },
    };
    const rows = [];
    for (const sound of Object.keys(EVENTS)) {
      const files = A.SOUNDS[sound].files;
      for (let k = 0; k < files.length; k++) {
        for (const variant of variants) {
          const settings = { roomTone: false, relay: sound !== 'tick', tick: sound === 'tick' };
          const r = await render({ events: [EVENTS[sound]], settings, seconds: 1.05, randoms: [(k + 0.5) / files.length, variant.uRate, variant.uGain] });
          if (r.voices.length !== 1) { rows.push({ sound, file: files[k], variant: variant.name, voices: r.voices.length, on: r.on, loaded: r.loaded, error: r.info.lastError }); continue; }
          const v = r.voices[0];
          const a = await asset(v.file);
          const out = r.channels;
          const total = out[0].length;
          const ext = M.extent(out);
          const assetExt = M.extent(a.channels);
          const pk = M.peak(out);
          const first = Math.ceil(v.start * SR - 1e-6); // the first frame the source puts out
          const length = Math.ceil(a.frames / v.rate);
          const d = M.describe(slice(out, first + D, first + D + length), SR);
          // the longest run of equal samples near the top (a clipped signal has flat tops)
          let flat = 1;
          for (const x of out) {
            let run = 1;
            for (let i = 1; i < total; i++) {
              if (x[i] === x[i - 1] && Math.abs(x[i]) > 0.5 * pk.value) { run++; if (run > flat) flat = run; } else run = 1;
            }
          }
          // what should come out: the file at this rate (linear interpolation, as the browser resamples),
          // times the gains, after the delay of the limiter
          const bus = sound === 'tick' ? 'tick' : 'relay';
          const gain = Math.pow(10, (A.BUS_GAIN_DB[bus] + v.gainDb) / 20) * A.levelToGain(A.DEFAULT_SETTINGS.volume);
          const frac = first - v.start * SR;
          const expected = [0, 1].map((c) => {
            const x = a.channels[c];
            const e = [];
            for (let j = 0; ; j++) {
              const pos = (frac + j) * v.rate;
              const i = Math.floor(pos);
              if (i + 1 >= a.frames) break;
              e.push((x[i] + (x[i + 1] - x[i]) * (pos - i)) * gain);
            }
            return e;
          });
          // the gain of the output stage (least squares), and what is left when that gain is taken out
          let sye = 0;
          let see = 0;
          for (let c = 0; c < 2; c++) for (let j = 0; j < expected[c].length; j++) { sye += out[c][first + D + j] * expected[c][j]; see += expected[c][j] * expected[c][j]; }
          const stageGain = sye / see;
          let modelPeak = 0;
          let modelPeakAt = -1;
          for (let c = 0; c < 2; c++) for (let j = 0; j < expected[c].length; j++) if (Math.abs(expected[c][j]) > modelPeak) { modelPeak = Math.abs(expected[c][j]); modelPeakAt = j; }
          let worst = 0;
          for (let c = 0; c < 2; c++) for (let j = 0; j < expected[c].length; j++) worst = Math.max(worst, Math.abs(out[c][first + D + j] - stageGain * expected[c][j]));
          // how far the browser's resampling is from band-limited resampling (the first 150 ms, where the sound is)
          let ideal = null;
          if (v.rate !== 1) {
            const count = Math.min(length, 7200);
            const perfect = [0, 1].map((c) => resampleIdeal(a.channels[c], v.rate, frac, count).map((e) => e * gain));
            const got = slice(out, first + D, first + D + count);
            let err = 0;
            let ref = 0;
            for (let c = 0; c < 2; c++) for (let j = 0; j < count; j++) { err += (got[c][j] - perfect[c][j]) ** 2; ref += perfect[c][j] ** 2; }
            const sg = M.spectrum(got, SR);
            const sp = M.spectrum(perfect, SR);
            const bands = [[20, 4000], [4000, 8000], [8000, 12000], [12000, 16000], [16000, 24000]].map(([lo, hi]) => 10 * Math.log10(bandPower(sg, lo, hi) / bandPower(sp, lo, hi)));
            ideal = {
              residualDb: 10 * Math.log10(err / ref), bands, rmsDb: 10 * Math.log10(M.rms(got) ** 2 / (ref / (2 * count))),
              peakDb: M.toDb(M.peak(got).value / M.peak(perfect).value), centroid: M.centroids(sg).centroid / M.centroids(sp).centroid,
              highShare: 10 * Math.log10(bandPower(sp, 8000, 24000) / bandPower(sp, 20, 24000)),
            };
          }
          rows.push({
            sound, file: v.file, take: v.take, wanted: k, variant: variant.name, voices: 1, started: r.started, on: r.on, loaded: r.loaded,
            state: r.stateAfterEnable, rate: v.rate, gainDb: v.gainDb, when: v.when, start: v.start, late: v.late,
            total, first: ext.first, last: ext.last, expectedFirst: first + D, expectedEnd: first + D + length,
            assetFirst: assetExt.first, assetLast: assetExt.last,
            peak: pk.value, peakAtMs: pk.index / SR * 1000, truePeak: M.truePeak(slice(out, first + D, first + D + length)),
            rmsDb: d.rmsDb, centroidHz: d.centroidHz, t60Ms: d.t60Ms, flat, worst, stageGain, modelPeak, gain,
            peakIndex: pk.index, modelPeakIndex: first + D + modelPeakAt,
            highDb: M.bandDb(M.spectrum(slice(out, first + D, first + D + length), SR), 8000, 24000) - M.bandDb(M.spectrum(a.channels, SR), 8000, 24000),
            ideal,
            assetPeak: Math.pow(10, a.info.peakDb / 20), assetTruePeak: M.truePeak(a.channels), assetRmsDb: a.info.rmsDb, assetCentroidHz: a.info.centroidHz,
            assetFrames: a.frames, assetPeakAtMs: a.info.peakAtMs, limiter: r.info.limiter, softClip: r.info.softClip,
          });
        }
      }
    }
    return rows;
  }, { variants });
  assertClean(p);

  const takes = p.facts.sounds;
  assert.equal(rows.length, (takes.relayOff + takes.relayOn + takes.tick) * variants.length);
  const SR = 48000;
  let worstExact = 0;
  let worstLevel = 0;
  let worstStage = 0;
  for (const r of rows) {
    const id = `${r.file} (${r.variant})`;
    assert.equal(r.voices, 1, `${id}: ${r.voices} voices; ${r.error || ''}`);
    assert.deepEqual([r.on, r.loaded, r.started, r.state, r.limiter, r.softClip], [true, true, 1, 'running', true, true], id);
    assert.equal(r.take, r.wanted, `${id}: the take that was asked for`);
    assert.equal(r.late, 0, id);
    // the variation that was asked for
    const wantRate = r.variant === 'neutral' ? 1 : (r.variant === 'high and loud' ? 1.02 : 0.98);
    const wantDb = r.variant === 'neutral' ? 0 : (r.variant === 'high and loud' ? 1.5 : -1.5);
    assert.ok(Math.abs(r.rate - wantRate) < 1e-12 && Math.abs(r.gainDb - wantDb) < 1e-12, `${id}: rate ${r.rate}, ${r.gainDb} dB`);
    // the right instant: event at 400 ms, + 40 ms look-ahead, the file starts 0.5 ms (of the file) before it
    assert.ok(Math.abs(r.when - 0.44) < 1e-12, `${id}: when ${r.when}`);
    assert.ok(Math.abs(r.start - (0.44 - 0.0005 / r.rate)) < 1e-12, `${id}: start ${r.start}`);
    const expectedPeak = r.assetPeak * r.gain;
    // NOT SILENT
    assert.ok(toDb(r.peak) > -40, `${id}: peak ${fmt(toDb(r.peak))} dBFS`);
    assert.ok(r.rmsDb > -75, `${id}: RMS ${fmt(r.rmsDb)} dBFS`);
    // ... and at the level the gain staging says. At a rate other than 1 the samples are interpolated between
    // those of the file (linearly, in this browser), which can only lower the highest one.
    const levelError = toDb(r.peak) - toDb(expectedPeak);
    worstLevel = Math.min(worstLevel, levelError);
    assert.ok(Math.abs(toDb(r.peak) - toDb(r.modelPeak)) < 0.001, `${id}: peak ${fmt(toDb(r.peak), 3)} dBFS, file x rate x gain gives ${fmt(toDb(r.modelPeak), 3)}`);
    assert.ok(r.variant === 'neutral' ? Math.abs(levelError) < 0.001 : (levelError > -1 && levelError < 0.001), `${id}: peak ${fmt(toDb(r.peak))} dBFS, the file's peak x gain is ${fmt(toDb(expectedPeak))}`);
    // (at a rate other than 1 the browser's resampler takes a little off the top of the spectrum)
    const rmsError = r.rmsDb - (r.assetRmsDb + toDb(r.gain));
    assert.ok(r.variant === 'neutral' ? Math.abs(rmsError) < 0.001 : (rmsError > -0.3 && rmsError < 0.05), `${id}: RMS ${fmt(r.rmsDb)} dBFS, expected ${fmt(r.assetRmsDb + toDb(r.gain))}`);
    // NO CLIPPING: far from full scale also between the samples, no flat tops, not louder than the file
    assert.ok(r.peak < 0.5 && r.truePeak < 0.5, `${id}: peak ${r.peak}, true peak ${r.truePeak}`);
    assert.ok(r.truePeak <= r.assetTruePeak * r.gain * 1.02, `${id}: true peak ${r.truePeak}, the file gives ${r.assetTruePeak * r.gain}`);
    assert.ok(r.flat <= 2, `${id}: ${r.flat} equal samples in a row at the top`);
    // BOUNDED DURATION: starts where it should, is over when the file is over, then exact silence
    assert.ok(r.first >= r.expectedFirst && r.first <= r.expectedFirst + 8, `${id}: first sound at frame ${r.first}, expected ${r.expectedFirst}`);
    assert.ok(r.last < r.expectedEnd + 2, `${id}: still sounding at frame ${r.last}, the file ends at ${r.expectedEnd}`);
    const seconds = (r.last - r.first + 1) / SR;
    assert.ok(seconds <= r.assetFrames / SR / r.rate + 0.001 && seconds < 0.5, `${id}: ${seconds} s long`);
    assert.ok(r.total - r.last > 0.1 * SR, `${id}: silence at the end of the rendering`);
    assert.ok(r.t60Ms < 340, `${id}: down 60 dB after ${fmt(r.t60Ms, 0)} ms`);
    // the peak is where the file has it (at another rate: where the interpolated file has it)
    assert.equal(r.peakIndex, r.modelPeakIndex, `${id}: peak at sample ${r.peakIndex}`);
    if (r.variant === 'neutral') assert.ok(Math.abs(r.peakAtMs - (r.expectedFirst / SR * 1000 + r.assetPeakAtMs)) < 0.03, `${id}: peak at ${r.peakAtMs} ms`);
    // pitch: the sound is the file played `rate` times as fast: its length is that of the file divided by the
    // rate (to the sample), and the samples are the file's, interpolated (the comparison at the end)
    const sounding = r.last - r.first;
    assert.ok(Math.abs(sounding - (r.assetLast - r.assetFirst) / r.rate) <= 3, `${id}: ${sounding + 1} samples, the file has ${r.assetLast - r.assetFirst + 1} at rate ${r.rate}`);
    // spectrum: at rate 1 that of the file. Otherwise the browser resamples (this one by linear interpolation);
    // measured against band-limited resampling of the same file: the same sound up to 4 kHz, a little less
    // above, the difference well below the sound itself
    if (r.variant === 'neutral') {
      assert.ok(Math.abs(r.centroidHz - r.assetCentroidHz) < 1 && Math.abs(r.highDb) < 0.01, `${id}: centroid ${r.centroidHz} Hz, file ${r.assetCentroidHz} Hz`);
    } else {
      const q = r.ideal;
      assert.ok(Math.abs(q.bands[0]) < 0.1 && Math.abs(q.rmsDb) < 0.2, `${id}: below 4 kHz ${fmt(q.bands[0], 3)} dB, RMS ${fmt(q.rmsDb, 3)} dB re band-limited resampling`);
      assert.ok(q.bands[1] > -1 && q.bands[1] < 0.5 && q.bands[2] > -3 && q.bands[2] < 1, `${id}: 4-8 kHz ${fmt(q.bands[1])} dB, 8-12 kHz ${fmt(q.bands[2])} dB re band-limited resampling`);
      assert.ok(q.residualDb < -20, `${id}: differs from band-limited resampling by ${fmt(q.residualDb, 1)} dB re the sound`);
      assert.ok(q.peakDb > -1.5 && q.peakDb < 0.5, `${id}: peak ${fmt(q.peakDb)} dB re band-limited resampling`);
    }
    // sample for sample what the file, the rate and the gains give: the output stage (limiter, soft clip)
    // only has its own gain, 0.0001 dB under unity in this browser, and adds nothing
    worstExact = Math.max(worstExact, r.worst);
    worstStage = Math.max(worstStage, Math.abs(toDb(r.stageGain)));
    assert.ok(Math.abs(r.stageGain - 1) < 5e-5, `${id}: gain of the output stage ${r.stageGain}`);
    assert.ok(r.worst < 1e-6, `${id}: differs from file x rate x gain by ${r.worst}`);
  }
  for (const sound of ['relayOff', 'relayOn', 'tick']) {
    const list = rows.filter((r) => r.sound === sound);
    note(`${sound} (${takes[sound]} takes x ${variants.length}): ${range(list.map((r) => (r.last - r.first + 1) / SR), 3)} s, peak ${range(list.map((r) => toDb(r.peak)))} dBFS, true peak up to ${fmt(Math.max(...list.map((r) => toDb(r.truePeak))))}, RMS ${range(list.map((r) => r.rmsDb))} dBFS, centroid ${range(list.map((r) => r.centroidHz), 0)} Hz, down 60 dB after ${range(list.map((r) => r.t60Ms), 0)} ms`);
  }
  note(`as heard at the default volume, no variation: ${rows.filter((r) => r.variant === 'neutral').map((r) => `${r.file.replace('.wav', '')} ${fmt((r.last - r.first + 1) / SR, 3)} s peak ${fmt(toDb(r.peak))} rms ${fmt(r.rmsDb)} dBFS centroid ${fmt(r.centroidHz, 0)} Hz`).join(', ')}`);
  const varied = rows.filter((r) => r.variant !== 'neutral');
  for (const group of [['relayOff', 'relayOn'], ['tick']]) {
    const list = varied.filter((r) => group.includes(r.sound)).map((r) => r.ideal);
    note(`pitch variation by the browser's resampler (linear interpolation) against band-limited resampling, ${group.join('/')}: difference ${range(list.map((q) => q.residualDb), 1)} dB re the sound; level below 4 kHz ${range(list.map((q) => q.bands[0]), 3)} dB, 4-8 kHz ${range(list.map((q) => q.bands[1]))} dB, 8-12 kHz ${range(list.map((q) => q.bands[2]))} dB, 12-16 kHz ${range(list.map((q) => q.bands[3]))} dB, above 16 kHz ${range(list.map((q) => q.bands[4]))} dB (the part above 8 kHz is ${range(list.map((q) => q.highShare), 1)} dB of the sound); RMS ${range(list.map((q) => q.rmsDb), 3)} dB, highest sample ${range(list.map((q) => q.peakDb))} dB, centroid ${range(list.map((q) => (q.centroid - 1) * 100), 1)} %`);
  }
  note(`first sound ${fmt((rows[0].first / SR - rows[0].start) * 1000, 2)} ms after the scheduled start (limiter look-ahead 6 ms); gain of limiter + soft clip within ${worstStage.toExponential(1)} dB of unity, largest difference to file x rate x gain after that ${worstExact.toExponential(1)}; resampling lowers the highest sample by up to ${fmt(-worstLevel, 2)} dB`);
});

test('a level change: drop-out and pull-in exactly 12 ms apart, and nothing but their sum', async () => {
  const p = await sharedPage();
  const r = await p.page.evaluate(async () => {
    const { M, SR, D, render, maxDiff } = window.T;
    const settings = { roomTone: false };
    const u = [0.3, 0.9, 0.2, 0.7, 0.1, 0.8]; // take, rate, level of the drop-out, then of the pull-in
    const brk = { type: 'relay', action: 'break', time: 400, level: 3 };
    const mk = { type: 'relay', action: 'make', time: 412, level: 2 };
    const pair = await render({ events: [brk, mk], settings, seconds: 1.1, randoms: u });
    const a = await render({ events: [brk], settings, seconds: 1.1, randoms: u.slice(0, 3) });
    const b = await render({ events: [mk], settings, seconds: 1.1, randoms: u.slice(3) });
    const n = pair.channels[0].length;
    const sum = [0, 1].map((c) => Float32Array.from(a.channels[c], (x, i) => x + b.channels[c][i]));
    const onsetOf = (r) => M.extent(r.channels).first;
    return {
      voices: pair.voices, single: [a.voices[0], b.voices[0]], diff: maxDiff(pair.channels, sum, 0, 0, n).value,
      peak: M.peak(pair.channels).value, peakA: M.peak(a.channels).value, peakB: M.peak(b.channels).value,
      onsetA: onsetOf(a), onsetB: onsetOf(b), onsetPair: onsetOf(pair), last: M.extent(pair.channels).last, n, D,
      peakAtA: M.peak(a.channels).index, peakAtB: M.peak(b.channels).index,
    };
  });
  assertClean(p);
  assert.deepEqual(r.voices.map((v) => v.sound), ['relayOff', 'relayOn']);
  assert.ok(Math.abs(r.voices[1].when - r.voices[0].when - 0.012) < 1e-12, `distance ${(r.voices[1].when - r.voices[0].when) * 1000} ms`);
  assert.ok(Math.abs(r.voices[0].when - 0.44) < 1e-12);
  for (let i = 0; i < 2; i++) assert.deepEqual([r.single[i].file, r.single[i].rate, r.single[i].gainDb], [r.voices[i].file, r.voices[i].rate, r.voices[i].gainDb]);
  assert.ok(r.diff < 2e-6, `pair differs from the sum of the two sounds by ${r.diff}`);
  assert.equal(r.onsetPair, r.onsetA);
  // in the output: the pull-in begins 12 ms after the drop-out (each file starts 0.5 ms / rate before its instant)
  const onsetMs = (r.onsetB - r.onsetA) / 48;
  const expectMs = 12 + 0.5 / r.voices[0].rate - 0.5 / r.voices[1].rate;
  assert.ok(Math.abs(onsetMs - expectMs) < 0.1, `onsets ${onsetMs} ms apart, expected ${expectMs}`);
  assert.ok(r.peak < 0.5 && r.last < r.n - 4800);
  note(`scheduled ${fmt((r.voices[1].when - r.voices[0].when) * 1000, 9)} ms apart; in the output the pull-in begins ${fmt(onsetMs, 3)} ms after the drop-out and peaks ${fmt((r.peakAtB - r.peakAtA) / 48, 3)} ms after its peak; pair minus sum of the two ${r.diff.toExponential(1)}; peaks ${fmt(toDb(r.peakA))} and ${fmt(toDb(r.peakB))} dBFS, together ${fmt(toDb(r.peak))} dBFS`);
});

test('gain staging: the loudest realistic coincidence stays under the limiter, which then changes nothing', async () => {
  const p = await sharedPage();
  const r = await p.page.evaluate(async () => {
    const { A, M, SR, D, asset, render, maxDiff, slice } = window.T;
    // every level at its maximum; the loudest take of every sound at +1.5 dB; a drop-out, the pull-in 12 ms
    // later, a tick in the same instant as the pull-in, on top of the room tone
    const loudest = async (sound) => {
      let best = 0;
      let peak = -Infinity;
      for (let k = 0; k < A.SOUNDS[sound].files.length; k++) {
        const a = await asset(A.SOUNDS[sound].files[k]);
        if (a.info.peakDb > peak) { peak = a.info.peakDb; best = k; }
      }
      return (best + 0.5) / A.SOUNDS[sound].files.length;
    };
    const top = 1 - 2 ** -53;
    const randoms = [0.25, await loudest('relayOff'), 0.5, top, await loudest('relayOn'), 0.5, top, await loudest('tick'), 0.5, top];
    const settings = { volume: 1, relay: 1, tick: 1, roomTone: 1 };
    const events = [
      { type: 'relay', action: 'break', time: 1500, level: 3 }, { type: 'relay', action: 'make', time: 1512, level: 2 },
      { type: 'tick', time: 1512, remaining: 10 },
    ];
    const full = await render({ events, settings, seconds: 2.2, randoms });
    const bare = await render({ events, settings, seconds: 2.2, randoms, bypass: true });
    const n = full.channels[0].length;
    const from = Math.round(1.5 * SR);
    return {
      voices: full.voices, same: JSON.stringify(full.voices) === JSON.stringify(bare.voices), used: full.randomsUsed,
      limiter: [full.info.limiter, full.info.softClip, bare.info.limiter, bare.info.softClip],
      diff: maxDiff(full.channels, bare.channels, D, 0, n - D).value,
      peak: M.peak(full.channels).value, barePeak: M.peak(bare.channels).value, truePeak: M.truePeak(slice(bare.channels, from, from + 9600)),
      roomPeak: M.peak(bare.channels, 0, from).value, roomRmsDb: M.toDb(M.rms(bare.channels, Math.round(1.25 * SR), from)),
      reduction: full.info.limiterReductionDb, thresholdDb: A.LIMITER.thresholdDb,
    };
  });
  assertClean(p);
  assert.equal(r.used, 10, 'all ten random numbers were consumed in the expected order');
  assert.deepEqual(r.voices.map((v) => v.sound), ['relayOff', 'relayOn', 'tick']);
  assert.ok(r.voices.every((v) => Math.abs(v.gainDb - 1.5) < 1e-9 && v.rate === 1));
  assert.ok(r.same, 'both renderings played the same voices');
  assert.deepEqual(r.limiter, [true, true, false, false]);
  const threshold = dbToGain(r.thresholdDb);
  assert.ok(r.barePeak < threshold && r.truePeak < threshold, `the sum peaks at ${fmt(toDb(r.barePeak))} dBFS (true peak ${fmt(toDb(r.truePeak))}), the limiter starts at ${r.thresholdDb}`);
  // (the limiter of this browser has a gain of 1 - 1.5e-5 below its threshold; nothing else may differ)
  assert.ok(r.diff < 2e-5, `with and without the output stage differ by ${r.diff}`);
  assert.ok(Math.abs(toDb(r.peak) - toDb(r.barePeak)) < 1e-3);
  note(`all levels at maximum, loudest takes at +1.5 dB (${r.voices.map((v) => v.file.replace('.wav', '')).join(' + ')} + room tone): peak ${fmt(toDb(r.barePeak))} dBFS, true peak ${fmt(toDb(r.truePeak))} dBFS, limiter threshold ${r.thresholdDb} dBFS; output with limiter and soft clip minus output without: ${r.diff.toExponential(1)}; room tone alone peak ${fmt(toDb(r.roomPeak))} dBFS, RMS ${fmt(r.roomRmsDb)} dBFS`);
});

test('the first quarter of a second: a click right after the start is not attenuated by the limiter coming up', async () => {
  const p = await sharedPage();
  const r = await p.page.evaluate(async () => {
    const { A, M, SR, D, render, maxDiff } = window.T;
    // a relay dropping out in the instant sound comes on (heard from 46 ms), the next one at 150 ms (rings
    // through the crossfade to the limiter at 250..270 ms), room tone fading in underneath
    const settings = { volume: 1, roomTone: true };
    const events = [{ type: 'relay', action: 'break', time: 0, level: 3 }, { type: 'relay', action: 'make', time: 150, level: 2 }];
    const randoms = [0.4, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5];
    const engine = await render({ events, settings, seconds: 0.8, randoms });
    const bare = await render({ events, settings, seconds: 0.8, randoms, bypass: true });
    const direct = await render({ events, settings, seconds: 0.8, randoms, noDelay: true }); // limiter in from the first sample
    const n = engine.channels[0].length;
    const f = (s) => Math.round(s * SR);
    const first = [f(0.04), f(0.06)]; // the first click's loudest part, in the time of the undelayed rendering
    const gainAt = (r, from, to) => M.toDb(M.rms(r.channels, from + D, to + D)) - M.toDb(M.rms(bare.channels, from, to));
    // the same in a context that runs at 44.1 kHz (a browser that does not give the 48 kHz asked for): there
    // the limiter's look-ahead is 264 frames, not 6 ms, and the path around it has to be as long to the frame
    const rate2 = 44100;
    const D2 = A.limiterDelayFrames(rate2);
    const engine2 = await render({ events, settings, seconds: 0.8, randoms, sampleRate: rate2 });
    const bare2 = await render({ events, settings, seconds: 0.8, randoms, bypass: true, sampleRate: rate2 });
    const n2 = engine2.channels[0].length;
    const g = (s) => Math.round(s * rate2);
    const pk2 = M.peak(bare2.channels, g(0.04), g(0.06));
    const pk1 = M.peak(bare.channels, first[0], first[1]);
    const other = {
      rate: rate2, D: D2, sampleRate: engine2.info.sampleRate, frames: n2, errors: engine2.info.errors,
      same: JSON.stringify(engine2.voices) === JSON.stringify(engine.voices),
      diffEarly: maxDiff(engine2.channels, bare2.channels, D2, 0, g(0.25)).value,
      diffFade: maxDiff(engine2.channels, bare2.channels, D2, g(0.25), g(0.27)).value,
      diffLate: maxDiff(engine2.channels, bare2.channels, D2, g(0.27), n2 - D2).value,
      // a path of 6 ms (264.6 frames) instead: what one sample of misalignment would cost
      offByOne: maxDiff(engine2.channels, bare2.channels, D2 + 1, 0, g(0.25)).value,
      peakDb: M.toDb(pk2.value) - M.toDb(pk1.value), peakAtMs: [pk1.index / SR * 1000, pk2.index / rate2 * 1000],
      rmsDb: M.toDb(M.rms(bare2.channels, g(0.03), g(0.5))) - M.toDb(M.rms(bare.channels, f(0.03), f(0.5))),
    };
    return {
      other,
      voices: engine.voices, same: JSON.stringify(engine.voices) === JSON.stringify(bare.voices) && JSON.stringify(engine.voices) === JSON.stringify(direct.voices),
      diff: maxDiff(engine.channels, bare.channels, D, 0, n - D).value,
      diffEarly: maxDiff(engine.channels, bare.channels, D, 0, f(0.25)).value,
      diffFade: maxDiff(engine.channels, bare.channels, D, f(0.25), f(0.27)).value,
      diffLate: maxDiff(engine.channels, bare.channels, D, f(0.27), n - D).value,
      peak: M.peak(bare.channels, first[0], first[1]).value, enginePeak: M.peak(engine.channels, first[0] + D, first[1] + D).value,
      directPeak: M.peak(direct.channels, first[0] + D, first[1] + D).value,
      direct: [[0.04, 0.06], [0.1, 0.12], [0.19, 0.21], [0.4, 0.6]].map(([a, b]) => gainAt(direct, f(a), f(b))),
      engine: [[0.04, 0.06], [0.1, 0.12], [0.19, 0.21], [0.4, 0.6]].map(([a, b]) => gainAt(engine, f(a), f(b))),
      warmup: A.LIMITER_WARMUP_S, crossfade: A.LIMITER_CROSSFADE_S, errors: engine.info.errors.concat(direct.info.errors),
    };
  });
  assertClean(p);
  assert.deepEqual(r.errors, []);
  assert.ok(r.same, 'the three renderings played the same voices');
  assert.ok(Math.abs(r.voices[0].when - 0.04) < 1e-12 && Math.abs(r.voices[1].when - 0.19) < 1e-12);
  // the engine: equal to the rendering without any output stage, from the first sample on
  assert.ok(r.diffEarly < 2e-6, `first 250 ms: differs from the plain sum by ${r.diffEarly}`);
  assert.ok(r.diffFade < 2e-5 && r.diffLate < 2e-5, `crossfade to the limiter: ${r.diffFade}, after it: ${r.diffLate}`);
  assert.ok(Math.abs(toDb(r.enginePeak) - toDb(r.peak)) < 0.001, `the first click peaks at ${toDb(r.enginePeak)} dBFS, expected ${toDb(r.peak)}`);
  for (const db of r.engine) assert.ok(Math.abs(db) < 0.001, `engine gain ${db} dB`);
  // without the path around the limiter (a browser without DelayNode) the same click is attenuated
  assert.ok(r.directPeak <= r.peak * 1.0001 && r.directPeak > 0.02, `limiter in from the start: first click ${toDb(r.directPeak)} dBFS`);
  assert.ok(Math.abs(r.direct[3]) < 0.001, `limiter in from the start: ${r.direct[3]} dB after 400 ms`);
  // 44.1 kHz context: the same sounds at the same times and levels, and the same exactness of the output stage
  const o = r.other;
  assert.deepEqual([o.sampleRate, o.D, o.frames, o.errors, o.same], [44100, 264, 35280, [], true]);
  assert.ok(o.diffEarly < 2e-6, `44.1 kHz, first 250 ms: differs from the plain sum by ${o.diffEarly}`);
  assert.ok(o.diffFade < 2e-5 && o.diffLate < 2e-5, `44.1 kHz, crossfade to the limiter: ${o.diffFade}, after it: ${o.diffLate}`);
  assert.ok(o.offByOne > 100 * Math.max(o.diffEarly, 1e-7), 'the comparison is sensitive to a single frame');
  assert.ok(Math.abs(o.peakDb) < 0.5 && Math.abs(o.rmsDb) < 0.1 && Math.abs(o.peakAtMs[1] - o.peakAtMs[0]) < 0.03, `44.1 kHz: peak ${o.peakDb} dB, RMS ${o.rmsDb} dB re 48 kHz, peak at ${o.peakAtMs} ms`);
  note(`click 46 ms after the start: ${fmt(toDb(r.enginePeak))} dBFS as scheduled (plain sum ${fmt(toDb(r.peak))}); difference to the plain sum ${r.diffEarly.toExponential(1)} in the first ${r.warmup * 1000} ms, ${r.diffFade.toExponential(1)} during the ${r.crossfade * 1000} ms crossfade, ${r.diffLate.toExponential(1)} after it`);
  note(`in a 44.1 kHz context (limiter look-ahead ${o.D} frames): difference to the plain sum ${o.diffEarly.toExponential(1)} / ${o.diffFade.toExponential(1)} / ${o.diffLate.toExponential(1)} before / during / after the crossfade (one frame off would be ${o.offByOne.toExponential(1)}); first click ${fmt(o.peakDb)} dB peak, ${fmt(o.rmsDb, 3)} dB RMS re the 48 kHz rendering, peak ${fmt(o.peakAtMs[1] - o.peakAtMs[0], 3)} ms apart`);
  note(`what the path around the limiter is for: with the limiter in from the first sample the same click peaks at ${fmt(toDb(r.directPeak))} dBFS; gain of that chain at 40-60 ms ${fmt(r.direct[0], 1)} dB, 100-120 ms ${fmt(r.direct[1], 2)} dB, 190-210 ms ${fmt(r.direct[2], 3)} dB, 400-600 ms ${fmt(r.direct[3], 4)} dB`);
});

test('a limiter that would only start to run with its first sound (silent nodes skipped) is woken at the start: the first click comes out whole', async () => {
  const p = await sharedPage();
  const r = await p.page.evaluate(async () => {
    const { A, M, SR, D, replay, maxDiff } = window.T;
    // A browser need not run a node whose input is silent. Chromium does for the first 1.6 s of a context,
    // so the case is made here with a context that is already 2 s old when the engine builds its graph: a
    // limiter made that late is not run until something reaches it. That is what other engines do from the
    // start. One click, a second after sound came on; no room tone.
    const late = async ({ bypass = false, noWake = false }) => {
      const context = new OfflineAudioContext(2, 4 * SR, SR);
      if (bypass) {
        context.createDynamicsCompressor = undefined;
        context.createWaveShaper = undefined;
      }
      let refused = 0;
      if (noWake) {
        // the first buffer source the engine makes is the wake signal: refuse it, as the engine without it
        const make = context.createBufferSource.bind(context);
        context.createBufferSource = () => { if (refused++ === 0) throw new Error('refused by the test'); return make(); };
      }
      const voices = [];
      const audio = A.createAudio({
        context, settings: { volume: 1, roomTone: false }, random: replay([0.5, 0.5, 0.5]),
        onVoice: (v) => voices.push({ file: v.file, when: v.when, rate: v.rate, gainDb: v.gainDb }),
      });
      const loaded = await audio.preload();
      const result = { loaded, on: null, started: null, builtAt: null };
      context.suspend(2).then(async () => {
        result.builtAt = context.currentTime;
        result.on = await audio.enable(); // the graph is built here
        result.started = audio.handle([{ type: 'relay', action: 'make', time: 3000, level: 3 }], 2000);
        context.resume();
      });
      const buffer = await context.startRendering();
      return Object.assign(result, { channels: [buffer.getChannelData(0), buffer.getChannelData(1)], voices, refused, info: audio.info() });
    };
    const engine = await late({});
    const bare = await late({ bypass: true });
    const unwoken = await late({ noWake: true });
    const n = engine.channels[0].length;
    const f = (s) => Math.round(s * SR);
    const click = [f(3.03), f(3.1)];
    const gainAt = (r, from, to) => M.toDb(M.rms(r.channels, f(from) + D, f(to) + D)) - M.toDb(M.rms(bare.channels, f(from), f(to)));
    return {
      facts: [engine, bare, unwoken].map((r) => [r.loaded, r.on, r.started, r.builtAt, r.voices.length, r.info.limiter, r.refused]),
      same: JSON.stringify(engine.voices) === JSON.stringify(bare.voices) && JSON.stringify(engine.voices) === JSON.stringify(unwoken.voices),
      when: engine.voices.map((v) => v.when), errors: engine.info.errors.concat(unwoken.info.errors),
      diff: maxDiff(engine.channels, bare.channels, D, 0, n - D).value,
      // nothing of the wake signal at the output: exact zeros until the click
      before: M.peak(engine.channels, 0, f(3.0)).value, first: M.extent(engine.channels).first, bareFirst: M.extent(bare.channels).first,
      peak: M.peak(bare.channels, click[0], click[1]).value, enginePeak: M.peak(engine.channels, click[0] + D, click[1] + D).value,
      unwokenPeak: M.peak(unwoken.channels, click[0] + D, click[1] + D).value,
      unwoken: [[3.04, 3.05], [3.05, 3.07], [3.09, 3.11], [3.2, 3.4]].map(([a, b]) => gainAt(unwoken, a, b)),
      engine: [[3.04, 3.05], [3.05, 3.07], [3.09, 3.11], [3.2, 3.4]].map(([a, b]) => gainAt(engine, a, b)),
      wake: [A.LIMITER_WAKE_S, A.LIMITER_WAKE_LEVEL],
    };
  });
  assertClean(p);
  assert.deepEqual(r.facts, [[true, true, 1, 2, 1, true, 0], [true, true, 1, 2, 1, false, 0], [true, true, 1, 2, 1, true, 2]]);
  assert.ok(r.same && Math.abs(r.when[0] - 3.04) < 1e-9, `the click is scheduled at ${r.when[0]} s in all three renderings`);
  assert.deepEqual(r.errors, []);
  // without the wake signal the case is real: the limiter starts up on the click and takes most of it away
  assert.ok(toDb(r.unwokenPeak) < toDb(r.peak) - 6, `without the wake signal the click peaks at ${fmt(toDb(r.unwokenPeak))} dBFS instead of ${fmt(toDb(r.peak))}`);
  assert.ok(r.unwoken[0] < -6 && Math.abs(r.unwoken[3]) < 0.01, `without the wake signal: ${r.unwoken.map((d) => fmt(d, 1)).join(', ')} dB`);
  // the engine: the plain sum, sample for sample, and nothing at all before the click
  assert.ok(r.diff < 2e-5, `differs from the plain sum by ${r.diff}`);
  assert.ok(Math.abs(toDb(r.enginePeak) - toDb(r.peak)) < 0.001, `the click peaks at ${toDb(r.enginePeak)} dBFS, expected ${toDb(r.peak)}`);
  for (const db of r.engine) assert.ok(Math.abs(db) < 0.001, `engine gain ${db} dB`);
  assert.equal(r.before, 0, 'the wake signal does not reach the output');
  assert.equal(r.first, r.bareFirst + 288, 'the first sample that is not zero is the first of the click');
  note(`limiter made 2 s into a context, first sound 1.04 s later: with the wake signal (${r.wake[0] * 1000} ms at ${fmt(toDb(r.wake[1]), 0)} dBFS into the limiter) the click peaks at ${fmt(toDb(r.enginePeak))} dBFS (plain sum ${fmt(toDb(r.peak))}), difference to the plain sum ${r.diff.toExponential(1)}, output exactly zero before the click`);
  note(`without it the limiter starts up on the click: peak ${fmt(toDb(r.unwokenPeak))} dBFS, gain ${fmt(r.unwoken[0], 1)} dB in its first 10 ms, ${fmt(r.unwoken[1], 1)} dB at 10-30 ms, ${fmt(r.unwoken[2], 1)} dB at 50-70 ms, ${fmt(r.unwoken[3], 3)} dB after 160 ms`);
});

test('overload: 32 clicks in the same instant never reach full scale, and the limiter lets go again', async () => {
  const p = await sharedPage();
  const rnd = prng(77);
  const randoms = Array.from({ length: 120 }, () => rnd());
  const r = await p.page.evaluate(async ({ randoms }) => {
    const { A, M, SR, D, render, slice } = window.T;
    const settings = { volume: 1, roomTone: false };
    const burstAt = 0.6; // after the limiter has taken over (270 ms)
    const events = [];
    for (let i = 0; i < 40; i++) events.push({ type: 'relay', action: 'make', time: burstAt * 1000, level: 3 });
    const late = { at: 2.0, events: [{ type: 'relay', action: 'break', time: 2000, level: 3 }] };
    const full = await render({ events, settings, seconds: 2.7, randoms, steps: [late] });
    const bare = await render({ events, settings, seconds: 2.7, randoms, steps: [late], bypass: true });
    // the same burst in the instant sound comes on: only the soft clipper is in the path then
    const early = await render({ events: events.map((e) => Object.assign({}, e, { time: 0 })), settings, seconds: 0.6, randoms });
    const burst = [Math.round((burstAt + 0.03) * SR), Math.round((burstAt + 0.6) * SR)];
    const tail = [Math.round(2.0 * SR), Math.round(2.6 * SR)];
    const shape = (channels, ceiling) => {
      // samples at the ceiling of the soft clipper, and the longest run of them
      let at = 0;
      let longest = 0;
      for (const x of channels) {
        let run = 0;
        for (let i = 0; i < x.length; i++) {
          if (Math.abs(x[i]) >= ceiling * 0.9999) { at++; run++; if (run > longest) longest = run; } else run = 0;
        }
      }
      return { at, longest };
    };
    let over = 0;
    for (const x of bare.channels) for (let i = burst[0]; i < burst[1]; i++) if (Math.abs(x[i]) >= 1) over++;
    let overKnee = 0;
    for (const x of full.channels) for (let i = 0; i < x.length; i++) if (Math.abs(x[i]) > A.CLIP_KNEE) overKnee++;
    return {
      started: full.started, dropped: full.info.dropped.overload, maxVoices: A.MAX_VOICES,
      peak: M.peak(full.channels).value, truePeak: M.truePeak(slice(full.channels, burst[0], burst[1])), barePeak: M.peak(bare.channels).value, over, overKnee,
      shape: shape(full.channels, A.CLIP_CEILING),
      rmsDb: M.toDb(M.rms(full.channels, burst[0] + D, burst[0] + D + 2400)), bareRmsDb: M.toDb(M.rms(bare.channels, burst[0], burst[0] + 2400)),
      latePeak: M.peak(full.channels, tail[0], tail[1]).value, lateBarePeak: M.peak(bare.channels, tail[0], tail[1]).value,
      lateStarted: full.stepResults.map((s) => s.started), ceiling: A.CLIP_CEILING, knee: A.CLIP_KNEE,
      earlyPeak: M.peak(early.channels).value, earlyTruePeak: M.truePeak(slice(early.channels, 0, Math.round(0.3 * SR))), earlyShape: shape(early.channels, A.CLIP_CEILING),
    };
  }, { randoms });
  assertClean(p);
  assert.equal(r.started, r.maxVoices, 'no more than MAX_VOICES sounds at a time');
  assert.equal(r.dropped, 40 - r.maxVoices);
  assert.ok(r.barePeak > 1.5, `without the output stage the sum reaches ${r.barePeak}`);
  // never full scale: bounded by the ceiling of the soft clipper, also between the samples
  assert.ok(r.peak <= r.ceiling + 1e-6, `peak ${r.peak}, ceiling of the soft clipper ${r.ceiling}`);
  assert.ok(r.truePeak < 1, `true peak ${r.truePeak}`);
  assert.ok(r.earlyPeak <= r.ceiling + 1e-6 && r.earlyTruePeak < 1.06, `during the warm-up: peak ${r.earlyPeak}, true peak ${r.earlyTruePeak}`);
  // the limiter does the work: the clipper is reached for less than a millisecond in all
  assert.ok(r.shape.at < 48, `${r.shape.at} samples at the ceiling`);
  // a second later a single click is as loud as without the limiter
  assert.deepEqual(r.lateStarted, [1]);
  assert.ok(Math.abs(toDb(r.latePeak) - toDb(r.lateBarePeak)) < 0.05, `1.4 s after the overload: ${fmt(toDb(r.latePeak), 3)} dBFS, unlimited ${fmt(toDb(r.lateBarePeak), 3)}`);
  note(`${r.started} clicks at once (the simulation can make 2 in 200 ms): the plain sum peaks at ${fmt(toDb(r.barePeak))} dBFS, ${r.over} samples at or over full scale; with limiter and soft clip: peak ${fmt(toDb(r.peak))} dBFS, true peak ${fmt(toDb(r.truePeak))} dBFS (ceiling ${fmt(toDb(r.ceiling))}), ${r.overKnee} samples above the clipper knee, ${r.shape.at} at its ceiling (longest run ${r.shape.longest}); level of the first 50 ms ${fmt(r.rmsDb)} dBFS instead of ${fmt(r.bareRmsDb)}`);
  note(`a click 1.4 s later: ${fmt(toDb(r.latePeak))} dBFS (${fmt(toDb(r.latePeak) - toDb(r.lateBarePeak), 3)} dB re unlimited); the same burst in the instant sound comes on (soft clipper only): peak ${fmt(toDb(r.earlyPeak))} dBFS, true peak ${fmt(toDb(r.earlyTruePeak))} dBFS, ${r.earlyShape.at} samples at the ceiling (longest run ${r.earlyShape.longest})`);
});

test('room tone: the loop as the engine plays it, across the seam, fade-in and switch-off', async () => {
  const p = await sharedPage();
  const r = await p.page.evaluate(async () => {
    const { A, M, SR, D, asset, render, slice } = window.T;
    const def = A.SOUNDS.roomTone;
    const a = await asset(def.files[0]);
    const settings = { volume: 1, relay: false, tick: false, roomTone: true };
    // random 0.75: the voice starts three quarters into the loop and passes the seam after a quarter of it
    const u = 0.75;
    const seconds = 4;
    const off = 3; // room tone switched off at this time
    const r = await render({ settings, seconds, randoms: [u], steps: [{ at: off, setting: ['roomTone', false] }] });
    const out = r.channels;
    const n = out[0].length;
    const loopStart = Math.round(def.loopStart * SR);
    const loopEnd = Math.round(def.loopEnd * SR);
    const loop = loopEnd - loopStart;
    const offset = loopStart + Math.round(u * loop);
    const wrapAt = loopEnd - offset; // frame of the source at which it jumps back
    const gain = Math.pow(10, A.BUS_GAIN_DB.roomTone / 20);
    const fadeFrames = Math.round(A.ROOM_FADE_IN_S * SR);
    const offFrame = Math.round(off * SR);
    const index = (j) => (offset + j < loopEnd ? offset + j : loopStart + ((offset + j - loopEnd) % loop));
    let fadeDiff = 0;
    let steadyDiff = 0;
    let seamDiff = 0;
    for (let c = 0; c < 2; c++) {
      const x = a.channels[c];
      const y = out[c];
      for (let j = 0; j + D < offFrame; j++) {
        const fade = j < fadeFrames ? j / fadeFrames : 1;
        const diff = Math.abs(y[j + D] - x[index(j)] * gain * fade);
        if (j < fadeFrames) { if (diff > fadeDiff) fadeDiff = diff; } else if (diff > steadyDiff) steadyDiff = diff;
        if (Math.abs(j - wrapAt) <= 2400 && diff > seamDiff) seamDiff = diff;
      }
    }
    // the fade-out: an exponential with the time constant ROOM_FADE_OUT_TAU_S on top of the loop
    const tau = A.ROOM_FADE_OUT_TAU_S * SR;
    const stopFrame = offFrame + Math.round(8 * tau);
    let fadeOutDiff = 0;
    for (let c = 0; c < 2; c++) {
      for (let i = offFrame; i < stopFrame; i++) {
        const expected = a.channels[c][index(i)] * gain * Math.exp(-(i - offFrame) / tau);
        fadeOutDiff = Math.max(fadeOutDiff, Math.abs(out[c][i + D] - expected));
      }
    }
    // ... and its level relative to the unfaded loop, in 2 ms windows
    const decay = [];
    for (const dt of [0.1, 0.2, 0.3, 0.4, 0.6]) {
      const from = offFrame + Math.round(dt * SR) - 48;
      let got = 0;
      let want = 0;
      for (let c = 0; c < 2; c++) {
        for (let i = from; i < from + 96; i++) {
          got += out[c][i + D] * out[c][i + D];
          const e = a.channels[c][index(i)] * gain;
          want += e * e;
        }
      }
      decay.push({ dt, db: 10 * Math.log10(got / want) });
    }
    const steady = slice(out, fadeFrames + D, offFrame);
    const d = M.describe(steady, SR);
    const assetLoop = M.describe(slice(a.channels, loopStart, loopEnd), SR);
    // the same stretch of the file as `steady`: from fadeFrames to offFrame - D of the voice
    let sectionSum = 0;
    for (let c = 0; c < 2; c++) for (let j = fadeFrames; j < offFrame - D; j++) { const e = a.channels[c][index(j)]; sectionSum += e * e; }
    const sectionRmsDb = 10 * Math.log10(sectionSum / (2 * (offFrame - D - fadeFrames)));
    return {
      loaded: r.loaded, on: r.on, used: r.randomsUsed, roomAtEnd: r.info.roomTone, steps: r.stepResults,
      wrapAtS: wrapAt / SR, fadeDiff, steadyDiff, seamDiff, fadeOutDiff, decay, last: M.extent(out).last, first: M.extent(out).first, n, D,
      peakDb: d.peakDb, rmsDb: d.rmsDb, centroidHz: d.centroidHz, powerCentroidHz: d.powerCentroidHz,
      assetRmsDb: assetLoop.rmsDb, sectionRmsDb, gainDb: A.BUS_GAIN_DB.roomTone, fadeOutTau: A.ROOM_FADE_OUT_TAU_S, fadeIn: A.ROOM_FADE_IN_S,
      early: M.toDb(M.rms(out, D, D + 480)), quarter: M.toDb(M.rms(out, D + fadeFrames / 4 - 480, D + fadeFrames / 4 + 480)),
    };
  });
  assertClean(p);
  assert.deepEqual([r.loaded, r.on, r.used], [true, true, 1]);
  assert.ok(r.wrapAtS > 1.5 && r.wrapAtS < 2.9, `the seam is passed at ${r.wrapAtS} s`);
  // sample for sample the file, continued from the end of the loop to its start
  assert.ok(r.steadyDiff < 2e-6, `the output differs from the looped file by ${r.steadyDiff}`);
  assert.ok(r.seamDiff < 2e-6, `at the seam the output differs from the looped file by ${r.seamDiff}`);
  assert.ok(r.fadeDiff < 2e-5, `during the fade-in the output differs from file x ramp by ${r.fadeDiff}`);
  assert.ok(Math.abs(r.rmsDb - (r.sectionRmsDb + r.gainDb)) < 0.01, `RMS ${r.rmsDb} dBFS, that stretch of the file ${r.sectionRmsDb} ${r.gainDb} dB`);
  assert.ok(r.first <= r.D + 64 && r.early < r.quarter - 20, 'starts from silence');
  // switched off: an exponential fade (time constant 80 ms), then the voice ends and nothing is left
  assert.ok(r.fadeOutDiff < 2e-5, `during the fade-out the output differs from file x exponential by ${r.fadeOutDiff}`);
  for (const step of r.decay) {
    const expected = -8.686 * step.dt / r.fadeOutTau;
    assert.ok(Math.abs(step.db - expected) < 0.2, `${step.dt} s after switching off: ${fmt(step.db, 1)} dB, expected ${fmt(expected, 1)}`);
  }
  assert.deepEqual(r.steps.map((s) => [s.at, s.ok]), [[3, true]]);
  assert.equal(r.roomAtEnd, false);
  const lastS = (r.last - r.D) / 48000;
  assert.ok(lastS > 3.5 && lastS <= 3 + 8 * r.fadeOutTau + 0.003, `the last sample that is not zero is at ${lastS} s`);
  note(`output = looped file x gain: largest difference ${r.steadyDiff.toExponential(1)} (within 50 ms of the seam, passed at ${fmt(r.wrapAtS, 2)} s: ${r.seamDiff.toExponential(1)}; during the ${r.fadeIn} s fade-in: ${r.fadeDiff.toExponential(1)})`);
  note(`as heard at full volume: whole loop RMS ${fmt(r.assetRmsDb + r.gainDb)} dBFS; the 1.8 s rendered here RMS ${fmt(r.rmsDb)} dBFS, peak ${fmt(r.peakDb)} dBFS, centroid ${fmt(r.centroidHz, 0)} Hz (power-weighted ${fmt(r.powerCentroidHz, 0)} Hz); switched off: ${r.decay.map((s) => `${fmt(s.db, 1)} dB after ${s.dt * 1000} ms`).join(', ')}, silent after ${fmt((lastS - 3) * 1000, 0)} ms`);
});

test('mute, volume, sound off and on again while sounds are playing', async () => {
  const p = await sharedPage();
  const r = await p.page.evaluate(async () => {
    const { A, M, SR, D, asset, render, maxDiff } = window.T;
    const settings = { volume: 1, roomTone: true };
    const clicks = [1000, 2000, 3000].map((time) => ({ type: 'relay', action: 'break', time, level: 3 }));
    const randoms = [0.3, 0.1, 0.5, 0.5, 0.5, 0.5, 0.5, 0.9, 0.5, 0.5, 0.6];
    const plain = await render({ events: clicks, settings, seconds: 3.6, randoms });
    // 1. mute at 1.5 s, unmute at 2.5 s
    const muted = await render({ events: clicks, settings, seconds: 3.6, randoms, steps: [{ at: 1.5, setting: ['muted', true] }, { at: 2.5, setting: ['muted', false] }] });
    const f = (s) => Math.round(s * SR);
    const level = (r, from, to) => M.toDb(M.rms(r.channels, f(from) + D, f(to) + D));
    const firstBelow = (r, from, db) => {
      // time after `from` (s) from which a 5 ms window stays `db` below the unmuted rendering
      for (let i = f(from); i + 240 < r.channels[0].length - D; i += 48) {
        const ratio = M.toDb(M.rms(r.channels, i + D, i + D + 240)) - M.toDb(M.rms(plain.channels, i + D, i + D + 240));
        if (ratio < db) return i / SR - from;
      }
      return null;
    };
    const res = {
      same: JSON.stringify(plain.voices) === JSON.stringify(muted.voices), voices: plain.voices.length,
      before: maxDiff(muted.channels, plain.channels, 0, 0, f(1.5) + D).value,
      during: level(muted, 1.8, 2.5), duringPlain: level(plain, 1.8, 2.5), duringPeak: M.peak(muted.channels, f(1.8) + D, f(2.5) + D).value,
      after: maxDiff(muted.channels, plain.channels, 0, f(2.75) + D, f(3.6) - 1).value,
      to60: firstBelow(muted, 1.5, -60), tau: A.GAIN_TAU_S,
      muteSteps: muted.stepResults.map((s) => [s.at, s.ok, s.state]),
    };
    // 2. volume 1 -> 0.5 at 1.5 s: a quarter of the amplitude
    const quieter = await render({ events: clicks, settings, seconds: 3.6, randoms, steps: [{ at: 1.5, setting: ['volume', 0.5] }] });
    res.volume = level(quieter, 1.8, 3.5) - level(plain, 1.8, 3.5);
    res.volumeBefore = level(quieter, 1.3, 1.5) - level(plain, 1.3, 1.5);
    // 3. sound off at 1.2 s (while the first click still rings), a click while off, on again at 2.2 s
    const offOn = await render({
      events: clicks.slice(0, 1), settings, seconds: 3.6, randoms,
      steps: [{ at: 1.2, call: 'disable' }, { at: 1.6, events: [{ type: 'relay', action: 'make', time: 1600, level: 2 }] }, { at: 2.2, call: 'enable' },
        { at: 3.0, events: [{ type: 'relay', action: 'make', time: 3000, level: 2 }] }],
    });
    const silentFrom = f(1.2 + 0.07) + D + 128;
    // the room tone that comes back at 2.2 s: a new voice, started where the next random number (0.5) says;
    // from 3.46 s on its fade-in and the last click are over, and it must be the file again
    const tone = await asset(A.SOUNDS.roomTone.files[0]);
    const loopStart = Math.round(A.SOUNDS.roomTone.loopStart * SR);
    const loop = Math.round(A.SOUNDS.roomTone.loopEnd * SR) - loopStart;
    const toneGain = Math.pow(10, A.BUS_GAIN_DB.roomTone / 20);
    let backDiff = 0;
    for (let c = 0; c < 2; c++) {
      for (let i = f(3.46); i < f(3.58); i++) {
        const expected = tone.channels[c][loopStart + (Math.round(0.5 * loop) + (i - f(2.2))) % loop] * toneGain;
        backDiff = Math.max(backDiff, Math.abs(offOn.channels[c][i + D] - expected));
      }
    }
    res.offOn = {
      steps: offOn.stepResults.map((s) => [s.at, s.state, s.started === undefined ? null : s.started, s.ok === undefined ? null : s.ok]),
      beforeOff: level(offOn, 1.0, 1.2), fade10ms: level(offOn, 1.21, 1.215) - level(plain, 1.21, 1.215), fade30ms: level(offOn, 1.23, 1.235) - level(plain, 1.23, 1.235),
      silent: M.peak(offOn.channels, silentFrom, f(2.2)).value, backDiff, backLevel: level(offOn, 3.46, 3.58), used: offOn.randomsUsed,
      lastClick: M.peak(offOn.channels, f(3.0), f(3.3)).value, room: offOn.info.roomTone, played: offOn.info.played, notRunning: offOn.info.dropped.notRunning,
    };
    return res;
  });
  assertClean(p);
  assert.ok(r.same && r.voices === 3);
  assert.ok(r.before < 2e-6, `before the mute the two renderings differ by ${r.before}`);
  assert.ok(r.during < -100 && r.during < r.duringPlain - 70, `while muted: ${fmt(r.during)} dBFS (unmuted ${fmt(r.duringPlain)})`);
  assert.ok(r.after < 1e-5, `0.25 s after unmuting the renderings differ by ${r.after}`);
  assert.ok(r.to60 > 0.1 && r.to60 < 0.2, `-60 dB ${r.to60} s after the mute (time constant ${r.tau} s)`);
  assert.deepEqual(r.muteSteps, [[1.5, true, 'running'], [2.5, true, 'running']]);
  assert.ok(Math.abs(r.volume - toDb(0.25)) < 0.05 && Math.abs(r.volumeBefore) < 0.001, `volume 0.5: ${r.volume} dB`);
  assert.deepEqual(r.offOn.steps, [[1.2, 'off', null, null], [1.6, 'off', 0, null], [2.2, 'running', null, true], [3, 'running', 1, null]]);
  assert.ok(r.offOn.fade10ms < -8 && r.offOn.fade30ms < -25, `fade after switching off: ${r.offOn.fade10ms} dB after 10 ms, ${r.offOn.fade30ms} dB after 30 ms`);
  assert.equal(r.offOn.silent, 0, 'exact silence from 70 ms after switching off until sound is switched on again');
  assert.equal(r.offOn.room, true);
  assert.ok(r.offOn.backDiff < 2e-5 && r.offOn.backLevel > -50, `the room tone that came back differs from the file by ${r.offOn.backDiff}`);
  assert.ok(toDb(r.offOn.lastClick) > -20);
  assert.equal(r.offOn.notRunning, 1);
  note(`mute: -60 dB after ${fmt(r.to60 * 1000, 0)} ms, ${fmt(r.during, 0)} dBFS while muted (a click and the room tone keep running underneath), back within ${r.after.toExponential(1)} of the unmuted rendering 250 ms after unmuting`);
  note(`volume 0.5: ${fmt(r.volume)} dB; sound off: ${fmt(r.offOn.fade10ms, 1)} dB after 10 ms, ${fmt(r.offOn.fade30ms, 1)} dB after 30 ms, exact zero from 70 ms on, a click while off is not played; on again: room tone and clicks are back`);
});

test("the files in the browser's own decoder: decodeAudioData gives the samples the engine's WAV reader gives", async () => {
  const p = await sharedPage();
  const rows = await p.page.evaluate(async () => {
    const { A, SR, asset } = window.T;
    const rows = [];
    for (const def of Object.values(A.SOUNDS)) {
      for (const file of def.files) {
        const a = await asset(file);
        const context = new OfflineAudioContext(2, 1, SR);
        const started = performance.now();
        const buffer = await context.decodeAudioData(a.bytes.buffer.slice(0));
        const ms = performance.now() - started;
        let worst = 0;
        if (buffer.length === a.frames && buffer.numberOfChannels === a.channels.length) {
          for (let c = 0; c < a.channels.length; c++) {
            const x = buffer.getChannelData(c);
            const y = a.channels[c];
            for (let i = 0; i < a.frames; i++) { const d = Math.abs(x[i] - y[i]); if (d > worst) worst = d; }
          }
        }
        rows.push({ file, frames: a.frames, length: buffer.length, channels: buffer.numberOfChannels, wavChannels: a.channels.length, sampleRate: buffer.sampleRate, worst, ms });
      }
    }
    return rows;
  });
  assertClean(p);
  assert.equal(rows.length, Object.values(p.facts.sounds).reduce((s, n) => s + n, 0));
  for (const r of rows) {
    assert.deepEqual([r.length, r.channels, r.sampleRate], [r.frames, r.wavChannels, 48000], r.file);
    assert.ok(r.worst <= 1 / 32768, `${r.file}: differs by ${r.worst} (one step of 16 bit is ${1 / 32768})`);
  }
  note(`${rows.length} files decoded by Chromium: same length, channels and rate; largest sample difference ${Math.max(...rows.map((r) => r.worst)).toExponential(1)} (one 16 bit step is 3.1e-5); ${fmt(rows.reduce((s, r) => s + r.ms, 0), 0)} ms in total`);
});

test('loading over HTTP from a server that refuses, cuts, truncates, crawls, stalls or lies', async () => {
  const p = await sharedPage();
  const r = await p.page.evaluate(async () => {
    const { A, M, SR } = window.T;
    const out = {};
    const brief = (audio) => { const i = audio.info(); return { files: i.files, retries: i.retries, sounds: i.sounds, lastError: i.lastError, summary: i.summary, errors: i.errors.length }; };
    // 503 at first, a transfer that breaks off, half a file with a clean HTTP answer: retried, then complete
    for (const mode of ['flaky', 'cut', 'short']) {
      const audio = A.createAudio({ baseUrl: `net/${mode}/audio/`, settings: { tick: true }, load: { pausesMs: [20, 40] } });
      const started = performance.now();
      const ok = await audio.preload();
      out[mode] = Object.assign({ ok, ms: performance.now() - started }, brief(audio));
      audio.dispose();
    }
    // a thin line: the clicks are there long before the room tone, and play while it is still on its way
    {
      const context = new OfflineAudioContext(2, SR, SR);
      const audio = A.createAudio({ context, baseUrl: 'net/slow/audio/', load: { inactivityMs: 600 } });
      const started = performance.now();
      const on = await audio.enable();
      const firstTry = audio.handle([{ type: 'relay', action: 'make', time: 100 }], 0);
      let relayMs = null;
      let roomWhenRelayReady = null;
      let playedBeforeRoom = 0;
      const done = audio.preload();
      for (;;) {
        const i = audio.info();
        if (relayMs === null && i.sounds.relayOn.ready === i.sounds.relayOn.takes && i.sounds.relayOff.ready === i.sounds.relayOff.takes) {
          relayMs = performance.now() - started;
          roomWhenRelayReady = i.sounds.roomTone;
          playedBeforeRoom = audio.handle([{ type: 'relay', action: 'break', time: 200 }, { type: 'relay', action: 'make', time: 212 }], 0);
          break;
        }
        if (performance.now() - started > 20000) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const ok = await done;
      const roomMs = performance.now() - started;
      const buffer = await context.startRendering();
      out.slow = Object.assign({ on, firstTry, relayMs, roomWhenRelayReady, playedBeforeRoom, ok, roomMs, room: audio.info().roomTone,
        peak: M.peak([buffer.getChannelData(0), buffer.getChannelData(1)]).value, dropped: audio.info().dropped.notLoaded }, brief(audio));
    }
    // a transfer that stops: the watchdog ends each attempt, the engine reports and stays usable
    {
      const audio = A.createAudio({ baseUrl: 'net/stall/audio/', settings: { relay: false, roomTone: true }, load: { inactivityMs: 400, pausesMs: [30], attempts: 2 } });
      const started = performance.now();
      const ok = await audio.preload();
      out.stall = Object.assign({ ok, ms: performance.now() - started }, brief(audio));
      audio.dispose();
    }
    // every path answered with an HTML page; and plain 404
    for (const mode of ['html', 'missing']) {
      const context = new OfflineAudioContext(2, SR / 2, SR);
      const audio = A.createAudio({ context, baseUrl: `net/${mode}/audio/`, load: { pausesMs: [20] } });
      const on = await audio.enable();
      const started = performance.now();
      const ok = await audio.preload();
      const played = audio.handle([{ type: 'relay', action: 'make', time: 100 }], 0);
      const state = audio.state;
      const summary = audio.info().summary;
      const buffer = await context.startRendering();
      out[mode] = Object.assign({ on, ok, played, ms: performance.now() - started, state, peak: M.peak([buffer.getChannelData(0), buffer.getChannelData(1)]).value }, brief(audio), { summary });
    }
    return out;
  });
  // the failed requests show up as console errors of the browser; nothing else may
  assertClean(p, /Failed to load resource|net::ERR_|status of (404|503)/);

  for (const mode of ['flaky', 'cut', 'short']) {
    const m = r[mode];
    assert.equal(m.ok, true, `${mode}: ${m.lastError}`);
    assert.deepEqual([m.files.wanted, m.files.ready, m.files.failed], [17, 17, 0], mode);
    assert.equal(m.retries, 17, `${mode}: one retry per file`);
    assert.deepEqual(hitsOf(`/net/${mode}/`).sort(), Array(17).fill(2), `${mode}: every file was requested twice`);
    assert.equal(m.errors, 0, `${mode}: a problem that a retry solved is not an error`);
  }
  // slow
  assert.equal(r.slow.on, true);
  assert.equal(r.slow.firstTry, 0, 'nothing to play before the first file is there');
  assert.equal(r.slow.dropped, 1);
  assert.ok(r.slow.relayMs !== null && r.slow.roomWhenRelayReady.ready === 0 && r.slow.roomWhenRelayReady.loading === 1, 'the clicks are complete while the room tone is still loading');
  assert.equal(r.slow.playedBeforeRoom, 2);
  assert.equal(r.slow.ok, true);
  assert.ok(r.slow.roomMs > r.slow.relayMs + 300, `room tone after ${r.slow.roomMs} ms, clicks after ${r.slow.relayMs} ms`);
  assert.equal(r.slow.retries, 0, 'a slow transfer that keeps moving is not cut off');
  assert.equal(r.slow.room, true, 'the room tone started when its file arrived');
  assert.ok(r.slow.peak > 0.05);
  // stalled
  assert.equal(r.stall.ok, false);
  assert.deepEqual([r.stall.files.wanted, r.stall.files.ready, r.stall.files.failed], [1, 0, 1]);
  assert.match(r.stall.lastError, /room_tone\.wav: .*no data for 400 ms/);
  assert.ok(r.stall.ms > 700 && r.stall.ms < 5000, `two attempts with a 400 ms watchdog took ${r.stall.ms} ms`);
  assert.deepEqual(hitsOf('/net/stall/'), [2]);
  // lies and 404: permanent, no retry, sound stays on but silent, and says why
  for (const [mode, pattern] of [['html', /not a WAV file/], ['missing', /HTTP 404/]]) {
    const m = r[mode];
    assert.deepEqual([m.on, m.ok, m.played, m.state], [true, false, 0, 'running'], mode);
    assert.deepEqual([m.files.wanted, m.files.ready, m.files.failed], [11, 0, 11], mode);
    assert.match(m.lastError, pattern);
    assert.match(m.summary, /0\/11 files \(11 failed\)/);
    assert.equal(m.retries, 0, `${mode}: not retried`);
    assert.deepEqual(hitsOf(`/net/${mode}/`), Array(11).fill(1), `${mode}: every file was requested once`);
    assert.equal(m.peak, 0);
  }
  note(`503 first: ${fmt(r.flaky.ms, 0)} ms, broken transfer first: ${fmt(r.cut.ms, 0)} ms, half a file first: ${fmt(r.short.ms, 0)} ms; each time 17 of 17 files after 17 retries`);
  note(`slow line: clicks ready after ${fmt(r.slow.relayMs, 0)} ms and played, room tone after ${fmt(r.slow.roomMs, 0)} ms; stalled transfer given up after ${fmt(r.stall.ms, 0)} ms (2 attempts, 400 ms watchdog): "${r.stall.lastError}"; HTML instead of WAV: "${r.html.lastError}"`);
});

test('real time: nothing before a user gesture, a click starts sound, off and on, lost output comes back', async () => {
  hits.clear();
  await withPage('__audio_gesture.html', async (p) => {
    // --- before any gesture (the page reports by itself; the test does not touch it) ---
    const load = await p.message('load');
    const timer = await p.message('timer');
    await p.message('ready');
    for (const [name, m] of [['while loading', load], ['from a timer', timer]]) {
      assert.equal(m.ok, false, `${name}: enable() must refuse`);
      assert.equal(m.made, 0, `${name}: no AudioContext may exist`);
      assert.equal(m.state, 'off', name);
      assert.equal(m.contextState, null, name);
      assert.equal(m.fetched, 0, `${name}: no sound file was requested`);
      assert.deepEqual([m.active, m.hasBeenActive], [false, false], `${name}: the page has no user activation`);
      assert.match(m.lastError, /without a user gesture/);
    }
    assert.equal(load.started, 0);
    assert.deepEqual([timer.viaSetting, timer.voices, timer.refused], [true, 0, 3]);
    assert.equal(hitsOf('/audio/').length, 0, 'the server saw no request for a sound file');

    // --- a real click on the sound button ---
    await p.page.click('#sound');
    const click = await p.message('click');
    assert.deepEqual([click.trusted, click.before, click.ok], [true, 'off', true]);
    assert.equal(click.sync.made, 1, 'the context is created inside the click');
    assert.ok(click.sync.state === 'running' || click.sync.state === 'starting', `state inside the click: ${click.sync.state}`);
    assert.deepEqual([click.state, click.contextState, click.made, click.sampleRate], ['running', 'running', 1, 48000]);
    await until(() => p.page.evaluate(() => { const i = window.__info(); return i.files.ready === i.files.wanted && i.roomTone; }), 15000, 'the sound files');
    const t1 = await p.page.evaluate(() => window.__audio.context.currentTime);
    await sleep(300);
    const afterClick = await p.page.evaluate(() => ({ info: window.__info(), t: window.__audio.context.currentTime }));
    assert.ok(afterClick.t - t1 > 0.2, `the audio clock runs (${afterClick.t - t1} s in 300 ms)`);
    assert.equal(afterClick.info.files.ready, 17);
    assert.deepEqual([afterClick.info.limiter, afterClick.info.softClip, afterClick.info.roomTone], [true, true, true]);
    assert.ok(hitsOf('/audio/').every((n) => n === 1) && hitsOf('/audio/').length === 17, 'every sound file was fetched once');
    // a click is heard: scheduled 40 ms ahead on the audio clock, released when it has ended
    const played = await p.page.evaluate(async () => {
      const audio = window.__audio;
      const now = Date.now();
      const before = audio.context.currentTime;
      const n = audio.handle([{ type: 'relay', action: 'break', time: now, level: 3 }, { type: 'relay', action: 'make', time: now + 12, level: 2 }], now);
      const voices = window.__voices.slice(-2);
      const during = audio.info().voices;
      await new Promise((resolve) => setTimeout(resolve, 700));
      return { n, voices, before, during, after: audio.info().voices, meter: audio.info().limiterReductionDb };
    });
    assert.equal(played.n, 2);
    assert.ok(Math.abs(played.voices[0].when - played.before - 0.04) < 0.02, `scheduled ${(played.voices[0].when - played.before) * 1000} ms ahead`);
    assert.ok(Math.abs(played.voices[1].when - played.voices[0].when - 0.012) < 1e-9);
    assert.deepEqual([played.during, played.after], [2, 0], 'voices are released when they have ended');
    assert.equal(played.meter, null, 'no reading of the limiter meter in the first seconds of a context');

    // --- sound off: the device is released; on again: the same context ---
    await p.page.click('#sound');
    const off = await p.message('click', 15000, 2);
    assert.deepEqual([off.before, off.state], ['running', 'off']);
    await until(() => p.page.evaluate(() => window.__audio.context.state === 'suspended'), 5000, 'the context to be suspended after switching off');
    const frozen = await p.page.evaluate(async () => {
      const a = window.__audio.context.currentTime;
      await new Promise((resolve) => setTimeout(resolve, 250));
      return { dt: window.__audio.context.currentTime - a, n: window.__audio.handle([{ type: 'relay', action: 'make', time: Date.now() }], Date.now()) };
    });
    assert.deepEqual([frozen.dt, frozen.n], [0, 0], 'while off the audio clock stands still and nothing is scheduled');
    await p.page.click('#sound');
    const on = await p.message('click', 15000, 3);
    assert.deepEqual([on.before, on.ok, on.state, on.made, on.contextState], ['off', true, 'running', 1, 'running']);
    assert.equal(await p.page.evaluate(() => window.__info().roomTone), true);

    // --- the browser suspends the output (an interruption): the next click anywhere brings it back ---
    await p.page.evaluate(() => window.__audio.context.suspend());
    const lost = await p.page.evaluate(() => ({ state: window.__audio.state, n: window.__audio.handle([{ type: 'relay', action: 'make', time: Date.now() }], Date.now()) }));
    assert.deepEqual(lost, { state: 'suspended', n: 0 });
    await p.page.click('#other');
    await until(() => p.page.evaluate(() => window.__audio.state === 'running'), 5000, 'the output to resume after a click');
    assert.deepEqual(await p.page.evaluate(() => [window.__brief().made, window.__info().roomTone]), [1, true]);

    // --- the context dies: the next key press builds a new one ---
    await p.page.evaluate(() => window.__audio.context.close());
    assert.equal(await p.page.evaluate(() => window.__audio.state), 'suspended');
    await p.page.keyboard.press('x');
    await until(() => p.page.evaluate(() => window.__audio.state === 'running'), 5000, 'a new context after a key press');
    const rebuilt = await p.page.evaluate(async () => {
      const audio = window.__audio;
      const now = Date.now();
      const n = audio.handle([{ type: 'relay', action: 'make', time: now }], now);
      const t = audio.context.currentTime;
      await new Promise((resolve) => setTimeout(resolve, 250));
      return { n, dt: audio.context.currentTime - t, brief: window.__brief(), info: window.__info() };
    });
    assert.deepEqual([rebuilt.brief.made, rebuilt.brief.contextStates, rebuilt.info.contexts], [2, ['closed', 'running'], 2]);
    assert.deepEqual([rebuilt.n, rebuilt.info.roomTone, rebuilt.info.files.ready], [1, true, 17]);
    assert.ok(rebuilt.dt > 0.15);
    assert.ok(hitsOf('/audio/').every((n) => n === 1), 'nothing was downloaded again for the new context');
    assert.deepEqual(rebuilt.info.errors, [], 'no internal errors');
    assertClean(p);
    note(`before a gesture: enable() false 3 times, 0 AudioContexts, 0 files requested; click: context ${click.sync.state} inside the click, ${click.sampleRate} Hz, latency estimate ${afterClick.info.latencyMs} ms (base ${fmt(afterClick.info.baseLatency * 1000, 1)}, output ${fmt(afterClick.info.outputLatency * 1000, 1)} ms)`);
    note(`click scheduled ${fmt((played.voices[0].when - played.before) * 1000, 1)} ms ahead; off: context suspended; on: same context; suspended from outside: next click resumes; closed from outside: next key press builds context no. 2 without downloading again`);
  });
});

test("real time: the browser's autoplay policy alone (engine check off): a context made without a gesture never starts", async () => {
  await withPage('__audio_gesture.html?guard=browser', async (p) => {
    const load = await p.message('load');
    const timer = await p.message('timer');
    await p.message('ready');
    // the engine could not know, so it made a context; the browser kept it suspended and enable() gave up
    assert.deepEqual([load.ok, load.made, load.started, load.state], [false, 1, 0, 'off']);
    assert.deepEqual(load.contextStates, ['suspended']);
    assert.equal(load.currentTime, 0, 'the audio clock never moved');
    assert.match(load.lastError, /did not start/);
    assert.deepEqual([timer.ok, timer.made, timer.state, timer.voices], [false, 1, 'off', 0]);
    assert.deepEqual(timer.contextStates, ['suspended']);
    assert.equal(timer.currentTime, 0);
    // a real click: the same context starts
    await p.page.click('#sound');
    const click = await p.message('click');
    assert.deepEqual([click.ok, click.state, click.made, click.contextState], [true, 'running', 1, 'running']);
    const dt = await p.page.evaluate(async () => {
      const t = window.__audio.context.currentTime;
      await new Promise((resolve) => setTimeout(resolve, 250));
      return window.__audio.context.currentTime - t;
    });
    assert.ok(dt > 0.15, `the audio clock runs after the click (${dt} s in 250 ms)`);
    assertClean(p, /AudioContext was not allowed to start/);
    note(`without a gesture: context state ${load.contextStates[0]}, currentTime ${load.currentTime}, enable() false after the start time-out ("${load.lastError}"); after a click: ${click.contextState}`);
  });
});

test('real time: inside a sandboxed iframe (opaque origin): same rule, same result', async () => {
  await withPage('__audio_frame.html', async (p) => {
    const load = await p.message('load');
    const timer = await p.message('timer');
    await p.message('ready');
    assert.deepEqual([load.ok, load.made, load.state, timer.ok, timer.made, timer.state], [false, 0, 'off', false, 0, 'off']);
    const frame = p.page.frames().find((f) => f.url().includes('__audio_gesture.html'));
    assert.ok(frame, 'the frame loaded');
    const origin = await frame.evaluate(() => ({ origin: window.origin, storage: (() => { try { return typeof localStorage.length; } catch (err) { return err.name; } })() }));
    assert.equal(origin.origin, 'null', 'the frame has an opaque origin');
    await frame.click('#sound');
    const click = await p.message('click');
    assert.deepEqual([click.trusted, click.ok, click.state, click.made, click.sampleRate], [true, true, 'running', 1, 48000]);
    await until(() => frame.evaluate(() => { const i = window.__info(); return i.files.ready === i.files.wanted && i.roomTone; }), 15000, 'the sound files in the frame');
    const n = await frame.evaluate(() => window.__audio.handle([{ type: 'relay', action: 'make', time: Date.now() }], Date.now()));
    assert.equal(n, 1);
    assertClean(p);
    note(`origin "${origin.origin}", localStorage: ${origin.storage}; modules and sound files load by relative URL (the server must allow cross-origin reads for such a frame), click inside the frame: ${click.state}, 17 files`);
  });
});

test('real time: the simulation drives the engine from an animation-frame loop (level keys, ticks)', async () => {
  await withPage('__audio_gesture.html', async (p) => {
    await p.message('ready');
    await p.page.click('#sound');
    const click = await p.message('click');
    assert.equal(click.ok, true);
    await until(() => p.page.evaluate(() => { const i = window.__info(); return i.files.ready === i.files.wanted; }), 15000, 'the sound files');
    const start = await p.page.evaluate(() => window.__loop.start());
    // three level changes by real key presses, about 0.9 s apart, over a little more than four seconds
    const keys = start.level === 2 ? ['4', '1', '3'] : ['2', '4', '1'];
    await sleep(1300); // nothing moves: the loop sleeps on a timer from second to second
    for (const key of keys) {
      await p.page.keyboard.press(key);
      await sleep(900);
    }
    await sleep(1600); // the lamps have settled: timer again
    const r = await p.page.evaluate(() => window.__loop.stop());
    await sleep(600);
    const end = await p.page.evaluate(() => window.__info());
    // currentTime moves in steps of the audio device's buffer; between two calls of handle() the engine can
    // place an event on the audio clock no finer than that (finer once it has seen many calls). The ticks do
    // not show it: their train follows the estimate by no more than TICK_SLEW
    const clock = await p.page.evaluate(() => window.__clockSteps(120));
    assertClean(p);
    assert.ok(clock.updates >= 3, `currentTime advanced ${clock.updates} times in 120 ms`);
    const stepMs = clock.stray;
    const clockTolerance = stepMs + 2;

    assert.equal(r.keys.length, 3, 'three key presses arrived');
    assert.equal(String(r.level), keys[2]);
    const relayEvents = r.events.filter((e) => e.type === 'relay');
    const tickEvents = r.events.filter((e) => e.type === 'tick');
    assert.deepEqual(relayEvents.map((e) => e.action), ['break', 'make', 'break', 'make', 'break', 'make']);
    assert.ok(Math.abs(tickEvents.length - r.wallMs / 1000) <= 1, `${tickEvents.length} ticks in ${r.wallMs} ms`);
    const offs = r.voices.filter((v) => v.sound === 'relayOff');
    const ons = r.voices.filter((v) => v.sound === 'relayOn');
    const ticks = r.voices.filter((v) => v.sound === 'tick');
    assert.deepEqual([offs.length, ons.length], [3, 3], 'every relay event made its sound');
    // each pair exactly 12 ms apart on the audio clock, whatever the frames did
    const spacing = ons.map((v, i) => (v.when - offs[i].when) * 1000);
    for (const ms of spacing) assert.ok(Math.abs(ms - 12) < 1e-6, `drop-out to pull-in ${ms} ms`);
    for (let i = 0; i < 3; i++) assert.equal(ons[i].time - offs[i].time, 12);
    // the sounds follow the events: time between two changes on the audio clock = time between the key presses
    const drift = [];
    for (let i = 1; i < 3; i++) drift.push(((offs[i].when - offs[0].when) * 1000) - (offs[i].time - offs[0].time));
    for (const ms of drift) assert.ok(Math.abs(ms) < clockTolerance, `audio clock and event clock disagree by ${ms} ms between two level changes (currentTime steps ${stepMs} ms)`);
    // ticks: one per second boundary, a second apart
    const tickGaps = [];
    const tickSeconds = [];
    for (let i = 1; i < ticks.length; i++) {
      const seconds = (ticks[i].time - ticks[i - 1].time) / 1000;
      tickSeconds.push(seconds);
      tickGaps.push(((ticks[i].when - ticks[i - 1].when) - seconds) * 1000);
    }
    for (const t of tickEvents) assert.equal(t.time % 1000, tickEvents[0].time % 1000, 'ticks lie on the second boundaries of the countdown');
    const lateSounds = r.voices.filter((v) => v.late > 0);
    const seenLate = r.events.map((e) => e.seen - e.time);
    // under load a frame can be late; what was on time must be exact
    if (lateSounds.length === 0) {
      tickGaps.forEach((ms, i) => assert.ok(Math.abs(ms) <= TICK_SLEW * tickSeconds[i] * 1000 + 1e-6, `tick distance off by ${ms} ms over ${tickSeconds[i]} s (currentTime strays ${stepMs} ms)`));
      assert.equal(ticks.length, tickEvents.length, 'every tick made its sound');
    }
    assert.ok(lateSounds.length <= 2, `${lateSounds.length} of ${r.voices.length} sounds started late (max ${Math.max(0, ...lateSounds.map((v) => v.late * 1000))} ms)`);
    assert.ok(Math.abs(r.contextS * 1000 - r.wallMs) < 0.03 * r.wallMs + 30, `audio clock ${r.contextS} s, wall clock ${r.wallMs} ms`);
    assert.equal(end.voices, 0, 'all voices released');
    assert.deepEqual([end.played.relayOff, end.played.relayOn], [3, 3]);
    // the limiter's meter has a reading by now (more than LIMITER_METER_SETTLE_S of sound) and it says: idle
    assert.ok(typeof end.limiterReductionDb === 'number' && end.limiterReductionDb > -0.01 && end.limiterReductionDb <= 0, `limiter gain reduction ${end.limiterReductionDb} dB`);
    assert.deepEqual(end.errors, []);
    assert.ok(r.count.frame > 20 && r.count.wake >= 2 && r.count.key === 3, `${JSON.stringify(r.count)}`);
    note(`plate ${start.plate} (${start.emitters} emitters); ${fmt(r.wallMs / 1000, 2)} s: ${r.count.frame} animation frames, ${r.count.wake} timer wake-ups, ${r.keys.length} key presses; ${r.voices.length} sounds (${offs.length} drop-outs, ${ons.length} pull-ins, ${ticks.length} ticks), ${lateSounds.length} late, ${end.dropped.stale} dropped as stale`);
    note(`drop-out to pull-in ${spacing.map((ms) => fmt(ms, 6)).join(', ')} ms; events reported ${range(seenLate, 0)} ms after they happened; tick distance error ${tickGaps.length ? range(tickGaps, 2) : 'n/a'} ms; audio clock vs event clock between level changes ${range(drift, 2)} ms (currentTime strays ${fmt(clock.stray, 2)} ms from a straight line here, in jumps of up to ${fmt(clock.largest, 2)} ms, which bounds the latter; the ticks move by at most ${TICK_SLEW * 1000} ms per second); audio clock ${fmt(r.contextS, 3)} s in ${fmt(r.wallMs / 1000, 3)} s; limiter meter at the end ${end.limiterReductionDb.toFixed(5)} dB`);
  });
}, 60000);

// ---------------------------------------------------------------------------------------------------------
async function run() {
  const t = suite('T7 audio (headless Chromium)');
  try {
    await startServer();
    try {
      const require = createRequire(import.meta.url);
      const { chromium } = require('playwright');
      // the policy real Chrome has by default, stated explicitly so that the result does not depend on the build
      browser = await chromium.launch({ headless: true, args: ['--autoplay-policy=document-user-activation-required'] });
    } catch (err) {
      browserError = err && err.message ? err.message.split('\n')[0] : String(err);
    }
    for (const { name, fn, timeoutMs } of tests) {
      await t.test(name, async (c) => {
        current = c;
        let timer = null;
        try {
          await Promise.race([
            fn(),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs); }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      });
    }
  } finally {
    try { if (browser) await browser.close(); } catch { /* already gone */ }
    try { if (server) { server.closeAllConnections(); server.close(); } } catch { /* already closed */ }
  }
  return t.done();
}

let exitCode = 1;
try {
  exitCode = (await run()) ? 0 : 1; // run() resolves true when no case failed
} catch (err) {
  console.log(`Bail out! ${err && err.message ? err.message : err}`);
  exitCode = 1;
}
process.exit(exitCode);
