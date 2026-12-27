// WebGPU compositor (primary backend). See backend-common.js for the contract and shaders-wgsl.js for the
// passes:
//
//   accumulate   weights -> float accumulation target (additive, exact texel fetches)
//   develop      glare pyramid, display transform -> display-linear target (rgba32float), edge band means
//   present      viewport resampling, edge fill, HDR strip, encoding, dither -> canvas

import { BATCH, buildItems, buildPlan } from "./plan.js";
import { GLARE_MAX_KERNELS } from "./display-params.js";
import { halfToFloatTable } from "./half.js";
import { BLUE_NOISE_SIZE, blueNoiseBytes } from "./bluenoise.js";
import { edgeBandThickness } from "./viewport.js";
import {
  BackendError,
  BYTES_PER_PIXEL,
  DISPLAY_UNIFORM_FLOATS,
  halfRgbaToRgb,
  orderOps,
  packDisplayUniforms,
  packPresentUniforms,
  rgbaToRgb,
} from "./backend-common.js";
import * as WGSL from "./shaders-wgsl.js";

const SLOT_BYTES = 512; // uniform slot per draw item; a multiple of minUniformBufferOffsetAlignment (256)
const SLOT_FLOATS = SLOT_BYTES / 4;
const BATCH_UNIFORM_BYTES = 32 + 16 * BATCH;
const STRETCH_UNIFORM_BYTES = 64;

const ADD_BLEND = {
  color: { srcFactor: "one", dstFactor: "one", operation: "add" },
  alpha: { srcFactor: "one", dstFactor: "one", operation: "add" },
};

/**
 * @param {HTMLCanvasElement} canvas
 * @param {object} [options]
 * @param {"auto"|"rgba32float"|"rgba16float"} [options.accumFormat] force the accumulation format (tests)
 * @param {boolean} [options.allowFallbackAdapter] accept a software adapter (default true)
 * @param {(adapterInfo: object) => boolean} [options.accept] called with the adapter info before the canvas is
 *        touched; returning false abandons WebGPU (the engine uses it to prefer hardware WebGL2 over a software
 *        WebGPU adapter)
 * @returns {Promise<WebGPUBackend>} rejects with BackendError("unavailable") when WebGPU cannot be used;
 *          the canvas is untouched in that case, so a WebGL2 context can still be created on it
 */
export async function createWebGPUBackend(canvas, options = {}) {
  const backend = new WebGPUBackend(canvas, options);
  await backend._init();
  return backend;
}

class WebGPUBackend {
  constructor(canvas, options) {
    this.kind = "webgpu";
    this.canvas = canvas;
    this.options = options;
    this.device = null;
    this.adapter = null;
    this.ctx = null;
    this.lost = false;
    this.onLost = null;
    this.onRestorable = null;
    this.onError = null;
    this.adapterInfo = {};
    this.limits = {};
    this.accumFormat = "rgba16float";
    // The display-linear target is 32-bit float (renderable in WebGPU core; it is never blended or filtered):
    // a 16-bit target would add up to one half-float step (2e-3 at peak 4) to the display error.
    this.dlFormat = "rgba32float";
    this.canvasConfig = { format: null, colorSpace: "srgb", hdr: false, toneMapping: "standard" };
    this._wantCanvas = { hdr: false, colorSpace: "srgb" };
    this._textures = new Map(); // GPUTexture -> bytes
    this._presentPipelines = new Map();
    this._destroyed = false;
    this._generation = 0;
  }

  // ------------------------------------------------------------------------------------------------------
  // device

  async _acquireDevice() {
    const gpu = typeof navigator !== "undefined" ? navigator.gpu : undefined;
    if (!gpu) {
      throw new BackendError("unavailable", "WebGPU is not available (navigator.gpu is missing; it needs a secure context)");
    }
    let adapter = null;
    try {
      adapter = await gpu.requestAdapter({ powerPreference: "high-performance" });
      if (!adapter && this.options.allowFallbackAdapter !== false) {
        adapter = await gpu.requestAdapter({ forceFallbackAdapter: true });
      }
    } catch (err) {
      throw new BackendError("unavailable", `WebGPU adapter request failed: ${err && err.message}`);
    }
    if (!adapter) throw new BackendError("unavailable", "no WebGPU adapter");

    const want32 = this.options.accumFormat !== "rgba16float";
    const blend32 = adapter.features.has("float32-blendable");
    const requiredFeatures = want32 && blend32 ? ["float32-blendable"] : [];
    const requiredLimits = {};
    const lim = adapter.limits;
    if (lim.maxTextureDimension2D > 8192) requiredLimits.maxTextureDimension2D = Math.min(lim.maxTextureDimension2D, 16384);
    if (lim.maxBufferSize > 268435456) requiredLimits.maxBufferSize = Math.min(lim.maxBufferSize, 1073741824);
    let device;
    try {
      device = await adapter.requestDevice({ requiredFeatures, requiredLimits, label: "defcon-board" });
    } catch (err) {
      throw new BackendError("unavailable", `WebGPU device request failed: ${err && err.message}`);
    }
    const info = adapter.info || {};
    this.adapter = adapter;
    this.device = device;
    this.adapterInfo = {
      vendor: info.vendor || "",
      architecture: info.architecture || "",
      device: info.device || "",
      description: info.description || "",
      fallback: !!(info.isFallbackAdapter || adapter.isFallbackAdapter),
    };
    this.float32Blendable = requiredFeatures.length > 0;
    this.accumFormat = this.float32Blendable ? "rgba32float" : "rgba16float";
    this.limits = {
      maxTextureSize: device.limits.maxTextureDimension2D,
      maxTexturesPerDraw: BATCH,
      maxBufferSize: device.limits.maxBufferSize,
      float32Blendable: blend32,
      float32Filterable: adapter.features.has("float32-filterable"),
    };
    const generation = ++this._generation;
    device.lost.then((lostInfo) => {
      if (this._destroyed || generation !== this._generation) return;
      this.lost = true;
      if (this.onLost) this.onLost({ reason: lostInfo.reason || "unknown", message: lostInfo.message || "" });
      // A new device can be requested right away.
      if (this.onRestorable) this.onRestorable();
    });
    device.addEventListener("uncapturederror", (ev) => {
      const message = ev.error && ev.error.message ? ev.error.message : String(ev.error);
      const oom = typeof GPUOutOfMemoryError !== "undefined" && ev.error instanceof GPUOutOfMemoryError;
      if (this.onError) this.onError({ code: oom ? "oom" : "gpu", message });
    });
  }

  async _setupDevice() {
    const d = this.device;
    d.pushErrorScope("validation");
    const tex = (sampleType) => ({ visibility: GPUShaderStage.FRAGMENT, texture: { sampleType } });
    const ubo = (visibility) => ({ visibility, buffer: { type: "uniform" } });
    const VF = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
    const F = GPUShaderStage.FRAGMENT;
    const withBindings = (entries) => entries.map((e, binding) => ({ binding, ...e }));
    const layouts = {
      batch: d.createBindGroupLayout({
        label: "batch",
        entries: withBindings([ubo(VF), ...Array.from({ length: BATCH }, () => tex("unfilterable-float"))]),
      }),
      stretch: d.createBindGroupLayout({ label: "stretch", entries: withBindings([ubo(VF), tex("unfilterable-float")]) }),
      filter: d.createBindGroupLayout({ label: "filter", entries: withBindings([ubo(F), tex("unfilterable-float")]) }),
      display: d.createBindGroupLayout({
        label: "display",
        entries: withBindings([
          ubo(F),
          tex("unfilterable-float"),
          ...Array.from({ length: GLARE_MAX_KERNELS }, () => tex("float")),
          { visibility: F, sampler: { type: "filtering" } },
        ]),
      }),
      present: d.createBindGroupLayout({
        label: "present",
        entries: withBindings([ubo(F), tex("unfilterable-float"), tex("unfilterable-float"), tex("float")]),
      }),
    };
    this.layouts = layouts;
    const pipeline = (label, code, layout, target, topology = "triangle-list") => {
      const module = d.createShaderModule({ label, code });
      return d.createRenderPipeline({
        label,
        layout: d.createPipelineLayout({ bindGroupLayouts: [layout] }),
        vertex: { module, entryPoint: "vs" },
        fragment: { module, entryPoint: "fs", targets: [target] },
        primitive: { topology },
      });
    };
    const accTarget = { format: this.accumFormat, blend: ADD_BLEND };
    const half = { format: "rgba16float" };
    this.pipelines = {
      batch: pipeline("batch", WGSL.BATCH_WGSL, layouts.batch, accTarget, "triangle-strip"),
      stretch: pipeline("stretch", WGSL.STRETCH_WGSL, layouts.stretch, accTarget, "triangle-strip"),
      down: pipeline("down", WGSL.DOWN_WGSL, layouts.filter, half),
      blur: pipeline("blur", WGSL.BLUR_WGSL, layouts.filter, half),
      display: pipeline("display", WGSL.DISPLAY_WGSL, layouts.display, { format: this.dlFormat }),
      edge: pipeline("edge", WGSL.EDGE_WGSL, layouts.filter, half),
    };
    this._presentModule = d.createShaderModule({ label: "present", code: WGSL.PRESENT_WGSL });
    this._presentPipelines.clear();
    const error = await d.popErrorScope();
    if (error) throw new BackendError("unavailable", `WebGPU pipeline setup failed: ${error.message}`);

    this.sampler = d.createSampler({ magFilter: "linear", minFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" });
    this.dummy = this._createTexture("dummy", 1, 1, "rgba16float", GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST);
    d.queue.writeTexture({ texture: this.dummy }, new Uint16Array(4), { bytesPerRow: 8 }, [1, 1]);
    this.dummyView = this.dummy.createView();
    this.noise = this._createTexture("noise", BLUE_NOISE_SIZE, BLUE_NOISE_SIZE, "r8unorm", GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST);
    d.queue.writeTexture({ texture: this.noise }, blueNoiseBytes(), { bytesPerRow: BLUE_NOISE_SIZE }, [BLUE_NOISE_SIZE, BLUE_NOISE_SIZE]);
    this.noiseView = this.noise.createView();
    this.presentUniform = d.createBuffer({ label: "present", size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this._presentBind = null;
  }

  async _init() {
    await this._acquireDevice();
    try {
      if (typeof this.options.accept === "function" && !this.options.accept(this.adapterInfo)) {
        throw new BackendError("unavailable", "the WebGPU adapter was declined");
      }
      await this._setupDevice();
    } catch (err) {
      this._destroyed = true;
      this.device.destroy();
      throw err;
    }
    // Check presentation on a scratch canvas first: once the real canvas has a webgpu context it cannot be
    // used for WebGL2 any more.
    try {
      const probe = document.createElement("canvas");
      probe.width = probe.height = 4;
      const pctx = probe.getContext("webgpu");
      if (!pctx) throw new Error("no webgpu canvas context");
      pctx.configure({ device: this.device, format: navigator.gpu.getPreferredCanvasFormat(), alphaMode: "opaque" });
      pctx.unconfigure();
    } catch (err) {
      this._destroyed = true;
      this.device.destroy();
      throw new BackendError("unavailable", `WebGPU cannot present to a canvas: ${err && err.message}`);
    }
    let ctx = null;
    try {
      ctx = this.canvas.getContext("webgpu");
    } catch {
      ctx = null;
    }
    if (!ctx) {
      this._destroyed = true;
      this.device.destroy();
      throw new BackendError("unavailable", "the canvas did not provide a webgpu context");
    }
    this.ctx = ctx;
    const cfg = this.configureCanvas({ hdr: false, colorSpace: "srgb" });
    if (!cfg.format) throw new BackendError("unavailable", `canvas configuration failed: ${cfg.error || "unknown error"}`);
  }

  async restore() {
    if (this._destroyed) throw new BackendError("lost", "backend destroyed");
    this._textures.clear();
    await this._acquireDevice();
    await this._setupDevice();
    this.lost = false;
    this.configureCanvas(this._wantCanvas);
  }

  simulateLoss() {
    if (this.device) this.device.destroy();
  }

  // ------------------------------------------------------------------------------------------------------
  // canvas

  /**
   * Configure the canvas. HDR: rgba16float, display-p3, extended tone mapping (spec section 5); falls back to
   * the 8-bit configuration when the browser does not accept it.
   * @returns {{format: string|null, colorSpace: string, hdr: boolean, toneMapping: string, error?: string}}
   */
  configureCanvas(want) {
    this._wantCanvas = { hdr: !!want.hdr, colorSpace: want.colorSpace === "display-p3" ? "display-p3" : "srgb" };
    const tryConfigure = (cfg) => {
      try {
        this.ctx.configure({ device: this.device, alphaMode: "opaque", ...cfg });
      } catch (err) {
        return { error: String(err && err.message) };
      }
      const got = typeof this.ctx.getConfiguration === "function" ? this.ctx.getConfiguration() : null;
      return { got };
    };
    let result = null;
    if (this._wantCanvas.hdr) {
      const r = tryConfigure({ format: "rgba16float", colorSpace: "display-p3", toneMapping: { mode: "extended" } });
      // Without getConfiguration() there is no way to tell whether tone mapping was understood: treat as SDR.
      const ok = !r.error && r.got && r.got.format === "rgba16float" && r.got.toneMapping && r.got.toneMapping.mode === "extended";
      if (ok) {
        result = { format: "rgba16float", colorSpace: r.got.colorSpace || "display-p3", hdr: true, toneMapping: "extended" };
      }
    }
    if (!result) {
      const format = navigator.gpu.getPreferredCanvasFormat();
      let space = this._wantCanvas.colorSpace;
      let r = tryConfigure({ format, colorSpace: space });
      if (r.error || (r.got && r.got.colorSpace && r.got.colorSpace !== space)) {
        space = "srgb";
        r = tryConfigure({ format, colorSpace: "srgb" });
      }
      if (r.error) {
        this.canvasConfig = { format: null, colorSpace: "srgb", hdr: false, toneMapping: "standard", error: r.error };
        return this.canvasConfig;
      }
      result = { format, colorSpace: space, hdr: false, toneMapping: "standard" };
    }
    this.canvasConfig = result;
    return result;
  }

  _presentPipeline(format) {
    let p = this._presentPipelines.get(format);
    if (!p) {
      p = this.device.createRenderPipeline({
        label: `present-${format}`,
        layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.layouts.present] }),
        vertex: { module: this._presentModule, entryPoint: "vs" },
        fragment: { module: this._presentModule, entryPoint: "fs", targets: [{ format }] },
        primitive: { topology: "triangle-list" },
      });
      this._presentPipelines.set(format, p);
    }
    return p;
  }

  // ------------------------------------------------------------------------------------------------------
  // textures

  _createTexture(label, width, height, format, usage) {
    const t = this.device.createTexture({ label, size: [width, height], format, usage });
    this._textures.set(t, width * height * BYTES_PER_PIXEL[format]);
    return t;
  }

  _destroyTexture(t) {
    if (!t) return;
    this._textures.delete(t);
    try {
      t.destroy();
    } catch {
      /* device gone */
    }
  }

  _target(label, width, height, format, readable = true) {
    const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | (readable ? GPUTextureUsage.COPY_SRC : 0);
    const texture = this._createTexture(label, width, height, format, usage);
    return { texture, view: texture.createView(), width, height, format };
  }

  gpuBytes() {
    let n = 0;
    for (const b of this._textures.values()) n += b;
    const c = this.canvas;
    const cbpp = this.canvasConfig.hdr ? 8 : 4;
    return n + 2 * c.width * c.height * cbpp; // swap chain: front + back
  }

  // ------------------------------------------------------------------------------------------------------
  // plates

  createPlate(desc) {
    const d = this.device;
    const { width, height, tiles } = desc;
    const plan = buildPlan(tiles, BATCH);
    const { items, groups, ops } = buildItems(plan, width, height);
    // Each item gets a slot in one uniform buffer and, once its tiles are there, a bind group.
    const itemsOfTile = tiles.map(() => []);
    const udata = new Float32Array(Math.max(1, items.length) * SLOT_FLOATS);
    items.forEach((it, slot) => {
      it.slot = slot;
      it.bind = null;
      it.active = false;
      const o = slot * SLOT_FLOATS;
      udata.set(it.rect, o);
      udata[o + 4] = it.tsize[0];
      udata[o + 5] = it.tsize[1];
      if (it.type === "stretch") {
        udata[o + 8] = it.src[0];
        udata[o + 9] = it.src[1];
        if (it.tile >= 0) itemsOfTile[it.tile].push(it);
      } else {
        for (const t of it.tiles) itemsOfTile[t].push(it);
      }
    });
    const plate = {
      width,
      height,
      tiles,
      plan,
      items,
      groups,
      ops,
      itemsOfTile,
      udata,
      ubuf: d.createBuffer({ label: "items", size: udata.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
      tex: tiles.map(() => null),
      views: tiles.map(() => null),
      acc: null,
      scratch: null,
      dl: null,
      edge: null,
      edgeBind: null,
      edgeUniform: null,
      displayUniform: null,
      displayBind: null,
      glare: null,
      accValid: false,
      dlValid: false,
      destroyed: false,
      generation: this._generation,
    };
    return plate;
  }

  /**
   * Upload one decoded tile (RGBA half floats). Resolves when the GPU has accepted it.
   * @param {object} plate
   * @param {number} index tile index
   * @param {Uint16Array} half width * height * 4 values
   */
  async uploadTile(plate, index, half) {
    if (this.lost || plate.destroyed || plate.generation !== this._generation) throw new BackendError("lost", "device lost");
    const d = this.device;
    const [w, h] = plate.tiles[index].size;
    d.pushErrorScope("out-of-memory");
    const texture = this._createTexture(`tile ${index}`, w, h, "rgba16float", GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST);
    d.queue.writeTexture({ texture }, half, { bytesPerRow: w * 8, rowsPerImage: h }, [w, h]);
    let error = null;
    try {
      error = await d.popErrorScope();
    } catch {
      this._destroyTexture(texture);
      throw new BackendError("lost", "device lost during upload");
    }
    if (error) {
      this._destroyTexture(texture);
      throw new BackendError("oom", `out of GPU memory while uploading tile ${index} (${w} x ${h})`);
    }
    if (this.lost || plate.destroyed || plate.generation !== this._generation) {
      this._destroyTexture(texture);
      throw new BackendError("lost", "plate destroyed during upload");
    }
    this._destroyTexture(plate.tex[index]);
    plate.tex[index] = texture;
    plate.views[index] = texture.createView();
    for (const it of plate.itemsOfTile[index]) it.bind = null;
  }

  destroyPlate(plate) {
    if (!plate || plate.destroyed) return;
    plate.destroyed = true;
    for (const t of plate.tex) this._destroyTexture(t);
    plate.tex.fill(null);
    for (const key of ["acc", "scratch", "dl", "edge"]) {
      if (plate[key]) this._destroyTexture(plate[key].texture);
      plate[key] = null;
    }
    this._destroyGlare(plate);
    for (const b of [plate.ubuf, plate.edgeUniform, plate.displayUniform]) {
      try {
        if (b) b.destroy();
      } catch {
        /* device gone */
      }
    }
  }

  /** Create the plate's render targets now and wait until the GPU has confirmed them (rejects with "oom"). */
  async prepare(plate) {
    if (this.lost || plate.destroyed || plate.generation !== this._generation) throw new BackendError("lost", "device lost");
    if (plate.acc) return;
    const d = this.device;
    d.pushErrorScope("out-of-memory");
    this._createTargets(plate);
    let error = null;
    try {
      error = await d.popErrorScope();
    } catch {
      throw new BackendError("lost", "device lost");
    }
    if (this.lost) throw new BackendError("lost", "device lost");
    if (error) {
      for (const key of ["acc", "scratch", "dl", "edge"]) {
        if (plate[key]) this._destroyTexture(plate[key].texture);
        plate[key] = null;
      }
      throw new BackendError("oom", `out of GPU memory for the ${plate.width} x ${plate.height} render targets`);
    }
  }

  _ensureTargets(plate) {
    if (plate.acc) return;
    const d = this.device;
    d.pushErrorScope("out-of-memory");
    this._createTargets(plate);
    d.popErrorScope().then((error) => {
      if (error && this.onError) {
        this.onError({ code: "oom", message: `out of GPU memory for the ${plate.width} x ${plate.height} render targets`, plate });
      }
    });
  }

  _createTargets(plate) {
    const d = this.device;
    plate.acc = this._target("accumulation", plate.width, plate.height, this.accumFormat);
    const [sw, sh] = plate.plan.scratch;
    if (sw && sh) plate.scratch = this._target("scratch", sw, sh, this.accumFormat, false);
    plate.dl = this._target("display-linear", plate.width, plate.height, this.dlFormat);
    plate.edge = this._target("edge", 4, 1, "rgba16float", false);
    plate.edgeUniform = d.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    d.queue.writeBuffer(plate.edgeUniform, 0, new Float32Array([plate.width, plate.height, edgeBandThickness(plate.width, plate.height), 0]));
    plate.edgeBind = d.createBindGroup({
      layout: this.layouts.filter,
      entries: [
        { binding: 0, resource: { buffer: plate.edgeUniform } },
        { binding: 1, resource: plate.dl.view },
      ],
    });
    plate.displayUniform = d.createBuffer({ size: DISPLAY_UNIFORM_FLOATS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  }

  _itemBind(plate, it) {
    if (it.bind) return it.bind;
    const d = this.device;
    if (it.type === "batch") {
      const entries = [{ binding: 0, resource: { buffer: plate.ubuf, offset: it.slot * SLOT_BYTES, size: BATCH_UNIFORM_BYTES } }];
      for (let k = 0; k < BATCH; k++) {
        const t = it.tiles[k];
        entries.push({ binding: k + 1, resource: (t !== undefined && plate.views[t]) || this.dummyView });
      }
      it.bind = d.createBindGroup({ layout: this.layouts.batch, entries });
    } else {
      const view = it.tile >= 0 ? plate.views[it.tile] || this.dummyView : plate.scratch.view;
      it.bind = d.createBindGroup({
        layout: this.layouts.stretch,
        entries: [
          { binding: 0, resource: { buffer: plate.ubuf, offset: it.slot * SLOT_BYTES, size: STRETCH_UNIFORM_BYTES } },
          { binding: 1, resource: view },
        ],
      });
    }
    return it.bind;
  }

  // ------------------------------------------------------------------------------------------------------
  // accumulate

  _accumulate(enc, plate, weights) {
    const d = this.device;
    this._ensureTargets(plate);
    const u = plate.udata;
    for (const it of plate.items) {
      const o = it.slot * SLOT_FLOATS;
      if (it.type === "batch") {
        let active = false;
        for (let k = 0; k < BATCH; k++) {
          const t = it.tiles[k];
          const b = o + 8 + 4 * k;
          if (t !== undefined && plate.tex[t] && weights[4 * t + 3] !== 0) {
            u[b] = weights[4 * t];
            u[b + 1] = weights[4 * t + 1];
            u[b + 2] = weights[4 * t + 2];
            u[b + 3] = 1;
            active = true;
          } else {
            u[b] = u[b + 1] = u[b + 2] = u[b + 3] = 0;
          }
        }
        it.active = active;
      } else if (it.tile >= 0) {
        const t = it.tile;
        it.active = !!plate.tex[t] && weights[4 * t + 3] !== 0;
        u[o + 12] = it.active ? weights[4 * t] : 0;
        u[o + 13] = it.active ? weights[4 * t + 1] : 0;
        u[o + 14] = it.active ? weights[4 * t + 2] : 0;
      }
    }
    for (const g of plate.groups) {
      g.active = g.members.some((m) => m.active);
      g.stretch.active = g.active;
      const o = g.stretch.slot * SLOT_FLOATS;
      u[o + 12] = u[o + 13] = u[o + 14] = 1;
    }
    d.queue.writeBuffer(plate.ubuf, 0, u);

    const draw = (pass, it) => {
      pass.setPipeline(it.type === "batch" ? this.pipelines.batch : this.pipelines.stretch);
      pass.setBindGroup(0, this._itemBind(plate, it));
      pass.draw(4);
    };
    const zero = { r: 0, g: 0, b: 0, a: 0 };
    // Small contributions first (see orderOps): the scratch target is shared by all groups, so a scratch
    // pass is inserted before each group's stretch.
    let pass = null;
    let first = true;
    const accPass = () => {
      pass = enc.beginRenderPass({
        colorAttachments: [{ view: plate.acc.view, loadOp: first ? "clear" : "load", storeOp: "store", clearValue: zero }],
      });
      first = false;
    };
    for (const op of orderOps(plate, weights)) {
      if (op.group) {
        if (pass) pass.end();
        pass = enc.beginRenderPass({
          colorAttachments: [{ view: plate.scratch.view, loadOp: "clear", storeOp: "store", clearValue: zero }],
        });
        for (const m of op.group.members) if (m.active) draw(pass, m);
        pass.end();
        pass = null;
      }
      if (!pass) accPass();
      draw(pass, op.item);
    }
    if (!pass) accPass(); // nothing is lit: the target is cleared
    pass.end();
    plate.accValid = true;
  }

  // ------------------------------------------------------------------------------------------------------
  // glare + display transform

  _destroyGlare(plate) {
    const g = plate.glare;
    if (!g) return;
    for (const l of g.levels) {
      this._destroyTexture(l.texture);
      l.uniform.destroy();
    }
    for (const k of g.kernels) {
      this._destroyTexture(k.tmp.texture);
      this._destroyTexture(k.out.texture);
      k.uniformH.destroy();
      k.uniformV.destroy();
    }
    plate.glare = null;
    plate.displayBind = null;
  }

  _ensureGlare(plate, plan) {
    if (plate.glare && plate.glare.signature === plan.signature) return plate.glare;
    this._destroyGlare(plate);
    const d = this.device;
    const filterBind = (uniform, view) =>
      d.createBindGroup({
        layout: this.layouts.filter,
        entries: [
          { binding: 0, resource: { buffer: uniform } },
          { binding: 1, resource: view },
        ],
      });
    const levels = [];
    for (const l of plan.levels) {
      const t = this._target(`glare level ${l.level}`, l.width, l.height, "rgba16float", false);
      const uniform = d.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      const first = l.level === 1;
      d.queue.writeBuffer(uniform, 0, new Int32Array([first ? 0 : l.pad, l.pad, first ? 1 : 0, 0]));
      const srcView = first ? plate.acc.view : levels[l.level - 2].view;
      levels.push({ ...t, uniform, bind: filterBind(uniform, srcView) });
    }
    const kernels = plan.kernels.map((k, n) => {
      const tmp = this._target(`glare ${n} h`, k.width, k.height, "rgba16float", false);
      const out = this._target(`glare ${n}`, k.width, k.height, "rgba16float", false);
      const make = (dx, dy, clampNegative) => {
        const data = new ArrayBuffer(80);
        new Int32Array(data, 0, 4).set([dx, dy, k.radius, clampNegative ? 1 : 0]);
        new Float32Array(data, 16, 16).set(k.weights);
        const uniform = d.createBuffer({ size: 80, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        d.queue.writeBuffer(uniform, 0, data);
        return uniform;
      };
      const src = k.level === 0 ? plate.acc.view : levels[k.level - 1].view;
      const uniformH = make(1, 0, k.level === 0);
      const uniformV = make(0, 1, false);
      return {
        tmp,
        out,
        uniformH,
        uniformV,
        bindH: filterBind(uniformH, src),
        bindV: filterBind(uniformV, tmp.view),
        info: { mode: k.level === 0 ? 1 : 2, width: k.width, height: k.height, pad: k.pad, level: k.level, gain: k.gain },
      };
    });
    plate.glare = { signature: plan.signature, levels, kernels };
    plate.displayBind = null;
    return plate.glare;
  }

  _develop(enc, plate, state) {
    const d = this.device;
    this._ensureTargets(plate);
    const glare = this._ensureGlare(plate, state.glare);
    const full = (target, pipeline, bind) => {
      const pass = enc.beginRenderPass({
        colorAttachments: [{ view: target.view, loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 1 } }],
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bind);
      pass.draw(3);
      pass.end();
    };
    for (const l of glare.levels) full(l, this.pipelines.down, l.bind);
    for (const k of glare.kernels) {
      full(k.tmp, this.pipelines.blur, k.bindH);
      full(k.out, this.pipelines.blur, k.bindV);
    }
    d.queue.writeBuffer(plate.displayUniform, 0, packDisplayUniforms(state, glare.kernels.map((k) => k.info)));
    if (!plate.displayBind) {
      const entries = [
        { binding: 0, resource: { buffer: plate.displayUniform } },
        { binding: 1, resource: plate.acc.view },
      ];
      for (let k = 0; k < GLARE_MAX_KERNELS; k++) {
        entries.push({ binding: k + 2, resource: glare.kernels[k] ? glare.kernels[k].out.view : this.dummyView });
      }
      entries.push({ binding: GLARE_MAX_KERNELS + 2, resource: this.sampler });
      plate.displayBind = d.createBindGroup({ layout: this.layouts.display, entries });
    }
    full(plate.dl, this.pipelines.display, plate.displayBind);
    full(plate.edge, this.pipelines.edge, plate.edgeBind);
    plate.dlValid = true;
  }

  // ------------------------------------------------------------------------------------------------------
  // present

  _present(enc, plate, view) {
    const d = this.device;
    let canvasTexture;
    try {
      canvasTexture = this.ctx.getCurrentTexture();
    } catch {
      return false;
    }
    const cfg = this.canvasConfig;
    // 8-bit canvases: dither of one LSB, encoded values clamp at 1. Float (HDR) canvases: no dither, no clamp.
    const encoding = cfg.hdr ? { ditherLsb: 0, maxEncoded: 1e6 } : { ditherLsb: 1 / 255, maxEncoded: 1 };
    d.queue.writeBuffer(this.presentUniform, 0, packPresentUniforms(plate, view, encoding));
    if (!this._presentBind || this._presentBind.plate !== plate) {
      this._presentBind = {
        plate,
        group: d.createBindGroup({
          layout: this.layouts.present,
          entries: [
            { binding: 0, resource: { buffer: this.presentUniform } },
            { binding: 1, resource: plate.dl.view },
            { binding: 2, resource: plate.edge.view },
            { binding: 3, resource: this.noiseView },
          ],
        }),
      };
    }
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view: canvasTexture.createView(), loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 1 } }],
    });
    pass.setPipeline(this._presentPipeline(cfg.format));
    pass.setBindGroup(0, this._presentBind.group);
    pass.draw(3);
    pass.end();
    return true;
  }

  /**
   * Run the requested stages in one command buffer.
   * @param {{plate: object, weights?: Float32Array, display?: object, view?: object}} job
   *        weights: nTiles * 4 floats (r, g, b, active) -> accumulate
   *        display: makeDisplayState() result -> glare + display transform
   *        view: { scale, ox, oy, strip } -> present to the canvas
   * @returns {boolean} true when a frame was presented
   */
  render(job) {
    if (this.lost || this._destroyed) return false;
    const plate = job.plate;
    if (!plate || plate.destroyed || plate.generation !== this._generation) return false;
    const enc = this.device.createCommandEncoder();
    if (job.weights) this._accumulate(enc, plate, job.weights);
    if (job.display && plate.accValid) this._develop(enc, plate, job.display);
    let presented = false;
    if (job.view && plate.dlValid && this.canvas.width > 0 && this.canvas.height > 0) {
      presented = this._present(enc, plate, job.view);
    }
    this.device.queue.submit([enc.finish()]);
    return presented;
  }

  // ------------------------------------------------------------------------------------------------------
  // readback

  async _read(target) {
    if (this.lost || !target) throw new BackendError("lost", "nothing to read");
    const d = this.device;
    const { width, height, format } = target;
    const bpp = BYTES_PER_PIXEL[format];
    const bytesPerRow = Math.ceil((width * bpp) / 256) * 256;
    const buffer = d.createBuffer({ size: bytesPerRow * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    try {
      const enc = d.createCommandEncoder();
      enc.copyTextureToBuffer({ texture: target.texture }, { buffer, bytesPerRow, rowsPerImage: height }, [width, height]);
      d.queue.submit([enc.finish()]);
      await buffer.mapAsync(GPUMapMode.READ);
      const mapped = buffer.getMappedRange();
      const out =
        format === "rgba32float"
          ? rgbaToRgb(new Float32Array(mapped), width, height, bytesPerRow / 4)
          : halfRgbaToRgb(new Uint16Array(mapped), width, height, bytesPerRow / 2, halfToFloatTable());
      buffer.unmap();
      return out;
    } finally {
      buffer.destroy();
    }
  }

  /** @returns {Promise<Float32Array>} accumulation target, RGB, rows top to bottom */
  readAccumulation(plate) {
    return this._read(plate.accValid ? plate.acc : null);
  }

  /** @returns {Promise<Float32Array>} display-linear target as last developed, RGB */
  readDisplayLinear(plate) {
    return this._read(plate.dlValid ? plate.dl : null);
  }

  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    try {
      if (this.ctx) this.ctx.unconfigure();
    } catch {
      /* ignore */
    }
    try {
      if (this.device) this.device.destroy();
    } catch {
      /* ignore */
    }
    this._textures.clear();
  }
}
