// DEFCON board engine: plate loading, PNG16 decoding, the two compositors, display transform and viewport.
// Public API (see README.md in this directory):
//
//   const engine = await createEngine(canvas, { platesUrl, tier, backend, hdr, onProgress, onTierReady, onError });
//   engine.setWeights(weights); engine.setDisplay(partial); await engine.setTier(name);
//   engine.requestRender(); engine.render();
//   engine.clientToPlate(x, y); engine.plateToClient(x, y); engine.hitRegion(clientX, clientY);
//   await engine.readAccumulation(); await engine.readDisplayLinear(o);
//   engine.showHdrStrip(on); engine.info; engine.destroy();

import { DecodePool } from "./decode-pool.js";
import {
  autoTierLimit,
  chooseTier,
  fetchJson,
  isMobileDevice,
  isTransientLoadError,
  memoryBudgetBytes,
  sleep,
  tierEstimateBytes,
  validateIndex,
  validateManifest,
} from "./manifest.js";
import { makeDisplayState, resolveDisplay } from "./display-params.js";
import { fitView } from "./viewport.js";
import { presentFilter } from "./backend-common.js";
import { createWebGPUBackend } from "./backend-webgpu.js";
import { createWebGL2Backend } from "./backend-webgl2.js";
import { hasDecompressionStream } from "./png16.js";
import { Tier } from "./tier.js";

const MB = 1048576;
/** Delays before tiles that failed for network reasons are tried again (after the per-tile retries). */
const RETRY_DELAYS_MS = [3000, 10000, 30000];
/**
 * Delays before a tier is tried again that could not be loaded for a reason that may pass: the network, a
 * stalled connection, a server error. After the last delay it is tried at that interval for as long as the
 * page lives. The board hangs on a wall for days: an outage of a minute while the page started must not
 * cost it its picture quality for the rest of the session.
 */
export const TIER_RETRY_DELAYS_MS = [30000, 120000, 600000];
/** Device / context restore attempts and their backoff. */
const RESTORE_ATTEMPTS = 5;
const DISPLAY_OVERRIDE_KEYS = new Set(["exposure", "contrast", "pivot", "shoulder", "inset", "outset", "outset_strength"]);
const HDR_STRIP_LEVELS = [1, 1.5, 2, 3, 4, 6, 8];

/** Errors reported through `onError` and thrown by createEngine(). */
export class EngineError extends Error {
  /**
   * @param {string} code "no-backend" | "plate" | "tier" | "checksum" | "png" | "network" | "http" | "oom" |
   *                      "gpu" | "device-lost" | "display" | "option" | "internal"
   * @param {string} message text that can be shown to the user
   * @param {object} [extra] fatal (the picture cannot be shown), tier, file, id. A "tier" or "oom" error about
   *        a tier that could not be loaded also has: reason (the cause in a few words, without addresses),
   *        detail (the cause in full), transient (it may work at another attempt), retryInMs (when the engine
   *        tries again by itself, else null) and showing (the tier that is shown instead, or null).
   */
  constructor(code, message, extra = {}) {
    super(message);
    this.name = "EngineError";
    this.code = code;
    this.fatal = false;
    Object.assign(this, extra);
  }
}

export { CAREFUL_AUTO_PIXELS } from "./manifest.js";

/**
 * Create the engine on a canvas. Resolves when a GPU backend is running and the plate's index and smallest
 * manifest are loaded; tiles keep loading in the background (onProgress / onTierReady). Rejects with an
 * EngineError when no backend or no plate is usable.
 *
 * @param {HTMLCanvasElement} canvas
 * @param {object} [opts]
 * @param {string} [opts.platesUrl="plates/"] directory of index.json, relative to the document
 * @param {string} [opts.tier="auto"] "auto" or a tier name
 * @param {"auto"|"webgpu"|"webgl2"} [opts.backend="auto"]
 * @param {"auto"|boolean|"force"} [opts.hdr="auto"] false: never; "force": ignore the media query (tests)
 * @param {(p: object) => void} [opts.onProgress]
 * @param {(t: object) => void} [opts.onTierReady]
 * @param {(e: EngineError) => void} [opts.onError]
 * @param {(s: object) => void} [opts.onStatus] device loss / restore, decoder mode changes, a tier that is
 *        started or given up ({type: "tier", tier, state: "loading" | "failed" | "choice"}; "choice": the
 *        automatic choice gave up a load with none in its place, or leaves out other tiers than before, see
 *        info.tierLeftOut), and an attempt to load the index or a manifest that is repeated
 *        ({type: "plate", state: "retrying", what: "index"|"manifest", tier, attempt, reason}); the first of
 *        these can arrive before createEngine() has resolved
 * @param {object|Map} [opts.weights] initial weights (default: manifest.defaults)
 * @param {boolean} [opts.autoResize=true] keep the canvas backing store at device-pixel size
 * @param {number} [opts.memoryBudgetMB] GPU memory budget of the automatic tier choice
 * @param {number} [opts.autoTierMaxPixels] the automatic tier choice takes no tier with more plate pixels than
 *        this. Without it the rule for phones and tablets holds (autoTierLimit in manifest.js), and where that
 *        rule is the stricter one it holds with it. 0 or Infinity: no limit at all (tests)
 * @param {string} [opts.autoTierMaxWhy] on what that limit holds, for the tier reason ("... takes no plate
 *        above 4.0 megapixels on <this text>")
 * @param {number} [opts.workers] decode workers (0: decode on the main thread)
 * @param {"auto"|"half"|"png"|"none"} [opts.retain="auto"] what to keep for device-loss recovery
 * @param {"auto"|"rgba32float"|"rgba16float"} [opts.accumFormat="auto"] accumulation target format (tests)
 * @param {object} [opts.decode] extra decode job fields: retries, stallMs, forceFallback (tests)
 * @param {object} [opts.load] how the index and the manifests are fetched, and when a tier that could not be
 *        loaded is tried again: stallMs (give up a transfer that delivers nothing for this long), retries,
 *        tierRetryMs (list of delays, default TIER_RETRY_DELAYS_MS), tileRetryMs (the same for the tiles of
 *        a tier that failed for network reasons, default 3 s, 10 s, 30 s) (tests)
 * @returns {Promise<Engine>}
 */
export async function createEngine(canvas, opts = {}) {
  if (!canvas || typeof canvas.getContext !== "function") {
    throw new EngineError("option", "createEngine needs a canvas element", { fatal: true });
  }
  const engine = new Engine(canvas, opts || {});
  try {
    await engine._start();
  } catch (err) {
    engine.destroy();
    if (err instanceof EngineError) throw err;
    throw new EngineError((err && err.code) || "internal", (err && err.message) || String(err), { fatal: true, cause: err });
  }
  return engine;
}

// -----------------------------------------------------------------------------------------------------------
// helpers

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const area = (t) => t.width * t.height;

/**
 * What a manifest that could not be loaded means for its tier: whether another attempt may work, and the
 * cause in a few words ("network error", "connection stalled", "HTTP 503"; anything else is about the content
 * of the file).
 */
function manifestFailure(err) {
  const transient = isTransientLoadError(err);
  const told = (transient || (err && err.code === "http")) && err.reason;
  return { transient, reason: told ? err.reason : "its manifest is not valid" };
}

function normalizeWeights(input) {
  const out = new Map();
  if (!input || typeof input !== "object") return out;
  const entries = input instanceof Map ? input.entries() : Object.entries(input);
  for (const [id, w] of entries) {
    let r;
    let g;
    let b;
    if (typeof w === "number") {
      r = g = b = w;
    } else if (w && typeof w === "object" && w.length >= 3) {
      r = Number(w[0]);
      g = Number(w[1]);
      b = Number(w[2]);
    } else {
      continue;
    }
    if (!Number.isFinite(r)) r = 0;
    if (!Number.isFinite(g)) g = 0;
    if (!Number.isFinite(b)) b = 0;
    if (r === 0 && g === 0 && b === 0) continue; // missing ids mean 0, so zero entries are simply dropped
    out.set(String(id), [r, g, b]);
  }
  return out;
}

function softwareRenderer(name) {
  return /swiftshader|llvmpipe|softpipe|software|basic render|warp/i.test(name || "");
}

/** True when a hardware accelerated WebGL2 context with float render targets can be created. */
function hardwareWebGL2Available() {
  try {
    const c = document.createElement("canvas");
    c.width = c.height = 1;
    const gl = c.getContext("webgl2", { failIfMajorPerformanceCaveat: true, powerPreference: "high-performance" });
    if (!gl) return false;
    const floatTargets = !!(gl.getExtension("EXT_color_buffer_float") || gl.getExtension("EXT_color_buffer_half_float"));
    const dbg = gl.getExtension("WEBGL_debug_renderer_info");
    const renderer = String(gl.getParameter(dbg ? dbg.UNMASKED_RENDERER_WEBGL : gl.RENDERER) || "");
    const lose = gl.getExtension("WEBGL_lose_context");
    if (lose) lose.loseContext();
    return floatTargets && !softwareRenderer(renderer);
  } catch {
    return false;
  }
}

/**
 * WebGPU is the primary backend, WebGL2 the fallback. With backend "auto" a software WebGPU adapter is
 * passed over when WebGL2 is hardware accelerated. An explicit choice is never replaced.
 */
async function createBackend(canvas, opts) {
  const want = opts.backend === undefined ? "auto" : opts.backend;
  if (want !== "auto" && want !== "webgpu" && want !== "webgl2") {
    throw new EngineError("option", `Unknown backend "${want}" (expected auto, webgpu or webgl2)`, { fatal: true });
  }
  const options = { accumFormat: opts.accumFormat || "auto" };
  let gpuReason = "not tried";
  if (want !== "webgl2") {
    let declined = false;
    try {
      const backend = await createWebGPUBackend(canvas, {
        ...options,
        accept:
          want === "auto"
            ? (info) => {
                declined = !!info.fallback && hardwareWebGL2Available();
                return !declined;
              }
            : undefined,
      });
      let reason = want === "webgpu" ? "webgpu: requested" : "webgpu: primary backend";
      if (backend.adapterInfo.fallback) reason += " (software adapter)";
      return { backend, reason };
    } catch (err) {
      gpuReason = declined
        ? "WebGPU only offers a software adapter here and WebGL2 is hardware accelerated"
        : (err && err.message) || String(err);
      if (want === "webgpu") {
        throw new EngineError("no-backend", `WebGPU was requested but cannot be used: ${gpuReason}`, { fatal: true });
      }
    }
  }
  try {
    const backend = await createWebGL2Backend(canvas, options);
    return { backend, reason: want === "webgl2" ? "webgl2: requested" : `webgl2: ${gpuReason}` };
  } catch (err) {
    const glReason = (err && err.message) || String(err);
    throw new EngineError(
      "no-backend",
      want === "webgl2"
        ? `WebGL2 was requested but cannot be used: ${glReason}`
        : `This browser offers no usable GPU backend. WebGPU: ${gpuReason}. WebGL2: ${glReason}.`,
      { fatal: true },
    );
  }
}

/** A list that also reads as its length in numeric and string contexts (diagnostics print either form). */
class FailureList extends Array {
  static get [Symbol.species]() {
    return Array;
  }
  valueOf() {
    return this.length;
  }
  toString() {
    return String(this.length);
  }
}

/** [x, y] that also has .x and .y. */
function point(x, y) {
  const p = [x, y];
  p.x = x;
  p.y = y;
  return p;
}

// -----------------------------------------------------------------------------------------------------------

class Engine {
  constructor(canvas, opts) {
    this._canvas = canvas;
    this._opts = opts;
    this._destroyed = false;
    this._abort = new AbortController();
    this._backend = null;
    this._backendReason = "";
    this._pool = null;
    this._index = null;
    this._manifests = new Map(); // tier name -> Promise<manifest>
    this._baseTier = null; // smallest usable tier (shown first)
    this._baseManifest = null;
    this._budget = 0;
    this._autoLimit = null; // the rule of the automatic tier choice for phones and tablets (autoTierLimit)
    this._held = null; // name of the tier the canvas asks for, when the automatic choice took a smaller one
    this._heldList = []; // every tier between the target and that one: [{tier, by: "limit" | "budget"}]
    this._deviceLimit = null; // the rule of the device for the automatic choice (autoTierLimit)
    this._ownLimit = { maxPixels: opts.autoTierMaxPixels, why: opts.autoTierMaxWhy }; // what the page asks for

    this._weights = new Map();
    this._weightsSet = false;
    this._emitterIds = null;
    this._unknownIds = new Set();
    this._settings = {
      exposureEV: 0,
      glare: true,
      hdr: !(opts.hdr === false || opts.hdr === "off"),
      headroom: 2,
      display: "auto",
      overrides: {},
    };
    this._hdrForce = opts.hdr === "force";
    this._hdrCanvasOk = false;
    this._canvasKey = null;
    this._mq = { hdr: null, p3: null };

    this._dirty = { weights: true, display: true, view: true };
    this._viewMode = "safe";
    this._strip = false;
    this._raf = 0;
    this._presentedSize = [0, 0];
    this._counters = { frames: 0, accumulations: 0, developments: 0, presents: 0 };

    this._tierSetting = opts.tier === undefined || opts.tier === null ? "auto" : String(opts.tier);
    this._settingNote = ""; // why the setting was replaced (an unknown tier name at start-up)
    this._onScreen = null; // Tier shown (possibly still loading: the first tier appears progressively)
    this._loading = null; // Tier being loaded (the first tier, or an upgrade in the background)
    this._loadingName = null;
    this._startToken = 0;
    this._target = null; // tier info that should end up on screen
    this._wanted = null; // what the setting asked for (before fallbacks)
    this._targetReason = "";
    this._tierReason = "";
    this._broken = new Set(); // tiers that could not be loaded: not asked for until their next attempt is due
    this._why = new Map(); // tier name -> why it could not be used
    this._again = new Map(); // tier name -> time (performance.now()) of its next attempt; transient causes only
    this._rounds = new Map(); // tier name -> failed attempts in a row
    this._reported = new Map(); // tier name -> the cause that was last reported (the same again is not news)
    this._short = new Map(); // tier name -> { reason: the cause in a few words, transient }
    this._againTimer = 0;
    this._ceiling = Infinity; // plate area that turned out not to fit into GPU memory
    const load = opts.load && typeof opts.load === "object" ? opts.load : {};
    const delays = Array.isArray(load.tierRetryMs) ? load.tierRetryMs.map(Number).filter((v) => Number.isFinite(v) && v >= 0) : [];
    this._tierRetryMs = delays.length ? delays : TIER_RETRY_DELAYS_MS;
    this._tileRetryMs = Array.isArray(load.tileRetryMs) ? load.tileRetryMs.map(Number).filter((v) => Number.isFinite(v) && v >= 0) : RETRY_DELAYS_MS;
    this._jsonOptions = {};
    if (load.stallMs !== undefined) this._jsonOptions.stallMs = load.stallMs;
    if (load.retries !== undefined) this._jsonOptions.retries = load.retries;
    this._waiters = [];
    this._retargetTimer = 0;

    this._failures = new FailureList(); // every failed tile
    this._checksumFailures = new FailureList(); // tiles whose checksum did not match
    this._lost = false;
    this._lossCount = 0;
    this._recovering = false;
    this._recoverAgain = false;
    this._fatal = null;

    this._lastProgress = 0;
    this._progressTimer = 0;
    this._listeners = [];
    this._ro = null;
    this._boxTrusted = false; // the ResizeObserver reports usable device-pixel sizes
    this._dprQuery = null;
    this._lastError = null;

    this._hooks = {
      onChange: (tier) => {
        if (tier === this._onScreen) this._weightsChanged();
      },
      onProgress: (tier) => this._emitProgress(tier, false),
      onTileFailed: (tier, failure) => this._tileFailed(tier, failure),
      onTileRecovered: (tier, index) => this._tileRecovered(tier, index),
      onComplete: (tier) => this._tierComplete(tier),
    };
    /** Test and diagnostics hooks; not part of the application contract. */
    this.debug = {
      setViewMode: (mode) => {
        this._viewMode = mode === "native" ? "native" : "safe";
        this._dirty.view = true;
        this.requestRender();
      },
      loseContext: () => this._backend && this._backend.simulateLoss(),
      counters: () => ({ ...this._counters }),
      idle: () => !this._loadingName && !this._recovering && !this._lost,
      resize: (w, h) => this._setCanvasSize(w, h),
      retryFailedTiles: () => this._tiers().reduce((n, t) => n + t.retryFailed(), 0),
    };
  }

  // ---------------------------------------------------------------------------------------------------------
  // start-up

  async _start() {
    const opts = this._opts;
    const dir = String(opts.platesUrl === undefined || opts.platesUrl === null ? "plates/" : opts.platesUrl);
    const baseUrl = new URL(dir.endsWith("/") ? dir : `${dir}/`, document.baseURI).href;
    const indexUrl = new URL("index.json", baseUrl).href;
    // The index downloads while the GPU backend starts.
    const indexPromise = fetchJson(indexUrl, { ...this._jsonOptions, signal: this._abort.signal, what: "plate index", onRetry: this._waiting("index", null) }).then(
      (obj) => validateIndex(obj, indexUrl),
    );
    indexPromise.catch(() => {});

    const { backend, reason } = await createBackend(this._canvas, opts);
    if (this._destroyed) {
      backend.destroy();
      throw new EngineError("internal", "engine destroyed during start-up");
    }
    this._backend = backend;
    this._backendReason = reason;
    backend.onLost = (info) => this._onLost(info);
    backend.onRestorable = () => this._recover();
    backend.onError = (info) => this._onBackendError(info);

    this._pool = new DecodePool({
      size: opts.workers,
      onStatus: (s) => this._status({ type: "decoder", ...s }),
    });

    try {
      this._index = await indexPromise;
    } catch (err) {
      throw new EngineError((err && err.code) || "plate", (err && err.message) || String(err), { fatal: true });
    }
    if (this._tierSetting !== "auto" && !this._index.tiers.some((t) => t.tier === this._tierSetting)) {
      // e.g. a stored setting from another plate: choose automatically instead, and say so
      this._settingNote = `${this._unknownTier(this._tierSetting)}; `;
      this._error(new EngineError("option", `Tier setting ignored: ${this._unknownTier(this._tierSetting)}. Choosing automatically.`));
      this._tierSetting = "auto";
    }
    const nav = typeof navigator !== "undefined" ? navigator : null;
    let coarsePointer = false; // the main pointer is a finger: a phone or a tablet, whatever it calls itself
    try {
      coarsePointer = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches === true;
    } catch {
      coarsePointer = false;
    }
    const device = { deviceMemory: nav ? nav.deviceMemory : undefined, mobile: isMobileDevice(nav, { coarsePointer }) };
    this._budget = memoryBudgetBytes({ overrideMB: opts.memoryBudgetMB, ...device });
    this._deviceLimit = autoTierLimit(device);
    this._autoLimit = this._limitNow();

    // The smallest tier that fits the GPU and whose manifest loads is the one shown first.
    const maxTex = backend.limits.maxTextureSize || 4096;
    const usable = this._index.tiers.filter((t) => Math.max(t.width, t.height) <= maxTex);
    if (!usable.length) {
      const s = this._index.tiers[0];
      throw new EngineError(
        "plate",
        `No plate tier fits this GPU (maximum texture size ${maxTex}, smallest plate ${s.width} x ${s.height})`,
        { fatal: true },
      );
    }
    // A tier that the automatic choice must not take on this device is not shown first either, when the
    // smaller ones cannot be had: that would be the very load the limit is there to prevent, and the choice
    // never steps down again. The setting may name it, and the smallest tier there is is always allowed.
    const limit = this._autoLimit;
    const first = usable.filter((t, i) => i === 0 || !limit || area(t) <= limit.maxPixels || t.tier === this._tierSetting);
    const problems = [];
    for (const t of first) {
      try {
        this._baseManifest = await this._manifest(t);
        this._baseTier = t;
        break;
      } catch (err) {
        const why = (err && err.message) || String(err);
        const kind = manifestFailure(err);
        problems.push(why);
        this._broken.add(t.tier);
        this._why.set(t.tier, why);
        this._short.set(t.tier, kind);
        // What may pass is tried again later, like any tier that could not be loaded (see _tierUnusable).
        if (kind.transient) {
          this._rounds.set(t.tier, 1);
          this._again.set(t.tier, performance.now() + this._tierRetryMs[0]);
        }
      }
    }
    if (!this._baseTier) {
      const spared = usable.filter((t) => !first.includes(t)).map((t) => t.tier);
      const note = spared.length
        ? ` (${spared.join(", ")} was not tried: no plate above ${(limit.maxPixels / 1e6).toFixed(1)} megapixels is loaded unasked on ${limit.why}.)`
        : "";
      throw new EngineError("plate", `No plate could be loaded. ${problems.join(" ")}${note}`, { fatal: true });
    }
    this._armAgain();
    if (this._destroyed) throw new EngineError("internal", "engine destroyed during start-up");

    if (!this._weightsSet) this._weights = normalizeWeights(opts.weights || this._baseManifest.defaults);

    this._watchMedia();
    if (backend.kind === "webgpu") {
      // Find out once whether this canvas accepts the HDR configuration (it is switched on by _syncCanvas).
      this._hdrCanvasOk = !!backend.configureCanvas({ hdr: true, colorSpace: "display-p3" }).hdr;
    }
    this._syncCanvas();
    this._observeCanvas();
    this._retarget();
  }

  _manifest(info) {
    let p = this._manifests.get(info.tier);
    if (!p) {
      p = fetchJson(info.url, { ...this._jsonOptions, signal: this._abort.signal, what: `${info.tier} plate manifest`, onRetry: this._waiting("manifest", info.tier) }).then((obj) => {
        const m = validateManifest(obj, info.url);
        // The manifest is authoritative for the size; the index only helps to choose before it is loaded.
        info.width = m.width;
        info.height = m.height;
        return m;
      });
      this._manifests.set(info.tier, p);
      p.catch(() => {
        if (this._manifests.get(info.tier) === p) this._manifests.delete(info.tier); // allow another attempt
      });
    }
    return p;
  }

  // ---------------------------------------------------------------------------------------------------------
  // callbacks to the application

  _call(name, arg) {
    const fn = this._opts[name];
    if (typeof fn !== "function") return;
    try {
      fn(arg);
    } catch (err) {
      console.error(`engine: ${name} callback threw`, err);
    }
  }

  _error(err) {
    this._lastError = err;
    if (err.fatal) this._fatal = err;
    if (typeof this._opts.onError === "function") this._call("onError", err);
    else console.error(`engine: ${err.message}`);
  }

  _status(s) {
    this._call("onStatus", s);
  }

  /**
   * For fetchJson: an attempt to load the index or a manifest failed and the next one follows. Reported as
   * a status, not as an error: nothing is lost yet, but whoever shows "Loading" can say why it takes long.
   */
  _waiting(what, tier) {
    return (err, attempt) => {
      if (this._destroyed) return;
      this._status({ type: "plate", state: "retrying", what, tier, attempt, reason: (err && err.reason) || "network error" });
    };
  }

  _guard(promise) {
    promise.catch((err) => {
      if (this._destroyed) return;
      this._error(new EngineError("internal", `Internal engine error: ${(err && err.message) || err}`, { cause: err }));
    });
  }

  // ---------------------------------------------------------------------------------------------------------
  // canvas size, colour space, media queries

  _observeCanvas() {
    if (this._opts.autoResize === false) return;
    const c = this._canvas;
    this._boxTrusted = false;
    this._measure();
    if (typeof ResizeObserver === "function") {
      this._ro = new ResizeObserver((entries) => this._onResize(entries));
      try {
        this._ro.observe(c, { box: "device-pixel-content-box" }); // exact device pixels, also after zooming
      } catch {
        this._ro.observe(c); // content box in CSS pixels; device pixels are estimated from devicePixelRatio
      }
    }
    // Where the observer does not report device pixels (or cannot be trusted, see _onResize) these two cover
    // what it misses: window resizes without an observer, and a change of the device pixel ratio alone.
    this._listen(window, "resize", () => {
      if (!this._boxTrusted) this._measure();
    });
    this._watchDpr();
  }

  _watchDpr() {
    if (typeof matchMedia !== "function") return;
    const arm = () => {
      if (this._destroyed) return;
      const q = matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      const onChange = () => {
        q.removeEventListener("change", onChange);
        if (!this._boxTrusted) this._measure();
        arm();
      };
      q.addEventListener("change", onChange);
      this._dprQuery = { q, onChange };
    };
    try {
      arm();
    } catch {
      /* resolution media queries are optional */
    }
  }

  /** Backing-store size from the layout box: CSS size times devicePixelRatio (may be off by a pixel). */
  _measure() {
    if (this._destroyed) return;
    const r = this._canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    if (r.width > 0 && r.height > 0) this._setCanvasSize(Math.round(r.width * dpr), Math.round(r.height * dpr));
  }

  _onResize(entries) {
    if (this._destroyed) return;
    const e = entries[entries.length - 1];
    const box = e && e.devicePixelContentBoxSize && e.devicePixelContentBoxSize[0];
    const rect = e && e.contentRect;
    if (!box || !rect || !(rect.width > 0 && rect.height > 0)) {
      this._boxTrusted = false;
      this._measure();
      return;
    }
    // inlineSize is the width except in vertical writing modes
    const css = e.contentBoxSize && e.contentBoxSize[0];
    const vertical = !!css && Math.abs(css.inlineSize - rect.width) > 0.5 && Math.abs(css.inlineSize - rect.height) <= 0.5;
    let w = vertical ? box.blockSize : box.inlineSize;
    let h = vertical ? box.inlineSize : box.blockSize;
    // The device-pixel box is exact on real screens and then agrees with CSS size x devicePixelRatio to within
    // rounding. Under device emulation (DevTools device mode, test drivers) Chromium reports it without the
    // emulated scale factor although the page is rasterised with it: use the product there, or the picture
    // would be rendered at a fraction of the resolution and stretched.
    const dpr = window.devicePixelRatio || 1;
    const ew = rect.width * dpr;
    const eh = rect.height * dpr;
    this._boxTrusted = Math.abs(w - ew) <= 2 && Math.abs(h - eh) <= 2;
    if (!this._boxTrusted) {
      w = Math.round(ew);
      h = Math.round(eh);
    }
    this._setCanvasSize(w, h);
  }

  _setCanvasSize(w, h) {
    const c = this._canvas;
    const max = Math.min((this._backend && this._backend.limits.maxTextureSize) || 4096, 8192);
    w = Math.max(1, Math.round(w));
    h = Math.max(1, Math.round(h));
    if (w > max || h > max) {
      const k = Math.min(max / w, max / h); // CSS stretches the canvas the rest of the way
      w = Math.max(1, Math.floor(w * k));
      h = Math.max(1, Math.floor(h * k));
    }
    if (c.width === w && c.height === h) return false;
    c.width = w;
    c.height = h;
    this._dirty.view = true;
    // Resizing clears the canvas: draw in the same frame (ResizeObserver runs before paint).
    this.render();
    this._scheduleRetarget();
    return true;
  }

  _listen(target, type, fn) {
    target.addEventListener(type, fn);
    this._listeners.push(() => target.removeEventListener(type, fn));
  }

  _watchMedia() {
    if (typeof matchMedia !== "function") return;
    const watch = (key, query) => {
      try {
        const q = matchMedia(query);
        this._mq[key] = q;
        this._listen(q, "change", () => {
          this._syncCanvas();
          this.requestRender();
        });
      } catch {
        this._mq[key] = null;
      }
    };
    watch("hdr", "(dynamic-range: high)");
    watch("p3", "(color-gamut: p3)");
    this._listen(document, "visibilitychange", () => {
      if (document.visibilityState === "visible") {
        this._dirty.view = true; // some browsers drop the canvas contents of hidden tabs
        this.requestRender();
      }
    });
    this._listen(window, "online", () => {
      for (const t of this._tiers()) t.retryFailed();
      this._tryAgain(true); // tiers that are waiting for their next attempt: the network is back, so now
    });
  }

  _media() {
    return { hdr: !!(this._mq.hdr && this._mq.hdr.matches), p3: !!(this._mq.p3 && this._mq.p3.matches) };
  }

  _hdrAvailable() {
    return this._backend.kind === "webgpu" && this._hdrCanvasOk && (this._media().hdr || this._hdrForce);
  }

  /** Configure the canvas for the current settings (HDR, colour space); no-op when nothing changed. */
  _syncCanvas() {
    const b = this._backend;
    if (!b || b.lost) return;
    const s = this._settings;
    const wantHdr = this._hdrAvailable() && s.hdr;
    const wantP3 = wantHdr || s.display === "p3" || (s.display === "auto" && this._media().p3);
    const key = `${wantHdr}|${wantP3}`;
    if (key === this._canvasKey) return;
    this._canvasKey = key;
    b.configureCanvas({ hdr: wantHdr, colorSpace: wantP3 ? "display-p3" : "srgb" });
    this._dirty.display = true;
    this._dirty.view = true;
  }

  // ---------------------------------------------------------------------------------------------------------
  // memory estimate (README: "Memory estimate")

  /**
   * GPU bytes needed while `info` is brought on screen: itself, the tier it replaces and the canvas
   * (tierEstimateBytes in manifest.js), for the render targets of this backend and the glare that is set.
   */
  _estimateBytes(info) {
    const c = this._canvas;
    const base = this._baseManifest;
    let glare = [];
    if (this._settings.glare) {
      try {
        glare = resolveDisplay(base.display, this._settings.overrides).glare;
      } catch {
        glare = [];
      }
    }
    return tierEstimateBytes(info, {
      base,
      accumFormat: this._backend.accumFormat,
      dlFormat: this._backend.dlFormat,
      glare,
      shown: this._onScreen ? this._onScreen.info : this._baseTier,
      canvasW: c.width,
      canvasH: c.height,
      hdrCanvas: !!this._backend.canvasConfig.hdr,
    });
  }

  _retention(manifest) {
    const r = this._opts.retain;
    if (r === "half" || r === "png" || r === "none") return r;
    let texels = 0;
    for (const t of manifest.tiles) texels += t.size[0] * t.size[1];
    const budget = Math.min(256 * MB, this._budget / 4);
    if (texels * 8 <= budget) return "half";
    if (manifest.bytes > 0 && manifest.bytes <= budget) return "png";
    return "none";
  }

  // ---------------------------------------------------------------------------------------------------------
  // tiers

  _tiers() {
    const out = [];
    if (this._onScreen) out.push(this._onScreen);
    if (this._loading && this._loading !== this._onScreen) out.push(this._loading);
    return out;
  }

  /**
   * The limit of the automatic choice as it stands: the rule of the device, and what the page asks for (the
   * option autoTierMaxPixels, setAutoTierMax()). The stricter of the two holds; 0 or Infinity from the page
   * switch both off.
   */
  _limitNow() {
    const own = this._ownLimit.maxPixels;
    if (own === 0 || own === Infinity) return null;
    const device = this._deviceLimit;
    if (typeof own === "number" && own > 0 && !(device && device.maxPixels <= own)) {
      const why = typeof this._ownLimit.why === "string" && this._ownLimit.why ? this._ownLimit.why : "this page (option autoTierMaxPixels)";
      return { maxPixels: own, why };
    }
    return device;
  }

  /**
   * Change what the page asks of the automatic choice after the start: the same two values as the options
   * autoTierMaxPixels and autoTierMaxWhy (undefined: nothing of its own, the rule of the device alone). The
   * choice is made again at once; a tier that is on screen stays.
   */
  setAutoTierMax(maxPixels, why) {
    this._ownLimit = { maxPixels, why };
    if (this._destroyed || !this._baseTier) return;
    this._autoLimit = this._limitNow();
    this._retarget();
  }

  _scheduleRetarget() {
    if (this._tierSetting !== "auto" || !this._baseTier) return;
    clearTimeout(this._retargetTimer);
    this._retargetTimer = setTimeout(() => this._retarget(), 300);
  }

  /** Decide which tier should be on screen and start whatever loading that needs. */
  _retarget() {
    if (this._destroyed || !this._baseTier) return;
    clearTimeout(this._retargetTimer);
    const c = this._canvas;
    const bm = this._baseManifest;
    const auto = this._tierSetting === "auto";
    let tiers = this._index.tiers;
    if (auto) {
      tiers = tiers.filter((t) => t.tier === this._baseTier.tier || (!this._broken.has(t.tier) && area(t) < this._ceiling));
    }
    let pick;
    try {
      pick = chooseTier(tiers, {
        request: this._tierSetting,
        canvasW: c.width,
        canvasH: c.height,
        safeFraction: [bm.safe_rect[2] / bm.width, bm.safe_rect[3] / bm.height],
        estimateBytes: (t) => this._estimateBytes(t),
        budgetBytes: this._budget,
        limit: this._autoLimit,
        maxTextureSize: this._backend.limits.maxTextureSize || 4096,
      });
    } catch (err) {
      pick = { tier: this._baseTier, reason: (err && err.message) || String(err), held: null };
    }
    let { tier, reason } = pick;
    reason = this._settingNote + reason;
    this._wanted = tier;
    const on = this._onScreen;
    const wasLoading = this._loadingName;
    const wasHeld = this._heldKey();
    // A tier that could not be loaded is not asked for again before its next attempt is due: the picture
    // stays as it is. The reason goes on saying what was asked for ("setting 2k"), and _reason() adds why
    // that is not what is shown. setTier() and the retry timer make the tier due.
    // (Tiers smaller than the first usable one are of this kind from the start: their manifest failed. The
    // first usable one can become one later, when it is asked for by name while a larger tier is shown and
    // one of its files turns out to be damaged. With nothing on screen it is shown all the same: it is what
    // there is, and a tier that is shown first appears with whatever it has.)
    if (this._broken.has(tier.tier)) tier = on ? on.info : this._baseTier;
    // Automatic choice never steps down from a tier that is already on screen (a smaller window does not
    // need fewer pixels badly enough to reload).
    if (auto && on && area(tier) < area(on.info)) {
      tier = on.info;
      reason = this._tierReason || reason;
      this._wanted = tier;
    }
    // What the canvas asks for and the automatic choice left out, unless what is shown is as large anyway.
    const held = auto && pick.held ? this._index.tiers.find((t) => t.tier === pick.held) : null;
    this._held = held && area(held) > area(tier) ? held.tier : null;
    this._heldList = [];
    if (this._held) {
      for (const left of pick.leftOut || []) {
        const t = this._index.tiers.find((x) => x.tier === left.tier);
        if (t && area(t) > area(tier)) this._heldList.push({ tier: left.tier, by: left.by });
      }
    }
    this._target = tier;
    this._targetReason = reason;
    if (!on) this._tierReason = reason;
    this._advance();
    // A load that starts reports itself ("loading"). What nothing else reports: a load that this choice gave
    // up with none in its place (the canvas no longer asks for the tier), and another answer to what is left
    // out. The application keeps what it shows and stores about the tier in step with these.
    const started = !!this._loadingName && this._loadingName !== wasLoading;
    const droppedAlone = !!wasLoading && !this._loadingName;
    if (on && !started && (droppedAlone || this._heldKey() !== wasHeld)) {
      this._status({ type: "tier", tier: tier.tier, state: "choice" });
    }
  }

  _heldKey() {
    return this._heldList.map((x) => `${x.tier}:${x.by}`).join(",");
  }

  /** Why tiers are left out at the moment, for the reason that the diagnostics show. */
  _leftOut() {
    if (!this._broken.size || !this._index) return "";
    const parts = [];
    for (const t of this._index.tiers) {
      if (!this._broken.has(t.tier)) continue;
      const why = this._why.get(t.tier);
      parts.push(`${t.tier} could not be used${why ? ` (${why})` : ""}${this._again.has(t.tier) ? ", it will be tried again" : ""}`);
    }
    return parts.join("; ");
  }

  /** The reason for the tier on screen, with what is known about tiers that could not be used. */
  _reason() {
    const left = this._leftOut();
    return left ? `${this._tierReason}; ${left}` : this._tierReason;
  }

  /** (Re)start the timer for the earliest tier that waits for another attempt. */
  _armAgain() {
    clearTimeout(this._againTimer);
    this._againTimer = 0;
    if (this._destroyed || !this._again.size) return;
    let at = Infinity;
    for (const v of this._again.values()) at = Math.min(at, v);
    this._againTimer = setTimeout(() => this._tryAgain(false), Math.max(0, at - performance.now()));
  }

  /**
   * Tiers whose next attempt is due (all that wait, when `all`: the network just came back) may be asked for
   * again. Whether one of them is then loaded is the ordinary choice of _retarget().
   */
  _tryAgain(all) {
    if (this._destroyed || !this._baseTier) return;
    const now = performance.now();
    // Another tier is on its way to the screen (the next best one, usually): let it arrive first. Dropping it
    // for an attempt that may fail again would leave the picture where it is for longer.
    const busy = !all && !!this._loadingName && !!this._onScreen && this._loading !== this._onScreen;
    let due = 0;
    for (const [name, at] of Array.from(this._again)) {
      if (!all && at > now + 4) continue;
      if (busy) {
        this._again.set(name, now + 1000);
        continue;
      }
      this._again.delete(name);
      this._broken.delete(name);
      due++;
    }
    this._armAgain();
    if (due) this._retarget();
  }

  _advance() {
    if (this._destroyed || !this._target) return;
    const target = this._target;
    const on = this._onScreen;
    if (on && on.name === target.tier) {
      if (this._loading && this._loading !== on) this._dropLoading();
      else if (this._loadingName && !this._loading) this._cancelStart();
      this._tierReason = this._targetReason;
      this._resolveWaiters();
      return;
    }
    if (this._loadingName) {
      // Already on its way, or the first tier is still coming in (it is shown first in any case).
      if (this._loadingName === target.tier || !on || this._loading === on) return;
      if (this._loading) this._dropLoading();
      else this._cancelStart();
    }
    if (!on) this._guard(this._startTier(this._baseTier, true));
    else this._guard(this._startTier(target, false));
  }

  _cancelStart() {
    this._startToken++;
    this._loadingName = null;
  }

  _dropLoading() {
    const t = this._loading;
    this._loading = null;
    this._loadingName = null;
    if (t && t !== this._onScreen) t.destroy();
  }

  async _startTier(info, show) {
    const token = ++this._startToken;
    this._loadingName = info.tier;
    // Until the manifest is there, there is nothing to count: the application learns that a tier is on its
    // way from this note (and from info.loading), and from the progress reports afterwards.
    if (!show) this._status({ type: "tier", tier: info.tier, state: "loading" });
    let manifest;
    try {
      manifest = await this._manifest(info);
    } catch (err) {
      if (token !== this._startToken || this._destroyed) return;
      this._loadingName = null;
      this._tierUnusable(info, (err && err.message) || String(err), manifestFailure(err));
      return;
    }
    if (token !== this._startToken || this._destroyed) return;
    const tier = new Tier({
      info,
      manifest,
      backend: this._backend,
      pool: this._pool,
      retain: this._retention(manifest),
      isLit: (e) => this._weights.has(manifest.emitters[e].id),
      hooks: this._hooks,
      job: this._opts.decode,
    });
    this._loading = tier;
    if (show) {
      this._onScreen = tier;
      this._tierReason = this._targetReason;
      this._dirty.weights = this._dirty.display = this._dirty.view = true;
    }
    if (this._lost) tier.pause(); // rebuild() starts it once the GPU is back
    tier.start();
    this._emitProgress(tier, true);
  }

  /**
   * A tier that was meant to replace the one on screen could not be loaded.
   *
   * What happens next depends on why. A cause that may pass (`o.transient`: the network, a stalled
   * connection, a server error) gets another attempt later, by _tryAgain(): after 30 s, 2 min, then every
   * 10 min, and when the browser reports that the network is back. Anything else (damaged files, a manifest
   * that is not one, not enough memory: `o.oom`) is not tried again by itself. Either way the picture goes on
   * with the best tier that can be had: with the automatic choice that is the next best one, with a tier
   * chosen by name the picture stays as it is. setTier() tries at once, whatever the cause was.
   *
   * @param {object} info the tier of the index
   * @param {string} why the cause in full (for the diagnostics; may contain an address)
   * @param {{oom?: boolean, transient?: boolean, reason?: string}} [o] reason: the cause in a few words
   */
  _tierUnusable(info, why, o = {}) {
    const oom = !!o.oom;
    const transient = !oom && !!o.transient;
    const short = o.reason || why;
    this._broken.add(info.tier);
    this._why.set(info.tier, why);
    this._short.set(info.tier, { reason: short, transient });
    if (oom) this._ceiling = Math.min(this._ceiling, area(info));
    let retryInMs = null;
    if (transient) {
      const round = this._rounds.get(info.tier) || 0;
      this._rounds.set(info.tier, round + 1);
      retryInMs = this._tierRetryMs[Math.min(round, this._tierRetryMs.length - 1)];
      this._again.set(info.tier, performance.now() + retryInMs);
    } else {
      this._again.delete(info.tier);
    }
    this._armAgain();
    const on = this._onScreen;
    // The next best tier at once (automatic choice), or the picture as it is (a tier chosen by name).
    if (on) this._retarget();
    const showing = on ? (this._target ? this._target.tier : on.name) : null;
    // An attempt of the engine's own that failed the way the last one did is not news (setTier() makes it
    // news again: somebody asked).
    const repeat = !!on && this._reported.get(info.tier) === short;
    this._reported.set(info.tier, short);
    if (!repeat) {
      const next = !on ? "" : showing === on.name ? ` Staying on ${on.name}.` : ` Using ${showing}.`;
      const later = retryInMs === null ? "" : ` It will be tried again in ${Math.round(retryInMs / 1000)} s.`;
      this._error(
        new EngineError(oom ? "oom" : "tier", `The ${info.tier} plate could not be used: ${why}.${next}${later}`, {
          tier: info.tier,
          fatal: !on,
          reason: short,
          detail: why,
          transient,
          retryInMs,
          showing,
        }),
      );
    }
    // (reported or not: the attempt is over, and whoever shows a loading indicator has to look again)
    this._status({ type: "tier", tier: info.tier, state: "failed", transient, retryInMs });
    if (on) this._resolveWaiters();
  }

  /** Drop what the diagnostics lists hold about one tile. */
  _forgetFailure(tierName, file) {
    for (const list of [this._failures, this._checksumFailures]) {
      for (let i = list.length - 1; i >= 0; i--) if (list[i].tier === tierName && list[i].file === file) list.splice(i, 1);
    }
  }

  /** A tile that had failed arrived after all (a retry): it no longer counts as a failure. */
  _tileRecovered(tier, index) {
    this._forgetFailure(tier.name, tier.manifest.tiles[index].file);
  }

  _tileFailed(tier, f) {
    // one entry per tile: its latest failure
    this._forgetFailure(f.tier, f.file);
    this._failures.push(f);
    if (this._failures.length > 200) this._failures.shift();
    if (f.code === "checksum") {
      this._checksumFailures.push({ tier: f.tier, file: f.file, id: f.id, expected: f.expected, got: f.got, message: f.message });
      if (this._checksumFailures.length > 200) this._checksumFailures.shift();
    }
    if (f.repeat) return; // a retry that failed the same way: already reported
    const what =
      f.code === "checksum"
        ? "is damaged (checksum mismatch)"
        : f.code === "png"
          ? `is not a valid plate tile (${f.message})`
          : f.code === "oom"
            ? "does not fit into GPU memory"
            : `could not be loaded (${f.message})`;
    // (A tier that is still on its way to the screen is not the picture: if it cannot be completed, it is
    // not shown at all, and that is reported for the tier as a whole.)
    const shown = tier === this._onScreen;
    this._error(
      new EngineError(f.code, `Tile ${f.file} of the ${tier.name} plate ${what}.${shown ? " The picture is shown without it." : ""}`, {
        tier: tier.name,
        file: f.file,
        id: f.id,
        shown,
      }),
    );
    if (f.code === "oom" && tier !== this._onScreen && tier === this._loading) {
      this._dropLoading();
      this._tierUnusable(tier.info, "not enough GPU memory", { oom: true });
    }
  }

  _tierComplete(tier) {
    if (this._destroyed || tier.destroyed) return;
    this._emitProgress(tier, true);
    // Network failures get a few more chances, spaced out.
    const transient = tier.transientFailures().length;
    const quick = this._tileRetryMs;
    const retrying = transient > 0 && tier.retryRound < quick.length;
    if (retrying) {
      tier.scheduleRetry(quick[tier.retryRound]);
    } else if (transient > 0 && tier === this._onScreen) {
      // The tier on screen is the picture: what it lacks is asked for again for as long as the page lives,
      // at the long intervals of a tier that could not be loaded (and at once when the network is back).
      const slow = this._tierRetryMs;
      tier.scheduleRetry(slow[Math.min(tier.retryRound - quick.length, slow.length - 1)]);
    }
    if (tier === this._onScreen) {
      if (this._loading === tier) {
        this._loading = null;
        this._loadingName = null;
      }
      if (!tier.announced) {
        tier.announced = true;
        this._emitTierReady(tier);
      }
      this._resolveWaiters();
      this._advance();
      return;
    }
    if (tier !== this._loading) return;
    // An upgrade replaces the picture only when it is complete: never trade a whole picture for a partial one.
    if (retrying) return;
    if (tier.failures.length) {
      const n = tier.failures.length;
      // Tried again later only when every failure is of the kind that may pass: a damaged or missing file
      // stays damaged or missing.
      const transientOnly = tier.failures.every((f) => f.transient);
      const total = tier.tiles.length;
      this._dropLoading();
      this._tierUnusable(tier.info, `${n} of its tiles failed to load`, {
        transient: transientOnly,
        reason: `${n} of its ${total} tiles could not be loaded`,
      });
      return;
    }
    this._guard(this._swap(tier));
  }

  /** Atomic swap: the next presented frame comes entirely from the new tier; then the old one is freed. */
  async _swap(tier) {
    try {
      await this._backend.prepare(tier.handle);
    } catch (err) {
      if (this._destroyed || tier.destroyed) return;
      if (err && err.code === "lost") return; // recovery rebuilds the tier and completes it again
      if (tier === this._loading) this._dropLoading();
      const oom = !!err && err.code === "oom";
      this._tierUnusable(tier.info, oom ? "not enough GPU memory" : (err && err.message) || String(err), { oom, reason: oom ? "not enough GPU memory" : "the GPU could not take it" });
      return;
    }
    if (this._destroyed || tier.destroyed || tier !== this._loading || !tier.complete) return;
    const old = this._onScreen;
    this._onScreen = tier;
    this._loading = null;
    this._loadingName = null;
    this._tierReason = this._targetReason;
    this._forgive(tier.name);
    tier.weightsValid = false;
    this._dirty.weights = this._dirty.display = this._dirty.view = true;
    this.render();
    if (old) old.destroy();
    tier.announced = true;
    this._emitTierReady(tier);
    this._resolveWaiters();
    this._advance();
  }

  /** A tier arrived whole: whatever went wrong with it before is over. */
  _forgive(name) {
    this._broken.delete(name);
    this._why.delete(name);
    this._short.delete(name);
    this._rounds.delete(name);
    this._reported.delete(name);
    if (this._again.delete(name)) this._armAgain();
  }

  _resolveWaiters() {
    if (!this._waiters.length) return;
    const on = this._onScreen;
    if (!on || !on.complete || this._loadingName || on.name !== this._target.tier) return;
    const result = {
      tier: on.name,
      ok: !this._wanted || on.name === this._wanted.tier,
      reason: this._reason(),
    };
    for (const resolve of this._waiters.splice(0)) resolve(result);
  }

  _progressInfo(tier) {
    const loaded = tier.loadedBytes;
    const total = tier.totalBytes;
    const on = this._onScreen;
    return {
      tier: tier.name,
      target: this._target ? this._target.tier : tier.name,
      onScreen: on ? on.name : null,
      loaded,
      total,
      bytesLoaded: loaded,
      bytesTotal: total,
      fraction: total ? Math.min(1, loaded / total) : 1,
      tilesDone: tier.settledTiles,
      tilesTotal: tier.tiles.length,
      emittersReady: tier.readyEmitters,
      emittersTotal: tier.emitterReady.length,
      waitingLit: tier.pendingLitEmitters(),
      failed: tier.failures.length,
      done: tier.complete,
      final: tier.complete && !!this._target && tier.name === this._target.tier,
      background: tier !== on,
    };
  }

  /** The shape of _progressInfo() for a tier of which nothing is known yet but its name. */
  _pendingInfo(name) {
    const on = this._onScreen;
    return {
      tier: name,
      target: this._target ? this._target.tier : name,
      onScreen: on ? on.name : null,
      loaded: 0,
      total: 0,
      bytesLoaded: 0,
      bytesTotal: 0,
      tilesDone: 0,
      tilesTotal: 0,
      emittersReady: 0,
      emittersTotal: 0,
      waitingLit: 0,
      failed: 0,
      done: false,
      final: false,
      background: true,
      pending: true, // no fraction: the size of the tier is in its manifest
    };
  }

  _emitProgress(tier, force) {
    if (typeof this._opts.onProgress !== "function" || this._destroyed) return;
    if (tier !== this._loading && tier !== this._onScreen) return;
    const t = performance.now();
    if (!force && t - this._lastProgress < 80) {
      if (!this._progressTimer) {
        this._progressTimer = setTimeout(() => {
          this._progressTimer = 0;
          const cur = this._loading || this._onScreen;
          if (cur) this._emitProgress(cur, true);
        }, 80);
      }
      return;
    }
    this._lastProgress = t;
    this._call("onProgress", this._progressInfo(tier));
  }

  _emitTierReady(tier) {
    this._call("onTierReady", {
      tier: tier.name,
      width: tier.width,
      height: tier.height,
      final: !!this._target && tier.name === this._target.tier,
      target: this._target ? this._target.tier : tier.name,
      reason: this._reason(),
      failed: tier.failures.length,
      loadMs: tier.stats.loadMs,
      decodeMs: tier.stats.decodeMs,
    });
  }

  // ---------------------------------------------------------------------------------------------------------
  // device / context loss

  _onLost(info) {
    if (this._destroyed) return;
    this._lost = true;
    this._lossCount++;
    for (const t of this._tiers()) t.pause();
    this._status({ type: "lost", backend: this._backend.kind, reason: info.reason, message: info.message });
  }

  _recover() {
    if (this._destroyed) return;
    if (this._recovering) {
      this._recoverAgain = true;
      return;
    }
    this._recovering = true;
    this._guard(
      this._recoverLoop().finally(() => {
        this._recovering = false;
        if (this._recoverAgain && !this._destroyed) {
          this._recoverAgain = false;
          if (this._lost) this._recover();
        }
      }),
    );
  }

  async _recoverLoop() {
    let lastMessage = "";
    for (let attempt = 0; attempt < RESTORE_ATTEMPTS; attempt++) {
      if (this._destroyed) return;
      if (attempt) await sleep(Math.min(4000, 200 * 2 ** attempt));
      if (this._destroyed) return;
      try {
        await this._backend.restore();
        this._canvasKey = null;
        this._syncCanvas();
        // Everything that was on the GPU comes back from the decoded data (kept, or fetched again).
        for (const t of this._tiers()) await t.rebuild();
        if (this._backend.lost) throw new Error("lost again during recovery");
      } catch (err) {
        lastMessage = (err && err.message) || String(err);
        continue;
      }
      this._lost = false;
      this._fatal = null;
      this._dirty.weights = this._dirty.display = this._dirty.view = true;
      for (const t of this._tiers()) t.weightsValid = false;
      this.render();
      this._status({ type: "restored", backend: this._backend.kind, losses: this._lossCount });
      return;
    }
    if (this._destroyed) return;
    // Give up for now; a later "restorable" signal (WebGL context restored) starts another round.
    const err = new EngineError("device-lost", `The graphics device was lost and could not be restored (${lastMessage}). Reload the page.`, {
      fatal: true,
    });
    this._error(err);
    // Nobody should wait for a tier that cannot arrive.
    const on = this._onScreen;
    for (const resolve of this._waiters.splice(0)) resolve({ tier: on ? on.name : null, ok: false, reason: err.message });
  }

  _onBackendError(info) {
    if (this._destroyed) return;
    const on = this._onScreen;
    if (info.code === "oom") {
      // Render targets of the tier on screen did not fit: step down when there is something smaller.
      this._error(new EngineError("oom", `The GPU ran out of memory: ${info.message}.`, { tier: on ? on.name : undefined }));
      if (on && area(on.info) > area(this._baseTier)) {
        // Free the tier first, then start over from the smallest one: loading next to a tier that already
        // exhausted the memory would fail the same way.
        this._ceiling = Math.min(this._ceiling, area(on.info));
        this._broken.add(on.name);
        this._why.set(on.name, "not enough GPU memory");
        this._short.set(on.name, { reason: "not enough GPU memory", transient: false });
        this._again.delete(on.name);
        this._armAgain();
        this._tierSetting = "auto";
        const smaller =
          this._index.tiers.filter((t) => area(t) < area(on.info) && area(t) >= area(this._baseTier) && !this._broken.has(t.tier)).pop() ||
          this._baseTier;
        if (this._loading && this._loading !== on) this._dropLoading();
        else this._cancelStart();
        on.destroy();
        this._onScreen = null;
        this._loading = null;
        this._target = smaller;
        this._wanted = smaller;
        this._targetReason = `out of GPU memory on ${on.name}; using ${smaller.tier}`;
        this._advance();
      }
      return;
    }
    this._error(new EngineError("gpu", `GPU error: ${info.message}`));
  }

  // ---------------------------------------------------------------------------------------------------------
  // public: weights, display, tier

  /**
   * Set every emitter weight. Missing ids mean 0.
   * @param {Object<string, number|number[]>|Map<string, number|number[]>} weights id -> number | [r, g, b]
   */
  setWeights(weights) {
    this._weights = normalizeWeights(weights);
    this._weightsSet = true;
    const m = this._baseManifest;
    if (m && this._unknownIds.size < 16) {
      if (!this._emitterIds) this._emitterIds = new Set(m.emitters.map((e) => e.id));
      for (const id of this._weights.keys()) {
        if (!this._emitterIds.has(id) && this._unknownIds.size < 16) this._unknownIds.add(id);
      }
    }
    this._weightsChanged();
    // The load order follows what is lit: wake a loader that may now have more urgent tiles.
    if (this._loading) this._loading._pump();
  }

  _weightsChanged() {
    const on = this._onScreen;
    if (!on) return;
    if (on.updateWeights(this._weights)) {
      this._dirty.weights = true;
      this.requestRender();
    }
  }

  /**
   * Change display settings. Unknown keys are ignored; an invalid value leaves everything unchanged, is
   * reported through onError and makes the call return false.
   * @param {object} partial { exposureEV, glare, hdr, headroom, display, exposure, contrast, pivot, shoulder,
   *                           inset, outset, outset_strength }
   */
  setDisplay(partial) {
    if (!partial || typeof partial !== "object") return false;
    const s = { ...this._settings, overrides: { ...this._settings.overrides } };
    for (const [key, v] of Object.entries(partial)) {
      if (key === "exposureEV") {
        if (Number.isFinite(Number(v))) s.exposureEV = clamp(Number(v), -10, 10);
      } else if (key === "glare") {
        if (Array.isArray(v)) {
          s.overrides.glare = v; // [[sigma_px_at_1920, gain], ...]
          s.glare = true;
        } else if (v === null || v === undefined) {
          delete s.overrides.glare;
          s.glare = true;
        } else {
          s.glare = !!v;
        }
      } else if (key === "hdr") {
        s.hdr = !!v;
      } else if (key === "headroom") {
        if (Number.isFinite(Number(v))) s.headroom = clamp(Number(v), 1, 8);
      } else if (key === "display") {
        if (v === "auto" || v === "srgb" || v === "p3") s.display = v;
      } else if (DISPLAY_OVERRIDE_KEYS.has(key)) {
        // undefined (and null, except for outset) removes an override. outset: null is a value of its own, as
        // in display.resolve(): derive the outset from the inset and outset_strength instead of using the
        // matrix stored in the manifest.
        if (v === undefined || (v === null && key !== "outset")) delete s.overrides[key];
        else s.overrides[key] = v;
      }
    }
    try {
      resolveDisplay(this._baseManifest ? this._baseManifest.display : {}, s.overrides);
    } catch (err) {
      this._error(new EngineError("display", `Display setting rejected: ${(err && err.message) || err}`));
      return false;
    }
    // On-demand rendering: a call that changes nothing costs no GPU work.
    if (JSON.stringify(s) === JSON.stringify(this._settings)) return true;
    this._settings = s;
    this._syncCanvas();
    this._dirty.display = true;
    this.requestRender();
    return true;
  }

  /**
   * Choose the tier ("auto" or a tier name). Never rejects: resolves with { tier, ok, reason } once the
   * choice is on screen and complete, or once it is clear that it cannot be (ok false, the previous tier
   * stays), or when a later call replaced this one (superseded true).
   */
  setTier(name) {
    const wanted = name === undefined || name === null ? "auto" : String(name);
    const on = this._onScreen;
    if (wanted !== "auto" && this._index && !this._index.tiers.some((t) => t.tier === wanted)) {
      // Not a tier of this plate: refuse, and leave the setting and the picture as they are.
      return Promise.resolve({ tier: on ? on.name : null, ok: false, reason: this._unknownTier(wanted) });
    }
    this._tierSetting = wanted;
    this._settingNote = "";
    // Somebody asks: what could not be loaded before is tried now, whatever the cause was and whenever its
    // next attempt would have been. With "auto" that is every tier, except those that turned out not to fit
    // into the memory of this GPU (they would only fail again, after a long download).
    const asked = wanted === "auto" ? Array.from(this._broken) : [wanted];
    for (const name of asked) {
      const t = this._index ? this._index.tiers.find((x) => x.tier === name) : null;
      if (wanted === "auto" && t && area(t) >= this._ceiling) continue;
      this._broken.delete(name);
      this._again.delete(name);
      this._reported.delete(name);
    }
    this._armAgain();
    for (const resolve of this._waiters.splice(0)) {
      resolve({ tier: on ? on.name : null, ok: false, superseded: true, reason: "replaced by a later setTier call" });
    }
    return new Promise((resolve) => {
      if (this._destroyed || !this._baseTier) {
        resolve({ tier: on ? on.name : null, ok: false, reason: "engine is not running" });
        return;
      }
      if (this._lost && this._fatal && !this._recovering) {
        // the device is gone for good: the setting is kept, but nothing can be loaded
        resolve({ tier: on ? on.name : null, ok: false, reason: this._fatal.message });
        return;
      }
      this._waiters.push(resolve);
      this._retarget();
    });
  }

  _unknownTier(name) {
    return `"${name}" is not a tier of this plate (tiers: ${this._index.tiers.map((t) => t.tier).join(", ")})`;
  }

  // ---------------------------------------------------------------------------------------------------------
  // rendering

  /** Schedule a frame (coalesced; nothing is drawn when nothing changed). */
  requestRender() {
    if (this._destroyed || this._raf) return;
    this._raf = requestAnimationFrame(() => {
      this._raf = 0;
      this.render();
    });
  }

  _displayState(tier, over = {}) {
    const s = this._settings;
    const cfg = this._backend.canvasConfig;
    const params = resolveDisplay(tier.manifest.display, { ...s.overrides, ...(over.params || {}) });
    const ev = over.exposureEV === undefined ? s.exposureEV : over.exposureEV;
    params.exposure *= 2 ** ev;
    return makeDisplayState(params, {
      display: over.display || (cfg.colorSpace === "display-p3" ? "p3" : "srgb"),
      peak: over.peak || (cfg.hdr ? s.headroom : 1),
      glare: over.glare === undefined ? s.glare : !!over.glare,
      plateWidth: tier.width,
      plateHeight: tier.height,
      stage: over.stage,
    });
  }

  _plateGeometry() {
    const t = this._onScreen;
    const m = t ? t.manifest : this._baseManifest;
    return m ? { width: m.width, height: m.height, safe: m.safe_rect } : null;
  }

  _view() {
    const g = this._plateGeometry();
    const c = this._canvas;
    return g ? fitView(g, c.width, c.height, this._viewMode) : null;
  }

  /** HDR test strip rectangle in canvas pixels: seven patches, centred. */
  _stripRect() {
    const c = this._canvas;
    const dpr = (typeof window !== "undefined" && window.devicePixelRatio) || 1;
    const w = Math.round(Math.min(c.width * 0.9, 7 * 140 * dpr));
    const h = Math.round(Math.min(c.height * 0.5, (w / 7) * 0.7));
    return { x: Math.round((c.width - w) / 2), y: Math.round((c.height - h) / 2), w, h };
  }

  /**
   * Render now if anything changed. Stages run only when their inputs changed: accumulation (weights),
   * glare + display transform (accumulation or display settings), presentation (any of these or the viewport).
   * @returns {boolean} true when a frame was drawn to the canvas
   */
  render() {
    if (this._destroyed) return false;
    const tier = this._onScreen;
    const b = this._backend;
    if (!tier || !b || b.lost || this._lost) return false;
    const c = this._canvas;
    if (c.width !== this._presentedSize[0] || c.height !== this._presentedSize[1]) this._dirty.view = true;
    const d = this._dirty;
    if (!d.weights && !d.display && !d.view) return false;
    const job = { plate: tier.handle };
    if (d.weights) {
      if (!tier.weightsValid) tier.updateWeights(this._weights);
      job.weights = tier.weights;
    }
    if (d.weights || d.display) job.display = this._displayState(tier);
    const view = this._view();
    job.view = { scale: view.scale, ox: view.ox, oy: view.oy, strip: this._strip ? this._stripRect() : null };
    let presented = false;
    try {
      presented = b.render(job);
    } catch (err) {
      this._error(new EngineError("gpu", `Rendering failed: ${(err && err.message) || err}`));
      d.weights = d.display = d.view = false; // do not spin on a persistent error
      return false;
    }
    if (b.lost) return false; // everything stays dirty; recovery renders again
    if (job.weights) this._counters.accumulations++;
    if (job.display) this._counters.developments++;
    d.weights = false;
    d.display = false;
    d.view = !presented;
    if (presented) {
      this._counters.presents++;
      this._counters.frames++;
      this._presentedSize = [c.width, c.height];
    }
    return presented;
  }

  // ---------------------------------------------------------------------------------------------------------
  // coordinates

  _clientToCanvas(x, y) {
    const c = this._canvas;
    const r = c.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return null;
    return [((x - r.left) * c.width) / r.width, ((y - r.top) * c.height) / r.height];
  }

  /**
   * Client coordinates (as in pointer events) -> plate pixels of the tier on screen.
   * @returns {[number, number] & {x: number, y: number}} NaN when the canvas has no layout box
   */
  clientToPlate(x, y) {
    const v = this._view();
    const p = this._clientToCanvas(x, y);
    if (!v || !p) return point(NaN, NaN);
    return point((p[0] - v.ox) / v.scale, (p[1] - v.oy) / v.scale);
  }

  /** Plate pixels of the tier on screen -> client coordinates. */
  plateToClient(x, y) {
    const v = this._view();
    const c = this._canvas;
    const r = c.getBoundingClientRect();
    if (!v || !(c.width > 0 && c.height > 0)) return point(NaN, NaN);
    return point(r.left + ((v.ox + x * v.scale) * r.width) / c.width, r.top + ((v.oy + y * v.scale) * r.height) / c.height);
  }

  /** Id of the manifest region under a client position (the smallest one when regions nest), or null. */
  hitRegion(clientX, clientY) {
    const p = this.clientToPlate(clientX, clientY);
    const t = this._onScreen;
    const m = t ? t.manifest : this._baseManifest;
    if (!m || Number.isNaN(p.x)) return null;
    let best = null;
    let bestArea = Infinity;
    for (const [id, r] of Object.entries(m.regions)) {
      if (p.x >= r[0] && p.y >= r[1] && p.x < r[0] + r[2] && p.y < r[1] + r[3]) {
        const a = r[2] * r[3];
        if (a < bestArea) {
          best = id;
          bestArea = a;
        }
      }
    }
    return best;
  }

  // ---------------------------------------------------------------------------------------------------------
  // readbacks (tests and diagnostics)

  _requireTier() {
    const tier = this._onScreen;
    if (!tier) throw new EngineError("internal", "no plate tier is on screen yet");
    if (this._backend.lost || this._lost) throw new EngineError("device-lost", "the graphics device is lost");
    return tier;
  }

  /** @returns {Promise<{width: number, height: number, data: Float32Array}>} accumulation, RGB, linear Rec.2020 */
  async readAccumulation() {
    const tier = this._requireTier();
    if (!tier.weightsValid) tier.updateWeights(this._weights);
    if (this._dirty.weights || !tier.handle.accValid) {
      this._backend.render({ plate: tier.handle, weights: tier.weights });
      this._counters.accumulations++;
      this._dirty.weights = false;
      this._dirty.display = true;
      this.requestRender();
    }
    const data = await this._backend.readAccumulation(tier.handle);
    return { width: tier.width, height: tier.height, data };
  }

  /**
   * Display-linear output at plate resolution (before viewport resampling, encoding and dither).
   * @param {object} [o] overrides for this readback only: display ("srgb" | "p3"), peak, glare (boolean),
   *        exposureEV, stage ("glare": the image after glare and exposure, before the display matrix), and
   *        any manifest.display parameter
   * @returns {Promise<{width: number, height: number, data: Float32Array, display: string, peak: number}>}
   */
  async readDisplayLinear(o = {}) {
    const tier = this._requireTier();
    const over = { params: {} };
    for (const [key, v] of Object.entries(o || {})) {
      if (key === "display" || key === "peak" || key === "exposureEV" || key === "stage") over[key] = v;
      else if (key === "glare" && !Array.isArray(v)) over.glare = v;
      else if (key === "glare" || DISPLAY_OVERRIDE_KEYS.has(key)) over.params[key] = v;
    }
    const state = this._displayState(tier, over);
    const job = { plate: tier.handle, display: state };
    if (!tier.weightsValid) tier.updateWeights(this._weights);
    if (this._dirty.weights || !tier.handle.accValid) {
      job.weights = tier.weights;
      this._counters.accumulations++;
      this._dirty.weights = false;
    }
    this._backend.render(job);
    this._counters.developments++;
    const pending = this._backend.readDisplayLinear(tier.handle);
    // The display-linear target now holds the overridden result: develop again for the next frame.
    this._dirty.display = true;
    this.requestRender();
    const data = await pending;
    return { width: tier.width, height: tier.height, data, display: state.display, peak: state.peak };
  }

  /**
   * Show or hide the HDR test strip (patches at 1, 1.5, 2, 3, 4, 6 and 8 times SDR white, each with an inset
   * square one step darker). Returns its layout in CSS pixels relative to the canvas, or null when hidden.
   */
  showHdrStrip(on) {
    this._strip = !!on;
    this._dirty.view = true;
    this.requestRender();
    if (!this._strip) return null;
    const c = this._canvas;
    const r = c.getBoundingClientRect();
    const s = this._stripRect();
    const kx = c.width > 0 ? r.width / c.width : 1;
    const ky = c.height > 0 ? r.height / c.height : 1;
    return {
      x: s.x * kx,
      y: s.y * ky,
      width: s.w * kx,
      height: s.h * ky,
      levels: HDR_STRIP_LEVELS.slice(),
      hdrActive: !!this._backend.canvasConfig.hdr,
    };
  }

  // ---------------------------------------------------------------------------------------------------------
  // diagnostics

  /** A fresh snapshot of everything the diagnostics panel lists (spec section 9a). */
  get info() {
    const b = this._backend;
    const on = this._onScreen;
    const m = on ? on.manifest : this._baseManifest;
    const c = this._canvas;
    const cfg = b ? b.canvasConfig : {};
    const media = this._media();
    const view = this._view();
    // Not null while the loading indicator has to stay (spec section 4): a tier is coming in, or the tier on
    // screen lacks an emitter (its tiles are still loading, wait for a retry, or failed for good: `failed`).
    const busy = this._loading && !this._loading.complete ? this._loading : on && on.readyEmitters < on.emitterReady.length ? on : null;
    let loading = busy ? this._progressInfo(busy) : null;
    // Another tier was asked for and its manifest is still on its way: nothing can be counted yet.
    if (!loading && on && this._loadingName && !this._loading && this._loadingName !== on.name) loading = this._pendingInfo(this._loadingName);
    const rect = c.getBoundingClientRect();
    let glare = null;
    let display = null;
    if (on && b) {
      try {
        const st = this._displayState(on);
        display = { primaries: st.display, peak: st.peak, exposure: st.exposure, glare: this._settings.glare };
        glare = {
          direct: st.glare.direct,
          dropped: st.glare.dropped,
          kernels: st.glare.kernels.map((k) => ({ sigmaPx: k.sigma, gain: k.gain, level: k.level, radius: k.radius })),
        };
      } catch {
        display = null;
      }
    }
    return {
      backend: b ? b.kind : null,
      backendReason: this._backendReason,
      adapter: b ? { ...b.adapterInfo } : null,
      limits: b ? { ...b.limits } : null,
      accumFormat: b ? b.accumFormat : null,
      displayLinearFormat: b ? b.dlFormat : null,
      hdrAvailable: !!b && this._hdrAvailable(),
      hdrActive: !!cfg.hdr,
      p3: cfg.colorSpace === "display-p3",
      media: { dynamicRangeHigh: media.hdr, colorGamutP3: media.p3 },
      canvas: {
        width: c.width,
        height: c.height,
        cssWidth: rect.width,
        cssHeight: rect.height,
        dpr: (typeof window !== "undefined" && window.devicePixelRatio) || 1,
        format: cfg.format || null,
        colorSpace: cfg.colorSpace || null,
        toneMapping: cfg.toneMapping || null,
        hdr: !!cfg.hdr,
      },
      tier: on ? on.name : null,
      tierReason: this._reason(),
      tierSetting: this._tierSetting,
      tierTarget: this._target ? this._target.tier : null,
      // With the automatic choice: the tier the canvas asks for, when a smaller one was taken for the device's
      // sake (its memory budget, or the rule for phones and tablets). The setting can still ask for it.
      tierHeld: this._tierSetting === "auto" ? this._held : null,
      // The same in full: every tier between the target and that one, small to large, and what keeps it out
      // ("limit": the rule for phones and tablets or the page's own limit; "budget": the memory budget).
      tierLeftOut: this._tierSetting === "auto" ? this._heldList.map((x) => ({ tier: x.tier, by: x.by })) : [],
      tierComplete: !!on && on.complete,
      tiers: this._index ? this._index.tiers.map((t) => ({ tier: t.tier, width: t.width, height: t.height, bytes: t.bytes })) : [],
      // Tiers that could not be loaded and are left out for now: why (a few words), and whether the engine
      // tries again by itself (setTier() tries at once in any case).
      unusableTiers: this._index
        ? this._index.tiers
            .filter((t) => this._broken.has(t.tier))
            .map((t) => {
              const k = this._short.get(t.tier) || { reason: "", transient: false };
              return { tier: t.tier, reason: k.reason, transient: !!k.transient, retrying: this._again.has(t.tier) };
            })
        : [],
      plate: m ? { width: m.width, height: m.height } : null,
      manifest: m,
      view: view
        ? { scale: view.scale, ox: view.ox, oy: view.oy, mode: this._viewMode, filter: presentFilter(view.scale).mode ? "bicubic" : "tent" }
        : null,
      display,
      glare,
      settings: { ...this._settings, overrides: { ...this._settings.overrides } },
      loading,
      decodeMs: on ? on.stats.decodeMs : 0,
      fetchMs: on ? on.stats.fetchMs : 0,
      uploadMs: on ? on.stats.uploadMs : 0,
      loadMs: on ? on.stats.loadMs : 0,
      decoder: this._pool ? this._pool.status() : null,
      decompressionStream: hasDecompressionStream(),
      retention: on ? on.retain : null,
      retainedBytes: this._tiers().reduce((n, t) => n + t.retainedBytes(), 0),
      gpuBytesEstimate: b ? b.gpuBytes() : 0,
      memoryBudgetBytes: this._budget,
      autoTierMaxPixels: this._autoLimit ? this._autoLimit.maxPixels : null,
      deviceMemory: typeof navigator !== "undefined" && typeof navigator.deviceMemory === "number" ? navigator.deviceMemory : null,
      checksumFailures: this._checksumFailures,
      tileFailures: this._failures,
      unknownWeightIds: Array.from(this._unknownIds),
      lost: this._lost,
      losses: this._lossCount,
      lastError: this._lastError ? { code: this._lastError.code, message: this._lastError.message, fatal: !!this._lastError.fatal } : null,
      counters: { ...this._counters },
    };
  }

  // ---------------------------------------------------------------------------------------------------------

  /** Stop everything and free all GPU and worker resources. The canvas keeps its last frame. */
  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    this._abort.abort();
    if (this._raf) cancelAnimationFrame(this._raf);
    clearTimeout(this._retargetTimer);
    clearTimeout(this._againTimer);
    clearTimeout(this._progressTimer);
    if (this._ro) this._ro.disconnect();
    if (this._dprQuery) this._dprQuery.q.removeEventListener("change", this._dprQuery.onChange);
    for (const off of this._listeners.splice(0)) off();
    const on = this._onScreen;
    for (const resolve of this._waiters.splice(0)) resolve({ tier: on ? on.name : null, ok: false, reason: "engine destroyed" });
    for (const t of this._tiers()) t.destroy();
    this._onScreen = null;
    this._loading = null;
    if (this._pool) this._pool.destroy();
    if (this._backend) this._backend.destroy();
  }
}
