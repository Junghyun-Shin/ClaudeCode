// WebGL2 compositor (complete fallback backend). Same passes and arithmetic as the WebGPU backend; see
// backend-common.js for the contract and shaders-glsl.js for the shaders.
//
// Float targets: RGBA32F when EXT_color_buffer_float and EXT_float_blend are present and a functional
// self-test passes (blend, readback, 32-bit precision), otherwise RGBA16F (EXT_color_buffer_float or
// EXT_color_buffer_half_float). Without any float render target the backend is unavailable.

import { BATCH, buildItems, buildPlan } from "./plan.js";
import { GLARE_MAX_KERNELS, GLARE_MAX_RADIUS } from "./display-params.js";
import { halfToFloatTable } from "./half.js";
import { BLUE_NOISE_SIZE, blueNoiseBytes } from "./bluenoise.js";
import { edgeBandThickness } from "./viewport.js";
import { BackendError, BYTES_PER_PIXEL, orderOps, packDisplayUniforms, packPresentUniforms, rgbaToRgb } from "./backend-common.js";
import * as GLSL from "./shaders-glsl.js";

/**
 * @param {HTMLCanvasElement} canvas
 * @param {object} [options]
 * @param {"auto"|"rgba32float"|"rgba16float"} [options.accumFormat] force the accumulation format (tests)
 * @returns {Promise<WebGL2Backend>} rejects with BackendError("unavailable")
 */
export async function createWebGL2Backend(canvas, options = {}) {
  const backend = new WebGL2Backend(canvas, options);
  backend._init();
  return backend;
}

class WebGL2Backend {
  constructor(canvas, options) {
    this.kind = "webgl2";
    this.canvas = canvas;
    this.options = options;
    this.gl = null;
    this.lost = false;
    this.onLost = null;
    this.onRestorable = null;
    this.onError = null;
    this.adapterInfo = {};
    this.limits = {};
    this.accumFormat = "rgba16float";
    this.dlFormat = "rgba16float";
    this.canvasConfig = { format: "rgba8unorm", colorSpace: "srgb", hdr: false, toneMapping: "standard" };
    this._wantCanvas = { hdr: false, colorSpace: "srgb" };
    this._textures = new Map(); // WebGLTexture -> bytes
    this._destroyed = false;
    this._generation = 0;
    this._handleLost = (ev) => {
      ev.preventDefault(); // allow the browser to restore the context
      if (this._destroyed) return;
      this.lost = true;
      if (this.onLost) this.onLost({ reason: "context-lost", message: ev.statusMessage || "" });
    };
    this._handleRestored = () => {
      if (this._destroyed) return;
      if (this.onRestorable) this.onRestorable();
    };
  }

  _init() {
    const attrs = {
      alpha: false,
      depth: false,
      stencil: false,
      antialias: false,
      premultipliedAlpha: true,
      preserveDrawingBuffer: false,
      powerPreference: "high-performance",
    };
    let gl = null;
    try {
      gl = this.canvas.getContext("webgl2", attrs);
    } catch {
      gl = null;
    }
    if (!gl) throw new BackendError("unavailable", "WebGL2 is not available");
    this.gl = gl;
    this.canvas.addEventListener("webglcontextlost", this._handleLost);
    this.canvas.addEventListener("webglcontextrestored", this._handleRestored);
    this._setup();
  }

  // ------------------------------------------------------------------------------------------------------
  // context setup (also after a context restore)

  _setup() {
    const gl = this.gl;
    if (gl.isContextLost()) throw new BackendError("lost", "WebGL context is lost");
    this._generation++;
    this._textures.clear();
    const extFloat = gl.getExtension("EXT_color_buffer_float");
    const extHalf = gl.getExtension("EXT_color_buffer_half_float");
    const extBlend = gl.getExtension("EXT_float_blend");
    this._loseExt = gl.getExtension("WEBGL_lose_context");
    if (!extFloat && !extHalf) {
      throw new BackendError("unavailable", "WebGL2 without float render targets (EXT_color_buffer_float / EXT_color_buffer_half_float)");
    }
    const dbg = gl.getExtension("WEBGL_debug_renderer_info");
    this.adapterInfo = {
      vendor: String(gl.getParameter(dbg ? dbg.UNMASKED_VENDOR_WEBGL : gl.VENDOR) || ""),
      renderer: String(gl.getParameter(dbg ? dbg.UNMASKED_RENDERER_WEBGL : gl.RENDERER) || ""),
      version: String(gl.getParameter(gl.VERSION) || ""),
    };
    const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    const maxRb = gl.getParameter(gl.MAX_RENDERBUFFER_SIZE);
    const vp = gl.getParameter(gl.MAX_VIEWPORT_DIMS);
    this.limits = {
      maxTextureSize: Math.min(maxTex, maxRb, vp ? Math.min(vp[0], vp[1]) : maxTex),
      maxTexturesPerDraw: BATCH,
      textureUnits: gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS),
      colorBufferFloat: !!extFloat,
      colorBufferHalfFloat: !!extHalf,
      floatBlend: !!extBlend,
    };
    if (this.limits.textureUnits < BATCH) throw new BackendError("unavailable", "too few texture units");

    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.DITHER);
    gl.disable(gl.SCISSOR_TEST);
    gl.blendEquation(gl.FUNC_ADD);
    gl.blendFunc(gl.ONE, gl.ONE);
    gl.clearColor(0, 0, 0, 0);

    const P = (fs, vs = GLSL.FULL_VS) => this._program(vs, fs);
    this.programs = {
      batch: P(GLSL.BATCH_FS, GLSL.RECT_VS),
      stretch: P(GLSL.STRETCH_FS, GLSL.RECT_VS),
      down: P(GLSL.DOWN_FS),
      blur: P(GLSL.BLUR_FS),
      display: P(GLSL.DISPLAY_FS),
      edge: P(GLSL.EDGE_FS),
      present: P(GLSL.PRESENT_FS),
      constant: P(GLSL.CONST_FS),
    };
    // fixed sampler units
    gl.useProgram(this.programs.batch.prog);
    gl.uniform1iv(this.programs.batch.u.uT, Array.from({ length: BATCH }, (_, i) => i));
    gl.useProgram(this.programs.display.prog);
    gl.uniform1i(this.programs.display.u.uAcc, 0);
    for (let k = 0; k < GLARE_MAX_KERNELS; k++) gl.uniform1i(this.programs.display.u[`uG${k}`], k + 1);
    gl.useProgram(this.programs.present.prog);
    gl.uniform1i(this.programs.present.u.uDl, 0);
    gl.uniform1i(this.programs.present.u.uEdge, 1);
    gl.uniform1i(this.programs.present.u.uNoise, 2);

    // Accumulation format: 32-bit float when the GPU can blend into it, else 16-bit float.
    const want32 = this.options.accumFormat !== "rgba16float";
    let format = null;
    if (want32 && extFloat && extBlend && this._selfTest(gl.RGBA32F, true, true)) format = "rgba32float";
    else if (this._selfTest(gl.RGBA16F, true, false)) format = "rgba16float";
    if (!format) throw new BackendError("unavailable", "float render targets do not work on this GPU (self-test failed)");
    this.accumFormat = format;
    // Display-linear target: 32-bit float when it can be rendered to (it is never blended or filtered); a
    // 16-bit target would add up to one half-float step (2e-3 at peak 4) to the display error.
    this.dlFormat = extFloat && this._selfTest(gl.RGBA32F, false, true) ? "rgba32float" : "rgba16float";

    this.dummy = this._texture(1, 1, gl.RGBA16F, "rgba16float", gl.NEAREST);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1, 1, gl.RGBA, gl.HALF_FLOAT, new Uint16Array(4));
    this.noise = this._texture(BLUE_NOISE_SIZE, BLUE_NOISE_SIZE, gl.R8, "r8unorm", gl.NEAREST);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, BLUE_NOISE_SIZE, BLUE_NOISE_SIZE, gl.RED, gl.UNSIGNED_BYTE, blueNoiseBytes());
    this._drain();
  }

  _program(vsSource, fsSource) {
    const gl = this.gl;
    const compile = (type, source) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, source);
      gl.compileShader(s);
      return s;
    };
    const vs = compile(gl.VERTEX_SHADER, vsSource);
    const fs = compile(gl.FRAGMENT_SHADER, fsSource);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS) && !gl.isContextLost()) {
      const log = [gl.getShaderInfoLog(vs), gl.getShaderInfoLog(fs), gl.getProgramInfoLog(prog)].filter(Boolean).join("\n");
      throw new BackendError("unavailable", `WebGL2 shader setup failed: ${log}`);
    }
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    const u = {};
    const n = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS) || 0;
    for (let i = 0; i < n; i++) {
      const info = gl.getActiveUniform(prog, i);
      if (!info) continue;
      const name = info.name.replace(/\[0\]$/, "");
      u[name] = gl.getUniformLocation(prog, info.name);
    }
    return { prog, u };
  }

  /** Clear accumulated GL errors; returns true when an OUT_OF_MEMORY was among them. */
  _drain() {
    const gl = this.gl;
    let oom = false;
    for (let i = 0; i < 16; i++) {
      const e = gl.getError();
      if (e === gl.NO_ERROR || e === gl.CONTEXT_LOST_WEBGL) break;
      if (e === gl.OUT_OF_MEMORY) oom = true;
    }
    return oom;
  }

  /**
   * Functional test of a float render target format: completeness, values above 1 survive, optionally
   * additive blending, float readback and (for RGBA32F) more than half-float precision.
   */
  _selfTest(internal, blend, needPrecision) {
    const gl = this.gl;
    this._drain();
    const tex = gl.createTexture();
    const fbo = gl.createFramebuffer();
    let ok = false;
    try {
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texStorage2D(gl.TEXTURE_2D, 1, internal, 2, 2);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE) {
        gl.viewport(0, 0, 2, 2);
        gl.clear(gl.COLOR_BUFFER_BIT);
        if (blend) gl.enable(gl.BLEND);
        gl.useProgram(this.programs.constant.prog);
        const v = 1.5 + 2 ** -16; // 2^-16 is far below half-float resolution at this magnitude
        gl.uniform4f(this.programs.constant.u.uColor, v, 0.25, 3.0, 1);
        const draws = blend ? 2 : 1;
        for (let i = 0; i < draws; i++) gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.disable(gl.BLEND);
        const px = this._readPixels(2, 2);
        if (px && gl.getError() === gl.NO_ERROR) {
          const valuesOk =
            Math.abs(px[0] - draws * v) < 2e-3 && Math.abs(px[1] - draws * 0.25) < 1e-3 && Math.abs(px[2] - draws * 3) < 1e-2;
          const precise = Math.abs(px[0] - draws * v) < 1e-6;
          ok = valuesOk && (!needPrecision || precise);
        }
      }
    } catch {
      ok = false;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(fbo);
    gl.deleteTexture(tex);
    this._drain();
    return ok;
  }

  /** Read RGBA floats from the bound framebuffer (FLOAT, or HALF_FLOAT where FLOAT is not accepted). */
  _readPixels(width, height) {
    const gl = this.gl;
    this._drain();
    const out = new Float32Array(width * height * 4);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.FLOAT, out);
    if (gl.getError() === gl.NO_ERROR) return out;
    const type = gl.getParameter(gl.IMPLEMENTATION_COLOR_READ_TYPE);
    const fmt = gl.getParameter(gl.IMPLEMENTATION_COLOR_READ_FORMAT);
    if (type === gl.HALF_FLOAT && fmt === gl.RGBA) {
      const half = new Uint16Array(width * height * 4);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.HALF_FLOAT, half);
      if (gl.getError() !== gl.NO_ERROR) return null;
      const table = halfToFloatTable();
      for (let i = 0; i < half.length; i++) out[i] = table[half[i]];
      return out;
    }
    return null;
  }

  async restore() {
    if (this._destroyed) throw new BackendError("lost", "backend destroyed");
    this._setup();
    this.lost = false;
    this.configureCanvas(this._wantCanvas);
  }

  simulateLoss() {
    const ext = this._loseExt;
    if (!ext) return;
    ext.loseContext();
    setTimeout(() => {
      try {
        ext.restoreContext();
      } catch {
        /* context already restored or backend destroyed */
      }
    }, 60);
  }

  // ------------------------------------------------------------------------------------------------------
  // canvas

  configureCanvas(want) {
    this._wantCanvas = { hdr: !!want.hdr, colorSpace: want.colorSpace === "display-p3" ? "display-p3" : "srgb" };
    const gl = this.gl;
    let space = "srgb";
    if ("drawingBufferColorSpace" in gl) {
      try {
        gl.drawingBufferColorSpace = this._wantCanvas.colorSpace;
        space = gl.drawingBufferColorSpace === "display-p3" ? "display-p3" : "srgb";
      } catch {
        space = "srgb";
      }
    }
    // HDR output is WebGPU only (spec section 5).
    this.canvasConfig = { format: "rgba8unorm", colorSpace: space, hdr: false, toneMapping: "standard" };
    return this.canvasConfig;
  }

  // ------------------------------------------------------------------------------------------------------
  // textures and targets

  _texture(width, height, internal, format, filter) {
    const gl = this.gl;
    const tex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, internal, width, height);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this._textures.set(tex, width * height * BYTES_PER_PIXEL[format]);
    return tex;
  }

  _deleteTexture(tex) {
    if (!tex) return;
    this._textures.delete(tex);
    this.gl.deleteTexture(tex);
  }

  _target(width, height, format, filter) {
    const gl = this.gl;
    const internal = format === "rgba32float" ? gl.RGBA32F : gl.RGBA16F;
    const texture = this._texture(width, height, internal, format, filter || gl.NEAREST);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (status !== gl.FRAMEBUFFER_COMPLETE && !gl.isContextLost()) {
      this._deleteTexture(texture);
      gl.deleteFramebuffer(fbo);
      throw new BackendError(this._drain() ? "oom" : "internal", `could not create a ${width} x ${height} ${format} render target`);
    }
    return { texture, fbo, width, height, format };
  }

  _deleteTarget(t) {
    if (!t) return;
    this._deleteTexture(t.texture);
    this.gl.deleteFramebuffer(t.fbo);
  }

  gpuBytes() {
    let n = 0;
    for (const b of this._textures.values()) n += b;
    return n + 2 * this.canvas.width * this.canvas.height * 4;
  }

  // ------------------------------------------------------------------------------------------------------
  // plates

  createPlate(desc) {
    const { width, height, tiles } = desc;
    const plan = buildPlan(tiles, BATCH);
    const { items, groups, ops } = buildItems(plan, width, height);
    // The weights of a draw as its uniform: four floats per tile of a batch, an RGB triple for a stretched
    // tile, and 1 for the stretch of a group (its weights were applied when the group was summed).
    for (const it of items) {
      it.w = it.type === "batch" ? new Float32Array(4 * BATCH) : it.tile < 0 ? new Float32Array([1, 1, 1]) : new Float32Array(3);
    }
    return {
      width,
      height,
      tiles,
      plan,
      items,
      groups,
      ops,
      tex: tiles.map(() => null),
      acc: null,
      scratch: null,
      dl: null,
      edge: null,
      glare: null,
      accValid: false,
      dlValid: false,
      destroyed: false,
      generation: this._generation,
    };
  }

  async uploadTile(plate, index, half) {
    if (this.lost || plate.destroyed || plate.generation !== this._generation) throw new BackendError("lost", "context lost");
    const gl = this.gl;
    const [w, h] = plate.tiles[index].size;
    this._drain();
    const tex = this._texture(w, h, gl.RGBA16F, "rgba16float", gl.NEAREST);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RGBA, gl.HALF_FLOAT, half);
    if (this._drain()) {
      this._deleteTexture(tex);
      throw new BackendError("oom", `out of GPU memory while uploading tile ${index} (${w} x ${h})`);
    }
    if (gl.isContextLost()) throw new BackendError("lost", "context lost");
    this._deleteTexture(plate.tex[index]);
    plate.tex[index] = tex;
  }

  destroyPlate(plate) {
    if (!plate || plate.destroyed) return;
    plate.destroyed = true;
    if (plate.generation !== this._generation || this.gl.isContextLost()) return; // resources died with the context
    for (const t of plate.tex) this._deleteTexture(t);
    plate.tex.fill(null);
    for (const key of ["acc", "scratch", "dl", "edge"]) {
      this._deleteTarget(plate[key]);
      plate[key] = null;
    }
    this._destroyGlare(plate);
  }

  /** Create the plate's render targets now (rejects with "oom" when the GPU cannot provide them). */
  async prepare(plate) {
    if (this.lost || plate.destroyed || plate.generation !== this._generation) throw new BackendError("lost", "context lost");
    if (plate.acc) return;
    this._createTargets(plate);
  }

  _createTargets(plate) {
    const gl = this.gl;
    this._drain();
    try {
      plate.acc = this._target(plate.width, plate.height, this.accumFormat);
      const [sw, sh] = plate.plan.scratch;
      if (sw && sh) plate.scratch = this._target(sw, sh, this.accumFormat);
      plate.dl = this._target(plate.width, plate.height, this.dlFormat);
      plate.edge = this._target(4, 1, "rgba16float");
      if (this._drain()) throw new BackendError("oom", `out of GPU memory for the ${plate.width} x ${plate.height} render targets`);
    } catch (err) {
      for (const key of ["acc", "scratch", "dl", "edge"]) {
        this._deleteTarget(plate[key]);
        plate[key] = null;
      }
      throw err;
    } finally {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }
  }

  _ensureTargets(plate) {
    if (plate.acc) return;
    try {
      this._createTargets(plate);
    } catch (err) {
      if (this.onError) this.onError({ code: err.code === "oom" ? "oom" : "gpu", message: err.message, plate });
      throw err;
    }
  }

  // ------------------------------------------------------------------------------------------------------
  // accumulate

  _begin(target, clear) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.fbo : null);
    gl.viewport(0, 0, target ? target.width : gl.drawingBufferWidth, target ? target.height : gl.drawingBufferHeight);
    if (clear) gl.clear(gl.COLOR_BUFFER_BIT);
  }

  _drawItem(plate, it) {
    const gl = this.gl;
    if (it.type === "batch") {
      const p = this.programs.batch;
      gl.useProgram(p.prog);
      gl.uniform4f(p.u.uRect, it.rect[0], it.rect[1], it.rect[2], it.rect[3]);
      gl.uniform2f(p.u.uTsize, it.tsize[0], it.tsize[1]);
      gl.uniform4fv(p.u.uW, it.w);
      for (let k = 0; k < BATCH; k++) {
        const t = it.tiles[k];
        gl.activeTexture(gl.TEXTURE0 + k);
        gl.bindTexture(gl.TEXTURE_2D, (t !== undefined && plate.tex[t]) || this.dummy);
      }
    } else {
      const p = this.programs.stretch;
      gl.useProgram(p.prog);
      gl.uniform4f(p.u.uRect, it.rect[0], it.rect[1], it.rect[2], it.rect[3]);
      gl.uniform2f(p.u.uTsize, it.tsize[0], it.tsize[1]);
      gl.uniform2f(p.u.uSrc, it.src[0], it.src[1]);
      gl.uniform3fv(p.u.uWeight, it.w);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, it.tile >= 0 ? plate.tex[it.tile] || this.dummy : plate.scratch.texture);
    }
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  _accumulate(plate, weights) {
    const gl = this.gl;
    this._ensureTargets(plate);
    for (const it of plate.items) {
      if (it.type === "batch") {
        let active = false;
        for (let k = 0; k < BATCH; k++) {
          const t = it.tiles[k];
          if (t !== undefined && plate.tex[t] && weights[4 * t + 3] !== 0) {
            it.w[4 * k] = weights[4 * t];
            it.w[4 * k + 1] = weights[4 * t + 1];
            it.w[4 * k + 2] = weights[4 * t + 2];
            it.w[4 * k + 3] = 1;
            active = true;
          } else {
            it.w[4 * k] = it.w[4 * k + 1] = it.w[4 * k + 2] = it.w[4 * k + 3] = 0;
          }
        }
        it.active = active;
      } else if (it.tile >= 0) {
        const t = it.tile;
        it.active = !!plate.tex[t] && weights[4 * t + 3] !== 0;
        for (let c = 0; c < 3; c++) it.w[c] = it.active ? weights[4 * t + c] : 0;
      }
    }
    for (const g of plate.groups) {
      g.active = g.members.some((m) => m.active);
      g.stretch.active = g.active;
    }
    gl.enable(gl.BLEND);
    // Small contributions first (see orderOps). The scratch target is shared by all groups: it is filled
    // right before the group's stretch into the accumulation target.
    let first = true;
    let onAcc = false;
    const accPass = () => {
      this._begin(plate.acc, first);
      first = false;
      onAcc = true;
    };
    for (const op of orderOps(plate, weights)) {
      if (op.group) {
        this._begin(plate.scratch, true);
        onAcc = false;
        for (const m of op.group.members) if (m.active) this._drawItem(plate, m);
      }
      if (!onAcc) accPass();
      this._drawItem(plate, op.item);
    }
    if (first) accPass(); // nothing is lit: the target is cleared
    gl.disable(gl.BLEND);
    plate.accValid = true;
  }

  // ------------------------------------------------------------------------------------------------------
  // glare + display transform

  _destroyGlare(plate) {
    const g = plate.glare;
    if (!g) return;
    for (const l of g.levels) this._deleteTarget(l);
    for (const k of g.kernels) {
      this._deleteTarget(k.tmp);
      this._deleteTarget(k.out);
    }
    plate.glare = null;
  }

  _ensureGlare(plate, plan) {
    if (plate.glare && plate.glare.signature === plan.signature) return plate.glare;
    this._destroyGlare(plate);
    const gl = this.gl;
    const levels = plan.levels.map((l) => ({ ...this._target(l.width, l.height, "rgba16float"), level: l.level, pad: l.pad }));
    const kernels = plan.kernels.map((k) => ({
      tmp: this._target(k.width, k.height, "rgba16float"),
      // the cubic B-spline upsample of pyramid kernels uses bilinear taps
      out: this._target(k.width, k.height, "rgba16float", k.level === 0 ? gl.NEAREST : gl.LINEAR),
      radius: k.radius,
      weights: new Float32Array(GLARE_MAX_RADIUS + 1).fill(0),
      level: k.level,
      info: { mode: k.level === 0 ? 1 : 2, width: k.width, height: k.height, pad: k.pad, level: k.level, gain: k.gain },
    }));
    plan.kernels.forEach((k, n) => kernels[n].weights.set(k.weights));
    plate.glare = { signature: plan.signature, levels, kernels };
    return plate.glare;
  }

  _develop(plate, state) {
    const gl = this.gl;
    this._ensureTargets(plate);
    const glare = this._ensureGlare(plate, state.glare);
    gl.disable(gl.BLEND);
    gl.activeTexture(gl.TEXTURE0);
    const P = this.programs;
    // pyramid
    for (const l of glare.levels) {
      const first = l.level === 1;
      this._begin(l, false);
      gl.useProgram(P.down.prog);
      gl.uniform4i(P.down.u.uP, first ? 0 : l.pad, l.pad, first ? 1 : 0, 0);
      gl.bindTexture(gl.TEXTURE_2D, first ? plate.acc.texture : glare.levels[l.level - 2].texture);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    // separable Gaussian per kernel
    gl.useProgram(P.blur.prog);
    for (const k of glare.kernels) {
      gl.uniform1fv(P.blur.u.uWt, k.weights);
      this._begin(k.tmp, false);
      gl.uniform4i(P.blur.u.uDir, 1, 0, k.radius, k.level === 0 ? 1 : 0);
      gl.bindTexture(gl.TEXTURE_2D, k.level === 0 ? plate.acc.texture : glare.levels[k.level - 1].texture);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      this._begin(k.out, false);
      gl.uniform4i(P.blur.u.uDir, 0, 1, k.radius, 0);
      gl.bindTexture(gl.TEXTURE_2D, k.tmp.texture);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    // display transform
    this._begin(plate.dl, false);
    gl.useProgram(P.display.prog);
    gl.uniform4fv(P.display.u.uU, packDisplayUniforms(state, glare.kernels.map((k) => k.info)));
    gl.bindTexture(gl.TEXTURE_2D, plate.acc.texture);
    for (let k = 0; k < GLARE_MAX_KERNELS; k++) {
      gl.activeTexture(gl.TEXTURE1 + k);
      gl.bindTexture(gl.TEXTURE_2D, glare.kernels[k] ? glare.kernels[k].out.texture : this.dummy);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    // edge band means
    this._begin(plate.edge, false);
    gl.useProgram(P.edge.prog);
    gl.uniform3f(P.edge.u.uP, plate.width, plate.height, edgeBandThickness(plate.width, plate.height));
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, plate.dl.texture);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    plate.dlValid = true;
  }

  // ------------------------------------------------------------------------------------------------------
  // present

  _present(plate, view) {
    const gl = this.gl;
    const P = this.programs.present;
    this._begin(null, false);
    gl.disable(gl.BLEND);
    gl.useProgram(P.prog);
    gl.uniform4fv(P.u.uP, packPresentUniforms(plate, view, { ditherLsb: 1 / 255, maxEncoded: 1 }));
    gl.uniform1f(P.u.uCanvasH, gl.drawingBufferHeight);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, plate.dl.texture);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, plate.edge.texture);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.noise);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.activeTexture(gl.TEXTURE0);
    return true;
  }

  /** See WebGPUBackend.render(). */
  render(job) {
    if (this.lost || this._destroyed || this.gl.isContextLost()) return false;
    const plate = job.plate;
    if (!plate || plate.destroyed || plate.generation !== this._generation) return false;
    try {
      if (job.weights) this._accumulate(plate, job.weights);
      if (job.display && plate.accValid) this._develop(plate, job.display);
      let presented = false;
      if (job.view && plate.dlValid && this.canvas.width > 0 && this.canvas.height > 0) presented = this._present(plate, job.view);
      return presented;
    } catch (err) {
      if (err instanceof BackendError) return false; // reported through onError by _ensureTargets
      throw err;
    }
  }

  // ------------------------------------------------------------------------------------------------------
  // readback

  async _read(target) {
    if (this.lost || !target) throw new BackendError("lost", "nothing to read");
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
    const px = this._readPixels(target.width, target.height);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (!px) throw new BackendError("internal", "float readback is not supported by this WebGL2 implementation");
    return rgbaToRgb(px, target.width, target.height, target.width * 4);
  }

  readAccumulation(plate) {
    return this._read(plate.accValid ? plate.acc : null);
  }

  readDisplayLinear(plate) {
    return this._read(plate.dlValid ? plate.dl : null);
  }

  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    this.canvas.removeEventListener("webglcontextlost", this._handleLost);
    this.canvas.removeEventListener("webglcontextrestored", this._handleRestored);
    const gl = this.gl;
    if (gl && !gl.isContextLost()) {
      for (const tex of this._textures.keys()) gl.deleteTexture(tex);
    }
    this._textures.clear();
  }
}
