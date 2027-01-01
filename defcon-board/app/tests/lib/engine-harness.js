// Test harness for the engine: a page-side API (window.harness) that the Node tests drive through Playwright.
// Nothing here knows about the application UI.

import { createEngine } from "../../src/engine/index.js";

const stage = document.getElementById("stage");
const logEl = document.getElementById("log");

const state = {
  engine: null,
  canvas: null,
  events: [],
  t0: performance.now(),
};

function record(type, data) {
  state.events.push({ type, t: Math.round(performance.now() - state.t0), ...data });
}

/** Typed array -> base64 (in chunks: String.fromCharCode has an argument limit). */
function toBase64(view) {
  const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** engine.info without the (large) manifest, safe to send through JSON. */
function infoSnapshot() {
  const info = state.engine.info;
  const m = info.manifest;
  const out = { ...info, manifest: undefined };
  out.manifestSummary = m ? { width: m.width, height: m.height, emitters: m.emitters.length, tiles: m.tiles.length, bytes: m.bytes } : null;
  return JSON.parse(JSON.stringify(out));
}

const harness = {
  get engine() {
    return state.engine;
  },
  get canvas() {
    return state.canvas;
  },

  /**
   * Create a canvas and an engine on it.
   * @param {object} [o]
   * @param {[number, number]} [o.css] CSS size of the canvas in px (default: the whole viewport)
   * @param {[number, number]} [o.size] fixed backing-store size (use with engine.autoResize false)
   * @param {object} [o.engine] createEngine options (platesUrl defaults to the app's plates directory)
   * @returns {Promise<object>} info snapshot
   */
  async create(o = {}) {
    harness.destroy();
    const canvas = document.createElement("canvas");
    if (o.css) {
      canvas.style.width = `${o.css[0]}px`;
      canvas.style.height = `${o.css[1]}px`;
    } else {
      canvas.style.width = "100vw";
      canvas.style.height = "100vh";
    }
    if (o.size) {
      canvas.width = o.size[0];
      canvas.height = o.size[1];
    }
    stage.appendChild(canvas);
    state.canvas = canvas;
    state.events = [];
    state.t0 = performance.now();
    try {
      state.engine = await createEngine(canvas, {
        platesUrl: "../../plates/",
        ...(o.engine || {}),
        onProgress: (p) => record("progress", p),
        onTierReady: (t) => record("tier", t),
        onError: (e) => record("error", { code: e.code, message: e.message, fatal: !!e.fatal, tier: e.tier, file: e.file, id: e.id, reason: e.reason, transient: e.transient, retryInMs: e.retryInMs, showing: e.showing, shown: e.shown }),
        onStatus: (s) => record("status", { status: s.type, ...s, type: "status" }),
      });
    } catch (err) {
      canvas.remove();
      state.canvas = null;
      // Errors cross the Playwright boundary as plain data.
      return { error: { name: err.name, code: err.code, message: err.message, fatal: !!err.fatal } };
    }
    return infoSnapshot();
  },

  info: () => infoSnapshot(),

  /** Events recorded since create(): progress, tier, error, status. */
  events(clear = false) {
    const out = state.events.slice();
    if (clear) state.events.length = 0;
    return out;
  },

  /** Wait until an event matching `match` (object of field values) was recorded. */
  async waitEvent(match, timeoutMs = 60000) {
    const t0 = performance.now();
    const found = () => state.events.find((e) => Object.entries(match).every(([k, v]) => e[k] === v));
    for (;;) {
      const e = found();
      if (e) return e;
      if (performance.now() - t0 > timeoutMs) throw new Error(`timeout waiting for event ${JSON.stringify(match)}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  },

  /** Wait until nothing is loading and the device is not lost. */
  async waitIdle(timeoutMs = 120000) {
    const t0 = performance.now();
    while (!state.engine.debug.idle()) {
      if (performance.now() - t0 > timeoutMs) throw new Error("timeout waiting for the engine to become idle");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  },

  async readAccumulation() {
    const r = await state.engine.readAccumulation();
    return { width: r.width, height: r.height, data: toBase64(r.data) };
  },

  /** Chosen rows of the accumulation, one after the other: a plate of 3840 x 2400 is too large to send whole. */
  async readAccumulationRows(rows) {
    const r = await state.engine.readAccumulation();
    const n = r.data.length / r.height; // values in a row
    const out = new Float32Array(rows.length * n);
    rows.forEach((y, k) => out.set(r.data.subarray(y * n, (y + 1) * n), k * n));
    return { width: r.width, height: r.height, rows, data: toBase64(out) };
  },

  /**
   * engine.info together with the accumulation of the tier that is on screen at that moment (the snapshot and
   * the start of the readback happen in one task, so they describe the same tier). acc is null while nothing
   * is on screen or the device is lost.
   */
  async sample() {
    const info = infoSnapshot();
    if (!info.tier || info.lost) return { info, acc: null };
    try {
      const r = await state.engine.readAccumulation();
      return { info, acc: { width: r.width, height: r.height, data: toBase64(r.data) } };
    } catch (err) {
      return { info, acc: null, error: String(err && err.message) };
    }
  },

  async readDisplayLinear(o) {
    const r = await state.engine.readDisplayLinear(o);
    return { width: r.width, height: r.height, display: r.display, peak: r.peak, data: toBase64(r.data) };
  },

  /**
   * Present a frame and copy the canvas in the same task through a 2D canvas (RGBA8, rows top to bottom).
   * This reads what the engine handed to the browser for this frame.
   * @param {"srgb"|"display-p3"} [colorSpace] colour space of the copy (no conversion when it matches the canvas)
   */
  capture(colorSpace = "srgb") {
    const c = state.canvas;
    const e = state.engine;
    e.debug.setViewMode(e.info.view.mode); // marks the view dirty
    const drawn = e.render();
    const copy = document.createElement("canvas");
    copy.width = c.width;
    copy.height = c.height;
    const ctx = copy.getContext("2d", { colorSpace, willReadFrequently: true });
    ctx.drawImage(c, 0, 0);
    const img = ctx.getImageData(0, 0, c.width, c.height, { colorSpace });
    return { drawn, width: c.width, height: c.height, colorSpace: img.colorSpace || "srgb", data: toBase64(img.data) };
  },

  /**
   * Like capture(), but through a float16 2D canvas, which keeps the values an HDR canvas holds above 1.0
   * (extended sRGB encoding). Returns { supported: false } where the browser has no float 2D canvas.
   * @param {"srgb"|"display-p3"} [colorSpace]
   */
  captureFloat(colorSpace = "display-p3") {
    const c = state.canvas;
    const e = state.engine;
    e.debug.setViewMode(e.info.view.mode);
    const drawn = e.render();
    try {
      const copy = document.createElement("canvas");
      copy.width = c.width;
      copy.height = c.height;
      const ctx = copy.getContext("2d", { colorSpace, colorType: "float16" });
      const attrs = ctx.getContextAttributes ? ctx.getContextAttributes() : {};
      if (attrs.colorType !== "float16") return { supported: false, reason: `2D canvas colorType is ${attrs.colorType || "unknown"}` };
      ctx.drawImage(c, 0, 0);
      const img = ctx.getImageData(0, 0, c.width, c.height, { colorSpace, pixelFormat: "rgba-float16" });
      if (img.data instanceof Uint8ClampedArray) return { supported: false, reason: "getImageData returned 8-bit data" };
      const rgb = new Float32Array(c.width * c.height * 3);
      for (let i = 0, o = 0; i < img.data.length; i += 4, o += 3) {
        rgb[o] = img.data[i];
        rgb[o + 1] = img.data[i + 1];
        rgb[o + 2] = img.data[i + 2];
      }
      return { supported: true, drawn, width: c.width, height: c.height, data: toBase64(rgb) };
    } catch (err) {
      return { supported: false, reason: String(err && err.message) };
    }
  },

  /** Change the CSS size of the canvas (the engine follows with the backing store when autoResize is on). */
  setCss(width, height) {
    state.canvas.style.width = `${width}px`;
    state.canvas.style.height = `${height}px`;
  },

  /** Resolve after `n` animation frames. */
  frames(n = 2) {
    return new Promise((resolve) => {
      const step = () => (n-- > 0 ? requestAnimationFrame(step) : resolve());
      step();
    });
  },

  /** Bounding box of the canvas in CSS pixels (for screenshots). */
  canvasRect() {
    const r = state.canvas.getBoundingClientRect();
    return { x: r.left, y: r.top, width: r.width, height: r.height };
  },

  destroy() {
    if (state.engine) state.engine.destroy();
    state.engine = null;
    if (state.canvas) state.canvas.remove();
    state.canvas = null;
  },
};

window.harness = harness;

// Manual use: ?demo shows the plate; the log line reports what the engine found.
const query = new URLSearchParams(location.search);
if (query.has("demo")) {
  const info = await harness.create({
    engine: { backend: query.get("backend") || "auto", tier: query.get("tier") || "auto", hdr: query.get("hdr") === "force" ? "force" : "auto" },
  });
  if (info.error) {
    logEl.textContent = `${info.error.code}: ${info.error.message}`;
  } else {
    if (query.get("fit") === "native") harness.engine.debug.setViewMode("native");
    const show = () => {
      const i = harness.engine.info;
      const l = i.loading;
      logEl.textContent =
        `${i.backend} (${i.backendReason}) ${i.accumFormat} | tier ${i.tier}${l ? `, loading ${l.tier} ${Math.round(l.fraction * 100)}%` : ""}` +
        ` | canvas ${i.canvas.width}x${i.canvas.height} ${i.canvas.format} ${i.canvas.colorSpace} | GPU ${Math.round(i.gpuBytesEstimate / 1048576)} MB`;
    };
    show();
    setInterval(show, 500);
  }
}
