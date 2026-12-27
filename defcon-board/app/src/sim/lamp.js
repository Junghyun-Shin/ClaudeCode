/**
 * Incandescent lamp model of the DEFCON number panels (docs/RUNTIME_SPEC.md section 7).
 *
 * Each lamp has one state, the filament temperature theta = T / T0 (T0 = 2700 K), integrated with a fixed
 * 1 ms explicit Euler step on an absolute millisecond grid (step k covers [k, k + 1) ms):
 *
 *   d(theta)/dt = (u^2 * theta^-1.2 - theta^4 + theta_amb^4) / tau4
 *   u = 1 when energised else 0,  theta_amb = 300 / 2700,  tau4 = 5.2 * 0.045 s
 *
 * The first term is the electrical power into a tungsten filament whose resistance grows as T^1.2 (hence the
 * inrush of a cold lamp), the second the radiated power, the third the radiation received from the room.
 * Linearised around theta = 1 the time constant is tau4 / 5.2 = 45 ms.
 *
 * The RGB weight of the lamp's layer follows Planck's law at three wavelengths, normalised to T0:
 *
 *   w_c = (exp(c2 / (lambda_c T0)) - 1) / (exp(c2 / (lambda_c T)) - 1)
 *
 * so a cooling filament dims and reddens at the same time. Weights below 1e-5 are reported as 0.
 * Pure and deterministic; no clock access, no DOM.
 */

export const T0_KELVIN = 2700;
export const T_AMBIENT_KELVIN = 300;
export const THETA_AMB = T_AMBIENT_KELVIN / T0_KELVIN;
export const TAU4_SECONDS = 5.2 * 0.045;
export const STEP_MS = 1;
export const C2 = 1.4388e-2; // second radiation constant, m K
export const WAVELENGTHS_M = Object.freeze([610e-9, 550e-9, 465e-9]); // R, G, B
export const WEIGHT_FLOOR = 1e-5;
/** More simulated time than this owed at once (the tab was hidden): jump to the steady state. */
export const CATCH_UP_LIMIT_MS = 2000;

const AMB4 = THETA_AMB ** 4;
const H = (STEP_MS / 1000) / TAU4_SECONDS;
const X = WAVELENGTHS_M.map((l) => C2 / (l * T0_KELVIN));
const E0 = X.map((x) => Math.expm1(x));

/** Right-hand side of the filament equation, in 1/s. */
export function thetaRate(theta, energised) {
  const t2 = theta * theta;
  return ((energised ? Math.pow(theta, -1.2) : 0) - t2 * t2 + AMB4) / TAU4_SECONDS;
}

/** Equilibrium of the energised filament: theta^-1.2 - theta^4 + theta_amb^4 = 0 (slightly above 1). */
export const THETA_ON = (() => {
  let th = 1;
  for (let i = 0; i < 20; i++) {
    const g = Math.pow(th, -1.2) - th ** 4 + AMB4;
    const dg = -1.2 * Math.pow(th, -2.2) - 4 * th ** 3;
    const next = th - g / dg;
    if (next === th) break;
    th = next;
  }
  return th;
})();

/** Planck colour weights of a filament at theta, written to out[0..2]. Returns out. */
export function lampWeights(theta, out = [0, 0, 0]) {
  for (let c = 0; c < 3; c++) {
    const w = E0[c] / Math.expm1(X[c] / theta);
    out[c] = w < WEIGHT_FLOOR ? 0 : w;
  }
  return out;
}

/** Closer than this to its equilibrium a filament is snapped onto it and stops being integrated. */
const SNAP = 1e-7;

/**
 * A set of lamps integrated together on the absolute 1 ms grid.
 *
 * `energised` is the index of the lamp that is on at the start (or -1); every lamp starts in its steady
 * state. The state after integrateTo(t) contains every step k with k + 1 <= t and does not depend on how
 * the interval was split into calls (apart from the catch-up rule).
 */
export function createLampBank(count, energised, startMs) {
  const theta = new Float64Array(count);
  const on = new Uint8Array(count);
  const rest = new Uint8Array(count); // 1: exactly at the equilibrium of the current drive
  for (let i = 0; i < count; i++) {
    on[i] = i === energised ? 1 : 0;
    theta[i] = on[i] ? THETA_ON : THETA_AMB;
    rest[i] = 1;
  }
  let clock = Math.floor(startMs); // index of the next step to take

  function settle() {
    for (let i = 0; i < count; i++) {
      theta[i] = on[i] ? THETA_ON : THETA_AMB;
      rest[i] = 1;
    }
  }

  function stepAll() {
    let moving = 0;
    for (let i = 0; i < count; i++) {
      if (rest[i]) continue;
      let th = theta[i];
      const t2 = th * th;
      if (on[i]) {
        th += H * (Math.pow(th, -1.2) - t2 * t2 + AMB4);
        if (Math.abs(th - THETA_ON) < SNAP) { th = THETA_ON; rest[i] = 1; } else moving++;
      } else {
        th += H * (AMB4 - t2 * t2);
        if (th - THETA_AMB < SNAP) { th = THETA_AMB; rest[i] = 1; } else moving++;
      }
      theta[i] = th;
    }
    return moving;
  }

  return {
    count,
    /** Integrate every lamp up to time t (ms). */
    integrateTo(t) {
      const end = Math.floor(t);
      if (!(end > clock)) return;
      if (t - clock > CATCH_UP_LIMIT_MS) {
        settle();
      } else {
        for (let n = end - clock; n > 0; n--) if (stepAll() === 0) break;
      }
      clock = end;
    },
    /** Switch lamp i on or off; takes effect from the next step. */
    setEnergised(i, value) {
      const v = value ? 1 : 0;
      if (on[i] === v) return;
      on[i] = v;
      rest[i] = 0;
    },
    isEnergised(i) { return on[i] === 1; },
    /** True when lamp i sits exactly at the equilibrium of its drive. */
    isAtRest(i) { return rest[i] === 1; },
    theta(i) { return theta[i]; },
    weights(i, out) { return lampWeights(theta[i], out); },
    /** Shift the time grid (the caller's clock jumped backwards). */
    shiftClock(deltaMs) { clock = Math.floor(clock + deltaMs); },
    get clock() { return clock; },
  };
}
