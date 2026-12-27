// One tile: fetch (with retry and stall detection), PNG16 decode, checksum verification, log16 -> half floats.
// Shared by the decode worker and the in-thread fallback, and usable under Node for tests.

import { buildLog16HalfLut } from "./half.js";
import { parsePng16, inflateIdat, unfilterRgb16, rgbBytesToHalfRgba, PngError } from "./png16.js";

export class DecodeError extends Error {
  /**
   * @param {string} code "network" | "http" | "png" | "checksum" | "aborted"
   * @param {string} message
   * @param {object} [extra] status, expected, got, attempts
   */
  constructor(code, message, extra = {}) {
    super(message);
    this.name = "DecodeError";
    this.code = code;
    Object.assign(this, extra);
  }
}

/** Plain-object form for postMessage. */
export function errorToMessage(err) {
  return {
    code: err && err.code ? String(err.code) : "error",
    message: err && err.message ? String(err.message) : String(err),
    status: err && err.status,
    expected: err && err.expected,
    got: err && err.got,
    attempts: err && err.attempts,
  };
}

export function errorFromMessage(m) {
  return new DecodeError(m.code || "error", m.message || "decode failed", {
    status: m.status,
    expected: m.expected,
    got: m.got,
    attempts: m.attempts,
  });
}

const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new DecodeError("aborted", "aborted"));
    const t = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new DecodeError("aborted", "aborted"));
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Download a file with progress. Rejects with DecodeError("network" | "http" | "aborted").
 * A transfer that delivers no bytes for `stallMs` is aborted and counts as a network error.
 */
async function download(url, { signal, onProgress, stallMs, cache }) {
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
  if (signal) {
    if (signal.aborted) throw new DecodeError("aborted", "aborted");
    signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    arm();
    let response;
    try {
      response = await fetch(url, { signal: ctrl.signal, cache: cache || "default", credentials: "same-origin" });
    } catch (err) {
      if (signal && signal.aborted) throw new DecodeError("aborted", "aborted");
      throw new DecodeError("network", stalled ? "connection stalled" : `network error: ${err && err.message}`);
    }
    if (!response.ok) {
      throw new DecodeError("http", `HTTP ${response.status}`, { status: response.status });
    }
    // Content-Length counts the bytes on the wire: with a Content-Encoding it says nothing about the body
    // that fetch() delivers, so it can only be used for progress and the completeness check without one.
    const encoding = (response.headers.get("content-encoding") || "").trim().toLowerCase();
    const total = !encoding || encoding === "identity" ? Number(response.headers.get("content-length")) || 0 : 0;
    if (!response.body || !response.body.getReader) {
      const buf = new Uint8Array(await response.arrayBuffer());
      if (onProgress) onProgress(buf.length, buf.length);
      return buf;
    }
    const reader = response.body.getReader();
    const chunks = [];
    let loaded = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        arm();
        chunks.push(value);
        loaded += value.length;
        if (onProgress) onProgress(loaded, total);
      }
    } catch (err) {
      if (signal && signal.aborted) throw new DecodeError("aborted", "aborted");
      throw new DecodeError("network", stalled ? "connection stalled" : `network error: ${err && err.message}`);
    }
    if (total && loaded !== total) {
      throw new DecodeError("network", `incomplete transfer: ${loaded} of ${total} bytes`);
    }
    if (chunks.length === 1) return chunks[0];
    const out = new Uint8Array(loaded);
    let o = 0;
    for (const c of chunks) {
      out.set(c, o);
      o += c.length;
    }
    return out;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Decode PNG bytes of one tile to half-float RGBA.
 * @param {Uint8Array} bytes PNG file
 * @param {{width: number, height: number, vmax: number, eps: number, sum: number}} tile manifest values
 * @param {{forceFallback?: boolean}} [options]
 * @returns {Promise<{half: Uint16Array, sum: number}>}
 */
export async function decodeTileBytes(bytes, tile, options = {}) {
  const { width, height, idat } = parsePng16(bytes);
  if (width !== tile.width || height !== tile.height) {
    throw new PngError(`PNG is ${width} x ${height}, manifest says ${tile.width} x ${tile.height}`);
  }
  const raw = await inflateIdat(idat, height * (width * 6 + 1), options);
  const rgb = unfilterRgb16(raw, width, height);
  const lut = buildLog16HalfLut(tile.vmax, tile.eps);
  const { half, sum } = rgbBytesToHalfRgba(rgb, width * height, lut);
  if (sum !== tile.sum >>> 0) {
    throw new DecodeError("checksum", `checksum mismatch: got ${sum}, manifest says ${tile.sum}`, {
      expected: tile.sum,
      got: sum,
    });
  }
  return { half, sum };
}

/** HTTP statuses worth another attempt (the server or the network may recover); 404 and the like are final. */
export const RETRYABLE_HTTP = new Set([408, 425, 429, 500, 502, 503, 504]);

/**
 * Run one decode job.
 *
 * job: { url?: string, buffer?: ArrayBuffer|Uint8Array, width, height, vmax, eps, sum,
 *        keepPng?: boolean, retries?: number, stallMs?: number, forceFallback?: boolean }
 * hooks: { signal?: AbortSignal, onProgress?: (loadedBytes, totalBytes) => void }
 *
 * Network errors and retryable HTTP statuses are retried with backoff. A PNG or checksum failure of a
 * downloaded file is retried once with the HTTP cache bypassed (a truncated or corrupted cache entry);
 * a second failure is final.
 *
 * @returns {Promise<{half: Uint16Array, png: Uint8Array|null, bytes: number, fetchMs: number, decodeMs: number,
 *                    attempts: number}>}
 */
export async function runDecodeJob(job, hooks = {}) {
  const { signal, onProgress } = hooks;
  const retries = job.retries === undefined ? 3 : job.retries;
  const stallMs = job.stallMs === undefined ? 30000 : job.stallMs;
  let attempt = 0;
  let contentRetried = false;
  let cache = "default";
  for (;;) {
    attempt++;
    let bytes;
    let fetchMs = 0;
    if (job.buffer) {
      bytes = job.buffer instanceof Uint8Array ? job.buffer : new Uint8Array(job.buffer);
    } else {
      const t0 = now();
      try {
        bytes = await download(job.url, { signal, onProgress, stallMs, cache });
      } catch (err) {
        const retryable = err.code === "network" || (err.code === "http" && RETRYABLE_HTTP.has(err.status));
        if (!retryable || attempt > retries) {
          err.attempts = attempt;
          throw err;
        }
        if (onProgress) onProgress(0, 0);
        await sleep(Math.min(4000, 250 * 2 ** (attempt - 1)), signal);
        continue;
      }
      fetchMs = now() - t0;
    }
    const t1 = now();
    try {
      // An in-place unfilter works on the inflated copy, so `bytes` stays intact for keepPng.
      const { half } = await decodeTileBytes(bytes, job, { forceFallback: job.forceFallback });
      if (signal && signal.aborted) throw new DecodeError("aborted", "aborted");
      return {
        half,
        png: job.keepPng ? bytes : null,
        bytes: bytes.length,
        fetchMs,
        decodeMs: now() - t1,
        attempts: attempt,
      };
    } catch (err) {
      if (err.code === "aborted") throw err;
      const isContent = err.code === "png" || err.code === "checksum";
      if (isContent && !job.buffer && !contentRetried) {
        contentRetried = true;
        cache = "reload";
        if (onProgress) onProgress(0, 0);
        continue;
      }
      err.attempts = attempt;
      if (!err.code) err.code = "png";
      throw err;
    }
  }
}
