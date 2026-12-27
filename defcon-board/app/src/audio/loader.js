/**
 * Download of one sound file for the audio engine, written for bad networks:
 *   - a watchdog aborts a transfer that delivers no data for `inactivityMs` (a slow but moving download is
 *     never cut off, however long it takes),
 *   - transient failures (network error, time-out, HTTP 408/425/429/5xx, a truncated body) are retried
 *     with growing pauses; permanent ones (HTTP 404, a body that is not a WAV file) fail at once,
 *   - the caller gets a LoadError with a short readable message, never a hanging promise.
 * No DOM. `fetch`, the pause and the limits are parameters, so the tests run this under Node.
 */

export class LoadError extends Error {
  /**
   * @param {string} message
   * @param {{ permanent?: boolean, status?: number, reason?: string }} [detail] permanent: a retry cannot
   *        help; reason: the cause in a few words that are the same in every browser, for texts that a
   *        person reads ('network error', 'connection stalled', 'incomplete transfer', 'HTTP 404',
   *        'not a sound file')
   */
  constructor(message, { permanent = false, status = 0, reason = '' } = {}) {
    super(message);
    this.name = 'LoadError';
    this.permanent = permanent;
    this.status = status;
    this.reason = reason || (status ? `HTTP ${status}` : 'network error');
  }
}

/** Pauses before the 2nd, 3rd, ... attempt, milliseconds. */
export const RETRY_PAUSES_MS = Object.freeze([400, 1500, 4000]);
/** Default number of attempts per file. */
export const ATTEMPTS = 3;
/** A transfer without any data for this long is aborted. */
export const INACTIVITY_MS = 20000;

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** HTTP status codes worth a retry. */
function transientStatus(status) {
  return status === 408 || status === 425 || status === 429 || status >= 500 || status === 0;
}

/**
 * What kind of file the bytes are, as far as the engine cares:
 *   'ok'         a RIFF/WAVE file that is complete according to its own header
 *   'truncated'  a RIFF/WAVE file that ends early (retry)
 *   'foreign'    something else, for example the HTML page of a server that answers every path with 200
 */
export function inspectWavBytes(bytes) {
  if (!bytes || bytes.byteLength < 12) return bytes && bytes.byteLength > 0 && looksLikeRiffStart(bytes) ? 'truncated' : 'foreign';
  const tag = (o) => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return 'foreign';
  const riffSize = (bytes[4] | (bytes[5] << 8) | (bytes[6] << 16) | (bytes[7] << 24)) >>> 0;
  // 0 and 0xFFFFFFFF are written by streaming encoders that never came back to fill the size in
  if (riffSize === 0 || riffSize === 0xffffffff) return 'ok';
  return riffSize + 8 > bytes.byteLength ? 'truncated' : 'ok';
}

function looksLikeRiffStart(bytes) {
  const want = [0x52, 0x49, 0x46, 0x46]; // "RIFF"
  for (let i = 0; i < Math.min(4, bytes.byteLength); i++) if (bytes[i] !== want[i]) return false;
  return true;
}

/** One attempt: the whole body as a Uint8Array, or a LoadError. */
async function attempt(url, fetchFn, inactivityMs) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  let giveUp = null;
  // Rejects when the watchdog fires. Raced against every wait, so a transfer that cannot be aborted
  // (no AbortController, or a fetch that ignores the signal) still ends.
  const watchdog = new Promise((_, reject) => { giveUp = reject; });
  watchdog.catch(() => {});
  const arm = () => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      giveUp(new LoadError(`no data for ${inactivityMs >= 1000 ? `${Math.round(inactivityMs / 100) / 10} s` : `${Math.round(inactivityMs)} ms`}`, { reason: 'connection stalled' }));
      try { if (controller) controller.abort(); } catch { /* nothing to abort */ }
    }, inactivityMs);
  };
  arm();
  try {
    const response = await Promise.race([
      Promise.resolve().then(() => fetchFn(url, controller ? { signal: controller.signal } : undefined)),
      watchdog,
    ]);
    if (!response || typeof response !== 'object') throw new LoadError('no response');
    if (!response.ok) {
      const status = typeof response.status === 'number' ? response.status : 0;
      throw new LoadError(`HTTP ${status}`, { status, permanent: !transientStatus(status) });
    }
    arm();
    const reader = response.body && typeof response.body.getReader === 'function' ? response.body.getReader() : null;
    if (!reader) return new Uint8Array(await Promise.race([response.arrayBuffer(), watchdog]));
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await Promise.race([reader.read(), watchdog]);
        if (done) break;
        if (value && value.byteLength) {
          chunks.push(value);
          total += value.byteLength;
          arm();
        }
      }
    } catch (err) {
      try { const c = reader.cancel(); if (c && c.catch) c.catch(() => {}); } catch { /* already closed */ }
      throw err;
    }
    const bytes = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.byteLength; }
    return bytes;
  } catch (err) {
    if (err instanceof LoadError) throw err;
    throw new LoadError(err && err.message ? String(err.message) : String(err));
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/**
 * Download a WAV file.
 * @param {string} url
 * @param {object} [options]
 * @param {Function} [options.fetch]         fetch implementation (default: the global one)
 * @param {number}   [options.attempts]      attempts in total (default 3)
 * @param {number[]} [options.pausesMs]      pauses between attempts (the last one repeats)
 * @param {number}   [options.inactivityMs]  watchdog (default 20 s)
 * @param {Function} [options.sleep]         (ms) => Promise, for the pauses
 * @param {Function} [options.onRetry]       ({ url, attempt, error }) => void, before each pause
 * @param {Function} [options.cancelled]     () => boolean, checked before every attempt
 * @returns {Promise<{ bytes: Uint8Array, attempts: number }>}
 */
export async function fetchWavBytes(url, options = {}) {
  const fetchFn = typeof options.fetch === 'function' ? options.fetch
    : (typeof fetch === 'function' ? (u, init) => fetch(u, init) : null);
  if (!fetchFn) throw new LoadError('fetch is not available', { permanent: true, reason: 'this browser cannot download files' });
  const attempts = Math.max(1, (options.attempts ?? ATTEMPTS) | 0);
  const pauses = Array.isArray(options.pausesMs) && options.pausesMs.length ? options.pausesMs : RETRY_PAUSES_MS;
  const inactivityMs = options.inactivityMs > 0 ? options.inactivityMs : INACTIVITY_MS;
  const sleep = typeof options.sleep === 'function' ? options.sleep : defaultSleep;
  let lastError = null;
  for (let n = 1; n <= attempts; n++) {
    if (typeof options.cancelled === 'function' && options.cancelled()) throw new LoadError('cancelled', { permanent: true, reason: 'cancelled' });
    try {
      const bytes = await attempt(url, fetchFn, inactivityMs);
      const kind = inspectWavBytes(bytes);
      if (kind === 'foreign') {
        throw new LoadError(bytes.byteLength ? 'not a WAV file' : 'empty file', { permanent: bytes.byteLength > 0, reason: bytes.byteLength ? 'not a sound file' : 'empty file' });
      }
      if (kind === 'truncated') throw new LoadError(`incomplete file (${bytes.byteLength} bytes)`, { reason: 'incomplete transfer' });
      return { bytes, attempts: n };
    } catch (err) {
      lastError = err instanceof LoadError ? err : new LoadError(String(err && err.message ? err.message : err));
      if (lastError.permanent || n === attempts) break;
      if (typeof options.onRetry === 'function') {
        try { options.onRetry({ url, attempt: n, error: lastError }); } catch { /* a reporting problem must not stop the download */ }
      }
      await sleep(pauses[Math.min(n - 1, pauses.length - 1)]);
    }
  }
  throw lastError;
}
