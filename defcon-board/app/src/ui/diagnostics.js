// Diagnostics (docs/RUNTIME_SPEC.md section 9a): what the engine found, as rows of plain text for the panel.
// Pure functions: the caller collects engine.info, audio.info() and the environment and renders the rows.

import { describeAdapter, describeDecoder, isNum, oneLine } from "./resultcode.js";

const yesNo = (v) => (v ? "yes" : "no");
const px = (w, h) => `${Math.round(w)} \u00d7 ${Math.round(h)}`;

function megabytes(bytes) {
  if (!isNum(bytes)) return "unknown";
  const mb = bytes / 1048576;
  return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB`;
}

function milliseconds(ms) {
  if (!isNum(ms)) return "unknown";
  return ms >= 10000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`;
}

function limitsText(limits) {
  if (!limits || typeof limits !== "object") return "unknown";
  const words = (k) => k.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  const parts = [];
  for (const [k, v] of Object.entries(limits)) {
    if (isNum(v)) parts.push(`${words(k)} ${k === "maxBufferSize" ? megabytes(v) : v}`);
    else if (typeof v === "boolean") parts.push(`${words(k)}: ${yesNo(v)}`);
  }
  return parts.join(", ") || "unknown";
}

function failuresText(list) {
  const n = Number(list && list.length) || Number(list) || 0;
  if (!n) return "none";
  const files = [];
  if (list && typeof list === "object" && typeof list.length === "number") {
    for (let i = 0; i < list.length && files.length < 3; i++) {
      const f = list[i] && (list[i].file || list[i].id);
      if (f) files.push(String(f));
    }
  }
  return `${n}${files.length ? ` (${files.join(", ")}${n > files.length ? ", \u2026" : ""})` : ""}`;
}

/**
 * @param {object} src
 * @param {object|null} src.info      engine.info, or null when there is no engine
 * @param {object|null} [src.audio]   audio.info() or { state }
 * @param {object|null} [src.storage] store.status()
 * @param {object|null} [src.error]   the error that stopped the page, if any
 * @param {object} [src.env]          { dpr, deviceMemory, media: {hdr, p3}, decompressionStream, fullscreen, gpu, loop }
 * @returns {Array<{label: string, value: string, alarm?: boolean}>}
 */
export function diagnosticRows(src = {}) {
  const info = src.info && typeof src.info === "object" ? src.info : null;
  const env = src.env && typeof src.env === "object" ? src.env : {};
  const rows = [];
  const add = (label, value, alarm = false) => rows.push(alarm ? { label, value: String(value), alarm: true } : { label, value: String(value) });

  if (src.error) add("Error", oneLine(`${src.error.code ? `${src.error.code}: ` : ""}${src.error.message || src.error}`), true);

  if (info) {
    add("Backend", oneLine(info.backendReason) || info.backend || "none");
    add("Adapter", describeAdapter(info.adapter) || "not reported");
    add("Texture limits", limitsText(info.limits));
    add(
      "Float target",
      `${info.accumFormat || "unknown"}${info.displayLinearFormat ? `, display-linear ${info.displayLinearFormat}` : ""}`,
    );
  } else {
    add("Backend", `none${env.gpu === undefined ? "" : env.gpu ? " (navigator.gpu is present)" : " (no navigator.gpu)"}`, true);
  }

  const media = (info && info.media) || null;
  const mqHdr = media ? media.dynamicRangeHigh : env.media && env.media.hdr;
  const mqP3 = media ? media.colorGamutP3 : env.media && env.media.p3;
  add("Media queries", `dynamic-range: high ${yesNo(mqHdr)}, color-gamut: p3 ${yesNo(mqP3)}`);

  if (info) {
    const c = info.canvas || {};
    const cfg = [c.format, c.colorSpace, c.toneMapping ? `tone mapping ${c.toneMapping}` : null].filter(Boolean).join(", ");
    add("Canvas configuration", cfg || `${info.p3 ? "display-p3" : "srgb"}`);
    const s = info.settings || {};
    add(
      "HDR",
      info.hdrActive
        ? `active, headroom ${isNum(s.headroom) ? s.headroom.toFixed(1) : "?"}\u00d7`
        : info.hdrAvailable
          ? "available, switched off"
          : "not available",
    );
    const plate = info.plate ? ` (${px(info.plate.width, info.plate.height)})` : "";
    // A manifest marked "synthetic" is the schematic development plate, not the bake (spec section 3).
    const standIn = info.manifest && info.manifest.synthetic === true ? ", development plate (not the bake)" : "";
    add("Tier", `${info.tier || "none yet"}${plate}${standIn}${info.tierSetting ? `, setting ${info.tierSetting}` : ""}`);
    if (info.tierReason) add("Tier choice", oneLine(info.tierReason));
    const dpr = isNum(c.dpr) ? c.dpr : env.dpr;
    add(
      "Pixel ratio and canvas",
      `${isNum(dpr) ? Number(dpr.toFixed(3)) : "?"}, canvas ${isNum(c.width) ? px(c.width, c.height) : "?"} px` +
        (isNum(c.cssWidth) ? ` (${px(c.cssWidth, c.cssHeight)} CSS)` : ""),
    );
    // (the loading time is only known once the tier is complete)
    add("Decode time", `${milliseconds(info.decodeMs)}${info.loadMs > 0 ? ` of ${milliseconds(info.loadMs)} loading` : ""}`);
    add("GPU memory estimate", megabytes(info.gpuBytesEstimate));
  } else if (isNum(env.dpr)) {
    add("Pixel ratio", Number(env.dpr.toFixed(3)));
  }

  const mem = isNum(env.deviceMemory) ? env.deviceMemory : info && isNum(info.deviceMemory) ? info.deviceMemory : null;
  add("Device memory", mem === null ? "not reported" : `${mem} GB`);
  const ds = info && typeof info.decompressionStream === "boolean" ? info.decompressionStream : env.decompressionStream;
  const decoder = info ? describeDecoder(info.decoder) : "";
  // The name of the API stands in the value, where a narrow panel can wrap it.
  const how = decoder ? (/^workers:\d+$/.test(decoder) ? `decoding in ${decoder.slice(8)} workers` : `decoding ${decoder}`) : "";
  add("Decompression", `DecompressionStream ${ds ? "available" : "not available"}${how ? `, ${how}` : ""}`);

  const a = src.audio;
  add("Audio", a ? oneLine(a.summary || a.state || "unknown") : "not loaded");

  if (info) {
    const ck = Number(info.checksumFailures && info.checksumFailures.length) || Number(info.checksumFailures) || 0;
    add("Checksum failures", failuresText(info.checksumFailures), ck > 0);
    const tf = Number(info.tileFailures && info.tileFailures.length) || 0;
    if (tf > 0) add("Failed tiles", failuresText(info.tileFailures), true);
    if (Number(info.losses) > 0) add("Device losses", `${info.losses}${info.lost ? " (lost now)" : ""}`, !!info.lost);
    if (info.lastError && !src.error) add("Last error", oneLine(`${info.lastError.code}: ${info.lastError.message}`), true);
  }

  const st = src.storage;
  if (st) add("Settings storage", st.available ? "localStorage" : `not available${st.reason ? ` (${oneLine(st.reason)})` : ""}`);
  add("Fullscreen", env.fullscreen ? "available" : "not available here");
  return rows;
}
