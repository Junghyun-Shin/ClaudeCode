// Unit tests of the engine's pure modules and of the two tools, under Node (no browser): draw plan and draw
// order, viewport fit, plate index / manifest validation, tier choice, resampling filter choice, glare plan,
// half floats, the static server and the test runner's TAP parser.

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

import { suite } from "./lib/harness.mjs";
import { CACHE_DIR, PLATES_DIR, ensureDir, readIndex, readManifest, TEST_TIER } from "./lib/paths.mjs";
import { BATCH, buildItems, buildPlan } from "../src/engine/plan.js";
import { BICUBIC_ABOVE_SCALE, MAX_FILTER_RADIUS, orderOps, presentFilter } from "../src/engine/backend-common.js";
import { canvasToPlate, edgeBandThickness, fitView, plateToCanvas, uncovered } from "../src/engine/viewport.js";
import { JSON_STALL_MS, chooseTier, coverScale, fetchJson, isTransientLoadError, loadClass, memoryBudgetBytes, validateIndex, validateManifest } from "../src/engine/manifest.js";
import {
  GLARE_MAX_KERNELS,
  GLARE_MAX_RADIUS,
  displayTransformCpu,
  gaussianWeights,
  invert3x3,
  makeOutset,
  planGlare,
  resolveDisplay,
  srgbOetf,
} from "../src/engine/display-params.js";
import { HALF_MAX, buildLog16HalfLut, decodeLog16, fromHalf, halfToFloatTable, toHalf } from "../src/engine/half.js";
import { MIME, mergeHeaders, parseRange, startServer } from "../tools/serve.mjs";
import { parseTap, suiteName } from "../tools/run_tests.mjs";

const t = suite("Engine units and tools");
const URL0 = "http://127.0.0.1:1/plates/";

await t.test("draw plan: every tile exactly once, batches of one rect, groups of one geometry", (c) => {
  const tile = (rect, size) => ({ rect, size, scaled: size[0] !== rect[2] || size[1] !== rect[3] });
  const tiles = [];
  for (let i = 0; i < 40; i++) tiles.push(tile([0, 0, 64, 32], [64, 32])); // 40 full-plate 1:1 -> 3 batches
  for (let i = 0; i < 5; i++) tiles.push(tile([8, 4, 16, 8], [16, 8])); // one batch
  for (let i = 0; i < 18; i++) tiles.push(tile([0, 0, 64, 32], [16, 8])); // one group, two batches
  tiles.push(tile([0, 0, 64, 32], [32, 16])); // single
  tiles.push(tile([4, 4, 20, 10], [7, 3])); // single
  const plan = buildPlan(tiles);
  assert.deepEqual(plan.direct.map((d) => d.tiles.length), [16, 16, 8, 5]);
  assert.deepEqual(plan.groups.map((g) => [g.tiles.length, g.batches.map((b) => b.length)]), [[18, [16, 2]]]);
  assert.deepEqual(plan.singles.map((s) => s.tile), [63, 64]);
  assert.deepEqual(plan.scratch, [16, 8]);
  // the draws both backends make from the plan: direct batches, the group (two batches into the scratch
  // target and one stretch of their sum), the singles
  const built = buildItems(plan, 64, 32);
  const kind = (it) => (it.type === "batch" ? `batch:${it.target}` : it.tile < 0 ? "stretch:scratch" : `stretch:${it.tile}`);
  assert.deepEqual(built.items.map(kind), [
    "batch:acc", "batch:acc", "batch:acc", "batch:acc",
    "batch:scratch", "batch:scratch", "stretch:scratch",
    "stretch:63", "stretch:64",
  ]);
  assert.deepEqual(built.items.filter((it) => it.target === "scratch").map((it) => [it.rect, it.tsize]), [[[0, 0, 16, 8], [16, 8]], [[0, 0, 16, 8], [16, 8]]]);
  assert.deepEqual(built.items.filter((it) => it.target !== "scratch").map((it) => it.tsize), new Array(7).fill([64, 32]), "everything else is drawn into the plate");
  assert.deepEqual(built.groups.map((g) => [g.members.map(kind), kind(g.stretch), g.active]), [[["batch:scratch", "batch:scratch"], "stretch:scratch", false]]);
  assert.ok(built.groups[0].members.every((m) => built.items.includes(m)) && built.items.includes(built.groups[0].stretch), "groups refer to the items themselves");
  // one entry per draw into the accumulation target; a group counts once
  assert.deepEqual(built.ops.map((op) => (op.group ? "group" : kind(op.item))), ["batch:acc", "batch:acc", "batch:acc", "batch:acc", "stretch:63", "stretch:64", "group"]);
  assert.equal(built.ops[6].item, built.groups[0].stretch);
  assert.deepEqual(buildItems(buildPlan([]), 8, 8), { items: [], groups: [], ops: [] });
  // on the installed plate
  const man = validateManifest(readManifest(), `${URL0}${TEST_TIER}/manifest.json`);
  const p = buildPlan(man.tiles);
  const seen = new Uint8Array(man.tiles.length);
  for (const d of p.direct) {
    assert.ok(d.tiles.length <= BATCH);
    for (const i of d.tiles) {
      seen[i]++;
      assert.deepEqual(man.tiles[i].rect, d.rect);
      assert.equal(man.tiles[i].scaled, false);
    }
  }
  for (const g of p.groups) {
    assert.ok(g.tiles.length >= 2);
    assert.deepEqual(g.batches.flat(), g.tiles);
    for (const i of g.tiles) {
      seen[i]++;
      assert.deepEqual([man.tiles[i].rect, man.tiles[i].size], [g.rect, g.size]);
    }
    assert.ok(g.size[0] <= p.scratch[0] && g.size[1] <= p.scratch[1]);
  }
  for (const s of p.singles) seen[s.tile]++;
  assert.ok(seen.every((n) => n === 1), "a tile is drawn twice or not at all");
  const draws = p.direct.length + p.groups.reduce((n, g) => n + g.batches.length + 1, 0) + p.singles.length;
  const b = buildItems(p, man.width, man.height);
  assert.equal(b.items.length, draws);
  assert.equal(b.ops.length, p.direct.length + p.singles.length + p.groups.length);
  const drawn = new Uint8Array(man.tiles.length);
  for (const it of b.items) for (const i of it.type === "batch" ? it.tiles : it.tile >= 0 ? [it.tile] : []) drawn[i]++;
  assert.ok(drawn.every((n) => n === 1), "a tile is in two draws or in none");
  c.numbers({ tiles: man.tiles.length, directBatches: p.direct.length, groups: p.groups.length, singles: p.singles.length, scratch: p.scratch.join("x"), drawsWithEverythingLit: draws });
  assert.equal(buildPlan([]).scratch.join(), "0,0");
});

await t.test("draw order: stretched first, then 1:1 by area, the dominant light last", () => {
  const mk = (type, rect, tiles, extra = {}) => ({ item: { type, rect, tiles, active: true, ...extra }, group: null, area: 0, bound: 0 });
  const plate = {
    tiles: [{ vmax: 0.3 }, { vmax: 6 }, { vmax: 6 }, { vmax: 0.01 }, { vmax: 0.02 }, { vmax: 2 }],
    ops: [
      mk("batch", [0, 0, 100, 50], [0]), // room, full plate
      mk("batch", [10, 10, 20, 20], [1, 2]), // LEDs, cropped
      { item: { type: "stretch", rect: [0, 0, 100, 50], active: true }, group: { members: [{ active: true, tiles: [3, 4] }] }, area: 0, bound: 0 },
      mk("batch", [30, 10, 40, 20], [5]), // sign, cropped, larger
      { item: { type: "stretch", rect: [5, 5, 30, 30], tile: 4, active: true }, group: null, area: 0, bound: 0 },
      mk("batch", [0, 0, 10, 10], [1], { active: false }),
    ],
  };
  const w = new Float32Array(24);
  for (let i = 0; i < 6; i++) w.set([1, 1, 1, 1], 4 * i);
  const order = orderOps(plate, w).map((op) => plate.ops.indexOf(op));
  // stretches by bound (0.02 before 0.03), then areas 400, 800, 5000; the inactive op is left out
  assert.deepEqual(order, [4, 2, 1, 3, 0]);
  // weights change the bounds: a dark group goes first, an unlit tile counts nothing
  w.set([0, 0, 0, 0], 12);
  w.set([0.1, 0.1, 0.1, 1], 16);
  assert.deepEqual(orderOps(plate, w).map((op) => plate.ops.indexOf(op)).slice(0, 2), [2, 4]);
  // negative weights count by magnitude
  w.set([-5, 0, 0, 1], 16);
  assert.ok(plate.ops[4].bound < 0.11);
  orderOps(plate, w);
  assert.ok(Math.abs(plate.ops[4].bound - 0.1) < 1e-6);
});

await t.test("viewport fit: safe rect fully visible and centred, coordinates round-trip", (c) => {
  const plate = { width: 1920, height: 1200, safe: [308.8, 186.4, 1302.4, 825.6] };
  let n = 0;
  for (const [cw, ch] of [[1920, 1080], [390, 844], [844, 390], [3840, 2160], [1, 1], [5000, 300], [1302, 826]]) {
    const v = fitView(plate, cw, ch);
    const [sx, sy, sw, sh] = plate.safe;
    assert.ok(Math.abs(v.scale - Math.min(cw / sw, ch / sh)) < 1e-12);
    const a = plateToCanvas(v, sx, sy);
    const b = plateToCanvas(v, sx + sw, sy + sh);
    assert.ok(a[0] >= -1e-9 && a[1] >= -1e-9 && b[0] <= cw + 1e-9 && b[1] <= ch + 1e-9, `safe rect not visible on ${cw} x ${ch}`);
    assert.ok(Math.abs(a[0] + b[0] - cw) < 1e-9 && Math.abs(a[1] + b[1] - ch) < 1e-9, "safe rect not centred");
    // one axis is filled exactly
    assert.ok(Math.abs(b[0] - a[0] - cw) < 1e-9 || Math.abs(b[1] - a[1] - ch) < 1e-9);
    for (const [px, py] of [[0, 0], [123.25, 77.5], [1920, 1200], [-40, 9000]]) {
      const q = plateToCanvas(v, px, py);
      const back = canvasToPlate(v, q[0], q[1]);
      assert.ok(Math.abs(back[0] - px) < 1e-7 && Math.abs(back[1] - py) < 1e-7);
      n++;
    }
    const u = uncovered(v, plate, cw, ch);
    assert.equal(u.left, v.ox > 1e-6);
    assert.equal(u.bottom, v.oy + plate.height * v.scale < ch - 1e-6);
    assert.equal(u.any, u.left || u.right || u.top || u.bottom);
  }
  // a tall phone shows the fill above and below, a wide strip left and right
  assert.deepEqual(Object.entries(uncovered(fitView(plate, 390, 844), plate, 390, 844)).filter(([, x]) => x).map(([k]) => k), ["top", "bottom", "any"]);
  assert.deepEqual(Object.entries(uncovered(fitView(plate, 5000, 300), plate, 5000, 300)).filter(([, x]) => x).map(([k]) => k), ["left", "right", "any"]);
  // native: one plate pixel per device pixel on whole pixels
  assert.deepEqual(fitView(plate, 1921, 1201, "native"), { scale: 1, ox: 1, oy: 1 });
  assert.deepEqual(fitView(plate, 1000, 700, "native"), { scale: 1, ox: -460, oy: -250 });
  assert.deepEqual([edgeBandThickness(1920, 1200), edgeBandThickness(96, 60), edgeBandThickness(10, 10)], [24, 2, 2]);
  c.numbers({ roundTrips: n });
});

await t.test("resampling filter: tent of radius 1/scale when minifying, bilinear to 1.5, bicubic above", () => {
  assert.deepEqual(presentFilter(1), { radius: 1, mode: 0 });
  assert.deepEqual(presentFilter(0.5), { radius: 2, mode: 0 });
  assert.deepEqual(presentFilter(0.25), { radius: 4, mode: 0 });
  assert.deepEqual(presentFilter(1.2), { radius: 1, mode: 0 });
  assert.deepEqual(presentFilter(BICUBIC_ABOVE_SCALE), { radius: 1, mode: 0 });
  assert.deepEqual(presentFilter(BICUBIC_ABOVE_SCALE + 1e-6), { radius: 2, mode: 1 });
  assert.deepEqual(presentFilter(8), { radius: 2, mode: 1 });
  assert.equal(presentFilter(0.001).radius, MAX_FILTER_RADIUS);
  // spec section 5: plain bilinear only between 0.75 and 1.5
  for (let s = 0.05; s < 0.75; s += 0.05) assert.ok(presentFilter(s).radius > 1.3, `scale ${s} would be plain bilinear`);
  for (let s = 1.51; s < 6; s += 0.25) assert.equal(presentFilter(s).mode, 1);
});

await t.test("plate index validation", () => {
  const good = { format: "emitter-basis-index/1", tiers: [{ tier: "2k", path: "2k/manifest.json", width: 1920, height: 1200, bytes: 9 }, { tier: "1k", path: "1k/manifest.json", width: 960, height: 600 }] };
  const idx = validateIndex(good, `${URL0}index.json`);
  assert.deepEqual(idx.tiers.map((x) => x.tier), ["1k", "2k"], "sorted from small to large");
  assert.equal(idx.tiers[0].url, `${URL0}1k/manifest.json`);
  assert.equal(idx.tiers[0].bytes, 0);
  const installed = validateIndex(readIndex(), `${URL0}index.json`);
  assert.ok(installed.tiers.length >= 1);
  const bad = [
    [null, /not an object/],
    [{ ...good, format: "emitter-basis/1" }, /unsupported format/],
    [{ ...good, tiers: [] }, /no tiers/],
    [{ ...good, tiers: [good.tiers[0], good.tiers[0]] }, /duplicate tier/],
    [{ ...good, tiers: [{ ...good.tiers[0], width: 0 }] }, /bad size/],
    [{ ...good, tiers: [{ ...good.tiers[0], width: 12.5 }] }, /bad size/],
    [{ ...good, tiers: [{ ...good.tiers[0], tier: "" }] }, /no name/],
    [{ ...good, tiers: [{ ...good.tiers[0], path: "https://elsewhere.example/m.json" }] }, /another origin/],
    [{ ...good, tiers: [{ ...good.tiers[0], path: 7 }] }, /path/],
  ];
  for (const [obj, pattern] of bad) assert.throws(() => validateIndex(obj, `${URL0}index.json`), pattern);
});

await t.test("manifest validation", (c) => {
  const raw = readManifest();
  const url = `${URL0}${TEST_TIER}/manifest.json`;
  const m = validateManifest(raw, url);
  assert.equal(m.tiles.length, raw.emitters.reduce((n, e) => n + e.tiles.length, 0));
  assert.equal(m.bytes, raw.emitters.reduce((n, e) => n + e.tiles.reduce((k, x) => k + x.bytes, 0), 0));
  m.tiles.forEach((x, i) => {
    assert.equal(x.index, i);
    assert.equal(m.emitters[x.emitter].id, x.id);
    assert.ok(x.url.startsWith(`${URL0}${TEST_TIER}/`));
    assert.equal(x.scaled, x.size[0] !== x.rect[2] || x.size[1] !== x.rect[3]);
  });
  m.emitters.forEach((e) => e.tileIndices.forEach((i) => assert.equal(m.tiles[i].id, e.id)));
  // optional parts have defaults
  const bare = validateManifest({ format: raw.format, width: 8, height: 4, codec: raw.codec, emitters: [{ id: "a", tiles: [] }] }, url);
  assert.deepEqual([bare.safe_rect, bare.regions, bare.defaults, bare.display, bare.tiles.length], [[0, 0, 8, 4], {}, {}, {}, 0]);
  // everything that must be refused
  const clone = () => JSON.parse(JSON.stringify(raw));
  const firstTile = (o) => o.emitters.find((e) => e.tiles.length).tiles[0];
  const mutations = [
    ["format", (o) => { o.format = "emitter-basis/2"; }, /unsupported format/],
    ["width", (o) => { o.width = -1; }, /width/],
    ["colorspace", (o) => { o.colorspace = "srgb"; }, /colorspace/],
    ["codec name", (o) => { o.codec.name = "pq"; }, /codec/],
    ["codec eps", (o) => { o.codec.eps = 0; }, /codec/],
    ["no emitters", (o) => { o.emitters = []; }, /no emitters/],
    ["duplicate id", (o) => { o.emitters[1].id = o.emitters[0].id; }, /duplicate emitter id/],
    ["missing tiles", (o) => { delete o.emitters[0].tiles; }, /missing tiles/],
    ["rect not integer", (o) => { firstTile(o).rect[0] = 0.5; }, /integers/],
    ["rect empty", (o) => { firstTile(o).rect[2] = 0; }, /empty rectangle/],
    ["rect beyond the right edge", (o) => { firstTile(o).rect[0] = o.width - 1; }, /outside the/],
    ["rect above the plate", (o) => { firstTile(o).rect[1] = -1; }, /outside the/],
    ["size", (o) => { firstTile(o).size = [0, 4]; }, /bad size/],
    ["vmax", (o) => { firstTile(o).vmax = -1; }, /bad vmax/],
    ["vmax NaN", (o) => { firstTile(o).vmax = null; }, /bad vmax/],
    ["checksum", (o) => { firstTile(o).sum = 2 ** 32; }, /bad checksum/],
    ["file missing", (o) => { delete firstTile(o).file; }, /missing file/],
    ["file elsewhere", (o) => { firstTile(o).file = "//evil.example/x.png"; }, /another origin/],
    ["safe rect", (o) => { o.safe_rect = [0, 0, o.width + 40, o.height]; }, /safe_rect/],
    ["safe rect shape", (o) => { o.safe_rect = [0, 0, 10]; }, /safe_rect/],
    ["region", (o) => { o.regions = { x: [0, 0, "a", 1] }; }, /region "x"/],
  ];
  for (const [name, mutate, pattern] of mutations) {
    const o = clone();
    mutate(o);
    assert.throws(() => validateManifest(o, url), pattern, name);
  }
  // defaults: only numbers and RGB triples survive
  const o = clone();
  o.defaults = { a: 1, b: [1, 2, 3], c: "x", d: [1, 2], e: null };
  assert.deepEqual(validateManifest(o, url).defaults, { a: 1, b: [1, 2, 3] });
  c.numbers({ emitters: m.emitters.length, tiles: m.tiles.length, refused: mutations.length });
});

await t.test("load order classes", () => {
  assert.deepEqual(
    [
      loadClass({ id: "room.key", kind: "room" }, false),
      loadClass({ id: "room.fill" }, true),
      loadClass({ id: "sign", kind: "sign" }, false),
      loadClass({ id: "level.3", kind: "level" }, false),
      loadClass({ id: "led.2.a", kind: "led" }, true),
      loadClass({ id: "led.2.a", kind: "led" }, false),
      loadClass({ id: "lamp.power", kind: "lamp" }, true),
      loadClass({ id: "lamp.power", kind: "lamp" }, false),
      loadClass({ id: "label", kind: "label" }, true),
      loadClass({ id: "label" }, false),
    ],
    [0, 0, 1, 2, 3, 4, 3, 4, 0, 0],
  );
});

await t.test("tier choice: canvas size, memory budget, GPU limit, explicit setting", (c) => {
  const tiers = [
    { tier: "1k", width: 960, height: 600 },
    { tier: "2k", width: 1920, height: 1200 },
    { tier: "4k", width: 3840, height: 2400 },
  ];
  const safeFraction = [0.68, 0.69];
  const base = { request: "auto", safeFraction, estimateBytes: (x) => x.width * x.height * 100, budgetBytes: Infinity, maxTextureSize: 8192 };
  const pick = (o) => chooseTier(tiers, { ...base, ...o });
  // the smallest tier whose plate pixels are at least the device pixels they cover
  assert.equal(pick({ canvasW: 640, canvasH: 400 }).tier.tier, "1k");
  assert.equal(pick({ canvasW: 652, canvasH: 414 }).tier.tier, "1k");
  assert.equal(pick({ canvasW: 660, canvasH: 420 }).tier.tier, "2k");
  assert.equal(pick({ canvasW: 1280, canvasH: 720 }).tier.tier, "2k");
  assert.equal(pick({ canvasW: 1920, canvasH: 1080 }).tier.tier, "4k");
  assert.equal(pick({ canvasW: 390, canvasH: 844 }).tier.tier, "1k"); // portrait phone: the width decides
  const huge = pick({ canvasW: 7680, canvasH: 4320 });
  assert.equal(huge.tier.tier, "4k");
  assert.match(huge.reason, /largest tier/);
  for (const [cw, ch] of [[640, 400], [1280, 720], [1920, 1080]]) {
    const r = pick({ canvasW: cw, canvasH: ch });
    assert.ok(coverScale(r.tier, cw, ch, safeFraction) <= 1.0001, "the chosen tier would be magnified");
    assert.match(r.reason, /^auto: canvas/);
  }
  // memory budget
  const tight = pick({ canvasW: 1920, canvasH: 1080, budgetBytes: 1920 * 1200 * 100 });
  assert.equal(tight.tier.tier, "2k");
  assert.match(tight.reason, /GPU memory/);
  assert.equal(pick({ canvasW: 1920, canvasH: 1080, budgetBytes: 1 }).tier.tier, "1k", "the smallest tier is always possible");
  // GPU texture limit
  const small = pick({ canvasW: 1920, canvasH: 1080, maxTextureSize: 2048 });
  assert.equal(small.tier.tier, "2k");
  assert.match(small.reason, /texture limit 2048/);
  assert.throws(() => pick({ canvasW: 100, canvasH: 100, maxTextureSize: 512 }), /No plate tier fits this GPU/);
  // explicit setting
  assert.deepEqual([pick({ request: "4k", canvasW: 100, canvasH: 100 }).tier.tier, pick({ request: "1k", canvasW: 9000, canvasH: 9000 }).tier.tier], ["4k", "1k"]);
  const over = pick({ request: "4k", canvasW: 100, canvasH: 100, maxTextureSize: 2048 });
  assert.equal(over.tier.tier, "2k");
  assert.match(over.reason, /exceeds the GPU texture limit/);
  assert.match(pick({ request: "8k", canvasW: 100, canvasH: 100 }).reason, /not a tier of this plate/);
  // budget table
  const MB = 1048576;
  assert.deepEqual(
    [
      memoryBudgetBytes({ deviceMemory: 8 }),
      memoryBudgetBytes({ deviceMemory: 4 }),
      memoryBudgetBytes({ deviceMemory: 2 }),
      memoryBudgetBytes({ deviceMemory: 0.5 }),
      memoryBudgetBytes({}),
      memoryBudgetBytes({ mobile: true }),
      memoryBudgetBytes({ overrideMB: 3, deviceMemory: 8 }),
    ].map((b) => b / MB),
    [2048, 768, 320, 160, 1024, 512, 3],
  );
  c.numbers({ cases: 20 });
});

await t.test("glare plan: scipy taps at full resolution, pyramid for wide kernels, at most four kernels", (c) => {
  // scipy.ndimage.gaussian_filter: radius int(4 sigma + 0.5), weights exp(-k^2 / 2 sigma^2), normalized
  for (const sigma of [0.4, 0.5, 1, 1.7, 2.9]) {
    const g = gaussianWeights(sigma);
    assert.equal(g.radius, Math.floor(4 * sigma + 0.5));
    const sum = g.weights.reduce((s, w, k) => s + (k ? 2 * w : w), 0);
    assert.ok(Math.abs(sum - 1) < 1e-12);
    assert.ok(Math.abs(g.weights[1] / g.weights[0] - Math.exp(-0.5 / (sigma * sigma))) < 1e-12);
  }
  assert.equal(gaussianWeights(50).radius, GLARE_MAX_RADIUS);
  const numbers = {};
  for (const W of [960, 1920, 3840]) {
    const H = (W * 5) / 8;
    const plan = planGlare([[2, 0.05], [12, 0.03], [80, 0.02]], W, H);
    assert.ok(Math.abs(plan.direct - 0.9) < 1e-12);
    assert.equal(plan.dropped, 0);
    for (const k of plan.kernels) {
      assert.ok(k.radius <= GLARE_MAX_RADIUS && k.weights.length === k.radius + 1);
      // the three stages of the pyramid add up to the requested variance (when the remainder is not clamped)
      if (k.level > 0 && k.sigmaLevel > 0.5) {
        const total = Math.sqrt(4 ** k.level * (k.sigmaLevel ** 2 + (1 - 4 ** -k.level) / 4 + 1 / 3));
        assert.ok(Math.abs(total - k.sigma) < 1e-9, `level ${k.level}: sigma ${total} instead of ${k.sigma}`);
        assert.ok(k.sigmaLevel * 4 <= GLARE_MAX_RADIUS + 0.5, "the kernel at its level is truncated before 4 sigma");
      }
      if (k.level === 0) assert.deepEqual([k.width, k.height, k.pad], [W, H, 0]);
      else assert.deepEqual([k.width, k.height], [Math.ceil(W / 2 ** k.level) + 4, Math.ceil(H / 2 ** k.level) + 4]);
    }
    assert.deepEqual(plan.levels.map((l) => l.level), Array.from({ length: Math.max(...plan.kernels.map((k) => k.level)) }, (_, i) => i + 1));
    numbers[`w${W}`] = plan.kernels.map((k) => `L${k.level}r${k.radius}`).join(",");
  }
  // more kernels than the GPU pass takes: the rest stays in the direct term (energy is conserved)
  const many = planGlare([[2, 0.01], [4, 0.01], [8, 0.01], [16, 0.01], [32, 0.01], [64, 0.01]], 1920, 1200);
  assert.deepEqual([many.kernels.length, many.dropped], [GLARE_MAX_KERNELS, 2]);
  assert.ok(Math.abs(many.direct - 0.96) < 1e-12);
  // degenerate input
  assert.deepEqual([planGlare([], 960, 600).kernels.length, planGlare([[5, 0]], 960, 600).kernels.length, planGlare([[0, 0.1]], 960, 600).kernels.length], [0, 0, 0]);
  assert.equal(planGlare([[0, 0.1]], 960, 600).direct, 1);
  assert.notEqual(planGlare([[2, 0.05]], 960, 600).signature, planGlare([[2, 0.05]], 1920, 1200).signature);
  c.numbers(numbers);
});

await t.test("display parameters: defaults, derived outset, rejected values, CPU transform", () => {
  const p = resolveDisplay({}, {});
  assert.equal(p.inset.length, 9);
  // outset = inverse of the inset at strength 1, identity at strength 0
  const inv = invert3x3(p.inset);
  const out1 = makeOutset(p.inset, 1);
  const out0 = makeOutset(p.inset, 0);
  for (let i = 0; i < 9; i++) {
    assert.ok(Math.abs(out1[i] - inv[i]) < 1e-12);
    assert.ok(Math.abs(out0[i] - (i % 4 === 0 ? 1 : 0)) < 1e-12);
  }
  const id = [0, 1, 2].flatMap((r) => [0, 1, 2].map((cc) => p.inset[3 * r] * inv[cc] + p.inset[3 * r + 1] * inv[3 + cc] + p.inset[3 * r + 2] * inv[6 + cc]));
  id.forEach((v, i) => assert.ok(Math.abs(v - (i % 4 === 0 ? 1 : 0)) < 1e-12));
  assert.deepEqual(resolveDisplay({ exposure: 2 }, { exposure: 3 }).exposure, 3);
  assert.deepEqual(resolveDisplay({ glare: [[2, 0.1]] }, {}).glare, [[2, 0.1]]);
  for (const bad of [{ pivot: 0 }, { shoulder: -1 }, { contrast: 0 }, { exposure: -1 }, { exposure: NaN }, { inset: [1, 2, 3] }, { glare: [[1]] }, { outset: "x" }, { outset_strength: "a" }]) {
    assert.throws(() => resolveDisplay({}, bad), undefined, JSON.stringify(bad));
  }
  // the transform: black stays black, output never exceeds the peak, grey stays grey, more light is never darker
  for (const [display, peak] of [["srgb", 1], ["p3", 1], ["p3", 4]]) {
    const ramp = new Float32Array(3 * 64);
    for (let i = 0; i < 64; i++) ramp.fill(i === 0 ? 0 : 2 ** (i / 4 - 8), 3 * i, 3 * i + 3);
    const out = displayTransformCpu(ramp, p, display, peak);
    assert.deepEqual([out[0], out[1], out[2]], [0, 0, 0]);
    for (let i = 1; i < 64; i++) {
      assert.ok(out[3 * i] >= out[3 * i - 3] && out[3 * i] <= peak + 1e-9);
      assert.ok(Math.abs(out[3 * i] - out[3 * i + 1]) < 1e-6 && Math.abs(out[3 * i] - out[3 * i + 2]) < 1e-6, "grey is not neutral");
    }
    assert.ok(out[3 * 63] > 0.99 * peak, "a very bright grey does not reach the peak");
    const wild = displayTransformCpu(new Float32Array([1e30, 0, 0, 0, 500, -3, 1e-9, 1e-9, 70000]), p, display, peak);
    assert.ok(wild.every((v) => Number.isFinite(v) && v >= 0 && v <= peak + 1e-9), `out of range: ${Array.from(wild)}`);
  }
  assert.ok(Math.abs(srgbOetf(0.18) - 0.46135612950044164) < 1e-12);
  assert.ok(Math.abs(srgbOetf(0.002) - 0.02584) < 1e-12);
});

await t.test("half floats: round trip of every code, rounding, no infinities from the log16 table", (c) => {
  const table = halfToFloatTable();
  let checked = 0;
  for (let h = 0; h < 65536; h++) {
    const v = fromHalf(h);
    assert.ok(Object.is(table[h], Math.fround(v)) || (Number.isNaN(v) && Number.isNaN(table[h])));
    if (Number.isNaN(v)) continue;
    assert.equal(toHalf(v), h === 0x8000 ? toHalf(-0) : h, `code ${h}`);
    checked++;
  }
  // round to nearest, ties to even
  const ulp = 2 ** -10;
  assert.equal(toHalf(1 + ulp / 2), toHalf(1)); // tie -> even mantissa
  assert.equal(toHalf(1 + ulp * 1.5), toHalf(1 + 2 * ulp)); // tie -> even mantissa (up)
  assert.equal(toHalf(1 + ulp * 0.51), toHalf(1 + ulp));
  assert.equal(fromHalf(toHalf(65504)), 65504);
  assert.equal(fromHalf(toHalf(1e9)), Infinity);
  assert.equal(fromHalf(toHalf(2 ** -24)), 2 ** -24); // smallest subnormal
  assert.equal(fromHalf(toHalf(2 ** -26)), 0);
  // the decode table: monotonic, exact ends, clamped to the largest finite half
  const eps = 2 ** -12;
  for (const vmax of [0, 1e-6, 0.3, 6.18, 1000, 1e6]) {
    const lut = buildLog16HalfLut(vmax, eps);
    assert.equal(lut.length, 65536);
    assert.equal(lut[0], 0);
    let prev = 0;
    for (let i = 0; i < 65536; i += 257) {
      const v = fromHalf(lut[i]);
      assert.ok(Number.isFinite(v) && v >= prev, `vmax ${vmax}: not monotonic / not finite at ${i}`);
      prev = v;
    }
    const top = fromHalf(lut[65535]);
    assert.ok(top <= HALF_MAX);
    // half floats keep 11 significant bits, and nothing finer than half of 2^-24 near zero (subnormals)
    if (vmax <= HALF_MAX) assert.ok(Math.abs(top - vmax) <= Math.max(vmax * 2 ** -11, 2 ** -25), `vmax ${vmax}: top of the table is ${top}`);
    else assert.equal(top, HALF_MAX);
    // the table is the float decode rounded to half
    for (const code of [1, 77, 4096, 30000, 65534]) {
      assert.equal(lut[code], toHalf(Math.min(decodeLog16(code, vmax, eps), HALF_MAX)), `vmax ${vmax} code ${code}`);
    }
  }
  c.numbers({ codesChecked: checked });
});

// ------------------------------------------------------------------------------------------------------------
// tools

function request(url, { method = "GET", headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (d) => chunks.push(d));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on("error", (err) => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), error: err.code || String(err) }));
      res.on("aborted", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), error: "aborted" }));
    });
    req.on("error", reject);
    req.end();
  });
}

await t.test("static server: types, no caching, HEAD, ranges, no way out of the root", async (c) => {
  const root = fs.mkdtempSync(path.join(ensureDir(CACHE_DIR), "serve-"));
  const outside = `${root}-outside.txt`;
  let server = null;
  try {
    const data = Buffer.from(Array.from({ length: 5000 }, (_, i) => i % 251));
    fs.mkdirSync(path.join(root, "sub dir"));
    fs.writeFileSync(path.join(root, "index.html"), "<!doctype html><title>x</title>");
    fs.writeFileSync(path.join(root, "sub dir", "index.html"), "sub");
    fs.writeFileSync(path.join(root, "mod.mjs"), "export default 1;\n");
    fs.writeFileSync(path.join(root, "app.js"), "1;\n");
    fs.writeFileSync(path.join(root, "data.json"), "{}");
    fs.writeFileSync(path.join(root, "tile.png"), data);
    fs.writeFileSync(path.join(root, "sound.ogg"), data);
    fs.writeFileSync(path.join(root, "x.unknownext"), "?");
    fs.writeFileSync(outside, "secret");
    server = await startServer({ root, port: 0 });
    assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    const get = (p, o) => request(server.url + p, o);
    // types
    const types = {};
    for (const f of ["index.html", "mod.mjs", "app.js", "data.json", "tile.png", "sound.ogg", "x.unknownext"]) {
      const r = await get(f);
      assert.equal(r.status, 200, f);
      assert.equal(r.headers["cache-control"], "no-store", f);
      assert.equal(r.headers["x-content-type-options"], "nosniff", f);
      types[f] = r.headers["content-type"];
    }
    assert.match(types["index.html"], /^text\/html/);
    assert.match(types["mod.mjs"], /javascript/);
    assert.match(types["app.js"], /javascript/);
    assert.match(types["data.json"], /^application\/json/);
    assert.equal(types["tile.png"], "image/png");
    assert.match(types["sound.ogg"], /^audio\//);
    assert.equal(types["x.unknownext"], "application/octet-stream");
    for (const ext of [".wasm", ".svg", ".css", ".mp3", ".wav", ".webm", ".woff2", ".ico"]) assert.ok(MIME[ext], `no MIME type for ${ext}`);
    // content, HEAD, directories
    const png = await get("tile.png");
    assert.ok(png.body.equals(data));
    assert.equal(Number(png.headers["content-length"]), data.length);
    const head = await get("tile.png", { method: "HEAD" });
    assert.deepEqual([head.status, head.body.length, Number(head.headers["content-length"])], [200, 0, data.length]);
    assert.equal((await get("")).body.toString(), "<!doctype html><title>x</title>");
    const redirect = await get("sub%20dir?x=1");
    assert.deepEqual([redirect.status, redirect.headers.location], [301, "/sub dir/?x=1"]);
    assert.equal((await get("sub%20dir/")).body.toString(), "sub");
    assert.equal((await get("tile.png?cachebust=3")).status, 200);
    // errors
    assert.equal((await get("missing.png")).status, 404);
    assert.equal((await get("tile.png", { method: "POST" })).status, 405);
    assert.equal((await get("%E0%A4%A")).status, 400);
    for (const p of ["../" + path.basename(outside), "..%2f" + path.basename(outside), "%2e%2e/" + path.basename(outside), "sub%20dir/../../" + path.basename(outside), "a/%00/b"]) {
      const r = await get(p);
      assert.ok([400, 403, 404].includes(r.status) && !r.body.includes("secret"), `${p} -> ${r.status}`);
    }
    // ranges
    const part = await get("sound.ogg", { headers: { Range: "bytes=100-199" } });
    assert.deepEqual([part.status, part.headers["content-range"], part.body.length], [206, `bytes 100-199/${data.length}`, 100]);
    assert.ok(part.body.equals(data.subarray(100, 200)));
    const tail = await get("sound.ogg", { headers: { Range: "bytes=-10" } });
    assert.ok(tail.status === 206 && tail.body.equals(data.subarray(data.length - 10)));
    const open = await get("sound.ogg", { headers: { Range: "bytes=4990-" } });
    assert.ok(open.status === 206 && open.body.length === 10);
    assert.equal((await get("sound.ogg", { headers: { Range: "bytes=4990-99999" } })).body.length, 10);
    const beyond = await get("sound.ogg", { headers: { Range: "bytes=5000-" } });
    assert.deepEqual([beyond.status, beyond.headers["content-range"]], [416, `bytes */${data.length}`]);
    assert.equal((await get("sound.ogg", { headers: { Range: "bytes=0-1,5-6" } })).status, 200, "several ranges: the whole file");
    assert.equal(png.headers["accept-ranges"], "bytes");
    assert.deepEqual([parseRange("bytes=0-0", 10), parseRange("bytes=-0", 10), parseRange("items=1-2", 10), parseRange(undefined, 10), parseRange("bytes=7-3", 10)], [{ start: 0, end: 0 }, "invalid", null, null, "invalid"]);
    // the request log the tests rely on
    assert.ok(server.log.some((r) => r.path === "/tile.png?cachebust=3" && r.method === "GET"));
    c.numbers({ requests: server.log.length });
  } finally {
    if (server) await server.close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { force: true });
  }
});

/**
 * A request that is given up after `ms`: what had arrived by then. `headers` is null when not even the
 * status line came.
 */
function requestFor(url, ms) {
  return new Promise((resolve) => {
    let status = null;
    let headers = null;
    const chunks = [];
    let done = false;
    const finish = (ended) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      req.destroy();
      resolve({ status, headers, body: Buffer.concat(chunks), ended });
    };
    const req = http.request(url, { agent: false }, (res) => {
      status = res.statusCode;
      headers = res.headers;
      res.on("data", (d) => chunks.push(d));
      res.on("end", () => finish(true));
      res.on("error", () => finish(false));
    });
    req.on("error", () => finish(false));
    const timer = setTimeout(() => finish(false), ms);
    req.end();
  });
}

await t.test("static server: every answer may be read by a page without an origin (Access-Control-Allow-Origin), unless switched off", async (c) => {
  const root = fs.mkdtempSync(path.join(ensureDir(CACHE_DIR), "serve-"));
  let server = null;
  try {
    const data = Buffer.alloc(3000, 5);
    fs.mkdirSync(path.join(root, "dir"));
    fs.writeFileSync(path.join(root, "dir", "index.html"), "x");
    fs.writeFileSync(path.join(root, "main.js"), "export {};\n");
    fs.writeFileSync(path.join(root, "index.json"), "{}");
    fs.writeFileSync(path.join(root, "tile.png"), data);
    fs.writeFileSync(path.join(root, "sound.wav"), data);
    let mode = null;
    server = await startServer({ root, port: 0, intercept: (ctx) => (ctx.path.startsWith("/x/") ? { ...mode, file: path.join(root, "tile.png") } : ctx.path === "/y" ? mode : null) });
    const get = (p, o) => request(server.url + p, o);
    const acao = (r) => r.headers["access-control-allow-origin"];
    // every kind of answer the server gives by itself
    const kinds = {
      "a module": await get("main.js"),
      "the plate index": await get("index.json"),
      "a tile": await get("tile.png"),
      "a sound": await get("sound.wav"),
      "HEAD": await get("tile.png", { method: "HEAD" }),
      "a byte range": await get("sound.wav", { headers: { Range: "bytes=10-19" } }),
      "a range that cannot be had": await get("sound.wav", { headers: { Range: "bytes=9000-" } }),
      "a directory": await get("dir/"),
      "a redirect": await get("dir"),
      "not found": await get("missing.js"),
      "not allowed": await get("main.js", { method: "POST" }),
      "a bad request": await get("%E0%A4%A"),
    };
    assert.deepEqual(Object.values(kinds).map((r) => r.status), [200, 200, 200, 200, 200, 206, 416, 200, 301, 404, 405, 400]);
    for (const [what, r] of Object.entries(kinds)) {
      assert.equal(acao(r), "*", `${what} (${r.status}) came without Access-Control-Allow-Origin`);
      assert.equal(r.headers["cache-control"], "no-store", what);
      assert.equal(r.headers["x-content-type-options"], "nosniff", what);
    }
    // the answers of the fault injection carry it as well ...
    const injected = {};
    for (const [what, m] of Object.entries({
      body: { status: 503, body: "busy" },
      file: {},
      transform: { transform: (buf) => buf.subarray(0, 10) },
      throttle: { throttleBps: 1e6 },
      truncate: { truncate: 100 },
      delay: { delayMs: 5 },
    })) {
      mode = m;
      const r = await get(what === "body" ? "y" : "x/tile.png");
      injected[what] = acao(r);
    }
    assert.deepEqual(injected, { body: "*", file: "*", transform: "*", throttle: "*", truncate: "*", delay: "*" });
    // ... and a test takes the header away by setting it to null (a server as most static servers are)
    for (const [what, m] of Object.entries({
      body: { status: 200, body: "{}", headers: { "Access-Control-Allow-Origin": null } },
      file: { headers: { "access-control-allow-origin": null } },
      range: { headers: { "Access-Control-Allow-Origin": null } },
      truncate: { truncate: 100, headers: { "Access-Control-Allow-Origin": null } },
      transform: { transform: (buf) => buf, headers: { "Access-Control-Allow-Origin": undefined } },
    })) {
      mode = m;
      const r = await get(what === "body" ? "y" : "x/tile.png", what === "range" ? { headers: { Range: "bytes=0-9" } } : undefined);
      assert.equal(acao(r), undefined, `${what}: the header was sent although the test took it away`);
      assert.equal(r.headers["cache-control"], "no-store", `${what}: the other headers stay`);
      if (what === "range") assert.equal(r.status, 206);
    }
    // a header of the hook replaces the server's own, whatever its spelling
    mode = { status: 200, body: "x", headers: { "access-control-allow-origin": "https://example.org", "cache-control": "max-age=60", "Content-Type": "text/x-test" } };
    let r = await get("y");
    assert.deepEqual([acao(r), r.headers["cache-control"], r.headers["content-type"]], ["https://example.org", "max-age=60", "text/x-test"]);
    assert.deepEqual(mergeHeaders({ A: "1", b: "2" }, { a: "3", C: null }, null, { c: "4", B: undefined }), { a: "3", c: "4" });
    // switched off for the whole server
    await server.close();
    server = await startServer({ root, port: 0, cors: false });
    for (const pth of ["main.js", "missing.js", "dir"]) {
      r = await request(server.url + pth);
      assert.equal(acao(r), undefined, `${pth}: sent although cors is off`);
      assert.equal(r.headers["cache-control"], "no-store");
    }
    c.numbers({ answers: Object.keys(kinds).length, injected: Object.keys(injected).length });
  } finally {
    if (server) await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

await t.test("static server: a server that stops talking (no answer at all; a download that stalls half way)", async (c) => {
  const root = fs.mkdtempSync(path.join(ensureDir(CACHE_DIR), "serve-"));
  let server = null;
  try {
    const data = Buffer.from(Array.from({ length: 20000 }, (_, i) => i % 249));
    fs.writeFileSync(path.join(root, "a.json"), data);
    let mode = null;
    server = await startServer({ root, port: 0, intercept: (ctx) => (ctx.path === "/a.json" ? mode : null) });
    // no answer: not even a status line, and the connection is not closed either
    mode = { hang: true };
    let t0 = Date.now();
    let r = await requestFor(`${server.url}a.json`, 400);
    const hungMs = Date.now() - t0;
    assert.deepEqual([r.status, r.headers, r.body.length, r.ended], [null, null, 0, false]);
    assert.ok(hungMs >= 390, `the request ended by itself after ${hungMs} ms`);
    // headers and the first bytes, then silence on an open connection
    mode = { stallAfter: 1500 };
    t0 = Date.now();
    r = await requestFor(`${server.url}a.json`, 400);
    const stalledMs = Date.now() - t0;
    assert.equal(r.status, 200);
    assert.equal(Number(r.headers["content-length"]), data.length, "the header promises the whole file");
    assert.equal(r.headers["access-control-allow-origin"], "*");
    assert.ok(r.body.equals(data.subarray(0, 1500)), `${r.body.length} bytes arrived, 1500 were sent`);
    assert.equal(r.ended, false, "a stalled download must not end");
    assert.ok(stalledMs >= 390);
    mode = { stallAfter: 0 };
    r = await requestFor(`${server.url}a.json`, 300);
    assert.deepEqual([r.status, r.body.length, r.ended], [200, 0, false], "headers alone, then silence");
    // the server itself is not held up by them, and close() ends what is still open
    mode = null;
    assert.ok((await request(`${server.url}a.json`)).body.equals(data));
    mode = { hang: true };
    const open = requestFor(`${server.url}a.json`, 5000);
    await new Promise((resolve) => setTimeout(resolve, 100));
    t0 = Date.now();
    await server.close();
    server = null;
    r = await open;
    assert.ok(Date.now() - t0 < 2000, "close() waited for a request that never ends");
    assert.equal(r.status, null);
    c.numbers({ hungMs, stalledMs });
  } finally {
    if (server) await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

await t.test("index and manifests: a transfer that delivers nothing is given up and tried again; every failure says its cause in a few words", async (c) => {
  const root = fs.mkdtempSync(path.join(ensureDir(CACHE_DIR), "json-"));
  let server = null;
  try {
    const value = { format: "x", list: Array.from({ length: 900 }, (_, i) => `entry ${i}`) };
    const text = JSON.stringify(value);
    fs.writeFileSync(path.join(root, "a.json"), text);
    fs.writeFileSync(path.join(root, "bom.json"), `\ufeff${text}`);
    fs.writeFileSync(path.join(root, "page.json"), "<html>login</html>");
    let mode = () => null;
    server = await startServer({ root, port: 0, intercept: (ctx) => mode(ctx) });
    const url = (name) => `${server.url}${name}`;
    const asked = (name, from) => server.log.slice(from).filter((r) => r.path === `/${name}`).length;
    /** Run fetchJson and report what happened: the value or the error, how many requests, how long. */
    const run = async (name, options) => {
      const from = server.log.length;
      const t0 = Date.now();
      let got = null;
      let err = null;
      const retried = []; // what onRetry was told: [attempt, reason]
      try {
        got = await fetchJson(url(name), { what: "plate index", onRetry: (e, attempt) => retried.push([attempt, e.reason]), ...options });
      } catch (e) {
        err = e;
      }
      return { got, err, retried, requests: asked(name, from), ms: Date.now() - t0 };
    };
    assert.equal(JSON_STALL_MS, 15000);

    // what arrives is parsed (a byte order mark is not part of it)
    let r = await run("a.json");
    assert.deepEqual([r.got, r.requests], [value, 1]);
    r = await run("bom.json");
    assert.deepEqual(r.got, value);

    // nothing arrives: no answer at all, headers only, a few bytes. Given up after stallMs, tried again
    // (retries + 1 attempts, with the pauses of any other network failure between them), then said.
    const stalls = {};
    for (const [label, m] of [["hang", { hang: true }], ["headersOnly", { stallAfter: 0 }], ["halfWay", { stallAfter: 200 }]]) {
      mode = (ctx) => (ctx.path === "/a.json" ? m : null);
      r = await run("a.json", { stallMs: 200, retries: 2 });
      assert.ok(r.err, `${label}: no error`);
      assert.deepEqual([r.err.name, r.err.code, r.err.reason, r.err.url, r.requests], ["PlateError", "network", "connection stalled", url("a.json"), 3], label);
      assert.equal(r.err.message, `Could not load the plate index (${url("a.json")}): connection stalled`, label);
      assert.equal(isTransientLoadError(r.err), true, label);
      // whoever shows "Loading" hears of every attempt that is followed by another, not of the last
      assert.deepEqual(r.retried, [[1, "connection stalled"], [2, "connection stalled"]], label);
      // three attempts of 200 ms and two pauses (250 and 500 ms)
      assert.ok(r.ms >= 3 * 200 + 750 - 30 && r.ms < 3 * 200 + 750 + 3000, `${label}: ${r.ms} ms`);
      stalls[`${label}Ms`] = r.ms;
    }
    // a slow transfer that keeps delivering is not a stalled one, however long it takes as a whole
    mode = (ctx) => (ctx.path === "/a.json" ? { throttleBps: 8000 } : null);
    r = await run("a.json", { stallMs: 400, retries: 0 });
    assert.deepEqual([r.got, r.requests], [value, 1], r.err ? r.err.message : "");
    assert.ok(r.ms > 800, `the slow transfer took only ${r.ms} ms: the case proves nothing`);
    const slowMs = r.ms;
    // the watchdog can be switched off
    mode = (ctx) => (ctx.path === "/a.json" ? { delayMs: 500 } : null);
    r = await run("a.json", { stallMs: 0, retries: 0 });
    assert.deepEqual(r.got, value);
    // a stall that ends: the second attempt delivers, nobody hears of the first
    let n = 0;
    mode = (ctx) => (ctx.path === "/a.json" && ++n === 1 ? { stallAfter: 50 } : null);
    r = await run("a.json", { stallMs: 200, retries: 2 });
    assert.deepEqual([r.got, r.requests, r.retried], [value, 2, [[1, "connection stalled"]]]);
    // a listener that throws does not end the download
    n = 0;
    r = await run("a.json", {
      stallMs: 200,
      retries: 2,
      onRetry: () => {
        throw new Error("listener");
      },
    });
    assert.deepEqual([r.got, r.requests], [value, 2]);

    // the other causes, each with its words; only what may pass is tried again
    const causes = [
      ["connection reset", { destroy: true }, "network", "network error", 3, true],
      ["cut off half way", { truncate: 300 }, "network", "incomplete transfer", 3, true],
      ["503", { status: 503, body: "busy" }, "http", "HTTP 503", 3, true],
      ["429", { status: 429, body: "slow down" }, "http", "HTTP 429", 3, true],
      ["404", { status: 404, body: "no" }, "http", "HTTP 404", 1, false],
      ["403", { status: 403, body: "no" }, "http", "HTTP 403", 1, false],
    ];
    for (const [label, m, code, reason, requests, transient] of causes) {
      mode = (ctx) => (ctx.path === "/a.json" ? m : null);
      r = await run("a.json", { stallMs: 2000, retries: 2 });
      assert.ok(r.err, `${label}: no error`);
      assert.deepEqual([r.err.code, r.err.reason, r.requests, isTransientLoadError(r.err)], [code, reason, requests, transient], label);
      assert.equal(r.err.message, `Could not load the plate index (${url("a.json")}): ${reason}`, label);
      if (code === "http") assert.equal(r.err.status, Number(reason.slice(5)), label);
    }
    mode = () => null;
    r = await run("page.json", { retries: 2 });
    assert.deepEqual([r.err && r.err.code, r.err && r.err.reason, r.requests, isTransientLoadError(r.err)], ["format", "not valid JSON", 1, false]);
    assert.match(r.err.message, /^The plate index \(http.*page\.json\) is not valid JSON: /);
    // 503 twice, then the file
    n = 0;
    mode = (ctx) => (ctx.path === "/a.json" && ++n <= 2 ? { status: 503, body: "busy" } : null);
    r = await run("a.json", { retries: 3 });
    assert.deepEqual([r.got, r.requests], [value, 3]);

    // the caller's signal ends a stalled attempt at once, and no further one is made
    mode = (ctx) => (ctx.path === "/a.json" ? { hang: true } : null);
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 150);
    r = await run("a.json", { stallMs: 5000, retries: 3, signal: ctrl.signal });
    assert.deepEqual([r.err && r.err.code, r.requests, isTransientLoadError(r.err)], ["aborted", 1, false]);
    assert.ok(r.ms >= 140 && r.ms < 1500, `aborted after ${r.ms} ms`);
    const abortMs = r.ms;
    // ... also while it waits between two attempts, and when it is aborted from the start
    mode = (ctx) => (ctx.path === "/a.json" ? { status: 503, body: "busy" } : null);
    const ctrl2 = new AbortController();
    setTimeout(() => ctrl2.abort(), 100);
    r = await run("a.json", { retries: 3, signal: ctrl2.signal });
    assert.deepEqual([r.err && r.err.code, r.requests], ["aborted", 1]);
    r = await run("a.json", { retries: 3, signal: AbortSignal.abort() });
    assert.deepEqual([r.err && r.err.code, r.requests], ["aborted", 0]);

    // what counts as a cause that may pass
    const kind = (code, status) => isTransientLoadError({ code, status });
    assert.deepEqual([kind("network"), kind("http", 500), kind("http", 502), kind("http", 503), kind("http", 408), kind("http", 425), kind("http", 429)], [true, true, true, true, true, true, true]);
    assert.deepEqual([kind("http", 404), kind("http", 403), kind("http", 400), kind("http", 304), kind("format"), kind("aborted"), kind(undefined), isTransientLoadError(null), isTransientLoadError(new Error("x"))], [false, false, false, false, false, false, false, false, false]);
    c.numbers({ ...stalls, slowButAliveMs: slowMs, abortMs, causes: causes.length + 1 });
  } finally {
    if (server) await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

await t.test("static server: fault injection used by the browser tests", async (c) => {
  const root = fs.mkdtempSync(path.join(ensureDir(CACHE_DIR), "serve-"));
  let server = null;
  try {
    const data = Buffer.alloc(40000, 7);
    fs.writeFileSync(path.join(root, "a.png"), data);
    fs.writeFileSync(path.join(root, "b.png"), "other");
    let mode = null;
    server = await startServer({ root, port: 0, intercept: (ctx) => (ctx.path === "/a.png" ? mode : null) });
    const get = () => request(`${server.url}a.png`);
    mode = { status: 503, body: "busy" };
    let r = await get();
    assert.deepEqual([r.status, r.body.toString()], [503, "busy"]);
    mode = { file: path.join(root, "b.png") };
    assert.equal((await get()).body.toString(), "other");
    mode = { transform: (buf) => buf.subarray(0, 10) };
    r = await get();
    assert.deepEqual([r.status, r.body.length, Number(r.headers["content-length"])], [200, 10, 10]);
    mode = { truncate: 1000 };
    r = await get();
    assert.equal(r.status, 200);
    assert.equal(Number(r.headers["content-length"]), data.length, "the header promises the whole file");
    assert.ok(r.body.length <= 1000 && r.error, `a cut-off download must end in an error (got ${r.body.length} bytes, ${r.error})`);
    mode = { destroy: true };
    await assert.rejects(get());
    mode = { delayMs: 150 };
    let t0 = Date.now();
    await get();
    const delayed = Date.now() - t0;
    mode = { throttleBps: 100000 };
    t0 = Date.now();
    r = await get();
    const throttled = Date.now() - t0;
    assert.ok(r.body.equals(data));
    mode = null;
    assert.ok((await get()).body.equals(data));
    c.numbers({ delayedMs: delayed, throttledMs: throttled, expectedThrottledMs: (data.length / 100000) * 1000 });
    assert.ok(delayed >= 140, `delay of 150 ms took ${delayed} ms`);
    assert.ok(throttled >= 250 && throttled < 3000, `40 kB at 100 kB/s took ${throttled} ms`);
    // a throwing hook answers 500 instead of hanging
    await server.close();
    server = await startServer({ root, port: 0, intercept: () => { throw new Error("hook broke"); } });
    assert.equal((await request(`${server.url}a.png`)).status, 500);
  } finally {
    if (server) await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

await t.test("test runner: TAP parsing", () => {
  const tap = [
    "TAP version 13",
    "# suite",
    "ok 1 - first case",
    "  ---",
    "  duration_ms: 12.5",
    "  numbers: 'meanRel=1.2e-4 maxRel=4.7e-4; it''s fine'",
    "  ...",
    "not ok 2 - second case",
    "  ---",
    "  duration_ms: 3",
    "  numbers: 'x=1'",
    "  error: 'x: 1 exceeds the limit 0.5'",
    "  stack: |-",
    "    Error: x",
    "        at somewhere",
    "  ...",
    "ok 3 - third case # SKIP no HDR canvas here",
    "not ok 4 - fourth case # TODO known limit: 16-bit target",
    "  ---",
    "  duration_ms: 1",
    "  error: 'still above the bound'",
    "  ...",
    "ok 5 - fifth # TODO turned out fine",
    "    ok 1 - a nested subtest is not a case",
    "ok 6",
    "1..6",
  ].join("\n");
  const cases = parseTap(tap);
  assert.deepEqual(cases.map((x) => [x.title, x.status]), [
    ["first case", "pass"],
    ["second case", "fail"],
    ["third case", "skip"],
    ["fourth case", "todo"],
    ["fifth", "pass"],
    ["case 6", "pass"],
  ]);
  assert.deepEqual([cases[0].ms, cases[0].numbers], [12.5, "meanRel=1.2e-4 maxRel=4.7e-4; it's fine"]);
  assert.deepEqual([cases[1].error, cases[1].numbers], ["x: 1 exceeds the limit 0.5", "x=1"]);
  assert.deepEqual(cases[1].stack, ["Error: x", "    at somewhere"], "the stack of a failed case, for the report of failures");
  assert.deepEqual(cases[0].stack, []);
  assert.equal(cases[3].error, "still above the bound");
  assert.deepEqual(parseTap("garbage\nnot tap at all"), []);
  assert.equal(suiteName(tap), "suite", "the suite is named in the first comment line");
  assert.equal(suiteName("TAP version 13\nok 1 - a\n# a later comment"), "");
});

await t.test("the installed plates directory has an index that names the test tier", () => {
  const index = readIndex();
  assert.ok(fs.existsSync(path.join(PLATES_DIR, "index.json")));
  assert.ok(index.tiers.some((x) => x.tier === TEST_TIER));
});

await t.done();
