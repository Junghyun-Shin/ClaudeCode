// Plate index and manifest: loading, validation, tier choice and load order (RUNTIME_SPEC sections 3 and 4).

export class PlateError extends Error {
  constructor(message, extra = {}) {
    super(message);
    this.name = "PlateError";
    this.code = extra.code || "plate";
    Object.assign(this, extra);
  }
}

/** Resolves after `ms` milliseconds (the pause between retries). */
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A request for the index or a manifest that delivers nothing for this long is given up and counts as a
 * network error (so it is tried again like one). Without this, a server that has stopped talking, or a
 * transfer that hangs half way, kept the page at "Loading..." for as long as the browser was willing to
 * wait: for ever, in practice.
 */
export const JSON_STALL_MS = 15000;

/** HTTP statuses worth another attempt (the server or the network may recover); 404 and the like are final. */
const retryableStatus = (status) => status >= 500 || status === 408 || status === 425 || status === 429;

/**
 * True for a failure that says nothing about the plate itself: the network did not deliver, the connection
 * stalled, or the server had a bad moment. The same file may well arrive at the next attempt.
 */
export function isTransientLoadError(err) {
  if (!err) return false;
  if (err.code === "network") return true;
  return err.code === "http" && retryableStatus(Number(err.status));
}

/** The body of a response as bytes, with `alive()` called for every piece that arrives. */
async function readBody(response, alive) {
  if (!response.body || typeof response.body.getReader !== "function") {
    return new Uint8Array(await response.arrayBuffer());
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    alive();
    chunks.push(value);
    size += value.length;
  }
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(size);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

/**
 * Fetch and parse JSON with a few retries (network errors, stalled transfers and 5xx only).
 *
 * Rejects with a PlateError: code "network" (reason "network error", "connection stalled" or "incomplete
 * transfer"), "http" (status), "format" (not JSON) or "aborted". Every error carries `url` and `reason`, a
 * few words without the address for texts that a person reads; `message` has both.
 *
 * @param {string} url absolute URL
 * @param {{signal?: AbortSignal, retries?: number, what?: string, stallMs?: number,
 *          onRetry?: (error: PlateError, attempt: number) => void}} [options]
 *        stallMs: give up a transfer that delivers nothing for this long (default JSON_STALL_MS, 0: never);
 *        onRetry: called when an attempt failed and another one follows (attempt: 1 for the first that failed)
 */
export async function fetchJson(url, options = {}) {
  const retries = options.retries === undefined ? 3 : options.retries;
  const stallMs = options.stallMs === undefined ? JSON_STALL_MS : Math.max(0, Number(options.stallMs) || 0);
  const what = options.what || "file";
  const outer = options.signal || null;
  const aborted = () => new PlateError("aborted", { code: "aborted" });
  const failed = (code, reason, extra = {}) => new PlateError(`Could not load the ${what} (${url}): ${reason}`, { code, reason, url, ...extra });
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (outer && outer.aborted) throw aborted();
    if (attempt) {
      if (typeof options.onRetry === "function") {
        try {
          options.onRetry(lastError, attempt);
        } catch {
          /* a listener must not end the download */
        }
      }
      await sleep(Math.min(4000, 250 * 2 ** (attempt - 1)));
    }
    if (outer && outer.aborted) throw aborted();
    // One watchdog for the whole attempt: armed until the headers are there, armed again for every piece of
    // the body. It ends the request through a signal of its own, chained to the caller's.
    const ctrl = new AbortController();
    let stalled = false;
    let timer = null;
    const arm = () => {
      if (!stallMs) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        stalled = true;
        ctrl.abort();
      }, stallMs);
    };
    const onAbort = () => ctrl.abort();
    if (outer) outer.addEventListener("abort", onAbort, { once: true });
    let bytes;
    try {
      arm();
      let response;
      try {
        response = await fetch(url, { signal: ctrl.signal, cache: "no-cache", credentials: "same-origin" });
      } catch (err) {
        if (outer && outer.aborted) throw aborted();
        lastError = failed("network", stalled ? "connection stalled" : "network error", { detail: err && err.message });
        continue;
      }
      if (!response.ok) {
        try {
          if (response.body && typeof response.body.cancel === "function") response.body.cancel().catch(() => {});
        } catch {
          /* nothing to free */
        }
        lastError = failed("http", `HTTP ${response.status}`, { status: response.status });
        if (retryableStatus(response.status)) continue;
        throw lastError;
      }
      try {
        arm();
        bytes = await readBody(response, arm);
      } catch (err) {
        if (outer && outer.aborted) throw aborted();
        lastError = failed("network", stalled ? "connection stalled" : "incomplete transfer", { detail: err && err.message });
        continue;
      }
    } finally {
      clearTimeout(timer);
      if (outer) outer.removeEventListener("abort", onAbort);
    }
    try {
      // (TextDecoder drops a byte order mark, as Response.json() does)
      return JSON.parse(new TextDecoder("utf-8").decode(bytes));
    } catch (err) {
      throw new PlateError(`The ${what} (${url}) is not valid JSON: ${err && err.message}`, { code: "format", reason: "not valid JSON", url });
    }
  }
  throw lastError;
}

const isInt = (v) => Number.isInteger(v);
const isPosInt = (v) => Number.isInteger(v) && v > 0;
const isNum = (v) => typeof v === "number" && Number.isFinite(v);

function sameOriginUrl(path, base, what) {
  if (typeof path !== "string" || !path) throw new PlateError(`${what}: missing path`, { code: "format" });
  let url;
  try {
    url = new URL(path, base);
  } catch {
    throw new PlateError(`${what}: bad path "${path}"`, { code: "format" });
  }
  // Plates are always fetched from where the index lives: never follow a manifest to another origin.
  if (url.origin !== new URL(base).origin) {
    throw new PlateError(`${what}: "${path}" points to another origin`, { code: "format" });
  }
  return url.href;
}

/**
 * Validate `index.json`.
 * @param {object} obj parsed JSON
 * @param {string} indexUrl absolute URL of the index (tier paths are relative to it)
 * @returns {{tiers: Array<{tier: string, url: string, width: number, height: number, bytes: number}>}}
 *          tiers sorted from smallest to largest
 */
export function validateIndex(obj, indexUrl) {
  if (!obj || typeof obj !== "object") throw new PlateError("plate index: not an object", { code: "format" });
  if (obj.format !== "emitter-basis-index/1") {
    throw new PlateError(`plate index: unsupported format "${obj.format}"`, { code: "format" });
  }
  if (!Array.isArray(obj.tiers) || !obj.tiers.length) {
    throw new PlateError("plate index: no tiers", { code: "format" });
  }
  const seen = new Set();
  const tiers = obj.tiers.map((t, i) => {
    if (!t || typeof t !== "object") throw new PlateError(`plate index: tier ${i} is not an object`, { code: "format" });
    if (typeof t.tier !== "string" || !t.tier) throw new PlateError(`plate index: tier ${i} has no name`, { code: "format" });
    if (seen.has(t.tier)) throw new PlateError(`plate index: duplicate tier "${t.tier}"`, { code: "format" });
    seen.add(t.tier);
    if (!isPosInt(t.width) || !isPosInt(t.height)) {
      throw new PlateError(`plate index: tier "${t.tier}" has a bad size`, { code: "format" });
    }
    return {
      tier: t.tier,
      url: sameOriginUrl(t.path, indexUrl, `plate index: tier "${t.tier}"`),
      width: t.width,
      height: t.height,
      bytes: isNum(t.bytes) && t.bytes > 0 ? t.bytes : 0,
    };
  });
  tiers.sort((a, b) => a.width * a.height - b.width * b.height);
  return { tiers };
}

/**
 * Validate one tier manifest and resolve tile URLs. Returns a normalized copy; the original object is kept
 * as `raw` (engine.info.manifest exposes the normalized form).
 * @param {object} obj parsed JSON
 * @param {string} manifestUrl absolute URL of the manifest (tile files are relative to it)
 */
export function validateManifest(obj, manifestUrl) {
  const fail = (msg) => {
    throw new PlateError(`plate manifest (${manifestUrl}): ${msg}`, { code: "format" });
  };
  if (!obj || typeof obj !== "object") fail("not an object");
  if (obj.format !== "emitter-basis/1") fail(`unsupported format "${obj.format}"`);
  if (!isPosInt(obj.width) || !isPosInt(obj.height)) fail("bad width / height");
  if (obj.colorspace !== undefined && obj.colorspace !== "rec2020-linear") {
    fail(`unsupported colorspace "${obj.colorspace}" (expected rec2020-linear)`);
  }
  const codec = obj.codec;
  if (!codec || codec.name !== "log16" || !(isNum(codec.eps) && codec.eps > 0)) fail("unsupported codec");
  if (!Array.isArray(obj.emitters) || !obj.emitters.length) fail("no emitters");

  const W = obj.width;
  const H = obj.height;
  const rect4 = (r, what, needInt) => {
    if (!Array.isArray(r) || r.length !== 4 || !r.every(isNum)) fail(`${what}: expected [x, y, w, h]`);
    if (needInt && !r.every(isInt)) fail(`${what}: expected integers`);
    if (!(r[2] > 0 && r[3] > 0)) fail(`${what}: empty rectangle`);
    return [r[0], r[1], r[2], r[3]];
  };

  const ids = new Set();
  const tiles = [];
  const emitters = obj.emitters.map((e, ei) => {
    if (!e || typeof e !== "object" || typeof e.id !== "string" || !e.id) fail(`emitter ${ei}: missing id`);
    if (ids.has(e.id)) fail(`duplicate emitter id "${e.id}"`);
    ids.add(e.id);
    if (!Array.isArray(e.tiles)) fail(`emitter "${e.id}": missing tiles`);
    const tileIndices = e.tiles.map((t, ti) => {
      const what = `emitter "${e.id}" tile ${ti}`;
      if (!t || typeof t !== "object") fail(`${what}: not an object`);
      if (typeof t.file !== "string" || !t.file) fail(`${what}: missing file`);
      const rect = rect4(t.rect, `${what} rect`, true);
      if (rect[0] < 0 || rect[1] < 0 || rect[0] + rect[2] > W || rect[1] + rect[3] > H) {
        fail(`${what}: rect [${rect.join(", ")}] lies outside the ${W} x ${H} plate`);
      }
      if (!Array.isArray(t.size) || t.size.length !== 2 || !t.size.every(isPosInt)) fail(`${what}: bad size`);
      if (!(isNum(t.vmax) && t.vmax >= 0)) fail(`${what}: bad vmax`);
      if (!(isInt(t.sum) && t.sum >= 0 && t.sum <= 0xffffffff)) fail(`${what}: bad checksum`);
      const index = tiles.length;
      tiles.push({
        index,
        emitter: ei,
        id: e.id,
        file: t.file,
        url: sameOriginUrl(t.file, manifestUrl, what),
        rect,
        size: [t.size[0], t.size[1]],
        scaled: t.size[0] !== rect[2] || t.size[1] !== rect[3],
        vmax: t.vmax,
        sum: t.sum,
        bytes: isNum(t.bytes) && t.bytes > 0 ? t.bytes : 0,
      });
      return index;
    });
    return { ...e, index: ei, tileIndices };
  });

  const safe = obj.safe_rect === undefined ? [0, 0, W, H] : rect4(obj.safe_rect, "safe_rect", false);
  if (safe[0] < -0.5 || safe[1] < -0.5 || safe[0] + safe[2] > W + 0.5 || safe[1] + safe[3] > H + 0.5) {
    fail(`safe_rect [${safe.join(", ")}] lies outside the ${W} x ${H} plate`);
  }
  const regions = {};
  if (obj.regions && typeof obj.regions === "object") {
    for (const [id, r] of Object.entries(obj.regions)) regions[id] = rect4(r, `region "${id}"`, false);
  }
  const defaults = {};
  if (obj.defaults && typeof obj.defaults === "object") {
    for (const [id, w] of Object.entries(obj.defaults)) {
      if (isNum(w) || (Array.isArray(w) && w.length === 3 && w.every(isNum))) defaults[id] = w;
    }
  }
  const bytes = tiles.reduce((s, t) => s + t.bytes, 0);
  return {
    ...obj,
    url: manifestUrl,
    width: W,
    height: H,
    codec: { name: "log16", eps: codec.eps },
    safe_rect: safe,
    regions,
    defaults,
    display: obj.display && typeof obj.display === "object" ? obj.display : {},
    emitters,
    tiles,
    bytes: bytes || (isNum(obj.bytes) ? obj.bytes : 0),
  };
}

/**
 * Load order class of an emitter (spec section 4): room.* and the label lights, sign, level.*, lit emitters,
 * everything else.
 * @param {{id: string, kind?: string}} emitter
 * @param {boolean} lit true when the emitter currently has a non-zero weight
 */
export function loadClass(emitter, lit) {
  const id = emitter.id;
  if (emitter.kind === "room" || id.startsWith("room.")) return 0;
  // the lamps behind the four label plates burn whenever the device is on: part of the first picture
  if (emitter.kind === "label" || id === "label") return 0;
  if (emitter.kind === "sign" || id === "sign") return 1;
  if (emitter.kind === "level" || id.startsWith("level.")) return 2;
  return lit ? 3 : 4;
}

/**
 * Device pixels one plate pixel of `tier` covers after the viewport fit (section 6): values above 1 mean the
 * plate would be magnified.
 */
export function coverScale(tier, canvasW, canvasH, safeFraction) {
  const sw = tier.width * safeFraction[0];
  const sh = tier.height * safeFraction[1];
  return Math.min(canvasW / sw, canvasH / sh);
}

/**
 * Choose a tier.
 * @param {Array<{tier: string, width: number, height: number}>} tiers sorted small to large
 * @param {object} p
 * @param {string} p.request "auto" or a tier name
 * @param {number} p.canvasW, p.canvasH canvas size in device pixels
 * @param {[number, number]} p.safeFraction safe rect size relative to the plate size
 * @param {(tier: object) => number} p.estimateBytes GPU memory needed while `tier` is being brought on screen
 * @param {number} p.budgetBytes memory budget (auto only)
 * @param {number} p.maxTextureSize GPU limit
 * @returns {{tier: object, reason: string}}
 */
export function chooseTier(tiers, p) {
  const fitsGpu = (t) => Math.max(t.width, t.height) <= p.maxTextureSize;
  const usable = tiers.filter(fitsGpu);
  if (!usable.length) {
    throw new PlateError(
      `No plate tier fits this GPU (maximum texture size ${p.maxTextureSize}, smallest plate ${tiers[0].width} x ${tiers[0].height})`,
      { code: "gpu-limit" },
    );
  }
  const mb = (b) => `${Math.round(b / 1048576)} MB`;
  if (p.request && p.request !== "auto") {
    const wanted = tiers.find((t) => t.tier === p.request);
    if (!wanted) {
      return { tier: usable[0], reason: `setting "${p.request}" is not a tier of this plate; using ${usable[0].tier}` };
    }
    if (!fitsGpu(wanted)) {
      const best = usable[usable.length - 1];
      return {
        tier: best,
        reason: `setting ${wanted.tier} exceeds the GPU texture limit ${p.maxTextureSize}; using ${best.tier}`,
      };
    }
    return { tier: wanted, reason: `setting ${wanted.tier}` };
  }
  // Smallest tier whose plate pixels are at least the device pixels they cover.
  let pick = usable.length - 1;
  for (let i = 0; i < usable.length; i++) {
    if (coverScale(usable[i], p.canvasW, p.canvasH, p.safeFraction) <= 1.0001) {
      pick = i;
      break;
    }
  }
  const s = coverScale(usable[pick], p.canvasW, p.canvasH, p.safeFraction);
  let reason =
    `auto: canvas ${p.canvasW} x ${p.canvasH}, ${s.toFixed(2)} device px per ${usable[pick].tier} plate px` +
    (s > 1.0001 ? " (largest tier)" : "");
  const wantedIndex = pick;
  while (pick > 0 && p.estimateBytes(usable[pick]) > p.budgetBytes) pick--;
  if (pick !== wantedIndex) {
    reason =
      `auto: ${usable[wantedIndex].tier} would fit the canvas but needs about ${mb(p.estimateBytes(usable[wantedIndex]))}` +
      ` of GPU memory (budget ${mb(p.budgetBytes)}); using ${usable[pick].tier}`;
  }
  if (usable.length !== tiers.length && pick === usable.length - 1 && wantedIndex === pick) {
    reason += `; larger tiers exceed the GPU texture limit ${p.maxTextureSize}`;
  }
  return { tier: usable[pick], reason };
}

/**
 * GPU memory budget in bytes for the automatic tier choice.
 * `navigator.deviceMemory` is coarse (0.25 .. 8 GB) and missing in Safari and Firefox.
 */
export function memoryBudgetBytes(env = {}) {
  const MB = 1048576;
  if (env.overrideMB > 0) return env.overrideMB * MB;
  const dm = env.deviceMemory;
  if (typeof dm === "number" && dm > 0) {
    if (dm >= 8) return 2048 * MB;
    if (dm >= 4) return 768 * MB;
    if (dm >= 2) return 320 * MB;
    return 160 * MB;
  }
  return (env.mobile ? 512 : 1024) * MB;
}
