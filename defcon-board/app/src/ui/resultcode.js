// Device probe result code (docs/RUNTIME_SPEC.md section 9a): what the engine found on this device, packed
// into one line that a user can copy and send to the developer.
//
//   code = "DB1." + base64url(UTF-8 JSON)        always shorter than 1500 characters
//
// decodeResultCode(code) gives the object back. Its fields (all optional except v):
//
//   v     1, version of this layout
//   at    when the code was made (UTC, to the second)
//   be    backend: "webgpu" | "webgl2" | null (no picture)
//   why   why that backend
//   ad    adapter / renderer description
//   lim   texture and buffer limits as reported by the backend
//   fmt   [accumulation target format, display-linear target format]
//   mq    media queries: { hdr: (dynamic-range: high), p3: (color-gamut: p3) } as 0 / 1
//   cv    canvas configuration that was accepted: { w, h, f: format, cs: colour space, tm: tone mapping, hdr }
//   hdr   { av: available, on: active, set: switched on by the user, head: headroom }
//   tier  { on: tier on screen, set: setting, px: [plate width, height], why: reason of the choice }
//   dpr   device pixel ratio;  css  [canvas CSS width, height]
//   ms    { dec: decode, load: whole load } of the tier on screen, milliseconds
//   gpu   GPU memory estimate, megabytes
//   mem   navigator.deviceMemory in gigabytes, null when the browser does not say
//   ds    DecompressionStream available (0 / 1);  dec  decoder: "workers:3" or "inline: reason"
//   au    audio state in words
//   ck    checksum failures;  tf  failed tiles;  lost  device losses
//   ls    settings storage works (0 / 1);  fs  fullscreen available (0 / 1)
//   err   last error
//   ua    user agent
//
// Long texts are cut so that the whole code stays below the limit; a cut text ends with "…".

export const RESULT_PREFIX = "DB1.";
/** The code is always shorter than this many characters. */
export const RESULT_LIMIT = 1500;

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** Uint8Array -> base64url without padding. */
export function toBase64Url(bytes) {
  let out = "";
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += B64[n >> 18] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + B64[n & 63];
  }
  if (i + 1 === bytes.length) {
    const n = bytes[i] << 16;
    out += B64[n >> 18] + B64[(n >> 12) & 63];
  } else if (i + 2 === bytes.length) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out += B64[n >> 18] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63];
  }
  return out;
}

/** base64url (with or without padding) -> Uint8Array. Throws on characters outside the alphabet. */
export function fromBase64Url(text) {
  const s = String(text).replace(/=+$/, "");
  if (s.length % 4 === 1) throw new Error("result code: bad length");
  const out = new Uint8Array(Math.floor((s.length * 3) / 4));
  let o = 0;
  for (let i = 0; i < s.length; i += 4) {
    let n = 0;
    let have = 0;
    for (let j = 0; j < 4; j++) {
      n <<= 6;
      if (i + j < s.length) {
        const k = B64.indexOf(s[i + j]);
        if (k < 0) throw new Error("result code: bad character");
        n |= k;
        have++;
      }
    }
    if (have >= 2) out[o++] = (n >> 16) & 255;
    if (have >= 3) out[o++] = (n >> 8) & 255;
    if (have >= 4) out[o++] = n & 255;
  }
  return out;
}

/** Any object -> "DB1." + base64url(JSON). No length handling here; see makeResultCode. */
export function encodeResultCode(obj) {
  return RESULT_PREFIX + toBase64Url(new TextEncoder().encode(JSON.stringify(obj)));
}

/** "DB1...." -> the object. Throws an Error that says what is wrong with the text. */
export function decodeResultCode(code) {
  const s = String(code === null || code === undefined ? "" : code).trim();
  if (!s.startsWith(RESULT_PREFIX)) throw new Error(`result code: does not start with ${RESULT_PREFIX}`);
  const bytes = fromBase64Url(s.slice(RESULT_PREFIX.length));
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("result code: not UTF-8 (cut off or altered)");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("result code: not JSON (cut off or altered)");
  }
}

// -----------------------------------------------------------------------------------------------------------

export const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const flag = (v) => (v ? 1 : 0);

/** One line of plain text: control characters and runs of white space become single spaces. */
export function oneLine(value) {
  if (value === null || value === undefined) return "";
  return String(value).replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
}

/** Cut a text to at most `max` characters; a cut text ends with "…". */
export function clip(value, max) {
  const s = oneLine(value);
  if (max <= 0) return "";
  if (s.length <= max) return s;
  // do not cut a surrogate pair in half
  let end = max - 1;
  const c = s.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end--;
  return `${s.slice(0, end)}\u2026`;
}

const round = (v, digits = 0) => (isNum(v) ? Number(v.toFixed(digits)) : null);

/** Adapter info of either backend as one text. */
export function describeAdapter(adapter) {
  if (!adapter || typeof adapter !== "object") return "";
  const parts = [];
  for (const key of ["vendor", "architecture", "device", "description", "renderer", "version"]) {
    const v = oneLine(adapter[key]);
    if (v && !parts.includes(v)) parts.push(v);
  }
  if (adapter.fallback) parts.push("software adapter");
  return parts.join(", ");
}

/** Decoder status of the engine as one text: "workers:3", "inline: module workers are not available". */
export function describeDecoder(d) {
  if (!d || typeof d !== "object") return "";
  if (d.mode === "workers") return `workers:${d.workers}`;
  return oneLine(`${d.mode || "inline"}${d.fallbackReason ? `: ${d.fallbackReason}` : ""}`);
}

/**
 * Collect the probe from what is at hand. Every source may be missing (the page reports even when the
 * engine could not start).
 * @param {object} src
 * @param {object|null} [src.info]      engine.info
 * @param {object|null} [src.audio]     audio.info(), or { state }
 * @param {object|null} [src.storage]   store.status()
 * @param {object|null} [src.error]     { code, message } of the error that stopped the page, if any
 * @param {object} [src.env]            { userAgent, dpr, deviceMemory, media: {hdr, p3}, decompressionStream,
 *                                        fullscreen, gpu: navigator.gpu present, time: epoch ms }
 */
export function buildProbe(src = {}) {
  const info = src.info && typeof src.info === "object" ? src.info : null;
  const env = src.env && typeof src.env === "object" ? src.env : {};
  const p = { v: 1 };
  if (isNum(env.time)) {
    try {
      p.at = new Date(env.time).toISOString().replace(/\.\d+Z$/, "Z");
    } catch {
      /* a time outside the range of Date */
    }
  }
  p.be = info && typeof info.backend === "string" ? info.backend : null;
  if (info) {
    p.why = oneLine(info.backendReason);
    p.ad = describeAdapter(info.adapter);
    if (info.limits && typeof info.limits === "object") {
      const lim = {};
      let n = 0;
      for (const [k, v] of Object.entries(info.limits)) {
        if (n >= 8) break;
        if (isNum(v)) lim[k] = v;
        else if (typeof v === "boolean") lim[k] = flag(v);
        else continue;
        n++;
      }
      p.lim = lim;
    }
    p.fmt = [info.accumFormat || null, info.displayLinearFormat || null];
  } else if (env.gpu !== undefined) {
    p.why = env.gpu ? "navigator.gpu present" : "no navigator.gpu";
  }
  const media = (info && info.media) || null;
  p.mq = {
    hdr: flag(media ? media.dynamicRangeHigh : env.media && env.media.hdr),
    p3: flag(media ? media.colorGamutP3 : env.media && env.media.p3),
  };
  const c = info && info.canvas;
  if (c && typeof c === "object") {
    p.cv = { w: c.width, h: c.height, f: c.format || null, cs: c.colorSpace || null, tm: c.toneMapping || null, hdr: flag(c.hdr) };
    p.css = [round(c.cssWidth), round(c.cssHeight)];
  }
  if (info) {
    const s = info.settings || {};
    p.hdr = { av: flag(info.hdrAvailable), on: flag(info.hdrActive), set: flag(s.hdr !== false), head: isNum(s.headroom) ? s.headroom : null };
    p.tier = {
      on: info.tier || null,
      set: info.tierSetting || null,
      px: info.plate ? [info.plate.width, info.plate.height] : null,
      why: oneLine(info.tierReason),
    };
    p.ms = { dec: round(info.decodeMs), load: round(info.loadMs) };
    p.gpu = isNum(info.gpuBytesEstimate) ? round(info.gpuBytesEstimate / 1048576, 1) : null;
    p.dec = describeDecoder(info.decoder);
    p.ck = Number(info.checksumFailures && info.checksumFailures.length) || Number(info.checksumFailures) || 0;
    p.tf = Number(info.tileFailures && info.tileFailures.length) || 0;
    p.lost = Number(info.losses) || 0;
  }
  p.dpr = isNum(env.dpr) ? round(env.dpr, 3) : c && isNum(c.dpr) ? round(c.dpr, 3) : null;
  p.mem = isNum(env.deviceMemory) ? env.deviceMemory : info && isNum(info.deviceMemory) ? info.deviceMemory : null;
  p.ds = flag(info && typeof info.decompressionStream === "boolean" ? info.decompressionStream : env.decompressionStream);
  const a = src.audio;
  p.au = a ? oneLine(a.summary || a.state || "") : "none";
  const st = src.storage;
  p.ls = flag(st && st.available);
  p.fs = flag(env.fullscreen);
  const err = src.error || (info && info.lastError) || null;
  if (err) p.err = oneLine(`${err.code ? `${err.code}: ` : ""}${err.message || err}`);
  if (env.userAgent) p.ua = oneLine(env.userAgent);
  return p;
}

/** Text fields of the probe that may be shortened, with the lengths tried in turn. */
const SHRINK = [
  // first pass: generous
  { ua: 200, why: 160, ad: 160, au: 120, err: 240, tierWhy: 200, dec: 80 },
  { ua: 140, why: 100, ad: 110, au: 80, err: 160, tierWhy: 120, dec: 60 },
  { ua: 100, why: 70, ad: 80, au: 50, err: 100, tierWhy: 70, dec: 40 },
  { ua: 60, why: 40, ad: 50, au: 30, err: 60, tierWhy: 40, dec: 24 },
  { ua: 0, why: 24, ad: 30, au: 16, err: 40, tierWhy: 0, dec: 12 },
];

function shrunk(probe, caps, dropLimits) {
  const p = { ...probe };
  for (const key of ["ua", "why", "ad", "au", "err", "dec"]) {
    if (typeof p[key] !== "string") continue;
    const s = clip(p[key], caps[key]);
    if (s) p[key] = s;
    else delete p[key];
  }
  if (p.tier) {
    p.tier = { ...p.tier };
    const s = clip(p.tier.why, caps.tierWhy);
    if (s) p.tier.why = s;
    else delete p.tier.why;
    for (const key of ["on", "set"]) if (typeof p.tier[key] === "string") p.tier[key] = clip(p.tier[key], 24);
  }
  if (p.fmt) p.fmt = p.fmt.map((f) => (typeof f === "string" ? clip(f, 20) : f));
  if (p.cv) {
    p.cv = { ...p.cv };
    for (const key of ["f", "cs", "tm"]) if (typeof p.cv[key] === "string") p.cv[key] = clip(p.cv[key], 20);
  }
  if (typeof p.be === "string") p.be = clip(p.be, 12);
  if (dropLimits) delete p.lim;
  return p;
}

/**
 * The result code for a probe object, shortened until it is below RESULT_LIMIT.
 * @param {object} probe from buildProbe()
 * @param {number} [limit]
 * @returns {{code: string, probe: object}} the code and the (possibly shortened) object it contains
 */
export function makeResultCode(probe, limit = RESULT_LIMIT) {
  // Shorter and shorter texts; in the last pass the limits table goes as well.
  for (let pass = 0; pass <= SHRINK.length; pass++) {
    const last = pass === SHRINK.length;
    const p = shrunk(probe, SHRINK[last ? SHRINK.length - 1 : pass], last);
    const code = encodeResultCode(p);
    if (code.length < limit) return { code, probe: p };
  }
  // Nothing of the above fits (a limit far below the normal one): keep the essentials.
  const p = { v: 1, be: typeof probe.be === "string" ? clip(probe.be, 12) : null };
  if (probe.tier && typeof probe.tier.on === "string") p.tier = { on: clip(probe.tier.on, 12) };
  if (typeof probe.err === "string") p.err = clip(probe.err, 40);
  let code = encodeResultCode(p);
  if (code.length >= limit) code = encodeResultCode({ v: 1 });
  return { code, probe: p };
}
