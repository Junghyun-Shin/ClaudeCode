// Headless Chromium for the engine tests: Playwright (preinstalled, never downloaded here), the static
// server of app/tools/serve.mjs with a switchable fault-injection hook, and helpers for the harness page.

import { createRequire } from "node:module";
import path from "node:path";
import { startServer } from "../../tools/serve.mjs";
import { APP_ROOT } from "./paths.mjs";
import { decodePng8, pngToRgb8 } from "./png8.mjs";

const require = createRequire(import.meta.url);

/**
 * Launch arguments (RUNTIME_SPEC section 10): WebGPU on SwiftShader needs the two "unsafe" switches;
 * presenting to a canvas needs ANGLE on Vulkan/SwiftShader. The colour profile is pinned to sRGB so that
 * screenshots contain the canvas values unchanged.
 */
export const CHROMIUM_ARGS = [
  "--enable-unsafe-webgpu",
  "--enable-unsafe-swiftshader",
  "--use-angle=vulkan",
  "--use-vulkan=swiftshader",
  "--enable-features=Vulkan",
  "--force-color-profile=srgb",
];

export const HARNESS_PATH = "tests/lib/engine-harness.html";

/** URL prefix (below the server root) under which openBrowser({ mounts }) serves extra directories. */
export const MOUNT_PREFIX = "__mount/";

function loadPlaywright() {
  try {
    return require("playwright");
  } catch (err) {
    throw new Error(`Playwright is not installed (${err.message}). The browser tests need it; do not run "playwright install" here.`);
  }
}

/**
 * Start the server and the browser.
 * @param {object} [options]
 * @param {string[]} [options.args] extra Chromium arguments
 * @param {Object<string, string>} [options.mounts] name -> directory, served read-only at `__mount/<name>/`
 *        (test plates that live outside app/; from the harness page: platesUrl "../../__mount/<name>/")
 * @returns {Promise<{server: object, browser: object, url: string, setIntercept(fn): void,
 *                    openHarness(o?): Promise<object>, close(): Promise<void>}>}
 */
export async function openBrowser(options = {}) {
  let intercept = null;
  const mounts = Object.entries(options.mounts || {}).map(([name, dir]) => ({ prefix: `/${MOUNT_PREFIX}${name}/`, dir: path.resolve(dir) }));
  const mounted = (pathname) => {
    for (const m of mounts) {
      if (!pathname.startsWith(m.prefix)) continue;
      const file = path.resolve(m.dir, "." + path.posix.normalize("/" + pathname.slice(m.prefix.length)));
      if (file !== m.dir && !file.startsWith(m.dir + path.sep)) return { status: 403, body: "forbidden\n" };
      return { file };
    }
    return null;
  };
  const server = await startServer({
    root: APP_ROOT,
    port: 0,
    intercept: async (ctx) => {
      const base = mounted(ctx.path);
      const over = intercept ? await intercept(ctx) : null;
      if (!base) return over || null;
      return { ...base, ...(over || {}) };
    },
  });
  const { chromium } = loadPlaywright();
  let browser;
  try {
    browser = await chromium.launch({ headless: true, args: [...CHROMIUM_ARGS, ...(options.args || [])] });
  } catch (err) {
    await server.close();
    throw err;
  }
  return {
    server,
    browser,
    url: server.url,
    /** Install (or clear with null) the fault-injection hook of the server; see serve.mjs. */
    setIntercept(fn) {
      intercept = fn;
    },
    /**
     * Open the harness page in a fresh context.
     * @param {object} [o]
     * @param {{width: number, height: number}} [o.viewport]
     * @param {number} [o.dpr] device scale factor
     * @param {string|Function} [o.initScript] script evaluated before any page script (feature removal)
     * @param {string} [o.query] query string for the harness page
     * @param {object} [o.context] more options of the browser context (hasTouch, isMobile, userAgent: a
     *        phone or a tablet as Chromium emulates one)
     * @returns {Promise<Page & {problems: string[]}>} page.problems collects console errors and page errors
     */
    async openHarness(o = {}) {
      const context = await browser.newContext({
        viewport: o.viewport || { width: 1000, height: 640 },
        deviceScaleFactor: o.dpr || 1,
        ...(o.context || {}),
      });
      const page = await context.newPage();
      page.problems = [];
      page.on("console", (m) => {
        if (m.type() === "error") page.problems.push(`console.error: ${m.text()}`);
      });
      page.on("pageerror", (e) => page.problems.push(`pageerror: ${e.message}`));
      if (o.initScript) await page.addInitScript(o.initScript);
      await page.goto(`${server.url}${HARNESS_PATH}${o.query ? `?${o.query}` : ""}`);
      await page.waitForFunction(() => !!window.harness, null, { timeout: 30000 });
      return page;
    },
    /** Close a page opened with openHarness() together with its context. */
    async closePage(page) {
      try {
        await page.evaluate(() => window.harness && window.harness.destroy());
      } catch {
        /* the page may be gone */
      }
      await page.context().close();
    },
    async close() {
      try {
        await browser.close();
      } finally {
        await server.close();
      }
    },
  };
}

/** base64 -> typed array of the given constructor. */
export function fromBase64(b64, Type = Float32Array) {
  const buf = Buffer.from(b64, "base64");
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return new Type(ab);
}

/** Create an engine in the harness page; throws when createEngine rejected. */
export async function createEngine(page, o = {}) {
  const info = await page.evaluate((opts) => window.harness.create(opts), o);
  if (info.error) {
    const err = new Error(`createEngine failed: ${info.error.message}`);
    err.code = info.error.code;
    err.fatal = info.error.fatal;
    throw err;
  }
  return info;
}

/** engine.setTier(name) in the page; resolves with its result. */
export function setTier(page, name) {
  return page.evaluate((n) => window.harness.engine.setTier(n), name);
}

export function setWeights(page, weights) {
  return page.evaluate((w) => window.harness.engine.setWeights(w), weights);
}

export function setDisplay(page, partial) {
  return page.evaluate((p) => window.harness.engine.setDisplay(p), partial);
}

/** engine.info without the manifest (see the harness page). */
export function getInfo(page) {
  return page.evaluate(() => window.harness.info());
}

/** Events the harness recorded: progress, tier, error, status. */
export function getEvents(page, clear = false) {
  return page.evaluate((c) => window.harness.events(c), clear);
}

export function waitIdle(page, timeoutMs = 120000) {
  return page.evaluate((ms) => window.harness.waitIdle(ms), timeoutMs);
}

export async function readAccumulation(page) {
  const r = await page.evaluate(() => window.harness.readAccumulation());
  return { width: r.width, height: r.height, data: fromBase64(r.data) };
}

/** Rows `rows` of the accumulation, one after the other (for a plate that is too large to read back whole). */
export async function readAccumulationRows(page, rows) {
  const r = await page.evaluate((list) => window.harness.readAccumulationRows(list), rows);
  return { width: r.width, height: r.height, rows: r.rows, data: fromBase64(r.data) };
}

/** engine.info and the accumulation of the tier on screen at that moment (acc null when there is none). */
export async function sample(page) {
  const r = await page.evaluate(() => window.harness.sample());
  return { info: r.info, error: r.error, acc: r.acc ? { width: r.acc.width, height: r.acc.height, data: fromBase64(r.acc.data) } : null };
}

/** Wait until the engine reports `tier` on screen and complete with nothing loading. */
export async function waitTierShown(page, tier, timeoutMs = 60000) {
  await page.waitForFunction(
    (name) => {
      const e = window.harness.engine;
      if (!e) return false;
      const i = e.info;
      return i.tier === name && i.tierComplete && !i.loading && e.debug.idle();
    },
    tier,
    { timeout: timeoutMs, polling: 20 },
  );
}

export async function readDisplayLinear(page, o = {}) {
  const r = await page.evaluate((opts) => window.harness.readDisplayLinear(opts), o);
  return { width: r.width, height: r.height, display: r.display, peak: r.peak, data: fromBase64(r.data) };
}

/** Present a frame and copy the canvas inside the page (RGBA8). */
export async function capture(page, colorSpace = "srgb") {
  const r = await page.evaluate((cs) => window.harness.capture(cs), colorSpace);
  return { drawn: r.drawn, width: r.width, height: r.height, colorSpace: r.colorSpace, data: fromBase64(r.data, Uint8Array) };
}

/**
 * Present a frame and read the canvas through a float16 2D canvas (keeps HDR values above 1.0).
 * @returns {Promise<{supported: boolean, reason?: string, width?: number, height?: number, data?: Float32Array}>} RGB
 */
export async function captureFloat(page, colorSpace = "display-p3") {
  const r = await page.evaluate((cs) => window.harness.captureFloat(cs), colorSpace);
  if (!r.supported) return r;
  return { supported: true, drawn: r.drawn, width: r.width, height: r.height, data: fromBase64(r.data) };
}

/** capture() reduced to RGB8. */
export async function captureRgb(page, colorSpace = "srgb") {
  const c = await capture(page, colorSpace);
  return { ...c, data: rgbaToRgb8(c.data) };
}

/**
 * Screenshot of the canvas as the browser composited it (RGB8). Only meaningful at device scale factor 1
 * with a canvas whose CSS size equals its backing store.
 */
export async function screenshotCanvas(page) {
  // Two animation frames: the compositor has then picked up the frame the engine presented.
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const rect = await page.evaluate(() => window.harness.canvasRect());
  const shot = decodePng8(await page.screenshot({ clip: rect }));
  return { width: shot.width, height: shot.height, data: pngToRgb8(shot) };
}

/** RGBA8 -> RGB8. */
export function rgbaToRgb8(rgba) {
  const n = rgba.length / 4;
  const out = new Uint8Array(n * 3);
  for (let i = 0, o = 0; i < rgba.length; i += 4, o += 3) {
    out[o] = rgba[i];
    out[o + 1] = rgba[i + 1];
    out[o + 2] = rgba[i + 2];
  }
  return out;
}

/** Mean and maximum absolute difference of two 8-bit images, in code values. */
export function diff8(a, b) {
  if (a.length !== b.length) throw new Error(`size mismatch: ${a.length} vs ${b.length}`);
  let sum = 0;
  let max = 0;
  for (let i = 0; i < a.length; i++) {
    const d = Math.abs(a[i] - b[i]);
    sum += d;
    if (d > max) max = d;
  }
  return { mean: sum / a.length, max };
}

/** Number of distinct colours and the mean value of an RGB8 image (a blank canvas has one colour). */
export function imageStats(rgb) {
  const seen = new Set();
  let sum = 0;
  for (let i = 0; i < rgb.length; i += 3) {
    seen.add((rgb[i] << 16) | (rgb[i + 1] << 8) | rgb[i + 2]);
    sum += rgb[i] + rgb[i + 1] + rgb[i + 2];
  }
  return { colors: seen.size, mean: sum / rgb.length };
}
