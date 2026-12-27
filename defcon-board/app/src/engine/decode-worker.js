// Module worker: downloads and decodes tiles off the main thread.
//
// main -> worker   { type: "decode", id, job }      job: see runDecodeJob (url must be absolute)
//                  { type: "cancel", id }
// worker -> main   { type: "ready" }
//                  { type: "progress", id, loaded, total }
//                  { type: "done", id, half, png, bytes, fetchMs, decodeMs, attempts }   (buffers transferred)
//                  { type: "error", id, error: { code, message, ... } }

import { runDecodeJob, errorToMessage } from "./decode-job.js";

const running = new Map();

self.onmessage = async (ev) => {
  const m = ev.data;
  if (!m || typeof m !== "object") return;
  if (m.type === "cancel") {
    const ctrl = running.get(m.id);
    if (ctrl) ctrl.abort();
    return;
  }
  if (m.type !== "decode") return;
  const id = m.id;
  const ctrl = new AbortController();
  running.set(id, ctrl);
  let lastPost = 0;
  let lastLoaded = -1;
  const onProgress = (loaded, total) => {
    // Throttle: at most one message per 100 ms, but always report resets (retry) and completion.
    const t = performance.now();
    if (loaded !== 0 && loaded !== total && t - lastPost < 100) return;
    if (loaded === lastLoaded) return;
    lastPost = t;
    lastLoaded = loaded;
    self.postMessage({ type: "progress", id, loaded, total });
  };
  try {
    const r = await runDecodeJob(m.job, { signal: ctrl.signal, onProgress });
    const transfer = [r.half.buffer];
    let png = null;
    if (r.png) {
      // The download may be a view into a larger buffer; send a tight copy only in that case.
      png = r.png.byteOffset === 0 && r.png.byteLength === r.png.buffer.byteLength ? r.png : r.png.slice();
      transfer.push(png.buffer);
    }
    self.postMessage(
      { type: "done", id, half: r.half, png, bytes: r.bytes, fetchMs: r.fetchMs, decodeMs: r.decodeMs, attempts: r.attempts },
      transfer,
    );
  } catch (err) {
    self.postMessage({ type: "error", id, error: errorToMessage(err) });
  } finally {
    running.delete(id);
  }
};

self.postMessage({ type: "ready" });
