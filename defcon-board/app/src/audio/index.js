/**
 * Web Audio engine of the DEFCON board (docs/RUNTIME_SPEC.md section 8).
 *
 *   const audio = createAudio({ baseUrl: 'audio/' });
 *   button.addEventListener('click', async () => { const on = await audio.enable(); ... });
 *   const { events } = sim.advance(now);
 *   audio.handle(events, now);          // every time, also with an empty list
 *   audio.setSetting('volume', 0.6);
 *   audio.state                          // 'off' | 'starting' | 'running' | 'suspended' | 'unsupported' | 'error'
 *
 * Nothing is heard and no AudioContext exists until enable() has been called from a user gesture. The engine
 * checks this itself (navigator.userActivation) and does not rely on the autoplay policy of the browser.
 *
 * Methods (none of them throws; promises never reject)
 *   enable()              -> Promise<boolean>. Call it synchronously from a click or keydown handler. Creates
 *                            (or resumes) the AudioContext inside the gesture, starts loading the sound files
 *                            in the background and resolves true as soon as the audio output is running
 *                            (it does not wait for the files), false when sound could not be started; in that
 *                            case nothing keeps running and info().lastError says why.
 *   disable()             Sound off: everything fades out within 60 ms and the audio device is released.
 *   handle(events, now)   -> number of sounds started. `events` is the list returned by sim.advance(now),
 *                            `now` the same epoch-millisecond time that was passed to advance(). Sounds are
 *                            scheduled on the audio clock at the exact event times plus a constant 40 ms
 *                            (see schedule.js; every call is also a reading of the two clocks against
 *                            each other, which is why it wants to be called with empty lists too, and
 *                            the ticks are kept even to 1 ms per second where a page at rest gives too
 *                            few readings). Does nothing unless state is 'running'.
 *                              { type: 'relay', action: 'break' }  a relay dropping out
 *                              { type: 'relay', action: 'make' }   a relay pulling in
 *                              { type: 'tick' }                    the per-second tick
 *                            Every other event is silent.
 *   setSetting(key, value) -> true when the key is known and the value usable. Keys (case and punctuation
 *                            are ignored, a leading "sound" or "audio" too, so 'roomTone', 'room-tone',
 *                            'Room tone' and 'sound.roomTone' are the same):
 *       volume    "Master volume" (alias master): 0..1, default 0.9. Gain = volume squared.
 *       muted     "Mute" (alias mute): boolean. The M key. Sound keeps running silently, so unmuting is instant.
 *       relay     Relay clicks: true / false, or a level 0..1 (default 1 = on at the designed loudness).
 *       tick      Per-second tick: the same, default 0 (off).
 *       roomTone  Room tone loop (alias room): the same, default 1.
 *       enabled   (alias sound): true = enable() (from a gesture only), false = disable().
 *                            Settings may be set at any time, also before enable(). The files of a sound are
 *                            only downloaded when that sound is switched on.
 *   settings()            -> { volume, muted, relay, tick, roomTone }
 *   state                 see above. 'running': sound is on. 'suspended': the user switched sound on but the
 *                            browser stopped the output (the tab was interrupted, the audio device went away);
 *                            the engine restarts it by itself at the next click or key press.
 *                            'error': the last enable() failed. 'unsupported': no Web Audio in this browser.
 *   info()                -> plain object for the diagnostics panel: state, context state, sample rate,
 *                            latencies, which files are loaded, counters, the last errors, and `summary`,
 *                            one line of text. limiterReductionDb is what the limiter takes away right now
 *                            (0 in normal operation, negative when it works, null while there is no reading).
 *   files()               -> { wanted, ready, failed, loading, reason }: the files of the sounds that are
 *                            switched on. 'running' says that the output works, not that there is anything to
 *                            play: whoever tells a person that the sound is on looks here first. failed counts
 *                            files that could not be loaded after the retries of the loader; reason is their
 *                            cause in a few words ('network error', 'HTTP 404', ...; '' when they differ).
 *                            What failed is asked for again by every enable(), by preload() and when the
 *                            browser reports that the network is back.
 *   settled()             -> Promise<files()>, resolved once no download is under way. Never rejects.
 *   preload()             -> Promise<boolean>. Download and decode the files of the sounds that are switched
 *                            on, without a gesture and without an AudioContext (true: all of them are ready).
 *   subscribe(fn)         -> unsubscribe. fn(state) is called whenever state or info() changed.
 *                            audio.onchange = fn does the same for a single listener.
 *   context               the AudioContext, or null before the first enable().
 *   dispose()             Stop everything and release the context and all listeners.
 *
 * createAudio options (all optional)
 *   baseUrl     directory of the sound files, relative to the page (default 'audio/')
 *   settings    initial settings, same keys as setSetting
 *   context     use this BaseAudioContext instead of creating one. An OfflineAudioContext is how the tests
 *               render the engine's real output; a real AudioContext is still only started from a gesture.
 *   random      () => number in [0, 1), the source of the per-sound variation (default Math.random)
 *   fetch       fetch implementation (default: the global one)
 *   lookahead   seconds between an event and its sound (default 0.04)
 *   pauseWhenHidden  fade the sound out while the page is hidden (default true)
 *   onVoice     ({ sound, file, take, rate, gainDb, when, start, late, event }) => void, for every sound started
 *   contextClass, isUserActive, startTimeoutMs, load: test hooks
 *
 * Signal path
 *
 *   one-shot voices:  buffer source (rate 1 +- 2 %) -> gain (+- 1.5 dB) -+-> relay bus --+
 *                                                                       +-> tick bus  --+-> master -> limiter
 *   room tone:        looping source -> fade in -> fade out -> room-tone bus -----------+     -> soft clip -> out
 *
 *   For the first quarter of a second of a new context the limiter is bypassed by a delay of its own length
 *   (the node needs that long to reach unity gain, see limiter.js), then the engine crossfades to it. During
 *   that time the limiter is fed an inaudible constant, so that it starts up in every browser.
 *
 * Gain staging: the files peak between -4 and -14 dBFS. The buses put a relay click 6 dB lower still, the
 * tick 16 dB and the room tone 14 dB. At full volume the loudest click then peaks at -8.5 dBFS, and a click
 * on top of the ringing of the relay before it, a tick and the room tone at about -4 dBFS: under the limiter
 * threshold of -3 dBFS. The limiter and the soft clipper (limiter.js) therefore only work when something is
 * wrong, and change nothing otherwise (app/tests/audio-browser.test.mjs measures both).
 *
 * The sound files are read with the engine's own WAV reader (wav.js), not with decodeAudioData: the samples
 * are bit-exact in every browser, the room-tone loop points stay where the synthesis put them, and the files
 * can be decoded before an AudioContext exists.
 */

import { SOUNDS, SAMPLE_RATE, LEAD_S } from './assets.js';
import { parseWav } from './wav.js';
import { fetchWavBytes } from './loader.js';
import { createScheduler, pickTake, variation, LOOKAHEAD_S } from './schedule.js';
import {
  LIMITER, LIMITER_LOOKAHEAD_S, LIMITER_WARMUP_S, LIMITER_CROSSFADE_S, LIMITER_WAKE_S, LIMITER_WAKE_LEVEL,
  limiterDelayFrames, compressorMakeupGain, softClipCurve,
} from './limiter.js';

export { SOUNDS, SAMPLE_RATE, LEAD_S } from './assets.js';
export { LOOKAHEAD_S, PITCH_SPREAD, LEVEL_SPREAD_DB } from './schedule.js';
export {
  LIMITER, LIMITER_LOOKAHEAD_S, LIMITER_WARMUP_S, LIMITER_CROSSFADE_S, LIMITER_WAKE_S, LIMITER_WAKE_LEVEL, limiterDelayFrames,
  CLIP_KNEE, CLIP_CEILING,
} from './limiter.js';

/** Settings of a fresh engine. Levels are 0..1; `relay`, `tick` and `roomTone` also accept true / false. */
export const DEFAULT_SETTINGS = Object.freeze({ volume: 0.9, muted: false, relay: 1, tick: 0, roomTone: 1 });

/** Gain of each mixer bus at level 1, decibels. */
export const BUS_GAIN_DB = Object.freeze({ relay: -6, tick: -16, roomTone: -14 });

/** enable() gives up when the audio output has not started after this long. */
export const START_TIMEOUT_MS = 4000;
/** More sounds than this at the same time are not started (the simulation never comes close). */
export const MAX_VOICES = 32;
/** Room tone: linear fade-in time and time constant of the fade-out, seconds. */
export const ROOM_FADE_IN_S = 1.2;
export const ROOM_FADE_OUT_TAU_S = 0.08;
/** Time constant of volume, mute and level changes, seconds (no zipper noise, no click). */
export const GAIN_TAU_S = 0.02;
/**
 * The gain-reduction meter of a DynamicsCompressorNode still shows the node's own start-up (limiter.js) for a
 * few seconds, although nothing is being limited; info() reports no reading until this much context time has
 * passed since the limiter was made.
 */
export const LIMITER_METER_SETTLE_S = 4;

const MAX_PARALLEL_LOADS = 2;
const MAX_ERRORS = 12;
const LOAD_PRIORITY = { relayOn: 0, relayOff: 0, tick: 100, roomTone: 200 };

const SETTING_ALIASES = {
  volume: 'volume', master: 'volume', mastervolume: 'volume', mastergain: 'volume', mainvolume: 'volume', gain: 'volume',
  muted: 'muted', mute: 'muted', ismuted: 'muted',
  relay: 'relay', relays: 'relay', relayclick: 'relay', relayclicks: 'relay', relaysound: 'relay', relaylevel: 'relay',
  relayvolume: 'relay', click: 'relay', clicks: 'relay',
  tick: 'tick', ticks: 'tick', ticking: 'tick', ticksound: 'tick', ticklevel: 'tick', tickvolume: 'tick',
  secondtick: 'tick', secondstick: 'tick',
  roomtone: 'roomTone', room: 'roomTone', tone: 'roomTone', roomtoneloop: 'roomTone', roomsound: 'roomTone',
  roomtonelevel: 'roomTone', roomtonevolume: 'roomTone', ambience: 'roomTone', ambient: 'roomTone', hum: 'roomTone',
  enabled: 'enabled', enable: 'enabled', on: 'enabled', soundon: 'enabled', soundenabled: 'enabled',
};

function lookupAlias(k) {
  return Object.prototype.hasOwnProperty.call(SETTING_ALIASES, k) ? SETTING_ALIASES[k] : undefined;
}

/** Canonical name of a setting key, or undefined. */
export function canonicalSetting(key) {
  if (typeof key !== 'string') return undefined;
  const k = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (k === 'sound' || k === 'audio') return 'enabled';
  const direct = lookupAlias(k);
  if (direct) return direct;
  if (k.startsWith('sound') || k.startsWith('audio')) return lookupAlias(k.slice(5));
  return undefined;
}

const dbToGain = (db) => Math.pow(10, db / 20);
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

/** Gain of a 0..1 level control: the square, so that the middle of a slider is about a quarter (-12 dB). */
export function levelToGain(level) {
  return level * level;
}

function toBool(value) {
  if (typeof value === 'boolean') return value;
  if (isNum(value)) return value !== 0;
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase();
    if (s === 'true' || s === 'on' || s === 'yes' || s === '1') return true;
    if (s === 'false' || s === 'off' || s === 'no' || s === '0') return false;
  }
  return undefined;
}

function toVolume(value) {
  if (typeof value === 'string' && value.trim() !== '') value = Number(value);
  return isNum(value) ? clamp01(value) : undefined;
}

function toLevel(value) {
  if (value === true) return 1;
  if (value === false) return 0;
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase();
    if (s === 'true' || s === 'on' || s === 'yes') return 1;
    if (s === 'false' || s === 'off' || s === 'no') return 0;
  }
  return toVolume(value);
}

const messageOf = (err) => {
  if (err && typeof err.message === 'string' && err.message) return err.name && err.name !== 'Error' ? `${err.name}: ${err.message}` : err.message;
  return String(err);
};

function defaultUserActive() {
  try {
    const activation = typeof navigator !== 'undefined' && navigator ? navigator.userActivation : null;
    if (activation && typeof activation.isActive === 'boolean') return activation.isActive;
  } catch { /* unknown */ }
  return undefined;
}

const isOfflineContext = (context) => !!context && typeof context.startRendering === 'function';

/** Set an AudioParam now. While the context clock runs the change is a short exponential glide. */
function glide(context, param, value, tau) {
  try {
    const t = context.currentTime;
    if (t > 0 && typeof param.setTargetAtTime === 'function') param.setTargetAtTime(value, t, tau);
    else param.value = value;
  } catch {
    try { param.value = value; } catch { /* a dead context */ }
  }
}

function disconnectAll(...nodes) {
  for (const node of nodes) {
    try { if (node) node.disconnect(); } catch { /* not connected */ }
  }
}

export function createAudio(options) {
  const opts = options && typeof options === 'object' ? options : {};
  let baseUrl = typeof opts.baseUrl === 'string' ? opts.baseUrl : 'audio/';
  if (baseUrl !== '' && !baseUrl.endsWith('/')) baseUrl += '/';
  const random = typeof opts.random === 'function' ? opts.random : Math.random;
  const fetchFn = typeof opts.fetch === 'function' ? opts.fetch
    : (typeof fetch === 'function' ? (url, init) => fetch(url, init) : null);
  const injected = opts.context && typeof opts.context === 'object' ? opts.context : null;
  const ContextClass = typeof opts.contextClass === 'function' ? opts.contextClass
    : (typeof globalThis.AudioContext === 'function' ? globalThis.AudioContext
      : (typeof globalThis.webkitAudioContext === 'function' ? globalThis.webkitAudioContext : null));
  const userActive = typeof opts.isUserActive === 'function' ? opts.isUserActive : defaultUserActive;
  const startTimeoutMs = opts.startTimeoutMs > 0 ? opts.startTimeoutMs : START_TIMEOUT_MS;
  const pauseWhenHidden = opts.pauseWhenHidden !== false;
  const onVoice = typeof opts.onVoice === 'function' ? opts.onVoice : null;
  const loadOptions = opts.load && typeof opts.load === 'object' ? opts.load : {};
  const win = typeof window !== 'undefined' && window && typeof window.addEventListener === 'function' ? window : null;
  const doc = typeof document !== 'undefined' && document && typeof document.addEventListener === 'function' ? document : null;
  const supported = !!(injected || ContextClass);

  const settings = { ...DEFAULT_SETTINGS };
  const scheduler = createScheduler({ lookahead: opts.lookahead });

  // ---- state -------------------------------------------------------------------------------------------
  let ctx = null; // the AudioContext in use
  let offline = false; // ctx renders to memory (OfflineAudioContext)
  let graph = null; // { master, buses, limiter, makeup, clip, bypass, meterFrom }
  let enabled = false; // the user wants sound
  let starting = null; // { finish, check, cancel } while enable() waits for the output to start
  let enablePromise = null;
  let failed = false; // the last enable() ended with an error
  let broken = false; // the context is closed or reported an error: build a new one at the next gesture
  let disposed = false;
  let hidden = false; // the page is hidden (and pauseWhenHidden is on)
  try { hidden = pauseWhenHidden && !!doc && doc.visibilityState === 'hidden'; } catch { hidden = false; }
  let gestureArmed = false;
  let room = null; // the running room-tone voice: { source, fadeIn, fadeOut }
  let lastError = null;
  let notifying = false;
  const voices = new Set();
  const errors = [];
  const listeners = new Set();
  const stats = {
    played: { relayOn: 0, relayOff: 0, tick: 0 },
    dropped: { stale: 0, notLoaded: 0, overload: 0, notRunning: 0, failed: 0 },
    late: 0, maxLateMs: 0, retries: 0, contexts: 0, refusedWithoutGesture: 0,
  };

  // ---- sound files -------------------------------------------------------------------------------------
  const groups = {};
  for (const name of Object.keys(SOUNDS)) {
    const def = SOUNDS[name];
    groups[name] = {
      name,
      def,
      last: -1,
      takes: def.files.map((file, index) => ({
        group: name, file, index, url: baseUrl + file, status: 'idle', pcm: null, buffer: null, error: null, reason: '',
        bytes: 0, frames: 0, sampleRate: 0,
        priority: (LOAD_PRIORITY[name] || 0) + 2 * index + (name === 'relayOff' ? 1 : 0),
      })),
    };
  }
  const queue = [];
  let activeLoads = 0;
  let idleWaiters = [];

  function noteError(err, where) {
    lastError = where ? `${where}: ${messageOf(err)}` : messageOf(err);
    errors.push(lastError);
    if (errors.length > MAX_ERRORS) errors.splice(0, errors.length - MAX_ERRORS);
  }

  function computeState() {
    if (!supported) return 'unsupported';
    if (!enabled) return failed ? 'error' : 'off';
    if (starting) return 'starting';
    return contextRunning() ? 'running' : 'suspended';
  }

  function notify() {
    if (notifying) return;
    notifying = true;
    try {
      const state = computeState();
      for (const fn of [...listeners]) {
        try { fn(state); } catch (err) { noteError(err, 'listener'); }
      }
      if (typeof api.onchange === 'function') {
        try { api.onchange(state); } catch (err) { noteError(err, 'onchange'); }
      }
    } finally {
      notifying = false;
    }
  }

  function contextRunning() {
    if (!ctx || broken) return false;
    if (offline) return ctx.state !== 'closed';
    return ctx.state === 'running' || ctx.state === undefined;
  }

  const masterTarget = () => (settings.muted || hidden ? 0 : levelToGain(settings.volume));
  const busTarget = (name) => dbToGain(BUS_GAIN_DB[name]) * levelToGain(settings[name]);

  function wantedGroups() {
    const names = [];
    if (settings.relay > 0) names.push('relayOn', 'relayOff');
    if (settings.tick > 0) names.push('tick');
    if (settings.roomTone > 0) names.push('roomTone');
    return names;
  }

  /** The AudioBuffer of a take, made on first use; null while the file is not there (or no context yet). */
  function bufferOf(entry) {
    if (entry.buffer) return entry.buffer;
    if (!entry.pcm || !ctx) return null;
    const { channels, frames, sampleRate, channelData } = entry.pcm;
    const buffer = ctx.createBuffer(channels, frames, sampleRate);
    for (let c = 0; c < channels; c++) {
      if (typeof buffer.copyToChannel === 'function') buffer.copyToChannel(channelData[c], c);
      else buffer.getChannelData(c).set(channelData[c]);
    }
    entry.buffer = buffer;
    entry.pcm = null; // the AudioBuffer is the only copy from now on
    return buffer;
  }

  function prepareBuffer(entry) {
    try {
      return bufferOf(entry);
    } catch (err) {
      entry.status = 'failed';
      entry.error = messageOf(err);
      entry.reason = 'the browser could not take the samples';
      entry.pcm = null;
      noteError(err, entry.file);
      return null;
    }
  }

  function startLoading(retryFailed) {
    if (disposed) return;
    for (const name of wantedGroups()) {
      for (const entry of groups[name].takes) {
        if (entry.status === 'idle' || (retryFailed && entry.status === 'failed')) {
          entry.status = 'queued';
          entry.error = null;
          entry.reason = '';
          queue.push(entry);
        }
      }
    }
    queue.sort((a, b) => a.priority - b.priority);
    pump();
  }

  function pump() {
    while (activeLoads < MAX_PARALLEL_LOADS && queue.length) {
      const entry = queue.shift();
      activeLoads++;
      load(entry).then(() => {
        activeLoads--;
        pump();
        if (activeLoads === 0 && queue.length === 0) {
          const waiters = idleWaiters;
          idleWaiters = [];
          for (const resolve of waiters) resolve();
        }
      });
    }
  }

  /** Never rejects: the outcome is entry.status. */
  async function load(entry) {
    entry.status = 'loading';
    try {
      const { bytes } = await fetchWavBytes(entry.url, {
        fetch: fetchFn,
        attempts: loadOptions.attempts,
        pausesMs: loadOptions.pausesMs,
        inactivityMs: loadOptions.inactivityMs,
        sleep: loadOptions.sleep,
        cancelled: () => disposed,
        onRetry: () => { stats.retries++; },
      });
      const pcm = parseWav(bytes);
      if (!(pcm.frames > 0)) throw new Error('the file has no samples');
      entry.pcm = pcm;
      entry.bytes = bytes.byteLength;
      entry.frames = pcm.frames;
      entry.sampleRate = pcm.sampleRate;
      entry.status = 'ready';
      if (ctx && !broken) prepareBuffer(entry);
    } catch (err) {
      entry.status = 'failed';
      entry.error = messageOf(err);
      // (a file that arrived and cannot be read is the only failure without a reason of the loader's)
      entry.reason = err && typeof err.reason === 'string' && err.reason ? err.reason : 'not a sound file';
      if (!disposed) noteError(err, entry.file);
    }
    if (disposed) return;
    try {
      if (entry.status === 'ready' && entry.group === 'roomTone') syncRoomTone();
    } catch (err) {
      noteError(err, 'room tone');
    }
    notify();
  }

  function whenIdle() {
    if (activeLoads === 0 && queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => { idleWaiters.push(resolve); });
  }

  /**
   * The files of the sounds that are switched on: how many there are, how many are there, how many could not
   * be loaded (after the retries of the loader), how many are still on their way; and the cause of the
   * failures in a few words, when they have one in common ('' otherwise).
   */
  function files() {
    let wanted = 0, ready = 0, failed = 0, loading = 0;
    const reasons = new Set();
    for (const name of wantedGroups()) {
      for (const entry of groups[name].takes) {
        wanted++;
        if (entry.status === 'ready') ready++;
        else if (entry.status === 'failed') { failed++; reasons.add(entry.reason); }
        else if (entry.status === 'loading' || entry.status === 'queued') loading++;
      }
    }
    return { wanted, ready, failed, loading, reason: reasons.size === 1 ? [...reasons][0] : '' };
  }

  /** Resolves with files() once no download is under way (at once when none is). Never rejects. */
  function settled() {
    return whenIdle().then(() => files());
  }

  function preload() {
    try { startLoading(true); } catch (err) { noteError(err, 'preload'); }
    return whenIdle().then(() => wantedGroups().every((name) => groups[name].takes.every((entry) => entry.status === 'ready')));
  }

  // ---- audio graph -------------------------------------------------------------------------------------
  function createContext() {
    if (injected) return injected;
    let lastErr = null;
    for (const init of [{ sampleRate: SAMPLE_RATE, latencyHint: 'interactive' }, { latencyHint: 'interactive' }, null]) {
      try {
        const context = init ? new ContextClass(init) : new ContextClass();
        stats.contexts++;
        return context;
      } catch (err) {
        lastErr = err; // an old browser that does not take the options, or no audio device at all
      }
    }
    throw lastErr || new Error('AudioContext could not be created');
  }

  function buildGraph(context) {
    const master = context.createGain();
    master.gain.value = masterTarget();
    const buses = {};
    for (const name of Object.keys(BUS_GAIN_DB)) {
      const bus = context.createGain();
      bus.gain.value = busTarget(name);
      bus.connect(master);
      buses[name] = bus;
    }
    // The stages after the master are optional: a browser without one of them still plays.
    let limiter = null, makeup = null, clip = null, bypass = null;
    try {
      if (typeof context.createDynamicsCompressor === 'function') {
        const node = context.createDynamicsCompressor();
        node.threshold.value = LIMITER.thresholdDb;
        node.knee.value = LIMITER.kneeDb;
        node.ratio.value = LIMITER.ratio;
        node.attack.value = LIMITER.attackS;
        node.release.value = LIMITER.releaseS;
        // always two channels: an implementation that rebuilds its kernel when the channel count changes
        // would start up a second time on the first stereo sound
        try { node.channelCount = 2; node.channelCountMode = 'explicit'; } catch { /* stays 'clamped-max' */ }
        const gain = context.createGain();
        gain.gain.value = 1 / compressorMakeupGain(LIMITER.thresholdDb, LIMITER.kneeDb, LIMITER.ratio);
        limiter = node;
        makeup = gain;
      }
    } catch (err) {
      noteError(err, 'limiter');
      limiter = null;
      makeup = null;
    }
    if (limiter) bypass = buildLimiterBypass(context, makeup);
    try {
      if (typeof context.createWaveShaper === 'function') {
        const node = context.createWaveShaper();
        node.curve = softClipCurve();
        clip = node;
      }
    } catch (err) {
      noteError(err, 'soft clip');
      clip = null;
    }
    const out = clip || context.destination;
    if (limiter) {
      master.connect(limiter);
      limiter.connect(makeup);
      makeup.connect(out);
      if (bypass) { master.connect(bypass.delay); bypass.delay.connect(bypass.fader); bypass.fader.connect(out); }
    } else {
      master.connect(out);
    }
    if (clip) clip.connect(context.destination);
    if (bypass) bypass.wake = wakeLimiter(context, limiter);
    let meterFrom = 0;
    try { meterFrom = (isNum(context.currentTime) ? context.currentTime : 0) + LIMITER_METER_SETTLE_S; } catch { meterFrom = 0; }
    return { master, buses, limiter, makeup, clip, bypass, meterFrom };
  }

  /**
   * The path around the limiter for its first quarter of a second (limiter.js, LIMITER_WARMUP_S): a delay as
   * long as the limiter's own and a fader, and on `makeup` (the gain behind the limiter) the other half of the
   * crossfade. Returns null, with `makeup` untouched, when the browser lacks what this needs; sounds in the
   * first 150 ms after the start (in some browsers: the first sound) are then quieter than they should be,
   * nothing else.
   */
  function buildLimiterBypass(context, makeup) {
    const unity = makeup.gain.value;
    let delay = null, fader = null;
    try {
      if (typeof context.createDelay !== 'function' || typeof makeup.gain.setValueAtTime !== 'function'
        || typeof makeup.gain.linearRampToValueAtTime !== 'function') return null;
      // the limiter's own delay to the frame (a whole number of frames: the DelayNode then copies samples)
      const frames = limiterDelayFrames(context.sampleRate);
      delay = context.createDelay(1);
      delay.delayTime.value = frames > 0 ? frames / context.sampleRate : LIMITER_LOOKAHEAD_S;
      fader = context.createGain();
      // the limiter starts to work when this context time has passed (a suspended context does not count)
      const t0 = context.currentTime + LIMITER_WARMUP_S;
      const t1 = t0 + LIMITER_CROSSFADE_S;
      fader.gain.value = 1;
      fader.gain.setValueAtTime(1, t0);
      fader.gain.linearRampToValueAtTime(0, t1);
      makeup.gain.value = 0;
      makeup.gain.setValueAtTime(0, t0);
      makeup.gain.linearRampToValueAtTime(unity, t1);
      return { delay, fader, wake: null };
    } catch (err) {
      noteError(err, 'limiter warm-up');
      try { if (typeof makeup.gain.cancelScheduledValues === 'function') makeup.gain.cancelScheduledValues(0); } catch { /* nothing scheduled */ }
      try { makeup.gain.value = unity; } catch { /* a dead context */ }
      disconnectAll(delay, fader);
      return null;
    }
  }

  /**
   * Make the limiter run during its warm-up whatever the browser does with silent inputs (limiter.js,
   * LIMITER_WAKE_S): a constant of -140 dBFS for 200 ms, straight into the node. Only used together with the
   * bypass, whose zero gain behind the limiter keeps it from the output. Returns the source, or null when it
   * could not be made (the limiter then starts up with the first sound in some browsers, as it would anyway).
   */
  function wakeLimiter(context, limiter) {
    let source = null;
    try {
      const rate = context.sampleRate;
      const buffer = context.createBuffer(2, Math.max(1, Math.round(LIMITER_WAKE_S * rate)), rate);
      for (let c = 0; c < 2; c++) buffer.getChannelData(c).fill(LIMITER_WAKE_LEVEL);
      source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(limiter);
      const made = source;
      source.onended = () => { made.onended = null; disconnectAll(made); };
      source.start(context.currentTime);
      return source;
    } catch {
      disconnectAll(source);
      return null;
    }
  }

  function onContextState() {
    try {
      if (!ctx || disposed) return;
      if (starting) { starting.check(); notify(); return; }
      const state = ctx.state;
      if (!enabled) {
        // a resume() that was still pending when the attempt was given up, or sound was switched off
        if (state === 'running') { try { const p = ctx.suspend(); if (p && p.catch) p.catch(() => {}); } catch { /* closed */ } }
      } else if (state === 'running') {
        nowRunning();
      } else {
        if (state === 'closed') broken = true;
        armGesture();
      }
      notify();
    } catch (err) {
      noteError(err, 'statechange');
    }
  }

  function onContextError(event) {
    try {
      // the audio device failed: this context will not play again
      noteError(event && event.error ? event.error : new Error('the audio device reported an error'), 'context');
      broken = true;
      if (enabled) armGesture();
      notify();
    } catch { /* nothing more to do */ }
  }

  function attachContext(context) {
    if (isOfflineContext(context)) return;
    try {
      if (typeof context.addEventListener === 'function') {
        context.addEventListener('statechange', onContextState);
        context.addEventListener('error', onContextError);
      } else {
        context.onstatechange = onContextState;
      }
    } catch (err) {
      noteError(err, 'context');
    }
  }

  function detachContext(context) {
    try {
      if (typeof context.removeEventListener === 'function') {
        context.removeEventListener('statechange', onContextState);
        context.removeEventListener('error', onContextError);
      } else if (context.onstatechange === onContextState) {
        context.onstatechange = null;
      }
    } catch { /* gone */ }
  }

  /** Forget the nodes of the current context (and close it when it is ours). */
  function dropContext() {
    for (const voice of voices) { voice.source.onended = null; disconnectAll(voice.source, voice.gain); }
    voices.clear();
    if (room) { room.source.onended = null; disconnectAll(room.source, room.fadeIn, room.fadeOut); room = null; }
    if (graph) {
      disconnectAll(graph.master, graph.limiter, graph.makeup, graph.clip, ...Object.values(graph.buses));
      if (graph.bypass) {
        if (graph.bypass.wake) graph.bypass.wake.onended = null;
        disconnectAll(graph.bypass.delay, graph.bypass.fader, graph.bypass.wake);
      }
      graph = null;
    }
    if (ctx) {
      detachContext(ctx);
      if (ctx !== injected && ctx.state !== 'closed') {
        try { const p = ctx.close(); if (p && p.catch) p.catch(() => {}); } catch { /* already closed */ }
      }
    }
    ctx = null;
    broken = false;
    scheduler.reset();
  }

  /** Create the context and its graph. Throws when the browser cannot. */
  function openContext() {
    dropContext();
    if (injected && injected.state === 'closed') throw new Error('the audio context was closed');
    const context = createContext();
    let built;
    try {
      built = buildGraph(context);
    } catch (err) {
      if (context !== injected) { try { const p = context.close(); if (p && p.catch) p.catch(() => {}); } catch { /* ignore */ } }
      throw err;
    }
    ctx = context;
    offline = isOfflineContext(context);
    graph = built;
    attachContext(context);
    // files that arrived before the context
    for (const name of Object.keys(groups)) {
      for (const entry of groups[name].takes) if (entry.status === 'ready') prepareBuffer(entry);
    }
  }

  /** The output runs and the user wants sound. */
  function nowRunning() {
    scheduler.reset();
    disarmGesture();
    if (graph) {
      glide(ctx, graph.master.gain, masterTarget(), GAIN_TAU_S);
      for (const name of Object.keys(graph.buses)) glide(ctx, graph.buses[name].gain, busTarget(name), GAIN_TAU_S);
    }
    syncRoomTone();
  }

  // ---- gestures and page visibility --------------------------------------------------------------------
  function onGesture(event) {
    try {
      if (event && event.isTrusted === false) return;
      if (!enabled || disposed) { disarmGesture(); return; }
      if (broken || !ctx || ctx.state === 'closed') openContext();
      if (contextRunning()) { nowRunning(); notify(); return; }
      const p = typeof ctx.resume === 'function' ? ctx.resume() : null;
      if (p && typeof p.catch === 'function') p.catch((err) => noteError(err, 'resume'));
    } catch (err) {
      noteError(err, 'restart');
      notify();
    }
  }

  function armGesture() {
    if (gestureArmed || !win || offline) return;
    gestureArmed = true;
    win.addEventListener('click', onGesture, true);
    win.addEventListener('keydown', onGesture, true);
  }

  function disarmGesture() {
    if (!gestureArmed || !win) return;
    gestureArmed = false;
    win.removeEventListener('click', onGesture, true);
    win.removeEventListener('keydown', onGesture, true);
  }

  function onVisibility() {
    try {
      hidden = pauseWhenHidden && doc.visibilityState === 'hidden';
      if (graph && ctx) glide(ctx, graph.master.gain, masterTarget(), hidden ? 0.1 : GAIN_TAU_S);
      if (!hidden && enabled && ctx && !offline && !broken && ctx.state !== 'running' && ctx.state !== 'closed') {
        // some browsers interrupt the output of a hidden page; ask for it back (works where no gesture is needed)
        const p = ctx.resume();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      }
    } catch (err) {
      noteError(err, 'visibility');
    }
  }

  function onOnline() {
    try { if (enabled) startLoading(true); } catch (err) { noteError(err, 'online'); }
  }

  if (doc) doc.addEventListener('visibilitychange', onVisibility);
  if (win) win.addEventListener('online', onOnline);

  // ---- voices ------------------------------------------------------------------------------------------
  function releaseVoice(voice) {
    voices.delete(voice);
    voice.source.onended = null;
    disconnectAll(voice.source, voice.gain);
  }

  function startVoice(item) {
    const group = groups[item.sound];
    const ready = [];
    for (let i = 0; i < group.takes.length; i++) {
      const entry = group.takes[i];
      if (entry.status === 'ready' && prepareBuffer(entry)) ready.push(i);
    }
    const take = pickTake(ready, group.last, random);
    if (take < 0) { stats.dropped.notLoaded++; return false; }
    if (voices.size >= MAX_VOICES) { stats.dropped.overload++; return false; }
    const entry = group.takes[take];
    const v = variation(random);
    let source = null, gain = null;
    try {
      source = ctx.createBufferSource();
      source.buffer = entry.buffer;
      source.playbackRate.value = v.rate;
      gain = ctx.createGain();
      gain.gain.value = v.gain;
      source.connect(gain);
      gain.connect(graph.buses[item.bus]);
      // the files begin LEAD_S before the switching instant
      const start = Math.max(ctx.currentTime, item.when - LEAD_S / v.rate);
      const voice = { source, gain };
      source.onended = () => releaseVoice(voice);
      source.start(start);
      voices.add(voice);
      group.last = take;
      stats.played[item.sound]++;
      if (item.late > 0) { stats.late++; stats.maxLateMs = Math.max(stats.maxLateMs, item.late * 1000); }
      if (onVoice) {
        try {
          onVoice({ sound: item.sound, file: entry.file, take, rate: v.rate, gainDb: v.gainDb, when: item.when, start, late: item.late, event: item.event });
        } catch (err) { noteError(err, 'onVoice'); }
      }
      return true;
    } catch (err) {
      disconnectAll(source, gain);
      stats.dropped.failed++;
      noteError(err, item.sound);
      return false;
    }
  }

  function stopVoices(afterS) {
    if (!ctx) return;
    const at = ctx.currentTime + afterS;
    for (const voice of voices) {
      try { voice.source.stop(at); } catch { releaseVoice(voice); }
    }
  }

  function startRoomTone() {
    const entry = groups.roomTone.takes[0];
    const buffer = entry.status === 'ready' ? prepareBuffer(entry) : null;
    if (!buffer) return;
    const def = groups.roomTone.def;
    let source = null, fadeIn = null, fadeOut = null;
    try {
      source = ctx.createBufferSource();
      source.buffer = buffer;
      source.loop = true;
      source.loopStart = def.loopStart;
      source.loopEnd = def.loopEnd;
      fadeIn = ctx.createGain();
      fadeOut = ctx.createGain();
      const t = ctx.currentTime;
      try {
        fadeIn.gain.value = 0;
        fadeIn.gain.setValueAtTime(0, t);
        fadeIn.gain.linearRampToValueAtTime(1, t + ROOM_FADE_IN_S);
      } catch {
        fadeIn.gain.value = 1; // no automation: start without the fade rather than not at all
      }
      fadeOut.gain.value = 1;
      source.connect(fadeIn);
      fadeIn.connect(fadeOut);
      fadeOut.connect(graph.buses.roomTone);
      // a different place of the loop every time
      let phase = 0;
      try { phase = random(); } catch { phase = 0; }
      if (!(phase >= 0 && phase < 1)) phase = 0;
      source.start(t, def.loopStart + phase * (def.loopEnd - def.loopStart));
      room = { source, fadeIn, fadeOut };
    } catch (err) {
      disconnectAll(source, fadeIn, fadeOut);
      noteError(err, 'room tone');
    }
  }

  function stopRoomTone(tau) {
    if (!room) return;
    const r = room;
    room = null;
    r.source.onended = () => disconnectAll(r.source, r.fadeIn, r.fadeOut);
    try {
      const t = ctx.currentTime;
      r.fadeOut.gain.setTargetAtTime(0, t, tau);
      r.source.stop(t + 8 * tau);
    } catch {
      try { r.source.stop(); } catch { /* never started */ }
      disconnectAll(r.source, r.fadeIn, r.fadeOut);
    }
  }

  /** Start or stop the room tone so that it matches the settings and the state. */
  function syncRoomTone() {
    const want = enabled && !starting && contextRunning() && !!graph && settings.roomTone > 0;
    if (want && !room) startRoomTone();
    else if (!want && room) stopRoomTone(ROOM_FADE_OUT_TAU_S);
  }

  // ---- public methods ----------------------------------------------------------------------------------
  function waitForOutput(resumed) {
    return new Promise((resolve) => {
      let timer = null;
      const finish = (ok) => {
        if (!starting || starting.finish !== finish) return;
        starting = null;
        if (timer !== null) clearTimeout(timer);
        resolve(ok);
      };
      starting = {
        finish,
        check: () => { if (contextRunning()) finish(true); },
        cancel: () => finish(false),
      };
      timer = setTimeout(() => {
        timer = null;
        if (!contextRunning()) lastError = 'the audio output did not start (blocked by the browser, or no audio device)';
        finish(contextRunning());
      }, startTimeoutMs);
      if (resumed && typeof resumed.then === 'function') {
        resumed.then(() => { if (starting && starting.finish === finish) starting.check(); },
          (err) => { noteError(err, 'resume'); finish(false); });
      }
    });
  }

  function enableNow() {
    if (disposed || !supported) return Promise.resolve(false);
    if (enablePromise) return enablePromise;
    if (enabled && contextRunning()) {
      startLoading(true);
      return Promise.resolve(true);
    }
    const willBeOffline = isOfflineContext(injected);
    if (!willBeOffline && userActive() === false) {
      stats.refusedWithoutGesture++;
      lastError = 'enable() was called without a user gesture; call it from a click or keydown handler';
      notify();
      return Promise.resolve(false);
    }
    failed = false;
    try {
      if (!ctx || broken || ctx.state === 'closed') openContext();
    } catch (err) {
      dropContext();
      enabled = false;
      failed = true;
      noteError(err, 'AudioContext');
      notify();
      return Promise.resolve(false);
    }
    enabled = true;
    let resumed = null;
    if (!offline && ctx.state !== 'running' && typeof ctx.resume === 'function') {
      try { resumed = ctx.resume(); } catch (err) { resumed = Promise.reject(err); }
    }
    startLoading(true);
    if (contextRunning()) {
      nowRunning();
      notify();
      return Promise.resolve(true);
    }
    const waiting = waitForOutput(resumed);
    notify();
    enablePromise = waiting.then((ok) => {
      enablePromise = null;
      try {
        if (ok && enabled) {
          nowRunning();
          notify();
          return true;
        }
        // not started: leave nothing behind that could begin to sound later
        if (enabled) {
          enabled = false;
          try { const p = ctx && !offline ? ctx.suspend() : null; if (p && p.catch) p.catch(() => {}); } catch { /* closed */ }
        }
        notify();
        return false;
      } catch (err) {
        noteError(err, 'enable');
        return false;
      }
    });
    return enablePromise;
  }

  function enable() {
    try {
      return enableNow();
    } catch (err) {
      failed = true;
      enabled = false;
      noteError(err, 'enable');
      try { notify(); } catch { /* ignore */ }
      return Promise.resolve(false);
    }
  }

  function disable() {
    try {
      enabled = false;
      failed = false;
      if (starting) starting.cancel();
      disarmGesture();
      if (ctx && graph) {
        glide(ctx, graph.master.gain, 0, 0.008);
        stopVoices(0.06);
        if (room) stopRoomTone(0.008);
        const context = ctx;
        if (!offline) {
          setTimeout(() => {
            // release the audio device once the fade is over, unless sound was switched on again
            try {
              if (!enabled && ctx === context && context.state === 'running') {
                const p = context.suspend();
                if (p && p.catch) p.catch(() => {});
              }
            } catch { /* closed */ }
          }, 120);
        }
      }
      notify();
    } catch (err) {
      noteError(err, 'disable');
    }
  }

  function handle(events, now) {
    try {
      if (!enabled || starting || !contextRunning() || !graph) {
        if (events && events.length) stats.dropped.notRunning += countSounds(events);
        return 0;
      }
      const contextTime = ctx.currentTime;
      if (!events || typeof events !== 'object') { scheduler.observe(now, contextTime); return 0; }
      const list = typeof events.length === 'number' ? events : (typeof events.type === 'string' ? [events] : []);
      if (list.length === 0) { scheduler.observe(now, contextTime); return 0; }
      let started = 0;
      for (const item of scheduler.plan(list, now, contextTime)) {
        if (item.drop) { stats.dropped[item.drop] = (stats.dropped[item.drop] || 0) + 1; continue; }
        if (!(settings[item.bus] > 0)) continue;
        if (startVoice(item)) started++;
      }
      return started;
    } catch (err) {
      noteError(err, 'handle');
      return 0;
    }
  }

  function countSounds(events) {
    let n = 0;
    try {
      for (let i = 0; i < events.length; i++) {
        const e = events[i];
        if (e && (e.type === 'relay' || e.type === 'tick')) n++;
      }
    } catch { /* not a list */ }
    return n;
  }

  function setSetting(key, value) {
    try {
      const name = canonicalSetting(key);
      if (!name) return false;
      if (name === 'enabled') {
        const on = toBool(value);
        if (on === undefined) return false;
        if (on) enable(); else disable();
        return true;
      }
      if (name === 'muted') {
        const muted = toBool(value);
        if (muted === undefined) return false;
        if (muted !== settings.muted) {
          settings.muted = muted;
          if (graph && ctx) glide(ctx, graph.master.gain, masterTarget(), GAIN_TAU_S);
          notify();
        }
        return true;
      }
      if (name === 'volume') {
        const volume = toVolume(value);
        if (volume === undefined) return false;
        if (volume !== settings.volume) {
          settings.volume = volume;
          if (graph && ctx) glide(ctx, graph.master.gain, masterTarget(), GAIN_TAU_S);
          notify();
        }
        return true;
      }
      const level = toLevel(value);
      if (level === undefined) return false;
      if (level !== settings[name]) {
        const wasOff = !(settings[name] > 0);
        settings[name] = level;
        // (the room tone, when switched off, leaves with its own slower fade; its bus stays as it is meanwhile)
        if (graph && ctx && !(name === 'roomTone' && level === 0)) glide(ctx, graph.buses[name].gain, busTarget(name), GAIN_TAU_S);
        if (name === 'roomTone') syncRoomTone();
        // a sound that was just switched on needs its files (only once sound is in use at all)
        if (level > 0 && wasOff && (enabled || activeLoads > 0 || anyLoaded())) startLoading(false);
        notify();
      }
      return true;
    } catch (err) {
      noteError(err, 'setSetting');
      return false;
    }
  }

  function anyLoaded() {
    for (const name of Object.keys(groups)) {
      for (const entry of groups[name].takes) if (entry.status !== 'idle') return true;
    }
    return false;
  }

  function info() {
    const sounds = {};
    let bytes = 0, ready = 0, wanted = 0, failedFiles = 0;
    const want = new Set(wantedGroups());
    for (const name of Object.keys(groups)) {
      const g = groups[name];
      const s = { takes: g.takes.length, ready: 0, loading: 0, failed: 0 };
      for (const entry of g.takes) {
        if (entry.status === 'ready') { s.ready++; bytes += entry.bytes; } else if (entry.status === 'failed') s.failed++;
        else if (entry.status === 'loading' || entry.status === 'queued') s.loading++;
      }
      sounds[name] = s;
      if (want.has(name)) { wanted += s.takes; ready += s.ready; failedFiles += s.failed; }
    }
    const state = computeState();
    const now = files();
    const sampleRate = ctx && isNum(ctx.sampleRate) ? ctx.sampleRate : null;
    const baseLatency = ctx && isNum(ctx.baseLatency) ? ctx.baseLatency : null;
    const outputLatency = ctx && isNum(ctx.outputLatency) ? ctx.outputLatency : null;
    const device = outputLatency !== null && outputLatency > 0 ? outputLatency : (baseLatency || 0);
    const latencyMs = ctx ? Math.round((scheduler.lookahead + (graph && graph.limiter ? LIMITER_LOOKAHEAD_S : 0) + device) * 1000) : null;
    let reductionDb = null;
    try {
      if (graph && graph.limiter && ctx.currentTime >= graph.meterFrom) {
        const r = graph.limiter.reduction;
        reductionDb = isNum(r) ? r : (r && isNum(r.value) ? r.value : null);
      }
    } catch { reductionDb = null; }
    let summary = state;
    if (ctx) summary += `, ${sampleRate} Hz, about ${latencyMs} ms`;
    if (wanted && (ctx || ready || failedFiles)) summary += `, ${ready}/${wanted} files`;
    if (failedFiles) summary += ` (${failedFiles} failed)`;
    if (settings.muted) summary += ', muted';
    if (state !== 'running' && lastError) summary += `; ${lastError}`;
    return {
      state,
      supported,
      enabled,
      contextState: ctx ? (ctx.state === undefined ? null : ctx.state) : null,
      sampleRate,
      baseLatency,
      outputLatency,
      latencyMs,
      lookaheadMs: scheduler.lookahead * 1000,
      limiter: !!(graph && graph.limiter),
      softClip: !!(graph && graph.clip),
      limiterReductionDb: reductionDb,
      settings: { ...settings },
      sounds,
      files: { wanted, ready, failed: failedFiles, bytes, loading: now.loading, reason: now.reason },
      voices: voices.size,
      roomTone: !!room,
      played: { ...stats.played },
      dropped: { ...stats.dropped },
      late: stats.late,
      maxLateMs: Math.round(stats.maxLateMs * 100) / 100,
      retries: stats.retries,
      contexts: stats.contexts,
      refusedWithoutGesture: stats.refusedWithoutGesture,
      lastError,
      errors: errors.slice(),
      summary,
    };
  }

  function subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    listeners.add(fn);
    return () => { listeners.delete(fn); };
  }

  function dispose() {
    try {
      if (disposed) return;
      enabled = false;
      if (starting) starting.cancel();
      disarmGesture();
      if (doc) doc.removeEventListener('visibilitychange', onVisibility);
      if (win) win.removeEventListener('online', onOnline);
      queue.length = 0;
      if (ctx) {
        try { stopVoices(0); if (room) stopRoomTone(0.005); } catch { /* closing anyway */ }
      }
      dropContext();
      disposed = true;
      notify();
      listeners.clear();
    } catch (err) {
      noteError(err, 'dispose');
    }
  }

  const api = {
    enable,
    disable,
    handle,
    setSetting,
    settings: () => ({ ...settings }),
    info,
    files,
    settled,
    preload,
    subscribe,
    dispose,
    onchange: null,
    get state() { return computeState(); },
    get context() { return ctx; },
  };

  // initial settings
  if (opts.settings && typeof opts.settings === 'object') {
    for (const key of Object.keys(opts.settings)) {
      if (canonicalSetting(key) !== 'enabled') setSetting(key, opts.settings[key]);
    }
  }
  return api;
}

export default createAudio;
