/**
 * Measurements of sound: level, spectrum, decay, similarity. This is how the tests "listen" to the sound files
 * (app/tests/audio.test.mjs, under Node) and to what the engine really puts out (app/tests/
 * audio-browser.test.mjs, in the page). The running app never imports this file.
 *
 * Signals are arrays of channels (Float32Array or Float64Array, all of the same length), samples in [-1, 1].
 * The definitions follow pipeline/audio/synth.py measure(), so the numbers can be compared with
 * app/audio/manifest.json directly. No DOM, no dependencies.
 */

/** Decibels of an amplitude ratio. */
export function toDb(amplitude) {
  return 20 * Math.log10(Math.max(amplitude, 1e-30));
}

/** Largest absolute sample of all channels in [from, to): { value, index, channel }. */
export function peak(channels, from = 0, to = channels[0].length) {
  let value = 0, index = -1, channel = -1;
  for (let c = 0; c < channels.length; c++) {
    const x = channels[c];
    for (let i = from; i < to; i++) {
      const a = x[i] < 0 ? -x[i] : x[i];
      if (a > value) { value = a; index = i; channel = c; }
    }
  }
  return { value, index, channel };
}

/**
 * Largest magnitude of the signal between the samples as well ("true peak"): the signal is interpolated
 * `factor` times with a Hann-windowed sinc of +-halfWidth samples.
 */
export function truePeak(channels, factor = 4, halfWidth = 24) {
  const taps = [];
  for (let p = 1; p < factor; p++) {
    const h = new Float64Array(2 * halfWidth);
    for (let k = 0; k < 2 * halfWidth; k++) {
      const t = k - halfWidth + 1 - p / factor; // distance of sample i + k - halfWidth + 1 from the position i + p / factor
      const window = 0.5 + 0.5 * Math.cos(Math.PI * t / halfWidth);
      h[k] = (t === 0 ? 1 : Math.sin(Math.PI * t) / (Math.PI * t)) * window;
    }
    taps.push(h);
  }
  let best = peak(channels).value;
  for (const x of channels) {
    const n = x.length;
    for (let i = 0; i < n; i++) {
      const lo = Math.max(0, halfWidth - 1 - i), hi = Math.min(2 * halfWidth, n - i + halfWidth - 1);
      for (const h of taps) {
        let sum = 0;
        for (let k = lo; k < hi; k++) sum += x[i + k - halfWidth + 1] * h[k];
        if (sum < 0) sum = -sum;
        if (sum > best) best = sum;
      }
    }
  }
  return best;
}

/** Root mean square over all channels in [from, to). */
export function rms(channels, from = 0, to = channels[0].length) {
  let sum = 0;
  for (let c = 0; c < channels.length; c++) {
    const x = channels[c];
    for (let i = from; i < to; i++) sum += x[i] * x[i];
  }
  const n = (to - from) * channels.length;
  return n > 0 ? Math.sqrt(sum / n) : 0;
}

/** Largest absolute mean of a channel (DC offset). */
export function dcOffset(channels) {
  let worst = 0;
  for (const x of channels) {
    let sum = 0;
    for (let i = 0; i < x.length; i++) sum += x[i];
    worst = Math.max(worst, Math.abs(sum / x.length));
  }
  return worst;
}

/** First and last sample index whose magnitude exceeds `threshold` in any channel (-1 when none does). */
export function extent(channels, threshold = 0) {
  let first = -1, last = -1;
  for (const x of channels) {
    let i = 0;
    while (i < x.length && !(Math.abs(x[i]) > threshold)) i++;
    if (i < x.length && (first < 0 || i < first)) first = i;
    let j = x.length - 1;
    while (j >= 0 && !(Math.abs(x[j]) > threshold)) j--;
    if (j > last) last = j;
  }
  return { first, last };
}

const nextPow2 = (n) => { let m = 1; while (m < n) m *= 2; return m; };

const TABLES = new Map();
function tables(n) {
  let t = TABLES.get(n);
  if (!t) {
    const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos(2 * Math.PI * i / n); sin[i] = Math.sin(2 * Math.PI * i / n); }
    const rev = new Uint32Array(n);
    const bits = Math.round(Math.log2(n));
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b);
      rev[i] = r >>> 0;
    }
    t = { cos, sin, rev };
    if (TABLES.size > 6) TABLES.clear();
    TABLES.set(n, t);
  }
  return t;
}

/**
 * In-place complex FFT, length a power of two. inverse = true gives the unscaled inverse transform
 * (divide by the length yourself).
 */
export function fft(re, im, inverse = false) {
  const n = re.length;
  if (n < 2) return;
  if ((n & (n - 1)) !== 0) throw new RangeError('fft: the length must be a power of two');
  const { cos, sin, rev } = tables(n);
  for (let i = 0; i < n; i++) {
    const j = rev[i];
    if (j > i) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  const sign = inverse ? 1 : -1;
  for (let size = 2; size <= n; size *= 2) {
    const half = size / 2, step = n / size;
    for (let start = 0; start < n; start += size) {
      for (let k = 0, t = 0; k < half; k++, t += step) {
        const wr = cos[t], wi = sign * sin[t];
        const a = start + k, b = a + half;
        const xr = re[b] * wr - im[b] * wi;
        const xi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - xr; im[b] = im[a] - xi;
        re[a] += xr; im[a] += xi;
      }
    }
  }
}

/**
 * Discrete Fourier transform of a real signal of ANY length n (Bluestein's algorithm for lengths that are not
 * a power of two): { re, im } with the bins 0 .. floor(n / 2), like numpy.fft.rfft.
 */
export function rfft(x) {
  const n = x.length;
  const bins = Math.floor(n / 2) + 1;
  if (n === 0) return { re: new Float64Array(0), im: new Float64Array(0) };
  if ((n & (n - 1)) === 0) {
    const re = Float64Array.from(x), im = new Float64Array(n);
    fft(re, im);
    return { re: re.slice(0, bins), im: im.slice(0, bins) };
  }
  const m = nextPow2(2 * n - 1);
  const wr = new Float64Array(n), wi = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    const angle = Math.PI * ((k * k) % (2 * n)) / n; // exp(i pi k^2 / n), the argument kept small
    wr[k] = Math.cos(angle); wi[k] = Math.sin(angle);
  }
  const ar = new Float64Array(m), ai = new Float64Array(m);
  for (let j = 0; j < n; j++) { ar[j] = x[j] * wr[j]; ai[j] = -x[j] * wi[j]; }
  const br = new Float64Array(m), bi = new Float64Array(m);
  br[0] = wr[0]; bi[0] = wi[0];
  for (let j = 1; j < n; j++) { br[j] = br[m - j] = wr[j]; bi[j] = bi[m - j] = wi[j]; }
  fft(ar, ai);
  fft(br, bi);
  for (let i = 0; i < m; i++) {
    const r = ar[i] * br[i] - ai[i] * bi[i];
    ai[i] = ar[i] * bi[i] + ai[i] * br[i];
    ar[i] = r;
  }
  fft(ar, ai, true);
  const re = new Float64Array(bins), im = new Float64Array(bins);
  for (let k = 0; k < bins; k++) {
    const cr = ar[k] / m, ci = ai[k] / m;
    re[k] = cr * wr[k] + ci * wi[k];
    im[k] = ci * wr[k] - cr * wi[k];
  }
  return { re, im };
}

/**
 * Spectrum of a signal over its whole length: magnitude and power of every bin, summed over the channels.
 * @returns {{ magnitude: Float64Array, power: Float64Array, binHz: number }}
 */
export function spectrum(channels, sampleRate, from = 0, to = channels[0].length) {
  const n = to - from;
  const bins = Math.floor(n / 2) + 1;
  const magnitude = new Float64Array(bins), power = new Float64Array(bins);
  for (const x of channels) {
    const { re, im } = rfft(from === 0 && to === x.length ? x : x.subarray(from, to));
    for (let k = 0; k < bins; k++) {
      const p = re[k] * re[k] + im[k] * im[k];
      power[k] += p;
      magnitude[k] += Math.sqrt(p);
    }
  }
  return { magnitude, power, binHz: sampleRate / n };
}

/** Spectral centroid (Hz) of a spectrum: weighted by magnitude (`centroid`) and by power (`powerCentroid`). */
export function centroids(spec) {
  let sm = 0, sfm = 0, sp = 0, sfp = 0;
  for (let k = 0; k < spec.magnitude.length; k++) {
    const f = k * spec.binHz;
    sm += spec.magnitude[k]; sfm += f * spec.magnitude[k];
    sp += spec.power[k]; sfp += f * spec.power[k];
  }
  return { centroid: sm > 0 ? sfm / sm : 0, powerCentroid: sp > 0 ? sfp / sp : 0 };
}

/** Share of the power between two frequencies, decibels relative to the whole. */
export function bandDb(spec, loHz, hiHz) {
  let band = 0, all = 0;
  for (let k = 0; k < spec.power.length; k++) {
    const f = k * spec.binHz;
    all += spec.power[k];
    if (f >= loHz && f < hiHz) band += spec.power[k];
  }
  return 10 * Math.log10(Math.max(band, 1e-30) / Math.max(all, 1e-30));
}

/**
 * RMS envelope with a sliding window of `windowS`, over the mean square of all channels (centred window,
 * shorter at the ends: the same as numpy.convolve(..., 'same') of the mean square with a box).
 */
export function envelope(channels, sampleRate, windowS = 0.001) {
  const n = channels[0].length;
  const k = Math.max(1, Math.floor(windowS * sampleRate));
  const ms = new Float64Array(n);
  for (const x of channels) for (let i = 0; i < n; i++) ms[i] += x[i] * x[i] / channels.length;
  const cum = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) cum[i + 1] = cum[i] + ms[i];
  const env = new Float64Array(n);
  // numpy 'same' with a box of k samples: output i covers the samples i - floor(k / 2) .. i + ceil(k / 2) - 1
  const before = Math.floor(k / 2), after = k - before;
  for (let i = 0; i < n; i++) {
    const lo = Math.max(0, i - before), hi = Math.min(n, i + after);
    env[i] = Math.sqrt(Math.max(0, cum[hi] - cum[lo]) / k);
  }
  return env;
}

/** Time (s) of the last envelope sample above `levelDb` relative to the envelope maximum. */
export function lastAbove(env, sampleRate, levelDb) {
  let max = 0;
  for (let i = 0; i < env.length; i++) if (env[i] > max) max = env[i];
  const limit = max * Math.pow(10, levelDb / 20);
  for (let i = env.length - 1; i >= 0; i--) if (env[i] > limit) return i / sampleRate;
  return 0;
}

/** Mono mix as Float64Array. */
export function mono(channels) {
  const n = channels[0].length;
  const out = new Float64Array(n);
  for (const x of channels) for (let i = 0; i < n; i++) out[i] += x[i] / channels.length;
  return out;
}

/**
 * Largest normalised cross-correlation of two signals over lags of -maxLag .. +maxLag samples
 * (1 = identical up to a gain and a shift within that range).
 */
export function maxCorrelation(a, b, maxLag = 0) {
  const n = Math.min(a.length, b.length);
  let ea = 0, eb = 0;
  for (let i = 0; i < n; i++) { ea += a[i] * a[i]; eb += b[i] * b[i]; }
  const norm = Math.sqrt(ea * eb);
  if (!(norm > 0)) return { value: 0, lag: 0 };
  let best = -Infinity, bestLag = 0;
  for (let lag = -maxLag; lag <= maxLag; lag++) {
    let s = 0;
    const from = Math.max(0, -lag), to = Math.min(n, n - lag);
    for (let i = from; i < to; i++) s += a[i] * b[i + lag];
    if (s > best) { best = s; bestLag = lag; }
  }
  return { value: best / norm, lag: bestLag };
}

/** All the usual numbers of one sound, as in the manifest written by pipeline/audio/synth.py. */
export function describe(channels, sampleRate) {
  const n = channels[0].length;
  const p = peak(channels);
  const spec = spectrum(channels, sampleRate);
  const c = centroids(spec);
  const env = envelope(channels, sampleRate, 0.001);
  return {
    samples: n,
    channels: channels.length,
    durationS: n / sampleRate,
    peakDb: toDb(p.value),
    peakAtMs: p.index / sampleRate * 1000,
    rmsDb: toDb(rms(channels)),
    centroidHz: c.centroid,
    powerCentroidHz: c.powerCentroid,
    t20Ms: lastAbove(env, sampleRate, -20) * 1000,
    t40Ms: lastAbove(env, sampleRate, -40) * 1000,
    t60Ms: lastAbove(env, sampleRate, -60) * 1000,
    dc: dcOffset(channels),
    bandsDb: {
      '20-125': bandDb(spec, 20, 125), '125-500': bandDb(spec, 125, 500), '500-2000': bandDb(spec, 500, 2000),
      '2000-8000': bandDb(spec, 2000, 8000), '8000-20000': bandDb(spec, 8000, 20000),
    },
  };
}
