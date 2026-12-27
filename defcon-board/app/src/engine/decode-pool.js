// Pool of module workers that download and decode tiles, with an in-thread fallback.
//
// Workers can fail to start (module workers unsupported, a sandbox that blocks them, a CSP) or die later.
// A worker that fails is dropped; when none is left the pool decodes on the calling thread instead, yielding
// between tiles so the page stays responsive. Callers only ever see exec().

import { runDecodeJob, errorFromMessage, DecodeError } from "./decode-job.js";

const yieldToEventLoop = () => new Promise((resolve) => setTimeout(resolve, 0));

export class DecodePool {
  /**
   * @param {object} [options]
   * @param {number} [options.size] number of workers (0 forces the in-thread fallback)
   * @param {number} [options.readyTimeoutMs] how long a worker may take to start before it is dropped
   * @param {(status: object) => void} [options.onStatus] called when the pool changes mode
   */
  constructor(options = {}) {
    const hc = (typeof navigator !== "undefined" && navigator.hardwareConcurrency) || 2;
    const wanted = options.size === undefined ? Math.max(1, Math.min(4, hc - 1)) : Math.max(0, options.size | 0);
    this.readyTimeoutMs = options.readyTimeoutMs || 8000;
    this.onStatus = options.onStatus || null;
    this.fallbackReason = null;
    this._workers = [];
    this._idleWaiters = [];
    this._nextId = 1;
    this._inlineActive = 0;
    this._inlineWaiters = [];
    this._destroyed = false;
    this._requested = wanted;
    if (wanted === 0) {
      this.fallbackReason = "workers disabled";
    } else if (typeof Worker !== "function") {
      this.fallbackReason = "Worker is not available";
    } else {
      for (let i = 0; i < wanted; i++) this._spawn();
      if (!this._workers.length && !this.fallbackReason) this.fallbackReason = "worker construction failed";
    }
  }

  /** "workers" while at least one worker is alive (or still starting), otherwise "inline". */
  get mode() {
    return this._workers.some((w) => w.alive) ? "workers" : "inline";
  }

  /** Number of jobs that can usefully run at once. */
  get concurrency() {
    const alive = this._workers.filter((w) => w.alive).length;
    return alive || 2;
  }

  get workerCount() {
    return this._workers.filter((w) => w.alive).length;
  }

  status() {
    return {
      mode: this.mode,
      workers: this.workerCount,
      requested: this._requested,
      fallbackReason: this.mode === "inline" ? this.fallbackReason : null,
    };
  }

  _spawn() {
    let worker;
    try {
      worker = new Worker(new URL("./decode-worker.js", import.meta.url), { type: "module", name: "defcon-decode" });
    } catch (err) {
      this.fallbackReason = `worker construction failed: ${err && err.message}`;
      return;
    }
    const w = { worker, alive: true, ready: false, busy: false, job: null, timer: null };
    w.timer = setTimeout(() => {
      if (!w.ready) this._kill(w, "worker did not start in time");
    }, this.readyTimeoutMs);
    worker.onmessage = (ev) => this._onMessage(w, ev.data);
    worker.onerror = (ev) => {
      if (ev && ev.preventDefault) ev.preventDefault();
      this._kill(w, `worker error: ${(ev && ev.message) || "failed to load"}`);
    };
    worker.onmessageerror = () => this._kill(w, "worker message could not be deserialized");
    this._workers.push(w);
  }

  _kill(w, reason) {
    if (!w.alive) return;
    w.alive = false;
    clearTimeout(w.timer);
    try {
      w.worker.terminate();
    } catch {
      /* already gone */
    }
    const job = w.job;
    w.job = null;
    w.busy = false;
    if (!this._destroyed) {
      this.fallbackReason = reason;
      if (this.onStatus) {
        try {
          this.onStatus(this.status());
        } catch {
          /* observer errors must not break the pool */
        }
      }
    }
    // The job that was running on this worker is retried elsewhere (another worker or inline).
    if (job) job.retry();
    // Callers waiting for an idle worker must re-evaluate: there may be none left.
    this._wakeIdleWaiters();
  }

  _onMessage(w, m) {
    if (!m || typeof m !== "object") return;
    if (m.type === "ready") {
      w.ready = true;
      clearTimeout(w.timer);
      this._wakeIdleWaiters();
      return;
    }
    const job = w.job;
    if (!job || m.id !== job.id) return;
    if (m.type === "progress") {
      if (job.onProgress) job.onProgress(m.loaded, m.total);
      return;
    }
    w.job = null;
    w.busy = false;
    job.detach();
    if (m.type === "done") {
      job.resolve({
        half: m.half,
        png: m.png || null,
        bytes: m.bytes,
        fetchMs: m.fetchMs,
        decodeMs: m.decodeMs,
        attempts: m.attempts,
        where: "worker",
      });
    } else {
      job.reject(errorFromMessage(m.error || {}));
    }
    this._wakeIdleWaiters();
  }

  _wakeIdleWaiters() {
    const waiters = this._idleWaiters;
    this._idleWaiters = [];
    for (const fn of waiters) fn();
  }

  /** Resolves with an idle ready worker, or null when no worker is (or will become) available. */
  async _acquire() {
    for (;;) {
      if (this._destroyed) return null;
      const alive = this._workers.filter((w) => w.alive);
      if (!alive.length) return null;
      const idle = alive.find((w) => w.ready && !w.busy);
      if (idle) {
        idle.busy = true;
        return idle;
      }
      await new Promise((resolve) => this._idleWaiters.push(resolve));
    }
  }

  async _execInline(job, hooks) {
    // At most two tiles in flight on the calling thread: downloads overlap, decoding is serial anyway.
    while (this._inlineActive >= 2) await new Promise((resolve) => this._inlineWaiters.push(resolve));
    this._inlineActive++;
    try {
      await yieldToEventLoop();
      const r = await runDecodeJob(job, hooks);
      r.where = "inline";
      return r;
    } finally {
      this._inlineActive--;
      const next = this._inlineWaiters.shift();
      if (next) next();
    }
  }

  /**
   * Run one decode job (see runDecodeJob for the job fields; job.url must be absolute).
   * @param {object} job
   * @param {{signal?: AbortSignal, onProgress?: (loaded: number, total: number) => void}} [hooks]
   */
  async exec(job, hooks = {}) {
    const { signal, onProgress } = hooks;
    for (;;) {
      if (this._destroyed) throw new DecodeError("aborted", "decode pool destroyed");
      if (signal && signal.aborted) throw new DecodeError("aborted", "aborted");
      const w = await this._acquire();
      if (!w) {
        if (this._destroyed) throw new DecodeError("aborted", "decode pool destroyed");
        return this._execInline(job, hooks);
      }
      const id = this._nextId++;
      const outcome = await new Promise((resolve) => {
        const onAbort = () => {
          try {
            w.worker.postMessage({ type: "cancel", id });
          } catch {
            /* worker gone */
          }
        };
        const entry = {
          id,
          onProgress,
          detach: () => signal && signal.removeEventListener("abort", onAbort),
          resolve: (value) => resolve({ value }),
          reject: (error) => resolve({ error }),
          retry: () => {
            entry.detach();
            resolve({ retry: true });
          },
        };
        w.job = entry;
        if (signal) signal.addEventListener("abort", onAbort, { once: true });
        try {
          w.worker.postMessage({ type: "decode", id, job });
        } catch (err) {
          // e.g. DataCloneError; treat the worker as broken and retry elsewhere
          this._kill(w, `postMessage failed: ${err && err.message}`);
        }
      });
      if (outcome.retry) continue;
      if (outcome.error) throw outcome.error;
      return outcome.value;
    }
  }

  destroy() {
    this._destroyed = true;
    for (const w of this._workers) {
      if (!w.alive) continue;
      w.alive = false;
      clearTimeout(w.timer);
      try {
        w.worker.terminate();
      } catch {
        /* ignore */
      }
      if (w.job) {
        const job = w.job;
        w.job = null;
        job.detach();
        job.reject(new DecodeError("aborted", "decode pool destroyed"));
      }
    }
    this._wakeIdleWaiters();
    const inl = this._inlineWaiters;
    this._inlineWaiters = [];
    for (const fn of inl) fn();
  }
}
