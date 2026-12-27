// One plate tier while it is loaded and shown: tile download / decode / upload in the load order of
// RUNTIME_SPEC section 4, progress accounting, failures, and the data kept for device-loss recovery.
//
// Tile states:  pending -> loading -> ready | failed
//               loading -> decoded     (the GPU was lost between decode and upload; rebuild() uploads it)
//               ready   -> restoring   (rebuild() after a device loss) -> ready | pending
//
// An emitter is "ready" when every one of its tiles is settled (ready or failed). Until then the engine
// treats its weight as zero. A failed tile contributes nothing: the picture is shown without it.

import { loadClass } from "./manifest.js";
import { RETRYABLE_HTTP } from "./decode-job.js";

const now = () => performance.now();

/** Failures that may succeed when tried again later: network trouble and server errors, not a 404. */
const isTransient = (err) => !!err && (err.code === "network" || (err.code === "http" && RETRYABLE_HTTP.has(err.status)));

export class Tier {
  /**
   * @param {object} o
   * @param {{tier: string, url: string, width: number, height: number}} o.info entry of the plate index
   * @param {object} o.manifest validated manifest (manifest.js)
   * @param {object} o.backend compositor backend
   * @param {import("./decode-pool.js").DecodePool} o.pool
   * @param {"half"|"png"|"none"} o.retain what to keep in memory for device-loss recovery
   * @param {(emitterIndex: number) => boolean} o.isLit true when the emitter currently has a non-zero weight
   * @param {object} o.hooks { onChange(tier), onProgress(tier), onTileFailed(tier, failure), onComplete(tier),
   *        onTileRecovered(tier, tileIndex) } - onTileFailed gets failure.repeat = true when the same tile
   *        failed the same way before (a retry that did not help)
   * @param {object} [o.job] extra decode job fields (retries, stallMs, forceFallback)
   */
  constructor(o) {
    this.name = o.info.tier;
    this.info = o.info;
    this.manifest = o.manifest;
    this.backend = o.backend;
    this.pool = o.pool;
    this.retain = o.retain;
    this.isLit = o.isLit;
    this.hooks = o.hooks;
    this.jobExtra = o.job || {};
    const m = this.manifest;
    this.width = m.width;
    this.height = m.height;
    this.tiles = m.tiles.map((t) => ({
      state: "pending",
      loaded: 0,
      // progress weight: the file size, or a size-based guess when the manifest does not give one
      weight: t.bytes > 0 ? t.bytes : 1 + t.size[0] * t.size[1],
      half: null,
      png: null,
      error: null,
      reported: null, // code of the failure last reported for this tile (repeats are not reported again)
    }));
    this.totalBytes = this.tiles.reduce((s, t) => s + t.weight, 0);
    this.emitterReady = new Uint8Array(m.emitters.length);
    m.emitters.forEach((e, i) => {
      if (!e.tileIndices.length) this.emitterReady[i] = 1;
    });
    this.handle = this.backend.createPlate({ width: m.width, height: m.height, tiles: m.tiles });
    this.abort = new AbortController();
    this.inFlight = 0;
    this.started = false;
    this.complete = false;
    this.destroyed = false;
    this.paused = false;
    this.announced = false; // the engine has reported this tier as ready
    this.retryRound = 0;
    this._retryTimer = 0;
    this._rebuildGeneration = 0;
    /** @type {Array<{tier: string, tile: number, id: string, file: string, code: string, message: string}>} */
    this.failures = [];
    this.stats = { startMs: 0, loadMs: 0, decodeMs: 0, fetchMs: 0, uploadMs: 0, bytes: 0, tiles: 0, inline: 0, attempts: 0 };
    // weight arrays for the backend (r, g, b, active per tile); `weights` is what was last sent
    this.weights = new Float32Array(m.tiles.length * 4);
    this._nextWeights = new Float32Array(m.tiles.length * 4);
    this.weightsValid = false;
  }

  // --------------------------------------------------------------------------------------------------------
  // progress

  get loadedBytes() {
    let n = 0;
    for (const t of this.tiles) n += t.state === "ready" || t.state === "failed" ? t.weight : Math.min(t.loaded, t.weight);
    return n;
  }

  get settledTiles() {
    let n = 0;
    for (const t of this.tiles) if (t.state === "ready" || t.state === "failed") n++;
    return n;
  }

  get readyEmitters() {
    let n = 0;
    for (const r of this.emitterReady) n += r;
    return n;
  }

  /** Emitters with a non-zero weight whose tiles are not all present (still loading, or failed). */
  pendingLitEmitters() {
    let n = 0;
    for (let e = 0; e < this.emitterReady.length; e++) if (!this.emitterReady[e] && this.isLit(e)) n++;
    return n;
  }

  // --------------------------------------------------------------------------------------------------------
  // weights

  /**
   * Fill the per-tile weight array from emitter weights.
   * @param {Map<string, number[]>} weights emitter id -> [r, g, b] (only non-zero entries)
   * @returns {boolean} true when the array differs from what was last built
   */
  updateWeights(weights) {
    const out = this._nextWeights;
    const m = this.manifest;
    for (let e = 0; e < m.emitters.length; e++) {
      const em = m.emitters[e];
      const w = this.emitterReady[e] ? weights.get(em.id) : undefined;
      for (const t of em.tileIndices) {
        const o = 4 * t;
        if (w && this.tiles[t].state === "ready") {
          out[o] = w[0];
          out[o + 1] = w[1];
          out[o + 2] = w[2];
          out[o + 3] = 1;
        } else {
          out[o] = out[o + 1] = out[o + 2] = out[o + 3] = 0;
        }
      }
    }
    let changed = !this.weightsValid;
    if (!changed) {
      const prev = this.weights;
      for (let i = 0; i < out.length; i++) {
        if (out[i] !== prev[i]) {
          changed = true;
          break;
        }
      }
    }
    if (changed) {
      this._nextWeights = this.weights;
      this.weights = out;
      this.weightsValid = true;
    }
    return changed;
  }

  // --------------------------------------------------------------------------------------------------------
  // loading

  start() {
    if (this.started || this.destroyed) return;
    this.started = true;
    this.stats.startMs = now();
    if (!this.tiles.length) {
      queueMicrotask(() => this._checkComplete());
      return;
    }
    this._pump();
  }

  /** Index of the pending tile to load next: load class first (evaluated now), then manifest order. */
  _next() {
    const m = this.manifest;
    let best = -1;
    let bestClass = Infinity;
    for (let i = 0; i < this.tiles.length; i++) {
      if (this.tiles[i].state !== "pending") continue;
      const e = m.tiles[i].emitter;
      const c = loadClass(m.emitters[e], this.isLit(e));
      if (c < bestClass) {
        bestClass = c;
        best = i;
        if (c === 0) break;
      }
    }
    return best;
  }

  _pump() {
    if (this.destroyed || this.paused || !this.started) return;
    while (this.inFlight < this.pool.concurrency) {
      const i = this._next();
      if (i < 0) break;
      this._load(i);
    }
  }

  async _load(i) {
    const t = this.manifest.tiles[i];
    const s = this.tiles[i];
    s.state = "loading";
    s.loaded = 0;
    s.error = null;
    this.inFlight++;
    try {
      const maxSize = this.backend.limits.maxTextureSize;
      if (maxSize && (t.size[0] > maxSize || t.size[1] > maxSize)) {
        const err = new Error(`the tile is ${t.size[0]} x ${t.size[1]}, larger than the GPU texture limit ${maxSize}`);
        err.code = "gpu-limit";
        throw err;
      }
      const r = await this.pool.exec(
        {
          url: t.url,
          width: t.size[0],
          height: t.size[1],
          vmax: t.vmax,
          eps: this.manifest.codec.eps,
          sum: t.sum,
          keepPng: this.retain === "png",
          ...this.jobExtra,
        },
        {
          signal: this.abort.signal,
          onProgress: (loaded) => {
            s.loaded = loaded;
            this.hooks.onProgress(this);
          },
        },
      );
      if (this.destroyed) return;
      const st = this.stats;
      st.decodeMs += r.decodeMs;
      st.fetchMs += r.fetchMs;
      st.bytes += r.bytes;
      st.tiles++;
      st.attempts += r.attempts;
      if (r.where === "inline") st.inline++;
      if (this.retain === "png") s.png = r.png;
      try {
        await this._upload(i, r.half);
      } catch (err) {
        if (err && err.code === "lost") {
          // Keep the decoded data: rebuild() uploads it once the GPU is back.
          s.half = r.half;
          s.state = "decoded";
          return;
        }
        throw err;
      }
      if (this.destroyed) return;
      s.half = this.retain === "half" ? r.half : null;
      s.state = "ready";
      if (s.reported) {
        s.reported = null;
        if (this.hooks.onTileRecovered) this.hooks.onTileRecovered(this, i);
      }
    } catch (err) {
      if (this.destroyed || (err && err.code === "aborted")) return;
      this._fail(i, err);
    } finally {
      this.inFlight--;
      if (!this.destroyed) {
        this._settle(i);
        this._pump();
      }
    }
  }

  async _upload(i, half) {
    const t0 = now();
    await this.backend.uploadTile(this.handle, i, half);
    this.stats.uploadMs += now() - t0;
  }

  _fail(i, err) {
    const t = this.manifest.tiles[i];
    const s = this.tiles[i];
    s.state = "failed";
    s.error = err;
    s.half = null;
    s.png = null;
    const code = (err && err.code) || "error";
    const failure = {
      tier: this.name,
      tile: i,
      id: t.id,
      file: t.file,
      code,
      message: (err && err.message) || String(err),
      status: err && err.status,
      expected: err && err.expected,
      got: err && err.got,
      transient: isTransient(err),
      repeat: s.reported === code,
    };
    s.reported = code;
    this.failures.push(failure);
    this.hooks.onTileFailed(this, failure);
  }

  /** After tile i changed state: update its emitter, report, detect completion. */
  _settle(i) {
    const m = this.manifest;
    const e = m.tiles[i].emitter;
    // An emitter counts only when all its tiles are present (spec section 4): with a tile that failed it stays
    // at zero, so it is never shown in part (a glow without its source, or the other way round).
    const ready = m.emitters[e].tileIndices.every((k) => this.tiles[k].state === "ready") ? 1 : 0;
    const was = this.emitterReady[e];
    this.emitterReady[e] = ready;
    this.hooks.onProgress(this);
    // The picture changes when an emitter appears, and when one that was shown loses a tile (a tile that
    // could not be brought back after a device loss).
    if (ready !== was) this.hooks.onChange(this);
    this._checkComplete();
  }

  _checkComplete() {
    if (this.destroyed || this.complete) return;
    for (const t of this.tiles) if (t.state !== "ready" && t.state !== "failed") return;
    this.complete = true;
    this.stats.loadMs = now() - this.stats.startMs;
    this.hooks.onComplete(this);
  }

  /** Failures that may succeed on a later attempt (network trouble). */
  transientFailures() {
    return this.failures.filter((f) => f.transient && this.tiles[f.tile].state === "failed");
  }

  /** Try the transiently failed tiles again after `delayMs`. */
  scheduleRetry(delayMs) {
    clearTimeout(this._retryTimer);
    this._retryTimer = setTimeout(() => this.retryFailed(), delayMs);
  }

  /** Queue the tiles that failed for transient reasons again. Returns how many were queued. */
  retryFailed() {
    clearTimeout(this._retryTimer);
    if (this.destroyed) return 0;
    let n = 0;
    for (const f of this.transientFailures()) {
      const s = this.tiles[f.tile];
      s.state = "pending";
      s.loaded = 0;
      s.error = null;
      n++;
    }
    if (n) {
      this.failures = this.failures.filter((f) => this.tiles[f.tile].state === "failed");
      this.complete = false;
      this.retryRound++;
      this.hooks.onProgress(this);
      this._pump();
    }
    return n;
  }

  // --------------------------------------------------------------------------------------------------------
  // device loss

  /** The GPU is gone: stop starting new work (downloads in flight finish and keep their data). */
  pause() {
    this.paused = true;
  }

  /**
   * The backend has a new device / context: create a new plate and bring every tile that was on the GPU back,
   * from the retained half floats, the retained PNG bytes, or by fetching it again.
   */
  async rebuild() {
    if (this.destroyed) return;
    const m = this.manifest;
    const generation = ++this._rebuildGeneration; // a newer rebuild() supersedes this one
    const current = () => !this.destroyed && generation === this._rebuildGeneration;
    this.handle = this.backend.createPlate({ width: m.width, height: m.height, tiles: m.tiles });
    this.weightsValid = false;
    const todo = [];
    this.tiles.forEach((s, i) => {
      if (s.state === "ready" || s.state === "decoded" || s.state === "restoring") {
        s.state = "restoring";
        todo.push(i);
      }
    });
    this.emitterReady.fill(0);
    m.emitters.forEach((e, i) => {
      if (!e.tileIndices.length) this.emitterReady[i] = 1;
    });
    this.complete = false;
    // Most important emitters first, so the picture comes back in the usual order.
    todo.sort((a, b) => {
      const ea = m.tiles[a].emitter;
      const eb = m.tiles[b].emitter;
      return loadClass(m.emitters[ea], this.isLit(ea)) - loadClass(m.emitters[eb], this.isLit(eb)) || a - b;
    });
    let next = 0;
    const worker = async () => {
      while (next < todo.length && current()) {
        const i = todo[next++];
        const s = this.tiles[i];
        const t = m.tiles[i];
        if (s.half) {
          await this._upload(i, s.half);
          if (!current()) return;
          if (this.retain !== "half") s.half = null;
          s.state = "ready";
        } else if (s.png) {
          const r = await this.pool.exec(
            { buffer: s.png, width: t.size[0], height: t.size[1], vmax: t.vmax, eps: m.codec.eps, sum: t.sum, ...this.jobExtra },
            { signal: this.abort.signal },
          );
          if (!current()) return;
          await this._upload(i, r.half);
          if (!current()) return;
          s.state = "ready";
        } else {
          s.state = "pending"; // fetched again by the pump (normally from the HTTP cache)
          s.loaded = 0;
        }
        if (s.state === "ready") this._settle(i);
      }
    };
    const lanes = Math.max(1, Math.min(4, this.pool.concurrency));
    try {
      await Promise.all(Array.from({ length: lanes }, worker));
    } catch (err) {
      if (!current()) return;
      // Lost again: whatever is still marked "restoring" is picked up by the next rebuild(). Any other
      // failure (retained bytes that no longer decode, out of memory): fetch those tiles again.
      if (!(err && err.code === "lost")) {
        for (const i of todo) {
          const s = this.tiles[i];
          if (s.state === "restoring") {
            s.state = "pending";
            s.half = null;
            s.png = null;
            s.loaded = 0;
          }
        }
      } else {
        throw err;
      }
    }
    if (!current()) return;
    this.paused = false;
    this._checkComplete();
    this._pump();
  }

  /** Bytes of decoded / compressed tile data kept in memory for recovery. */
  retainedBytes() {
    let n = 0;
    for (const s of this.tiles) {
      if (s.half) n += s.half.byteLength;
      if (s.png) n += s.png.byteLength;
    }
    return n;
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    clearTimeout(this._retryTimer);
    this.abort.abort();
    try {
      this.backend.destroyPlate(this.handle);
    } catch {
      /* the device may be gone */
    }
    for (const s of this.tiles) {
      s.half = null;
      s.png = null;
    }
  }
}
