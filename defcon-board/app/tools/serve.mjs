#!/usr/bin/env node
// Static development server for app/ (no dependencies).
//
//   node app/tools/serve.mjs [--port 8080] [--host 127.0.0.1] [--root <dir>] [--throttle-kbps N] [--latency-ms N]
//                            [--no-cors]
//
// Serves on 127.0.0.1 (a secure context, which WebGPU needs), with correct MIME types and no caching, so a
// reload always shows the files on disk. Also exported as startServer() for the tests, which use the
// `intercept` hook for fault injection (slow transfers, broken tiles, altered manifests).
//
// Every response carries "Access-Control-Allow-Origin: *". The page needs it in one place only: inside a
// sandboxed frame without "allow-same-origin" a document has no origin of its own, and a browser then loads
// its modules, plates and sounds only from a server that allows any origin to read them. The files served
// here are the public files of the page, so nothing is given away that a visitor does not get anyway; with
// --root on a directory that holds anything else, pass --no-cors.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const APP_ROOT = path.resolve(HERE, "..");

export const MIME = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".opus": "audio/ogg",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".weba": "audio/webm",
  ".webm": "video/webm",
  ".mp4": "video/mp4",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".webmanifest": "application/manifest+json",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".wasm": "application/wasm",
  ".bin": "application/octet-stream",
  ".f32": "application/octet-stream",
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Sent with every response. */
const BASE_HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
/** Lets a page without an origin of its own (a sandboxed frame without allow-same-origin) read the files. */
export const CORS_HEADERS = { "Access-Control-Allow-Origin": "*" };

/**
 * Merge sets of headers, later ones first in rank. Names are compared without regard to case, and a header
 * set to null or undefined is left out: this is how an `intercept` takes a header of the server away.
 */
export function mergeHeaders(...sets) {
  const out = new Map();
  for (const set of sets) {
    for (const [name, value] of Object.entries(set || {})) {
      const key = name.toLowerCase();
      if (value === null || value === undefined) out.delete(key);
      else out.set(key, [name, value]);
    }
  }
  return Object.fromEntries(out.values());
}

/** Write a buffer at a limited rate (bytes per second), in small chunks so progress is observable. */
async function writeThrottled(res, buffer, bytesPerSecond) {
  const chunk = Math.max(1024, Math.round(bytesPerSecond / 20));
  for (let off = 0; off < buffer.length; off += chunk) {
    if (res.destroyed) return;
    const part = buffer.subarray(off, Math.min(buffer.length, off + chunk));
    if (!res.write(part)) await new Promise((resolve) => res.once("drain", resolve));
    await sleep((part.length / bytesPerSecond) * 1000);
  }
}

/**
 * Start the server.
 * @param {object} [options]
 * @param {string} [options.root] directory to serve (default: app/)
 * @param {number} [options.port] 0 picks a free port
 * @param {string} [options.host] default 127.0.0.1
 * @param {number} [options.throttleBps] limit every response to this many bytes per second
 * @param {number} [options.latencyMs] delay before every response
 * @param {boolean} [options.cors] false: do not send Access-Control-Allow-Origin (default: sent, see above)
 * @param {(ctx: {path: string, query: URLSearchParams, method: string, req: http.IncomingMessage}) => any} [options.intercept]
 *        may return (or resolve to) nothing (serve the file normally) or an object with any of
 *        { status, headers, body }  a complete response,
 *        { file }                   serve this absolute path instead,
 *        { delayMs, throttleBps }   slow this response down,
 *        { transform(buffer) }      rewrite the file content,
 *        { destroy: true }          drop the connection before any response (browsers retry such requests
 *                                   by themselves on another connection),
 *        { truncate: n }            answer 200 with the full Content-Length, send only the first n bytes and
 *                                   drop the connection (a download that dies half way),
 *        { hang: true }             take the request and never answer it (a server that has stopped talking;
 *                                   the connection stays open until the client or close() ends it),
 *        { stallAfter: n }          answer 200 with the full Content-Length, send only the first n bytes and
 *                                   then nothing more, with the connection left open (a stalled download).
 *        `headers` may be combined with the file modes; a header set to null there is not sent at all.
 * @returns {Promise<{url: string, port: number, host: string, log: Array<{path: string, method: string, t: number}>, startedAt: number, close(): Promise<void>}>}
 *          log: every request, `t` milliseconds after `startedAt` (Date.now() when the server was created)
 */
export async function startServer(options = {}) {
  const root = path.resolve(options.root || APP_ROOT);
  const host = options.host || "127.0.0.1";
  const log = [];
  const sockets = new Set();
  const t0 = Date.now();
  const base = options.cors === false ? BASE_HEADERS : { ...BASE_HEADERS, ...CORS_HEADERS };
  const send = (res, status, headers, body) => {
    res.writeHead(status, mergeHeaders(base, headers));
    res.end(body);
  };

  const handler = async (req, res) => {
    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host || host}`);
    } catch {
      return send(res, 400, { "Content-Type": "text/plain; charset=utf-8" }, "bad request\n");
    }
    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return send(res, 400, { "Content-Type": "text/plain; charset=utf-8" }, "bad request\n");
    }
    log.push({ path: pathname + url.search, method: req.method, t: Date.now() - t0 });
    if (req.method !== "GET" && req.method !== "HEAD") {
      return send(res, 405, { "Content-Type": "text/plain; charset=utf-8", Allow: "GET, HEAD" }, "method not allowed\n");
    }

    let over = null;
    if (options.intercept) {
      try {
        over = (await options.intercept({ path: pathname, query: url.searchParams, method: req.method, req })) || null;
      } catch (err) {
        return send(res, 500, { "Content-Type": "text/plain; charset=utf-8" }, `intercept failed: ${err.message}\n`);
      }
    }
    if (over && over.destroy) {
      req.socket.destroy();
      return;
    }
    if (over && over.hang) return; // (the socket is closed by the client, or by close())
    const delay = (over && over.delayMs) || options.latencyMs || 0;
    if (delay) await sleep(delay);
    if (over && (over.status !== undefined || over.body !== undefined)) {
      const body = over.body === undefined ? "" : Buffer.isBuffer(over.body) ? over.body : Buffer.from(String(over.body));
      return send(res, over.status || 200, { "Content-Type": "application/octet-stream", "Content-Length": body.length, ...(over.headers || {}) }, req.method === "HEAD" ? undefined : body);
    }

    let file;
    if (over && over.file) {
      file = path.resolve(over.file);
    } else {
      if (pathname.includes("\0")) return send(res, 400, { "Content-Type": "text/plain; charset=utf-8" }, "bad request\n");
      file = path.resolve(root, "." + path.posix.normalize("/" + pathname));
      if (file !== root && !file.startsWith(root + path.sep)) {
        return send(res, 403, { "Content-Type": "text/plain; charset=utf-8" }, "forbidden\n");
      }
    }
    let stat;
    try {
      stat = await fs.promises.stat(file);
      if (stat.isDirectory()) {
        if (!pathname.endsWith("/")) {
          // Relative URLs in the page only resolve correctly below a trailing slash.
          return send(res, 301, { Location: pathname + "/" + url.search }, "");
        }
        file = path.join(file, "index.html");
        stat = await fs.promises.stat(file);
      }
    } catch {
      return send(res, 404, { "Content-Type": "text/plain; charset=utf-8" }, `not found: ${pathname}\n`);
    }
    const type = MIME[path.extname(file).toLowerCase()] || "application/octet-stream";
    const throttle = (over && over.throttleBps) || options.throttleBps || 0;
    const headers = mergeHeaders(base, { "Content-Type": type }, over && over.headers);

    if (over && (over.truncate !== undefined || over.stallAfter !== undefined)) {
      let buffer;
      try {
        buffer = await fs.promises.readFile(file);
      } catch {
        return send(res, 404, { "Content-Type": "text/plain; charset=utf-8" }, `not found: ${pathname}\n`);
      }
      const cut = over.truncate !== undefined;
      const n = Math.max(0, Math.min(buffer.length - 1, Math.floor(cut ? over.truncate : over.stallAfter)));
      res.writeHead(200, mergeHeaders(headers, { "Content-Length": buffer.length }));
      res.flushHeaders();
      if (n > 0) res.write(buffer.subarray(0, n));
      if (cut) setTimeout(() => req.socket.destroy(), 30);
      return;
    }

    if (throttle || (over && over.transform)) {
      let buffer;
      try {
        buffer = await fs.promises.readFile(file);
      } catch {
        return send(res, 404, { "Content-Type": "text/plain; charset=utf-8" }, `not found: ${pathname}\n`);
      }
      if (over && over.transform) buffer = Buffer.from(await over.transform(buffer));
      res.writeHead(200, mergeHeaders(headers, { "Content-Length": buffer.length }));
      if (req.method === "HEAD") return res.end();
      if (throttle) await writeThrottled(res, buffer, throttle);
      else res.write(buffer);
      return res.end();
    }

    // Byte ranges (media elements ask for them; Safari insists). One range per request.
    const common = mergeHeaders({ "Accept-Ranges": "bytes" }, headers);
    const range = parseRange(req.headers.range, stat.size);
    if (range === "invalid") {
      return send(res, 416, { "Content-Type": "text/plain; charset=utf-8", "Content-Range": `bytes */${stat.size}` }, "range not satisfiable\n");
    }
    if (range) {
      res.writeHead(206, mergeHeaders(common, { "Content-Range": `bytes ${range.start}-${range.end}/${stat.size}`, "Content-Length": range.end - range.start + 1 }));
      if (req.method === "HEAD") return res.end();
      const part = fs.createReadStream(file, { start: range.start, end: range.end });
      part.on("error", () => res.destroy());
      part.pipe(res);
      return;
    }
    res.writeHead(200, mergeHeaders(common, { "Content-Length": stat.size }));
    if (req.method === "HEAD") return res.end();
    const stream = fs.createReadStream(file);
    stream.on("error", () => res.destroy());
    stream.pipe(res);
  };

  const server = http.createServer((req, res) => {
    handler(req, res).catch((err) => {
      if (!res.headersSent) send(res, 500, { "Content-Type": "text/plain; charset=utf-8" }, `server error: ${err.message}\n`);
      else res.destroy();
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port || 0, host, resolve);
  });
  const port = server.address().port;
  return {
    url: `http://${host}:${port}/`,
    port,
    host,
    root,
    log,
    /** Date.now() at the start: `startedAt + entry.t` is when a request of the log arrived. */
    startedAt: t0,
    close: () =>
      new Promise((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

/**
 * Parse a Range header for a file of `size` bytes.
 * @returns {null | "invalid" | {start: number, end: number}} null: no (usable) range, serve the whole file
 */
export function parseRange(header, size) {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m || (m[1] === "" && m[2] === "")) return null; // several ranges or another unit: ignore the header
  let start;
  let end;
  if (m[1] === "") {
    const n = Number(m[2]); // the last n bytes
    if (n === 0) return "invalid";
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return "invalid";
  return { start, end };
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`missing value for ${a}`);
      return argv[++i];
    };
    if (a === "--port" || a === "-p") out.port = Number(next());
    else if (a === "--host") out.host = next();
    else if (a === "--root") out.root = next();
    else if (a === "--throttle-kbps") out.throttleBps = Number(next()) * 125;
    else if (a === "--latency-ms") out.latencyMs = Number(next());
    else if (a === "--no-cors") out.cors = false;
    else if (a === "--help" || a === "-h") out.help = true;
    else throw new Error(`unknown argument ${a}`);
  }
  return out;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  if (args.help) {
    console.log("usage: node app/tools/serve.mjs [--port 8080] [--host 127.0.0.1] [--root <dir>] [--throttle-kbps N] [--latency-ms N] [--no-cors]");
    console.log("  --no-cors  do not send Access-Control-Allow-Origin (the page then does not start in a sandboxed frame without allow-same-origin)");
    process.exit(0);
  }
  if (args.port === undefined) args.port = 8080;
  if (!Number.isInteger(args.port) || args.port < 0 || args.port > 65535) {
    console.error("--port must be an integer between 0 and 65535");
    process.exit(2);
  }
  startServer(args).then(
    (s) => {
      console.log(`serving ${s.root}`);
      console.log(`  ${s.url}`);
      if (args.throttleBps) console.log(`  throttled to ${Math.round(args.throttleBps / 125)} kbit/s`);
      if (args.cors === false) console.log("  without Access-Control-Allow-Origin");
      const stop = () => s.close().then(() => process.exit(0));
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
    },
    (err) => {
      console.error(err.code === "EADDRINUSE" ? `port ${args.port} is already in use (try --port 0)` : err.message);
      process.exit(1);
    },
  );
}
