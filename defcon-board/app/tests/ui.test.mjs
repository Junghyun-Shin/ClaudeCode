// T6 ui (docs/RUNTIME_SPEC.md section 10): the page as a user meets it, in headless Chromium.
//
//   click on a level region changes the level; keyboard shortcuts; settings persist across reload;
//   no console errors or unhandled rejections; works with localStorage disabled
//
// and what sections 9, 9a and 11 ask of the page beyond that: loading indicator, control cluster and idle
// hiding, settings sheet, sound and fullscreen from gestures, diagnostics and result code, HDR controls and
// test strip, the second boundary, touch, small and large windows, sandboxed frames, errors as text, a lost
// graphics device.
//
// Everything is read from the plate that is installed (regions, safe rectangle, tiers): no pixel position
// and no plate size is written down here. Only the test tier (1k) is loaded. Most cases run on the WebGL2
// backend, which the software renderer of this machine draws about ten times faster than WebGPU; the last
// case runs the T6 list once more on the page exactly as shipped (automatic backend).
//
//   DEFCON_UI_ONLY=<text>[,<text>]   run only the cases whose title contains one of the texts
//   DEFCON_UI_SKIP_AUTO=1            leave out the "as shipped" case (minutes where WebGPU runs in software)
//   DEFCON_UI_AUTO_BUDGET_S=<n>      how long that case waits for the complete tier (default 240)
//   DEFCON_UI_SKIP_4K=1              leave out what needs a large machine: the 3840 x 2160 window, and the
//                                    load guard case that loads a plate above 4 megapixels whole

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { suite } from "./lib/harness.mjs";
import { APP_ROOT, CACHE_DIR, TEST_TIER, ensureDir, readIndex, readManifest } from "./lib/paths.mjs";
import { imageStats, openBrowser } from "./lib/browser.mjs";
import { decodePng8, pngToRgb8 } from "./lib/png8.mjs";
import { getFixture } from "./lib/fixture.mjs";
import { RESULT_LIMIT, decodeResultCode } from "../src/ui/resultcode.js";
import { GUARD_KEY, STORAGE_KEY } from "../src/ui/store.js";
import { safeAspectOf, sheetPlacement } from "../src/ui/layout.js";
import { IDLE_MS } from "../src/ui/cluster.js";

const MANIFEST = readManifest();
const INDEX = readIndex();
const LEVELS = [1, 2, 3, 4, 5].filter((n) => Array.isArray(MANIFEST.regions && MANIFEST.regions[`level.${n}`]));
const MODULES = ["days", "hours", "minutes", "seconds"].filter((n) => Array.isArray(MANIFEST.regions && MANIFEST.regions[`module.${n}`]));
const DEFAULT_SECONDS = 3 * 86400 + 22 * 60 + 34; // first run: 3 d 00 h 22 m 34 s
const SHOTS = ensureDir(path.join(CACHE_DIR, "ui"));

const ONLY = (process.env.DEFCON_UI_ONLY || "").split(",").map((s) => s.trim()).filter(Boolean);
const SKIP_AUTO = process.env.DEFCON_UI_SKIP_AUTO === "1";
const SKIP_4K = process.env.DEFCON_UI_SKIP_4K === "1";
const AUTO_BUDGET_S = Number(process.env.DEFCON_UI_AUTO_BUDGET_S) > 0 ? Number(process.env.DEFCON_UI_AUTO_BUDGET_S) : 240;

const t = suite("T6 ui");
const wanted = (title) => !ONLY.length || ONLY.some((s) => title.includes(s));
const test = async (title, fn) => {
  if (wanted(title)) await t.test(title, fn);
};

// Real browsers start no sound without a gesture; headless Chromium has to be told to behave the same way.
const b = await openBrowser({ args: ["--autoplay-policy=document-user-activation-required"] });

// -----------------------------------------------------------------------------------------------------------
// helpers that run inside the page (installed before any script of the page)

function installPageHelpers() {
  const T = (window.__uiTest = { raf: 0, rejections: [] });
  const raf = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = (fn) => {
    T.raf++;
    return raf(fn);
  };
  window.addEventListener("unhandledrejection", (e) => {
    const r = e.reason;
    T.rejections.push(String((r && r.message) || r));
  });
  const board = () => window.defconBoard;
  const byId = (id) => document.getElementById(id);

  T.stored = (key) => {
    try {
      const s = window.localStorage.getItem(key);
      return s === null ? null : JSON.parse(s);
    } catch (err) {
      return { error: String((err && err.message) || err) };
    }
  };

  /** What the load guard has in storage: the record of a failure, and the notes of the pages ({ id, tier, state }). */
  T.guard = (key) => {
    const notes = [];
    for (const k of Object.keys(window.localStorage)) {
      if (!k.startsWith(`${key}/`)) continue;
      const v = T.stored(k);
      notes.push({ id: k.slice(key.length + 1), ...(v && typeof v === "object" ? v : { raw: v }) });
    }
    return { failed: T.stored(key), notes };
  };

  T.state = (key) => {
    const d = board();
    const now = Date.now();
    const app = byId("app");
    const sheet = byId("sheet");
    const notice = byId("notice");
    const active = document.activeElement;
    return {
      now,
      view: d && d.sim ? d.sim.view(now) : null,
      snapshot: d && d.sim ? d.sim.snapshot() : null,
      simSettings: d && d.sim ? d.sim.settings() : null,
      audio: d && d.audio ? { state: d.audio.state, settings: d.audio.settings() } : null,
      display: d && d.engine && d.engine.info.settings ? d.engine.info.settings : null,
      settings: d ? { ...d.app.settings } : null,
      stored: T.stored(key),
      idle: app.dataset.idle,
      sheet: app.dataset.sheet,
      sheetOpen: !!sheet && !sheet.hidden,
      aria: byId("board").getAttribute("aria-label"),
      notice: notice && !notice.hidden ? notice.textContent : null,
      announced: byId("announcer") ? byId("announcer").textContent : null,
      sound: byId("sound-button") ? byId("sound-button").dataset.state : null,
      focus: active ? active.id || active.tagName : null,
      fatal: d ? d.fatal : null,
      loop: d && d.loop ? { ...d.loop.stats, waiting: d.loop.waiting } : null,
    };
  };

  /** Where a point of the plate is on screen, by the rule of spec section 6 (not by asking the engine). */
  T.plateToClient = (px, py) => {
    const m = board().engine.info.manifest;
    const c = byId("board");
    const r = c.getBoundingClientRect();
    const [sx, sy, sw, sh] = m.safe_rect || [0, 0, m.width, m.height];
    const s = Math.min(c.width / sw, c.height / sh);
    const cx = c.width / 2 + (px - (sx + sw / 2)) * s;
    const cy = c.height / 2 + (py - (sy + sh / 2)) * s;
    return { x: r.left + (cx * r.width) / c.width, y: r.top + (cy * r.height) / c.height, scale: (s * r.width) / c.width };
  };

  /** Centre of a manifest region on screen: by the rule of the spec, and as the engine maps it. */
  T.region = (id) => {
    const e = board().engine;
    const q = e.info.manifest.regions[id];
    if (!q) return null;
    const px = q[0] + q[2] / 2;
    const py = q[1] + q[3] / 2;
    const spec = T.plateToClient(px, py);
    const eng = e.plateToClient(px, py);
    return { x: spec.x, y: spec.y, engineX: eng.x, engineY: eng.y, hit: e.hitRegion(spec.x, spec.y), width: q[2] * spec.scale, height: q[3] * spec.scale };
  };

  /** Regions of the plate that a rectangle of the page lies on. */
  T.regionsUnder = (rect) => {
    const e = board().engine;
    const out = [];
    for (const [id, q] of Object.entries(e.info.manifest.regions || {})) {
      const a = e.plateToClient(q[0], q[1]);
      const z = e.plateToClient(q[0] + q[2], q[1] + q[3]);
      if (rect.left < z.x && rect.right > a.x && rect.top < z.y && rect.bottom > a.y) out.push(id);
    }
    return out;
  };

  /** The safe rectangle of the plate on screen, as the engine maps it. */
  T.safeRect = () => {
    const e = board().engine;
    const m = e.info.manifest;
    const [sx, sy, sw, sh] = m.safe_rect || [0, 0, m.width, m.height];
    const a = e.plateToClient(sx, sy);
    const z = e.plateToClient(sx + sw, sy + sh);
    const spec = T.plateToClient(sx, sy);
    return { left: a.x, top: a.y, right: z.x, bottom: z.y, specLeft: spec.x, specTop: spec.y };
  };

  /** A point of the picture that belongs to no region. */
  T.neutralPoint = () => {
    const e = board().engine;
    const r = byId("board").getBoundingClientRect();
    for (const [fx, fy] of [[0.02, 0.98], [0.02, 0.5], [0.5, 0.985], [0.5, 0.015], [0.02, 0.02], [0.98, 0.98]]) {
      const x = r.left + r.width * fx;
      const y = r.top + r.height * fy;
      if (e.hitRegion(x, y) === null) return { x, y };
    }
    return null;
  };

  /** Mean of the accumulation (the linear light sum) over the inner half of each level region. */
  T.levelMeans = async () => {
    const e = board().engine;
    const regions = e.info.manifest.regions;
    const r = await e.readAccumulation();
    const ch = Math.round(r.data.length / (r.width * r.height));
    const out = {};
    for (const [id, q] of Object.entries(regions)) {
      if (!/^level\.\d$/.test(id)) continue;
      const x0 = Math.max(0, Math.floor(q[0] + q[2] * 0.25));
      const x1 = Math.min(r.width, Math.ceil(q[0] + q[2] * 0.75));
      const y0 = Math.max(0, Math.floor(q[1] + q[3] * 0.25));
      const y1 = Math.min(r.height, Math.ceil(q[1] + q[3] * 0.75));
      let sum = 0;
      let n = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * r.width + x) * ch;
          sum += r.data[i] + r.data[i + 1] + r.data[i + 2];
          n += 3;
        }
      }
      out[id] = n ? sum / n : 0;
    }
    return out;
  };

  /** Accessible name of a control, near enough for an audit: labelledby, aria-label, label, text, title. */
  T.nameOf = (el) => {
    const ids = (el.getAttribute("aria-labelledby") || "").split(/\s+/).filter(Boolean);
    if (ids.length) return ids.map((id) => (byId(id) ? byId(id).textContent : "")).join(" ").trim();
    const label = (el.getAttribute("aria-label") || "").trim();
    if (label) return label;
    if (el.labels && el.labels.length) return Array.from(el.labels).map((l) => l.textContent).join(" ").trim();
    const text = (el.textContent || "").trim();
    if (text) return text;
    return (el.getAttribute("title") || "").trim();
  };

  /** Everything in the page that takes the keyboard focus, with its name and size. */
  T.controls = () => {
    const out = [];
    for (const el of document.querySelectorAll("button, input, select, textarea, summary, a[href], [tabindex]")) {
      if (el.closest("[hidden]")) continue;
      if (el.getAttribute("tabindex") === "-1" || el.disabled) continue;
      const r = el.getBoundingClientRect();
      out.push({ tag: el.tagName.toLowerCase(), id: el.id || null, role: el.getAttribute("role") || el.type || el.tagName.toLowerCase(), name: T.nameOf(el), width: r.width, height: r.height });
    }
    return out;
  };
}

// -----------------------------------------------------------------------------------------------------------
// helpers on the Node side

const BENIGN = /net::ERR_ABORTED/; // requests cut off by a reload or by closing the page

/**
 * Open the page in a fresh browser context.
 * @param {object} [o] query (default "backend=webgl2"), viewport, dpr, touch, mobile, initScripts, permissions,
 *        reducedMotion, path (default index.html), wait (default true: wait for the engine), tier (default: the
 *        test tier of the installed plate)
 */
async function openPage(o = {}) {
  const context = await b.browser.newContext({
    viewport: o.viewport || { width: 1280, height: 800 },
    deviceScaleFactor: o.dpr || 1,
    hasTouch: !!o.touch,
    isMobile: !!o.mobile,
    reducedMotion: o.reducedMotion || "no-preference",
    permissions: o.permissions || [],
  });
  const page = await context.newPage();
  const p = { context, page, problems: [], warnings: [], closed: false };
  page.on("console", (m) => {
    if (m.type() === "error") p.problems.push(`console.error: ${m.text()}`);
    else if (m.type() === "warning") p.warnings.push(m.text());
  });
  page.on("pageerror", (e) => p.problems.push(`pageerror: ${e.message}`));
  page.on("requestfailed", (r) => p.problems.push(`request failed: ${r.url()} (${(r.failure() && r.failure().errorText) || "?"})`));
  page.on("response", (r) => {
    if (r.status() >= 400) p.problems.push(`http ${r.status()}: ${r.url()}`);
  });
  await page.addInitScript(installPageHelpers);
  for (const script of o.initScripts || []) await page.addInitScript(script);
  const query = o.query === undefined ? "backend=webgl2" : o.query;
  // (tier: null leaves the tier out of the address: the page then goes by what is stored, else by Auto)
  const tierPart = o.tier === null ? "" : `tier=${encodeURIComponent(o.tier || TEST_TIER)}`;
  p.url = `${b.url}${o.path || "index.html"}?${[tierPart, query].filter(Boolean).join("&")}`;
  await page.goto(p.url);
  if (o.wait !== false) await waitEngine(p);
  return p;
}

async function closePage(p) {
  if (!p || p.closed) return;
  p.closed = true;
  await p.context.close();
}

/** The engine exists (the picture may still be loading). `target`: a page or a frame. */
async function waitEngine(p, target = p.page, timeout = 45000) {
  await target.waitForFunction(() => !!window.defconBoard && (!!window.defconBoard.engine || !!window.defconBoard.fatal), null, { timeout, polling: 50 });
  const fatal = await target.evaluate(() => window.defconBoard.fatal);
  assert.equal(fatal, null, `the page gave up: ${fatal && fatal.message}`);
}

/** The loading indicator has left: the chosen tier is complete. */
async function waitLoaded(p, target = p.page, timeout = 240000) {
  await target.waitForFunction(
    () => {
      const d = window.defconBoard;
      return !!d && !!d.engine && !!d.engine.info.tier && document.getElementById("loading").hidden && document.getElementById("progress").hidden;
    },
    null,
    { timeout, polling: 100 },
  );
}

const state = (p, target = p.page) => target.evaluate((key) => window.__uiTest.state(key), STORAGE_KEY);

/** The device has come to rest after something that was just done to it (lamps, relays, ramps). */
async function waitSettled(p, target = p.page, timeout = 30000) {
  const n = await target.evaluate(() => window.defconBoard.loop.stats.steps);
  await target.waitForFunction(
    (steps) => {
      const l = window.defconBoard.loop;
      return l.stats.steps > steps && l.stats.lastSettled && l.waiting === "timer";
    },
    n,
    { timeout, polling: 30 },
  );
}

/**
 * The display settings have reached the engine. Exposure and headroom are ramped over 150 ms and the
 * switches of the picture change at most once per 350 ms (src/ui/limiter.js), so "at once" is not expected;
 * within a second and a half is.
 */
async function waitDisplay(p, want, target = p.page) {
  try {
    await target.waitForFunction(
      (w) => {
        const d = window.defconBoard;
        const have = d && d.engine ? d.engine.info.settings : null;
        return !!have && Object.keys(w).every((k) => have[k] === w[k]);
      },
      want,
      { timeout: 1500, polling: 20 },
    );
  } catch {
    const have = await target.evaluate(() => (window.defconBoard.engine ? window.defconBoard.engine.info.settings : null));
    assert.fail(`the display settings did not reach the engine: wanted ${JSON.stringify(want)}, the engine has ${JSON.stringify(have)}`);
  }
}

const waitLevel = (p, level, target = p.page) => target.waitForFunction((n) => window.defconBoard.sim.view(Date.now()).level === n, level, { timeout: 5000, polling: 20 });

/** No console errors, no uncaught exceptions, no unhandled rejections, no failed requests. */
async function assertClean(p, allowed = null, target = p.page) {
  let rejections = [];
  try {
    rejections = await target.evaluate(() => (window.__uiTest ? window.__uiTest.rejections.splice(0) : []));
  } catch {
    /* the page is gone; what it reported before is in p.problems */
  }
  const bad = [...p.problems.splice(0), ...rejections.map((r) => `unhandled rejection: ${r}`)].filter((text) => !BENIGN.test(text) && !(allowed && allowed.test(text)));
  assert.deepEqual(bad, [], "errors in the page");
}

/**
 * The page on the small plate of the engine tests (three tiers of a few thousand pixels) instead of the
 * installed one: for cases about loading and its failures, where the installed plate would only cost time.
 * The page itself is the shipped one; the server answers /plates/ from the test plate. `faults.fn(ctx)` may
 * answer any request in its place (see tools/serve.mjs). Call close() at the end.
 *
 * Options are those of openPage(), and: `faults` (the first fault function, in place before the page is
 * asked for) and `loaded: false` (return as soon as the page is requested, without waiting for the plate).
 */
async function openOnTestPlate(options = {}) {
  const { faults: firstFaults = null, loaded = true, ...o } = options;
  const fixture = await getFixture();
  const names = fixture.tiers.map((x) => x.tier);
  const faults = { fn: firstFaults };
  b.setIntercept((ctx) => {
    const over = faults.fn ? faults.fn(ctx) : null;
    if (over) return over;
    return ctx.path.startsWith("/plates/") ? { file: path.join(fixture.dir, ctx.path.slice("/plates/".length)) } : null;
  });
  let p = null;
  try {
    p = await openPage({ tier: names[0], viewport: { width: 1000, height: 640 }, ...o });
    if (loaded) await waitLoaded(p);
  } catch (err) {
    b.setIntercept(null);
    await closePage(p);
    throw err;
  }
  return {
    p,
    fixture,
    names,
    faults,
    async close() {
      b.setIntercept(null);
      await closePage(p);
    },
  };
}

/**
 * Record everything the page says from now on: each text of the notice and of the loading indicator, when
 * it appeared, and how many sound files were there at that moment. (A text that is replaced within a few
 * milliseconds is on the record all the same.)
 */
const installSayProbe = (page) =>
  page.evaluate(() => {
    const T = window.__uiTest;
    if (T.sayProbe) T.sayProbe.disconnect();
    T.said = [];
    const last = {};
    const look = () => {
      for (const id of ["notice", "loading"]) {
        const el = document.getElementById(id);
        const text = el && !el.hidden ? el.textContent : null;
        if (text === last[id]) continue;
        last[id] = text;
        const a = window.defconBoard.audio;
        T.said.push({ at: performance.now(), id, text, kind: (el && el.dataset.kind) || null, files: a && typeof a.files === "function" ? a.files() : null });
      }
    };
    T.sayProbe = new MutationObserver(look);
    for (const id of ["notice", "loading"]) T.sayProbe.observe(document.getElementById(id), { attributes: true, childList: true, characterData: true, subtree: true });
    T.sayStart = performance.now();
    look();
    T.said.length = 0; // (what was on screen before is not part of the record)
  });
/** The texts recorded since installSayProbe(): [{ ms, text, kind, files }] of the notice or the loading indicator. */
const saidBy = (page, id) => page.evaluate((which) => window.__uiTest.said.filter((x) => x.id === which && x.text !== null).map((x) => ({ ms: Math.round(x.at - window.__uiTest.sayStart), text: x.text, kind: x.kind, files: x.files })), id);

/** Median time between two animation frames of the page, milliseconds. */
const measureFrameMs = (page) =>
  page.evaluate(
    () =>
      new Promise((resolve) => {
        const times = [];
        const tick = (ts) => {
          times.push(ts);
          if (times.length < 40) requestAnimationFrame(tick);
          else {
            const d = times.slice(1).map((x, i) => x - times[i]).sort((a, z) => a - z);
            resolve(d[Math.floor(d.length / 2)]);
          }
        };
        requestAnimationFrame(tick);
      }),
  );

/** Click a point of the picture that does nothing: takes the focus off any control. */
async function clickNeutral(p) {
  const pt = await p.page.evaluate(() => window.__uiTest.neutralPoint());
  assert.ok(pt, "no point of the picture outside all regions was found");
  await p.page.mouse.click(pt.x, pt.y);
  return pt;
}

/**
 * Move the pointer, as a person does before going for a control: the controls come back. (While they are
 * hidden they take no clicks, so that nothing invisible is pressed by accident.)
 */
let wakeFlip = false;
async function wake(p) {
  const v = p.page.viewportSize();
  wakeFlip = !wakeFlip;
  await p.page.mouse.move(Math.round(v.width / 2) + (wakeFlip ? 9 : -9), Math.round(v.height / 2));
  await p.page.waitForFunction(() => document.getElementById("app").dataset.idle === "false", null, { timeout: 2000, polling: 20 });
}

/** Sheet closed, focus on the page, pointer on the picture. */
async function calm(p) {
  await p.page.evaluate(() => {
    const d = window.defconBoard;
    if (d.ui.sheetOpen) d.ui.closeSheet();
    if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
  });
  await clickNeutral(p);
}

const setRange = (locator, value) =>
  locator.evaluate((el, v) => {
    el.value = String(v);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }, value);

// A picture for the record, not a measurement: where the GPU is emulated, a 3840 x 2160 window takes most of Playwright's
// default 30 s to capture, and now and then more.
const shot = async (p, name) => {
  const file = path.join(SHOTS, `${name}.png`);
  await p.page.screenshot({ path: file, timeout: 120000 });
  return file;
};

const median = (list) => {
  const s = list.slice().sort((x, y) => x - y);
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : NaN;
};

/**
 * Record what reaches the screen: every frame the engine draws, with the state of the controls that act on
 * the picture directly (test strip, exposure, headroom, HDR, glare) at that frame; fullscreen changes; writes
 * to storage. removeFlashProbe() takes it out again.
 */
const installFlashProbe = (page) =>
  page.evaluate(() => {
    const e = window.defconBoard.engine;
    const L = (window.__flash = { frames: [], strip: false, display: { ...e.info.settings }, full: [], writes: 0, sheet: [], sound: [] });
    const show = e.showHdrStrip.bind(e);
    e.showHdrStrip = (on) => {
      L.strip = !!on;
      return show(on);
    };
    const set = e.setDisplay.bind(e);
    e.setDisplay = (partial) => {
      Object.assign(L.display, partial);
      return set(partial);
    };
    const render = e.render.bind(e);
    e.render = () => {
      const drawn = render();
      if (drawn) L.frames.push({ t: performance.now(), strip: L.strip, exposureEV: L.display.exposureEV, headroom: L.display.headroom, hdr: L.display.hdr, glare: L.display.glare });
      return drawn;
    };
    L.onFull = () => L.full.push(performance.now());
    document.addEventListener("fullscreenchange", L.onFull);
    L.setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function setItem(...args) {
      L.writes++;
      return L.setItem.apply(this, args);
    };
    const app = document.getElementById("app");
    L.observer = new MutationObserver(() => L.sheet.push(app.dataset.sheet));
    L.observer.observe(app, { attributes: true, attributeFilter: ["data-sheet"] });
    const audio = window.defconBoard.audio;
    let last = window.defconBoard.app.soundState() === "off" ? "off" : "on";
    L.unsubscribe =
      audio && typeof audio.subscribe === "function"
        ? audio.subscribe(() => {
            const now = window.defconBoard.app.soundState() === "off" ? "off" : "on";
            if (now !== last) L.sound.push(now);
            last = now;
          })
        : null;
  });

const removeFlashProbe = (page) =>
  page.evaluate(() => {
    const L = window.__flash;
    if (!L) return;
    const e = window.defconBoard.engine;
    delete e.showHdrStrip;
    delete e.setDisplay;
    delete e.render;
    document.removeEventListener("fullscreenchange", L.onFull);
    Storage.prototype.setItem = L.setItem;
    L.observer.disconnect();
    if (typeof L.unsubscribe === "function") L.unsubscribe();
    delete window.__flash;
  });

/**
 * What the probe saw since `t0` (performance.now() of the page): for each switch the number of frames in
 * which it differs from the frame before (flips; two make a flash), for each fader the number of changes of
 * direction (two make a flash), each with the most within any one second.
 */
const flashStats = (page, t0) =>
  page.evaluate((since) => {
    const L = window.__flash;
    const frames = L.frames.filter((f) => f.t >= since);
    const most = (times) => {
      let best = 0;
      for (let i = 0, j = 0; i < times.length; i++) {
        while (times[i] - times[j] >= 1000) j++;
        best = Math.max(best, i - j + 1);
      }
      return best;
    };
    const out = { frames: frames.length };
    for (const key of ["strip", "hdr", "glare"]) {
      const times = [];
      for (let i = 1; i < frames.length; i++) if (frames[i][key] !== frames[i - 1][key]) times.push(frames[i].t);
      out[key] = { flips: times.length, mostInOneSecond: most(times) };
    }
    for (const key of ["exposureEV", "headroom"]) {
      const times = [];
      let dir = 0;
      for (let i = 1; i < frames.length; i++) {
        const d = Math.sign(frames[i][key] - frames[i - 1][key]);
        if (d !== 0 && d !== dir) {
          if (dir !== 0) times.push(frames[i].t);
          dir = d;
        }
      }
      out[key] = { reversals: times.length, mostInOneSecond: most(times) };
    }
    const full = L.full.filter((t) => t >= since);
    out.fullscreen = { changes: full.length, mostInOneSecond: most(full) };
    out.last = frames.length ? frames[frames.length - 1] : null;
    return out;
  }, t0);

const pageNow = (page) => page.evaluate(() => performance.now());

/**
 * Hold the Enter key down for `ms`: one keydown, the pause before a held key starts to repeat, then some
 * thirty repeats a second (Playwright marks a keydown of a key that is already down as a repeat).
 */
async function holdEnter(page, ms) {
  await page.keyboard.down("Enter");
  await page.waitForTimeout(500);
  const end = Date.now() + ms;
  let n = 1;
  while (Date.now() < end) {
    await page.keyboard.down("Enter");
    n++;
    await page.waitForTimeout(23);
  }
  await page.keyboard.up("Enter");
  return n;
}

/** Real mouse clicks on a control, some ten a second. */
async function clickFast(page, locator, n) {
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  assert.ok(box, "the control to click is not on screen");
  for (let i = 0; i < n; i++) {
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForTimeout(85);
  }
}

/** Spec section 7: nothing may flash faster than 3 times per second. A flash is two changes. */
const MAX_FLASHES = 3;
/** After a change of the screen the fullscreen key rests for 500 ms (main.js); tests wait a little longer. */
const REST_MS = 600;

let main = null; // the page most cases share (WebGL2 backend, complete tier)
async function mainPage() {
  if (!main) main = await openPage({ permissions: ["clipboard-read", "clipboard-write"] });
  await waitLoaded(main); // (whichever case comes first, e.g. with DEFCON_UI_ONLY)
  return main;
}

// -----------------------------------------------------------------------------------------------------------
// cases

await test("boot: first-run state, loading indicator, the board appears before the tier is complete", async (c) => {
  const t0 = Date.now();
  main = await openPage({ permissions: ["clipboard-read", "clipboard-write"], wait: false });
  const p = main;
  // what the indicator says from the first moment on
  const texts = [];
  let midShot = null;
  let engineAt = null;
  let sawStatic = false;
  for (;;) {
    const s = await p.page.evaluate(() => {
      const d = window.defconBoard;
      const loading = document.getElementById("loading");
      const progress = document.getElementById("progress");
      return {
        engine: !!(d && d.engine),
        fatal: d ? d.fatal : null,
        text: loading.hidden ? null : loading.textContent,
        progressHidden: progress.hidden,
        valuenow: progress.getAttribute("aria-valuenow"),
        valuetext: progress.getAttribute("aria-valuetext"),
        tier: d && d.engine ? d.engine.info.tier : null,
      };
    });
    assert.equal(s.fatal, null, `the page gave up: ${s.fatal && s.fatal.message}`);
    if (s.engine && engineAt === null) engineAt = Date.now() - t0;
    if (s.text !== null) {
      assert.equal(s.progressHidden, false, "loading text without the progress line");
      if (/^Loading\u2026$/.test(s.text)) sawStatic = true;
      if (!texts.length || texts[texts.length - 1] !== s.text) texts.push(s.text);
      const m = /(\d+)%$/.exec(s.text);
      if (m && s.valuenow !== null) assert.ok(Math.abs(Number(s.valuenow) - Number(m[1])) <= 3, `progress bar ${s.valuenow} against text ${s.text}`);
      if (m && Number(m[1]) >= 25 && Number(m[1]) <= 90 && !midShot && s.tier) {
        midShot = imageStats(pngToRgb8(decodePng8(await p.page.screenshot())));
      }
    } else if (s.engine && s.tier && s.progressHidden) {
      break;
    }
    assert.ok(Date.now() - t0 < 240000, `still loading after 240 s (last text: ${texts[texts.length - 1]})`);
    await p.page.waitForTimeout(60);
  }
  const loadedAt = Date.now() - t0;

  const percents = texts.map((x) => /^Loading (\S+) plate, (\d+)%$/.exec(x)).filter(Boolean);
  for (const m of percents) assert.equal(m[1], TEST_TIER, "the indicator names the tier that is loading");
  for (let i = 1; i < percents.length; i++) assert.ok(Number(percents[i][2]) >= Number(percents[i - 1][2]), `the percentage went backwards: ${texts.join(" | ")}`);
  for (const text of texts) assert.match(text, /^Loading(\u2026| plate\u2026| \S+ plate(, \d+%)?)$/, "an unexpected loading text");
  assert.ok(percents.length >= 2, `the indicator showed no progress: ${texts.join(" | ")}`);
  if (midShot) assert.ok(midShot.colors > 50, `while the tier was loading the picture had only ${midShot.colors} colours: the board should appear before the tier is complete`);

  const s = await state(p);
  assert.equal(await p.page.title(), "DEFCON Board");
  // first run: 3 d 00 h 22 m 34 s from the first load, running, level 3
  assert.equal(s.view.level, 3);
  assert.equal(s.view.running, true);
  const elapsed = DEFAULT_SECONDS - s.view.remainingSeconds;
  assert.ok(elapsed >= 0 && elapsed <= Math.ceil((Date.now() - t0) / 1000) + 1, `first-run countdown: ${s.view.remainingSeconds} s remaining`);
  assert.equal(s.view.days, 3);
  assert.equal(s.view.hours, 0);
  // ... and it is stored at once, so that a reload continues the same countdown
  assert.equal(s.stored.v, 1);
  assert.equal(s.stored.countdown.targetEpochMs, s.snapshot.targetEpochMs);
  assert.equal(s.stored.countdown.running, true);
  assert.deepEqual(s.stored.settings, {}, "settings nobody chose must not be stored");
  assert.ok(Math.abs(s.snapshot.targetEpochMs - (t0 + DEFAULT_SECONDS * 1000)) < 20000, "the first-run countdown starts at the first load");
  assert.match(s.aria, /^DEFCON status board at level 3\. Counting down to /);
  assert.equal(s.sheetOpen, false);
  assert.equal(s.sheet, "closed");
  assert.equal(s.audio.state, "off", "sound must be off until the user switches it on");

  const info = await p.page.evaluate(() => {
    const i = window.defconBoard.engine.info;
    return { backend: i.backend, tier: i.tier, plate: i.plate, complete: i.tierComplete, loadMs: i.loadMs, decodeMs: i.decodeMs };
  });
  assert.equal(info.backend, "webgl2");
  assert.equal(info.tier, TEST_TIER);
  assert.deepEqual(info.plate, { width: MANIFEST.width, height: MANIFEST.height });
  // the canvas fills the window, nothing scrolls
  const box = await p.page.evaluate(() => {
    const r = document.getElementById("board").getBoundingClientRect();
    const e = document.documentElement;
    return { left: r.left, top: r.top, width: r.width, height: r.height, iw: innerWidth, ih: innerHeight, sw: e.scrollWidth, sh: e.scrollHeight, bg: getComputedStyle(document.body).backgroundColor };
  });
  assert.deepEqual([box.left, box.top, box.width, box.height], [0, 0, box.iw, box.ih], "the canvas must fill the window");
  assert.ok(box.sw <= box.iw && box.sh <= box.ih, "the page scrolls");
  const rgb = /\d+/g[Symbol.match](box.bg).map(Number);
  assert.ok(rgb[0] < 40 && rgb[1] < 40 && rgb[2] < 40, `page background ${box.bg} is not dark`);
  await assertClean(p);
  c.numbers({
    engineAfterMs: engineAt,
    loadedAfterMs: loadedAt,
    engineLoadMs: Math.round(info.loadMs),
    decodeMs: Math.round(info.decodeMs),
    texts: texts.length,
    firstPercent: percents.length ? Number(percents[0][2]) : -1,
    midLoadColours: midShot ? midShot.colors : -1,
    sawStaticText: sawStatic ? 1 : 0,
  });
});

await test("click on a level region changes the level (controls, stored state and the picture)", async (c) => {
  if (LEVELS.length < 2) {
    c.skip("this plate has fewer than two level regions");
    return;
  }
  const p = await mainPage();
  await waitLoaded(p);
  await calm(p);
  await waitSettled(p).catch(() => {});
  const start = (await state(p)).view.level;
  // two changes, ending away from where it started
  const order = LEVELS.filter((n) => n !== start);
  const targets = [order[order.length - 1], order[0]];
  let from = start;
  let before = await p.page.evaluate(() => window.__uiTest.levelMeans());
  const ratios = [];
  let worstOffset = 0;
  for (const to of targets) {
    const r = await p.page.evaluate((id) => window.__uiTest.region(id), `level.${to}`);
    worstOffset = Math.max(worstOffset, Math.hypot(r.x - r.engineX, r.y - r.engineY));
    assert.ok(Math.hypot(r.x - r.engineX, r.y - r.engineY) < 1.5, `level.${to}: the engine maps the region ${Math.hypot(r.x - r.engineX, r.y - r.engineY).toFixed(2)} px away from where spec section 6 puts it`);
    assert.equal(r.hit, `level.${to}`, "hit test at the centre of the region");
    await p.page.mouse.click(r.x, r.y);
    await waitLevel(p, to);
    await waitSettled(p);
    const s = await state(p);
    assert.equal(s.view.level, to);
    assert.equal(s.snapshot.level, to);
    assert.equal(s.stored.countdown.level, to, "the level is stored at once");
    assert.match(s.aria, new RegExp(`^DEFCON status board at level ${to}\\.`));
    assert.equal(s.announced, `DEFCON ${to}`, "the change is announced to assistive technology");
    // the picture: the lamp behind the new number is lit, the one behind the old number is out
    const after = await p.page.evaluate(() => window.__uiTest.levelMeans());
    const up = after[`level.${to}`] / before[`level.${to}`];
    const down = before[`level.${from}`] / after[`level.${from}`];
    ratios.push(Number(up.toFixed(2)), Number(down.toFixed(2)));
    assert.ok(up > 1.5, `level.${to} did not light up in the picture: ${before[`level.${to}`]} -> ${after[`level.${to}`]}`);
    assert.ok(down > 1.5, `level.${from} did not go out in the picture: ${before[`level.${from}`]} -> ${after[`level.${from}`]}`);
    for (const n of LEVELS) if (n !== to) assert.ok(after[`level.${to}`] > after[`level.${n}`], `level.${to} is not the brightest number panel`);
    before = after;
    from = to;
  }
  // a click beside the number panels changes nothing: outside all regions, and on a region without a function
  await clickNeutral(p);
  if (MANIFEST.regions.sign) {
    const r = await p.page.evaluate(() => window.__uiTest.region("sign"));
    if (r.hit === "sign") await p.page.mouse.click(r.x, r.y);
  }
  await p.page.waitForTimeout(150);
  const s = await state(p);
  assert.equal(s.view.level, from);
  assert.equal(s.sheetOpen, false);
  // the sheet shows the same level
  await p.page.keyboard.press("s");
  const pressed = await p.page.$$eval(".level-key", (keys) => keys.filter((k) => k.getAttribute("aria-pressed") === "true").map((k) => k.dataset.level));
  assert.deepEqual(pressed, [String(from)]);
  await p.page.keyboard.press("Escape");
  await assertClean(p);
  c.numbers({ levels: `${start}>${targets.join(">")}`, litRatio1: ratios[0], outRatio1: ratios[1], litRatio2: ratios[2], outRatio2: ratios[3], mappingOffsetPx: worstOffset });
});

await test("hover shows a pointer cursor over number panels only; a click on a countdown module opens its settings", async (c) => {
  const p = await mainPage();
  await calm(p);
  const cursorAt = async (pt) => {
    await p.page.mouse.move(pt.x, pt.y);
    return p.page.evaluate(() => getComputedStyle(document.getElementById("board")).cursor);
  };
  const neutral = await p.page.evaluate(() => window.__uiTest.neutralPoint());
  assert.notEqual(await cursorAt(neutral), "pointer");
  let checked = 0;
  for (const n of LEVELS) {
    const r = await p.page.evaluate((id) => window.__uiTest.region(id), `level.${n}`);
    assert.equal(await cursorAt(r), "pointer", `no pointer cursor over level.${n}`);
    // just outside the region the cursor is the default again (the gap above the panel)
    checked++;
  }
  assert.notEqual(await cursorAt(neutral), "pointer", "the pointer cursor stays after leaving the panel");
  if (MANIFEST.regions.sign) {
    const r = await p.page.evaluate(() => window.__uiTest.region("sign"));
    if (r.hit === "sign") assert.notEqual(await cursorAt(r), "pointer", "the sign has no function and must not look clickable");
  }
  // nothing is drawn over the picture on hover: the stage holds the canvas and the controls, nothing else
  const overlays = await p.page.evaluate(() => Array.from(document.getElementById("stage").children).filter((el) => !el.hidden && el.id !== "board").map((el) => el.id || el.className));
  assert.deepEqual(overlays.sort(), ["announcer", "cluster", "readouts"].sort(), "unexpected elements over the picture");

  if (MODULES.length) {
    const level = (await state(p)).view.level;
    const r = await p.page.evaluate((id) => window.__uiTest.region(id), `module.${MODULES[0]}`);
    assert.equal(await cursorAt(r), "pointer");
    await p.page.mouse.click(r.x, r.y);
    const s = await state(p);
    assert.equal(s.sheetOpen, true, "a click on a countdown module opens the settings");
    assert.equal(s.focus, "legend-countdown", "the countdown section has the focus");
    assert.equal(s.view.level, level);
    await p.page.keyboard.press("Escape");
    assert.equal((await state(p)).sheetOpen, false);
  }
  await assertClean(p);
  c.numbers({ levelRegions: checked, modules: MODULES.length });
});

await test("keyboard shortcuts: 1..5 level, Space hold/resume, S settings, Esc closes, not while typing", async (c) => {
  const p = await mainPage();
  await calm(p);
  const k = p.page.keyboard;
  // 1..5
  for (const n of [1, 2, 3, 4, 5]) {
    await k.press(String(n));
    assert.equal((await state(p)).view.level, n, `key ${n}`);
  }
  await k.press("6");
  await k.press("0");
  assert.equal((await state(p)).view.level, 5, "other digits must do nothing");
  // Space: hold and resume
  let s = await state(p);
  assert.equal(s.view.running, true);
  await k.press("Space");
  s = await state(p);
  assert.equal(s.view.running, false, "Space did not hold the countdown");
  assert.equal(s.notice, "Countdown on hold");
  assert.equal(s.stored.countdown.running, false);
  const held = s.view.remainingMs;
  assert.equal(s.stored.countdown.heldRemainingMs, held);
  assert.match(s.aria, /Countdown on hold at /);
  await p.page.waitForTimeout(1200);
  assert.equal((await state(p)).view.remainingMs, held, "the countdown moves while on hold");
  await k.press("Space");
  s = await state(p);
  assert.equal(s.view.running, true, "Space did not resume the countdown");
  assert.equal(s.notice, "Countdown running");
  assert.ok(Math.abs(s.view.remainingMs - held) < 500, "resuming continues with the time that was held");
  assert.equal(s.stored.countdown.running, true);
  // S opens and closes the sheet, Esc closes it
  await k.press("s");
  s = await state(p);
  assert.equal(s.sheetOpen, true);
  assert.ok(s.sheet === "side" || s.sheet === "bottom");
  assert.equal(await p.page.getAttribute("#settings-button", "aria-expanded"), "true");
  assert.equal(await p.page.evaluate(() => document.getElementById("sheet").contains(document.activeElement)), true, "the focus is not in the sheet");
  await k.press("S"); // with Shift or Caps Lock
  s = await state(p);
  assert.equal(s.sheetOpen, false);
  assert.equal(s.focus, "settings-button", "closing the sheet gives the focus back to its button");
  await k.press("s");
  await k.press("Escape");
  s = await state(p);
  assert.equal(s.sheetOpen, false, "Esc did not close the sheet");
  assert.equal(s.sheet, "closed");
  // with the focus on a button, letters and digits still work, Space presses the button
  await p.page.focus("#settings-button");
  await k.press("3");
  assert.equal((await state(p)).view.level, 3);
  await k.press("Space");
  s = await state(p);
  assert.equal(s.sheetOpen, true, "Space on the focused Settings button must press the button");
  assert.equal(s.view.running, true, "Space on a button must not hold the countdown");
  // while typing in a field keys are text
  const minutes = p.page.getByRole("spinbutton", { name: "Minutes" });
  const beforeTyping = await state(p);
  const digit = String((beforeTyping.view.minutes + 5) % 10); // not the minutes that are shown
  await minutes.click();
  await k.press(digit);
  await k.press("m");
  await k.press("s");
  await k.press("f");
  await k.press("Space");
  s = await state(p);
  assert.equal(s.view.level, 3, "a digit typed into a field changed the level");
  assert.equal(await minutes.inputValue(), digit, "only digits are taken by a duration field");
  assert.equal(s.sheetOpen, true, "S typed into a field closed the sheet");
  assert.equal(s.view.running, true);
  assert.equal(s.audio.state, "off", "M typed into a field switched the sound on");
  assert.equal(await p.page.evaluate(() => !!document.fullscreenElement), false);
  await k.press("Escape"); // from inside the field: closes the sheet, the half-typed value is dropped
  s = await state(p);
  assert.equal(s.sheetOpen, false);
  assert.ok(Math.abs(s.view.remainingMs - beforeTyping.view.remainingMs) < 30000, `a half-typed number was applied when the sheet closed (${beforeTyping.view.remainingMs} -> ${s.view.remainingMs} ms)`);
  // browser shortcuts are left alone
  await clickNeutral(p);
  for (const combo of ["Control+s", "Alt+s", "Meta+s", "Control+1", "Control+f", "Control+m"]) await k.press(combo);
  s = await state(p);
  assert.equal(s.sheetOpen, false, "S with a modifier opened the sheet");
  assert.equal(s.view.level, 3);
  assert.equal(s.audio.state, "off");
  await waitSettled(p).catch(() => {});
  await assertClean(p);
  c.numbers({ heldMs: held });
});

await test("sound: off until a gesture, button and M key, never stored", async (c) => {
  const p = await mainPage();
  await calm(p);
  const sound = p.page.getByRole("button", { name: "Sound", exact: true });
  let s = await state(p);
  assert.equal(s.audio.state, "off", "sound before any request");
  assert.equal(await sound.getAttribute("aria-pressed"), "false");
  await wake(p);
  const t0 = Date.now();
  await sound.click();
  await p.page.waitForFunction(() => window.defconBoard.audio.state === "running", null, { timeout: 20000 });
  const startMs = Date.now() - t0;
  s = await state(p);
  assert.equal(s.sound, "on");
  assert.equal(await sound.getAttribute("aria-pressed"), "true");
  // M mutes and unmutes
  await clickNeutral(p);
  await p.page.keyboard.press("m");
  s = await state(p);
  assert.equal(s.audio.settings.muted, true);
  assert.equal(s.sound, "muted");
  assert.equal(s.notice, "Muted");
  assert.equal(s.audio.state, "running", "muting must not stop the audio engine");
  await p.page.keyboard.press("M");
  s = await state(p);
  assert.equal(s.audio.settings.muted, false);
  assert.equal(s.sound, "on");
  // a level change while the sound is on is handed to the audio engine (relay events)
  const info0 = await p.page.evaluate(() => window.defconBoard.audio.info());
  await p.page.keyboard.press(String(s.view.level === 1 ? 2 : 1));
  await waitSettled(p);
  await p.page.waitForTimeout(300);
  const info1 = await p.page.evaluate(() => window.defconBoard.audio.info());
  const relays = info1.played ? info1.played.relayOn + info1.played.relayOff - (info0.played.relayOn + info0.played.relayOff) : -1;
  if (info1.played) assert.ok(relays >= 1, `no relay click was played for a level change (played ${JSON.stringify(info1.played)}, dropped ${JSON.stringify(info1.dropped)})`);
  // the button switches it off again
  await wake(p);
  await sound.click();
  s = await state(p);
  assert.equal(s.audio.state, "off");
  assert.equal(s.sound, "off");
  assert.equal(await sound.getAttribute("aria-pressed"), "false");
  // with the sound off, M switches it on
  await clickNeutral(p);
  await p.page.keyboard.press("m");
  await p.page.waitForFunction(() => window.defconBoard.audio.state === "running", null, { timeout: 20000 });
  await wake(p);
  await sound.click();
  s = await state(p);
  assert.equal(s.audio.state, "off");
  // nothing about "sound on" or "muted" is stored: a page never starts with sound
  assert.ok(!JSON.stringify(s.stored).includes("muted") && !("enabled" in s.stored.settings) && !("sound" in s.stored.settings));
  await assertClean(p);
  c.numbers({ startMs, relayClicks: relays });
});

await test("fullscreen: F and the button enter and leave it", async (c) => {
  const p = await mainPage();
  await calm(p);
  const available = await p.page.evaluate(() => document.fullscreenEnabled === true);
  const button = p.page.locator("#fullscreen-button");
  if (!available) {
    assert.equal(await button.isHidden(), true, "a Fullscreen button is offered although fullscreen is not available");
    c.skip("this browser does not offer fullscreen here");
    return;
  }
  assert.equal(await button.getAttribute("aria-pressed"), "false");
  await p.page.keyboard.press("f");
  await p.page.waitForFunction(() => document.fullscreenElement === document.documentElement, null, { timeout: 5000 });
  await p.page.waitForFunction(() => document.getElementById("fullscreen-button").getAttribute("aria-pressed") === "true", null, { timeout: 2000 });
  // The key rests for half a second after the screen changed (a hammered key must not make the screen
  // flicker): a press in that time does nothing, the next one after it works.
  await p.page.keyboard.press("F");
  await p.page.waitForTimeout(150);
  assert.equal(await p.page.evaluate(() => !!document.fullscreenElement), true, "a second press right after the change was not ignored");
  await p.page.waitForTimeout(REST_MS);
  await p.page.keyboard.press("F");
  await p.page.waitForFunction(() => !document.fullscreenElement, null, { timeout: 5000 });
  await p.page.waitForFunction(() => document.getElementById("fullscreen-button").getAttribute("aria-pressed") === "false", null, { timeout: 2000 });
  await p.page.waitForTimeout(REST_MS);
  await wake(p);
  await button.click();
  await p.page.waitForFunction(() => !!document.fullscreenElement, null, { timeout: 5000 });
  await p.page.waitForTimeout(REST_MS);
  await wake(p);
  await button.click();
  await p.page.waitForFunction(() => !document.fullscreenElement, null, { timeout: 5000 });
  await p.page.waitForTimeout(REST_MS);
  await assertClean(p);
  c.numbers({ available: 1, restMs: REST_MS });
});

await test("settings sheet: every control of spec section 9 is there, named, and does what it says", async (c) => {
  const p = await mainPage();
  await calm(p);
  const page = p.page;
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  let s = await state(p);
  assert.equal(s.sheetOpen, true);
  const dialog = page.getByRole("dialog", { name: "Settings" });
  assert.equal(await dialog.count(), 1, "the sheet is not exposed as a dialog named Settings");

  // --- countdown
  const target = page.getByLabel("Ends at");
  assert.equal(await target.getAttribute("type"), "datetime-local");
  const hold = page.locator("#hold-button");
  const reset = page.getByRole("button", { name: "Reset", exact: true });
  const field = (name) => page.getByRole("spinbutton", { name, exact: true });
  for (const name of ["Days", "Hours", "Minutes", "Seconds"]) assert.equal(await field(name).count(), 1, `duration field ${name}`);
  // the fields follow the countdown
  s = await state(p);
  const shown = await Promise.all(["Days", "Hours", "Minutes"].map((n) => field(n).inputValue()));
  assert.deepEqual(shown, [s.view.days, s.view.hours, s.view.minutes].map((n) => String(n).padStart(2, "0")));
  // Hold, then set a duration field by field
  assert.equal((await hold.textContent()).trim(), "Hold");
  await hold.click();
  s = await state(p);
  assert.equal(s.view.running, false);
  assert.equal((await hold.textContent()).trim(), "Start");
  for (const [name, value] of [["Days", "1"], ["Hours", "02"], ["Minutes", "03"], ["Seconds", "04"]]) {
    await field(name).click();
    await field(name).fill(value);
    await field(name).press("Enter");
  }
  s = await state(p);
  assert.deepEqual([s.view.days, s.view.hours, s.view.minutes, s.view.seconds], [1, 2, 3, 4]);
  assert.equal(s.snapshot.heldRemainingMs, ((1 * 24 + 2) * 3600 + 3 * 60 + 4) * 1000);
  assert.equal(s.stored.countdown.heldRemainingMs, s.snapshot.heldRemainingMs);
  assert.equal(await field("Days").inputValue(), "01", "a committed field is shown with two digits");
  // out of range is clamped to what the board can show, nonsense is dropped
  await field("Hours").click();
  await field("Hours").fill("77");
  await field("Hours").press("Tab");
  assert.equal((await state(p)).view.hours, 23);
  await field("Minutes").click();
  await field("Minutes").fill("");
  await field("Minutes").press("Enter");
  s = await state(p);
  assert.equal(s.view.minutes, 3, "an empty field must change nothing");
  assert.equal(await field("Minutes").inputValue(), "03");
  // arrow keys step a field
  await field("Seconds").click();
  await field("Seconds").press("ArrowUp");
  await field("Seconds").press("ArrowUp");
  await field("Seconds").press("ArrowDown");
  assert.equal((await state(p)).view.seconds, 5);
  // Start
  await hold.click();
  s = await state(p);
  assert.equal(s.view.running, true);
  assert.equal((await hold.textContent()).trim(), "Hold");
  // a target date: local time of this machine, to the second
  await target.fill("2031-05-06T07:08:09");
  s = await state(p);
  const wantTarget = await page.evaluate(() => new Date(2031, 4, 6, 7, 8, 9).getTime());
  assert.equal(s.snapshot.targetEpochMs, wantTarget);
  assert.equal(s.stored.countdown.targetEpochMs, wantTarget);
  assert.equal(s.view.running, true);
  // further away than 99 d 23 h 59 m 59 s: the board shows its maximum and the sheet says so
  if (wantTarget - Date.now() > 100 * 86400000) {
    assert.deepEqual([s.view.days, s.view.hours, s.view.minutes, s.view.seconds], [99, 23, 59, 59]);
    assert.match(await page.locator("#countdown-note").textContent(), /Further away than the board can show/);
  }
  // a full minute: the browser reports such a value without its seconds, and the field must keep showing it
  // (the sheet brings the field in line with the board at every second)
  const minute = await page.evaluate(() => {
    const d = new Date(Date.now() + 2 * 86400000);
    d.setSeconds(0, 0);
    const z = (n) => String(n).padStart(2, "0");
    return { ms: d.getTime(), text: `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}T${z(d.getHours())}:${z(d.getMinutes())}` };
  });
  const wantMinute = minute.ms;
  await target.fill(minute.text);
  s = await state(p);
  assert.equal(s.snapshot.targetEpochMs, wantMinute);
  await page.locator("#legend-countdown").focus(); // off the field, so that the sheet may write to it
  const ticksNow = await page.evaluate(() => window.defconBoard.ticks().length);
  await page.waitForFunction((n) => window.defconBoard.ticks().length >= n + 2 || window.defconBoard.ticks().length === 120, ticksNow, { timeout: 5000 });
  assert.equal(await target.evaluate((el) => new Date(el.value).getTime()), wantMinute, `the date field shows ${await target.inputValue()}`);
  assert.equal((await state(p)).snapshot.targetEpochMs, wantMinute);
  // a date in the past: zero
  await target.fill("2001-02-03T04:05:06");
  s = await state(p);
  assert.equal(s.view.expired, true);
  assert.equal(s.view.remainingSeconds, 0);
  assert.match(await page.locator("#countdown-note").textContent(), /reached zero/);
  assert.equal(await hold.isDisabled(), true, "nothing to hold at zero");
  await calmlyPress(p, "Space"); // Space at zero: a notice, no state change
  // Reset: the first-run duration, running
  await reset.click();
  s = await state(p);
  assert.equal(s.view.running, true);
  assert.ok(DEFAULT_SECONDS - s.view.remainingSeconds <= 1, `Reset gave ${s.view.remainingSeconds} s`);
  // (compared as times: the browser leaves ":00" out of the value when the seconds are zero)
  const shownEnd = await target.evaluate((el) => new Date(el.value).getTime());
  assert.equal(shownEnd, Math.floor(s.snapshot.targetEpochMs / 1000) * 1000, `the date field (${await target.inputValue()}) does not show where the countdown ends`);

  // --- DEFCON: five buttons in the order of the board
  const levelKeys = await page.$$eval(".level-key", (keys) => keys.map((k) => ({ name: k.getAttribute("aria-label"), text: k.textContent.trim() })));
  assert.deepEqual(levelKeys.map((k) => k.name), ["DEFCON 5", "DEFCON 4", "DEFCON 3", "DEFCON 2", "DEFCON 1"]);
  await page.getByRole("button", { name: "DEFCON 4", exact: true }).click();
  s = await state(p);
  assert.equal(s.view.level, 4);
  assert.equal(await page.getByRole("button", { name: "DEFCON 4", exact: true }).getAttribute("aria-pressed"), "true");
  assert.equal(await page.locator('.level-key[aria-pressed="true"]').count(), 1);

  // --- display
  const exposure = page.getByRole("slider", { name: "Exposure" });
  const room = page.getByRole("slider", { name: "Room lights" });
  const sign = page.getByRole("slider", { name: "Sign backlight" });
  const glare = page.getByRole("switch", { name: "Glare" });
  for (const [name, l] of [["Exposure", exposure], ["Room lights", room], ["Sign backlight", sign], ["Glare", glare]]) assert.equal(await l.count(), 1, name);
  assert.deepEqual([await exposure.getAttribute("min"), await exposure.getAttribute("max")], ["-2", "2"], "exposure must span +-2 EV");
  await exposure.focus();
  for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowRight");
  s = await state(p);
  assert.equal(s.settings.exposureEV, 0.25);
  await waitDisplay(p, { exposureEV: 0.25 });
  assert.equal(s.stored.settings.exposureEV, 0.25);
  assert.equal(await exposure.getAttribute("aria-valuetext"), "+0.25 EV");
  assert.equal((await page.locator('output[for="exposure"]').textContent()).trim(), "+0.25 EV");
  await page.keyboard.press("End");
  assert.equal((await state(p)).settings.exposureEV, 2);
  await page.keyboard.press("Home");
  s = await state(p);
  assert.equal(s.settings.exposureEV, -2);
  assert.equal(await exposure.getAttribute("aria-valuetext"), "\u22122.00 EV");
  // a double click puts a fader back to its default
  await exposure.dblclick();
  s = await state(p);
  assert.equal(s.settings.exposureEV, 0);
  assert.ok(!("exposureEV" in s.stored.settings), "a fader at its default is not a stored choice");
  // room lights and sign backlight go to the simulation and are ramped there
  const signDefault = await page.evaluate(() => window.defconBoard.app.defaults.sign);
  const manifestSign = typeof MANIFEST.defaults.sign === "number" ? MANIFEST.defaults.sign : Array.isArray(MANIFEST.defaults.sign) ? Math.max(...MANIFEST.defaults.sign) : 0;
  assert.ok(Math.abs(signDefault - Math.min(1, manifestSign)) < 0.006, `default of the sign backlight ${signDefault}, manifest.defaults.sign ${JSON.stringify(MANIFEST.defaults.sign)}`);
  assert.equal(Number(await sign.inputValue()), signDefault, "the sign fader starts at the plate's default");
  assert.deepEqual([await sign.getAttribute("min"), await sign.getAttribute("max")], ["0", "1"]);
  await setRange(room, 0.5);
  await setRange(sign, signDefault > 0.5 ? 0.2 : 0.8);
  s = await state(p);
  assert.equal(s.simSettings.roomLights, 0.5);
  assert.equal(s.simSettings.sign, signDefault > 0.5 ? 0.2 : 0.8);
  assert.equal(s.stored.settings.roomLights, 0.5);
  assert.equal(s.stored.settings.sign, signDefault > 0.5 ? 0.2 : 0.8);
  assert.equal((await page.locator('output[for="room-lights"]').textContent()).trim(), "50 %");
  await waitSettled(p);
  // glare
  assert.equal(await glare.isChecked(), true);
  await glare.click();
  s = await state(p);
  assert.equal(s.settings.glare, false);
  await waitDisplay(p, { glare: false });
  assert.equal(s.stored.settings.glare, false);
  // HDR and headroom only when the engine says HDR is available
  const hdrAvailable = await page.evaluate(() => window.defconBoard.engine.info.hdrAvailable);
  assert.equal(await page.locator("#hdr-controls").isVisible(), hdrAvailable, "HDR controls must be shown exactly when HDR is available");
  if (hdrAvailable) {
    assert.equal(await page.getByRole("switch", { name: "HDR" }).count(), 1);
    assert.equal(await page.getByRole("slider", { name: "Headroom" }).count(), 1);
  }
  // quality: Auto and the tiers of the plate
  const tiers = await page.$$eval("#tier .key", (keys) => keys.map((k) => ({ tier: k.dataset.tier, text: k.textContent.trim(), pressed: k.getAttribute("aria-pressed") })));
  assert.deepEqual(tiers.map((x) => x.tier), ["auto", ...INDEX.tiers.map((x) => x.tier)]);
  assert.deepEqual(tiers.filter((x) => x.pressed === "true").map((x) => x.tier), [TEST_TIER]);
  assert.equal(tiers[0].text, "Auto");
  assert.match(await page.locator("#tier-note").textContent(), new RegExp(`Showing ${TEST_TIER}, ${MANIFEST.width} \u00d7 ${MANIFEST.height}`));
  // Choosing a tier asks the engine for it by name. (The engine's setTier is replaced for these two clicks,
  // so that this test never loads another tier than the test tier; switching tiers is the engine's own test.)
  const otherTier = INDEX.tiers.map((x) => x.tier).find((name) => name !== TEST_TIER);
  if (otherTier) {
    await page.evaluate((testTier) => {
      const e = window.defconBoard.engine;
      window.__uiTest.tierCalls = [];
      e.setTier = (name) => {
        window.__uiTest.tierCalls.push(name);
        return Promise.resolve({ tier: testTier, ok: name === testTier, reason: "not loaded in this test" });
      };
    }, TEST_TIER);
    try {
      await page.locator(`#tier .key[data-tier="${otherTier}"]`).click();
      s = await state(p);
      assert.equal(s.settings.tier, otherTier);
      assert.equal(s.stored.settings.tier, otherTier);
      assert.deepEqual(await page.evaluate(() => window.__uiTest.tierCalls), [otherTier]);
      assert.equal(await page.locator('#tier .key[aria-pressed="true"]').getAttribute("data-tier"), otherTier);
      // the engine says that it cannot show it: the page passes that on in words
      await page.waitForFunction(() => !document.getElementById("notice").hidden && /cannot be shown/.test(document.getElementById("notice").textContent), null, { timeout: 3000 });
      assert.equal(await page.locator("#notice").textContent(), `The ${otherTier} plate cannot be shown: not loaded in this test`);
      assert.equal(await page.locator("#notice").getAttribute("data-kind"), "error");
      await page.locator(`#tier .key[data-tier="${TEST_TIER}"]`).click();
      // (the engine is asked for a tier at most once per 350 ms, see requestTier() in main.js)
      await page.waitForFunction(() => window.__uiTest.tierCalls.length >= 2, null, { timeout: 2000, polling: 20 });
      assert.deepEqual(await page.evaluate(() => window.__uiTest.tierCalls), [otherTier, TEST_TIER]);
      s = await state(p);
      assert.equal(s.settings.tier, TEST_TIER);
      assert.equal(await page.locator('#tier .key[aria-pressed="true"]').getAttribute("data-tier"), TEST_TIER);
    } finally {
      await page.evaluate(() => {
        delete window.defconBoard.engine.setTier; // the engine's own method again
      });
    }
  }

  // --- sound
  const volume = page.getByRole("slider", { name: "Volume" });
  for (const name of ["Sound", "Relay clicks", "Second tick", "Room tone"]) assert.equal(await page.getByRole("switch", { name, exact: true }).count(), 1, name);
  await setRange(volume, 0.4);
  await page.getByRole("switch", { name: "Second tick" }).click();
  await page.getByRole("switch", { name: "Relay clicks" }).click();
  await page.getByRole("switch", { name: "Room tone" }).click();
  s = await state(p);
  assert.equal(s.audio.settings.volume, 0.4);
  assert.ok(s.audio.settings.tick > 0, "second tick on");
  assert.ok(!(s.audio.settings.relay > 0), "relay clicks off");
  assert.ok(!(s.audio.settings.roomTone > 0), "room tone off");
  assert.deepEqual([s.stored.settings.volume, s.stored.settings.tick, s.stored.settings.relay, s.stored.settings.roomTone], [0.4, true, false, false]);
  assert.equal(s.audio.state, "off", "changing sound settings must not start the sound");
  // the Sound switch of the sheet starts and stops the sound like the button
  const soundSwitch = page.getByRole("switch", { name: "Sound", exact: true });
  await soundSwitch.click();
  await page.waitForFunction(() => window.defconBoard.audio.state === "running", null, { timeout: 20000 });
  assert.equal(await soundSwitch.isChecked(), true);
  assert.equal(await page.locator("#sound-button").getAttribute("aria-pressed"), "true");
  await soundSwitch.click();
  assert.equal((await state(p)).audio.state, "off");
  assert.equal(await soundSwitch.isChecked(), false);

  // --- indicators
  const indicators = page.getByRole("switch", { name: "Indicator lamps" });
  assert.equal(await indicators.isChecked(), false, "indicator lamps are off by default");
  await indicators.click();
  s = await state(p);
  assert.equal(s.simSettings.indicators, true);
  assert.equal(s.stored.settings.indicators, true);

  // --- restore defaults: settings only, the countdown and the level stay
  const kept = s.snapshot;
  await page.getByRole("button", { name: "Restore defaults" }).click();
  s = await state(p);
  assert.deepEqual(s.stored.settings, {});
  assert.deepEqual(
    [s.settings.exposureEV, s.settings.roomLights, s.settings.sign, s.settings.glare, s.settings.volume, s.settings.relay, s.settings.tick, s.settings.roomTone, s.settings.indicators, s.settings.tier],
    [0, 1, signDefault, true, 0.9, true, false, true, false, TEST_TIER],
  );
  assert.deepEqual([s.simSettings.roomLights, s.simSettings.sign, s.simSettings.indicators], [1, signDefault, false]);
  await waitDisplay(p, { exposureEV: 0, glare: true });
  assert.equal(s.audio.settings.volume, 0.9);
  assert.deepEqual([s.snapshot.level, s.snapshot.targetEpochMs], [kept.level, kept.targetEpochMs]);
  assert.equal(await glare.isChecked(), true, "the controls follow the restored settings");
  assert.equal(Number(await room.inputValue()), 1);
  assert.equal(await indicators.isChecked(), false);

  // --- close
  await page.getByRole("button", { name: "Close settings" }).click();
  s = await state(p);
  assert.equal(s.sheetOpen, false);
  await waitSettled(p).catch(() => {});
  await assertClean(p);
  c.numbers({ tiers: tiers.length - 1, hdrAvailable: hdrAvailable ? 1 : 0, signDefault });
});

/** Press a key with the focus on the page (not on a control of the sheet), then give the focus back. */
async function calmlyPress(p, key) {
  const had = await p.page.evaluate(() => {
    const a = document.activeElement;
    if (a && a !== document.body) a.blur();
    return a ? a.id : null;
  });
  await p.page.keyboard.press(key);
  if (had) await p.page.evaluate((id) => document.getElementById(id) && document.getElementById(id).focus(), had);
}

await test("settings persist across reload: level, countdown (running and on hold) and every setting", async (c) => {
  const p = await openPage();
  try {
    const page = p.page;
    const level = LEVELS.includes(2) ? 2 : 4;
    await page.keyboard.press(String(level));
    await page.keyboard.press("s");
    const field = (name) => page.getByRole("spinbutton", { name, exact: true });
    await page.locator("#hold-button").click();
    for (const [name, value] of [["Days", "11"], ["Hours", "12"], ["Minutes", "13"], ["Seconds", "14"]]) {
      await field(name).click();
      await field(name).fill(value);
      await field(name).press("Enter");
    }
    const exposure = page.getByRole("slider", { name: "Exposure" });
    await exposure.focus();
    for (let i = 0; i < 7; i++) await page.keyboard.press("ArrowLeft");
    const signDefault = await page.evaluate(() => window.defconBoard.app.defaults.sign);
    const signValue = signDefault > 0.5 ? 0.3 : 0.7;
    await setRange(page.getByRole("slider", { name: "Room lights" }), 1.5);
    await setRange(page.getByRole("slider", { name: "Sign backlight" }), signValue);
    await setRange(page.getByRole("slider", { name: "Volume" }), 0.35);
    await page.getByRole("switch", { name: "Glare" }).click();
    await page.getByRole("switch", { name: "Second tick" }).click();
    await page.getByRole("switch", { name: "Relay clicks" }).click();
    await page.getByRole("switch", { name: "Room tone" }).click();
    await page.getByRole("switch", { name: "Indicator lamps" }).click();
    const want = {
      exposureEV: -0.35,
      roomLights: 1.5,
      sign: signValue,
      glare: false,
      volume: 0.35,
      tick: true,
      relay: false,
      roomTone: false,
      indicators: true,
    };
    const heldMs = ((11 * 24 + 12) * 3600 + 13 * 60 + 14) * 1000;
    let s = await state(p);
    assert.deepEqual(s.stored.settings, want, "what is in storage before the reload");
    assert.deepEqual([s.stored.countdown.running, s.stored.countdown.heldRemainingMs, s.stored.countdown.level], [false, heldMs, level], "the countdown in storage before the reload");
    const keys = await page.evaluate(() => Object.keys(window.localStorage));
    assert.deepEqual(keys, [STORAGE_KEY], "exactly one key in localStorage");
    await assertClean(p);

    // ---- reload 1: on hold
    await page.reload();
    await waitEngine(p);
    s = await state(p);
    assert.equal(s.view.level, level, "level after reload");
    assert.equal(s.view.running, false, "the hold survives the reload");
    assert.equal(s.view.remainingMs, heldMs, "the held time survives the reload exactly");
    assert.deepEqual([s.view.days, s.view.hours, s.view.minutes, s.view.seconds], [11, 12, 13, 14]);
    for (const [k, v] of Object.entries(want)) assert.equal(s.settings[k], v, `setting ${k} after reload`);
    assert.deepEqual([s.simSettings.roomLights, s.simSettings.sign, s.simSettings.indicators], [1.5, signValue, true], "the simulation has the stored settings");
    if (s.display) assert.deepEqual([s.display.exposureEV, s.display.glare], [-0.35, false], "the engine has the stored settings");
    assert.deepEqual([s.audio.settings.volume, s.audio.settings.tick > 0, s.audio.settings.relay > 0, s.audio.settings.roomTone > 0], [0.35, true, false, false], "the audio engine has the stored settings");
    assert.equal(s.audio.state, "off", "sound is never on after a reload");
    assert.match(s.aria, new RegExp(`level ${level}\\. Countdown on hold at 11 days 12 hours 13 minutes 14 seconds`));
    // the picture starts in the stored state: the lamp of the stored level is the one that is lit
    await page.waitForFunction(() => { const l = window.defconBoard.engine.info.loading; return !l || l.waitingLit === 0 || l.waitingLit === undefined; }, null, { timeout: 120000, polling: 100 });
    const lit = await page.evaluate(() => window.__uiTest.levelMeans());
    for (const n of LEVELS) if (n !== level) assert.ok(lit[`level.${level}`] > lit[`level.${n}`], `after the reload level.${level} is not the brightest number panel (${JSON.stringify(lit)})`);
    // the controls show the stored values
    await page.keyboard.press("s");
    assert.equal(Number(await page.getByRole("slider", { name: "Exposure" }).inputValue()), -0.35);
    assert.equal(await page.getByRole("slider", { name: "Exposure" }).getAttribute("aria-valuetext"), "\u22120.35 EV");
    assert.equal(Number(await page.getByRole("slider", { name: "Room lights" }).inputValue()), 1.5);
    assert.equal(Number(await page.getByRole("slider", { name: "Sign backlight" }).inputValue()), signValue);
    assert.equal(Number(await page.getByRole("slider", { name: "Volume" }).inputValue()), 0.35);
    assert.equal(await page.getByRole("switch", { name: "Glare" }).isChecked(), false);
    assert.equal(await page.getByRole("switch", { name: "Second tick" }).isChecked(), true);
    assert.equal(await page.getByRole("switch", { name: "Relay clicks" }).isChecked(), false);
    assert.equal(await page.getByRole("switch", { name: "Room tone" }).isChecked(), false);
    assert.equal(await page.getByRole("switch", { name: "Indicator lamps" }).isChecked(), true);
    assert.equal(await page.getByRole("switch", { name: "Sound", exact: true }).isChecked(), false);
    assert.equal((await page.locator("#hold-button").textContent()).trim(), "Start");
    assert.equal(await page.locator('.level-key[aria-pressed="true"]').getAttribute("data-level"), String(level));
    assert.deepEqual(await Promise.all(["Days", "Hours", "Minutes", "Seconds"].map((n) => field(n).inputValue())), ["11", "12", "13", "14"]);

    // ---- reload 2: running; the countdown continues towards the same instant
    await page.locator("#hold-button").click();
    s = await state(p);
    assert.equal(s.view.running, true);
    const targetMs = s.snapshot.targetEpochMs;
    assert.equal(s.stored.countdown.targetEpochMs, targetMs);
    await assertClean(p);
    await page.reload();
    await waitEngine(p);
    s = await state(p);
    assert.equal(s.view.running, true);
    assert.equal(s.snapshot.targetEpochMs, targetMs, "the countdown target survives the reload exactly");
    assert.ok(s.view.remainingMs < heldMs && s.view.remainingMs > heldMs - 120000, "the countdown went on while the page was reloading");
    assert.equal(s.view.level, level);

    // ---- reload 3: what is stored is damaged; the page starts with defaults and writes a clean record
    await page.evaluate((key) => window.localStorage.setItem(key, '{"v":1,"countdown":{"targetEpochMs":"soon","level":77},"settings":{"exposureEV":"bright","glare":0,"tier":"../../etc"}'), STORAGE_KEY);
    await assertClean(p);
    await page.reload();
    await waitEngine(p);
    s = await state(p);
    assert.equal(s.view.level, 3, "damaged storage: default level");
    assert.equal(s.view.running, true);
    assert.ok(DEFAULT_SECONDS - s.view.remainingSeconds <= 30, "damaged storage: first-run countdown");
    assert.deepEqual([s.settings.exposureEV, s.settings.glare, s.settings.tier], [0, true, TEST_TIER]);
    assert.equal(s.stored.v, 1, "the damaged record is replaced");
    assert.deepEqual(s.stored.settings, {});
    await assertClean(p);

    // ---- reload 4: valid JSON with values out of range: each one is clamped or dropped by itself
    await page.evaluate((key) => window.localStorage.setItem(key, JSON.stringify({ v: 1, countdown: { targetEpochMs: 4102444800000, running: true, level: 1 }, settings: { exposureEV: 99, headroom: -3, volume: 0.5, glare: "maybe", tier: "nope", extra: 1 } })), STORAGE_KEY);
    await page.reload();
    await waitEngine(p);
    s = await state(p);
    assert.equal(s.view.level, 1);
    assert.equal(s.snapshot.targetEpochMs, 4102444800000);
    assert.deepEqual([s.settings.exposureEV, s.settings.headroom, s.settings.volume, s.settings.glare], [2, 1, 0.5, true]);
    // a tier this plate does not have: back to what the address says (in normal use: Auto), without an error
    assert.equal(await page.evaluate(() => window.defconBoard.engine.info.tier), TEST_TIER);
    await assertClean(p);
    c.numbers({ heldMs, storedBytes: JSON.stringify(s.stored).length });
  } finally {
    await closePage(p);
  }
});

await test("cursor and controls hide after 3 s without input and come back on pointer move, key and focus", async (c) => {
  const p = await mainPage();
  await calm(p);
  const page = p.page;
  const look = () =>
    page.evaluate(() => {
      const app = document.getElementById("app");
      const cluster = document.querySelector(".cluster");
      const cs = getComputedStyle(cluster);
      return { idle: app.dataset.idle, cursor: getComputedStyle(document.getElementById("board")).cursor, opacity: Number(cs.opacity), pointerEvents: cs.pointerEvents };
    });
  const neutral = await page.evaluate(() => window.__uiTest.neutralPoint());
  await page.mouse.move(neutral.x + 3, neutral.y - 3);
  const t0 = Date.now();
  let v = await look();
  assert.deepEqual([v.idle, v.pointerEvents], ["false", "auto"], "controls right after pointer movement");
  assert.notEqual(v.cursor, "none");
  // still there shortly before the three seconds are over
  await page.waitForTimeout(Math.max(0, IDLE_MS - 500 - (Date.now() - t0)));
  v = await look();
  assert.equal(v.idle, "false", `controls hidden after only ${Date.now() - t0} ms`);
  await page.waitForFunction(() => document.getElementById("app").dataset.idle === "true", null, { timeout: 3000, polling: 20 });
  const hiddenAfter = Date.now() - t0;
  assert.ok(hiddenAfter >= IDLE_MS - 50 && hiddenAfter <= IDLE_MS + 900, `controls hid after ${hiddenAfter} ms`);
  await page.waitForTimeout(350); // the fade
  v = await look();
  assert.deepEqual([v.idle, v.cursor, v.opacity, v.pointerEvents], ["true", "none", 0, "none"]);
  // the buttons stay reachable for assistive technology and the keyboard
  assert.equal(await page.getByRole("button", { name: "Settings", exact: true }).count(), 1);
  // pointer movement brings them back
  await page.mouse.move(neutral.x + 20, neutral.y - 20);
  await page.waitForTimeout(350);
  v = await look();
  assert.deepEqual([v.idle, v.opacity, v.pointerEvents], ["false", 1, "auto"]);
  assert.notEqual(v.cursor, "none");
  // a key does, too
  await page.waitForFunction(() => document.getElementById("app").dataset.idle === "true", null, { timeout: 5000, polling: 20 });
  await page.keyboard.press("Shift");
  assert.equal((await look()).idle, "false");
  // keyboard focus on a control keeps the controls on screen, with a visible focus ring
  await page.keyboard.press("Tab");
  const focus = await page.evaluate(() => {
    const a = document.activeElement;
    const cs = getComputedStyle(a);
    return { id: a.id, visible: a.matches(":focus-visible"), outline: `${cs.outlineStyle} ${cs.outlineWidth}`, color: cs.outlineColor };
  });
  assert.equal(focus.id, "settings-button", "the first Tab stop is the Settings button");
  assert.equal(focus.visible, true);
  assert.equal(focus.outline, "solid 2px", "the focused control has no visible focus ring");
  await page.waitForTimeout(IDLE_MS + 500);
  assert.equal((await look()).idle, "false", "the controls hid although one of them has the keyboard focus");
  // with the sheet open nothing hides
  await page.keyboard.press("Enter");
  assert.equal((await state(p)).sheetOpen, true);
  await page.mouse.move(neutral.x, neutral.y);
  await page.waitForTimeout(IDLE_MS + 500);
  v = await look();
  assert.equal(v.idle, "false", "controls hid while the settings sheet was open");
  assert.notEqual(v.cursor, "none");
  await page.keyboard.press("Escape");
  await assertClean(p);
  c.numbers({ hiddenAfterMs: hiddenAfter, idleMs: IDLE_MS });
});

await test("main loop: the second changes within one frame of the boundary; frames only around changes", async (c) => {
  const p = await mainPage();
  await waitLoaded(p);
  await calm(p);
  await waitSettled(p).catch(() => {});
  const page = p.page;
  const frameMs = await measureFrameMs(page);
  // start just after a second boundary, then leave the page alone for ten seconds
  await page.waitForFunction(() => window.defconBoard.loop.waiting === "timer" && window.defconBoard.loop.stats.lastWakeMs > 700, null, { timeout: 5000, polling: 10 });
  const snap = () =>
    page.evaluate(() => {
      const d = window.defconBoard;
      const counters = d.engine.debug && d.engine.debug.counters ? d.engine.debug.counters() : null;
      return { now: Date.now(), ticks: d.ticks(), loop: { ...d.loop.stats }, raf: window.__uiTest.raf, counters, shown: d.sim.debug ? d.sim.debug().shownSeconds : null, remaining: d.sim.view(Date.now()).remainingSeconds };
    });
  const a = await snap();
  await page.waitForTimeout(10000);
  const z = await snap();
  const ticks = z.ticks.filter((x) => x.due > a.now);
  const seconds = ticks.length;
  assert.ok(seconds >= 9 && seconds <= 11, `${seconds} second changes in ten seconds`);
  const late = ticks.map((x) => x.lateMs);
  for (const x of ticks) {
    assert.ok(x.lateMs >= 0, `a second was shown ${-x.lateMs} ms early`);
    assert.equal((x.due - ticks[0].due) % 1000, 0, "the boundaries are a whole second apart");
  }
  // every second was drawn in a frame that began within one frame of its boundary (one straggler is
  // tolerated: this machine is busy with other work)
  const limit = frameMs + 2;
  const stragglers = ticks.filter((x) => x.lateMs > limit || x.drawn !== true).length;
  assert.ok(median(late) <= limit, `median lateness ${median(late)} ms, one frame is ${frameMs.toFixed(2)} ms`);
  assert.ok(stragglers <= 1, `${stragglers} of ${seconds} seconds came later than one frame or were not drawn in their frame (${ticks.map((x) => `${x.lateMs}${x.drawn ? "" : "!"}`).join(" ")} ms; one frame is ${frameMs.toFixed(2)} ms)`);
  // the display followed: what is lit is the current second
  if (z.shown !== null) assert.ok(Math.abs(z.shown - z.remaining) <= 1, "the lit digits are not the current second");
  // at rest there is a timer, not a frame loop: a few lead-in frames per second instead of sixty
  const dt = (z.now - a.now) / 1000;
  const rafPerSecond = (z.raf - a.raf) / dt;
  const loopFramesPerSecond = (z.loop.frames - a.loop.frames) / dt;
  assert.ok(rafPerSecond <= 12, `${rafPerSecond.toFixed(1)} animation frames per second were requested while only the seconds changed`);
  assert.ok(loopFramesPerSecond >= 1 && loopFramesPerSecond <= 6, `${loopFramesPerSecond.toFixed(1)} loop frames per second`);
  assert.ok(z.loop.watchdogs - a.loop.watchdogs <= 1, `${z.loop.watchdogs - a.loop.watchdogs} animation frames were not served in time while the page was visible`);
  let engineFrames = -1;
  if (a.counters && z.counters) {
    engineFrames = z.counters.frames - a.counters.frames;
    assert.ok(engineFrames >= seconds && engineFrames <= seconds + 2, `the engine drew ${engineFrames} frames for ${seconds} second changes`);
  } else {
    c.note("this engine has no debug counters: frames drawn per second were not counted");
  }
  // a hidden page stops the loop and catches up when it is shown again
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.waitForFunction(() => window.defconBoard.loop.waiting === "idle", null, { timeout: 3000, polling: 20 });
  const hidden = await snap();
  await page.waitForTimeout(2500);
  const stillHidden = await snap();
  assert.equal(stillHidden.loop.steps, hidden.loop.steps, "the loop steps while the page is hidden");
  await page.evaluate(() => {
    delete document.visibilityState;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.waitForFunction((n) => window.defconBoard.loop.stats.steps > n && window.defconBoard.loop.waiting !== "idle", hidden.loop.steps, { timeout: 3000, polling: 20 });
  const back = await snap();
  if (back.shown !== null) assert.ok(Math.abs(back.shown - back.remaining) <= 1, "after being hidden the board did not catch up with the clock");
  await assertClean(p);
  c.numbers({ seconds, frameMs, medianLateMs: median(late), maxLateMs: Math.max(...late), minLateMs: Math.min(...late), stragglers, rafPerSecond, loopFramesPerSecond, engineFrames });
});

await test("main loop: after a new target and after a return to the tab the next second is on time (only values set by hand wait for the flash gate)", async (c) => {
  const p = await mainPage();
  await waitLoaded(p);
  await calm(p);
  await waitSettled(p).catch(() => {});
  const page = p.page;
  const frameMs = await measureFrameMs(page);
  assert.equal((await state(p)).view.running, true, "the case needs a running countdown");
  /**
   * In the page: wait until `beforeMs` before a second boundary, then set a new target (a whole number of
   * hours away, so that the boundaries stay where they are) or come back from a hidden tab; watch the lit
   * digits (what the simulation shows, sampled every few milliseconds) and report when they show the second
   * that begins at the boundary.
   */
  const probe = (kind, beforeMs, shiftMs) =>
    page.evaluate(
      async ([kind, beforeMs, shiftMs]) => {
        const d = window.defconBoard;
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const target = d.sim.view(Date.now()).targetEpochMs;
        // the first boundary that is at least 1.6 s away: the remaining time is a whole number of seconds
        const from = Date.now() + 1600;
        const B = from + ((((target - from) % 1000) + 1000) % 1000);
        const hide = (hidden) => {
          if (hidden) Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
          else delete document.visibilityState;
          document.dispatchEvent(new Event("visibilitychange"));
        };
        if (kind === "return") hide(true); // away for a second and a half
        while (Date.now() < B - beforeMs - 5) await sleep(1);
        while (Date.now() < B - beforeMs) {
          /* the last milliseconds are waited for exactly */
        }
        const actedAt = Date.now();
        if (kind === "target") d.app.act.setTarget(target + shiftMs);
        else hide(false);
        const want = d.sim.view(B + 1).remainingSeconds; // the second that begins at the boundary
        let shownAt = null;
        let changedAt = null; // when the digits first followed the action itself
        const before = d.sim.debug().shownSeconds;
        while (Date.now() < B + 700) {
          const shown = d.sim.debug().shownSeconds;
          if (changedAt === null && shown !== before) changedAt = Date.now();
          if (shown === want) {
            shownAt = Date.now();
            break;
          }
          await sleep(1);
        }
        await sleep(350); // come to rest before the next sample
        return { beforeMs, actedMsBefore: B - actedAt, followedMsBefore: changedAt === null ? null : B - changedAt, lateMs: shownAt === null ? null : shownAt - B };
      },
      [kind, beforeMs, shiftMs],
    );
  // The gate of 200 ms between two changes of the display is for values set by hand. A boundary of the
  // running clock that falls into it is shown when it is due: within one frame, as everywhere else. (The
  // digits are sampled with timers, which adds up to 5 ms to what is measured.)
  const limit = frameMs + 2 + 5;
  const numbers = { frameMs };
  for (const kind of ["target", "return"]) {
    const samples = [];
    // 150 to 25 ms before the boundary: with a gate that held natural seconds back these came 50 to 175 ms late
    for (const [i, beforeMs] of [150, 110, 80, 60, 40, 25].entries()) samples.push(await probe(kind, beforeMs, (i % 2 ? -1 : 1) * 3600000));
    const late = samples.map((x) => x.lateMs);
    const text = samples.map((x) => `${x.beforeMs}:${x.lateMs === null ? "never" : `${x.lateMs}`}`).join(" ");
    assert.ok(late.every((v) => v !== null), `${kind}: the second after the boundary was not shown within 700 ms (ms before the boundary:ms late = ${text})`);
    assert.ok(late.every((v) => v >= -1), `${kind}: a second was shown early (${text})`);
    // (one straggler is tolerated, as in the case above: this machine is busy with other work)
    const stragglers = late.filter((v) => v > limit).length;
    assert.ok(median(late) <= limit, `${kind}: median lateness ${median(late)} ms, one frame is ${frameMs.toFixed(2)} ms (${text})`);
    assert.ok(stragglers <= 1, `${kind}: ${stragglers} of ${late.length} seconds came later than one frame (${text}; one frame is ${frameMs.toFixed(2)} ms)`);
    numbers[`${kind}MedianLateMs`] = median(late);
    numbers[`${kind}MaxLateMs`] = Math.max(...late);
    numbers[`${kind}LateMs`] = late.join(" ");
  }
  await waitSettled(p).catch(() => {});
  const s = await state(p);
  assert.equal(s.view.running, true);
  await assertClean(p);
  c.numbers(numbers);
});

await test("flash limit: no control makes the picture flash, however it is hammered (held Enter, ten clicks a second, shaken faders)", async (c) => {
  const p = await mainPage();
  await calm(p);
  const page = p.page;
  await installFlashProbe(page);
  const numbers = {};
  const within = (what, n) => assert.ok(n <= 2 * MAX_FLASHES, `${what}: ${n} changes within one second on screen, that is ${n / 2} flashes (the limit is ${MAX_FLASHES})`);
  try {
    // ---- the HDR test strip: bright patches across the picture ----------------------------------------------
    await page.keyboard.press("s");
    await page.waitForFunction(() => window.defconBoard.ui.sheetOpen, null, { timeout: 2000 });
    const summary = page.locator("#diagnostics > summary");
    await summary.scrollIntoViewIfNeeded();
    if (!(await page.evaluate(() => document.getElementById("diagnostics").open))) await summary.click();
    const stripKey = page.locator("#strip-button");
    await stripKey.scrollIntoViewIfNeeded();
    await stripKey.focus();
    let t0 = await pageNow(page);
    let downs = await holdEnter(page, 3000);
    await page.waitForTimeout(500);
    let st = await flashStats(page, t0);
    numbers.stripHeldEnterKeydowns = downs;
    numbers.stripHeldEnterFlips = st.strip.flips;
    within("Enter held on the Test strip key", st.strip.mostInOneSecond);
    // a held key is one press: the strip went on, once, and stays
    assert.ok(st.strip.flips <= 1, `Enter held on the Test strip key: the strip changed ${st.strip.flips} times on screen`);
    assert.deepEqual([await page.evaluate(() => window.defconBoard.app.stripOn), st.last && st.last.strip, await stripKey.getAttribute("aria-pressed")], [true, true, "true"], "one press of the held key switches the strip on");
    // ten clicks a second: every click is taken (the key shows it), the strip follows no faster than allowed
    t0 = await pageNow(page);
    await clickFast(page, stripKey, 31);
    await page.waitForTimeout(600);
    st = await flashStats(page, t0);
    numbers.stripClicksFlips = st.strip.flips;
    numbers.stripClicksMostInOneSecond = st.strip.mostInOneSecond;
    within("ten clicks a second on the Test strip key", st.strip.mostInOneSecond);
    assert.ok(st.strip.flips >= 2, "the strip did not follow the clicks at all");
    // 31 clicks from "on": the last request is "off", and that is what is on screen in the end
    assert.deepEqual([await page.evaluate(() => window.defconBoard.app.stripOn), st.last && st.last.strip, await page.locator("#strip-legend").isHidden()], [false, false, true], "the strip does not end in the state that was asked for last");

    // ---- exposure: the whole picture brighter and darker ---------------------------------------------------
    const exposure = page.locator("#exposure");
    await exposure.scrollIntoViewIfNeeded();
    await exposure.focus();
    t0 = await pageNow(page);
    for (let i = 0; i < 90; i++) {
      await page.keyboard.press(i % 2 ? "Home" : "End"); // the two ends of the fader in turn
      await page.waitForTimeout(23);
    }
    await page.waitForTimeout(500);
    st = await flashStats(page, t0);
    numbers.exposureKeysReversals = st.exposureEV.reversals;
    numbers.exposureKeysMostInOneSecond = st.exposureEV.mostInOneSecond;
    within("End and Home in turn on the exposure fader, thirty a second", st.exposureEV.mostInOneSecond);
    assert.ok(st.exposureEV.reversals >= 2, "the exposure did not follow the fader at all");
    let s = await state(p);
    assert.equal(s.settings.exposureEV, -2, "the fader's own value follows every key");
    assert.equal(s.display.exposureEV, -2, "the picture ends at the value the fader was left at");
    // the same from a script, every 5 ms for two seconds
    t0 = await pageNow(page);
    await page.evaluate(
      () =>
        new Promise((resolve) => {
          let n = 0;
          const id = setInterval(() => {
            window.defconBoard.app.act.setSetting("exposureEV", n % 2 ? -2 : 2, false);
            if (++n >= 400) {
              clearInterval(id);
              window.defconBoard.app.act.setSetting("exposureEV", 0.5, true);
              resolve();
            }
          }, 5);
        }),
    );
    await page.waitForFunction(() => window.defconBoard.engine.info.settings.exposureEV === 0.5, null, { timeout: 3000, polling: 20 });
    st = await flashStats(page, t0);
    numbers.exposureScriptMostInOneSecond = st.exposureEV.mostInOneSecond;
    within("exposure set to +2 and -2 in turn every 5 ms", st.exposureEV.mostInOneSecond);
    await page.evaluate(() => window.defconBoard.app.act.resetSetting("exposureEV"));
    await page.waitForFunction(() => window.defconBoard.engine.info.settings.exposureEV === 0, null, { timeout: 3000, polling: 20 });

    // ---- glare: a switch of the display transform ---------------------------------------------------------
    const glare = page.getByRole("switch", { name: "Glare" });
    t0 = await pageNow(page);
    await clickFast(page, glare, 30);
    await page.waitForTimeout(600);
    st = await flashStats(page, t0);
    numbers.glareClicksMostInOneSecond = st.glare.mostInOneSecond;
    within("ten clicks a second on the Glare switch", st.glare.mostInOneSecond);
    s = await state(p);
    assert.equal(s.display.glare, s.settings.glare, "the picture ends in the state the switch shows");
    if (!s.settings.glare) await glare.click();

    // ---- keys that are not on the picture: a held Enter is one press ---------------------------------------
    const holdKey = page.locator("#hold-button");
    await holdKey.scrollIntoViewIfNeeded();
    await holdKey.focus();
    let before = await page.evaluate(() => ({ writes: window.__flash.writes, running: window.defconBoard.sim.view(Date.now()).running }));
    downs = await holdEnter(page, 2500);
    let after = await page.evaluate(() => ({ writes: window.__flash.writes, running: window.defconBoard.sim.view(Date.now()).running }));
    numbers.holdHeldEnterStorageWrites = after.writes - before.writes;
    assert.equal(after.running, !before.running, "Enter held on Hold: one press, the countdown is on hold");
    assert.ok(after.writes - before.writes <= 2, `Enter held on Hold wrote to storage ${after.writes - before.writes} times (${downs} keydowns)`);
    await page.keyboard.press("Enter");
    assert.equal((await state(p)).view.running, before.running, "a second press resumes");

    // the sheet's own close key, and the Settings key that gets the focus when the sheet closes
    const sheetChanges = () => page.evaluate(() => window.__flash.sheet.splice(0));
    await sheetChanges();
    await page.locator("#sheet-close").focus();
    await holdEnter(page, 2000);
    let changes = await sheetChanges();
    assert.deepEqual(changes, ["closed"], "Enter held on Close: the sheet closes, once");
    assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.id), "settings-button");
    await holdEnter(page, 2000);
    changes = await sheetChanges();
    assert.equal(changes.length, 1, `Enter held on Settings: the sheet changed ${changes.length} times (${changes.join(", ")})`);
    assert.equal((await state(p)).sheetOpen, true);
    await page.keyboard.press("Escape");
    numbers.sheetHeldEnterChanges = changes.length;

    // sound
    await wake(p);
    await page.locator("#sound-button").focus();
    await page.evaluate(() => window.__flash.sound.splice(0));
    await holdEnter(page, 2500);
    await page.waitForFunction(() => window.defconBoard.audio.state === "running", null, { timeout: 20000 });
    const soundChanges = await page.evaluate(() => window.__flash.sound.splice(0));
    numbers.soundHeldEnterChanges = soundChanges.length;
    assert.deepEqual(soundChanges, ["on"], "Enter held on Sound: the sound is switched on, once");
    await page.keyboard.press("Enter");
    assert.equal((await state(p)).audio.state, "off");

    // ---- fullscreen: the whole screen is redrawn ------------------------------------------------------------
    if (await page.evaluate(() => document.fullscreenEnabled === true)) {
      const full = page.locator("#fullscreen-button");
      await wake(p);
      await full.focus();
      t0 = await pageNow(page);
      await holdEnter(page, 2500);
      await page.waitForTimeout(700);
      st = await flashStats(page, t0);
      numbers.fullscreenHeldEnterChanges = st.fullscreen.changes;
      assert.equal(st.fullscreen.changes, 1, `Enter held on Fullscreen: the screen changed ${st.fullscreen.changes} times`);
      assert.equal(await page.evaluate(() => !!document.fullscreenElement), true);
      await wake(p);
      t0 = await pageNow(page);
      await clickFast(page, full, 30);
      await page.waitForTimeout(1200);
      st = await flashStats(page, t0);
      numbers.fullscreenClicksChanges = st.fullscreen.changes;
      numbers.fullscreenClicksMostInOneSecond = st.fullscreen.mostInOneSecond;
      within("ten clicks a second on the Fullscreen key", st.fullscreen.mostInOneSecond);
      assert.ok(st.fullscreen.changes >= 2, "fullscreen did not follow the clicks at all");
      // the key shows what the screen is, whatever was clicked
      assert.equal(await full.getAttribute("aria-pressed"), String(await page.evaluate(() => !!document.fullscreenElement)));
      if (await page.evaluate(() => !!document.fullscreenElement)) {
        await page.evaluate(() => document.exitFullscreen());
        await page.waitForFunction(() => !document.fullscreenElement, null, { timeout: 5000 });
      }
      await page.waitForTimeout(600); // the key rests for half a second after a change
    } else {
      c.note("fullscreen is not available here: not hammered");
    }
    await assertClean(p);
  } finally {
    await removeFlashProbe(page).catch(() => {});
  }
  c.numbers(numbers);
});

await test("notices: however fast they come and go, a notice comes up at most three times a second; the latest text wins, an error is not pushed aside", async (c) => {
  const p = await mainPage();
  await calm(p);
  const r = await p.page.evaluate(async () => {
    const status = window.defconBoard.ui.status;
    const el = document.getElementById("notice");
    const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
    const ups = []; // every time the notice came up from nothing: { t, text }
    let hidden = el.hidden;
    const look = () => {
      if (el.hidden === hidden) return;
      hidden = el.hidden;
      if (!hidden) ups.push({ t: performance.now(), text: el.textContent, kind: el.getAttribute("data-kind") });
    };
    const observer = new MutationObserver(look);
    observer.observe(el, { attributes: true, attributeFilter: ["hidden"] });
    // The observer runs a moment after the change, and on a loaded machine that moment varies by milliseconds.
    // The spacing is therefore also taken from the clock reading on which the page decided to show the notice:
    // the last value performance.now() returned before `hidden` was switched off.
    const realNow = performance.now.bind(performance);
    let lastNow = 0;
    performance.now = () => (lastNow = realNow());
    const hiddenProp = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "hidden");
    const decided = [];
    Object.defineProperty(el, "hidden", {
      configurable: true,
      get() {
        return hiddenProp.get.call(this);
      },
      set(v) {
        const was = hiddenProp.get.call(this);
        hiddenProp.set.call(this, v);
        if (was && !v) decided.push(lastNow);
      },
    });
    const out = {};
    try {
      status.clearNotice();
      await sleep(600);
      decided.length = 0;
      // (1) shown and taken away every 40 ms for 2.4 s, as a request that fails at once does when its key is hammered
      let t0 = performance.now();
      let n = 0;
      while (performance.now() - t0 < 2400) {
        status.notice(`notice ${++n}`, { key: "test" });
        await sleep(25);
        status.clearNotice("test");
        await sleep(15);
      }
      look();
      const times = ups.map((u) => u.t);
      let most = 0;
      for (let i = 0; i < times.length; i++) most = Math.max(most, times.filter((t) => t >= times[i] && t < times[i] + 1000).length);
      const gaps = times.slice(1).map((t, i) => t - times[i]);
      const decidedGaps = decided.slice(1).map((t, i) => t - decided[i]);
      out.hammer = { asked: n, came: times.length, decided: decided.length, mostInOneSecond: most, smallestGapMs: Math.min(...decidedGaps), smallestSeenGapMs: Math.min(...gaps) };
      // (2) after a pause a notice is there at once; two that follow while it may not come up yet: the latest wins
      status.clearNotice();
      await sleep(600);
      ups.length = 0;
      t0 = performance.now();
      status.notice("first", { key: "a" });
      look();
      out.atOnce = ups.length === 1 && ups[0].text === "first" ? ups[0].t - t0 : -1;
      status.clearNotice("a");
      look();
      status.notice("second", { key: "b" });
      status.notice("third", { key: "c" });
      out.heldBack = el.hidden;
      await sleep(600);
      look();
      out.latest = ups.map((u) => [u.text, Math.round(u.t - ups[0].t)]);
      // (3) an error that waits is not replaced by a remark
      status.clearNotice();
      await sleep(600);
      ups.length = 0;
      status.notice("first", { key: "a" });
      look(); // (shown and taken away in one go: the observer would only see the end)
      status.clearNotice("a");
      look();
      status.notice("the error", { key: "e", kind: "error" });
      status.notice("a remark", { key: "r" });
      await sleep(600);
      look();
      out.error = ups.map((u) => [u.text, u.kind]);
      // (4) a text that replaces one that stands is not held back, and is no new appearance
      const before = ups.length;
      status.notice("replaced", { key: "r" });
      out.replacedAtOnce = [el.textContent, el.hidden, ups.length - before];
      // (5) a notice that is taken back while it waits never comes
      status.clearNotice();
      await sleep(600);
      ups.length = 0;
      status.notice("first", { key: "a" });
      look();
      status.clearNotice("a");
      look();
      status.notice("taken back", { key: "t" });
      status.clearNotice("t");
      await sleep(600);
      look();
      out.takenBack = ups.map((u) => u.text);
    } finally {
      observer.disconnect();
      delete el.hidden;
      delete performance.now;
      status.clearNotice();
    }
    return out;
  });
  c.numbers({ asked: r.hammer.asked, came: r.hammer.came, mostInOneSecond: r.hammer.mostInOneSecond, smallestGapMs: Number(r.hammer.smallestGapMs.toFixed(1)), smallestSeenGapMs: Number(r.hammer.smallestSeenGapMs.toFixed(1)), afterAPauseMs: Number(r.atOnce.toFixed(2)) });
  assert.ok(r.hammer.mostInOneSecond <= MAX_FLASHES, `a notice came up ${r.hammer.mostInOneSecond} times within one second (the limit is ${MAX_FLASHES})`);
  assert.equal(r.hammer.decided, r.hammer.came, "every appearance the observer saw was also seen at the property");
  assert.ok(r.hammer.smallestGapMs >= 350, `two appearances ${r.hammer.smallestGapMs.toFixed(1)} ms apart`);
  // as seen by the observer: the same spacing, less what a busy machine delays one observation against the next
  assert.ok(r.hammer.smallestSeenGapMs >= 350 - 16.7, `two appearances seen ${r.hammer.smallestSeenGapMs.toFixed(1)} ms apart`);
  assert.ok(r.hammer.came >= 5, `only ${r.hammer.came} of ${r.hammer.asked} notices were seen in 2.4 s: the limit must not swallow them all`);
  assert.ok(r.atOnce >= 0 && r.atOnce < 5, `a notice after a pause has to be there at once (${r.atOnce})`);
  assert.equal(r.heldBack, true, "a notice came up again right after it had left");
  assert.deepEqual(r.latest.map((x) => x[0]), ["first", "third"]);
  assert.ok(r.latest[1][1] >= 350 && r.latest[1][1] < 600, `the notice that waited came ${r.latest[1][1]} ms after the one before`);
  assert.deepEqual(r.error, [["first", null], ["the error", "error"]]);
  assert.deepEqual(r.replacedAtOnce, ["replaced", false, 0]);
  assert.deepEqual(r.takenBack, ["first"]);
  await assertClean(p);
});

await test("diagnostics: the panel lists what spec section 9a asks for; result code on the clipboard; HDR test strip", async (c) => {
  const p = await mainPage();
  await calm(p);
  const page = p.page;
  await page.keyboard.press("s");
  const summary = page.locator("#diagnostics > summary");
  await summary.scrollIntoViewIfNeeded();
  await summary.click();
  await page.waitForFunction(() => document.querySelectorAll("#diagnostic-rows dt").length > 5, null, { timeout: 3000 });
  const rows = await page.$$eval("#diagnostic-rows dt", (dts) => dts.map((dt) => [dt.textContent, dt.nextElementSibling.textContent]));
  const by = Object.fromEntries(rows);
  const info = await page.evaluate(() => {
    const i = window.defconBoard.engine.info;
    return { backend: i.backend, backendReason: i.backendReason, tier: i.tier, tierReason: i.tierReason, accumFormat: i.accumFormat, plate: i.plate, canvas: { width: i.canvas ? i.canvas.width : null }, dpr: devicePixelRatio, hdrAvailable: i.hdrAvailable };
  });
  const wantLabels = [
    "Backend", // webgpu / webgl2 and why
    "Adapter", // adapter info
    "Texture limits",
    "Float target", // float target format
    "Media queries", // HDR and P3 media queries
    "Canvas configuration", // canvas configuration actually accepted
    "Tier", // chosen tier
    "Tier choice", // and why
    "Pixel ratio and canvas", // device pixel ratio and canvas size
    "Decode time",
    "GPU memory estimate",
    "Device memory", // navigator.deviceMemory
    "Decompression", // DecompressionStream availability
    "Audio", // audio state
    "Checksum failures",
  ];
  for (const label of wantLabels) {
    if (label === "Tier choice" && !info.tierReason) continue;
    assert.ok(typeof by[label] === "string" && by[label].trim() !== "", `diagnostics row "${label}" is missing or empty (rows: ${rows.map((r) => r[0]).join(", ")})`);
    assert.ok(!/undefined|NaN|\[object|null/.test(by[label]), `diagnostics row "${label}" shows ${by[label]}`);
  }
  assert.ok(by["Backend"].includes(info.backend), `Backend row "${by["Backend"]}" does not name ${info.backend}`);
  assert.ok(by["Float target"].includes(info.accumFormat));
  assert.ok(by["Tier"].startsWith(`${info.tier} (${info.plate.width} \u00d7 ${info.plate.height})`));
  assert.match(by["Media queries"], /^dynamic-range: high (yes|no), color-gamut: p3 (yes|no)$/);
  assert.match(by["Decompression"], /^DecompressionStream (available|not available)/);
  assert.match(by["Decode time"], /^\d+(\.\d)? m?s/);
  assert.match(by["GPU memory estimate"], /^\d+(\.\d)? MB$/);
  assert.equal(by["Checksum failures"], "none");
  assert.equal(by["Settings storage"], "localStorage");

  // --- result code
  await page.getByRole("button", { name: "Copy result code" }).click();
  await page.waitForFunction(() => /Copied|may not write/.test(document.getElementById("result-note").textContent), null, { timeout: 5000 });
  const code = await page.locator("#result-code").inputValue();
  const note = await page.locator("#result-note").textContent();
  assert.match(code, /^DB1\.[A-Za-z0-9_-]+$/, "the result code is not DB1. + base64url on one line");
  assert.ok(code.length < RESULT_LIMIT, `the result code has ${code.length} characters`);
  const probe = decodeResultCode(code);
  assert.equal(probe.v, 1);
  assert.equal(probe.be, info.backend);
  assert.equal(probe.tier.on, info.tier);
  assert.deepEqual(probe.tier.px, [info.plate.width, info.plate.height]);
  assert.equal(probe.fmt[0], info.accumFormat);
  assert.equal(probe.dpr, info.dpr);
  assert.equal(probe.ls, 1);
  assert.equal(probe.ck, 0);
  assert.ok(typeof probe.ua === "string" && probe.ua.length > 10);
  assert.ok(typeof probe.ad === "string" && typeof probe.why === "string" && probe.lim && probe.mq && probe.cv && probe.ms && typeof probe.gpu === "number" && typeof probe.au === "string");
  let clipboard = null;
  try {
    clipboard = await page.evaluate(() => navigator.clipboard.readText());
  } catch (err) {
    c.note(`the clipboard cannot be read back in this browser: ${err.message.split("\n")[0]}`);
  }
  if (clipboard !== null) {
    assert.equal(clipboard, code, "the clipboard does not hold the result code");
    assert.match(note, /^Copied \(\d+ characters\)/);
  }

  // --- HDR test strip
  const stripKey = page.locator("#strip-button");
  const stageShot = async () => pngToRgb8(decodePng8(await page.locator("#board").screenshot()));
  const before = await stageShot();
  await stripKey.click();
  await page.waitForFunction(() => !document.getElementById("strip-legend").hidden, null, { timeout: 3000 });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 250)))));
  assert.equal(await stripKey.getAttribute("aria-pressed"), "true");
  const strip = await page.evaluate(() => {
    const legend = document.getElementById("strip-legend");
    const r = legend.getBoundingClientRect();
    const st = document.getElementById("stage").getBoundingClientRect();
    const labels = Array.from(legend.children).map((el) => {
      const q = el.getBoundingClientRect();
      return { text: el.textContent, centre: q.left + q.width / 2 - st.left };
    });
    const layout = window.defconBoard.engine.showHdrStrip(true);
    return { left: r.left - st.left, right: r.right - st.left, top: r.top - st.top, bottom: r.bottom - st.top, stageW: st.width, stageH: st.height, labels, layout };
  });
  assert.deepEqual(strip.labels.map((l) => l.text), ["1\u00d7", "1.5\u00d7", "2\u00d7", "3\u00d7", "4\u00d7", "6\u00d7", "8\u00d7"], "labels of the patches: 1.0, 1.5, 2, 3, 4, 6, 8 times SDR white");
  assert.deepEqual(strip.layout.levels, [1, 1.5, 2, 3, 4, 6, 8]);
  assert.ok(strip.left >= -1 && strip.right <= strip.stageW + 1 && strip.top >= 0 && strip.bottom <= strip.stageH + 1, "the labels of the strip leave the picture");
  // each label stands under its patch (seven equal patches across the strip)
  strip.labels.forEach((l, i) => {
    const centre = strip.layout.x + (strip.layout.width * (i + 0.5)) / 7;
    assert.ok(Math.abs(l.centre - centre) < strip.layout.width / 28, `label ${l.text} is ${Math.abs(l.centre - centre).toFixed(1)} px off its patch`);
  });
  assert.ok(Math.abs(strip.top - (strip.layout.y + strip.layout.height)) < 2, "the labels are not directly under the strip");
  const withStrip = await stageShot();
  let changed = 0;
  for (let i = 0; i < before.length; i += 3) if (Math.abs(before[i] - withStrip[i]) + Math.abs(before[i + 1] - withStrip[i + 1]) + Math.abs(before[i + 2] - withStrip[i + 2]) > 24) changed++;
  assert.ok(changed > 500, `the test strip changed only ${changed} pixels of the picture`);
  await shot(p, "strip");
  // Esc closes the sheet and takes the strip away with it
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#strip-legend").isHidden(), true);
  assert.equal(await page.evaluate(() => window.defconBoard.app.stripOn), false);
  assert.equal((await state(p)).sheetOpen, false);
  await assertClean(p);
  c.numbers({ rows: rows.length, codeChars: code.length, clipboard: clipboard === null ? -1 : 1, stripPixelsChanged: changed });
});

await test("accessibility: names, sizes, focus order, reduced motion", async (c) => {
  const p = await mainPage();
  await calm(p);
  const page = p.page;
  await page.keyboard.press("s");
  await page.evaluate(() => {
    document.getElementById("diagnostics").open = true;
  });
  const controls = await page.evaluate(() => window.__uiTest.controls());
  assert.ok(controls.length >= 25, `only ${controls.length} controls found`);
  for (const ctl of controls) {
    assert.ok(ctl.name && ctl.name.length >= 1, `a ${ctl.tag}${ctl.id ? `#${ctl.id}` : ""} has no accessible name`);
    assert.ok(ctl.width >= 24 && ctl.height >= 24, `${ctl.name}: ${ctl.width.toFixed(0)} x ${ctl.height.toFixed(0)} px is too small to hit`);
  }
  const names = controls.filter((x) => x.id !== "strip-button-hdr").map((x) => `${x.role}: ${x.name}`);
  assert.equal(new Set(names).size, names.length, `two controls share a name: ${names.filter((n, i) => names.indexOf(n) !== i).join(", ")}`);
  // the picture has a text alternative, the level is announced, the page has a language and one main landmark
  const page_ = await page.evaluate(() => ({
    lang: document.documentElement.lang,
    mains: document.querySelectorAll("main").length,
    canvasRole: document.getElementById("board").getAttribute("role"),
    canvasLabel: document.getElementById("board").getAttribute("aria-label"),
    live: Array.from(document.querySelectorAll('[role="status"], [role="alert"]')).length,
    headings: Array.from(document.querySelectorAll("#sheet h1, #sheet h2")).map((el) => `${el.tagName}:${el.textContent}`),
    sheetFont: parseFloat(getComputedStyle(document.querySelector(".row-label")).fontSize),
    hintFont: parseFloat(getComputedStyle(document.querySelector(".hint")).fontSize),
  }));
  assert.equal(page_.lang, "en");
  assert.equal(page_.mains, 1);
  assert.equal(page_.canvasRole, "img");
  assert.ok(page_.canvasLabel.length > 20);
  assert.ok(page_.live >= 3);
  assert.deepEqual(page_.headings, ["H1:Settings", "H2:Countdown", "H2:DEFCON", "H2:Display", "H2:Sound", "H2:Indicators"]);
  assert.ok(page_.sheetFont >= 12 && page_.hintFont >= 10.5, `text of ${page_.sheetFont} / ${page_.hintFont} px`);
  // Tab walks through the cluster and then through the sheet in reading order; every stop shows a focus ring
  await calm(p);
  await page.keyboard.press("s");
  await page.keyboard.press("Tab");
  const stops = [];
  for (let i = 0; i < 60 && stops.length < 24; i++) {
    const stop = await page.evaluate(() => {
      const a = document.activeElement;
      const ring = a.matches(".switch-input") ? getComputedStyle(a.nextElementSibling) : getComputedStyle(a);
      return { id: a.id || a.dataset.level || a.dataset.tier || a.tagName.toLowerCase(), ring: ring.outlineStyle !== "none" && parseFloat(ring.outlineWidth) >= 2 };
    });
    // (a date field has a stop for each of its parts)
    if (!stops.length || stops[stops.length - 1].id !== stop.id) stops.push(stop);
    await page.keyboard.press("Tab");
  }
  assert.deepEqual(
    stops.map((x) => x.id),
    ["sheet-close", "target", "remaining-days", "remaining-hours", "remaining-minutes", "remaining-seconds", "hold-button", "reset-button", "5", "4", "3", "2", "1", "exposure", "room-lights", "sign-backlight", "glare"].concat(stops.slice(17).map((x) => x.id)),
    "the Tab order is not the reading order",
  );
  for (const stop of stops) assert.ok(stop.ring, `no focus ring on ${stop.id}`);
  await page.keyboard.press("Escape");

  // prefers-reduced-motion: no fades, no moving progress bar
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.keyboard.press("s");
  const motion = await page.evaluate(() => ({
    cluster: getComputedStyle(document.querySelector(".cluster")).transitionDuration,
    sheet: getComputedStyle(document.querySelector(".sheet-body")).animationName,
    progress: getComputedStyle(document.querySelector("#progress > span")).transitionDuration,
  }));
  assert.deepEqual(motion, { cluster: "0s", sheet: "none", progress: "0s" }, "UI motion with prefers-reduced-motion");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.keyboard.press("Escape");
  // forced colours: the lit state of a key does not depend on the palette alone
  await page.emulateMedia({ forcedColors: "active" });
  await page.keyboard.press("s");
  const forced = await page.evaluate(() => {
    const lit = getComputedStyle(document.querySelector('.level-key[aria-pressed="true"]'));
    const unlit = getComputedStyle(document.querySelector('.level-key[aria-pressed="false"]'));
    return { lit: lit.backgroundColor, unlit: unlit.backgroundColor, border: unlit.borderTopStyle };
  });
  assert.notEqual(forced.lit, forced.unlit, "in forced colours a lit key looks like an unlit one");
  assert.equal(forced.border, "solid");
  await page.emulateMedia({ forcedColors: "none" });
  await page.keyboard.press("Escape");
  await assertClean(p);
  c.numbers({ controls: controls.length, tabStops: stops.length, labelPx: page_.sheetFont });
});

await test("a phone without 8 GB: Auto stops below a tier above 4 megapixels, and the Quality row says that it exists", async (c) => {
  // The rule of the automatic choice for phones and tablets (autoTierLimit in the engine), on the installed
  // plate, as the page shows it. The emulated phone is Chromium's: touch, a mobile viewport and 4 GB reported.
  const CAP = 4e6;
  const big = INDEX.tiers.filter((x) => x.width * x.height > CAP).map((x) => x.tier);
  const below = INDEX.tiers.filter((x) => x.width * x.height <= CAP).pop();
  if (!big.length || !below) return c.skip("the installed plate has no tier above 4 megapixels next to a smaller one");
  const held = big[0];
  const p = await openPage({
    viewport: { width: 844, height: 390 },
    dpr: 3,
    touch: true,
    mobile: true,
    tier: "auto",
    initScripts: [`Object.defineProperty(Navigator.prototype, "deviceMemory", { configurable: true, get: () => 4 });`],
  });
  try {
    const page = p.page;
    await waitLoaded(p);
    await page.waitForFunction((name) => window.defconBoard.engine.info.tier === name && window.defconBoard.engine.info.tierComplete, below.tier, { timeout: 240000, polling: 200 });
    const info = await page.evaluate(() => {
      const i = window.defconBoard.engine.info;
      return { tier: i.tier, setting: i.tierSetting, target: i.tierTarget, held: i.tierHeld, limit: i.autoTierMaxPixels, reason: i.tierReason, canvas: [i.canvas.width, i.canvas.height], memory: i.deviceMemory, coarse: matchMedia("(pointer: coarse)").matches };
    });
    assert.deepEqual([info.memory, info.coarse, info.limit], [4, true, CAP], "the page is not taken for a phone that reports 4 GB");
    assert.deepEqual([info.tier, info.setting, info.target, info.held], [below.tier, "auto", below.tier, held], `canvas ${info.canvas.join(" x ")}: ${info.reason}`);
    assert.match(info.reason, new RegExp(`^auto: ${held} would fit the canvas, but the automatic choice takes no plate above 4\\.0 megapixels on a phone or a tablet that does not report 8 GB of memory; using ${below.tier}$`));
    // the sheet: Auto is the pressed key, and the line under the keys names the tier that was left out
    await page.evaluate(() => window.defconBoard.ui.openSheet());
    await page.waitForFunction(() => window.defconBoard.ui.sheetOpen, null, { timeout: 3000 });
    await page.waitForFunction(() => !document.getElementById("tier-note").hidden, null, { timeout: 3000 });
    const sheet = await page.evaluate(() => {
      const note = document.getElementById("tier-note");
      const sh = document.getElementById("sheet").getBoundingClientRect();
      const r = note.getBoundingClientRect();
      const keys = [...document.querySelectorAll("#tier .key")].map((k) => ({ tier: k.dataset.tier, pressed: k.getAttribute("aria-pressed"), top: Math.round(k.getBoundingClientRect().top) }));
      return { note: note.textContent, inside: r.left >= sh.left - 0.5 && r.right <= sh.right + 0.5 && r.width > 0, keys, held: window.defconBoard.engine.info.tierHeld, scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth };
    });
    assert.deepEqual(sheet.keys.filter((k) => k.pressed === "true").map((k) => k.tier), ["auto"]);
    assert.equal(new Set(sheet.keys.map((k) => k.top)).size, 1, "the Quality keys do not stand in one line");
    // (with the sheet open the board is smaller: the line goes by what the canvas asks for then)
    const line = `Showing ${below.tier}, ${below.width} \u00d7 ${below.height}.`;
    assert.equal(sheet.note, sheet.held === held ? `${line} Auto leaves out ${held} on this device to save memory; press ${held} to load it.` : line);
    assert.equal(sheet.held, held, "with the sheet open the canvas no longer asks for the larger tier: the case cannot show the line");
    assert.ok(sheet.inside, "the line under the Quality keys leaves the sheet");
    assert.ok(sheet.scrollW <= sheet.innerW, "the page scrolls sideways");
    // the line follows the canvas without a key being touched: turned upright the screen asks for no more
    // than is shown, and turned back it does again
    const noteIs = (want) => page.waitForFunction((text) => document.getElementById("tier-note").textContent === text, want, { timeout: 8000, polling: 50 });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForFunction(() => window.defconBoard.engine.info.tierHeld === null, null, { timeout: 8000, polling: 50 });
    await noteIs(line);
    await page.setViewportSize({ width: 844, height: 390 });
    await page.waitForFunction((name) => window.defconBoard.engine.info.tierHeld === name, held, { timeout: 8000, polling: 50 });
    await noteIs(`${line} Auto leaves out ${held} on this device to save memory; press ${held} to load it.`);
    await page.evaluate(() => document.getElementById("tier-note").scrollIntoView({ block: "center" }));
    await shot(p, "phone-auto-held");
    // the key of that tier asks the engine for it by name (the engine's setTier is replaced for this click:
    // loading the largest tier is the engine's own test)
    await page.evaluate((shown) => {
      window.__uiTest.tierCalls = [];
      window.defconBoard.engine.setTier = (name) => {
        window.__uiTest.tierCalls.push(name);
        return Promise.resolve({ tier: shown, ok: false, reason: "not loaded in this test" });
      };
    }, below.tier);
    try {
      await page.locator(`#tier .key[data-tier="${held}"]`).click();
      await page.waitForFunction(() => window.__uiTest.tierCalls.length >= 1, null, { timeout: 3000, polling: 20 });
      assert.deepEqual(await page.evaluate(() => window.__uiTest.tierCalls), [held]);
      assert.equal(await page.locator('#tier .key[aria-pressed="true"]').getAttribute("data-tier"), held);
    } finally {
      await page.evaluate(() => {
        delete window.defconBoard.engine.setTier; // the engine's own method again
      });
    }
    c.numbers({ canvas: info.canvas.join("x"), shows: info.tier, held: info.held, limitMegapixels: info.limit / 1e6 });
  } finally {
    await closePage(p);
  }
});

await test("load guard: after a page ended while a large plate loaded, Auto leaves it out, the page says so, and the next attempt is noted", async (c) => {
  // What a page leaves in storage when the system closes its tab while the largest plate loads, and what the
  // next page makes of it (ui/loadguard.js). On the installed plate, on a desktop that reports 8 GB: without
  // the note, Auto would load the large plate here. (This case loads the large plate whole, twice.)
  const CAP = 4e6;
  const big = INDEX.tiers.filter((x) => x.width * x.height > CAP).map((x) => x.tier);
  const below = INDEX.tiers.filter((x) => x.width * x.height <= CAP).pop();
  if (!big.length || !below) return c.skip("the installed plate has no tier above 4 megapixels next to a smaller one");
  if (SKIP_4K) return c.skip("DEFCON_UI_SKIP_4K: the case loads a plate above 4 megapixels whole");
  const held = big[0];
  // the note of a page that is no more: nobody holds the lock that goes with it
  const seed = { [STORAGE_KEY]: { v: 1, settings: { tier: held } }, [`${GUARD_KEY}/${"d".repeat(16)}`]: { tier: held, state: "loading" } };
  // (once per tab: a reload must find what the page itself has stored)
  const seedScript = `if (!sessionStorage.getItem("seeded")) { sessionStorage.setItem("seeded", "1"); for (const [k, v] of Object.entries(${JSON.stringify(seed)})) localStorage.setItem(k, JSON.stringify(v)); }`;
  const memory = `Object.defineProperty(Navigator.prototype, "deviceMemory", { configurable: true, get: () => 8 });`;
  const p = await openPage({ viewport: { width: 1920, height: 1080 }, tier: null, initScripts: [memory, seedScript] });
  const numbers = {};
  try {
    const page = p.page;
    const line = `Showing ${below.tier}, ${below.width} \u00d7 ${below.height}.`;
    const heldLine = `${line} Auto leaves out ${held} on this device because it did not finish loading last time; press ${held} to try again.`;
    const news = `The ${held} plate did not finish loading last time, so Auto leaves it out now. Press ${held} to try again.`;
    const failed = { tier: held, state: "failed" };
    const engineOf = (target) =>
      target.evaluate(() => {
        const i = window.defconBoard.engine.info;
        return { tier: i.tier, setting: i.tierSetting, target: i.tierTarget, held: i.tierHeld, limit: i.autoTierMaxPixels, reason: i.tierReason, complete: i.tierComplete, failedBefore: window.defconBoard.app.tierFailedBefore() };
      });
    const engineState = () => engineOf(page);
    const shows = (name) => page.waitForFunction((n) => window.defconBoard.engine.info.tier === n && window.defconBoard.engine.info.tierComplete && window.defconBoard.engine.info.tierTarget === n, name, { timeout: 240000, polling: 200 });
    const guard = (target = page) => target.evaluate((key) => window.__uiTest.guard(key), GUARD_KEY);
    const noted = (n, target = page) => target.waitForFunction(([key, want]) => window.__uiTest.guard(key).notes.length === want, [GUARD_KEY, n], { timeout: 5000, polling: 10 });
    const locks = (target = page) => target.evaluate(async () => (await navigator.locks.query()).held.map((l) => l.name));
    const unlocked = () => page.waitForFunction(async () => (await navigator.locks.query()).held.length === 0, null, { timeout: 5000, polling: 50 });
    const openSheet = async () => {
      await page.evaluate(() => window.defconBoard.ui.openSheet());
      await page.waitForFunction(() => window.defconBoard.ui.sheetOpen, null, { timeout: 3000 });
    };
    const key = (name) => page.locator(`#tier .key[data-tier="${name}"]`);
    const ownNote = async () => {
      const g = await guard();
      assert.equal(g.notes.length, 1, JSON.stringify(g));
      assert.deepEqual([g.notes[0].tier, g.notes[0].state], [held, "loading"]);
      assert.match(g.notes[0].id, /^[a-z0-9]{16}$/);
      assert.deepEqual(await locks(), [`defcon-board/loading-a-large-plate/${g.notes[0].id}`], "the page holds the lock that goes with its note");
      return g;
    };

    // ---- the start after the page that ended: it is recorded, the stored setting is not followed, and the
    // page says why
    await page.waitForFunction((text) => !document.getElementById("notice").hidden && document.getElementById("notice").textContent === text, news, { timeout: 20000, polling: 50 });
    let s = await state(p);
    assert.equal(s.settings.tier, "auto");
    assert.deepEqual(await guard(), { failed, notes: [] }, "the note of the page that ended became the record");
    assert.equal("tier" in s.stored.settings, false, "the setting that named the plate is still stored");
    await shows(below.tier);
    let e = await engineState();
    assert.deepEqual([e.tier, e.setting, e.held, e.limit, e.failedBefore], [below.tier, "auto", held, CAP, held], e.reason);
    assert.match(e.reason, new RegExp(`^auto: ${held} would fit the canvas, but the automatic choice takes no plate above 4\\.0 megapixels on a device on which a larger plate did not finish loading before; using ${below.tier}$`));
    await openSheet();
    assert.equal(await page.locator('#tier .key[aria-pressed="true"]').getAttribute("data-tier"), "auto");
    assert.equal(await page.locator("#tier-note").textContent(), heldLine);

    // ---- the next attempt: noted in storage before the plate takes its memory; the record stays beside it
    await key(held).click();
    await noted(1);
    assert.deepEqual((await ownNote()).failed, failed);
    const whileLoading = await engineState();
    assert.deepEqual([whileLoading.tier, whileLoading.target, whileLoading.setting], [below.tier, held, held]);
    // a second page of the site, opened while the first one tries again: it knows about the failure, loads
    // nothing large, and leaves the first page's note alone, also when it is left
    const other = await p.context.newPage();
    await other.addInitScript(installPageHelpers);
    await other.addInitScript(memory);
    await other.goto(p.url);
    await waitEngine(p, other);
    const oe = await engineOf(other);
    assert.deepEqual([oe.setting, oe.limit, oe.failedBefore], ["auto", CAP, held], "a second page forgot the failure while the first tries again");
    assert.notEqual(oe.target, held);
    assert.equal((await guard()).notes.length, 1);
    await other.goto("about:blank");
    await other.close();
    assert.deepEqual((await ownNote()).failed, failed);
    // the page goes into the browser's cache and comes back: the note goes with it and comes back with it
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
    await noted(0);
    await unlocked();
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    await noted(1);
    await ownNote();
    // given up by a key: the note goes, the record stays
    await page.waitForTimeout(400); // (the engine is asked for a tier at most once per 350 ms)
    await key(below.tier).click();
    await noted(0);
    assert.deepEqual(await guard(), { failed, notes: [] });
    await unlocked();
    await shows(below.tier);

    // ---- a reload with nothing large on its way: still known, no longer news, and the setting of the user holds
    await page.reload();
    await waitEngine(p);
    await waitLoaded(p);
    s = await state(p);
    assert.deepEqual([s.settings.tier, s.stored.settings.tier, await guard()], [below.tier, below.tier, { failed, notes: [] }]);
    assert.notEqual(s.notice, news);
    e = await engineState();
    assert.deepEqual([e.tier, e.setting, e.limit], [below.tier, below.tier, CAP]);

    // ---- leaving the page while the large plate loads is no failure of the device: its note goes, the record
    // stays as it was, and the page that comes next does not follow the stored setting by itself either
    await openSheet();
    await key(held).click();
    await noted(1);
    await page.reload();
    await waitEngine(p);
    await page.waitForFunction((text) => !document.getElementById("notice").hidden && document.getElementById("notice").textContent === text, news, { timeout: 20000, polling: 50 });
    s = await state(p);
    assert.deepEqual([s.settings.tier, await guard()], ["auto", { failed, notes: [] }]);
    assert.equal("tier" in s.stored.settings, false);
    await shows(below.tier);
    assert.equal((await engineState()).held, held);

    // ---- the plate arrives after a press of its key: the device holds it, nothing is left in storage, and
    // the automatic choice is free again in this very page
    await openSheet();
    await key(held).click();
    await noted(1);
    const t0 = Date.now();
    await shows(held);
    numbers.largeLoadS = (Date.now() - t0) / 1000;
    await noted(0);
    assert.deepEqual(await guard(), { failed: null, notes: [] });
    assert.deepEqual(await page.evaluate(() => Object.keys(window.localStorage)), [STORAGE_KEY]);
    await unlocked();
    s = await state(p);
    assert.deepEqual([s.settings.tier, s.stored.settings.tier], [held, held]);
    e = await engineState();
    assert.deepEqual([e.limit, e.failedBefore], [null, null], "the limit of the load guard outlived the plate's arrival");
    // ... so Auto takes the large plate by itself now: first a smaller one by its key, then Auto
    await page.waitForTimeout(400);
    await key(below.tier).click();
    await shows(below.tier);
    await page.waitForTimeout(400);
    await key("auto").click();
    await noted(1);
    e = await engineState();
    assert.deepEqual([e.tier, e.target, e.setting, e.limit, e.held], [below.tier, held, "auto", null, null], e.reason);
    await ownNote();

    // ---- the page is left while the plate loads, with no failure before: that is no failure either. The
    // next page says nothing, is not limited, and loads the plate (this is what the note's removal on
    // pagehide is for)
    await page.reload();
    await waitEngine(p);
    await page.waitForFunction((n) => window.defconBoard.engine.info.tierTarget === n, held, { timeout: 60000, polling: 50 });
    s = await state(p);
    e = await engineState();
    assert.deepEqual([s.settings.tier, e.setting, e.limit, e.failedBefore, (await guard()).failed], ["auto", "auto", null, null, null]);
    assert.notEqual(s.notice, news);
    await shows(held);
    await noted(0);
    assert.deepEqual(await guard(), { failed: null, notes: [] });
    assert.notEqual((await state(p)).notice, news);
    numbers.shows = below.tier;
    numbers.leftOut = held;
    await assertClean(p);
    c.numbers(numbers);
  } finally {
    await closePage(p);
  }
});

await test("load guard: a page that dies while the large plate loads leaves its note; pages that are alive keep theirs apart, and a load that Auto gives up is no load", async (c) => {
  // The real thing: the renderer of a page is ended while the largest plate is on its way (as a phone does
  // to a tab that takes too much memory). No event reaches the page; what is left is the note it wrote
  // before. Several pages are open meanwhile: each has its own note and its own lock (ui/loadguard.js).
  const CAP = 4e6;
  const big = INDEX.tiers.filter((x) => x.width * x.height > CAP).map((x) => x.tier);
  const below = INDEX.tiers.filter((x) => x.width * x.height <= CAP).pop();
  if (!big.length || !below) return c.skip("the installed plate has no tier above 4 megapixels next to a smaller one");
  const held = big[0];
  const news = `The ${held} plate did not finish loading last time, so Auto leaves it out now. Press ${held} to try again.`;
  const context = await b.browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const problems = [];
  try {
    // The tiles of the large tier do not arrive while this case runs: the plate stays on its way.
    const heldRequests = [];
    await context.route(`**/plates/${held}/layers/**`, (route) => {
      heldRequests.push(route);
    });
    const url = `${b.url}index.html?backend=webgl2`;
    const open = async (watch, wait = true) => {
      const page = await context.newPage();
      if (watch) {
        page.on("console", (m) => m.type() === "error" && problems.push(`console.error: ${m.text()}`));
        page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
      }
      await page.addInitScript(installPageHelpers);
      await page.addInitScript(`Object.defineProperty(Navigator.prototype, "deviceMemory", { configurable: true, get: () => 8 });`);
      if (wait) {
        await page.goto(url);
        await waitEngine({ page }, page);
      }
      return page;
    };
    const guardOf = (page) => page.evaluate((key) => window.__uiTest.guard(key), GUARD_KEY);
    const noted = (page, n) => page.waitForFunction(([key, want]) => window.__uiTest.guard(key).notes.length === want, [GUARD_KEY, n], { timeout: 60000, polling: 20 });
    const lockCount = (page, n) => page.waitForFunction(async (want) => (await navigator.locks.query()).held.length === want, n, { timeout: 5000, polling: 50 });
    const engineOf = (page) =>
      page.evaluate(() => {
        const i = window.defconBoard.engine.info;
        return { tier: i.tier, target: i.tierTarget, held: i.tierHeld, limit: i.autoTierMaxPixels, setting: i.tierSetting, loading: i.loading ? i.loading.tier || true : null, failedBefore: window.defconBoard.app.tierFailedBefore() };
      });
    const noticeOf = (page) => page.evaluate(() => (document.getElementById("notice").hidden ? null : document.getElementById("notice").textContent));
    const crash = async (page) => {
      const gone = new Promise((resolve) => page.once("crash", resolve));
      await page.goto("chrome://crash").catch(() => {});
      await Promise.race([gone, new Promise((resolve) => setTimeout(resolve, 5000))]);
    };
    const wholeBelow = (page) => page.waitForFunction((n) => window.defconBoard.engine.info.tier === n && window.defconBoard.engine.info.tierComplete, below.tier, { timeout: 240000, polling: 200 });

    // ---- the first page: Auto asks for the large tier on this screen, and notes that before the tiles come
    const a = await open(false);
    await noted(a, 1);
    const noteA = (await guardOf(a)).notes[0];
    assert.deepEqual([noteA.tier, noteA.state, (await guardOf(a)).failed], [held, "loading", null]);
    let e = await engineOf(a);
    assert.deepEqual([e.target, e.limit, e.setting], [held, null, "auto"]);
    assert.notEqual(e.tier, held);
    // (the tiles are asked for: the plate is really on its way)
    for (let i = 0; i < 300 && heldRequests.length === 0; i++) await a.waitForTimeout(100);
    assert.ok(heldRequests.length > 0, "no tile of the large tier was asked for");

    // ---- a second page while the first is alive: the first one's note is not a failure. It loads the large
    // plate as well and notes that for itself
    const second = await open(false);
    e = await engineOf(second);
    assert.deepEqual([e.limit, e.failedBefore, e.setting], [null, null, "auto"], "the second page took the note of a page that is alive for a failure");
    assert.notEqual(await noticeOf(second), news);
    await noted(second, 2);
    await lockCount(second, 2);
    let g = await guardOf(a);
    assert.equal(new Set(g.notes.map((n) => n.id)).size, 2);
    assert.ok(g.notes.some((n) => n.id === noteA.id));
    // ... and is left in the ordinary way while both load: it takes its own note with it, not the other one
    await second.goto("about:blank");
    await noted(a, 1);
    assert.deepEqual((await guardOf(a)).notes.map((n) => n.id), [noteA.id]);
    await lockCount(a, 1);
    await second.close();

    // ---- the window of the first page gets small before the plate has arrived, so small that the tier on
    // screen is all it asks for: the automatic choice gives the load up by itself, with none in its place.
    // Nothing is on its way then, so there is no note, no lock and no loading line
    const shown = (await engineOf(a)).tier;
    assert.equal(shown, INDEX.tiers[0].tier, "the first page shows the smallest tier while the large one is on its way");
    await a.waitForFunction(() => window.defconBoard.engine.info.tierComplete, null, { timeout: 120000, polling: 100 });
    await a.setViewportSize({ width: 600, height: 380 });
    await a.waitForFunction((n) => window.defconBoard.engine.info.tierTarget === n, shown, { timeout: 10000, polling: 50 });
    await noted(a, 0);
    await lockCount(a, 0);
    await a.waitForFunction(() => document.getElementById("loading").hidden && document.getElementById("progress").hidden, null, { timeout: 10000, polling: 50 });
    e = await engineOf(a);
    assert.deepEqual([e.tier, e.target, e.loading, e.held], [shown, shown, null, null]);
    // ... and large again: the plate is on its way again, under the same note
    await a.setViewportSize({ width: 1920, height: 1080 });
    await noted(a, 1);
    assert.deepEqual((await guardOf(a)).notes.map((n) => n.id), [noteA.id]);
    await lockCount(a, 1);

    // ---- a third page loads beside it; then both end without a word
    const third = await open(false);
    await noted(third, 2);
    assert.equal((await engineOf(third)).failedBefore, null);
    await crash(third);
    await crash(a);

    // ---- two pages start at the same moment after that (a browser that restores its windows): the notes
    // are there, nobody stands behind them. Both pages know, neither loads the plate
    const next = await open(true, false);
    const twin = await open(true, false);
    await Promise.all([next.goto(url), twin.goto(url)]);
    // (the page says it for twelve seconds: watched from the start, on both pages)
    const said = [false, false];
    let firstSaid = 0;
    for (const until = Date.now() + 30000; Date.now() < until && !(firstSaid && Date.now() - firstSaid > 1500); ) {
      for (const [i, page] of [next, twin].entries()) {
        if ((await noticeOf(page)) === news) {
          said[i] = true;
          firstSaid = firstSaid || Date.now();
        }
      }
      await next.waitForTimeout(50);
    }
    assert.ok(said.some(Boolean), "neither page said what happened");
    await waitEngine({ page: next }, next);
    await waitEngine({ page: twin }, twin);
    await next.waitForFunction((k) => window.__uiTest.guard(k).notes.length === 0 && !!window.__uiTest.guard(k).failed, GUARD_KEY, { timeout: 20000, polling: 50 });
    assert.deepEqual(await guardOf(next), { failed: { tier: held, state: "failed" }, notes: [] });
    await wholeBelow(next);
    await wholeBelow(twin);
    for (const page of [next, twin]) {
      e = await engineOf(page);
      assert.deepEqual([e.tier, e.target, e.held, e.limit, e.setting, e.failedBefore], [below.tier, below.tier, held, CAP, "auto", held]);
    }
    assert.deepEqual(await guardOf(twin), { failed: { tier: held, state: "failed" }, notes: [] });
    assert.equal(await next.evaluate(async () => (await navigator.locks.query()).held.length), 0);
    for (const page of [next, twin]) {
      const rejections = await page.evaluate(() => window.__uiTest.rejections.splice(0));
      assert.deepEqual(rejections.filter((text) => !BENIGN.test(text)), [], "rejections in the page");
    }
    assert.deepEqual(problems.filter((text) => !BENIGN.test(text)), [], "errors in the page");
    c.numbers({ shows: below.tier, leftOut: held, heldRequests: heldRequests.length, said: said.filter(Boolean).length });
  } finally {
    await context.close();
  }
});

await test("load guard: a record or a note about a tier that the plate does not have, or a damaged one, goes without a word", async (c) => {
  // (runs on every plate: it needs no large tier)
  const noteKey = `${GUARD_KEY}/${"d".repeat(16)}`;
  const seeds = [
    [GUARD_KEY, { tier: "9k", state: "failed" }, true],
    [noteKey, { tier: "9k", state: "loading" }, true],
    [noteKey, "{ not a note", true],
    [`${GUARD_KEY}/not-an-id`, { tier: "9k", state: "loading" }, true],
    [GUARD_KEY, "{ not a record", false],
  ];
  for (const [key, value, goes] of seeds) {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    const seedScript = `if (!sessionStorage.getItem("seeded")) { sessionStorage.setItem("seeded", "1"); localStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(text)}); }`;
    const p = await openPage({ initScripts: [seedScript] });
    try {
      await waitLoaded(p);
      const s = await state(p);
      const what = `${key}: ${text}`;
      assert.ok(!/did not finish loading/.test(s.notice || ""), `${what}: ${s.notice}`);
      assert.equal(s.settings.tier, TEST_TIER, what);
      const left = await p.page.evaluate((k) => Object.keys(window.localStorage).filter((x) => x.startsWith(k)), GUARD_KEY);
      assert.deepEqual(left, goes ? [] : [key], `${what}: what is left in storage`);
      const info = await p.page.evaluate(() => ({ limit: window.defconBoard.engine.info.autoTierMaxPixels, failedBefore: window.defconBoard.app.tierFailedBefore() }));
      assert.deepEqual(info, { limit: null, failedBefore: null }, `${what}: the automatic choice is limited`);
      assert.equal(await p.page.evaluate(async () => (navigator.locks ? (await navigator.locks.query()).held.length : 0)), 0, what);
      await assertClean(p);
    } finally {
      await closePage(p);
    }
  }
  c.numbers({ seeds: seeds.length });
});

await test("layout: phone to 4K, upright and wide; the sheet never covers the board", async (c) => {
  const p = await openPage({ viewport: { width: 1440, height: 900 } });
  try {
    const page = p.page;
    await waitLoaded(p); // (so that the screenshots show the board)
    const aspect = safeAspectOf(MANIFEST);
    const sizes = [
      [1440, 900],
      [360, 640],
      [640, 360],
      [768, 1024],
      [1024, 768],
      [320, 568],
      [1920, 1080],
    ];
    if (!SKIP_4K) sizes.push([3840, 2160]);
    const out = {};
    for (const [w, h] of sizes) {
      await page.setViewportSize({ width: w, height: h });
      await page.evaluate(() => window.defconBoard.ui.closeSheet());
      await page.mouse.move(Math.round(w / 2), Math.round(h / 2));
      // the canvas follows the window
      await page.waitForFunction(([cw, chh]) => { const cv = document.getElementById("board"); const r = cv.getBoundingClientRect(); return Math.round(r.width) === cw && Math.round(r.height) === chh && cv.width === Math.round(cw * devicePixelRatio); }, [w, h], { timeout: 15000, polling: 50 });
      const closed = await page.evaluate(() => {
        const e = document.documentElement;
        const cl = document.querySelector(".cluster").getBoundingClientRect();
        const rd = document.getElementById("readouts").getBoundingClientRect();
        const safe = window.__uiTest.safeRect();
        return { sw: e.scrollWidth, sh: e.scrollHeight, cluster: [cl.left, cl.top, cl.right, cl.bottom], readouts: [rd.left, rd.top, rd.right, rd.bottom], safe, em: parseFloat(getComputedStyle(document.getElementById("app")).fontSize), keys: Array.from(document.querySelectorAll(".cluster-key")).filter((k) => !k.hidden).map((k) => k.getBoundingClientRect().width) };
      });
      assert.ok(closed.sw <= w && closed.sh <= h, `${w}x${h}: the page scrolls (${closed.sw} x ${closed.sh})`);
      assert.ok(closed.cluster[0] >= 0 && closed.cluster[1] >= 0 && closed.cluster[2] <= w && closed.cluster[3] <= h, `${w}x${h}: the control cluster leaves the window`);
      assert.ok(closed.cluster[2] - closed.cluster[0] <= Math.max(0.5 * w, 150), `${w}x${h}: the control cluster is ${closed.cluster[2] - closed.cluster[0]} px wide`);
      assert.ok(closed.em >= 13 && closed.em <= 20.01, `${w}x${h}: interface font ${closed.em} px`);
      for (const kw of closed.keys) assert.ok(kw >= 32, `${w}x${h}: a cluster key is ${kw} px wide`);
      // the whole safe rectangle of the plate is on screen, centred (spec section 6)
      assert.ok(closed.safe.left >= -0.5 && closed.safe.top >= -0.5 && closed.safe.right <= w + 0.5 && closed.safe.bottom <= h + 0.5, `${w}x${h}: the board is cut off (${JSON.stringify(closed.safe)})`);
      assert.ok(Math.abs(closed.safe.left - closed.safe.specLeft) < 1.5 && Math.abs(closed.safe.top - closed.safe.specTop) < 1.5, `${w}x${h}: the board is not where spec section 6 puts it`);
      assert.ok(Math.abs(closed.safe.left + closed.safe.right - w) < 2 && Math.abs(closed.safe.top + closed.safe.bottom - h) < 2, `${w}x${h}: the board is not centred`);
      const fullHeight = closed.safe.bottom - closed.safe.top;
      if (w === 360 || w === 1440 || w === 3840) await shot(p, `closed-${w}x${h}`);

      // open the sheet: beside the board on wide windows, below it on upright ones
      await page.keyboard.press("s");
      const want = sheetPlacement({ width: w, height: h, em: closed.em, safeAspect: aspect });
      await page.waitForFunction(([mode]) => document.getElementById("app").dataset.sheet === mode, [want.mode], { timeout: 3000 });
      await page.waitForFunction(() => { const cv = document.getElementById("board"); const st = document.getElementById("stage").getBoundingClientRect(); return Math.abs(cv.width - Math.round(st.width * devicePixelRatio)) <= 1 && Math.abs(cv.height - Math.round(st.height * devicePixelRatio)) <= 1; }, null, { timeout: 15000, polling: 50 });
      const open = await page.evaluate(() => {
        const st = document.getElementById("stage").getBoundingClientRect();
        const sh = document.getElementById("sheet").getBoundingClientRect();
        const body = document.querySelector(".sheet-body");
        const cl = document.querySelector(".cluster").getBoundingClientRect();
        const clusterVisible = getComputedStyle(document.querySelector(".cluster")).visibility !== "hidden";
        const safe = window.__uiTest.safeRect();
        const overflow = Array.from(document.querySelectorAll("#sheet .row, #sheet .modules, #sheet .level-keys, #sheet .actions, #sheet .keys, #sheet .well, #sheet .hint"))
          .filter((el) => !el.closest("[hidden]"))
          .map((el) => ({ el: el.id || el.className, r: el.getBoundingClientRect() }))
          .filter((x) => x.r.width > 0 && (x.r.left < sh.left - 0.5 || x.r.right > sh.right + 0.5))
          .map((x) => `${x.el} ${x.r.left.toFixed(0)}..${x.r.right.toFixed(0)}`);
        const target = document.getElementById("target");
        // everything in the sheet is reached by scrolling down, and only down
        body.scrollTop = body.scrollHeight;
        const ends = Array.from(document.querySelectorAll("#sheet .shortcuts, #diagnostics, #defaults-button")).map((x) => x.getBoundingClientRect()).filter((r) => r.height > 0);
        const reach = { bottom: Math.max(...ends.map((r) => r.bottom)), left: Math.min(...ends.map((r) => r.left)), right: Math.max(...ends.map((r) => r.right)), scrollLeft: body.scrollLeft, scrolls: body.scrollHeight > body.clientHeight + 1 };
        body.scrollTop = 0;
        return {
          reach,
          mode: document.getElementById("app").dataset.sheet,
          stage: [st.left, st.top, st.right, st.bottom],
          sheet: [sh.left, sh.top, sh.right, sh.bottom],
          cluster: [cl.left, cl.top, cl.right, cl.bottom],
          clusterVisible,
          underCluster: window.__uiTest.regionsUnder(cl),
          safe,
          bodyScrollW: body.scrollWidth,
          bodyClientW: body.clientWidth,
          overflow,
          targetClipped: target.scrollWidth > target.clientWidth + 1,
          firstControlVisible: document.getElementById("sheet-close").getBoundingClientRect().bottom <= window.innerHeight,
        };
      });
      assert.equal(open.mode, want.mode);
      const [sl, stp, sr, sb] = open.stage;
      const [hl, ht, hr, hb] = open.sheet;
      // sheet and picture share the window without overlapping
      if (open.mode === "side") {
        assert.ok(Math.abs(sr - hl) < 1 && Math.abs(hr - w) < 1 && sl === 0 && ht === 0 && Math.abs(hb - h) < 1, `${w}x${h}: side sheet at ${open.sheet}, picture at ${open.stage}`);
        assert.ok(Math.abs(hr - hl - want.size) <= 1, `${w}x${h}: side sheet ${hr - hl} px wide, planned ${want.size}`);
      } else {
        assert.ok(Math.abs(sb - ht) < 1 && Math.abs(hb - h) < 1 && hl === 0 && Math.abs(hr - w) < 1 && stp === 0, `${w}x${h}: bottom sheet at ${open.sheet}, picture at ${open.stage}`);
        assert.ok(Math.abs(hb - ht - want.size) <= 1, `${w}x${h}: bottom sheet ${hb - ht} px high, planned ${want.size}`);
      }
      // the whole board stays visible beside the sheet, at a usable size
      assert.ok(open.safe.left >= sl - 0.5 && open.safe.top >= stp - 0.5 && open.safe.right <= sr + 0.5 && open.safe.bottom <= sb + 0.5, `${w}x${h}: with the sheet open the board is cut off or covered (${JSON.stringify(open.safe)} in ${open.stage})`);
      const openHeight = open.safe.bottom - open.safe.top;
      assert.ok(Math.abs(openHeight - want.boardHeight) < 2, `${w}x${h}: board ${openHeight.toFixed(0)} px high beside the sheet, planned ${want.boardHeight.toFixed(0)}`);
      assert.ok(openHeight >= 0.25 * fullHeight, `${w}x${h}: the board shrinks to ${openHeight.toFixed(0)} px beside the sheet`);
      // nothing in the sheet is cut off sideways; the cluster stays on the picture
      assert.ok(open.bodyScrollW <= open.bodyClientW + 1, `${w}x${h}: the sheet scrolls sideways (${open.bodyScrollW} > ${open.bodyClientW})`);
      assert.deepEqual(open.overflow, [], `${w}x${h}: controls leave the sheet`);
      assert.ok(open.reach.bottom <= hb + 1 && open.reach.left >= hl - 1 && open.reach.right <= hr + 1 && open.reach.scrollLeft === 0, `${w}x${h}: the end of the sheet cannot be reached by scrolling down (${JSON.stringify(open.reach)}, sheet ${open.sheet})`);
      assert.equal(open.targetClipped, false, `${w}x${h}: the date field cuts off its text`);
      // ... and nothing lies on the board while its settings are open: beside a side sheet the keys have room
      // above the board, above a bottom sheet they step aside
      if (open.mode === "side") {
        assert.equal(open.clusterVisible, true, `${w}x${h}: the control cluster is gone`);
        assert.ok(open.cluster[2] <= sr + 0.5 && open.cluster[3] <= sb + 0.5 && open.cluster[0] >= sl, `${w}x${h}: the control cluster is under the sheet`);
        assert.deepEqual(open.underCluster, [], `${w}x${h}: with the sheet open the control cluster lies on the board`);
      } else {
        assert.equal(open.clusterVisible, false, `${w}x${h}: the control cluster stays on the small picture above a bottom sheet`);
      }
      assert.equal(open.firstControlVisible, true);
      if (w === 360 || w === 640 || w === 768 || w === 1440 || w === 3840) await shot(p, `sheet-${w}x${h}`);
      // a click on a number panel still works with the sheet open and the picture re-fitted
      if (LEVELS.length >= 2) {
        const to = LEVELS.find((n) => n !== 3) || LEVELS[0];
        const back = LEVELS.find((n) => n !== to);
        for (const n of [to, back]) {
          const r = await page.evaluate((id) => window.__uiTest.region(id), `level.${n}`);
          assert.equal(r.hit, `level.${n}`, `${w}x${h}: hit test with the sheet open`);
          await page.mouse.click(r.x, r.y);
          await waitLevel(p, n);
        }
        assert.equal(await page.locator('.level-key[aria-pressed="true"]').getAttribute("data-level"), String(back));
      }
      await page.keyboard.press("Escape");
      out[`${w}x${h}`] = `${open.mode}:${Math.round(open.mode === "side" ? hr - hl : hb - ht)} board ${Math.round(fullHeight)}>${Math.round(openHeight)}`;
    }
    await assertClean(p);
    c.numbers(out);
    c.note(`screenshots: ${SHOTS}`);
  } finally {
    await closePage(p);
  }
});

await test("touch: a phone held upright; taps, 44 px targets, the sheet below the board, device pixel ratio 2", async (c) => {
  const p = await openPage({ viewport: { width: 360, height: 640 }, dpr: 2, touch: true, mobile: true });
  try {
    const page = p.page;
    const facts = await page.evaluate(() => {
      const cv = document.getElementById("board");
      const r = cv.getBoundingClientRect();
      return { dpr: devicePixelRatio, w: innerWidth, h: innerHeight, cw: cv.width, ch: cv.height, cssW: r.width, cssH: r.height, coarse: matchMedia("(pointer: coarse)").matches, sw: document.documentElement.scrollWidth };
    });
    assert.equal(facts.dpr, 2);
    assert.deepEqual([facts.w, facts.h], [360, 640], "the page is laid out at the width of the device (viewport meta)");
    assert.deepEqual([facts.cw, facts.ch], [720, 1280], "the canvas backing store is at device pixel resolution");
    assert.ok(facts.sw <= 360);
    // taps on number panels
    let taps = 0;
    const order = LEVELS.filter((n) => n !== 3).slice(0, 2);
    for (const n of order) {
      const r = await page.evaluate((id) => window.__uiTest.region(id), `level.${n}`);
      assert.equal(r.hit, `level.${n}`);
      assert.ok(Math.hypot(r.x - r.engineX, r.y - r.engineY) < 1.5, "region mapping at device pixel ratio 2");
      await page.touchscreen.tap(r.x, r.y);
      await waitLevel(p, n);
      taps++;
    }
    // a tap brings the controls; they are big enough for a finger
    // (The taps above came while the picture was still loading. The controls leave 3 s after the last of
    // them, but not before the browser has shown its first frames: with the software GPU of this machine
    // the main thread stands still for 3 to 7 s there, without any script running, and no timer of the page
    // can fire meanwhile. The wait for the hidden controls therefore starts when the picture is complete.)
    await waitLoaded(p);
    await page.waitForFunction(() => document.getElementById("app").dataset.idle === "true", null, { timeout: 6000, polling: 50 });
    const neutral = await page.evaluate(() => window.__uiTest.neutralPoint());
    await page.touchscreen.tap(neutral.x, neutral.y);
    assert.equal(await page.evaluate(() => document.getElementById("app").dataset.idle), "false", "a tap did not bring the controls back");
    const clusterKeys = await page.$$eval(".cluster-key", (keys) => keys.filter((k) => !k.hidden).map((k) => { const r = k.getBoundingClientRect(); return [r.width, r.height]; }));
    for (const [kw, kh] of clusterKeys) assert.ok(kw >= 43.99 && kh >= 43.99, `a control of the cluster is ${kw} x ${kh} px`);
    await page.locator("#settings-button").tap();
    let s = await state(p);
    assert.equal(s.sheetOpen, true);
    assert.equal(s.sheet, "bottom", "on an upright phone the sheet goes below the board");
    const sizes = await page.evaluate(() => {
      const out = [];
      for (const el of document.querySelectorAll("#sheet button, #sheet .switch, #sheet input.fader, #sheet input.well, #sheet summary")) {
        if (el.closest("[hidden]")) continue;
        const r = el.getBoundingClientRect();
        out.push({ what: el.id || el.className, w: r.width, h: r.height });
      }
      const safe = window.__uiTest.safeRect();
      const st = document.getElementById("stage").getBoundingClientRect();
      return { out, safe, stage: [st.left, st.top, st.right, st.bottom] };
    });
    assert.equal(facts.coarse, true, "this context does not report a coarse pointer: the sizes below would be those of a desktop");
    for (const x of sizes.out) assert.ok(x.h >= 43.99 && x.w >= 43.99, `${x.what}: ${x.w.toFixed(2)} x ${x.h.toFixed(2)} px is too small for a finger`);
    assert.ok(sizes.safe.top >= sizes.stage[1] - 0.5 && sizes.safe.bottom <= sizes.stage[3] + 0.5 && sizes.safe.left >= -0.5 && sizes.safe.right <= 360.5, "the board is not fully visible above the sheet");
    // controls of the sheet by touch
    const lv = LEVELS.includes(1) ? 1 : LEVELS[0];
    await page.getByRole("button", { name: `DEFCON ${lv}`, exact: true }).tap();
    await waitLevel(p, lv);
    await page.getByRole("switch", { name: "Glare" }).tap();
    s = await state(p);
    assert.equal(s.settings.glare, false);
    // the number panels still take taps while the sheet is open
    const other = LEVELS.find((n) => n !== lv);
    const r = await page.evaluate((id) => window.__uiTest.region(id), `level.${other}`);
    await page.touchscreen.tap(r.x, r.y);
    await waitLevel(p, other);
    taps++;
    await shot(p, "phone-sheet");
    await page.locator("#sheet-close").tap();
    s = await state(p);
    assert.equal(s.sheetOpen, false);
    // turned on its side: the sheet goes beside the board
    await page.setViewportSize({ width: 640, height: 360 });
    await page.locator("#settings-button").tap();
    await page.waitForFunction(() => document.getElementById("app").dataset.sheet === "side", null, { timeout: 3000 });
    await shot(p, "phone-landscape-sheet");
    await page.locator("#sheet-close").tap();
    await assertClean(p);
    c.numbers({ taps, smallestTargetPx: Math.min(...sizes.out.map((x) => Math.min(x.w, x.h))), clusterKeyPx: clusterKeys[0][0], canvas: `${facts.cw}x${facts.ch}` });
  } finally {
    await closePage(p);
  }
});

await test("touch: the tap that brings back the hidden controls presses nothing (each hidden key tapped at its centre); the next tap does", async (c) => {
  const p = await openPage({
    viewport: { width: 640, height: 360 },
    touch: true,
    mobile: true,
    initScripts: [
      () => {
        // every sound engine the page starts is counted: a tap that only wakes the controls must start none
        window.__contexts = 0;
        for (const name of ["AudioContext", "webkitAudioContext"]) {
          const Real = window[name];
          if (typeof Real !== "function") continue;
          window[name] = class extends Real {
            constructor(...args) {
              super(...args);
              window.__contexts++;
            }
          };
        }
      },
    ],
  });
  try {
    const page = p.page;
    await waitLoaded(p);
    const facts = () =>
      page.evaluate((key) => {
        const d = window.defconBoard;
        const v = d.sim.view(Date.now());
        const a = document.activeElement;
        const notice = document.getElementById("notice");
        return {
          sheetOpen: d.ui.sheetOpen,
          sound: d.app.soundState(),
          audio: d.audio.state,
          contexts: window.__contexts,
          fullscreen: !!document.fullscreenElement,
          level: v.level,
          running: v.running,
          strip: d.app.stripOn,
          stored: window.localStorage.getItem(key),
          focus: a && a !== document.body ? a.id || a.tagName : "",
          notice: notice && !notice.hidden ? notice.textContent : "",
        };
      }, STORAGE_KEY);
    const idleNow = () => page.evaluate(() => document.getElementById("app").dataset.idle);
    const waitIdle = () => page.waitForFunction(() => document.getElementById("app").dataset.idle === "true", null, { timeout: IDLE_MS + 6000, polling: 50 });
    const numbers = { wakingTaps: 0, presses: 0 };
    for (const viewport of [{ width: 640, height: 360 }, { width: 360, height: 640 }]) {
      await page.setViewportSize(viewport);
      const keys = await page.$$eval(".cluster-key", (els) => els.filter((k) => !k.hidden && !k.disabled).map((k) => k.id));
      assert.ok(keys.includes("settings-button") && keys.includes("sound-button"), `keys of the cluster: ${keys.join(", ")}`);
      for (const id of keys) {
        await waitIdle();
        await page.waitForTimeout(250); // the fade
        const at = await page.evaluate((i) => {
          const r = document.getElementById(i).getBoundingClientRect();
          const x = r.left + r.width / 2;
          const y = r.top + r.height / 2;
          const hit = document.elementFromPoint(x, y);
          return { x, y, hitsKey: !!hit && !!hit.closest(".cluster"), opacity: Number(getComputedStyle(document.querySelector(".cluster")).opacity) };
        }, id);
        assert.deepEqual([at.hitsKey, at.opacity], [false, 0], `${id}: the key is hidden and a press does not find it`);
        const before = await facts();
        await page.touchscreen.tap(at.x, at.y);
        assert.equal(await idleNow(), "false", `${id}: the tap did not bring the controls back`);
        await page.waitForTimeout(500);
        assert.deepEqual(await facts(), before, `a tap where the hidden ${id} lies did more than show the controls`);
        numbers.wakingTaps++;
        // now that the key can be seen, the same tap presses it
        await page.touchscreen.tap(at.x, at.y);
        if (id === "settings-button") {
          await page.waitForFunction(() => window.defconBoard.ui.sheetOpen, null, { timeout: 2000 });
          await page.locator("#sheet-close").tap();
          assert.equal((await facts()).sheetOpen, false);
        } else if (id === "sound-button") {
          await page.waitForFunction(() => window.defconBoard.audio.state === "running", null, { timeout: 20000 });
          assert.equal((await facts()).contexts, 1, "the page has one sound engine, started by this press or the one before it");
          await page.touchscreen.tap(at.x, at.y);
          await page.waitForFunction(() => window.defconBoard.audio.state === "off", null, { timeout: 5000 });
        } else if (id === "fullscreen-button") {
          await page.waitForFunction(() => !!document.fullscreenElement, null, { timeout: 5000 });
          await page.waitForTimeout(REST_MS);
          await page.evaluate(() => document.exitFullscreen());
          await page.waitForFunction(() => !document.fullscreenElement, null, { timeout: 5000 });
          await page.waitForTimeout(REST_MS);
        }
        numbers.presses++;
        await page.evaluate(() => document.activeElement && document.activeElement.blur && document.activeElement.blur());
      }
    }
    // A tap on the picture brings the controls back as well, and a tap on a key right after it (well within
    // the time in which the first tap's click could still come) is an ordinary press.
    await waitIdle();
    const neutral = await page.evaluate(() => window.__uiTest.neutralPoint());
    await page.touchscreen.tap(neutral.x, neutral.y);
    assert.equal(await idleNow(), "false");
    await page.locator("#settings-button").tap();
    await page.waitForFunction(() => window.defconBoard.ui.sheetOpen, null, { timeout: 2000 });
    await page.locator("#sheet-close").tap();
    // A finger put down while the controls are hidden and lifted late (no click follows a long press): the
    // key pressed from the keyboard right after it is not held back by that press.
    await page.evaluate(() => document.activeElement && document.activeElement.blur && document.activeElement.blur());
    await waitIdle();
    const key = await page.evaluate(() => {
      const r = document.getElementById("settings-button").getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    const session = await p.context.newCDPSession(page);
    await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: key.x, y: key.y }] });
    await page.waitForTimeout(900);
    await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await session.detach();
    assert.equal((await facts()).sheetOpen, false, "a long press where the hidden Settings key lies opened the sheet");
    await page.evaluate(() => document.getElementById("settings-button").focus());
    await page.keyboard.press("Enter");
    assert.equal((await facts()).sheetOpen, true, "Enter on the Settings key right after the waking press did nothing");
    await page.keyboard.press("Escape");
    await assertClean(p);
    c.numbers(numbers);
  } finally {
    await closePage(p);
  }
});

const STORAGE_FAULTS = {
  "the localStorage getter throws": () => {
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("The operation is insecure.", "SecurityError");
      },
    });
  },
  "there is no localStorage": () => {
    Object.defineProperty(window, "localStorage", { configurable: true, value: undefined });
  },
  "every write fails (quota, private window)": () => {
    Storage.prototype.setItem = function setItem() {
      throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    };
  },
  "every read and write throws": () => {
    const denied = function denied() {
      throw new DOMException("Access is denied for this document.", "SecurityError");
    };
    Storage.prototype.getItem = denied;
    Storage.prototype.setItem = denied;
    Storage.prototype.removeItem = denied;
  },
};

await test("a server that stops answering: the loading line says why it takes long, and the page starts when the plate arrives after all", async (c) => {
  // The first request for the plate's index gets its headers and nothing more (the engine gives such a
  // transfer up after 15 s and asks again); the second one is answered.
  let asked = 0;
  const k = await openOnTestPlate({
    wait: false,
    loaded: false,
    faults: (ctx) => (ctx.path === "/plates/index.json" && ++asked === 1 ? { stallAfter: 0 } : null),
  });
  try {
    const { p, names } = k;
    const page = p.page;
    const t0 = Date.now();
    const loadingIs = (text, timeout) =>
      page.waitForFunction(
        (want) => {
          const l = document.getElementById("loading");
          return !!l && !l.hidden && l.textContent.trim() === want;
        },
        text,
        { timeout, polling: 50 },
      );
    await loadingIs("Loading\u2026", 20000);
    const plainMs = Date.now() - t0;
    // nothing else is said meanwhile: no message, no notice
    await page.waitForTimeout(3000);
    assert.deepEqual(await page.evaluate(() => [document.getElementById("message").hidden, document.getElementById("notice").hidden, document.getElementById("loading").textContent.trim()]), [true, true, "Loading\u2026"]);
    await loadingIs("Loading\u2026 the server does not deliver the plate (connection stalled). Trying again.", 40000);
    const hintMs = Date.now() - t0;
    assert.ok(hintMs >= 14000, `the engine gave the transfer up after only ${hintMs} ms`);
    assert.equal(await page.evaluate(() => document.getElementById("progress").getAttribute("aria-valuetext")), "Loading\u2026 the server does not deliver the plate (connection stalled). Trying again.");
    // the second attempt is answered: the picture comes, the line goes, nothing else was said
    await waitEngine(p);
    await waitLoaded(p);
    const startedMs = Date.now() - t0;
    const s = await page.evaluate(() => ({
      tier: window.defconBoard.engine.info.tier,
      fatal: window.defconBoard.fatal,
      message: document.getElementById("message").hidden,
      notice: document.getElementById("notice").hidden,
      errors: window.defconBoard.problems().length,
    }));
    assert.deepEqual(s, { tier: names[0], fatal: null, message: true, notice: true, errors: 0 });
    assert.equal(asked, 2, "requests for the plate index");
    // (the request that was given up is the only thing the browser has to report)
    await assertClean(p, /request failed: \S*\/plates\/index\.json \(net::ERR_ABORTED\)/);
    c.numbers({ loadingSaidAfterMs: plainMs, hintAfterMs: hintMs, pictureAfterMs: startedMs, requestsForTheIndex: asked });
  } finally {
    await k.close();
  }
});

await test("quality: every press of a Quality key asks the engine, also the chosen one and Auto; a plate that cannot be loaded is one clean notice and is tried again from the sheet", async (c) => {
  const k = await openOnTestPlate();
  try {
    const { p, fixture, names, faults } = k;
    const page = p.page;
    const [S, M, L] = [names[0], names[1], names[names.length - 1]];
    assert.ok(names.length >= 3, "the case needs three tiers");
    const size = (tier) => `${fixture.manifest(tier).width} \u00d7 ${fixture.manifest(tier).height}`;
    await page.keyboard.press("s");
    await page.waitForFunction(() => window.defconBoard.ui.sheetOpen, null, { timeout: 3000 });
    const key = (name) => page.locator(`#tier .key[data-tier="${name}"]`);
    const view = () =>
      page.evaluate(() => {
        const i = window.defconBoard.engine.info;
        const note = document.getElementById("tier-note");
        const notice = document.getElementById("notice");
        return {
          tier: i.tier,
          setting: window.defconBoard.app.settings.tier,
          pressed: [...document.querySelectorAll("#tier .key")].filter((x) => x.getAttribute("aria-pressed") === "true").map((x) => x.dataset.tier),
          note: note.hidden ? null : note.textContent,
          notice: notice.hidden ? null : notice.textContent,
          noticeKind: notice.dataset.kind || null,
          loadingShown: !document.getElementById("loading").hidden,
          reason: i.tierReason,
          unusable: i.unusableTiers,
        };
      });
    let mark = 0;
    const manifestRequests = (tier) => b.server.log.slice(mark).filter((r) => r.path === `/plates/${tier}/manifest.json`).length;
    // every request to the engine is counted, with its time (the engine's own method does the work)
    await page.evaluate(() => {
      const e = window.defconBoard.engine;
      const T = window.__uiTest;
      T.tierAsks = [];
      const real = e.setTier.bind(e);
      e.setTier = (name) => {
        T.tierAsks.push({ at: performance.now(), name });
        return real(name);
      };
    });
    const asks = () => page.evaluate(() => window.__uiTest.tierAsks.slice());
    /** Press a Quality key and wait until the engine has answered; returns what the page said meanwhile. */
    const press = async (name, until, arg = null) => {
      mark = b.server.log.length;
      await installSayProbe(page);
      const before = (await asks()).length;
      await key(name).click();
      // (the engine is asked at most once per 350 ms: a press right after another waits for its turn)
      await page.waitForFunction((n) => window.__uiTest.tierAsks.length > n, before, { timeout: 3000, polling: 10 });
      assert.equal((await asks()).pop().name, name, "the engine was asked for another tier than the key says");
      await page.waitForFunction(until, arg, { timeout: 30000, polling: 30 });
      await page.waitForFunction(() => document.getElementById("loading").hidden && !window.defconBoard.engine.info.loading, null, { timeout: 30000, polling: 30 });
      await page.waitForTimeout(250); // (a second notice would have come by now)
      return { notices: await saidBy(page, "notice"), loading: await saidBy(page, "loading") };
    };
    const noticeShown = () => !document.getElementById("notice").hidden;
    assert.deepEqual([(await view()).tier, (await view()).pressed], [S, [S]]);

    // --- a tier chosen by name whose files cannot be fetched
    faults.fn = (ctx) => (ctx.path.startsWith(`/plates/${M}/`) ? { destroy: true } : null);
    let said = await press(M, noticeShown);
    let v = await view();
    const failedM = `The ${M} plate could not be loaded (network error). Showing ${S}. Press ${M} again to retry.`;
    assert.deepEqual(said.notices.map((x) => [x.text, x.kind]), [[failedM, "error"]], "one notice, from the cause alone");
    assert.ok(said.loading.some((x) => x.text.startsWith(`Loading ${M} plate`)), `while the engine tries, the page says so (it said: ${JSON.stringify(said.loading.map((x) => x.text))})`);
    assert.deepEqual([v.tier, v.setting, v.pressed, v.loadingShown], [S, M, [M], false]);
    assert.equal(v.note, `Showing ${S}, ${size(S)}. ${M} could not be loaded (network error); press ${M} to try again.`);
    assert.ok(manifestRequests(M) >= 1);
    // the address of the file is for the diagnostics, not for the notice
    assert.ok(!/https?:|manifest\.json|127\.0\.0\.1/.test(v.notice), v.notice);
    assert.match(v.reason, new RegExp(`${M} could not be used \\(.*https?://[^ ]*/plates/${M}/manifest\\.json.*network error\\)`));
    assert.deepEqual(v.unusable.map((x) => [x.tier, x.reason]), [[M, "network error"]]);
    const firstTryMs = said.notices[0].ms;

    // --- the same key again, still out of reach: the engine is asked again, the notice says the same once
    said = await press(M, noticeShown);
    assert.ok(manifestRequests(M) >= 1, "pressing the chosen Quality key again did not ask for the plate again");
    assert.deepEqual(said.notices.map((x) => x.text), [failedM]);
    assert.ok(said.loading.some((x) => x.text.startsWith(`Loading ${M} plate`)));

    // --- the server is back: the same key brings the plate
    faults.fn = null;
    said = await press(M, (name) => window.defconBoard.engine.info.tier === name && window.defconBoard.engine.info.tierComplete, M);
    v = await view();
    assert.deepEqual([v.tier, v.setting, v.pressed, v.notice, v.loadingShown], [M, M, [M], null, false]);
    assert.deepEqual(said.notices, []);
    assert.equal(v.note, `Showing ${M}, ${size(M)}.`);
    assert.deepEqual(v.unusable, []);
    // a key whose plate is on screen: pressed again, the engine is asked, has nothing to do, nothing is said
    said = await press(M, () => true);
    assert.deepEqual([said.notices, said.loading, manifestRequests(M)], [[], [], 0]);

    // --- hammered: a plate that fails at once (one of its files is gone) makes the loading line and the
    // notice come and go with every request. Twelve clicks in 1.2 s are at most one request per 350 ms, so
    // nothing on the page appears more than three times in any second.
    const gone = `/plates/${S}/${fixture.manifest(S).emitters.find((e) => e.tiles.length).tiles[0].file}`;
    faults.fn = (ctx) => (ctx.path === gone ? { status: 404, headers: { "Content-Type": "text/plain" }, body: "gone\n" } : null);
    await page.waitForTimeout(400);
    await installSayProbe(page);
    const before = (await asks()).length;
    const box = await key(S).boundingBox();
    const t0 = Date.now();
    for (let i = 0; i < 12; i++) {
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await page.waitForTimeout(Math.max(0, t0 + (i + 1) * 100 - Date.now()));
    }
    await page.waitForTimeout(900);
    const hammered = (await asks()).slice(before);
    const gaps = hammered.slice(1).map((x, i) => x.at - hammered[i].at);
    assert.ok(hammered.length >= 2 && hammered.length <= 5, `${hammered.length} requests to the engine for twelve clicks in 1.2 s`);
    // (0.5 ms: the page reads the clock a moment before it calls the engine, this probe when it is called)
    assert.ok(gaps.every((g) => g >= 349.5), `requests to the engine came ${gaps.map((g) => g.toFixed(1)).join(", ")} ms apart`);
    assert.ok(hammered.every((x) => x.name === S));
    const record = await page.evaluate(() => window.__uiTest.said.map((x) => ({ ms: Math.round(x.at - window.__uiTest.sayStart), id: x.id, text: x.text })));
    /** The most often a text came up from nothing within any second (a text that changes while it stands is no flash). */
    const mostAppearances = (id) => {
      const mine = record.filter((x) => x.id === id);
      const times = mine.filter((x, i) => x.text !== null && (i === 0 || mine[i - 1].text === null)).map((x) => x.ms);
      let most = 0;
      for (let i = 0; i < times.length; i++) most = Math.max(most, times.filter((v) => v >= times[i] && v < times[i] + 1000).length);
      return most;
    };
    const texts = record.map((x) => `${x.ms} ${x.id}: ${x.text}`).join(" | ");
    assert.ok(mostAppearances("notice") <= 3, `the notice appeared ${mostAppearances("notice")} times within one second (${texts})`);
    assert.ok(mostAppearances("loading") <= 3, `the loading line appeared ${mostAppearances("loading")} times within one second (${texts})`);
    // one notice per request, for the plate; its files are not listed one by one
    const failedS = `The ${S} plate could not be loaded (1 of its ${fixture.manifest(S).emitters.reduce((sum, e) => sum + e.tiles.length, 0)} tiles could not be loaded). Showing ${M}. Press ${S} again to retry.`;
    assert.deepEqual([...new Set(record.filter((x) => x.id === "notice" && x.text !== null).map((x) => x.text))], [failedS]);
    const hammer = { clicks: 12, requests: hammered.length, smallestGapMs: Number(Math.min(...gaps).toFixed(1)), noticeMostInOneSecond: mostAppearances("notice"), loadingMostInOneSecond: mostAppearances("loading") };
    assert.equal((await view()).tier, M, "the picture changed although the plate that was asked for cannot be loaded");
    faults.fn = null;
    await page.waitForTimeout(400);

    // --- Auto, and the tier it wants answers 503: the next best stays, the notice names the key to press
    faults.fn = (ctx) => (ctx.path.startsWith(`/plates/${L}/`) ? { status: 503, headers: { "Content-Type": "text/plain" }, body: "busy\n" } : null);
    said = await press("auto", noticeShown);
    v = await view();
    const failedL = `The ${L} plate could not be loaded (HTTP 503). Showing ${M}. Press Auto again to retry.`;
    assert.deepEqual(said.notices.map((x) => [x.text, x.kind]), [[failedL, "error"]]);
    assert.deepEqual([v.tier, v.setting, v.pressed], [M, "auto", ["auto"]]);
    assert.equal(v.note, `Showing ${M}, ${size(M)}. ${L} could not be loaded (HTTP 503); press Auto to try again.`);
    assert.ok(said.loading.some((x) => x.text.startsWith(`Loading ${L} plate`)));
    // Auto again while it still fails: asked again (before, Auto gave up on the tier for the session)
    said = await press("auto", noticeShown);
    assert.ok(manifestRequests(L) >= 1, "pressing Auto again did not ask for the plate again");
    assert.deepEqual(said.notices.map((x) => x.text), [failedL]);
    // the server is back: Auto brings the tier it wanted
    faults.fn = null;
    said = await press("auto", (name) => window.defconBoard.engine.info.tier === name && window.defconBoard.engine.info.tierComplete, L);
    v = await view();
    assert.deepEqual([v.tier, v.setting, v.pressed, v.notice], [L, "auto", ["auto"], null]);
    assert.deepEqual(said.notices, []);
    assert.equal(v.note, `Showing ${L}, ${size(L)}.`);
    await assertClean(p, /\/plates\/|503|Failed to load resource|net::ERR/);
    c.numbers({ tiers: names.join(" "), firstFailureSaidAfterMs: firstTryMs, ...Object.fromEntries(Object.entries(hammer).map(([name, value]) => [`hammer_${name}`, value])) });
  } finally {
    await k.close();
  }
});

await test("sound: \"Sound on\" is said when the files are there; files that cannot be loaded are an error notice and a marked key; the next press and the network coming back ask again", async (c) => {
  const isWav = (ctx) => ctx.path.startsWith("/audio/") && ctx.path.endsWith(".wav");
  const k = await openOnTestPlate();
  try {
    const { p, faults } = k;
    const page = p.page;
    const sound = page.getByRole("button", { name: "Sound", exact: true });
    const press = async () => {
      await wake(p);
      await sound.click();
    };
    const keyState = () => sound.evaluate((el) => ({ state: el.dataset.state, pressed: el.getAttribute("aria-pressed"), title: el.title }));
    const files = () => page.evaluate(() => window.defconBoard.audio.files());
    const waitSound = (want) => page.waitForFunction((w) => window.defconBoard.app.soundState() === w, want, { timeout: 40000, polling: 20 });
    const waitNotice = (text) => page.waitForFunction((t) => !document.getElementById("notice").hidden && document.getElementById("notice").textContent === t, text, { timeout: 40000, polling: 20 });
    const LOADING = "Loading the sound\u2026";
    let mark = 0;
    const wavRequests = () => b.server.log.slice(mark).filter((r) => r.path.startsWith("/audio/") && r.path.endsWith(".wav")).length;

    // --- none of the files can be had
    faults.fn = (ctx) => (isWav(ctx) ? { status: 404, headers: { "Content-Type": "text/plain" }, body: "gone\n" } : null);
    await installSayProbe(page);
    await press();
    await waitSound("incomplete");
    await page.waitForTimeout(500);
    const n = (await files()).wanted;
    assert.ok(n >= 1, "no sound is switched on by default: the case has nothing to test");
    assert.deepEqual(await files(), { wanted: n, ready: 0, failed: n, loading: 0, reason: "HTTP 404" });
    const missing = `${n} of its ${n} ${n === 1 ? "file" : "files"} could not be loaded (HTTP 404)`;
    const again = `The sound is on, but ${missing}. Press the sound key to try again.`;
    let notices = await saidBy(page, "notice");
    assert.ok(!notices.some((x) => x.text === "Sound on"), `"Sound on" was said without a single sound file (${JSON.stringify(notices.map((x) => x.text))})`);
    assert.deepEqual(notices.filter((x) => x.text !== LOADING).map((x) => [x.text, x.kind]), [[again, "error"]]);
    assert.deepEqual(await keyState(), { state: "incomplete", pressed: "true", title: `Sound is on, but ${missing}. Press to try again (M mutes)` });
    let s = await state(p);
    assert.equal(s.audio.state, "running", "the output runs; it has nothing to play");
    // the sheet says the same beside its switch
    await page.keyboard.press("s");
    await page.waitForFunction(() => window.defconBoard.ui.sheetOpen, null, { timeout: 3000 });
    assert.equal(await page.locator("#sound-note").textContent(), `The sound is on, but ${missing}. Switch it off and on to try again.`);
    assert.equal(await page.locator("#sound-note").getAttribute("data-kind"), "error");
    assert.equal(await page.getByRole("switch", { name: "Sound", exact: true }).isChecked(), true);
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !window.defconBoard.ui.sheetOpen, null, { timeout: 3000 });
    // M mutes and unmutes as ever; coming back, the page does not claim more than is true
    await clickNeutral(p);
    await page.keyboard.press("m");
    s = await state(p);
    assert.deepEqual([s.sound, s.notice], ["muted", "Muted"]);
    await page.keyboard.press("m");
    s = await state(p);
    assert.deepEqual([s.sound, s.notice], ["incomplete", again]);

    // --- the key again, still nothing to be had: a new attempt, said once; then the key switches off
    mark = b.server.log.length;
    await installSayProbe(page);
    await press();
    const still = `The sound is on, but ${missing} this time either.`;
    await waitNotice(still);
    assert.ok(wavRequests() >= n, `the press asked for ${wavRequests()} of the ${n} files again`);
    notices = await saidBy(page, "notice");
    assert.ok(!notices.some((x) => x.text === "Sound on"));
    assert.equal(notices[notices.length - 1].kind, "error");
    assert.deepEqual(await keyState(), { state: "incomplete", pressed: "true", title: `Sound is on, but ${missing}. Press to turn it off (M mutes)` });
    await press();
    s = await state(p);
    assert.deepEqual([s.sound, s.notice, s.audio.state], ["off", "Sound off", "off"]);
    assert.deepEqual(await keyState(), { state: "off", pressed: "false", title: "Turn sound on (M)" });

    // --- on once more (another attempt, same answer), then the network comes back by itself
    mark = b.server.log.length;
    await press();
    await waitNotice(again);
    assert.ok(wavRequests() >= n);
    assert.equal((await keyState()).state, "incomplete");
    faults.fn = null;
    mark = b.server.log.length;
    await installSayProbe(page);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await waitNotice("Sound on");
    notices = await saidBy(page, "notice");
    // "Sound on" exactly when every file was there, and nothing else was said on the way
    assert.deepEqual(notices.map((x) => [x.text, x.files.ready, x.files.failed, x.files.loading]), [["Sound on", n, 0, 0]]);
    assert.equal(wavRequests(), n, "files asked for when the network came back");
    assert.deepEqual(await keyState(), { state: "on", pressed: "true", title: "Turn sound off (M mutes)" });
    const healedMs = notices[0].ms;

    // --- with the files there, switching on says so at once
    await press();
    assert.equal((await state(p)).sound, "off");
    await installSayProbe(page);
    await press();
    await waitNotice("Sound on");
    await page.waitForTimeout(600);
    notices = await saidBy(page, "notice");
    assert.deepEqual(notices.map((x) => x.text), ["Sound on"]);
    assert.ok(notices[0].ms < 400, `"Sound on" came ${notices[0].ms} ms after the press although every file was there`);
    assert.equal(wavRequests(), n, "files that are there were fetched again");
    await assertClean(p, /\.wav|404/);

    // --- a slow network (a fresh page): first the truth, "Sound on" when it has become true
    await page.reload();
    await waitEngine(p);
    await waitLoaded(p);
    faults.fn = (ctx) => (isWav(ctx) ? { delayMs: 600 } : null);
    await installSayProbe(page);
    await press();
    await waitNotice(LOADING);
    assert.deepEqual(await keyState(), { state: "on", pressed: "true", title: "Turn sound off (M mutes)" });
    await waitNotice("Sound on");
    notices = await saidBy(page, "notice");
    assert.deepEqual(notices.map((x) => x.text), [LOADING, "Sound on"]);
    assert.ok(notices[0].ms >= 300 && notices[0].files.ready < n, `"${LOADING}" after ${notices[0].ms} ms with ${notices[0].files.ready} of ${n} files`);
    assert.deepEqual([notices[1].files.ready, notices[1].files.loading, notices[1].files.failed], [n, 0, 0], `"Sound on" was said with ${notices[1].files.ready} of ${n} files`);
    assert.ok(notices[1].ms >= 1200, `eleven files of 600 ms each cannot be there after ${notices[1].ms} ms`);
    const slowMs = notices[1].ms;
    await press();
    assert.equal((await state(p)).sound, "off");
    await assertClean(p);
    c.numbers({ files: n, soundOnAfterOnlineMs: healedMs, slowNetworkLoadingSaidAfterMs: notices[0].ms, slowNetworkSoundOnAfterMs: slowMs });
  } finally {
    await k.close();
  }
});

await test("works with localStorage disabled: getter throws, missing, read-only, every access throws", async (c) => {
  const numbers = {};
  for (const [name, fault] of Object.entries(STORAGE_FAULTS)) {
    const p = await openPage({ initScripts: [fault] });
    try {
      const page = p.page;
      let s = await state(p);
      assert.equal(s.view.level, 3, `${name}: default level`);
      assert.equal(s.view.running, true);
      assert.ok(DEFAULT_SECONDS - s.view.remainingSeconds <= 30, `${name}: first-run countdown`);
      const status = await page.evaluate(() => window.defconBoard.store.status());
      assert.equal(status.available, false, `${name}: the store believes that storage works`);
      assert.ok(typeof status.reason === "string" && status.reason.length > 3, `${name}: no reason is given`);
      // everything works as with storage
      if (LEVELS.length >= 2) {
        const to = LEVELS.find((n) => n !== 3);
        const r = await page.evaluate((id) => window.__uiTest.region(id), `level.${to}`);
        await page.mouse.click(r.x, r.y);
        await waitLevel(p, to);
      }
      await page.keyboard.press("5");
      await page.keyboard.press("Space");
      s = await state(p);
      assert.equal(s.view.level, 5);
      assert.equal(s.view.running, false);
      await page.keyboard.press("Space");
      await page.keyboard.press("s");
      const exposure = page.getByRole("slider", { name: "Exposure" });
      await exposure.focus();
      await page.keyboard.press("ArrowRight");
      await page.getByRole("switch", { name: "Glare" }).click();
      await page.getByRole("switch", { name: "Indicator lamps" }).click();
      await page.getByRole("button", { name: "Reset", exact: true }).click();
      s = await state(p);
      assert.deepEqual([s.settings.exposureEV, s.settings.glare, s.simSettings.indicators], [0.05, false, true], `${name}: settings still apply for this visit`);
      // the diagnostics panel says why nothing is remembered, and the result code carries it
      await page.evaluate(() => {
        document.getElementById("diagnostics").open = true;
      });
      await page.waitForFunction(() => document.querySelectorAll("#diagnostic-rows dt").length > 5, null, { timeout: 3000 });
      const row = await page.$$eval("#diagnostic-rows dt", (dts) => dts.filter((dt) => dt.textContent === "Settings storage").map((dt) => dt.nextElementSibling.textContent)[0]);
      assert.match(row, /^not available \(.+\)$/, `${name}: diagnostics row`);
      const probe = decodeResultCode((await page.evaluate(() => window.defconBoard.resultCode())).code);
      assert.equal(probe.ls, 0);
      await page.getByRole("button", { name: "Restore defaults" }).click();
      await page.keyboard.press("Escape");
      await page.evaluate(() => {
        document.dispatchEvent(new Event("visibilitychange"));
        window.dispatchEvent(new Event("pagehide"));
      });
      await assertClean(p);
      // a reload starts over (nothing could be remembered), again without errors
      await page.reload();
      await waitEngine(p);
      s = await state(p);
      assert.equal(s.view.level, 3, `${name}: after a reload the page starts over`);
      await assertClean(p);
      numbers[name.replace(/[^a-z]+/gi, "_")] = 1;
    } finally {
      await closePage(p);
    }
  }
  c.numbers(numbers);
});

/** A host page with the board in a sandboxed frame, as an answer of the test server. */
function frameHost(sandbox) {
  const src = `index.html?tier=${encodeURIComponent(TEST_TIER)}&backend=webgl2`;
  const body = `<!DOCTYPE html><html lang="en"><title>frame host</title><body style="margin:0;background:#333"><iframe id="f" title="board" sandbox="${sandbox}" src="${src}" style="display:block;border:0;width:820px;height:520px;margin:24px 0 0 32px"></iframe></body></html>`;
  return { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" }, body };
}

await test("sandboxed iframe: the page runs with allow-scripts only and with allow-same-origin", async (c) => {
  const numbers = {};
  for (const sandbox of ["allow-scripts", "allow-scripts allow-same-origin"]) {
    // A frame without allow-same-origin has no origin of its own: its modules, plates and sounds are
    // cross-origin requests, which the project's server allows by itself (tools/serve.mjs sends
    // Access-Control-Allow-Origin). Nothing is added here: the server is part of what is tested.
    b.setIntercept((ctx) => (ctx.path === "/__ui_frame.html" ? frameHost(sandbox) : null));
    const p = await openPage({ path: "__ui_frame.html", wait: false, query: "", viewport: { width: 900, height: 600 } });
    try {
      const page = p.page;
      const frame = page.frames().find((f) => f !== page.mainFrame());
      assert.ok(frame, "the frame did not load");
      await waitEngine(p, frame);
      const origin = await frame.evaluate(() => window.origin);
      if (sandbox === "allow-scripts") assert.equal(origin, "null", "this frame is expected to have no origin of its own");
      else assert.equal(origin, new URL(b.url).origin);
      const facts = await frame.evaluate(() => {
        const d = window.defconBoard;
        const i = d.engine.info;
        let storage = "ok";
        try {
          window.localStorage.getItem("x");
        } catch (err) {
          storage = err.name;
        }
        return { backend: i.backend, decoder: i.decoder ? i.decoder.mode : null, store: d.store.status().available, storage, fullscreen: document.fullscreenEnabled, fsButtonHidden: document.getElementById("fullscreen-button").hidden, w: innerWidth, h: innerHeight };
      });
      assert.deepEqual([facts.w, facts.h], [820, 520]);
      if (sandbox === "allow-scripts") {
        assert.equal(facts.storage, "SecurityError", "this frame is expected to have no storage");
        assert.equal(facts.store, false);
      } else {
        assert.equal(facts.store, true);
      }
      assert.equal(facts.fsButtonHidden, !facts.fullscreen, "the Fullscreen button is offered exactly when the frame may go fullscreen");
      // click a number panel inside the frame (frame coordinates + position of the frame)
      const corner = await page.evaluate(() => {
        const r = document.getElementById("f").getBoundingClientRect();
        return { x: r.left, y: r.top };
      });
      if (LEVELS.length >= 2) {
        const to = LEVELS.find((n) => n !== 3);
        const r = await frame.evaluate((id) => window.__uiTest.region(id), `level.${to}`);
        await page.mouse.click(corner.x + r.x, corner.y + r.y);
        await waitLevel(p, to, frame);
      }
      // the keyboard works once the frame has the focus
      await page.keyboard.press("5");
      await waitLevel(p, 5, frame);
      await page.keyboard.press("Space");
      let s = await state(p, frame);
      assert.equal(s.view.running, false);
      await page.keyboard.press("Space");
      await page.keyboard.press("s");
      s = await state(p, frame);
      assert.equal(s.sheetOpen, true);
      // sound from a gesture inside the frame
      await page.keyboard.press("Escape");
      await page.keyboard.press("m");
      await frame.waitForFunction(() => ["running", "error", "unsupported", "suspended"].includes(window.defconBoard.audio.state), null, { timeout: 20000 });
      const audioState = await frame.evaluate(() => window.defconBoard.audio.state);
      assert.equal(audioState, "running", "sound inside the frame");
      await page.keyboard.press("m");
      // fullscreen and clipboard may be refused here: asking must not throw
      await page.keyboard.press("f");
      await page.waitForTimeout(400 + REST_MS); // (the key rests for half a second after the screen changed)
      if (await frame.evaluate(() => !!document.fullscreenElement)) {
        await page.keyboard.press("f");
        await frame.waitForFunction(() => !document.fullscreenElement, null, { timeout: 5000 });
      }
      await frame.evaluate(() => {
        window.defconBoard.ui.openSheet();
        document.getElementById("diagnostics").open = true;
      });
      await frame.locator("#copy-code").click();
      await frame.waitForFunction(() => /Copied|may not write/.test(document.getElementById("result-note").textContent), null, { timeout: 5000 });
      const copied = await frame.evaluate(() => ({ code: document.getElementById("result-code").value, note: document.getElementById("result-note").textContent, hidden: document.getElementById("result-code").hidden }));
      assert.match(copied.code, /^DB1\.[A-Za-z0-9_-]+$/);
      assert.equal(copied.hidden, false, "the result code must be shown in any case, so that it can be copied by hand");
      const probe = decodeResultCode(copied.code);
      assert.equal(probe.ls, facts.store ? 1 : 0);
      // let it load completely: tiles are decoded in the frame, in workers or without
      await waitLoaded(p, frame, 180000);
      const done = await frame.evaluate(() => { const i = window.defconBoard.engine.info; return { ck: i.checksumFailures.length, tf: (i.tileFailures || []).length, decoder: i.decoder ? `${i.decoder.mode}${i.decoder.fallbackReason ? " (fallback)" : ""}` : "?" }; });
      assert.deepEqual([done.ck, done.tf], [0, 0], "tiles failed inside the frame");
      await shot(p, `frame-${sandbox.replace(/[^a-z]+/g, "-")}`);
      await assertClean(p, /allow-scripts and allow-same-origin/, frame);
      numbers[sandbox.replace(/[^a-z]+/g, "_")] = `${facts.backend}, decoding ${done.decoder}, storage ${facts.store ? "yes" : "no"}, clipboard ${/^Copied/.test(copied.note) ? "yes" : "refused"}, fullscreen ${facts.fullscreen ? "yes" : "no"}`;
    } finally {
      await closePage(p);
      b.setIntercept(null);
    }
  }
  c.numbers(numbers);
});

await test("a page that cannot load its modules names the true cause: a sandbox the server does not allow, the connection, a file", async (c) => {
  const numbers = {};
  const textOf = (target) =>
    target.evaluate(() => {
      const m = document.getElementById("message");
      const title = m.querySelector(".message-title");
      const text = m.querySelector(".message-text");
      return { shown: !m.hidden, title: title ? title.textContent : "", text: text ? text.textContent : "", loadingHidden: document.getElementById("loading").hidden && document.getElementById("progress").hidden, started: !!window.defconBoard };
    });
  // What the browser itself writes to the console about the requests it refused or lost.
  const expected = /CORS policy|Failed to load resource|net::ERR_|http 503|request failed/;
  const cases = [
    {
      name: "serverWithoutTheHeader",
      // a static server as most are: no Access-Control-Allow-Origin on anything
      intercept: () => ({ headers: { "Access-Control-Allow-Origin": null } }),
      want: /^The page runs in a sandboxed frame without "allow-same-origin"\. There a browser loads the parts of the page only if the server sends the header "Access-Control-Allow-Origin", and this server does not\. Send the header, or add "allow-same-origin" to the sandbox\.$/,
      not: /connection/i,
    },
    {
      name: "connectionLost",
      // the header is there, the module is not: every request for it dies
      intercept: (ctx) => (ctx.path === "/src/main.js" ? { destroy: true } : null),
      want: /^A part of the page could not be loaded\. Check the connection and reload the page\.$/,
      not: /Access-Control|sandbox/,
    },
    {
      name: "anotherPartMissing",
      // the header is there and the page's script arrives; one of the modules it needs does not
      intercept: (ctx) => (ctx.path === "/src/ui/sheet.js" ? { status: 503, headers: { "Content-Type": "text/plain" }, body: "unavailable\n" } : null),
      want: /^A part of the page could not be loaded\. Check the connection and reload the page\.$/,
      not: /Access-Control|sandbox/,
    },
  ];
  for (const k of cases) {
    b.setIntercept((ctx) => (ctx.path === "/__ui_frame.html" ? frameHost("allow-scripts") : k.intercept(ctx)));
    const p = await openPage({ path: "__ui_frame.html", wait: false, query: "", viewport: { width: 900, height: 600 } });
    try {
      const frame = p.page.frames().find((f) => f !== p.page.mainFrame());
      assert.ok(frame, "the frame did not load");
      const t0 = Date.now();
      // the first words come at once; the cause is named as soon as the server has been asked
      await frame.waitForFunction(() => !document.getElementById("message").hidden, null, { timeout: 30000, polling: 50 });
      const first = await textOf(frame);
      assert.equal(first.title, "The board could not start");
      // (until the server has answered, the text says what a sandbox needs and leaves the cause open)
      const open = /^The page runs in a sandboxed frame without "allow-same-origin"\. There a browser loads the parts of the page only if the server sends the header "Access-Control-Allow-Origin"\. If the server sends it, check the connection and reload the page\.$/;
      assert.ok(open.test(first.text) || k.want.test(first.text), `${k.name}: the first text is neither the open one nor the final one: ${first.text}`);
      try {
        await frame.waitForFunction((source) => new RegExp(source).test(document.querySelector("#message .message-text").textContent), k.want.source, { timeout: 20000, polling: 50 });
      } catch {
        assert.fail(`${k.name}: the message stays at "${(await textOf(frame)).text}"`);
      }
      const m = await textOf(frame);
      assert.ok(!k.not.test(m.text), `${k.name}: the message sends the reader the wrong way: ${m.text}`);
      assert.deepEqual([m.shown, m.loadingHidden, m.started, await frame.evaluate(() => window.origin)], [true, true, false, "null"], k.name);
      numbers[`${k.name}Ms`] = Date.now() - t0;
      if (k.name === "serverWithoutTheHeader") await shot(p, "frame-server-without-cors");
      await assertClean(p, expected, frame);
    } finally {
      await closePage(p);
      b.setIntercept(null);
    }
  }
  // The same server without the header is no obstacle to a page with an origin (the usual case).
  {
    b.setIntercept(() => ({ headers: { "Access-Control-Allow-Origin": null } }));
    const p = await openPage({ wait: false });
    try {
      await waitEngine(p);
      assert.equal((await textOf(p.page)).shown, false);
      await assertClean(p);
      numbers.withAnOriginNoHeaderNeeded = 1;
    } finally {
      await closePage(p);
      b.setIntercept(null);
    }
  }
  // Opened as a file: no server at all.
  {
    const context = await b.browser.newContext({ viewport: { width: 900, height: 600 } });
    try {
      const page = await context.newPage();
      await page.goto(pathToFileURL(path.join(APP_ROOT, "index.html")).href);
      await page.waitForFunction(() => !document.getElementById("message").hidden, null, { timeout: 30000, polling: 50 });
      const m = await textOf(page);
      assert.equal(m.title, "The board could not start");
      assert.match(m.text, /^The page was opened as a file\. Browsers load the parts of a page like this one only from a web server: serve the folder \(for example with "node app\/tools\/serve\.mjs"\) and open the address it prints\.$/);
      assert.deepEqual([m.loadingHidden, m.started], [true, false]);
      await page.screenshot({ path: path.join(SHOTS, "opened-as-file.png") });
      numbers.openedAsFile = 1;
    } finally {
      await context.close();
    }
  }
  c.numbers(numbers);
});

await test("errors are text, never a blank page: missing plate, missing modules, no GPU API, broken tiles", async (c) => {
  const numbers = {};
  const messageOf = (target) =>
    target.evaluate(() => {
      const m = document.getElementById("message");
      return {
        shown: !m.hidden && m.getBoundingClientRect().height > 50,
        role: m.getAttribute("role"),
        title: m.querySelector(".message-title") ? m.querySelector(".message-title").textContent : "",
        text: m.querySelector(".message-text") ? m.querySelector(".message-text").textContent : "",
        buttons: Array.from(m.querySelectorAll("button")).map((x) => x.textContent),
        loadingHidden: document.getElementById("loading").hidden && document.getElementById("progress").hidden,
        canvasHidden: getComputedStyle(document.getElementById("board")).visibility === "hidden",
      };
    });
  const waitMessage = (page, timeout = 60000) => page.waitForFunction(() => !document.getElementById("message").hidden, null, { timeout, polling: 50 });

  // --- the plate index is not there
  {
    b.setIntercept((ctx) => (ctx.path === "/plates/index.json" ? { status: 404, headers: { "Content-Type": "text/plain" }, body: "not found\n" } : null));
    const p = await openPage({ wait: false });
    try {
      const t0 = Date.now();
      await waitMessage(p.page);
      const m = await messageOf(p.page);
      assert.equal(m.shown, true);
      assert.equal(m.role, "alert");
      assert.equal(m.title, "The board cannot be shown");
      assert.match(m.text, /plate index/i, "the message does not say what is missing");
      assert.ok(!/undefined|\[object|^Error$/.test(m.text) && m.text.length > 20, `message text: ${m.text}`);
      assert.deepEqual(m.buttons, ["Reload", "Copy result code"]);
      assert.deepEqual([m.loadingHidden, m.canvasHidden], [true, true], "loading indicator or an empty canvas stays beside the message");
      // the interface is still alive: the result code says what happened, the diagnostics are reachable
      await p.page.getByRole("button", { name: "Copy result code" }).first().click();
      await p.page.waitForFunction(() => { const f = document.querySelector("#message textarea"); return f && !f.hidden && f.value.startsWith("DB1."); }, null, { timeout: 5000 });
      const probe = decodeResultCode(await p.page.locator("#message textarea").inputValue());
      assert.match(probe.err, /plate index/i);
      assert.equal(probe.tier ? probe.tier.on : null, null);
      await p.page.keyboard.press("s");
      await p.page.evaluate(() => {
        document.getElementById("diagnostics").open = true;
      });
      await p.page.waitForFunction(() => document.querySelectorAll("#diagnostic-rows dt").length > 3, null, { timeout: 3000 });
      const first = await p.page.$$eval("#diagnostic-rows dt", (dts) => [dts[0].textContent, dts[0].nextElementSibling.textContent, dts[0].nextElementSibling.dataset.kind]);
      assert.equal(first[0], "Error");
      assert.equal(first[2], "error");
      // the countdown itself keeps running without a picture
      const s = await state(p);
      assert.equal(s.view.running, true);
      await shot(p, "error-no-plate");
      await assertClean(p, /plates\/index\.json|Failed to load resource|defcon-board: /);
      numbers.noPlateMs = Date.now() - t0;
    } finally {
      await closePage(p);
      b.setIntercept(null);
    }
  }

  // --- a module of the page does not arrive: the engine, the simulation, the page's own script
  for (const [file, expectTitle, expectText] of [
    ["/src/engine/index.js", "The board cannot be shown", /picture engine could not be loaded/],
    ["/src/sim/index.js", "The board cannot be shown", /simulation could not be loaded/],
    ["/src/main.js", "The board could not start", /could not be loaded/],
    ["/src/ui/sheet.js", "The board could not start", /could not be loaded/],
  ]) {
    b.setIntercept((ctx) => (ctx.path === file ? { status: 503, headers: { "Content-Type": "text/plain" }, body: "unavailable\n" } : null));
    const p = await openPage({ wait: false });
    try {
      await waitMessage(p.page, 30000);
      const m = await messageOf(p.page);
      assert.equal(m.shown, true, `${file} missing: no message`);
      assert.equal(m.title, expectTitle, `${file} missing`);
      assert.match(m.text, expectText, `${file} missing: ${m.text}`);
      assert.ok(m.text.length > 15 && !/undefined|\[object/.test(m.text), `${file} missing: message text "${m.text}"`);
      assert.equal(m.loadingHidden, true, `${file} missing: the loading indicator stays`);
      await assertClean(p, /Failed to load resource|http 503|defcon-board: |Failed to fetch dynamically imported module|error loading dynamically imported module/);
      numbers[`missing${file.replace(/[^a-z]+/gi, "_")}`] = 1;
    } finally {
      await closePage(p);
      b.setIntercept(null);
    }
  }

  // --- a browser with neither WebGPU nor WebGL2
  {
    const p = await openPage({
      wait: false,
      query: "",
      initScripts: [
        () => {
          try {
            Object.defineProperty(Navigator.prototype, "gpu", { configurable: true, get: () => undefined });
          } catch {
            /* not configurable here */
          }
          for (const proto of [HTMLCanvasElement.prototype, typeof OffscreenCanvas === "function" ? OffscreenCanvas.prototype : null]) {
            if (!proto) continue;
            const original = proto.getContext;
            proto.getContext = function getContext(type, ...rest) {
              return /webgl|webgpu/i.test(String(type)) ? null : original.call(this, type, ...rest);
            };
          }
        },
      ],
    });
    try {
      await waitMessage(p.page, 30000);
      const m = await messageOf(p.page);
      assert.equal(m.title, "The board cannot be shown");
      assert.match(m.text, /WebGPU|WebGL/, `no GPU API: ${m.text}`);
      // ... and what to do about it (a reload does not help here)
      assert.match(await p.page.locator("#message .message-hint").first().textContent(), /current version of Chrome, Edge, Safari or Firefox/);
      const probe = decodeResultCode((await p.page.evaluate(() => window.defconBoard.resultCode())).code);
      assert.equal(probe.be, null);
      assert.ok(probe.err && probe.err.length > 10);
      // the controls that still make sense are there
      assert.equal(await p.page.getByRole("button", { name: "Settings", exact: true }).count(), 1);
      await shot(p, "error-no-gpu");
      await assertClean(p, /defcon-board: /);
      numbers.noGpuApi = 1;
    } finally {
      await closePage(p);
    }
  }

  // --- tiles that cannot be loaded: the picture stays, the page says what is missing
  {
    const victim = MANIFEST.emitters.map((e) => e.tiles[0].file).find((f) => /level\./.test(f)) || MANIFEST.emitters[MANIFEST.emitters.length - 1].tiles[0].file;
    b.setIntercept((ctx) => (ctx.path.endsWith(`/${victim}`) ? { status: 404, headers: { "Content-Type": "text/plain" }, body: "gone\n" } : null));
    const p = await openPage({ wait: false });
    try {
      await waitEngine(p);
      await p.page.waitForFunction(() => { const i = window.defconBoard.engine.info; return (i.tileFailures || []).length > 0 || (i.loading && i.loading.failed > 0); }, null, { timeout: 120000, polling: 100 });
      const seen = await p.page.evaluate(() => ({
        message: !document.getElementById("message").hidden,
        notice: document.getElementById("notice").hidden ? null : document.getElementById("notice").textContent,
        noticeKind: document.getElementById("notice").dataset.kind || null,
        fatal: window.defconBoard.fatal,
      }));
      assert.equal(seen.fatal, null, "one missing tile must not take the page down");
      assert.equal(seen.message, false);
      assert.ok(seen.notice && seen.notice.length > 10, "a tile failed and the page said nothing");
      assert.equal(seen.noticeKind, "error");
      // when everything else has arrived the indicator stays and says that the plate is incomplete
      await p.page.waitForFunction(() => /incomplete/.test(document.getElementById("loading").textContent), null, { timeout: 180000, polling: 200 });
      const end = await p.page.evaluate(() => ({ text: document.getElementById("loading").textContent, kind: document.getElementById("loading").dataset.kind, state: document.getElementById("progress").dataset.state, hidden: document.getElementById("loading").hidden }));
      assert.match(end.text, new RegExp(`^The ${TEST_TIER} plate is incomplete: \\d+ of \\d+ layers could not be loaded$`));
      assert.deepEqual([end.kind, end.state, end.hidden], ["error", "stuck", false]);
      // and the rest of the board works
      await p.page.keyboard.press("1");
      await waitLevel(p, 1);
      await shot(p, "error-missing-tile");
      await assertClean(p, new RegExp(`${victim.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}|Failed to load resource|http 404`));
      numbers.missingTile = victim;
    } finally {
      await closePage(p);
      b.setIntercept(null);
    }
  }
  c.numbers(numbers);
});

await test("device loss: the page says so and stays in use, the picture comes back; a device that stays away is an error in words", async (c) => {
  const LOST = "The graphics device was lost. Restoring the picture\u2026";
  const AWAY = "The graphics device has not come back. Reload the page if the picture stays away.";
  const BACK = "Picture restored.";
  const p = await openPage({
    initScripts: [
      () => {
        // every text the notice shows, in order
        window.__notices = [];
        const watch = () => {
          const n = document.getElementById("notice");
          if (!n) {
            setTimeout(watch, 10);
            return;
          }
          let last = null;
          const record = () => {
            const text = n.hidden ? null : n.textContent;
            if (text !== last && text) window.__notices.push(text);
            last = text;
          };
          new MutationObserver(record).observe(n, { attributes: true, childList: true, characterData: true, subtree: true });
        };
        watch();
      },
    ],
  });
  try {
    const page = p.page;
    const numbers = {};
    await waitLoaded(p);
    const lossState = () =>
      page.evaluate(() => {
        const i = window.defconBoard.engine.info;
        const n = document.getElementById("notice");
        const r = n.getBoundingClientRect();
        return { lost: i.lost, losses: i.losses, complete: i.tierComplete, notice: n.hidden ? null : n.textContent, kind: n.getAttribute("data-kind"), noticeOnScreen: !n.hidden && r.width > 20 && r.bottom <= innerHeight && r.right <= innerWidth };
      });
    const waitNotice = (text, timeout) => page.waitForFunction((x) => window.__notices.includes(x) && !document.getElementById("notice").hidden && document.getElementById("notice").textContent === x, text, { timeout, polling: 30 });
    const waitBack = (losses, timeout = 120000) =>
      page.waitForFunction(
        (n) => {
          const i = window.defconBoard.engine.info;
          return i.losses === n && i.lost === false && i.tierComplete && window.__notices[window.__notices.length - 1] === "Picture restored.";
        },
        losses,
        { timeout, polling: 50 },
      );
    const boardColours = async () => imageStats(pngToRgb8(decodePng8(await page.locator("#board").screenshot()))).colors;
    const brightest = async (level, what) => {
      const lit = await page.evaluate(() => window.__uiTest.levelMeans());
      for (const n of LEVELS) if (n !== level) assert.ok(lit[`level.${level}`] > lit[`level.${n}`] * 1.5, `${what}: level.${level} is not the lit number panel (${JSON.stringify(lit)})`);
    };
    const coloursBefore = await boardColours();
    assert.ok(coloursBefore > 1000, `the picture before the loss has ${coloursBefore} colours`);

    // ---- 1. a loss that the browser repairs at once
    let t0 = Date.now();
    await page.evaluate(() => window.defconBoard.engine.debug.loseContext());
    await waitNotice(LOST, 5000);
    let ls = await lossState();
    assert.equal(ls.losses, 1);
    assert.equal(ls.noticeOnScreen, true, "the notice about the lost device is not on screen");
    // the board stays in use: a level chosen now is the one that is lit when the picture is back
    const first = LEVELS.find((n) => n !== 3) || 3;
    await page.keyboard.press(String(first));
    await waitLevel(p, first);
    await waitBack(1);
    numbers.restoredAfterMs = Date.now() - t0;
    assert.deepEqual(await page.evaluate(() => window.__notices.slice()), [LOST, BACK]);
    await waitSettled(p, page, 60000);
    await brightest(first, "after the first loss");
    const coloursAfter = await boardColours();
    assert.ok(coloursAfter > 1000, `the picture on screen after the loss has ${coloursAfter} colours`);
    // the notice leaves by itself
    await page.waitForFunction(() => document.getElementById("notice").hidden, null, { timeout: 8000 });
    // a click on a number panel still does what it did
    const second = LEVELS.find((n) => n !== first) || first;
    const r = await page.evaluate((id) => window.__uiTest.region(id), `level.${second}`);
    await page.mouse.click(r.x, r.y);
    await waitLevel(p, second);
    await waitSettled(p, page, 60000);
    await brightest(second, "a click after the first loss");
    await assertClean(p);

    // ---- 2. a context that the browser does not give back
    t0 = Date.now();
    await page.evaluate(() => {
      const ext = document.getElementById("board").getContext("webgl2").getExtension("WEBGL_lose_context");
      window.__loseExt = ext;
      ext.loseContext();
    });
    await waitNotice(LOST, 5000);
    // the device goes on: the seconds count, the keys and the sheet work, what is chosen is stored
    const s0 = await state(p);
    await page.keyboard.press("s");
    assert.equal((await state(p)).sheetOpen, true);
    await page.keyboard.press("Escape");
    const third = LEVELS.find((n) => n !== second) || second;
    await page.keyboard.press(String(third));
    await waitLevel(p, third);
    // ... and after a while the page says that the picture is still away (and how to get it back)
    await waitNotice(AWAY, 20000);
    numbers.saidAwayAfterMs = Date.now() - t0;
    ls = await lossState();
    assert.deepEqual([ls.lost, ls.losses, ls.kind, ls.noticeOnScreen], [true, 2, "error", true]);
    assert.ok(numbers.saidAwayAfterMs >= 8000, `the page gave the browser only ${numbers.saidAwayAfterMs} ms to restore the context`);
    const s1 = await state(p);
    assert.equal(s1.stored.countdown.level, third);
    assert.ok(s1.view.remainingSeconds < s0.view.remainingSeconds, "the countdown stopped while the device was lost");
    assert.equal(s1.loop.errors, 0);
    assert.equal(s1.fatal, null);
    await page.waitForTimeout(1500);
    assert.equal((await lossState()).notice, AWAY, "the notice must stay for as long as the picture is away");

    // ---- 3. the browser reports the context restored, and it is lost again each time: the engine gives up
    t0 = Date.now();
    await page.evaluate(() => document.getElementById("board").dispatchEvent(new Event("webglcontextrestored")));
    await page.waitForFunction(() => !!window.defconBoard.fatal, null, { timeout: 60000, polling: 50 });
    numbers.gaveUpAfterMs = Date.now() - t0;
    const m = await page.evaluate(() => {
      const el = document.getElementById("message");
      return {
        shown: !el.hidden && el.getBoundingClientRect().height > 50,
        title: el.querySelector(".message-title").textContent,
        text: el.querySelector(".message-text").textContent,
        hint: el.querySelector(".message-hint").textContent,
        buttons: Array.from(el.querySelectorAll("button")).map((x) => x.textContent),
        noticeHidden: document.getElementById("notice").hidden,
        code: window.defconBoard.fatal.code,
      };
    });
    assert.equal(m.shown, true);
    assert.equal(m.code, "device-lost");
    assert.equal(m.title, "The board cannot be shown");
    assert.match(m.text, /graphics device was lost and could not be restored/);
    assert.match(m.hint, /^Reload the page\./);
    assert.deepEqual(m.buttons, ["Reload", "Copy result code"]);
    assert.equal(m.noticeHidden, true, "the notice and the message say the same thing twice");
    // the result code says what happened
    const lostCode = decodeResultCode((await page.evaluate(() => window.defconBoard.resultCode())).code);
    assert.equal(lostCode.lost, 2);
    assert.match(String(lostCode.err), /device-lost|could not be restored/);

    // ---- 4. ... and when the context comes back after all, so does the board
    t0 = Date.now();
    await page.evaluate(() => window.__loseExt.restoreContext());
    await waitBack(2);
    numbers.backAfterMs = Date.now() - t0;
    const s2 = await state(p);
    assert.equal(s2.fatal, null, "the picture is back and the page still says that it cannot be shown");
    assert.deepEqual(
      await page.evaluate(() => ({ message: document.getElementById("message").hidden, canvas: getComputedStyle(document.getElementById("board")).visibility })),
      { message: true, canvas: "visible" },
    );
    assert.equal(s2.view.level, third);
    await waitSettled(p, page, 60000);
    await brightest(third, "after the context came back");
    assert.ok((await boardColours()) > 1000, "the picture on screen after the second loss");
    const r2 = await page.evaluate((id) => window.__uiTest.region(id), `level.${second}`);
    await page.mouse.click(r2.x, r2.y);
    await waitLevel(p, second);
    await waitSettled(p, page, 60000);
    await brightest(second, "a click after the context came back");
    // diagnostics
    await page.keyboard.press("s");
    await page.evaluate(() => {
      document.getElementById("diagnostics").open = true;
    });
    await page.waitForFunction(() => Array.from(document.querySelectorAll("#diagnostic-rows dt")).some((dt) => dt.textContent === "Device losses"), null, { timeout: 5000 });
    assert.equal(await page.$$eval("#diagnostic-rows dt", (dts) => dts.filter((dt) => dt.textContent === "Device losses").map((dt) => dt.nextElementSibling.textContent)[0]), "2");
    assert.equal(decodeResultCode((await page.evaluate(() => window.defconBoard.resultCode())).code).lost, 2);
    assert.deepEqual(await page.evaluate(() => window.__notices.slice()), [LOST, BACK, LOST, AWAY, BACK]);
    await assertClean(p);
    c.numbers(numbers);
  } finally {
    await closePage(p);
  }
});

await test("HDR controls: shown when the engine can do HDR; switch, headroom, test strip, stored", async (c) => {
  // Headless Chromium has no HDR display; the engine's "force" option (address: ?hdr=force) configures the
  // WebGPU canvas for extended range anyway. Only the controls are checked here, not the picture.
  const p = await openPage({ query: "backend=webgpu&hdr=force", wait: false });
  try {
    const page = p.page;
    await page.waitForFunction(() => !!window.defconBoard && (!!window.defconBoard.engine || !!window.defconBoard.fatal), null, { timeout: 60000, polling: 50 });
    const start = await page.evaluate(() => {
      const d = window.defconBoard;
      if (!d.engine) return { fatal: d.fatal ? d.fatal.message : "no engine" };
      const i = d.engine.info;
      return { available: i.hdrAvailable, active: i.hdrActive, toneMapping: i.canvas ? i.canvas.toneMapping : null };
    });
    if (start.fatal || !start.available) {
      c.skip(`HDR output cannot be forced in this browser (${start.fatal || "the engine reports that HDR is not available"})`);
      return;
    }
    const info = () =>
      page.evaluate(() => {
        const i = window.defconBoard.engine.info;
        return { active: i.hdrActive, hdr: i.settings.hdr, headroom: i.settings.headroom };
      });
    const row = (label) => page.$$eval("#diagnostic-rows dt", (dts, l) => dts.filter((dt) => dt.textContent === l).map((dt) => dt.nextElementSibling.textContent)[0], label);
    await page.keyboard.press("s");
    assert.equal(await page.locator("#hdr-controls").isVisible(), true, "HDR is available and its controls are not shown");
    const hdr = page.getByRole("switch", { name: "HDR" });
    const headroom = page.getByRole("slider", { name: "Headroom" });
    assert.equal(await hdr.isChecked(), true, "HDR is on by default where it is available");
    assert.deepEqual([await headroom.getAttribute("min"), await headroom.getAttribute("max"), Number(await headroom.inputValue())], ["1", "8", 2]);
    assert.equal((await page.locator('output[for="headroom"]').textContent()).trim(), "2.0\u00d7");
    await page.evaluate(() => {
      document.getElementById("diagnostics").open = true;
    });
    await page.waitForFunction(() => document.querySelectorAll("#diagnostic-rows dt").length > 5, null, { timeout: 3000 });
    assert.equal(await row("HDR"), "active, headroom 2.0\u00d7");
    assert.match(await row("Canvas configuration"), /extended/);
    // headroom
    await setRange(headroom, 4);
    let s = await state(p);
    assert.equal(s.settings.headroom, 4);
    assert.equal(s.stored.settings.headroom, 4);
    await waitDisplay(p, { headroom: 4 });
    assert.equal(await headroom.getAttribute("aria-valuetext"), "4.0\u00d7");
    assert.equal(await row("HDR"), "active, headroom 4.0\u00d7");
    // the test strip can be called from here, next to the headroom it is meant for
    const stripKeys = page.getByRole("button", { name: "Test strip" });
    assert.equal(await stripKeys.count(), 2);
    await page.locator("#strip-button-hdr").click();
    await page.waitForFunction(() => !document.getElementById("strip-legend").hidden, null, { timeout: 3000 });
    assert.deepEqual(await stripKeys.evaluateAll((keys) => keys.map((k) => k.getAttribute("aria-pressed"))), ["true", "true"]);
    const strip = await page.evaluate(() => window.defconBoard.engine.showHdrStrip(true));
    assert.equal(strip.hdrActive, true);
    await page.locator("#strip-button").click();
    // The keys show at once what was asked for. The strip itself follows no sooner than 350 ms after it came
    // on (ui/limiter.js: bright patches across the picture do not come and go faster than that).
    assert.deepEqual(await stripKeys.evaluateAll((keys) => keys.map((k) => k.getAttribute("aria-pressed"))), ["false", "false"]);
    assert.equal(await page.evaluate(() => window.defconBoard.app.stripOn), false);
    await page.waitForFunction(() => document.getElementById("strip-legend").hidden, null, { timeout: 2000, polling: 20 });
    // HDR off
    await hdr.click();
    s = await state(p);
    assert.equal(s.settings.hdr, false);
    assert.equal(s.stored.settings.hdr, false);
    assert.equal((await info()).hdr, false, "the HDR switch did not reach the engine");
    await page.waitForFunction(() => window.defconBoard.engine.info.hdrActive === false, null, { timeout: 60000, polling: 100 });
    await page.waitForFunction(() => Array.from(document.querySelectorAll("#diagnostic-rows dt")).some((dt) => dt.textContent === "HDR" && dt.nextElementSibling.textContent === "available, switched off"), null, { timeout: 5000 });
    assert.equal(await page.locator("#hdr-controls").isVisible(), true, "the HDR controls must stay while HDR is available but switched off");
    await assertClean(p);
    // stored: after a reload HDR stays off, the headroom is kept
    await page.reload();
    await page.waitForFunction(() => !!window.defconBoard && !!window.defconBoard.engine, null, { timeout: 60000, polling: 50 });
    s = await state(p);
    assert.deepEqual([s.settings.hdr, s.settings.headroom], [false, 4]);
    const after = await info();
    assert.deepEqual([after.hdr, after.headroom], [false, 4], "the engine did not get the stored HDR settings");
    await page.waitForFunction(() => window.defconBoard.engine.info.hdrActive === false, null, { timeout: 60000, polling: 100 });
    // restore defaults: on again
    await page.keyboard.press("s");
    assert.equal(await page.getByRole("switch", { name: "HDR" }).isChecked(), false);
    await page.getByRole("button", { name: "Restore defaults" }).click();
    s = await state(p);
    assert.deepEqual([s.settings.hdr, s.settings.headroom], [true, 2]);
    assert.equal(await page.getByRole("switch", { name: "HDR" }).isChecked(), true);
    await page.waitForFunction(() => window.defconBoard.engine.info.hdrActive === true, null, { timeout: 60000, polling: 100 });
    await assertClean(p);
    c.numbers({ toneMapping: start.toneMapping, stripLevels: strip.levels.length });
  } finally {
    await closePage(p);
  }
});

await test("as shipped (automatic backend): T6 once more on the page without overrides", async (c) => {
  if (SKIP_AUTO) {
    c.skip("DEFCON_UI_SKIP_AUTO=1");
    return;
  }
  const t0 = Date.now();
  const p = await openPage({ query: "" });
  try {
    const page = p.page;
    const numbers = { engineAfterMs: Date.now() - t0 };
    const gpu = await page.evaluate(() => {
      const i = window.defconBoard.engine.info;
      return { backend: i.backend, why: String(i.backendReason || ""), adapter: JSON.stringify(i.adapter || {}) };
    });
    // A software rasteriser needs longer than a frame for a picture of this engine; what cannot be checked
    // there in reasonable time is said below, case by case, and is asserted on any hardware adapter.
    const software = /swiftshader|llvmpipe|softpipe|software|basic render/i.test(`${gpu.why} ${gpu.adapter}`);
    numbers.backend = `${gpu.backend}${software ? " (software adapter)" : ""}`;
    let s = await state(p);
    assert.equal(s.view.level, 3);

    // ---- the T6 list, while the plate is still on its way (the board can be operated from the start)
    // click on a level region changes the level
    const to = LEVELS.find((n) => n !== 3) || 1;
    if (LEVELS.length >= 2) {
      const r = await page.evaluate((id) => window.__uiTest.region(id), `level.${to}`);
      assert.equal(r.hit, `level.${to}`);
      assert.ok(Math.hypot(r.x - r.engineX, r.y - r.engineY) < 1.5);
      await page.mouse.click(r.x, r.y);
      await waitLevel(p, to);
    } else {
      await page.keyboard.press(String(to));
    }
    s = await state(p);
    assert.equal(s.stored.countdown.level, to);
    assert.match(s.aria, new RegExp(`^DEFCON status board at level ${to}\\.`));
    // keyboard shortcuts
    await page.keyboard.press("Space");
    assert.equal((await state(p)).view.running, false);
    await page.keyboard.press("Space");
    assert.equal((await state(p)).view.running, true);
    await page.keyboard.press("s");
    assert.equal((await state(p)).sheetOpen, true);
    const exposure = page.getByRole("slider", { name: "Exposure" });
    await exposure.focus();
    for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Escape");
    s = await state(p);
    assert.equal(s.sheetOpen, false);
    assert.equal(s.stored.settings.exposureEV, 0.15);
    const other = LEVELS.find((n) => n !== to && n !== 3) || 5;
    await page.keyboard.press(String(other));
    await waitLevel(p, other);
    const targetMs = (await state(p)).snapshot.targetEpochMs;
    await assertClean(p);
    // settings persist across reload
    await page.reload();
    await waitEngine(p);
    s = await state(p);
    assert.equal(s.view.level, other, "level after reload");
    assert.equal(s.settings.exposureEV, 0.15, "exposure after reload");
    if (s.display) assert.equal(s.display.exposureEV, 0.15);
    assert.equal(s.snapshot.targetEpochMs, targetMs, "countdown target after reload");
    await assertClean(p);

    // ---- the picture: needs the complete tier
    const l0 = Date.now();
    let loaded = true;
    try {
      await waitLoaded(p, page, AUTO_BUDGET_S * 1000);
    } catch {
      loaded = false;
    }
    if (!loaded) {
      const percent = await page.evaluate(() => {
        const l = window.defconBoard.engine.info.loading;
        return l ? Math.floor(l.fraction * 100) : -1;
      });
      assert.ok(software, `the ${TEST_TIER} tier was not complete after ${AUTO_BUDGET_S} s on a hardware adapter (${percent}% loaded)`);
      c.note(
        `NOT VERIFIED on the automatic backend: the picture after a reload, a click changing the picture, the timing of the seconds. ` +
          `${gpu.backend} runs on a software adapter on this machine and the ${TEST_TIER} tier was ${percent}% loaded after ${AUTO_BUDGET_S} s. The WebGL2 cases above check the same things.`,
      );
      await assertClean(p);
      c.numbers({ ...numbers, tierComplete: 0, loadedPercent: percent, notVerified: "picture+seconds" });
      return;
    }
    numbers.loadAfterReloadMs = Date.now() - l0;
    await waitSettled(p, page, 120000).catch(() => {});
    const lit = await page.evaluate(() => window.__uiTest.levelMeans());
    for (const n of LEVELS) if (n !== other) assert.ok(lit[`level.${other}`] > lit[`level.${n}`], `level.${other} is not the brightest number panel (${JSON.stringify(lit)})`);
    const back = LEVELS.find((n) => n !== other);
    const r = await page.evaluate((id) => window.__uiTest.region(id), `level.${back}`);
    await page.mouse.click(r.x, r.y);
    await waitLevel(p, back);
    await waitSettled(p, page, 120000);
    const lit2 = await page.evaluate(() => window.__uiTest.levelMeans());
    numbers.litRatio = Number((lit2[`level.${back}`] / lit[`level.${back}`]).toFixed(2));
    numbers.outRatio = Number((lit[`level.${other}`] / lit2[`level.${other}`]).toFixed(2));
    assert.ok(numbers.litRatio > 1.5 && numbers.outRatio > 1.5, `the click did not change the picture (${JSON.stringify(lit)} -> ${JSON.stringify(lit2)})`);

    // ---- the seconds, at rest
    const frameMs = await page.evaluate(
      () =>
        new Promise((resolve) => {
          const ts = [];
          const f = (x) => {
            ts.push(x);
            if (ts.length < 30) requestAnimationFrame(f);
            else {
              const d = ts.slice(1).map((v, i) => v - ts[i]).sort((a, z) => a - z);
              resolve(d[Math.floor(d.length / 2)]);
            }
          };
          requestAnimationFrame(f);
        }),
    );
    const before = await page.evaluate(() => ({ now: Date.now(), watchdogs: window.defconBoard.loop.stats.watchdogs }));
    await page.waitForTimeout(8000);
    const after = await page.evaluate(() => ({ ticks: window.defconBoard.ticks(), watchdogs: window.defconBoard.loop.stats.watchdogs }));
    const ticks = after.ticks.filter((x) => x.due > before.now);
    const late = ticks.map((x) => x.lateMs);
    const unserved = after.watchdogs - before.watchdogs;
    numbers.frameMs = frameMs;
    numbers.seconds = ticks.length;
    numbers.medianLateMs = median(late);
    numbers.maxLateMs = Math.max(...late);
    numbers.framesNotServedInTime = unserved;
    assert.ok(ticks.length >= 6, `${ticks.length} seconds in eight`);
    const onTime = median(late) <= frameMs + 2 && frameMs < 60;
    if (!onTime && software) {
      numbers.notVerified = "seconds";
      c.note(
        `NOT VERIFIED on the automatic backend: the second changing within one frame. ${gpu.backend} on the software adapter of this machine serves a frame every ${frameMs.toFixed(0)} ms ` +
          `(${unserved} of ${ticks.length} second changes were stepped by the watchdog timer instead of a frame; median lateness of the step ${median(late)} ms). The WebGL2 case above checks it.`,
      );
    } else {
      assert.ok(onTime, `median lateness of a second ${median(late)} ms, one frame is ${frameMs.toFixed(2)} ms (${late.join(" ")})`);
    }
    await assertClean(p);
    c.numbers({ ...numbers, tierComplete: 1 });
  } finally {
    await closePage(p);
  }
});

// -----------------------------------------------------------------------------------------------------------

try {
  if (main) {
    const warnings = main.warnings.length;
    if (warnings) console.log(`# console warnings on the main page (not errors): ${warnings}, e.g. ${JSON.stringify(main.warnings[0]).slice(0, 160)}`);
  }
  await closePage(main);
} finally {
  await b.close();
}
await t.done();
