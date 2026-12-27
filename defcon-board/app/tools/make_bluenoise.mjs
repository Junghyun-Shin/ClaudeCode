#!/usr/bin/env node
// Generates app/src/engine/bluenoise.js: a 64 x 64 tileable blue-noise dither mask (void-and-cluster,
// R. Ulichney 1993) with a perfectly flat histogram (each of the 256 levels appears exactly 16 times).
// Deterministic; rerun only if the mask size or the method changes:
//
//   node app/tools/make_bluenoise.mjs

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const N = 64;
const SIGMA = 1.5;
const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "engine", "bluenoise.js");

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Toroidal Gaussian energy kernel.
const kernel = new Float64Array(N * N);
for (let y = 0; y < N; y++) {
  for (let x = 0; x < N; x++) {
    const dx = Math.min(x, N - x);
    const dy = Math.min(y, N - y);
    kernel[y * N + x] = Math.exp(-(dx * dx + dy * dy) / (2 * SIGMA * SIGMA));
  }
}

function makeState() {
  return { on: new Uint8Array(N * N), energy: new Float64Array(N * N) };
}
function splat(state, index, sign) {
  const px = index % N;
  const py = (index / N) | 0;
  const e = state.energy;
  for (let y = 0; y < N; y++) {
    const ky = ((y - py + N) % N) * N;
    const row = y * N;
    for (let x = 0; x < N; x++) e[row + x] += sign * kernel[ky + ((x - px + N) % N)];
  }
}
function set(state, index, value) {
  if (state.on[index] === value) return;
  state.on[index] = value;
  splat(state, index, value ? 1 : -1);
}
/** Index of the on-pixel with the highest energy (tightest cluster) or the off-pixel with the lowest (largest void). */
function extreme(state, wantOn) {
  let best = -1;
  let bestE = wantOn ? -Infinity : Infinity;
  for (let i = 0; i < N * N; i++) {
    if ((state.on[i] === 1) !== wantOn) continue;
    const e = state.energy[i];
    if (wantOn ? e > bestE : e < bestE) {
      bestE = e;
      best = i;
    }
  }
  return best;
}

// 1. Initial binary pattern: 10% random points, relaxed until the tightest cluster and largest void agree.
const rnd = mulberry32(0xdefc0);
const proto = makeState();
const initial = Math.floor(N * N * 0.1);
for (let placed = 0; placed < initial; ) {
  const i = (rnd() * N * N) | 0;
  if (!proto.on[i]) {
    set(proto, i, 1);
    placed++;
  }
}
for (let iter = 0; iter < 100000; iter++) {
  const c = extreme(proto, true);
  set(proto, c, 0);
  const v = extreme(proto, false);
  set(proto, v, 1);
  if (v === c) break;
}

const rank = new Int32Array(N * N).fill(-1);

// 2. Phase 1: remove the tightest clusters of the prototype; ranks initial-1 .. 0.
{
  const s = makeState();
  for (let i = 0; i < N * N; i++) if (proto.on[i]) set(s, i, 1);
  for (let r = initial - 1; r >= 0; r--) {
    const c = extreme(s, true);
    set(s, c, 0);
    rank[c] = r;
  }
}
// 3. Phase 2: fill the largest voids up to half coverage; ranks initial .. N*N/2 - 1.
const s = makeState();
for (let i = 0; i < N * N; i++) if (proto.on[i]) set(s, i, 1);
let r = initial;
for (; r < (N * N) / 2; r++) {
  const v = extreme(s, false);
  set(s, v, 1);
  rank[v] = r;
}
// 4. Phase 3: the minority is now the off-pixels: fill the tightest clusters of off-pixels.
{
  const inv = makeState();
  for (let i = 0; i < N * N; i++) if (!s.on[i]) set(inv, i, 1);
  for (; r < N * N; r++) {
    const c = extreme(inv, true);
    set(inv, c, 0);
    rank[c] = r;
  }
}
if (rank.some((v) => v < 0)) throw new Error("incomplete ranking");

const bytes = new Uint8Array(N * N);
for (let i = 0; i < N * N; i++) bytes[i] = Math.floor((rank[i] * 256) / (N * N));
const hist = new Int32Array(256);
for (const b of bytes) hist[b]++;
if (hist.some((h) => h !== (N * N) / 256)) throw new Error("histogram is not flat");

// Quality figure: energy below 1/8 of the sampling frequency relative to white noise (lower is better).
function lowFrequencyRatio() {
  let low = 0;
  let total = 0;
  const mean = 127.5;
  for (let fy = 0; fy < N; fy++) {
    for (let fx = 0; fx < N; fx++) {
      if (fx === 0 && fy === 0) continue;
      let re = 0;
      let im = 0;
      for (let y = 0; y < N; y++) {
        for (let x = 0; x < N; x++) {
          const a = (-2 * Math.PI * (fx * x + fy * y)) / N;
          const v = bytes[y * N + x] - mean;
          re += v * Math.cos(a);
          im += v * Math.sin(a);
        }
      }
      const p = re * re + im * im;
      const f = Math.hypot(Math.min(fx, N - fx), Math.min(fy, N - fy)) / N;
      total += p;
      if (f < 0.125) low += p;
    }
  }
  // White noise would put (area of the disc of radius 1/8) = pi/64 of its energy there.
  return low / total / (Math.PI / 64);
}
const ratio = process.argv.includes("--no-check") ? null : lowFrequencyRatio();

const b64 = Buffer.from(bytes).toString("base64");
const lines = b64.match(/.{1,112}/g).map((l) => `  "${l}"`);
const src = `// Generated by app/tools/make_bluenoise.mjs (void-and-cluster, ${N} x ${N}, sigma ${SIGMA}). Do not edit.
// Tileable blue-noise dither mask with a flat histogram: each of the 256 levels appears exactly ${(N * N) / 256} times.

export const BLUE_NOISE_SIZE = ${N};

const B64 =
${lines.join(" +\n")};

/** @returns {Uint8Array} ${N} * ${N} mask values, row-major */
export function blueNoiseBytes() {
  const bin = atob(B64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
`;
fs.writeFileSync(OUT, src);
console.log(`wrote ${OUT} (${src.length} bytes)` + (ratio === null ? "" : `; low-frequency energy ${(ratio * 100).toFixed(1)}% of white noise`));
