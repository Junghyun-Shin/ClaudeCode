/**
 * Output stage of the audio engine: a look-ahead limiter and a soft clipper behind it.
 *
 *   master gain -> DynamicsCompressorNode (as a limiter) -> gain (removes the node's make-up gain)
 *               -> WaveShaperNode (soft clip, the last safety) -> destination
 *
 * (plus a bypass around the limiter for the first quarter of a second, see LIMITER_WARMUP_S)
 *
 * In normal operation neither stage does anything: the gain staging of index.js keeps a relay click several
 * decibels below the limiter threshold. They exist for the abnormal cases (every level slider at maximum, many
 * sounds on top of each other), where the sum would otherwise reach full scale and clip hard in the DAC.
 *
 * The limiter is the stock DynamicsCompressorNode at its steepest setting. It has a fixed look-ahead of 6 ms
 * (the signal is delayed, the gain computer is not), so it catches the first millisecond of a click, which a
 * compressor without look-ahead cannot. Web Audio applies an automatic make-up gain to this node,
 * (1 / curve(1.0)) ^ 0.6 with curve() the static compression curve; compressorMakeupGain() computes it so that
 * the engine can take it out again and the chain has unity gain below the threshold.
 *
 * A compressor with ratio 20 is not a brick wall, and its attack lets the very first samples of an overload
 * through. The wave shaper bounds what is left: identity up to CLIP_KNEE, then a tanh shoulder that never
 * exceeds CLIP_CEILING (< 1). Because the curve is exactly linear below the knee and a WaveShaperNode
 * interpolates linearly between curve points, the shaper is transparent for everything below the knee.
 *
 * No DOM here: the functions are pure, so the tests can check them under Node.
 */

/** Settings of the DynamicsCompressorNode. */
export const LIMITER = Object.freeze({
  thresholdDb: -3,
  kneeDb: 0,
  ratio: 20,
  attackS: 0.002,
  releaseS: 0.12,
});

/** Look-ahead (delay) of the DynamicsCompressorNode in every current implementation, seconds. */
export const LIMITER_LOOKAHEAD_S = 0.006;

/** The node keeps its look-ahead in a ring of this many frames, of which one less can be used. */
export const LIMITER_MAX_DELAY_FRAMES = 1023;

/**
 * The look-ahead of the node in whole frames at a sample rate: the 6 ms rounded down, at most 1023 frames
 * (measured in Chromium from 8 to 192 kHz: 264 frames at 44.1 kHz, 288 at 48 kHz, 1023 at 176.4 and 192 kHz).
 * A DelayNode set to exactly this many frames does not interpolate and is sample-exact, which is what the
 * path around the limiter needs (index.js).
 */
export function limiterDelayFrames(sampleRate) {
  if (!(sampleRate > 0) || sampleRate === Infinity) return 0;
  return Math.min(LIMITER_MAX_DELAY_FRAMES, Math.floor(LIMITER_LOOKAHEAD_S * sampleRate + 1e-6));
}

/**
 * A DynamicsCompressorNode does not start at unity gain. Its level detector begins at zero and takes about
 * 150 ms of processing to come up, whatever the input is; during that time the node attenuates (measured in
 * Chromium with the settings above: -16 dB after 6 ms, -10 dB after 20 ms, -3.4 dB after 50 ms, -0.4 dB after
 * 100 ms, 0 dB from 150 ms on). The kernel is the same code in Chromium, Firefox and Safari. A click in the
 * first tenth of a second after sound was switched on would be several decibels too quiet. The engine
 * therefore plays through a plain delay of the same length for the first LIMITER_WARMUP_S and then crossfades
 * to the limiter over LIMITER_CROSSFADE_S; the two paths carry the same signal, so the change is not audible.
 * (See LIMITER_WAKE_S for what makes sure that the node really starts up in that time.)
 */
export const LIMITER_WARMUP_S = 0.25;
export const LIMITER_CROSSFADE_S = 0.02;

/**
 * The start-up above takes 150 ms of the node actually running. A browser does not have to run a node whose
 * input is silent: Chromium still does for the first 1.6 s of a context, other engines stop at once or after
 * 6 ms. The start-up would then be waiting for the first sound, however late it comes (measured in Chromium
 * with a node made 3 s into a context: the first sound through it starts 15.5 dB down). So the engine feeds the
 * limiter a constant far below anything audible (LIMITER_WAKE_LEVEL, -140 dBFS) for its first LIMITER_WAKE_S.
 * That makes every browser run the node now, and the gain behind the limiter is zero during the warm-up, so
 * nothing of it reaches the output. Once started the node keeps its state, also while it is not being run.
 */
export const LIMITER_WAKE_S = 0.2;
export const LIMITER_WAKE_LEVEL = 1e-7;

/** Input magnitude up to which the soft clipper is the identity. */
export const CLIP_KNEE = 0.875;

/** Largest magnitude the soft clipper can put out (reached for an input of 1 or more). */
export const CLIP_CEILING = CLIP_KNEE + (1 - CLIP_KNEE) * Math.tanh(1);

/** Number of points of the clip curve: 2^12 + 1, so that 0 and +-CLIP_KNEE fall exactly on curve points. */
export const CLIP_CURVE_POINTS = 4097;

const dbToLinear = (db) => Math.pow(10, db / 20);

/**
 * Static curve of the DynamicsCompressorNode for a hard knee (knee = 0), linear in and out:
 * identity up to the threshold, then 1/ratio of every further decibel.
 */
export function compressorCurve(x, thresholdDb, ratio) {
  const a = Math.abs(x);
  const t = dbToLinear(thresholdDb);
  if (a <= t) return x;
  const yDb = thresholdDb + (20 * Math.log10(a) - thresholdDb) / ratio;
  return Math.sign(x) * dbToLinear(yDb);
}

/**
 * Make-up gain (linear) that a DynamicsCompressorNode with these parameters applies to its output:
 * (1 / curve(1)) ^ 0.6. Only the hard knee is supported (the soft knee has no closed form and the engine
 * does not use one).
 */
export function compressorMakeupGain(thresholdDb = LIMITER.thresholdDb, kneeDb = LIMITER.kneeDb, ratio = LIMITER.ratio) {
  if (kneeDb !== 0) throw new RangeError('compressorMakeupGain: only knee = 0 is supported');
  if (!(ratio >= 1)) throw new RangeError('compressorMakeupGain: ratio must be at least 1');
  if (thresholdDb >= 0) return 1;
  const fullRange = compressorCurve(1, thresholdDb, ratio);
  return Math.pow(1 / fullRange, 0.6);
}

/** The soft clipper as a function (the curve below samples it). Odd, monotonic, |y| <= CLIP_CEILING. */
export function softClip(x) {
  if (!(x === x)) return 0;
  const a = Math.abs(x);
  if (a <= CLIP_KNEE) return x;
  const span = 1 - CLIP_KNEE;
  const y = CLIP_KNEE + span * Math.tanh((Math.min(a, 1) - CLIP_KNEE) / span);
  return x < 0 ? -y : y;
}

/** Curve for WaveShaperNode.curve: softClip sampled on [-1, 1]. */
export function softClipCurve(points = CLIP_CURVE_POINTS) {
  const n = Math.max(3, points | 0);
  const curve = new Float32Array(n);
  for (let i = 0; i < n; i++) curve[i] = softClip((2 * i) / (n - 1) - 1);
  return curve;
}

/**
 * Largest steady-state output magnitude of the whole output stage for an input magnitude x (sine or DC,
 * after the attack): compressor curve, make-up gain removed, soft clip. For tests and diagnostics.
 */
export function outputStageCeiling(x, limiter = LIMITER) {
  return Math.abs(softClip(compressorCurve(x, limiter.thresholdDb, limiter.ratio)));
}
