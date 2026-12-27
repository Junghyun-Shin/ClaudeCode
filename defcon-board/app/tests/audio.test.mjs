// T7, Node part (docs/RUNTIME_SPEC.md sections 8 and 10): the sound files and the audio engine's logic.
//
//   node app/tests/audio.test.mjs
//
// Runs under plain Node, no dependencies. Prints TAP (app/tools/run_tests.mjs turns it into a table) and exits
// non-zero when a check fails. The companion app/tests/audio-browser.test.mjs renders the engine's real output
// in headless Chromium.
//
// What is covered here:
//   - the files in app/audio/: format, duration, peak, true peak, RMS, spectral centroid of every sound
//     ("listening with numbers"), takes that differ, the loop seam of the room tone; all measured natively
//     and compared with the generator's manifest (and with pipeline/audio/analyze.py when Python is there)
//   - wav.js, loader.js, limiter.js, schedule.js, measure.js as units
//   - the engine (src/audio/index.js) against a scripted AudioContext: no context and no download before
//     enable(), the user-gesture rule, event -> voice mapping, timing on the audio clock, per-event variation,
//     gain staging, room tone, settings, failures, device loss, missing features, bad networks.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import { suite } from './lib/harness.mjs';
import { pythonAvailable, pythonPath } from './lib/python.mjs';
import * as A from '../src/audio/index.js';
import { parseWav, WavError } from '../src/audio/wav.js';
import { fetchWavBytes, inspectWavBytes, LoadError } from '../src/audio/loader.js';
import * as SCH from '../src/audio/schedule.js';
import * as LIM from '../src/audio/limiter.js';
import * as M from '../src/audio/measure.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const AUDIO_DIR = path.join(ROOT, 'app', 'audio');
const T0 = 1_800_000_000_000; // an arbitrary epoch time, ms
const SR = 48000;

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
  const t = suite('T7 audio (Node)');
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
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const fmt = (v, digits = 2) => Number(v).toFixed(digits);
const dbToGain = (db) => Math.pow(10, db / 20);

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

/** A copy of a file as a Uint8Array with its own ArrayBuffer (offset 0). */
function readBytes(file) {
  const b = fs.readFileSync(file);
  const out = new Uint8Array(b.length);
  out.set(b);
  return out;
}

/** The fields of a canonical 44 byte WAV header, read without wav.js. */
function wavHeader(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (o) => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
  return {
    riff: tag(0), riffSize: v.getUint32(4, true), wave: tag(8), fmt: tag(12), fmtSize: v.getUint32(16, true),
    format: v.getUint16(20, true), channels: v.getUint16(22, true), sampleRate: v.getUint32(24, true),
    byteRate: v.getUint32(28, true), blockAlign: v.getUint16(32, true), bits: v.getUint16(34, true),
    data: tag(36), dataSize: v.getUint32(40, true),
  };
}

/** All sound files, measured once: { name, group, bytes, header, pcm (Int16Array, interleaved), channels, info }. */
let assetCache = null;
function assets() {
  if (assetCache) return assetCache;
  assetCache = [];
  for (const [group, def] of Object.entries(A.SOUNDS)) {
    for (const name of def.files) {
      const bytes = readBytes(path.join(AUDIO_DIR, name));
      const header = wavHeader(bytes);
      const pcm = new Int16Array(bytes.buffer, 44, Math.floor((bytes.length - 44) / 2));
      const frames = pcm.length / header.channels;
      const channels = [];
      for (let c = 0; c < header.channels; c++) {
        const x = new Float64Array(frames);
        for (let i = 0; i < frames; i++) x[i] = pcm[i * header.channels + c] / 32768;
        channels.push(x);
      }
      assetCache.push({ name, group, bytes, header, pcm, channels, frames, info: M.describe(channels, header.sampleRate) });
    }
  }
  return assetCache;
}
const groupFiles = (group) => assets().filter((a) => a.group === group);
const manifest = () => JSON.parse(fs.readFileSync(path.join(AUDIO_DIR, 'manifest.json'), 'utf8'));

/** Build a WAV file in memory. samples: one array of numbers in [-1, 1) per channel. */
function makeWav({ format = 1, bits = 16, sampleRate = 48000, samples, extensible = false, before = [], after = [], dataSize, blockAlign }) {
  const channels = samples.length;
  const frames = samples[0].length;
  const bytesPer = bits / 8;
  const data = new Uint8Array(frames * channels * bytesPer);
  const dv = new DataView(data.buffer);
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < channels; c++) {
      const v = samples[c][i];
      const o = (i * channels + c) * bytesPer;
      if (format === 3) { if (bits === 32) dv.setFloat32(o, v, true); else dv.setFloat64(o, v, true); }
      else if (bits === 8) dv.setUint8(o, Math.round(v * 128) + 128);
      else if (bits === 16) dv.setInt16(o, Math.round(v * 32768), true);
      else if (bits === 24) { const s = Math.round(v * 8388608); dv.setUint8(o, s & 255); dv.setUint8(o + 1, (s >> 8) & 255); dv.setUint8(o + 2, (s >> 16) & 255); }
      else dv.setInt32(o, Math.round(v * 2147483648), true);
    }
  }
  const fmtBody = new Uint8Array(extensible ? 40 : 16);
  const fv = new DataView(fmtBody.buffer);
  fv.setUint16(0, extensible ? 0xfffe : format, true);
  fv.setUint16(2, channels, true);
  fv.setUint32(4, sampleRate, true);
  fv.setUint32(8, sampleRate * channels * bytesPer, true);
  fv.setUint16(12, blockAlign ?? channels * bytesPer, true);
  fv.setUint16(14, bits, true);
  if (extensible) { fv.setUint16(16, 22, true); fv.setUint16(18, bits, true); fv.setUint32(20, 3, true); fv.setUint16(24, format, true); }
  const chunks = [...before, ['fmt ', fmtBody], ...after, ['data', data]];
  let size = 4;
  for (const [, body] of chunks) size += 8 + body.length + (body.length & 1);
  const out = new Uint8Array(8 + size);
  const ov = new DataView(out.buffer);
  const put = (o, text) => { for (let i = 0; i < 4; i++) out[o + i] = text.charCodeAt(i); };
  put(0, 'RIFF'); ov.setUint32(4, size, true); put(8, 'WAVE');
  let o = 12;
  for (const [id, body] of chunks) {
    put(o, id);
    ov.setUint32(o + 4, id === 'data' && dataSize !== undefined ? dataSize : body.length, true);
    out.set(body, o + 8);
    o += 8 + body.length + (body.length & 1);
  }
  return out;
}

/**
 * A scripted Web Audio implementation: records what the engine builds and schedules. `env` holds the knobs
 * (how a new context starts, what resume() does, which features exist) and everything that was created.
 */
function makeEnv(options = {}) {
  const env = {
    initialState: 'suspended', // Safari-like; Chromium inside a gesture: 'running'
    resume: 'ok', // 'ok' | 'reject' | 'never' | 'throw'
    features: {}, // compressor / shaper / delay / automation / copyToChannel: false removes it
    failConstruct: 0, // the next n constructions throw
    failWithOptions: false, // construction with an options object throws (an old browser)
    failCreateGain: false,
    active: true, // navigator.userActivation.isActive
    instances: [],
    constructed: [],
    ...options,
  };

  class Param {
    constructor(value) {
      this.value = value;
      this.events = [];
      if (env.features.automation !== false) {
        this.setValueAtTime = (v, t) => { this.events.push(['set', v, t]); return this; };
        this.linearRampToValueAtTime = (v, t) => { this.events.push(['ramp', v, t]); return this; };
        this.setTargetAtTime = (v, t, tau) => { this.events.push(['target', v, t, tau]); return this; };
        this.cancelScheduledValues = (t) => { this.events.push(['cancel', t]); return this; };
      }
    }
    /** Where the value is heading: the last scheduled value, or the value set directly. */
    get goal() { return this.events.length ? this.events[this.events.length - 1][1] : this.value; }
  }

  class Node {
    constructor(context, kind) {
      this.context = context;
      this.kind = kind;
      this.outputs = [];
      this.inputs = [];
      context.nodes.push(this);
    }
    connect(dest) { this.outputs.push(dest); dest.inputs.push(this); return dest; }
    disconnect() {
      for (const d of this.outputs) d.inputs = d.inputs.filter((n) => n !== this);
      this.outputs = [];
    }
  }

  class Context {
    constructor(init) {
      env.constructed.push(init);
      if (env.failConstruct > 0) { env.failConstruct--; throw new Error('no audio device'); }
      if (env.failWithOptions && init) throw new TypeError('AudioContext takes no arguments');
      this.options = init;
      this.sampleRate = init && init.sampleRate ? init.sampleRate : 44100;
      this.state = env.initialState;
      this.currentTime = 0;
      this.baseLatency = 0.01;
      this.outputLatency = 0.03;
      this.nodes = [];
      this.sources = []; // the sounds: every started source except the one below
      this.service = []; // the inaudible source that wakes the limiter (limiter.js, LIMITER_WAKE_S)
      this.listeners = {};
      this.resumeCalls = 0;
      this.suspendCalls = 0;
      this.closeCalls = 0;
      this.buffers = 0;
      this.created = [];
      this.destination = new Node(this, 'destination');
      if (env.features.compressor === false) this.createDynamicsCompressor = undefined;
      if (env.features.shaper === false) this.createWaveShaper = undefined;
      if (env.features.delay === false) this.createDelay = undefined;
      env.instances.push(this);
    }
    createGain() {
      if (env.failCreateGain) throw new Error('createGain failed');
      const n = new Node(this, 'gain');
      n.gain = new Param(1);
      return n;
    }
    createBufferSource() {
      const ctx = this;
      const n = new Node(this, 'source');
      n.buffer = null;
      n.playbackRate = new Param(1);
      n.loop = false;
      n.loopStart = 0;
      n.loopEnd = 0;
      n.started = null;
      n.stopped = null;
      n.ended = false;
      n.onended = null;
      n.start = (when = 0, offset = 0) => {
        if (n.started) throw new Error('InvalidStateError: start() called twice');
        if (!n.buffer) throw new Error('test: start() without a buffer');
        n.started = { when, offset, calledAt: ctx.currentTime };
        const data = n.buffer.getChannelData(0);
        if (n.buffer.length === Math.round(LIM.LIMITER_WAKE_S * ctx.sampleRate) && data[0] === Math.fround(LIM.LIMITER_WAKE_LEVEL)) {
          ctx.service.push(n); // kept apart, so that the counts below are counts of sounds
          ctx.buffers--;
          ctx.created = ctx.created.filter((b) => b !== n.buffer);
        } else {
          ctx.sources.push(n);
        }
      };
      n.stop = (when = 0) => {
        if (!n.started) throw new Error('InvalidStateError: stop() before start()');
        n.stopped = when;
      };
      return n;
    }
    createDynamicsCompressor() {
      const n = new Node(this, 'compressor');
      n.threshold = new Param(-24); n.knee = new Param(30); n.ratio = new Param(12);
      n.attack = new Param(0.003); n.release = new Param(0.25);
      n.reduction = 0;
      return n;
    }
    createDelay(maxDelayTime = 1) {
      const n = new Node(this, 'delay');
      n.maxDelayTime = maxDelayTime;
      n.delayTime = new Param(0);
      return n;
    }
    createWaveShaper() {
      const n = new Node(this, 'shaper');
      n.curve = null;
      n.oversample = 'none';
      return n;
    }
    createBuffer(channels, length, sampleRate) {
      this.buffers++;
      const data = Array.from({ length: channels }, () => new Float32Array(length));
      const buffer = { numberOfChannels: channels, length, sampleRate, duration: length / sampleRate, getChannelData: (c) => data[c] };
      if (env.features.copyToChannel !== false) buffer.copyToChannel = (source, c) => { data[c].set(source); };
      this.created.push(buffer);
      return buffer;
    }
    resume() {
      this.resumeCalls++;
      if (env.resume === 'throw') throw new Error('InvalidStateError: cannot resume');
      if (env.resume === 'reject') return Promise.reject(new Error('NotAllowedError: no user gesture'));
      if (env.resume === 'never') return new Promise(() => {});
      return Promise.resolve().then(() => { if (this.state !== 'closed') this.setState('running'); });
    }
    suspend() {
      this.suspendCalls++;
      return Promise.resolve().then(() => { if (this.state !== 'closed') this.setState('suspended'); });
    }
    close() {
      this.closeCalls++;
      return Promise.resolve().then(() => { this.setState('closed'); });
    }
    addEventListener(type, fn) { (this.listeners[type] ||= new Set()).add(fn); }
    removeEventListener(type, fn) { if (this.listeners[type]) this.listeners[type].delete(fn); }
    emit(type, event = {}) { for (const fn of [...(this.listeners[type] || [])]) fn({ type, ...event }); }
    setState(state) {
      if (this.state === state) return;
      this.state = state;
      this.emit('statechange');
    }
    /** Let time pass: sources whose end lies before the new time fire `ended`. */
    advance(seconds) {
      this.currentTime += seconds;
      for (const s of [...this.sources, ...this.service]) {
        if (s.ended) continue;
        const natural = s.loop ? Infinity : s.started.when + s.buffer.duration / s.playbackRate.value;
        const end = Math.min(natural, s.stopped === null ? Infinity : s.stopped);
        if (end <= this.currentTime) {
          s.ended = true;
          if (typeof s.onended === 'function') s.onended({ type: 'ended' });
        }
      }
    }
    get playing() { return this.sources.filter((s) => !s.ended); }
  }
  env.Context = Context;
  return env;
}

/**
 * A fetch that serves app/audio/ from disk. rules[file] (or rules['*']) lists what successive requests for a
 * file get: 'ok', an HTTP status, 'error', 'never', 'truncated', 'html', or { wait: promise } (then ok).
 */
function makeFetch(rules = {}) {
  const calls = [];
  let active = 0;
  let maxActive = 0;
  const fn = async (url, init) => {
    const nth = calls.filter((u) => u === url).length;
    calls.push(url);
    const file = String(url).split('/').pop();
    const list = rules[file] || rules['*'] || [];
    const rule = list.length ? list[Math.min(nth, list.length - 1)] : 'ok';
    active++;
    maxActive = Math.max(maxActive, active);
    try {
      await new Promise((resolve) => setImmediate(resolve));
      if (rule && typeof rule === 'object' && rule.wait) await rule.wait;
      if (rule === 'error') throw new TypeError('Failed to fetch');
      if (rule === 'never') {
        return await new Promise((_, reject) => {
          if (init && init.signal) init.signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted', 'AbortError')));
        });
      }
      if (typeof rule === 'number') return new Response('no', { status: rule });
      if (rule === 'html') return new Response('<!DOCTYPE html><title>DEFCON Board</title>', { status: 200 });
      const bytes = readBytes(path.join(AUDIO_DIR, file));
      if (rule === 'truncated') return new Response(bytes.subarray(0, bytes.length >> 1));
      return new Response(bytes);
    } finally {
      active--;
    }
  };
  fn.calls = calls;
  fn.maxActive = () => maxActive;
  fn.files = () => calls.map((u) => String(u).split('/').pop());
  return fn;
}

/** An engine wired to a scripted context. Returns { audio, env, fetch, voices, ctx() }. */
function makeEngine({ env = makeEnv(), rules, seed = 1, settings, extra = {} } = {}) {
  const fetch = makeFetch(rules);
  const voices = [];
  const audio = A.createAudio({
    baseUrl: 'audio/',
    contextClass: env.Context,
    isUserActive: () => env.active,
    fetch,
    random: prng(seed),
    settings,
    startTimeoutMs: 60,
    load: { pausesMs: [1], inactivityMs: 300 },
    onVoice: (v) => voices.push(v),
    ...extra,
  });
  return { audio, env, fetch, voices, ctx: () => env.instances[env.instances.length - 1] };
}

/** enable() + all wanted files loaded. */
async function running(options) {
  const e = makeEngine(options);
  assert.equal(await e.audio.enable(), true, 'enable()');
  await e.audio.preload();
  return e;
}

const relayEvent = (action, time, level = 3) => ({ type: 'relay', time, action, level });
const tickEvent = (time, remaining = 100) => ({ type: 'tick', time, remaining });

/** The chain of nodes from `node` down to the destination (first output each). */
function chainFrom(node) {
  const out = [node];
  while (out[out.length - 1].outputs.length) out.push(out[out.length - 1].outputs[0]);
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// the sound files
// ---------------------------------------------------------------------------------------------------------
test('files: app/audio holds exactly the sounds of assets.js, and the manifest agrees', () => {
  const man = manifest();
  const expected = Object.values(A.SOUNDS).flatMap((d) => d.files);
  assert.equal(new Set(expected).size, expected.length);
  const present = fs.readdirSync(AUDIO_DIR).filter((f) => f.endsWith('.wav')).sort();
  assert.deepEqual(present, expected.slice().sort(), 'the .wav files in app/audio');
  assert.equal(man.sample_rate, A.SAMPLE_RATE);
  assert.equal(man.sample_rate, SR);
  assert.equal(man.bits, 16);
  assert.equal(man.lead_s, A.LEAD_S);
  assert.deepEqual(Object.keys(man.sounds).sort(), Object.keys(A.SOUNDS).sort());
  for (const [name, def] of Object.entries(A.SOUNDS)) {
    assert.deepEqual(man.sounds[name].files.map((f) => f.file), [...def.files], name);
    assert.ok(def.files.length >= (name === 'roomTone' ? 1 : 3), `${name}: ${def.files.length} takes`);
  }
  assert.equal(man.sounds.roomTone.loop_start_s, A.SOUNDS.roomTone.loopStart);
  assert.equal(man.sounds.roomTone.loop_end_s, A.SOUNDS.roomTone.loopEnd);
  const total = assets().reduce((s, a) => s + a.bytes.length, 0);
  note(`${expected.length} files, ${total} bytes: ${Object.entries(A.SOUNDS).map(([n, d]) => `${n} x${d.files.length}`).join(', ')}`);
});

test('files: 48 kHz, 16 bit PCM, consistent headers; wav.js reads the stored samples exactly', () => {
  for (const a of assets()) {
    const h = a.header;
    assert.deepEqual([h.riff, h.wave, h.fmt, h.data], ['RIFF', 'WAVE', 'fmt ', 'data'], a.name);
    assert.equal(h.fmtSize, 16, a.name);
    assert.equal(h.format, 1, `${a.name}: linear PCM`);
    assert.equal(h.sampleRate, SR, a.name);
    assert.equal(h.bits, 16, a.name);
    assert.ok(h.channels === 1 || h.channels === 2, a.name);
    assert.equal(h.blockAlign, h.channels * 2, a.name);
    assert.equal(h.byteRate, SR * h.blockAlign, a.name);
    assert.equal(h.dataSize, a.bytes.length - 44, `${a.name}: data size`);
    assert.equal(h.riffSize, a.bytes.length - 8, `${a.name}: RIFF size`);
    assert.equal(h.dataSize % h.blockAlign, 0, a.name);
    assert.equal(inspectWavBytes(a.bytes), 'ok', a.name);
    const w = parseWav(a.bytes);
    assert.deepEqual([w.sampleRate, w.channels, w.frames, w.bitsPerSample, w.format], [SR, h.channels, a.frames, 16, 'pcm'], a.name);
    for (let c = 0; c < w.channels; c++) {
      for (let i = 0; i < a.frames; i += 1) {
        if (w.channelData[c][i] !== a.pcm[i * w.channels + c] / 32768) assert.fail(`${a.name}: sample ${i} of channel ${c}`);
      }
    }
  }
  note(`all ${assets().length} files: canonical 44 byte header, ${assets()[0].header.channels} channels`);
});

test('listening with numbers: duration, peak, RMS and spectral centroid of every sound', () => {
  const man = manifest();
  const rows = [];
  for (const a of assets()) {
    const d = a.info;
    const tp = M.toDb(M.truePeak(a.channels));
    const entry = man.sounds[a.group].files.find((f) => f.file === a.name);
    // the requirements of the task: peaks below -3 dBFS (also between the samples), not silent
    assert.ok(d.peakDb < -3, `${a.name}: sample peak ${fmt(d.peakDb)} dBFS`);
    assert.ok(tp < -3, `${a.name}: true peak ${fmt(tp)} dBFS`);
    assert.ok(d.rmsDb > -60, `${a.name}: RMS ${fmt(d.rmsDb)} dBFS`);
    assert.ok(d.dc < 0.005, `${a.name}: DC offset ${d.dc}`);
    // the generator's own numbers agree with this independent measurement
    assert.equal(entry.samples, a.frames, a.name);
    assert.ok(Math.abs(entry.peak_dbfs - d.peakDb) < 0.02, `${a.name}: manifest peak ${entry.peak_dbfs}, measured ${d.peakDb}`);
    assert.ok(Math.abs(entry.rms_dbfs - d.rmsDb) < 0.02, `${a.name}: manifest RMS ${entry.rms_dbfs}, measured ${d.rmsDb}`);
    assert.ok(Math.abs(entry.true_peak_dbfs - tp) < 0.1, `${a.name}: manifest true peak ${entry.true_peak_dbfs}, measured ${tp}`);
    assert.ok(Math.abs(entry.centroid_hz - d.centroidHz) < 1, `${a.name}: manifest centroid ${entry.centroid_hz}, measured ${d.centroidHz}`);
    if (a.group === 'roomTone') {
      assert.ok(A.SOUNDS.roomTone.loopEnd - A.SOUNDS.roomTone.loopStart >= 4, 'a loop of at least 4 s');
      assert.ok(Math.abs(d.durationS - (A.SOUNDS.roomTone.loopEnd + A.SOUNDS.roomTone.loopStart)) < 1e-9, 'pre-roll, loop, post-roll');
      assert.ok(d.powerCentroidHz < 200, `room tone is low: power centroid ${fmt(d.powerCentroidHz, 0)} Hz`);
      assert.ok(d.bandsDb['20-125'] > -3, 'most of the room tone is rumble below 125 Hz');
      assert.ok(d.peakDb - d.rmsDb < 20, 'a steady noise, not an event');
    } else {
      // an impact: short, starts with the hit, rings out to silence
      assert.ok(d.durationS >= 0.1 && d.durationS <= 0.6, `${a.name}: ${d.durationS} s`);
      assert.ok(d.peakAtMs < 10, `${a.name}: peak at ${fmt(d.peakAtMs)} ms`);
      assert.ok(d.t60Ms < d.durationS * 1000 - 10, `${a.name}: down 60 dB only at ${fmt(d.t60Ms, 0)} ms of ${d.durationS * 1000}`);
      assert.ok(d.t20Ms < 120, `${a.name}: still within 20 dB of the peak at ${fmt(d.t20Ms, 0)} ms (not a click)`);
      for (let c = 0; c < a.header.channels; c++) {
        assert.ok(Math.abs(a.pcm[c]) <= 8, `${a.name}: starts at code ${a.pcm[c]}`);
        assert.ok(Math.abs(a.pcm[a.pcm.length - a.header.channels + c]) <= 8, `${a.name}: ends at code ${a.pcm[a.pcm.length - a.header.channels + c]}`);
      }
      assert.ok(M.toDb(M.rms(a.channels, a.frames - 480, a.frames)) < -80, `${a.name}: the last 10 ms are silent`);
      const [lo, hi] = a.group === 'tick' ? [800, 4000] : [1500, 6000];
      assert.ok(d.centroidHz > lo && d.centroidHz < hi, `${a.name}: centroid ${fmt(d.centroidHz, 0)} Hz`);
    }
    rows.push(`${a.name.replace('.wav', '')} ${fmt(d.durationS, 3)} s peak ${fmt(d.peakDb)} (true ${fmt(tp)}) rms ${fmt(d.rmsDb)} dBFS centroid ${fmt(d.centroidHz, 0)} Hz`);
  }
  note(rows.join('; '));
});

test('loudness order: relay click over tick; the two relay sounds differ', () => {
  const peakOf = (group) => groupFiles(group).map((a) => a.info.peakDb);
  const rmsOf = (group) => groupFiles(group).map((a) => a.info.rmsDb);
  const relayMin = Math.min(...peakOf('relayOn'), ...peakOf('relayOff'));
  const tickMax = Math.max(...peakOf('tick'));
  assert.ok(tickMax < relayMin - 3, `loudest tick ${fmt(tickMax)} dBFS, quietest relay ${fmt(relayMin)} dBFS`);
  const mean = (list) => list.reduce((s, v) => s + v, 0) / list.length;
  const on = mean(groupFiles('relayOn').map((a) => a.info.centroidHz));
  const off = mean(groupFiles('relayOff').map((a) => a.info.centroidHz));
  assert.ok(Math.abs(on - off) / Math.min(on, off) > 0.1, `pulling in ${fmt(on, 0)} Hz, dropping out ${fmt(off, 0)} Hz`);
  note(`peaks: relay on ${fmt(Math.min(...peakOf('relayOn')))}..${fmt(Math.max(...peakOf('relayOn')))}, off ${fmt(Math.min(...peakOf('relayOff')))}..${fmt(Math.max(...peakOf('relayOff')))}, tick ${fmt(Math.min(...peakOf('tick')))}..${fmt(tickMax)} dBFS`);
  note(`RMS: relay on ${fmt(mean(rmsOf('relayOn')))}, off ${fmt(mean(rmsOf('relayOff')))}, tick ${fmt(mean(rmsOf('tick')))}, room tone ${fmt(mean(rmsOf('roomTone')))} dBFS; mean centroid on ${fmt(on, 0)} Hz, off ${fmt(off, 0)} Hz`);
});

test('the takes of a sound differ from each other, and still sound like the same thing', () => {
  for (const group of ['relayOn', 'relayOff', 'tick']) {
    const files = groupFiles(group);
    const monos = files.map((a) => M.mono(a.channels));
    const r = [];
    for (let i = 0; i < files.length; i++) {
      for (let j = i + 1; j < files.length; j++) {
        assert.notDeepEqual(files[i].pcm, files[j].pcm, `${files[i].name} and ${files[j].name} are the same file`);
        r.push(M.maxCorrelation(monos[i], monos[j], 96).value);
      }
    }
    const max = Math.max(...r), min = Math.min(...r), meanR = r.reduce((s, v) => s + v, 0) / r.length;
    const residualDb = 10 * Math.log10(1 - max * max);
    // not repeats: even the most similar pair differs by a clearly audible residual
    assert.ok(residualDb > -26, `${group}: two takes are nearly identical (correlation ${max})`);
    // one mechanism: similar level and colour
    const peaks = files.map((a) => a.info.peakDb), cents = files.map((a) => a.info.centroidHz), levels = files.map((a) => a.info.rmsDb);
    assert.ok(Math.max(...peaks) - Math.min(...peaks) < 3, `${group}: peaks spread over ${Math.max(...peaks) - Math.min(...peaks)} dB`);
    assert.ok(Math.max(...levels) - Math.min(...levels) < 3, `${group}: RMS spread`);
    assert.ok(Math.max(...cents) / Math.min(...cents) < 1.15, `${group}: centroids ${Math.min(...cents)}..${Math.max(...cents)} Hz`);
    note(`${group}: ${files.length} takes, correlation between two takes ${fmt(min, 3)}..${fmt(max, 3)} (mean ${fmt(meanR, 3)}), closest pair differs by ${fmt(residualDb, 1)} dB re the take, peaks within ${fmt(Math.max(...peaks) - Math.min(...peaks))} dB, centroids within ${fmt(Math.max(...cents) - Math.min(...cents), 0)} Hz`);
  }
});

test('room tone: the loop has no seam', () => {
  const a = groupFiles('roomTone')[0];
  const def = A.SOUNDS.roomTone;
  const start = Math.round(def.loopStart * SR), end = Math.round(def.loopEnd * SR);
  const loop = end - start;
  assert.equal(start, def.loopStart * SR, 'loop start on a sample');
  assert.equal(end, def.loopEnd * SR, 'loop end on a sample');
  assert.equal(a.frames, end + start, 'file = pre-roll + loop + post-roll of the same length');
  const ch = a.header.channels;
  const at = (i, c) => a.pcm[i * ch + c];
  // 1. the pre-roll repeats the end of the loop, the post-roll its start: playing across the wrap is playing
  //    the stored samples straight through, for any interpolator a browser may use
  let pre = 0, post = 0;
  for (let c = 0; c < ch; c++) {
    for (let i = 0; i < start; i++) {
      pre = Math.max(pre, Math.abs(at(i, c) - at(i + loop, c)));
      post = Math.max(post, Math.abs(at(end + i, c) - at(start + i, c)));
    }
  }
  assert.ok(pre <= 4, `pre-roll differs from the end of the loop by ${pre} LSB`);
  assert.ok(post <= 4, `post-roll differs from the start of the loop by ${post} LSB`);
  // 2. the jump from the last sample of the loop to the first is an ordinary step of this signal
  let wrapStep = 0, wrapCurve = 0;
  const steps = [], curves = [];
  for (let c = 0; c < ch; c++) {
    wrapStep = Math.max(wrapStep, Math.abs(at(start, c) - at(end - 1, c)));
    wrapCurve = Math.max(wrapCurve, Math.abs(at(start + 1, c) - 2 * at(start, c) + at(end - 1, c)), Math.abs(at(start, c) - 2 * at(end - 1, c) + at(end - 2, c)));
    for (let i = start + 1; i < end; i++) steps.push(Math.abs(at(i, c) - at(i - 1, c)));
    for (let i = start + 1; i < end - 1; i++) curves.push(Math.abs(at(i + 1, c) - 2 * at(i, c) + at(i - 1, c)));
  }
  const p999 = (list) => { const s = Float64Array.from(list).sort(); return s[Math.floor(0.999 * (s.length - 1))]; };
  const rmsOf = (list) => Math.sqrt(list.reduce((s, v) => s + v * v, 0) / list.length);
  const stepLimit = p999(steps), curveLimit = p999(curves);
  assert.ok(wrapStep <= stepLimit, `step across the wrap ${wrapStep} LSB, 99.9 % of all steps are below ${stepLimit}`);
  assert.ok(wrapCurve <= curveLimit, `curvature across the wrap ${wrapCurve} LSB, 99.9 % below ${curveLimit}`);
  // 3. no burst of high frequencies at the wrap: first difference (a high-pass) in 2 ms windows, the loop
  //    laid end to end so that the wrap is in the middle
  const k = 96;
  const diffSq = new Float64Array(loop);
  for (let c = 0; c < ch; c++) {
    for (let i = 0; i < loop; i++) {
      const cur = at(start + ((i + loop / 2) % loop), c), prev = at(start + ((i + loop / 2 - 1 + loop) % loop), c);
      diffSq[i] += (cur - prev) * (cur - prev);
    }
  }
  const windows = [];
  for (let i = 0; i + k <= loop; i += k / 2) { let s = 0; for (let j = 0; j < k; j++) s += diffSq[i + j]; windows.push(s); }
  const sorted = Float64Array.from(windows).sort();
  const median = sorted[sorted.length >> 1];
  const centre = Math.round((loop / 2) / (k / 2));
  const atWrap = Math.max(windows[centre - 2], windows[centre - 1], windows[centre]);
  const wrapDb = 10 * Math.log10(atWrap / median), p999Db = 10 * Math.log10(sorted[Math.floor(0.999 * (sorted.length - 1))] / median);
  assert.ok(wrapDb <= p999Db, `high-frequency energy at the wrap ${fmt(wrapDb, 1)} dB over the median, 99.9 % of all windows below ${fmt(p999Db, 1)} dB`);
  // 4. steady level, faint hum
  const loopChannels = a.channels.map((x) => x.subarray(start, end));
  const levels = [];
  for (let i = 0; i + SR / 2 <= loop; i += SR / 2) levels.push(M.toDb(M.rms(loopChannels, i, i + SR / 2)));
  assert.ok(Math.max(...levels) - Math.min(...levels) < 8, `level over the loop ${Math.min(...levels)}..${Math.max(...levels)} dBFS`);
  const spec = M.spectrum([M.mono(loopChannels)], SR);
  const mains = manifest().sounds.roomTone.mains_hz;
  let hum = 0, all = 0;
  for (let b = 1; b < spec.power.length; b++) all += spec.power[b];
  const partials = [];
  for (const mult of [1, 2, 3, 4, 6, 8]) {
    const bin = Math.round(mult * mains / spec.binHz);
    let p = 0;
    for (let b = bin - 2; b <= bin + 2; b++) p += spec.power[b];
    hum += p;
    // RMS of the partial: |X| / n * 2 is its amplitude
    partials.push(`${mult * mains} Hz ${fmt(10 * Math.log10(2 * p / (loop * loop)), 1)}`);
  }
  const humDb = 10 * Math.log10(hum / all);
  assert.ok(humDb < -6 && humDb > -40, `hum ${fmt(humDb, 1)} dB re the whole room tone (present, but faint)`);
  note(`loop ${loop} samples (${loop / SR} s), pre-roll vs loop end ${pre} LSB, post-roll vs loop start ${post} LSB`);
  note(`step across the wrap ${wrapStep} LSB (RMS of all steps ${fmt(rmsOf(steps), 1)}, 99.9 % below ${stepLimit}); curvature ${wrapCurve} LSB (RMS ${fmt(rmsOf(curves), 1)}, 99.9 % below ${curveLimit}); high-frequency energy at the wrap ${fmt(wrapDb, 1)} dB re median (99.9 % below ${fmt(p999Db, 1)})`);
  note(`level in 0.5 s windows ${fmt(Math.min(...levels))}..${fmt(Math.max(...levels))} dBFS; mains hum ${fmt(humDb, 1)} dB re total, partials (dBFS): ${partials.join(', ')}`);
});

test('python cross-check: pipeline/audio/analyze.py measures the same and finds no problem', () => {
  if (!pythonAvailable()) { skip('no Python with numpy here (set DEFCON_PYTHON)'); return; }
  {
    const r = spawnSync(pythonPath(), [path.join(ROOT, 'pipeline', 'audio', 'analyze.py'), AUDIO_DIR, '--json', '-'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (r.error || (r.status !== 0 && r.status !== 1)) { skip(`analyze.py did not run (${r.error ? r.error.message : String(r.stderr).trim().split('\n').pop()})`); return; }
    const report = JSON.parse(r.stdout);
    assert.deepEqual(report.problems, [], 'problems found by analyze.py');
    assert.equal(r.status, 0);
    let worst = { peak: 0, rms: 0, centroid: 0, truePeak: 0 };
    for (const a of assets()) {
      const p = report.files[a.name];
      assert.ok(p, a.name);
      assert.equal(p.samples, a.frames, a.name);
      worst.peak = Math.max(worst.peak, Math.abs(p.peak_dbfs - a.info.peakDb));
      worst.rms = Math.max(worst.rms, Math.abs(p.rms_dbfs - a.info.rmsDb));
      worst.centroid = Math.max(worst.centroid, Math.abs(p.centroid_hz - a.info.centroidHz));
      worst.truePeak = Math.max(worst.truePeak, Math.abs(p.true_peak_dbfs - M.toDb(M.truePeak(a.channels))));
    }
    assert.ok(worst.peak < 1e-6 && worst.rms < 1e-6, `levels differ: ${JSON.stringify(worst)}`);
    assert.ok(worst.centroid < 0.01, `centroids differ by ${worst.centroid} Hz`);
    assert.ok(worst.truePeak < 0.1, `true peaks differ by ${worst.truePeak} dB`);
    const aw = (group) => report.files[A.SOUNDS[group].files[0]].a_weighted_fast_max_dbfs;
    note(`numpy/scipy vs this file: peak within ${worst.peak.toExponential(1)} dB, RMS ${worst.rms.toExponential(1)} dB, centroid ${worst.centroid.toExponential(1)} Hz, true peak ${fmt(worst.truePeak, 3)} dB (different interpolators)`);
    note(`A-weighted fast maximum of the first take: relay on ${fmt(aw('relayOn'), 1)}, off ${fmt(aw('relayOff'), 1)}, tick ${fmt(aw('tick'), 1)}, room tone ${fmt(aw('roomTone'), 1)} dBFS`);
  }
});

// ---------------------------------------------------------------------------------------------------------
// units
// ---------------------------------------------------------------------------------------------------------
test('measure.js: FFT of any length, levels, correlation', () => {
  // any-length transform against the definition
  let worst = 0;
  for (const n of [1, 2, 7, 16, 37, 100, 128, 243]) {
    const rnd = prng(n);
    const x = Float64Array.from({ length: n }, () => rnd() * 2 - 1);
    const { re, im } = M.rfft(x);
    assert.equal(re.length, Math.floor(n / 2) + 1);
    for (let k = 0; k < re.length; k++) {
      let r = 0, s = 0;
      for (let j = 0; j < n; j++) { r += x[j] * Math.cos(2 * Math.PI * j * k / n); s -= x[j] * Math.sin(2 * Math.PI * j * k / n); }
      worst = Math.max(worst, Math.abs(r - re[k]), Math.abs(s - im[k]));
    }
  }
  assert.ok(worst < 1e-10, `rfft differs from the DFT sum by ${worst}`);
  // a 1 kHz sine of amplitude 0.5, in a length that is not a power of two
  const n = 4800;
  const sine = Float64Array.from({ length: n }, (_, i) => 0.5 * Math.sin(2 * Math.PI * 1000 * i / SR));
  assert.ok(Math.abs(M.peak([sine]).value - 0.5) < 1e-3);
  assert.ok(Math.abs(M.toDb(M.rms([sine])) - (M.toDb(0.5) - 3.0103)) < 1e-3);
  const spec = M.spectrum([sine], SR);
  const c = M.centroids(spec);
  assert.ok(Math.abs(c.centroid - 1000) < 1e-6 && Math.abs(c.powerCentroid - 1000) < 1e-6, `centroid of a 1 kHz sine: ${c.centroid}`);
  assert.ok(Math.abs(M.bandDb(spec, 500, 2000)) < 1e-9);
  assert.ok(Math.abs(M.truePeak([sine]) - 0.5) < 2e-3, 'true peak of a sine');
  // a sine sampled so that the samples miss its crest: 12 kHz with a phase of 45 degrees
  const fast = Float64Array.from({ length: 480 }, (_, i) => Math.sin(2 * Math.PI * 12000 * i / SR + Math.PI / 4));
  assert.ok(Math.abs(M.peak([fast]).value - Math.SQRT1_2) < 1e-9);
  assert.ok(M.truePeak([fast]) > 0.99, `true peak ${M.truePeak([fast])} of a sine whose samples only reach 0.707`);
  // correlation finds a shifted, scaled copy
  const rnd = prng(5);
  const a = Float64Array.from({ length: 2000 }, () => rnd() - 0.5);
  const b = new Float64Array(2000);
  for (let i = 7; i < 2000; i++) b[i] = -0.3 * a[i - 7] * -1;
  const r = M.maxCorrelation(a, b, 20);
  assert.equal(r.lag, 7);
  assert.ok(r.value > 0.99);
  assert.ok(Math.abs(M.maxCorrelation(a, Float64Array.from({ length: 2000 }, () => rnd() - 0.5), 20).value) < 0.2);
  // envelope and decay times
  const decay = Float64Array.from({ length: 48000 }, (_, i) => Math.exp(-i / 4800) * (i % 2 ? 1 : -1));
  const env = M.envelope([decay], SR, 0.001);
  assert.ok(Math.abs(M.lastAbove(env, SR, -20) - 0.1 * Math.log(10)) < 0.002, `-20 dB after ${M.lastAbove(env, SR, -20)} s`);
  assert.deepEqual(M.extent([Float32Array.from([0, 0, 0.5, 0, -0.1, 0])]), { first: 2, last: 4 });
  note(`rfft vs DFT definition: max error ${worst.toExponential(1)}`);
});

test('wav.js: PCM 8/16/24/32 bit, float 32/64, extensible header, extra chunks, damaged files', () => {
  const ramp = (n, scale) => Array.from({ length: n }, (_, i) => ((i * 37) % 200 - 100) / scale);
  for (const [format, bits, scale] of [[1, 8, 128], [1, 16, 32768], [1, 24, 8388608], [1, 32, 2147483648], [3, 32, 256], [3, 64, 1024]]) {
    const samples = [ramp(50, scale), ramp(50, scale).reverse(), ramp(50, scale).map((v) => -v)];
    const w = parseWav(makeWav({ format, bits, samples, sampleRate: 44100 }));
    assert.deepEqual([w.sampleRate, w.channels, w.frames, w.bitsPerSample, w.format], [44100, 3, 50, bits, format === 3 ? 'float' : 'pcm']);
    assert.ok(Math.abs(w.duration - 50 / 44100) < 1e-12);
    for (let c = 0; c < 3; c++) for (let i = 0; i < 50; i++) assert.equal(w.channelData[c][i], Math.fround(samples[c][i]), `${bits} bit, format ${format}, channel ${c}, sample ${i}`);
  }
  // full scale
  const edge = parseWav(makeWav({ bits: 16, samples: [[-1, 32767 / 32768, 0]] }));
  assert.deepEqual([...edge.channelData[0]], [-1, Math.fround(32767 / 32768), 0]);
  // WAVE_FORMAT_EXTENSIBLE, a LIST chunk of odd length before fmt and another one before data
  const odd = new Uint8Array([1, 2, 3]);
  const ext = parseWav(makeWav({ bits: 24, samples: [[0.25, -0.5]], extensible: true, before: [['LIST', odd]], after: [['fact', new Uint8Array(4)]] }));
  assert.deepEqual([...ext.channelData[0]], [0.25, -0.5]);
  // views with an offset, and a 16 bit file at an odd byte offset (no aligned Int16Array possible)
  const plain = makeWav({ bits: 16, samples: [[0.5, -0.25, 0.125]] });
  const shifted = new Uint8Array(plain.length + 3);
  shifted.set(plain, 3);
  assert.deepEqual([...parseWav(shifted.subarray(3)).channelData[0]], [0.5, -0.25, 0.125]);
  assert.deepEqual([...parseWav(plain.buffer).channelData[0]], [0.5, -0.25, 0.125]);
  assert.deepEqual([...parseWav(new DataView(plain.buffer)).channelData[0]], [0.5, -0.25, 0.125]);
  // a file cut short, and a streamed file with the size never filled in: the samples that are there
  assert.equal(parseWav(plain.subarray(0, plain.length - 2)).frames, 2);
  assert.equal(parseWav(makeWav({ bits: 16, samples: [[0.5, -0.25, 0.125]], dataSize: 0xffffffff })).frames, 3);
  // not sound at all
  const bad = [
    [new Uint8Array(0), /RIFF/], [new TextEncoder().encode('<!DOCTYPE html><html></html>'), /RIFF/],
    [plain.subarray(0, 20), /fmt|data/], [makeWav({ format: 6, bits: 8, samples: [[0]] }), /unsupported sample format/],
    [makeWav({ bits: 16, samples: [[0]], blockAlign: 3 }), /block align/], [makeWav({ bits: 16, samples: [[0]], sampleRate: 10 }), /sample rate/],
  ];
  for (const [bytes, pattern] of bad) assert.throws(() => parseWav(bytes), (err) => err instanceof WavError && pattern.test(err.message), String(pattern));
  assert.throws(() => parseWav('RIFF'), WavError);
  assert.throws(() => parseWav(null), WavError);
});

test('loader: retries what can be retried, gives up on the rest, never hangs', async () => {
  const file = A.SOUNDS.tick.files[0];
  const good = readBytes(path.join(AUDIO_DIR, file));
  const pauses = [];
  const opts = (fetch, more = {}) => ({ fetch, sleep: async (ms) => { pauses.push(ms); }, inactivityMs: 80, ...more });
  // plain success, body read as a stream
  let f = makeFetch();
  let r = await fetchWavBytes(`audio/${file}`, opts(f));
  assert.equal(r.attempts, 1);
  assert.deepEqual(r.bytes, good);
  // 503, then a network error, then success: three attempts with growing pauses
  f = makeFetch({ [file]: [503, 'error', 'ok'] });
  const retries = [];
  r = await fetchWavBytes(`audio/${file}`, opts(f, { onRetry: (x) => retries.push(`${x.attempt}:${x.error.message}`) }));
  assert.equal(r.attempts, 3);
  assert.deepEqual(r.bytes, good);
  assert.deepEqual(pauses, [400, 1500]);
  assert.deepEqual(retries, ['1:HTTP 503', '2:Failed to fetch']);
  // a body that stops half way is detected and fetched again
  f = makeFetch({ [file]: ['truncated', 'ok'] });
  r = await fetchWavBytes(`audio/${file}`, opts(f));
  assert.equal(r.attempts, 2);
  assert.equal(r.bytes.length, good.length);
  // permanent: 404, and a server that answers every path with its HTML page
  for (const [rule, pattern] of [[404, /HTTP 404/], ['html', /not a WAV file/]]) {
    f = makeFetch({ [file]: [rule] });
    await assert.rejects(fetchWavBytes(`audio/${file}`, opts(f)), (err) => err instanceof LoadError && err.permanent && pattern.test(err.message));
    assert.equal(f.calls.length, 1, `${rule}: no retry`);
  }
  // still failing after all attempts: the last error, flagged as not permanent
  f = makeFetch({ [file]: [500] });
  await assert.rejects(fetchWavBytes(`audio/${file}`, opts(f, { attempts: 4 })), (err) => err instanceof LoadError && !err.permanent && err.status === 500);
  assert.equal(f.calls.length, 4);
  // a server that never answers: the watchdog ends each attempt, also when the transfer cannot be aborted
  const started = performance.now();
  f = makeFetch({ [file]: ['never'] });
  await assert.rejects(fetchWavBytes(`audio/${file}`, opts(f, { attempts: 2 })), /no data for/);
  const deaf = () => new Promise(() => {});
  await assert.rejects(fetchWavBytes(`audio/${file}`, opts(deaf, { attempts: 1 })), /no data for/);
  // a body that stalls after the headers
  const stalled = async () => new Response(new ReadableStream({ start(controller) { controller.enqueue(good.subarray(0, 1000)); } }));
  await assert.rejects(fetchWavBytes(`audio/${file}`, opts(stalled, { attempts: 1 })), /no data for/);
  const waited = performance.now() - started;
  assert.ok(waited < 2000, `three stalled transfers took ${waited} ms with a watchdog of 80 ms`);
  // a slow but moving transfer is not cut off: 12 chunks, 30 ms apart, watchdog 80 ms
  const slow = async () => {
    let i = 0;
    const step = Math.ceil(good.length / 12);
    return new Response(new ReadableStream({
      async pull(controller) {
        await sleep(30);
        if (i >= good.length) { controller.close(); return; }
        controller.enqueue(good.subarray(i, i + step));
        i += step;
      },
    }));
  };
  r = await fetchWavBytes(`audio/${file}`, opts(slow, { attempts: 1 }));
  assert.deepEqual(r.bytes, good);
  // a response without a readable stream (old browsers)
  r = await fetchWavBytes(`audio/${file}`, opts(async () => ({ ok: true, status: 200, arrayBuffer: async () => good.buffer.slice(0) })));
  assert.deepEqual(r.bytes, good);
  // no fetch at all, a fetch that throws synchronously, cancellation
  await assert.rejects(fetchWavBytes(`audio/${file}`, opts(() => { throw new Error('blocked by the sandbox'); }, { attempts: 1 })), /blocked by the sandbox/);
  await assert.rejects(fetchWavBytes(`audio/${file}`, opts(makeFetch(), { cancelled: () => true })), /cancelled/);
  assert.equal(inspectWavBytes(good), 'ok');
  assert.equal(inspectWavBytes(good.subarray(0, 5000)), 'truncated');
  assert.equal(inspectWavBytes(good.subarray(0, 3)), 'truncated');
  assert.equal(inspectWavBytes(new Uint8Array(0)), 'foreign');
  assert.equal(inspectWavBytes(new TextEncoder().encode('<!DOCTYPE html>')), 'foreign');
  note(`stalled transfers ended by the watchdog after ${Math.round(waited)} ms in total (3 cases, 4 attempts, 80 ms each)`);
});

test('limiter.js: make-up gain of the compressor, soft clip curve', () => {
  // (1 / curve(1)) ^ 0.6 with curve(1) = threshold * (1 / threshold) ^ (1 / ratio)
  const makeup = LIM.compressorMakeupGain();
  const expectDb = -0.6 * LIM.LIMITER.thresholdDb * (1 - 1 / LIM.LIMITER.ratio);
  assert.ok(Math.abs(M.toDb(makeup) - expectDb) < 1e-9, `make-up ${M.toDb(makeup)} dB`);
  assert.ok(Math.abs(M.toDb(LIM.compressorMakeupGain(-24, 0, 12)) - 0.6 * 22) < 1e-9, 'Web Audio defaults with a hard knee: 13.2 dB');
  assert.equal(LIM.compressorMakeupGain(0, 0, 20), 1);
  assert.throws(() => LIM.compressorMakeupGain(-3, 6, 20), RangeError);
  // static curve: identity up to the threshold, 1/20 of every further decibel
  const t = dbToGain(LIM.LIMITER.thresholdDb);
  assert.equal(LIM.compressorCurve(0.5, -3, 20), 0.5);
  assert.equal(LIM.compressorCurve(-t, -3, 20), -t);
  assert.ok(Math.abs(M.toDb(LIM.compressorCurve(dbToGain(17), -3, 20)) - (-3 + 1)) < 1e-9);
  // soft clip: identity below the knee, monotonic, odd, bounded below full scale
  assert.ok(LIM.CLIP_KNEE > t, 'the clipper starts above the limiter threshold');
  assert.ok(LIM.CLIP_CEILING < 1 && LIM.CLIP_CEILING > LIM.CLIP_KNEE);
  for (const x of [0, 0.1, -0.3, 0.5, LIM.CLIP_KNEE, -LIM.CLIP_KNEE]) assert.equal(LIM.softClip(x), x);
  let prev = -Infinity;
  for (let i = -3000; i <= 3000; i++) {
    const x = i / 1000, y = LIM.softClip(x);
    assert.ok(y >= prev && Math.abs(y) <= LIM.CLIP_CEILING + 1e-12 && Math.abs(y + LIM.softClip(-x)) < 1e-15, `softClip(${x}) = ${y}`);
    prev = y;
  }
  assert.equal(LIM.softClip(NaN), 0);
  const curve = LIM.softClipCurve();
  assert.ok(curve instanceof Float32Array && curve.length === LIM.CLIP_CURVE_POINTS && curve.length % 2 === 1);
  const mid = (curve.length - 1) / 2;
  assert.equal(curve[mid], 0);
  // exactly linear below the knee, so that linear interpolation between the points is exact there
  for (let i = 0; i < curve.length; i++) {
    const x = 2 * i / (curve.length - 1) - 1;
    if (Math.abs(x) <= LIM.CLIP_KNEE) assert.equal(curve[i], Math.fround(x), `curve point ${i}`);
    assert.ok(Math.abs(curve[i]) <= LIM.CLIP_CEILING + 1e-7);
  }
  assert.equal((LIM.CLIP_KNEE * (curve.length - 1) / 2) % 1, 0, 'the knee is a curve point');
  // the whole output stage in the steady state: +20 dBFS in, below the clipper knee out
  assert.ok(LIM.outputStageCeiling(10) < LIM.CLIP_KNEE);
  // the look-ahead of the node in frames (measured in Chromium at these rates): 6 ms rounded down, at most 1023
  const measured = { 8000: 48, 11025: 66, 16000: 96, 22050: 132, 24000: 144, 32000: 192, 44100: 264, 48000: 288, 88200: 529, 96000: 576, 176400: 1023, 192000: 1023 };
  for (const [rate, frames] of Object.entries(measured)) assert.equal(LIM.limiterDelayFrames(Number(rate)), frames, `${rate} Hz`);
  assert.equal(LIM.limiterDelayFrames(SR) / SR, LIM.LIMITER_LOOKAHEAD_S);
  for (const bad of [0, -48000, NaN, Infinity, undefined, null, '48000 Hz']) assert.equal(LIM.limiterDelayFrames(bad), 0, String(bad));
  note(`make-up gain ${fmt(M.toDb(makeup), 3)} dB (removed again by the engine), soft clip knee ${LIM.CLIP_KNEE} (${fmt(M.toDb(LIM.CLIP_KNEE))} dBFS), ceiling ${fmt(LIM.CLIP_CEILING, 4)} (${fmt(M.toDb(LIM.CLIP_CEILING))} dBFS); steady-state output for +20 dBFS in: ${fmt(M.toDb(LIM.outputStageCeiling(10)))} dBFS`);
});

test('schedule: which event makes which sound', () => {
  assert.equal(SCH.soundOfEvent(relayEvent('break', 1)), 'relayOff');
  assert.equal(SCH.soundOfEvent(relayEvent('make', 1)), 'relayOn');
  assert.equal(SCH.soundOfEvent({ type: 'relay' }), 'relayOn');
  assert.equal(SCH.soundOfEvent(tickEvent(1)), 'tick');
  for (const silent of [{ type: 'expired', time: 1 }, { type: 'level' }, {}, null, undefined, 'tick', 5, []]) assert.equal(SCH.soundOfEvent(silent), null);
  assert.deepEqual(['relayOn', 'relayOff', 'tick', 'roomTone'].map(SCH.busOfSound), ['relay', 'relay', 'tick', 'roomTone']);
  // every sound of an event has files, every bus has a gain and a setting
  for (const sound of ['relayOn', 'relayOff', 'tick']) assert.ok(A.SOUNDS[sound].files.length > 0);
  for (const bus of ['relay', 'tick', 'roomTone']) { assert.ok(bus in A.BUS_GAIN_DB); assert.ok(bus in A.DEFAULT_SETTINGS); }
});

/** currentTime as a page sees it: the true audio clock, but only advancing once per audio callback. */
function steppedClock(quantumS, offsetS) {
  const truth = (ms) => (ms - T0) / 1000 + offsetS;
  return { truth, read: (ms) => Math.floor(truth(ms) / quantumS + 1e-9) * quantumS };
}

test('schedule: the clock map removes the staircase of currentTime', () => {
  for (const quantum of [128 / 48000, 0.01, 0.04]) {
    const clock = steppedClock(quantum, 12.3456);
    const map = SCH.createClockMap();
    const rnd = prng(3);
    let worstRaw = 0, worstMapped = 0, worstCold = 0;
    let t = T0;
    for (let i = 0; i < 2000; i++) {
      t += 16.667 + (rnd() - 0.5) * 3; // animation frames with some jitter
      const read = clock.read(t);
      const mapped = map.observe(t, read);
      const truth = clock.truth(t);
      assert.ok(mapped >= read - 1e-12 && mapped <= truth + 1e-9, 'between the reading and the truth');
      if (i === 0) worstCold = truth - mapped;
      if (i > 150) { worstRaw = Math.max(worstRaw, truth - read); worstMapped = Math.max(worstMapped, truth - mapped); }
      assert.ok(Math.abs(map.toContextTime(t + 500) - (mapped + 0.5)) < 1e-9);
      assert.ok(map.size <= 400, `the list of readings stays short (${map.size})`);
    }
    assert.ok(worstRaw > quantum * 0.9, 'a single reading is late by up to one callback');
    assert.ok(worstMapped < Math.max(0.0005, quantum * 0.12), `callback ${quantum * 1000} ms: mapped time late by ${worstMapped * 1000} ms`);
    note(`callback ${fmt(quantum * 1000, 1)} ms: single reading late by up to ${fmt(worstRaw * 1000, 2)} ms, mapped ${fmt(worstMapped * 1000, 3)} ms (first reading ${fmt(worstCold * 1000, 2)} ms)`);
  }
  // a page at rest reports once a second: the newest CLOCK_MIN_READINGS readings are kept (up to
  // CLOCK_MAX_WINDOW_MS), so the estimate is the largest of 24 readings and not of the 3 that fit into 2.5 s
  assert.deepEqual([SCH.CLOCK_WINDOW_MS, SCH.CLOCK_MIN_READINGS, SCH.CLOCK_MAX_WINDOW_MS], [2500, 24, 30000]);
  {
    const clock = steppedClock(0.01, 3);
    const map = SCH.createClockMap();
    const short = SCH.createClockMap({ minReadings: 1 }); // nothing older than 2.5 s
    const rnd = prng(17);
    let worst = 0, worstShort = 0, moved = 0, movedShort = 0, before = NaN, beforeShort = NaN;
    for (let i = 0; i < 600; i++) {
      const t = T0 + i * 1000 + 1 + rnd() * 12; // the timer fires 1..13 ms after the second
      const lag = clock.truth(t) - map.observe(t, clock.read(t));
      const lagShort = clock.truth(t) - short.observe(t, clock.read(t));
      assert.ok(lag >= -1e-9 && lag <= lagShort + 1e-9 && lagShort <= 0.01 + 1e-9, 'never ahead of the truth, never worse than the short window');
      assert.ok(map.size <= SCH.CLOCK_MIN_READINGS && short.size <= 4, `${map.size} and ${short.size} readings kept`);
      if (i > 30) {
        worst = Math.max(worst, lag); worstShort = Math.max(worstShort, lagShort);
        if (Math.abs(lag - before) > 1e-7) moved++;
        if (Math.abs(lagShort - beforeShort) > 1e-7) movedShort++;
      }
      before = lag; beforeShort = lagShort;
    }
    assert.ok(worst < 0.004 && worstShort > 0.006, `late by up to ${worst * 1000} ms (2.5 s window alone: ${worstShort * 1000} ms)`);
    assert.ok(moved * 3 < movedShort, `the estimate moved ${moved} times (2.5 s window alone: ${movedShort})`);
    note(`one reading a second, 10 ms callback: mapped time late by up to ${fmt(worst * 1000, 2)} ms and changed ${moved} times in 569 s (largest of the 3 readings of 2.5 s: ${fmt(worstShort * 1000, 2)} ms, changed ${movedShort} times)`);
  }
  // what is kept is forgotten in time. The audio clock loses 50 ms against the wall clock (an underrun, less
  // than CLOCK_JUMP_S): a busy page has the new relation after 2.5 s, a page at rest after 24 readings, and
  // with one reading every 2 s after 30 s. Until then the sounds come that much later, never earlier.
  const forgotten = [];
  for (const [stepMs, limitMs] of [[16, SCH.CLOCK_WINDOW_MS + 16], [1000, SCH.CLOCK_MIN_READINGS * 1000], [2000, SCH.CLOCK_MAX_WINDOW_MS + 2000]]) {
    const m = SCH.createClockMap();
    let t = T0;
    for (let i = 0; i < 400; i++) { t += stepMs; m.observe(t, (t - T0) / 1000 + 7); }
    const lost = 0.05;
    const from = t;
    let after = NaN;
    for (let i = 0; i < 400 && !(after === after); i++) {
      t += stepMs;
      const truth = (t - T0) / 1000 + 7 - lost;
      const mapped = m.observe(t, truth);
      assert.ok(mapped >= truth - 1e-9 && mapped <= truth + lost + 1e-9);
      if (mapped - truth < 1e-9) after = t - from;
    }
    assert.ok(after <= limitMs && after > limitMs - 2 * stepMs - 1, `readings every ${stepMs} ms: the old relation was kept for ${after} ms`);
    forgotten.push(`${fmt(after / 1000, 1)} s`);
  }
  note(`a lost 50 ms of audio clock is forgotten after ${forgotten.join(', ')} with readings every 16 ms, 1 s, 2 s`);
  // the audio clock stood still for a second (context suspended): the next reading starts afresh
  const m2 = SCH.createClockMap();
  m2.observe(T0, 5);
  m2.observe(T0 + 100, 5.1);
  assert.ok(Math.abs(m2.observe(T0 + 1200, 5.2) - 5.2) < 1e-12);
  // the wall clock was set back by an hour, or forward by a minute
  assert.ok(Math.abs(m2.observe(T0 - 3600e3, 5.3) - 5.3) < 1e-12);
  assert.ok(Math.abs(m2.observe(T0 - 3600e3 + 60e3, 5.4) - 5.4) < 1e-12);
  // garbage does not poison the estimate
  assert.equal(m2.observe(NaN, 5.5), 5.5);
  assert.equal(m2.observe(undefined, 5.5), 5.5);
  assert.ok(Number.isNaN(m2.observe(T0, NaN)));
  assert.ok(Math.abs(m2.observe(T0 - 3600e3 + 60e3 + 50, 5.45) - 5.45) < 1e-12);
  m2.reset();
  assert.ok(Number.isNaN(m2.toContextTime(T0)));
});

/**
 * Drive a scheduler like the app does: level changes at random instants, their two relay events delivered at
 * the animation frames that follow. Returns the timing errors.
 */
function simulateFrames({ frameMs, jitterMs = 2, quantumS = 0.01, changes = 300, seed = 11, warm = true }) {
  const rnd = prng(seed);
  const clock = steppedClock(quantumS, 40.123);
  const scheduler = SCH.createScheduler();
  const lookahead = scheduler.lookahead;
  let t = T0;
  const result = { spacingErr: 0, absErr: 0, late: 0, sounds: 0, maxLateMs: 0, maxSpacingMs: 0, minSpacingMs: Infinity, maxAge: 0 };
  if (warm) for (let i = 0; i < 200; i++) { t += frameMs + (rnd() - 0.5) * jitterMs; scheduler.observe(t, clock.read(t)); }
  for (let n = 0; n < changes; n++) {
    const t0 = t + 300 + rnd() * 1000; // the key press
    const pending = [relayEvent('break', t0), relayEvent('make', t0 + 12)];
    const whens = [];
    // idle until the key press: one wake-up per second, as with the countdown timer
    while (t + 1000 < t0) { t += 1000; scheduler.observe(t, clock.read(t)); }
    // the press is handled at once (its own event handler), then frames follow
    t = t0 + rnd() * 2;
    while (pending.length) {
      const due = [];
      while (pending.length && pending[0].time <= t) due.push(pending.shift());
      const plan = scheduler.plan(due, t, clock.read(t));
      for (const item of plan) {
        assert.ok(!item.drop);
        const ideal = clock.truth(item.event.time) + lookahead;
        result.sounds++;
        result.maxAge = Math.max(result.maxAge, item.age);
        if (item.late > 0) { result.late++; result.maxLateMs = Math.max(result.maxLateMs, item.late * 1000); }
        else result.absErr = Math.max(result.absErr, Math.abs(item.when - ideal));
        assert.ok(item.when >= clock.read(t) - 1e-12, 'never scheduled in the past');
        whens.push(item.when);
      }
      if (pending.length) t += frameMs + (rnd() - 0.5) * jitterMs;
    }
    const spacing = (whens[1] - whens[0]) * 1000;
    result.maxSpacingMs = Math.max(result.maxSpacingMs, spacing);
    result.minSpacingMs = Math.min(result.minSpacingMs, spacing);
    result.spacingErr = Math.max(result.spacingErr, Math.abs(spacing - 12));
  }
  return result;
}

test('schedule: break and make stay exactly 12 ms apart, whatever the frame timing', () => {
  assert.equal(SCH.LOOKAHEAD_S, 0.04);
  // 60 Hz and 120 Hz loops: every sound on time, the pair exactly 12 ms apart, at the true time + look-ahead
  for (const frameMs of [1000 / 120, 1000 / 60]) {
    for (const quantumS of [128 / 48000, 0.01, 0.02]) {
      const r = simulateFrames({ frameMs, quantumS });
      assert.equal(r.late, 0, `${frameMs} ms frames: ${r.late} late sounds`);
      assert.ok(r.spacingErr < 1e-6, `${frameMs} ms frames, ${quantumS * 1000} ms callback: spacing off by ${r.spacingErr} ms`);
      // the estimate is never ahead of the truth and at most one callback behind
      assert.ok(r.absErr <= quantumS + 1e-9, `absolute error ${r.absErr * 1000} ms`);
      if (frameMs > 16 && quantumS === 0.01) note(`60 Hz frames, 10 ms audio callback, ${r.sounds} sounds: 0 late, spacing error ${r.spacingErr.toExponential(1)} ms, start within ${fmt(r.absErr * 1000, 2)} ms of event + 40 ms`);
    }
  }
  // 30 Hz loop: still on time (a frame of 33 ms is inside the look-ahead)
  const slow = simulateFrames({ frameMs: 1000 / 30, jitterMs: 1, quantumS: 128 / 48000 });
  assert.equal(slow.late, 0);
  assert.ok(slow.spacingErr < 1e-6);
  // 20 Hz loop: some sounds are late; a pair is never closer than 12 ms and at most one frame minus the look-ahead wider
  const slower = simulateFrames({ frameMs: 50, jitterMs: 1 });
  assert.ok(slower.late > 0);
  assert.ok(slower.minSpacingMs >= 12 - 1e-6 && slower.maxSpacingMs <= 12 + 50 + 1 - 40 + 12, `spacing ${slower.minSpacingMs}..${slower.maxSpacingMs} ms`);
  note(`30 Hz: 0 late, spacing error ${slow.spacingErr.toExponential(1)} ms; 20 Hz: ${slower.late} of ${slower.sounds} late by up to ${fmt(slower.maxLateMs, 1)} ms, spacing ${fmt(slower.minSpacingMs, 2)}..${fmt(slower.maxSpacingMs, 2)} ms`);
  // no warm-up at all (the first sound after sound was switched on): spacing exact, start up to one callback early
  const cold = simulateFrames({ frameMs: 1000 / 60, changes: 1, warm: false, seed: 5 });
  assert.equal(cold.late, 0);
  assert.ok(cold.spacingErr < 1e-6);
});

test('schedule: late and stale events, events without a usable time', () => {
  const s = SCH.createScheduler();
  const L = s.lookahead;
  // on time
  let plan = s.plan([tickEvent(T0 - 5)], T0, 10);
  assert.equal(plan.length, 1);
  assert.ok(Math.abs(plan[0].when - (10 - 0.005 + L)) < 1e-12 && plan[0].late === 0 && plan[0].age === 5);
  assert.deepEqual([plan[0].sound, plan[0].bus], ['tick', 'tick']);
  // a tick reported too late is dropped, one just inside the limit plays at once
  plan = s.plan([tickEvent(T0 + 1000 - SCH.TICK_MAX_AGE_MS - 1)], T0 + 1000, 11);
  assert.deepEqual([plan[0].drop, plan[0].when], ['stale', undefined]);
  plan = s.plan([tickEvent(T0 + 2000 - SCH.TICK_MAX_AGE_MS)], T0 + 2000, 12);
  assert.ok(!plan[0].drop && plan[0].when === 12 && Math.abs(plan[0].late - (SCH.TICK_MAX_AGE_MS / 1000 - L)) < 1e-9);
  // a relay pair reported 300 ms late (a blocked main thread): both play at once, 12 ms apart
  plan = s.plan([relayEvent('break', T0 + 3000), relayEvent('make', T0 + 3012)], T0 + 3300, 13.3);
  assert.deepEqual(plan.map((p) => p.sound), ['relayOff', 'relayOn']);
  assert.equal(plan[0].when, 13.3);
  assert.ok(Math.abs(plan[1].when - 13.312) < 1e-12);
  assert.ok(plan[0].late > 0.25 && plan[1].late === 0);
  // ... also when the make arrives one call later
  plan = s.plan([relayEvent('break', T0 + 5000)], T0 + 5200, 15.2);
  const breakWhen = plan[0].when;
  plan = s.plan([relayEvent('make', T0 + 5012)], T0 + 5205, 15.205);
  assert.ok(Math.abs(plan[0].when - (breakWhen + 0.012)) < 1e-12 && plan[0].late === 0);
  // after a long sleep relay events are dropped
  plan = s.plan([relayEvent('break', T0 + 7000), relayEvent('make', T0 + 7012)], T0 + 7000 + SCH.RELAY_MAX_AGE_MS + 13, 17);
  assert.deepEqual(plan.map((p) => p.drop), ['stale', 'stale']);
  // ticks neither use nor move the anchor of the relay sounds; an event that is not first in time order is fine
  const s2 = SCH.createScheduler();
  plan = s2.plan([relayEvent('break', T0 + 100), relayEvent('make', T0 + 112), tickEvent(T0 + 95)], T0 + 115, 20);
  assert.ok(Math.abs(plan[1].when - plan[0].when - 0.012) < 1e-12);
  assert.ok(Math.abs(plan[2].when - (20 - 0.020 + L)) < 1e-12 && plan[2].late === 0);
  plan = s2.plan([relayEvent('make', T0 + 212)], T0 + 215, 20.1);
  assert.ok(Math.abs(plan[0].when - (20.1 - 0.003 + L)) < 1e-12, 'a make more than 100 ms after the last relay sound stands on its own');
  // silent events are skipped, the others keep their order
  plan = s2.plan([{ type: 'expired', time: T0 + 400 }, null, tickEvent(T0 + 400), 7, relayEvent('make', T0 + 400)], T0 + 401, 20.3);
  assert.deepEqual(plan.map((p) => p.sound), ['tick', 'relayOn']);
  // no `now`, no event time, or times from another clock: the sounds start now + look-ahead, pairs keep their distance
  const s3 = SCH.createScheduler();
  plan = s3.plan([relayEvent('break', T0), relayEvent('make', T0 + 12)], undefined, 30);
  assert.ok(Math.abs(plan[0].when - (30 + L)) < 1e-12 && Math.abs(plan[1].when - plan[0].when - 0.012) < 1e-12);
  plan = s3.plan([{ type: 'tick' }, { type: 'relay', time: 'soon', action: 'make' }], T0, 31);
  assert.ok(plan.every((p) => Math.abs(p.when - (31 + L)) < 1e-12 && p.age === 0));
  plan = s3.plan([tickEvent(123456)], T0, 32); // performance.now() against Date.now()
  assert.ok(Math.abs(plan[0].when - (32 + L)) < 1e-12);
  plan = s3.plan([tickEvent(T0)], 123456, 33);
  assert.ok(Math.abs(plan[0].when - (33 + L)) < 1e-12);
  // events a little in the future are scheduled at their time (offline rendering)
  const s4 = SCH.createScheduler({ lookahead: 0.01 });
  assert.equal(s4.lookahead, 0.01);
  plan = s4.plan([tickEvent(T0 + 1000), tickEvent(T0 + 2000)], T0, 0);
  assert.ok(Math.abs(plan[0].when - 1.01) < 1e-12 && Math.abs(plan[1].when - 2.01) < 1e-12);
  // nonsense input
  assert.deepEqual(s4.plan(null, T0, 0), []);
  assert.deepEqual(s4.plan([tickEvent(T0)], T0, NaN), []);
  assert.deepEqual(s4.plan('tick', T0, 0), []);
  assert.equal(SCH.createScheduler({ lookahead: -1 }).lookahead, SCH.LOOKAHEAD_S);
  s.reset();
});

test('schedule: the tick train follows a change of the clock estimate by at most 1 ms per second', () => {
  assert.deepEqual([SCH.TICK_SLEW, SCH.TICK_RELOCK_S], [0.001, 0.06]);
  // a clock map whose estimate the test sets: context time of `now` is (now - T0) / 1000 + offset
  let offset = 100;
  const resets = [];
  const fake = { observe: (now) => (now - T0) / 1000 + offset, reset: () => resets.push(1) };
  const s = SCH.createScheduler({ clock: fake });
  const L = s.lookahead;
  // the reading of currentTime itself, well behind the estimate so that nothing is late unless a step wants it
  const read = (nowMs, behind = 0.08) => (nowMs - T0) / 1000 + offset - behind;
  const tick = (second, reportedMs = 3) => {
    const item = s.plan([tickEvent(T0 + second * 1000)], T0 + second * 1000 + reportedMs, read(T0 + second * 1000 + reportedMs))[0];
    assert.equal(item.late, 0);
    return item;
  };
  const near = (a, b) => Math.abs(a - b) < 1e-9;
  // the first tick stands where the estimate puts it
  let last = tick(1).when;
  assert.ok(near(last, 1 + 100 + L));
  // a small change of the estimate is followed at once
  offset = 100.0004;
  let now = tick(2).when;
  assert.ok(near(now - last, 1.0004) && near(now, 2 + offset + L));
  last = now;
  // the estimate rises by 20 ms (a reading right after a callback at last): 1 ms per second
  offset = 100.0204;
  for (const second of [3, 4]) { now = tick(second).when; assert.ok(near(now - last, 1.001), `second ${second}: ${now - last}`); last = now; }
  // ... also across seconds without a tick (tick sound off and on, a tick dropped as stale)
  const stale = s.plan([tickEvent(T0 + 5000)], T0 + 5000 + SCH.TICK_MAX_AGE_MS + 1, read(T0 + 5121))[0];
  assert.equal(stale.drop, 'stale');
  now = tick(7).when;
  assert.ok(near(now - last, 3.003));
  last = now;
  // relay sounds are placed by the estimate itself all the while
  const relay = s.plan([relayEvent('break', T0 + 7500)], T0 + 7503, read(T0 + 7503))[0];
  assert.ok(near(relay.when, 7.5 + offset + L));
  // the train arrives at the estimate and stays there
  for (let second = 8; second <= 30; second++) { now = tick(second).when; assert.ok(now - last <= 1.001 + 1e-9 && now - last >= 1 - 1e-9); last = now; }
  assert.ok(near(last, 30 + offset + L));
  // the estimate falls by 30 ms: 1 ms per second the other way
  offset -= 0.03;
  for (const second of [31, 32, 33]) { now = tick(second).when; assert.ok(near(now - last, 0.999)); last = now; }
  // a change beyond TICK_RELOCK_S is no estimation error (a clock was set, the output stood still): at once
  offset += 0.027 + 0.059; // 59 ms away from the train: still smoothed
  now = tick(34).when;
  assert.ok(near(now - last, 1.001));
  last = now;
  offset += 0.003; // 61 ms away
  now = tick(35).when;
  assert.ok(near(now, 35 + offset + L) && now - last > 1.06);
  last = now;
  // a tick that is not later than the one before (the countdown was set anew) starts a new train
  offset += 0.02;
  now = tick(35).when;
  assert.ok(near(now, 35 + offset + L));
  now = tick(20).when;
  assert.ok(near(now, 20 + offset + L));
  last = now;
  // a late tick starts at once, and the next one keeps its distance to where the late one belonged
  offset -= 0.01;
  now = tick(21).when; // 1 ms towards the new estimate, which is 10 ms away
  assert.ok(near(now - last, 0.999));
  last = now;
  // reported 90 ms after its second, with currentTime only 20 ms behind the estimate: 22 ms too late to be scheduled
  const late = s.plan([tickEvent(T0 + 22000)], T0 + 22090, read(T0 + 22090, 0.02))[0];
  assert.ok(near(late.late, 0.022) && late.when === read(T0 + 22090, 0.02), `late by ${late.late}`);
  now = tick(23).when;
  assert.ok(near(now - last, 1.998), `${now - last}`);
  // a call without a usable time is placed by the clock reading and leaves the train alone
  last = now;
  const blind = s.plan([tickEvent(T0 + 24000)], undefined, 500)[0];
  assert.ok(near(blind.when, 500 + L));
  const untimed = s.plan([{ type: 'tick' }], T0 + 24500, read(T0 + 24500))[0];
  assert.ok(near(untimed.when, 24.5 + offset + L));
  now = tick(25).when;
  assert.ok(near(now - last, 1.998));
  // reset() forgets the train (and the clock map)
  s.reset();
  assert.equal(resets.length, 1);
  offset += 0.04;
  assert.ok(near(tick(26).when, 26 + offset + L));
});

test('schedule: a page at rest reports once a second: ticks stay even, whatever the audio callback period', () => {
  // The countdown runs, nothing else moves: one wake-up per second, 1 to 5 ms after the second boundary.
  // currentTime advances once per audio callback; callback periods that divide a second (10, 20, 40 ms) put
  // every reading on the same spot of the staircase, and the drift between the two clocks moves that spot.
  const seconds = 900;
  const lines = [];
  let plainWorstOfAll = 0;
  for (const quantum of [128 / 48000, 512 / 48000, 0.01, 0.02, 0.04]) {
    for (const ppm of [0, 100, -100]) {
      const rate = 1 + ppm * 1e-6;
      const truth = (ms) => (ms - T0) / 1000 * rate + 55.5;
      const read = (ms) => Math.floor(truth(ms) / quantum + 1e-9) * quantum;
      const scheduler = SCH.createScheduler();
      const L = scheduler.lookahead;
      const plain = SCH.createClockMap({ minReadings: 1 }); // the estimate of the last 2.5 s alone, unsmoothed
      const rnd = prng(29);
      let previous = NaN, previousPlain = NaN;
      let worst = 0, sum = 0, n = 0, worstPlain = 0, sumPlain = 0, late = 0, worstLate = 0, lo = Infinity, hi = -Infinity;
      let previousStart = NaN, worstHeard = 0;
      for (let i = 1; i <= seconds; i++) {
        const time = T0 + i * 1000;
        const now = time + 1 + rnd() * 4;
        const item = scheduler.plan([tickEvent(time)], now, read(now))[0];
        assert.ok(!item.drop);
        if (item.late > 0) { late++; worstLate = Math.max(worstLate, item.late); }
        // where the second boundary was put (a late tick starts `late` after that), against where it is
        const placed = item.when - item.late - L;
        const error = placed - truth(time);
        lo = Math.min(lo, error); hi = Math.max(hi, error);
        const plainPlaced = plain.observe(now, read(now)) - (now - time) / 1000;
        if (i > 1) {
          const gap = (placed - previous - 1) * 1000; // ms against one second of the audio clock
          assert.ok(Math.abs(gap) <= SCH.TICK_SLEW * 1000 + 1e-6, `callback ${quantum * 1000} ms, ${ppm} ppm, second ${i}: tick distance off by ${gap} ms`);
          const gapPlain = (plainPlaced - previousPlain - 1) * 1000;
          worst = Math.max(worst, Math.abs(gap)); sum += gap * gap;
          worstPlain = Math.max(worstPlain, Math.abs(gapPlain)); sumPlain += gapPlain * gapPlain;
          worstHeard = Math.max(worstHeard, Math.abs(item.when - previousStart - 1) * 1000);
          n++;
        }
        previous = placed; previousPlain = plainPlaced; previousStart = item.when;
      }
      // never further behind than one callback (plus the smoothing), ahead only by what the clocks drift in 30 s
      assert.ok(lo >= -(quantum + 0.0011) && hi <= 0.0035, `callback ${quantum * 1000} ms, ${ppm} ppm: boundary placed ${lo * 1000}..${hi * 1000} ms from the truth`);
      // late only when a callback takes the whole look-ahead, and then by a few milliseconds; as started, the
      // ticks are then that much less even
      if (quantum <= 0.02) assert.equal(late, 0, `callback ${quantum * 1000} ms, ${ppm} ppm: ${late} late ticks`);
      else assert.ok(worstLate < 0.006, `late by ${worstLate * 1000} ms`);
      assert.ok(worstHeard <= SCH.TICK_SLEW * 1000 + worstLate * 1000 + 1e-6, `callback ${quantum * 1000} ms, ${ppm} ppm: started ${worstHeard} ms off`);
      plainWorstOfAll = Math.max(plainWorstOfAll, worstPlain);
      if (ppm !== -100) lines.push(`${fmt(quantum * 1000, 2)} ms/${ppm} ppm: ${fmt(worst, 2)} (rms ${fmt(Math.sqrt(sum / n), 2)}) against ${fmt(worstPlain, 2)} (rms ${fmt(Math.sqrt(sumPlain / n), 2)}), boundary ${fmt(lo * 1000, 1)}..${fmt(hi * 1000, 1)} ms${late ? `, ${late} started late by up to ${fmt(worstLate * 1000, 1)} ms (distance as started off by up to ${fmt(worstHeard, 2)} ms)` : ''}`);
    }
  }
  // the scenario contains what the smoothing is for: without it single seconds are off by tens of milliseconds
  assert.ok(plainWorstOfAll > 30, `largest error of the plain estimate ${plainWorstOfAll} ms`);
  note(`${seconds} ticks each; largest tick distance error in ms (and rms), smoothed against the plain 2.5 s estimate, per callback period/clock drift: ${lines.join('; ')}`);
});

test('variation: pitch within 2 %, level within 1.5 dB, never the same take twice in a row', () => {
  assert.equal(SCH.PITCH_SPREAD, 0.02);
  assert.equal(SCH.LEVEL_SPREAD_DB, 1.5);
  const rnd = prng(42);
  let rMin = Infinity, rMax = -Infinity, gMin = Infinity, gMax = -Infinity, rSum = 0, gSum = 0;
  const n = 20000;
  for (let i = 0; i < n; i++) {
    const v = SCH.variation(rnd);
    assert.ok(v.rate >= 0.98 && v.rate <= 1.02 && v.gainDb >= -1.5 && v.gainDb <= 1.5);
    assert.ok(Math.abs(v.gain - dbToGain(v.gainDb)) < 1e-12);
    rMin = Math.min(rMin, v.rate); rMax = Math.max(rMax, v.rate); gMin = Math.min(gMin, v.gainDb); gMax = Math.max(gMax, v.gainDb);
    rSum += v.rate; gSum += v.gainDb;
  }
  assert.ok(rMin < 0.9805 && rMax > 1.0195 && gMin < -1.48 && gMax > 1.48, 'the whole range is used');
  assert.ok(Math.abs(rSum / n - 1) < 0.0005 && Math.abs(gSum / n) < 0.03, 'centred');
  // extreme values of the random source stay inside
  for (const value of [0, 1 - 2 ** -53, 1, 2, -1, NaN, undefined]) {
    const v = SCH.variation(() => value);
    assert.ok(v.rate >= 0.98 && v.rate <= 1.02 && v.gainDb >= -1.5 && v.gainDb <= 1.5, String(value));
  }
  assert.deepEqual(SCH.variation(() => { throw new Error('no entropy'); }), { rate: 1, gainDb: 0, gain: 1 });
  // takes
  const counts = [0, 0, 0, 0, 0];
  let last = -1;
  for (let i = 0; i < 10000; i++) {
    const take = SCH.pickTake([0, 1, 2, 3, 4], last, rnd);
    assert.notEqual(take, last);
    counts[take]++;
    last = take;
  }
  for (const c of counts) assert.ok(c > 1800 && c < 2200, `takes used ${counts}`);
  assert.equal(SCH.pickTake([], 0, rnd), -1);
  assert.equal(SCH.pickTake(null, 0, rnd), -1);
  assert.equal(SCH.pickTake([3], 3, rnd), 3, 'a single take repeats, there is no other');
  for (let i = 0; i < 50; i++) assert.equal(SCH.pickTake([1, 4], 4, rnd), 1);
  for (let i = 0; i < 50; i++) assert.ok([0, 2].includes(SCH.pickTake([0, 2], 1, rnd)), 'the last take is not loaded any more');
  for (const value of [0, 0.999999, 1, NaN, -3]) assert.ok([0, 1, 2].includes(SCH.pickTake([0, 1, 2], 1, () => value)));
  note(`${n} draws: rate ${fmt(rMin, 4)}..${fmt(rMax, 4)}, level ${fmt(gMin, 3)}..${fmt(gMax, 3)} dB; 10000 takes of 5: ${counts.join(' ')}, no immediate repeat`);
});

// ---------------------------------------------------------------------------------------------------------
// the engine
// ---------------------------------------------------------------------------------------------------------
test('engine: nothing happens before enable(): no AudioContext, no download, no sound', async () => {
  const { audio, env, fetch } = makeEngine();
  assert.equal(audio.state, 'off');
  assert.equal(audio.context, null);
  assert.deepEqual(audio.settings(), { volume: 0.9, muted: false, relay: 1, tick: 0, roomTone: 1 });
  assert.deepEqual(audio.settings(), { ...A.DEFAULT_SETTINGS });
  assert.equal(audio.handle([relayEvent('break', T0), relayEvent('make', T0 + 12), tickEvent(T0)], T0 + 16), 0);
  assert.equal(audio.setSetting('volume', 0.5), true);
  assert.equal(audio.setSetting('tick', true), true);
  assert.equal(audio.setSetting('muted', true), true);
  assert.equal(audio.setSetting('muted', false), true);
  assert.equal(audio.setSetting('roomTone', 0.3), true);
  audio.handle([tickEvent(T0 + 1000)], T0 + 1001);
  await sleep(20);
  assert.equal(env.constructed.length, 0, 'no AudioContext was constructed');
  assert.equal(fetch.calls.length, 0, 'nothing was downloaded');
  const info = audio.info();
  assert.equal(info.state, 'off');
  assert.equal(info.contextState, null);
  assert.deepEqual(info.played, { relayOn: 0, relayOff: 0, tick: 0 });
  assert.equal(info.dropped.notRunning, 4);
  assert.equal(info.files.ready, 0);
  assert.equal(info.summary, 'off');
  assert.doesNotThrow(() => JSON.stringify(info));
  // the API of the contract
  for (const name of ['enable', 'handle', 'setSetting']) assert.equal(typeof audio[name], 'function', name);
  assert.equal(typeof audio.state, 'string');
  assert.equal(A.default, A.createAudio);
});

test('engine: enable() without a user gesture is refused and leaves nothing behind', async () => {
  const { audio, env, fetch } = makeEngine();
  env.active = false;
  assert.equal(await audio.enable(), false);
  assert.equal(audio.setSetting('enabled', true), true, 'the key is known ...');
  await sleep(10);
  assert.equal(audio.state, 'off', '... but sound stays off');
  assert.equal(env.constructed.length, 0, 'no AudioContext');
  assert.equal(fetch.calls.length, 0, 'no download');
  assert.equal(audio.info().refusedWithoutGesture, 2);
  assert.match(audio.info().lastError, /user gesture/);
  assert.equal(audio.handle([relayEvent('make', T0)], T0), 0);
  // the same engine, now from a gesture
  env.active = true;
  assert.equal(await audio.enable(), true);
  assert.equal(audio.state, 'running');
  // a browser without navigator.userActivation: the engine cannot know, so the browser's own policy decides.
  // Here the browser never starts the output (resume() stays pending): enable() gives up and switches off.
  const env2 = makeEnv({ resume: 'never', active: undefined });
  const e2 = makeEngine({ env: env2 });
  const started = performance.now();
  const p = e2.audio.enable();
  assert.equal(e2.audio.state, 'starting');
  assert.equal(await p, false);
  assert.ok(performance.now() - started >= 55, 'waited for the start time-out');
  assert.equal(e2.audio.state, 'off');
  assert.equal(e2.audio.handle([relayEvent('make', T0)], T0), 0);
  assert.equal(e2.ctx().sources.length, 0, 'nothing was scheduled');
  assert.equal(e2.ctx().suspendCalls, 1, 'the context was put back to sleep');
  assert.match(e2.audio.info().lastError, /did not start/);
  // if that browser starts the output after all (a very late resume), the engine stops it again: sound is off
  e2.ctx().setState('running');
  await sleep(5);
  assert.equal(e2.ctx().suspendCalls, 2);
  assert.equal(e2.audio.state, 'off');
  assert.equal(e2.ctx().sources.length, 0);
});

test('engine: enable() from a gesture: 48 kHz context, resumed inside the gesture, files by priority', async () => {
  const { audio, env, fetch, ctx } = makeEngine();
  const states = [];
  audio.subscribe((s) => states.push(s));
  let changes = 0;
  audio.onchange = () => { changes++; };
  const p = audio.enable();
  // synchronously, that is inside the gesture: context constructed, resume() called
  assert.equal(env.instances.length, 1);
  assert.deepEqual(env.constructed[0], { sampleRate: 48000, latencyHint: 'interactive' });
  assert.equal(ctx().resumeCalls, 1);
  assert.equal(audio.state, 'starting');
  assert.equal(audio.enable(), p, 'a second call during the start returns the same promise');
  assert.equal(audio.handle([relayEvent('make', T0)], T0), 0, 'no sound while starting');
  assert.equal(await p, true);
  assert.equal(audio.state, 'running');
  assert.equal(audio.context, ctx());
  assert.equal(await audio.preload(), true);
  // relay clicks first (pull-in and drop-out alternating), room tone last; no tick files while the tick is off
  const files = fetch.files();
  assert.deepEqual(files, ['relay_on_1.wav', 'relay_off_1.wav', 'relay_on_2.wav', 'relay_off_2.wav', 'relay_on_3.wav', 'relay_off_3.wav',
    'relay_on_4.wav', 'relay_off_4.wav', 'relay_on_5.wav', 'relay_off_5.wav', 'room_tone.wav']);
  for (const url of fetch.calls) assert.ok(/^audio\/[a-z0-9_]+\.wav$/.test(url), `relative URL: ${url}`);
  assert.ok(fetch.maxActive() <= 2, `${fetch.maxActive()} downloads at the same time`);
  assert.equal(new Set(fetch.calls).size, fetch.calls.length, 'every file once');
  // switching the tick on fetches its files
  audio.setSetting('tick', true);
  assert.equal(await audio.preload(), true);
  assert.deepEqual(fetch.files().slice(11), [...A.SOUNDS.tick.files]);
  const info = audio.info();
  assert.deepEqual(info.files, { wanted: 17, ready: 17, failed: 0, bytes: assets().reduce((s, a) => s + a.bytes.length, 0), loading: 0, reason: '' });
  assert.equal(info.sampleRate, 48000);
  assert.equal(info.contextState, 'running');
  assert.equal(info.latencyMs, Math.round((0.04 + 0.006 + 0.03) * 1000));
  assert.match(info.summary, /^running, 48000 Hz, about 76 ms, 17\/17 files$/);
  // enabling again changes nothing
  assert.equal(await audio.enable(), true);
  assert.equal(env.instances.length, 1);
  assert.equal(fetch.calls.length, 17);
  assert.ok(states.includes('starting') && states[states.length - 1] === 'running');
  assert.ok(changes >= 3);
  // Chromium: a context made inside a gesture runs at once; no resume() needed
  const e2 = makeEngine({ env: makeEnv({ initialState: 'running' }) });
  const p2 = e2.audio.enable();
  assert.equal(e2.audio.state, 'running');
  assert.equal(await p2, true);
  assert.equal(e2.ctx().resumeCalls, 0);
  note(`download order: ${files.map((f) => f.replace('.wav', '')).join(' ')}, then the tick files on demand; at most ${fetch.maxActive()} at a time`);
});

test('engine: relay and tick events become voices: right sound, bus, pitch, level, start time', async () => {
  const { audio, voices, ctx } = await running();
  const c = ctx();
  const L = A.LOOKAHEAD_S;
  c.currentTime = 5;
  // a break 4 ms ago
  assert.equal(audio.handle([relayEvent('break', T0 + 1000, 3)], T0 + 1004), 1);
  // its make 12 ms later, reported at the next frame
  c.currentTime = 5.0127;
  assert.equal(audio.handle([relayEvent('make', T0 + 1012, 2)], T0 + 1016.7), 1);
  assert.equal(voices.length, 2);
  const oneShots = () => c.sources.filter((s) => !s.loop);
  const [off, on] = oneShots();
  assert.match(voices[0].file, /^relay_off_\d\.wav$/);
  assert.match(voices[1].file, /^relay_on_\d\.wav$/);
  assert.ok(Math.abs(voices[0].when - (5 - 0.004 + L)) < 1e-12, `break at ${voices[0].when}`);
  assert.ok(Math.abs(voices[1].when - voices[0].when - 0.012) < 1e-12, `make ${(voices[1].when - voices[0].when) * 1000} ms after the break`);
  for (const [i, source] of [[0, off], [1, on]]) {
    const v = voices[i];
    // the buffer holds the samples of that file
    const asset = assets().find((a) => a.name === v.file);
    assert.equal(source.buffer.length, asset.frames);
    assert.equal(source.buffer.sampleRate, 48000);
    assert.equal(source.buffer.numberOfChannels, asset.header.channels);
    for (const k of [0, 50, 1000, asset.frames - 1]) assert.equal(source.buffer.getChannelData(1)[k], Math.fround(asset.channels[1][k]), `${v.file} sample ${k}`);
    // variation
    assert.equal(source.playbackRate.value, v.rate);
    assert.ok(v.rate >= 0.98 && v.rate <= 1.02 && v.rate !== 1);
    assert.ok(v.gainDb >= -1.5 && v.gainDb <= 1.5 && v.gainDb !== 0);
    // starts LEAD_S (in file time) before the switching instant
    assert.ok(Math.abs(source.started.when - (v.when - A.LEAD_S / v.rate)) < 1e-12);
    assert.equal(source.started.when, v.start);
    assert.equal(source.started.offset, 0);
    assert.equal(source.loop, false);
    // source -> voice gain -> relay bus -> master
    const chain = chainFrom(source);
    assert.deepEqual(chain.map((n) => n.kind), ['source', 'gain', 'gain', 'gain', 'compressor', 'gain', 'shaper', 'destination']);
    assert.ok(Math.abs(chain[1].gain.value - dbToGain(v.gainDb)) < 1e-12);
    assert.ok(Math.abs(chain[2].gain.value - dbToGain(A.BUS_GAIN_DB.relay)) < 1e-12, 'relay bus');
  }
  // tick: off by default
  c.currentTime = 6;
  assert.equal(audio.handle([tickEvent(T0 + 2000)], T0 + 2002), 0);
  assert.equal(oneShots().length, 2);
  audio.setSetting('tick', true);
  await audio.preload();
  c.currentTime = 7;
  assert.equal(audio.handle([tickEvent(T0 + 3000), { type: 'expired', time: T0 + 3000 }, { type: 'unknown' }], T0 + 3002), 1);
  const tick = oneShots()[2];
  assert.match(voices[2].file, /^tick_\d\.wav$/);
  assert.equal(tick.buffer.length, assets().find((a) => a.name === voices[2].file).frames);
  assert.ok(Math.abs(voices[2].when - (7 - 0.002 + L)) < 1e-12);
  assert.ok(Math.abs(chainFrom(tick)[2].gain.goal - dbToGain(A.BUS_GAIN_DB.tick)) < 1e-12, 'tick bus');
  assert.notEqual(chainFrom(tick)[2], chainFrom(on)[2]);
  // a stale tick and a stale relay pair are dropped
  c.currentTime = 8;
  assert.equal(audio.handle([tickEvent(T0 + 4000)], T0 + 4000 + 500), 0);
  assert.equal(audio.handle([relayEvent('break', T0 + 4000), relayEvent('make', T0 + 4012)], T0 + 4000 + 5000), 0);
  assert.equal(audio.info().dropped.stale, 3);
  // when a voice has ended its nodes are released
  assert.equal(audio.info().voices, 3);
  c.advance(2);
  assert.equal(audio.info().voices, 0);
  assert.equal(on.outputs.length, 0, 'disconnected');
  assert.deepEqual(audio.info().played, { relayOn: 1, relayOff: 1, tick: 1 });
  note(`break scheduled ${fmt((voices[0].when - 5) * 1000, 1)} ms ahead (event 4 ms old + ${L * 1000} ms), make exactly ${fmt((voices[1].when - voices[0].when) * 1000, 6)} ms later; rates ${voices.map((v) => fmt(v.rate, 4)).join(' ')}, levels ${voices.map((v) => fmt(v.gainDb, 2)).join(' ')} dB`);
});

test('engine: repeats never sound identical (takes, pitch and level over 600 level changes)', async () => {
  const { audio, voices, ctx } = await running({ seed: 9, settings: { tick: 1 } });
  const c = ctx();
  let t = T0;
  for (let i = 0; i < 600; i++) {
    t += 1000;
    c.advance(1);
    assert.equal(audio.handle([relayEvent('break', t), relayEvent('make', t + 12), tickEvent(t)], t + 14), 3);
  }
  assert.equal(voices.length, 1800);
  const summary = [];
  for (const sound of ['relayOff', 'relayOn', 'tick']) {
    const list = voices.filter((v) => v.sound === sound);
    const takes = new Map();
    let repeats = 0, identical = 0;
    const seen = new Set();
    for (let i = 0; i < list.length; i++) {
      takes.set(list[i].file, (takes.get(list[i].file) || 0) + 1);
      if (i && list[i].file === list[i - 1].file) repeats++;
      const key = `${list[i].file}/${list[i].rate}/${list[i].gainDb}`;
      if (seen.has(key)) identical++;
      seen.add(key);
      assert.ok(list[i].rate >= 0.98 && list[i].rate <= 1.02 && list[i].gainDb >= -1.5 && list[i].gainDb <= 1.5);
    }
    assert.equal(repeats, 0, `${sound}: the same take twice in a row`);
    assert.equal(identical, 0, `${sound}: two identical sounds`);
    assert.equal(takes.size, A.SOUNDS[sound].files.length, `${sound}: all takes are used`);
    const rates = list.map((v) => v.rate), gains = list.map((v) => v.gainDb);
    assert.ok(Math.min(...rates) < 0.982 && Math.max(...rates) > 1.018 && Math.min(...gains) < -1.4 && Math.max(...gains) > 1.4);
    summary.push(`${sound}: takes ${[...takes.values()].join('/')}, rate ${fmt(Math.min(...rates), 4)}..${fmt(Math.max(...rates), 4)}, level ${fmt(Math.min(...gains), 2)}..${fmt(Math.max(...gains), 2)} dB`);
  }
  // break and make of one change: 12 ms apart every time
  const offs = voices.filter((v) => v.sound === 'relayOff'), ons = voices.filter((v) => v.sound === 'relayOn');
  for (let i = 0; i < 600; i++) assert.ok(Math.abs(ons[i].when - offs[i].when - 0.012) < 1e-9);
  assert.ok(audio.info().voices <= 6, `${audio.info().voices} voices alive`);
  assert.ok(c.nodes.filter((n) => n.outputs.length > 0).length < 30, 'ended voices are disconnected');
  note(summary.join('; '));
});

test('engine: gain staging and output stage', async () => {
  const { audio, ctx } = await running();
  const c = ctx();
  // destination <- soft clip <- make-up compensation <- limiter <- master <- three buses
  assert.equal(c.destination.inputs.length, 1);
  const clip = c.destination.inputs[0];
  assert.equal(clip.kind, 'shaper');
  assert.ok(clip.curve instanceof Float32Array && clip.curve.length === LIM.CLIP_CURVE_POINTS);
  assert.equal(clip.oversample, 'none');
  assert.equal(clip.inputs.length, 2, 'the limiter path and the path around it');
  const comp = clip.inputs[0];
  assert.equal(comp.kind, 'gain');
  const limiter = comp.inputs[0];
  assert.equal(limiter.kind, 'compressor');
  assert.deepEqual([limiter.threshold.value, limiter.knee.value, limiter.ratio.value, limiter.attack.value, limiter.release.value], [-3, 0, 20, 0.002, 0.12]);
  const unity = 1 / LIM.compressorMakeupGain();
  assert.ok(Math.abs(comp.gain.goal - unity) < 1e-12, 'the compressor make-up gain is taken out again');
  assert.deepEqual([limiter.channelCount, limiter.channelCountMode], [2, 'explicit'], 'the limiter always sees two channels');
  const master = limiter.inputs.find((n) => n.kind === 'gain');
  assert.ok(master);
  // the first quarter of a second goes around the limiter (it needs that long to reach unity gain): a delay
  // of the limiter's own 6 ms, then a crossfade of 20 ms
  const fader = clip.inputs[1];
  const delay = fader.inputs[0];
  assert.deepEqual([fader.kind, delay.kind, delay.inputs[0]], ['gain', 'delay', master]);
  assert.equal(delay.delayTime.value, LIM.LIMITER_LOOKAHEAD_S);
  assert.deepEqual([LIM.LIMITER_WARMUP_S, LIM.LIMITER_CROSSFADE_S], [0.25, 0.02]);
  assert.equal(fader.gain.value, 1);
  assert.deepEqual(fader.gain.events, [['set', 1, 0.25], ['ramp', 0, 0.27]]);
  assert.equal(comp.gain.value, 0);
  assert.deepEqual(comp.gain.events, [['set', 0, 0.25], ['ramp', unity, 0.27]]);
  // meanwhile the limiter is kept running by a constant of -140 dBFS (a browser may skip a node whose input
  // is silent, and the node's start-up would then wait for the first sound): 200 ms, two channels, straight
  // into the limiter, over before the gain behind the limiter opens, and removed when it has ended
  assert.equal(c.service.length, 1);
  const wake = c.service[0];
  assert.deepEqual([wake.buffer.numberOfChannels, wake.buffer.length, wake.buffer.sampleRate], [2, 0.2 * SR, SR]);
  for (let ch = 0; ch < 2; ch++) assert.ok(wake.buffer.getChannelData(ch).every((v) => v === Math.fround(1e-7)), 'a constant');
  assert.deepEqual([LIM.LIMITER_WAKE_S, LIM.LIMITER_WAKE_LEVEL], [0.2, 1e-7]);
  assert.ok(LIM.LIMITER_WAKE_S >= 0.15 && LIM.LIMITER_WAKE_S + 2 * LIM.LIMITER_LOOKAHEAD_S <= LIM.LIMITER_WARMUP_S, 'long enough for the start-up, and out of the limiter before the crossfade');
  assert.deepEqual([wake.started.when, wake.started.offset, wake.loop, wake.playbackRate.value], [0, 0, false, 1]);
  assert.deepEqual(wake.outputs, [limiter]);
  assert.equal(limiter.inputs.length, 2);
  assert.ok(Math.abs(master.gain.value - 0.9 * 0.9) < 1e-12, 'master = volume squared');
  assert.equal(master.inputs.length, 3);
  const busGains = master.inputs.map((b) => b.gain.value);
  assert.ok(Math.abs(busGains[0] - dbToGain(-6)) < 1e-12 && busGains[1] === 0 && Math.abs(busGains[2] - dbToGain(-14)) < 1e-12, `buses ${busGains}`);
  assert.deepEqual(A.BUS_GAIN_DB, { relay: -6, tick: -16, roomTone: -14 });
  const info = audio.info();
  assert.equal(info.limiter && info.softClip, true);
  assert.equal(info.voices, 0, 'the wake signal is not a voice');
  c.advance(0.21);
  assert.deepEqual([wake.ended, wake.outputs.length, limiter.inputs.length, limiter.inputs[0]], [true, 0, 1, master]);
  c.advance(-0.21);
  // the meter of the limiter: no reading while it still shows the node's own start-up, then what the node says
  assert.equal(info.limiterReductionDb, null);
  c.advance(A.LIMITER_METER_SETTLE_S - 0.01);
  assert.equal(audio.info().limiterReductionDb, null);
  c.advance(0.02);
  assert.equal(audio.info().limiterReductionDb, 0);
  limiter.reduction = -2.5;
  assert.equal(audio.info().limiterReductionDb, -2.5);
  limiter.reduction = { value: -1 }; // the attribute was an AudioParam in old browsers
  assert.equal(audio.info().limiterReductionDb, -1);
  limiter.reduction = 0;
  // what these gains mean for the real files, at full volume and the loudest variation (+1.5 dB)
  const peakOf = (group) => Math.max(...groupFiles(group).map((a) => a.info.peakDb));
  const top = {
    on: peakOf('relayOn') + A.BUS_GAIN_DB.relay + 1.5, off: peakOf('relayOff') + A.BUS_GAIN_DB.relay + 1.5,
    tick: peakOf('tick') + A.BUS_GAIN_DB.tick + 1.5, room: peakOf('roomTone') + A.BUS_GAIN_DB.roomTone,
  };
  assert.ok(top.on < LIM.LIMITER.thresholdDb - 5, `the loudest click peaks at ${fmt(top.on)} dBFS, 5 dB under the limiter threshold`);
  assert.ok(top.tick < top.on - 12, 'the tick is at least 12 dB under the click');
  // even if every sound peaked in the same sample the sum would not reach full scale
  const sum = dbToGain(top.on) + dbToGain(top.off) + dbToGain(top.tick) + dbToGain(top.room);
  assert.ok(sum < 1, `sum of all peaks ${sum}`);
  // the realistic worst case: a click on top of the tail of the other relay 12 ms earlier, a tick and the room tone
  const tailAt12 = Math.max(...groupFiles('relayOff').map((a) => M.toDb(M.peak(a.channels, Math.round(0.011 * SR), Math.round(0.016 * SR)).value)));
  const real = dbToGain(top.on) + dbToGain(tailAt12 + A.BUS_GAIN_DB.relay + 1.5) + dbToGain(top.tick) + dbToGain(top.room);
  assert.ok(M.toDb(real) < LIM.LIMITER.thresholdDb, `realistic worst case ${fmt(M.toDb(real))} dBFS stays under the limiter threshold`);
  note(`at full volume, loudest take and +1.5 dB: click ${fmt(top.on)} dBFS, drop-out ${fmt(top.off)}, tick ${fmt(top.tick)}, room tone peak ${fmt(top.room)}; all four peaks in one sample ${fmt(M.toDb(sum))} dBFS; click + drop-out tail after 12 ms + tick + room tone ${fmt(M.toDb(real))} dBFS (limiter threshold ${LIM.LIMITER.thresholdDb})`);
});

test('engine: room tone loop', async () => {
  const { audio, ctx } = await running({ seed: 4 });
  const c = ctx();
  const loops = () => c.sources.filter((s) => s.loop);
  assert.equal(loops().length, 1);
  const tone = loops()[0];
  const asset = groupFiles('roomTone')[0];
  assert.equal(tone.buffer.length, asset.frames);
  assert.deepEqual([tone.loopStart, tone.loopEnd], [0.5, 8.5]);
  assert.equal(tone.playbackRate.value, 1, 'the hum stays at mains frequency: no pitch variation');
  assert.ok(tone.started.offset >= 0.5 && tone.started.offset < 8.5, `starts inside the loop (${tone.started.offset})`);
  const chain = chainFrom(tone);
  assert.deepEqual(chain.map((n) => n.kind), ['source', 'gain', 'gain', 'gain', 'gain', 'compressor', 'gain', 'shaper', 'destination']);
  assert.deepEqual(chain[1].gain.events, [['set', 0, 0], ['ramp', 1, A.ROOM_FADE_IN_S]], 'fades in');
  assert.equal(chain[2].gain.value, 1);
  assert.ok(Math.abs(chain[3].gain.value - dbToGain(A.BUS_GAIN_DB.roomTone)) < 1e-12, 'room-tone bus');
  assert.equal(audio.info().roomTone, true);
  // it runs through relay clicks untouched
  c.advance(3);
  audio.handle([relayEvent('break', T0), relayEvent('make', T0 + 12)], T0 + 13);
  assert.equal(loops().length, 1);
  // level
  audio.setSetting('roomTone', 0.5);
  assert.deepEqual(chain[3].gain.events.at(-1), ['target', dbToGain(A.BUS_GAIN_DB.roomTone) * 0.25, 3, A.GAIN_TAU_S]);
  // off: fades out, then stops; on again: a new voice at another place of the loop
  audio.setSetting('roomTone', false);
  assert.equal(audio.info().roomTone, false);
  assert.deepEqual(chain[2].gain.events, [['target', 0, 3, A.ROOM_FADE_OUT_TAU_S]]);
  assert.deepEqual(chain[3].gain.events.at(-1), ['target', dbToGain(A.BUS_GAIN_DB.roomTone) * 0.25, 3, A.GAIN_TAU_S], 'the bus is left alone, so that the fade is the slow one');
  assert.ok(Math.abs(tone.stopped - (3 + 8 * A.ROOM_FADE_OUT_TAU_S)) < 1e-12);
  c.advance(1);
  assert.equal(tone.outputs.length, 0, 'released after the fade');
  audio.setSetting('roomTone', true);
  assert.equal(c.playing.filter((s) => s.loop).length, 1);
  const second = loops()[1];
  assert.notEqual(second.started.offset, tone.started.offset);
  assert.equal(second.started.when, 4);
  // a slow network: the room tone starts when its file arrives, clicks work before that
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const slow = makeEngine({ rules: { 'room_tone.wav': [{ wait: gate }] } });
  assert.equal(await slow.audio.enable(), true);
  while (slow.audio.info().sounds.relayOn.ready < 5 || slow.audio.info().sounds.relayOff.ready < 5) await sleep(2);
  assert.equal(slow.audio.info().roomTone, false);
  assert.deepEqual(slow.audio.info().sounds.roomTone, { takes: 1, ready: 0, loading: 1, failed: 0 });
  assert.equal(slow.audio.handle([relayEvent('make', T0)], T0), 1, 'clicks play while the room tone is still loading');
  release();
  assert.equal(await slow.audio.preload(), true);
  assert.equal(slow.audio.info().roomTone, true);
  // not downloaded at all while it is switched off
  const quiet = await running({ settings: { roomTone: false } });
  assert.ok(!quiet.fetch.files().includes('room_tone.wav'));
  assert.equal(quiet.ctx().sources.length, 0);
  quiet.audio.setSetting('roomTone', true);
  assert.equal(await quiet.audio.preload(), true);
  assert.equal(quiet.ctx().sources.filter((s) => s.loop).length, 1);
  note(`loop ${tone.loopStart}..${tone.loopEnd} s of a ${fmt(tone.buffer.duration, 1)} s buffer, started at ${fmt(tone.started.offset, 3)} s, fade-in ${A.ROOM_FADE_IN_S} s, rate 1`);
});

test('engine: settings (volume, mute, levels, names, bad values)', async () => {
  const { audio, ctx } = await running();
  const c = ctx();
  const master = c.destination.inputs[0].inputs[0].inputs[0].inputs[0];
  const [relayBus, tickBus] = master.inputs;
  c.advance(1);
  // volume: 0..1, squared
  assert.equal(audio.setSetting('volume', 0.5), true);
  assert.deepEqual(master.gain.events.at(-1), ['target', 0.25, 1, A.GAIN_TAU_S]);
  for (const [value, want] of [[7, 1], [-1, 0], ['0.3', 0.3], [0, 0], [1, 1]]) {
    assert.equal(audio.setSetting('volume', value), true);
    assert.equal(audio.settings().volume, want);
    assert.ok(Math.abs(master.gain.goal - want * want) < 1e-12);
  }
  for (const bad of ['loud', NaN, null, undefined, true, {}, '']) assert.equal(audio.setSetting('volume', bad), false, String(bad));
  assert.equal(audio.settings().volume, 1);
  // mute keeps everything running at gain 0
  assert.equal(audio.setSetting('muted', true), true);
  assert.equal(master.gain.goal, 0);
  assert.equal(audio.state, 'running');
  assert.equal(audio.handle([relayEvent('make', T0)], T0), 1, 'still scheduled, so that unmuting is instant');
  assert.match(audio.info().summary, /muted/);
  assert.equal(audio.setSetting('mute', 'off'), true);
  assert.equal(master.gain.goal, 1);
  for (const bad of ['maybe', null, undefined, {}]) assert.equal(audio.setSetting('muted', bad), false);
  // levels of the three sounds: booleans or 0..1
  for (const [value, want] of [[true, 1], [false, 0], [0.5, 0.5], ['on', 1], ['off', 0], ['0.25', 0.25], [3, 1], [-2, 0]]) {
    assert.equal(audio.setSetting('relay', value), true, String(value));
    assert.equal(audio.settings().relay, want);
    assert.ok(Math.abs(relayBus.gain.goal - dbToGain(A.BUS_GAIN_DB.relay) * want * want) < 1e-12);
  }
  assert.equal(audio.handle([relayEvent('make', T0 + 1000)], T0 + 1000), 0, 'relay sound switched off');
  audio.setSetting('tick', 0.5);
  assert.ok(Math.abs(tickBus.gain.goal - dbToGain(A.BUS_GAIN_DB.tick) * 0.25) < 1e-12);
  for (const bad of ['x', NaN, null, undefined, {}]) assert.equal(audio.setSetting('tick', bad), false);
  // names: case and punctuation do not matter, "sound"/"audio" prefixes neither
  const names = {
    volume: ['volume', 'Volume', 'master', 'Master volume', 'masterVolume', 'sound.volume', 'audioVolume'],
    muted: ['muted', 'mute', 'Mute', 'sound-muted'],
    relay: ['relay', 'Relay', 'relays', 'relay clicks', 'soundRelay', 'sound.relay'],
    tick: ['tick', 'Tick', 'ticks', 'sound_tick'],
    roomTone: ['roomTone', 'room tone', 'Room tone', 'room-tone', 'room', 'sound.roomTone'],
    enabled: ['enabled', 'sound', 'Sound', 'audio', 'soundOn'],
  };
  for (const [canonical, list] of Object.entries(names)) for (const n of list) assert.equal(A.canonicalSetting(n), canonical, n);
  for (const unknown of ['exposure', 'roomLights', 'sign', 'indicators', 'constructor', '__proto__', 'toString', '', 'soundness', 5, null, undefined, {}]) {
    assert.equal(A.canonicalSetting(unknown), undefined, String(unknown));
    assert.equal(audio.setSetting(unknown, 1), false, String(unknown));
  }
  // settings() is a copy
  const copy = audio.settings();
  copy.volume = 0;
  assert.equal(audio.settings().volume, 1);
  // before the context clock has started values are set directly (no glide from a wrong start value)
  const fresh = makeEngine({ settings: { volume: 0.5, 'Room tone': false, tick: true, muted: 'no', sound: true, bogus: 1 } });
  assert.deepEqual(fresh.audio.settings(), { volume: 0.5, muted: false, relay: 1, tick: 1, roomTone: 0 });
  assert.equal(fresh.env.constructed.length, 0, '"sound: true" in the stored settings does not start sound');
  assert.equal(await fresh.audio.enable(), true);
  const m2 = fresh.ctx().destination.inputs[0].inputs[0].inputs[0].inputs[0];
  assert.equal(m2.gain.value, 0.25);
  fresh.audio.setSetting('volume', 1);
  assert.deepEqual([m2.gain.value, m2.gain.events.length], [1, 0]);
});

test('engine: disable() and switching on again', async () => {
  const { audio, env, ctx } = await running();
  const c = ctx();
  c.advance(2);
  audio.handle([relayEvent('break', T0), relayEvent('make', T0 + 12)], T0 + 13);
  const master = c.destination.inputs[0].inputs[0].inputs[0].inputs[0];
  audio.disable();
  assert.equal(audio.state, 'off');
  assert.equal(master.gain.goal, 0);
  for (const s of c.sources) assert.ok(s.stopped !== null && s.stopped <= 2 + 0.07, `every source stops within 70 ms (${s.stopped})`);
  assert.equal(audio.handle([relayEvent('make', T0 + 1000)], T0 + 1000), 0);
  assert.equal(c.suspendCalls, 0, 'the fade comes first');
  await sleep(160);
  assert.equal(c.suspendCalls, 1, 'then the audio device is released');
  assert.equal(c.state, 'suspended');
  assert.equal(audio.state, 'off');
  c.advance(1);
  assert.equal(c.playing.length, 0);
  // on again: the same context is resumed inside the gesture, the room tone starts again
  const p = audio.enable();
  assert.equal(c.resumeCalls, 2);
  assert.equal(await p, true);
  assert.equal(env.instances.length, 1);
  assert.equal(audio.state, 'running');
  assert.ok(Math.abs(master.gain.goal - 0.81) < 1e-12);
  assert.equal(c.playing.filter((s) => s.loop).length, 1);
  assert.equal(audio.handle([relayEvent('make', T0 + 5000)], T0 + 5000), 1);
  // off and on again before the device was released: nothing is suspended
  audio.disable();
  assert.equal(await audio.enable(), true);
  await sleep(160);
  assert.equal(c.suspendCalls, 1);
  assert.equal(c.state, 'running');
  // the setting does the same
  assert.equal(audio.setSetting('sound', false), true);
  assert.equal(audio.state, 'off');
  assert.equal(audio.setSetting('sound', true), true);
  await sleep(5);
  assert.equal(audio.state, 'running');
  // switching off while the output is still starting: enable() resolves false
  const slow = makeEngine({ env: makeEnv({ resume: 'never' }) });
  const pending = slow.audio.enable();
  slow.audio.disable();
  assert.equal(await pending, false);
  assert.equal(slow.audio.state, 'off');
  // dispose: context closed, further calls are harmless
  audio.dispose();
  await sleep(5);
  assert.equal(c.state, 'closed');
  assert.equal(audio.state, 'off');
  assert.equal(await audio.enable(), false);
  assert.equal(audio.handle([relayEvent('make', T0)], T0), 0);
  audio.dispose();
});

test('engine: failures: no Web Audio, no audio device, resume refused', async () => {
  // no Web Audio in this browser (Node has none either)
  assert.equal(typeof globalThis.AudioContext, 'undefined');
  const none = A.createAudio({ fetch: makeFetch() });
  assert.equal(none.state, 'unsupported');
  assert.equal(await none.enable(), false);
  assert.equal(none.handle([relayEvent('make', T0)], T0), 0);
  assert.equal(none.setSetting('volume', 0.2), true);
  assert.equal(none.info().supported, false);
  assert.equal(await none.preload(), true, 'files can still be fetched, they are just never played');
  none.disable();
  none.dispose();
  // the constructor throws (no audio device, too many contexts): 'error', and a later attempt works
  const env = makeEnv({ failConstruct: 3 });
  const e = makeEngine({ env });
  assert.equal(await e.audio.enable(), false);
  assert.equal(e.audio.state, 'error');
  assert.match(e.audio.info().lastError, /AudioContext: no audio device/);
  assert.match(e.audio.info().summary, /^error; AudioContext: no audio device$/);
  assert.equal(env.constructed.length, 3, 'tried with the sample rate, with the latency hint only, and plain');
  assert.equal(e.audio.handle([relayEvent('make', T0)], T0), 0);
  assert.equal(await e.audio.enable(), true);
  assert.equal(e.audio.state, 'running');
  // an old browser whose constructor takes no options: plain constructor, native rate, 48 kHz buffers
  const old = makeEnv({ failWithOptions: true });
  const eo = await running({ env: old });
  assert.deepEqual(old.constructed, [{ sampleRate: 48000, latencyHint: 'interactive' }, { latencyHint: 'interactive' }, undefined]);
  assert.equal(eo.ctx().sampleRate, 44100);
  assert.equal(eo.audio.handle([relayEvent('make', T0)], T0), 1);
  assert.equal(eo.ctx().sources.at(-1).buffer.sampleRate, 48000);
  assert.equal(eo.audio.info().sampleRate, 44100);
  // the path around the limiter is as long as the limiter's look-ahead at this rate: 264 whole frames, not 264.6
  const oldDelay = eo.ctx().nodes.find((n) => n.kind === 'delay');
  assert.equal(oldDelay.delayTime.value, 264 / 44100);
  // resume() rejects (no gesture, by the browser's own judgement) or throws
  for (const mode of ['reject', 'throw']) {
    const er = makeEngine({ env: makeEnv({ resume: mode }) });
    assert.equal(await er.audio.enable(), false, mode);
    assert.equal(er.audio.state, 'off');
    assert.match(er.audio.info().lastError, /resume/);
    assert.equal(er.audio.handle([relayEvent('make', T0)], T0), 0);
    await sleep(5);
    assert.equal(er.ctx().sources.length, 0);
  }
  // the graph cannot be built: the half-made context is closed again
  const eg = makeEngine({ env: makeEnv({ failCreateGain: true }) });
  assert.equal(await eg.audio.enable(), false);
  assert.equal(eg.audio.state, 'error');
  assert.equal(eg.env.instances[0].closeCalls, 1);
  assert.equal(eg.audio.context, null);
  // a listener that throws does not break the engine
  const noisy = makeEngine();
  noisy.audio.subscribe(() => { throw new Error('listener bug'); });
  noisy.audio.onchange = () => { throw new Error('onchange bug'); };
  assert.equal(await noisy.audio.enable(), true);
  assert.match(noisy.audio.info().errors.join('|'), /listener bug/);
});

/** window and document as far as the engine uses them. */
function fakeDom() {
  const target = () => {
    const listeners = new Map();
    return {
      listeners,
      addEventListener(type, fn, capture) { listeners.set(`${type}/${!!capture}/${listeners.size}`, { type, fn, capture: !!capture }); },
      removeEventListener(type, fn, capture) { for (const [k, l] of listeners) if (l.type === type && l.fn === fn && l.capture === !!capture) listeners.delete(k); },
      dispatch(type, event = {}) { for (const l of [...listeners.values()]) if (l.type === type) l.fn({ type, isTrusted: true, ...event }); },
      count(type) { return [...listeners.values()].filter((l) => l.type === type).length; },
    };
  };
  const win = target();
  const doc = target();
  doc.visibilityState = 'visible';
  return { win, doc };
}

test('engine: device loss: a context suspended or closed from outside comes back at the next gesture', async () => {
  const { win, doc } = fakeDom();
  globalThis.window = win;
  globalThis.document = doc;
  try {
    const { audio, env, ctx, voices } = await running();
    const first = ctx();
    first.advance(1);
    assert.equal(win.count('click') + win.count('keydown'), 0, 'no global listeners while all is well');
    const tone = first.sources.find((s) => s.loop);
    // the browser stops the output (an interruption, a lost device)
    first.setState('suspended');
    assert.equal(audio.state, 'suspended');
    assert.equal(audio.handle([relayEvent('make', T0)], T0), 0);
    assert.deepEqual([win.count('click'), win.count('keydown')], [1, 1]);
    assert.ok([...win.listeners.values()].every((l) => l.type === 'online' || l.capture), 'capture phase: seen even when the page stops the event');
    // a scripted click is not a gesture
    win.dispatch('click', { isTrusted: false });
    assert.equal(first.resumeCalls, 1);
    // a real one restarts the output; the room tone is still the same voice
    win.dispatch('keydown');
    assert.equal(first.resumeCalls, 2);
    await sleep(2);
    assert.equal(audio.state, 'running');
    assert.equal(win.count('click') + win.count('keydown'), 0, 'listeners removed again');
    assert.equal(first.playing.filter((s) => s.loop)[0], tone);
    assert.equal(audio.handle([relayEvent('make', T0 + 100)], T0 + 100), 1);
    // the context dies (the audio service crashed): a new one is built inside the next gesture
    first.setState('closed');
    assert.equal(audio.state, 'suspended');
    assert.equal(audio.handle([relayEvent('make', T0 + 200)], T0 + 200), 0);
    env.initialState = 'running';
    win.dispatch('click');
    assert.equal(env.instances.length, 2);
    const second = ctx();
    assert.notEqual(second, first);
    assert.equal(audio.state, 'running');
    assert.equal(audio.context, second);
    assert.equal(second.playing.filter((s) => s.loop).length, 1, 'room tone restarted on the new context');
    assert.equal(second.buffers, 0, 'the decoded sounds are reused, nothing is decoded or downloaded again');
    // the new context has a new limiter, with its own warm-up; the old one's is taken apart
    assert.deepEqual([first.service.length, second.service.length], [1, 1]);
    assert.deepEqual([first.service[0].outputs.length, second.service[0].outputs.length], [0, 1]);
    assert.equal(second.service[0].started.when, second.currentTime);
    assert.equal(audio.handle([relayEvent('make', T0 + 300)], T0 + 300), 1);
    assert.ok(first.created.includes(second.sources.at(-1).buffer), 'the AudioBuffer made for the first context plays on the second');
    assert.match(voices.at(-1).file, /^relay_on_/);
    assert.equal(audio.info().contexts, 2);
    // the device reports an error
    second.emit('error', { error: new Error('audio renderer error') });
    assert.equal(audio.state, 'suspended');
    assert.match(audio.info().lastError, /audio renderer error/);
    win.dispatch('click');
    assert.equal(env.instances.length, 3);
    assert.equal(audio.state, 'running');
    await sleep(2);
    assert.equal(second.closeCalls, 1, 'the broken context was closed');
    // a new context that cannot be made right now: stays 'suspended', tries again at the next gesture
    const third = ctx();
    third.setState('closed');
    env.failConstruct = 3;
    win.dispatch('click');
    assert.equal(audio.state, 'suspended');
    assert.match(audio.info().lastError, /no audio device/);
    win.dispatch('click');
    assert.equal(audio.state, 'running');
    assert.equal(env.instances.length, 4);
    // page hidden: fades out, comes back; the output is asked back when the browser interrupted it
    const fourth = ctx();
    fourth.advance(1);
    const master = fourth.destination.inputs[0].inputs[0].inputs[0].inputs[0];
    doc.visibilityState = 'hidden';
    doc.dispatch('visibilitychange');
    assert.equal(master.gain.goal, 0);
    fourth.setState('interrupted');
    assert.equal(audio.state, 'suspended');
    doc.visibilityState = 'visible';
    doc.dispatch('visibilitychange');
    assert.ok(Math.abs(master.gain.goal - 0.81) < 1e-12);
    await sleep(2);
    assert.equal(audio.state, 'running');
    // switched off by the user: the engine does not wake up on gestures
    audio.disable();
    await sleep(160);
    assert.equal(win.count('click') + win.count('keydown'), 0);
    const resumes = fourth.resumeCalls;
    win.dispatch('click');
    assert.equal(fourth.resumeCalls, resumes);
    assert.equal(audio.state, 'off');
    // dispose removes every listener
    audio.dispose();
    assert.equal(win.listeners.size + doc.listeners.size, 0);
    // back online: the downloads that failed while the network was away are started again
    const net = makeEngine({ rules: { '*': ['error', 'error', 'error', 'ok'] } });
    assert.equal(await net.audio.enable(), true);
    while (net.audio.info().files.failed < 11) await sleep(2);
    assert.equal(net.audio.info().files.ready, 0);
    win.dispatch('online');
    while (net.audio.info().files.ready < 11) await sleep(2);
    assert.equal(net.audio.info().files.failed, 0);
    assert.equal(net.audio.info().roomTone, true);
    net.audio.disable();
    await sleep(2);
    const fetched = net.fetch.calls.length;
    win.dispatch('online');
    await sleep(5);
    assert.equal(net.fetch.calls.length, fetched, 'nothing is fetched while sound is off');
    net.audio.dispose();
    assert.equal(win.listeners.size + doc.listeners.size, 0);
    // pauseWhenHidden: false leaves the level alone
    const keep = await running({ extra: { pauseWhenHidden: false } });
    doc.visibilityState = 'hidden';
    doc.dispatch('visibilitychange');
    assert.ok(Math.abs(keep.ctx().destination.inputs[0].inputs[0].inputs[0].inputs[0].gain.goal - 0.81) < 1e-12);
    keep.audio.dispose();
    doc.visibilityState = 'visible';
    note('suspended -> next key press resumes (same context, same room-tone voice); closed or errored -> next click builds a new context and reuses the decoded sounds');
  } finally {
    delete globalThis.window;
    delete globalThis.document;
  }
});

test('engine: missing features: no compressor, no wave shaper, no automation, no copyToChannel', async () => {
  // no DynamicsCompressorNode: master -> soft clip -> out
  let e = await running({ env: makeEnv({ features: { compressor: false } }) });
  assert.deepEqual(chainFrom(e.ctx().sources[0]).map((n) => n.kind).slice(-3), ['gain', 'shaper', 'destination']);
  assert.equal(e.audio.info().limiter, false);
  assert.equal(e.audio.info().softClip, true);
  assert.equal(e.audio.info().latencyMs, 70, 'no limiter look-ahead');
  assert.equal(e.audio.handle([relayEvent('make', T0)], T0), 1);
  // no WaveShaperNode: master -> limiter -> compensation -> out (and the warm-up path, also straight to out)
  e = await running({ env: makeEnv({ features: { shaper: false } }) });
  assert.deepEqual(chainFrom(e.ctx().sources[0]).map((n) => n.kind).slice(-4), ['gain', 'compressor', 'gain', 'destination']);
  assert.deepEqual(e.ctx().destination.inputs.map((n) => n.kind), ['gain', 'gain']);
  assert.equal(e.ctx().destination.inputs[1].inputs[0].kind, 'delay');
  assert.equal(e.audio.info().softClip, false);
  assert.equal(e.audio.handle([relayEvent('make', T0)], T0), 1);
  // no DelayNode, or no automation: no path around the limiter, the limiter is in from the start
  for (const features of [{ delay: false }, { automation: false }]) {
    e = await running({ env: makeEnv({ features }) });
    const clip = e.ctx().destination.inputs[0];
    assert.deepEqual(clip.inputs.map((n) => n.kind), ['gain'], JSON.stringify(features));
    assert.ok(Math.abs(clip.inputs[0].gain.value * LIM.compressorMakeupGain() - 1) < 1e-12);
    assert.equal(clip.inputs[0].inputs[0].kind, 'compressor');
    assert.equal(e.audio.info().limiter, true);
    assert.deepEqual(e.audio.info().errors, []);
    // ... and no wake signal: without the closed gain behind the limiter it would reach the output
    assert.equal(e.ctx().service.length, 0, JSON.stringify(features));
    assert.equal(clip.inputs[0].inputs[0].inputs.length, 1);
  }
  // the wake signal cannot be made (here: the first buffer source of the context throws): everything else works
  {
    const env = makeEnv();
    const make = env.Context.prototype.createBufferSource;
    let refused = 0;
    env.Context.prototype.createBufferSource = function createBufferSource() {
      if (refused++ === 0) throw new Error('NotSupportedError');
      return make.call(this);
    };
    e = await running({ env });
    assert.deepEqual([refused > 1, e.ctx().service.length, e.audio.state], [true, 0, 'running']);
    const clip = e.ctx().destination.inputs[0];
    assert.equal(clip.inputs.length, 2, 'the path around the limiter is still there');
    assert.equal(e.audio.handle([relayEvent('make', T0)], T0), 1);
    assert.deepEqual(e.audio.info().errors, []);
  }
  // no WaveShaperNode and the wake signal: it goes into the limiter only, never to the destination
  e = await running({ env: makeEnv({ features: { shaper: false } }) });
  assert.deepEqual(e.ctx().service.map((n) => n.outputs.map((o) => o.kind)), [['compressor']]);
  // neither: master -> out
  e = await running({ env: makeEnv({ features: { shaper: false, compressor: false } }) });
  assert.equal(e.ctx().destination.inputs[0].inputs.length, 3, 'the master gain feeds the destination directly');
  assert.equal(e.audio.handle([relayEvent('make', T0)], T0), 1);
  assert.deepEqual(chainFrom(e.ctx().sources.at(-1)).map((n) => n.kind), ['source', 'gain', 'gain', 'gain', 'destination']);
  // AudioParams without automation methods: values are set directly, the room tone starts without its fade
  e = await running({ env: makeEnv({ features: { automation: false } }) });
  const c = e.ctx();
  c.advance(1);
  const tone = c.sources.find((s) => s.loop);
  assert.ok(tone && chainFrom(tone)[1].gain.value === 1);
  e.audio.setSetting('volume', 0.5);
  assert.equal(c.destination.inputs[0].inputs[0].inputs[0].inputs[0].gain.value, 0.25);
  assert.equal(e.audio.handle([relayEvent('make', T0)], T0), 1);
  e.audio.setSetting('roomTone', false);
  assert.equal(e.audio.info().roomTone, false);
  assert.ok(tone.stopped !== null);
  // AudioBuffer without copyToChannel
  e = await running({ env: makeEnv({ features: { copyToChannel: false } }) });
  assert.equal(e.audio.handle([relayEvent('make', T0)], T0), 1);
  const src = e.ctx().sources.at(-1);
  const asset = assets().find((a) => a.name === e.voices.at(-1).file);
  assert.equal(src.buffer.getChannelData(0)[100], Math.fround(asset.channels[0][100]));
});

test('engine: bad networks: retries, missing takes, everything missing, retry on the next enable()', async () => {
  // a 503 and a cut-off body are retried without anybody noticing
  let e = await running({ rules: { 'relay_on_1.wav': [503, 'ok'], 'relay_off_2.wav': ['truncated', 'ok'], 'room_tone.wav': ['error', 'ok'] } });
  assert.deepEqual(e.audio.info().files, { wanted: 11, ready: 11, failed: 0, bytes: [...groupFiles('relayOn'), ...groupFiles('relayOff'), ...groupFiles('roomTone')].reduce((s, a) => s + a.bytes.length, 0), loading: 0, reason: '' });
  assert.equal(e.audio.info().retries, 3);
  assert.equal(e.audio.info().roomTone, true);
  // one take is missing for good: the others play, the problem is reported
  e = makeEngine({ rules: { 'relay_on_3.wav': [404] } });
  assert.equal(await e.audio.enable(), true);
  assert.equal(await e.audio.preload(), false);
  assert.equal(e.fetch.calls.filter((u) => u.endsWith('relay_on_3.wav')).length, 1, 'a 404 is not retried');
  assert.equal(await e.audio.preload(), false, 'asking again fetches the missing file once more');
  assert.equal(e.fetch.calls.filter((u) => u.endsWith('relay_on_3.wav')).length, 2);
  assert.equal(e.fetch.calls.length, 12);
  assert.deepEqual(e.audio.info().sounds.relayOn, { takes: 5, ready: 4, loading: 0, failed: 1 });
  assert.match(e.audio.info().errors.join('|'), /relay_on_3\.wav: LoadError: HTTP 404/);
  assert.match(e.audio.info().summary, /10\/11 files \(1 failed\)/);
  assert.equal(e.audio.state, 'running');
  for (let i = 0; i < 40; i++) {
    e.ctx().advance(1);
    assert.equal(e.audio.handle([relayEvent('make', T0 + i * 1000)], T0 + i * 1000), 1);
  }
  assert.ok(e.voices.every((v) => v.file !== 'relay_on_3.wav'));
  assert.equal(new Set(e.voices.map((v) => v.file)).size, 4);
  for (let i = 1; i < e.voices.length; i++) assert.notEqual(e.voices[i].file, e.voices[i - 1].file);
  // no pull-in sounds at all: makes are silent, breaks still click
  e = makeEngine({ rules: Object.fromEntries(A.SOUNDS.relayOn.files.map((f) => [f, [404]])) });
  assert.equal(await e.audio.enable(), true);
  await e.audio.preload();
  assert.equal(e.audio.handle([relayEvent('break', T0), relayEvent('make', T0 + 12)], T0 + 13), 1);
  assert.equal(e.voices[0].sound, 'relayOff');
  assert.equal(e.audio.info().dropped.notLoaded, 1);
  // the server answers every path with the HTML page
  e = makeEngine({ rules: { '*': ['html'] } });
  assert.equal(await e.audio.enable(), true);
  assert.equal(await e.audio.preload(), false);
  assert.equal(e.audio.state, 'running');
  assert.equal(e.audio.info().files.failed, 11);
  assert.match(e.audio.info().lastError, /not a WAV file/);
  assert.equal(e.audio.handle([relayEvent('make', T0)], T0), 0);
  assert.equal(e.audio.info().roomTone, false);
  // offline at first: every file fails after its three attempts; asking again (preload(), enable(), or the
  // browser's 'online' event, see the device-loss case) fetches what failed
  e = makeEngine({ rules: { '*': ['error', 'error', 'error', 'ok'] } });
  assert.equal(await e.audio.enable(), true);
  assert.equal(await e.audio.preload(), false, 'the downloads started by enable() fail');
  assert.equal(e.audio.info().files.failed, 11);
  assert.equal(e.fetch.calls.length, 33, 'three attempts per file');
  assert.equal(e.audio.info().retries, 22);
  assert.equal(e.audio.state, 'running', 'sound stays on, there is just nothing to play yet');
  assert.equal(await e.audio.preload(), true, 'asking again fetches what failed');
  assert.equal(e.fetch.calls.length, 44);
  assert.equal(e.audio.info().roomTone, true);
  const offline = makeEngine({ rules: { '*': ['error', 'error', 'error', 'ok'] } });
  assert.equal(await offline.audio.enable(), true);
  while (offline.audio.info().files.failed + offline.audio.info().files.ready < 11) await sleep(2);
  assert.equal(offline.audio.info().files.failed, 11);
  assert.equal(offline.audio.handle([relayEvent('make', T0)], T0), 0);
  assert.equal(await offline.audio.enable(), true, 'the user clicks the sound button again');
  assert.equal(await offline.audio.preload(), true);
  assert.equal(offline.audio.info().files.ready, 11);
  assert.equal(offline.audio.handle([relayEvent('make', T0 + 1000)], T0 + 1000), 1);
  assert.equal(offline.audio.info().roomTone, true);
  // no fetch at all
  const saved = globalThis.fetch;
  globalThis.fetch = undefined;
  try {
    const nofetch = A.createAudio({ contextClass: makeEnv().Context, isUserActive: () => true });
    assert.equal(await nofetch.enable(), true);
    assert.equal(await nofetch.preload(), false);
    assert.match(nofetch.info().lastError, /fetch is not available/);
    nofetch.dispose();
  } finally {
    globalThis.fetch = saved;
  }
  // preload() before any gesture: files are fetched and decoded, but there is still no AudioContext
  const early = makeEngine();
  assert.equal(await early.audio.preload(), true);
  assert.equal(early.env.constructed.length, 0);
  assert.equal(early.audio.state, 'off');
  assert.equal(early.fetch.calls.length, 11);
  assert.equal(await early.audio.enable(), true);
  assert.equal(early.fetch.calls.length, 11, 'nothing is fetched twice');
  assert.equal(early.audio.handle([relayEvent('make', T0)], T0), 1, 'and the first click is there at once');
  assert.equal(early.audio.info().roomTone, true);
});

test("engine: 'running' is not 'there is something to play': files() counts what is there, what failed and why, settled() says when", async () => {
  // Before anything was asked for: the files of the sounds that are switched on are wanted, none is there.
  let e = makeEngine();
  assert.deepEqual(e.audio.files(), { wanted: 11, ready: 0, failed: 0, loading: 0, reason: '' });
  assert.deepEqual(await e.audio.settled(), { wanted: 11, ready: 0, failed: 0, loading: 0, reason: '' }, 'nothing under way: settled at once, and nothing started');
  assert.equal(e.fetch.calls.length, 0);
  // Switched on: the output runs at once, the files are on their way; settled() waits for the last of them.
  let gate = null;
  const held = new Promise((resolve) => { gate = resolve; });
  e = makeEngine({ rules: { 'room_tone.wav': [{ wait: held }] } });
  assert.equal(await e.audio.enable(), true);
  assert.equal(e.audio.state, 'running');
  let f = e.audio.files();
  assert.deepEqual([f.wanted, f.ready + f.loading, f.failed], [11, 11, 0]);
  assert.ok(f.loading >= 1, 'the output runs before the files are there');
  let done = false;
  const waiting = e.audio.settled().then((x) => { done = true; return x; });
  while (e.audio.files().ready < 10) await sleep(2);
  await sleep(10);
  assert.equal(done, false, 'settled() resolved while a file was still on its way');
  assert.deepEqual(e.audio.files(), { wanted: 11, ready: 10, failed: 0, loading: 1, reason: '' });
  assert.deepEqual(e.audio.info().files.loading, 1);
  gate();
  assert.deepEqual(await waiting, { wanted: 11, ready: 11, failed: 0, loading: 0, reason: '' });
  // Nothing arrives: running all the same, every file failed after its retries, one cause in a few words.
  for (const [rule, reason, attempts] of [['error', 'network error', 3], [404, 'HTTP 404', 1], [503, 'HTTP 503', 3], ['html', 'not a sound file', 1], ['truncated', 'incomplete transfer', 3], ['never', 'connection stalled', 3]]) {
    e = makeEngine({ rules: { '*': [rule] }, extra: { load: { pausesMs: [1], inactivityMs: 25 } } });
    assert.equal(await e.audio.enable(), true, String(rule));
    f = await e.audio.settled();
    assert.deepEqual(f, { wanted: 11, ready: 0, failed: 11, loading: 0, reason }, String(rule));
    assert.equal(e.audio.state, 'running', String(rule));
    assert.equal(e.fetch.calls.length, 11 * attempts, `${rule}: attempts`);
    assert.deepEqual([e.audio.info().files.failed, e.audio.info().files.reason], [11, reason]);
    e.audio.dispose();
  }
  // Causes that differ are not guessed at; the count is of the sounds that are switched on, not of all files.
  e = makeEngine({ rules: { 'relay_on_2.wav': [404], 'relay_off_1.wav': ['html'], 'tick_1.wav': [404] } });
  assert.equal(await e.audio.enable(), true);
  assert.deepEqual(await e.audio.settled(), { wanted: 11, ready: 9, failed: 2, loading: 0, reason: '' });
  e.audio.setSetting('roomTone', 0);
  assert.deepEqual(e.audio.files(), { wanted: 10, ready: 8, failed: 2, loading: 0, reason: '' });
  e.audio.setSetting('relay', 0);
  assert.deepEqual(e.audio.files(), { wanted: 0, ready: 0, failed: 0, loading: 0, reason: '' }, 'nothing is wanted: nothing is missing');
  // a sound that is switched on later brings its files, and its failures
  e.audio.setSetting('tick', 0.5);
  f = await e.audio.settled();
  assert.deepEqual(f, { wanted: 6, ready: 5, failed: 1, loading: 0, reason: 'HTTP 404' });
  // What failed is asked for again by enable() (a press of the sound key), and the cause goes with the failure.
  e = makeEngine({ rules: { '*': ['error', 'error', 'error', 'ok'] } });
  assert.equal(await e.audio.enable(), true);
  assert.deepEqual(await e.audio.settled(), { wanted: 11, ready: 0, failed: 11, loading: 0, reason: 'network error' });
  const changes = [];
  e.audio.subscribe(() => changes.push(e.audio.files().ready));
  assert.equal(await e.audio.enable(), true, 'the sound key is pressed again');
  f = e.audio.files();
  assert.deepEqual([f.failed, f.loading, f.reason], [0, 11, ''], 'asked for again at once, inside the press');
  assert.deepEqual(await e.audio.settled(), { wanted: 11, ready: 11, failed: 0, loading: 0, reason: '' });
  assert.equal(changes[changes.length - 1], 11, 'listeners hear of every file that arrives');
  assert.ok(changes.length >= 11);
  // LoadError: the reason is the same whatever the browser calls its network error
  assert.equal(new LoadError('Load failed').reason, 'network error');
  assert.equal(new LoadError('NetworkError when attempting to fetch resource.').reason, 'network error');
  assert.equal(new LoadError('HTTP 502', { status: 502 }).reason, 'HTTP 502');
  assert.equal(new LoadError('x', { reason: 'connection stalled' }).reason, 'connection stalled');
});

test('engine: handle() survives garbage, and a flood of events is bounded', async () => {
  const { audio, ctx, voices } = await running({ settings: { tick: 1 } });
  const c = ctx();
  c.advance(1);
  const garbage = [undefined, null, 0, 1, 'tick', true, {}, [], [null], [undefined, 5, 'x', {}, []], [{ type: 'tick', time: NaN }], { length: 2 }, { length: 'x' }];
  for (const g of garbage) assert.doesNotThrow(() => audio.handle(g, T0), String(g));
  for (const now of [undefined, null, NaN, Infinity, -Infinity, 'now', {}]) assert.doesNotThrow(() => audio.handle([tickEvent(T0)], now));
  assert.doesNotThrow(() => audio.handle([{ type: 'relay', time: {}, action: 7, level: 'x' }, { type: 'tick', time: '12' }], T0));
  // a single event instead of a list is accepted
  const before = voices.length;
  assert.equal(audio.handle(relayEvent('make', T0 + 5), T0 + 6), 1);
  assert.equal(voices.length, before + 1);
  // event times on another clock (performance.now() against Date.now()): the sound plays now
  c.advance(1);
  assert.equal(audio.handle([tickEvent(1234.5)], T0 + 2000), 1);
  assert.ok(Math.abs(voices.at(-1).when - (c.currentTime + A.LOOKAHEAD_S)) < 1e-9);
  // a flood: 500 events in one call
  c.advance(5);
  const flood = [];
  for (let i = 0; i < 500; i++) flood.push(relayEvent(i % 2 ? 'make' : 'break', T0 + 9000 + i));
  const started = audio.handle(flood, T0 + 9500);
  assert.equal(started, A.MAX_VOICES);
  assert.equal(audio.info().voices, A.MAX_VOICES);
  assert.equal(audio.info().dropped.overload, 500 - A.MAX_VOICES);
  c.advance(2);
  assert.equal(audio.info().voices, 0);
  assert.equal(audio.handle([relayEvent('make', T0 + 20000)], T0 + 20000), 1, 'and it recovers');
  assert.equal(audio.info().errors.length, 0, `no internal errors: ${audio.info().errors.join(' | ')}`);
  // a source that refuses to start is counted, not thrown
  const bad = await running();
  const realCreate = bad.ctx().createBufferSource.bind(bad.ctx());
  bad.ctx().createBufferSource = () => { const s = realCreate(); s.start = () => { throw new Error('InvalidStateError'); }; return s; };
  assert.equal(bad.audio.handle([relayEvent('make', T0)], T0), 0);
  assert.equal(bad.audio.info().dropped.failed, 1);
  assert.equal(bad.audio.info().voices, 0);
});

test('sources: plain ES modules, relative imports only, no external resource, no clock or storage of their own', () => {
  const dir = path.join(ROOT, 'app', 'src', 'audio');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.js')).sort();
  assert.deepEqual(files, ['assets.js', 'index.js', 'limiter.js', 'loader.js', 'measure.js', 'schedule.js', 'wav.js']);
  const strip = (code) => code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  let imports = 0;
  for (const f of files) {
    const code = strip(fs.readFileSync(path.join(dir, f), 'utf8'));
    // module specifiers: './name.js' of a file that exists
    for (const m of code.matchAll(/\b(?:import|export)\b[^;'"]*?\bfrom\s*['"]([^'"]+)['"]/g)) {
      imports++;
      assert.match(m[1], /^\.\/[a-z]+\.js$/, `${f}: import of ${m[1]}`);
      assert.ok(files.includes(m[1].slice(2)), `${f}: ${m[1]} does not exist`);
    }
    assert.ok(!/\bimport\s*\(/.test(code) && !/\bimport\s*['"]/.test(code), `${f}: no dynamic or bare imports`);
    // nothing from outside the page, nothing kept, no second way of making sound, no code from strings
    for (const banned of [/https?:/, /['"`]\/\//, /\brequire\s*\(/, /\bnew\s+Audio\b/, /\bcreateElement\b/, /\blocalStorage\b/, /\bsessionStorage\b/,
      /\bindexedDB\b/, /\bcookie\b/, /\beval\s*\(/, /\bnew\s+Function\b/, /\bWorker\b/, /\bXMLHttpRequest\b/, /\bsendBeacon\b/, /\bWebSocket\b/]) {
      assert.ok(!banned.test(code), `${f} uses ${banned}`);
    }
    // times come from the caller (handle(events, now)) and from the audio clock: no wall clock in the engine
    for (const banned of [/\bDate\b/, /\bperformance\b/, /\brequestAnimationFrame\b/, /\bsetInterval\b/]) assert.ok(!banned.test(code), `${f} uses ${banned}`);
    // the units below index.js and loader.js are pure: no page, no timers, no network
    if (!['index.js', 'loader.js'].includes(f)) {
      for (const banned of [/\bwindow\s*\./, /\bdocument\b/, /\bnavigator\b/, /\bglobalThis\b/, /\bsetTimeout\b/, /\bfetch\b/, /\bAudioContext\b/]) {
        assert.ok(!banned.test(code), `${f} uses ${banned}`);
      }
    }
    // randomness only as an injectable default
    if (f !== 'index.js' && f !== 'schedule.js') assert.ok(!/Math\.random/.test(code), `${f} uses Math.random`);
  }
  assert.ok(imports >= 6);
  // the only URLs the engine ever requests: baseUrl + the file names of assets.js
  const names = Object.values(A.SOUNDS).flatMap((def) => def.files);
  for (const name of names) assert.match(name, /^[a-z0-9_]+\.wav$/);
  const index = strip(fs.readFileSync(path.join(dir, 'index.js'), 'utf8'));
  assert.equal([...index.matchAll(/\bfetchWavBytes\s*\(/g)].length, 1, 'one place that downloads');
  assert.ok(/url:\s*baseUrl\s*\+\s*file\b/.test(index), 'URLs are baseUrl + file name');
  assert.ok(!/\bfetchFn\s*\(/.test(index) && !/[^.\w]fetch\s*\(\s*['"`]/.test(index), 'no other request');
  note(`${files.length} modules, ${imports} import/export-from statements, all relative; requests only for baseUrl + ${names.length} file names`);
});

await run();
