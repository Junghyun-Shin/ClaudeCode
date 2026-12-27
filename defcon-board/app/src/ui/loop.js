// The main loop (docs/RUNTIME_SPEC.md section 7): animation frames only while something is in motion,
// otherwise one timer per scheduled change of the device (the next second boundary).
//
//   const loop = createLoop({ step });
//   step(nowMs) -> { settled, wakeMs }   advance the simulation, draw; say when the next change is due
//   loop.start(); loop.kick();           kick(): something changed from outside (a click, a setting)
//
// How the displayed second stays within one frame of the true boundary. A timer alone cannot do it: timers
// fire late by a few milliseconds at the best of times and by much more on a busy page, and a frame drawn
// from a timer is shown at the next display refresh on top of that. So the timer is set LEAD_MS before the
// change is due and only starts the animation frames; these then run (two or three of them, each one a
// simulation step that finds nothing to do and draws nothing) until the first frame at or after the
// boundary, which draws the new second. That frame begins less than one refresh interval after the boundary.
//
// A page that is not visible gets no animation frames and needs none: the loop stops and the caller kicks it
// when the page is shown again (the simulation catches up from the clock). A visible page whose frames are
// not served in time (an embedded frame outside the visible area, a graphics device that needs longer than
// a frame for a picture) is stepped by a watchdog timer instead, so that the device and its sound keep time.
// step() is told which of the two it is (`viaFrame`): a step from the timer must not draw, or pictures would
// be queued faster than the browser can show them.

/** A timer wakes the loop this long before a scheduled change. */
export const LEAD_MS = 40;
/**
 * A frame request that is not served within this time is replaced by a timer call. Longer than a frame of any
 * display in use (20 Hz: 50 ms), short enough that the device and its sound stay on time without frames.
 */
export const WATCHDOG_MS = 60;
/** After an exception in step() the loop tries again after this long ... */
export const RETRY_MS = 1000;
/** ... and gives up after this many failures in a row. */
export const MAX_FAILURES = 5;
/** Longest sleep, whatever step() says (a wrong or missing wakeMs must not stop the board for good). */
export const MAX_SLEEP_MS = 60000;

/**
 * @param {object} o
 * @param {(nowMs: number, viaFrame: boolean) => {settled: boolean, wakeMs: number}} o.step
 * @param {() => number} [o.now] epoch milliseconds
 * @param {(fn: Function) => any} [o.requestFrame]
 * @param {(id: any) => void} [o.cancelFrame]
 * @param {(fn: Function, ms: number) => any} [o.setTimer]
 * @param {(id: any) => void} [o.clearTimer]
 * @param {() => boolean} [o.isHidden]
 * @param {(err: any, failures: number, fatal: boolean) => void} [o.onError]
 */
export function createLoop(o) {
  const step = o.step;
  const now = o.now || (() => Date.now());
  const requestFrame = o.requestFrame || ((fn) => requestAnimationFrame(fn));
  const cancelFrame = o.cancelFrame || ((id) => cancelAnimationFrame(id));
  const setTimer = o.setTimer || ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = o.clearTimer || ((id) => clearTimeout(id));
  const isHidden = o.isHidden || (() => typeof document !== "undefined" && document.visibilityState === "hidden");
  const onError = typeof o.onError === "function" ? o.onError : () => {};

  let running = false;
  let frameId = null; // pending animation frame
  let watchdogId = null; // timer that replaces a frame the browser does not serve
  let wakeId = null; // timer of the next scheduled change
  let failures = 0;
  const stats = { steps: 0, frames: 0, watchdogs: 0, wakes: 0, kicks: 0, errors: 0, lastStep: 0, lastWakeMs: 0, lastSettled: true };

  function clearWake() {
    if (wakeId !== null) {
      clearTimer(wakeId);
      wakeId = null;
    }
  }

  function clearFrame() {
    if (frameId !== null) {
      cancelFrame(frameId);
      frameId = null;
    }
    if (watchdogId !== null) {
      clearTimer(watchdogId);
      watchdogId = null;
    }
  }

  function frame() {
    if (frameId !== null) return;
    clearWake();
    frameId = requestFrame(() => {
      frameId = null;
      if (watchdogId !== null) {
        clearTimer(watchdogId);
        watchdogId = null;
      }
      stats.frames++;
      run(true);
    });
    watchdogId = setTimer(() => {
      watchdogId = null;
      if (frameId !== null) {
        cancelFrame(frameId);
        frameId = null;
      }
      stats.watchdogs++;
      run(false);
    }, WATCHDOG_MS);
  }

  function run(viaFrame) {
    if (!running) return;
    let result;
    const t = now();
    try {
      result = step(t, viaFrame);
      failures = 0;
    } catch (err) {
      failures++;
      stats.errors++;
      const fatal = failures >= MAX_FAILURES;
      if (fatal) running = false;
      try {
        onError(err, failures, fatal);
      } catch {
        /* the error handler must not take the loop down */
      }
      if (!fatal) {
        clearWake();
        wakeId = setTimer(() => {
          wakeId = null;
          frame();
        }, RETRY_MS);
      }
      return;
    }
    stats.steps++;
    stats.lastStep = t;
    if (!running) return; // stopped from inside step()
    const settled = !result || result.settled !== false;
    let wake = result ? Number(result.wakeMs) : NaN;
    if (!(wake >= 0)) wake = 1000;
    if (wake > MAX_SLEEP_MS) wake = MAX_SLEEP_MS;
    stats.lastSettled = settled;
    stats.lastWakeMs = wake;
    if (isHidden()) return; // nothing can be shown: kick() restarts the loop when the page is visible again
    if (!settled || wake <= LEAD_MS) {
      frame();
    } else {
      clearWake();
      wakeId = setTimer(() => {
        wakeId = null;
        stats.wakes++;
        frame();
      }, wake - LEAD_MS);
    }
  }

  return {
    /** Start (or restart) the loop; the first step runs at the next animation frame. */
    start() {
      running = true;
      failures = 0;
      frame();
    },
    stop() {
      running = false;
      clearWake();
      clearFrame();
    },
    /** Something changed outside the loop: step at the next animation frame. */
    kick() {
      if (!running) return;
      stats.kicks++;
      frame();
    },
    get running() {
      return running;
    },
    /** What is pending right now: "frame", "timer" or "idle" (stopped, or waiting for the page to be shown). */
    get waiting() {
      return frameId !== null || watchdogId !== null ? "frame" : wakeId !== null ? "timer" : "idle";
    },
    stats,
  };
}
