// The control cluster (docs/RUNTIME_SPEC.md section 9): Settings, Sound on/off, Fullscreen. Three small keys
// in a corner of the picture that appear on pointer movement, touch or keyboard focus and leave again with
// the cursor after three seconds without input.

import { h, icon, replace, setAttr } from "./dom.js";
import { soundKeyTitle } from "./status.js";

/** Cursor and controls hide after this long without input. */
export const IDLE_MS = 3000;

/**
 * @param {object} o
 * @param {HTMLElement} o.stage
 * @param {object} o.actions { toggleSheet(), toggleSound(), toggleFullscreen() }
 */
export function createCluster(o) {
  const { actions } = o;
  const settings = h(
    "button",
    {
      type: "button",
      id: "settings-button",
      class: "cluster-key",
      "aria-label": "Settings",
      "aria-expanded": "false",
      "aria-controls": "sheet",
      "aria-keyshortcuts": "S",
      title: "Settings (S)",
      on: { click: () => actions.toggleSheet() },
    },
    icon("settings"),
  );
  const sound = h(
    "button",
    {
      type: "button",
      id: "sound-button",
      class: "cluster-key",
      "aria-label": "Sound",
      "aria-pressed": "false",
      "aria-keyshortcuts": "M",
      title: "Turn sound on (M)",
      on: { click: () => actions.toggleSound() },
    },
    icon("speaker", "cross"),
  );
  const fullscreen = h(
    "button",
    {
      type: "button",
      id: "fullscreen-button",
      class: "cluster-key",
      "aria-label": "Fullscreen",
      "aria-pressed": "false",
      "aria-keyshortcuts": "F",
      title: "Fullscreen (F)",
      on: { click: () => actions.toggleFullscreen() },
    },
    icon("expand"),
  );
  const el = h("div", { class: "cluster", role: "toolbar", "aria-label": "Board controls" }, settings, sound, fullscreen);
  o.stage.appendChild(el);

  let soundShown = null;
  let fullShown = null;

  return {
    el,
    settingsButton: settings,
    /**
     * @param {object} s { sheetOpen, sound: "unsupported"|"off"|"starting"|"on"|"incomplete"|"muted"|
     *                     "suspended"|"error", soundProblem: { wanted, failed, reason, again } | null (what
     *                     an "incomplete" sound lacks), fullscreen: boolean, fullscreenAvailable: boolean }
     */
    update(s) {
      setAttr(settings, "aria-expanded", s.sheetOpen ? "true" : "false");
      setAttr(settings, "title", s.sheetOpen ? "Close settings (S)" : "Settings (S)");

      const incomplete = s.sound === "incomplete";
      const soundKey = incomplete && s.soundProblem ? `incomplete|${soundKeyTitle(s.soundProblem)}` : s.sound;
      if (soundKey !== soundShown) {
        soundShown = soundKey;
        const on = s.sound === "on" || incomplete || s.sound === "starting" || s.sound === "muted" || s.sound === "suspended";
        setAttr(sound, "aria-pressed", on ? "true" : "false");
        setAttr(sound, "data-state", s.sound);
        sound.disabled = s.sound === "unsupported";
        const title =
          s.sound === "unsupported"
            ? "This browser cannot play the sound"
            : s.sound === "muted"
              ? "Sound is muted. Turn it back on (M)"
              : s.sound === "suspended"
                ? "Sound was interrupted and resumes at the next click"
                : incomplete
                  ? s.soundProblem
                    ? soundKeyTitle(s.soundProblem)
                    : "Sound is on, but files of it could not be loaded (M mutes)"
                  : on
                    ? "Turn sound off (M mutes)"
                    : "Turn sound on (M)";
        setAttr(sound, "title", title);
        // (on, and something is wrong with it: the speaker with an exclamation mark)
        replace(sound, s.sound === "muted" ? icon("speaker", "waves", "slash") : incomplete ? icon("speaker", "alert") : on ? icon("speaker", "waves") : icon("speaker", "cross"));
      }

      const fullKey = `${s.fullscreen}|${s.fullscreenAvailable}`;
      if (fullKey !== fullShown) {
        fullShown = fullKey;
        fullscreen.hidden = !s.fullscreenAvailable;
        setAttr(fullscreen, "aria-pressed", s.fullscreen ? "true" : "false");
        setAttr(fullscreen, "title", s.fullscreen ? "Leave fullscreen (F)" : "Fullscreen (F)");
        replace(fullscreen, icon(s.fullscreen ? "contract" : "expand"));
      }
    },
  };
}

/**
 * The click of a tap follows the lifted finger at once; browsers that wait for a possible second tap take up
 * to 300 ms. After this long without one, the press that brought the controls back is over.
 */
export const WAKE_CLICK_MS = 700;

/**
 * Hide cursor and controls after IDLE_MS without input; any pointer movement, touch, key or focus change
 * brings them back. While `hold()` says so (the settings sheet is open, the pointer rests on a control, a
 * control has the keyboard focus) nothing is hidden.
 *
 * A press that arrives while the controls are hidden brings them back and does nothing else to them: nobody
 * can have aimed at a key that was not on screen. This has to be said in code because a browser chooses the
 * element a tap clicks when the finger is lifted, and by then the keys are back: without it, the tap that
 * wakes the controls on a touch screen also pressed the invisible key under the finger (sound on, the sheet
 * open, fullscreen). So the rest of that gesture (mouse events and the click) is taken away from the
 * elements in `guard`, the ones that are hidden while idle. The picture under them does not get it either.
 * The next press is an ordinary one again, however soon it comes.
 *
 * @param {object} o
 * @param {HTMLElement} o.root   receives data-idle="true" | "false"
 * @param {() => boolean} [o.hold]
 * @param {number} [o.idleMs]
 * @param {HTMLElement[]} [o.guard]  elements that are hidden while idle
 * @param {() => number} [o.now]     monotonic milliseconds (tests)
 * @returns {{poke(): void, idle: boolean, waking: boolean, destroy(): void}}
 */
export function createIdleWatch(o) {
  const root = o.root;
  const idleMs = o.idleMs > 0 ? o.idleMs : IDLE_MS;
  const hold = typeof o.hold === "function" ? o.hold : () => false;
  const guard = Array.isArray(o.guard) ? o.guard.filter(Boolean) : [];
  const clock = typeof o.now === "function" ? o.now : () => (typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now());
  let timer = null;
  let idle = false;
  let lastX = NaN;
  let lastY = NaN;
  // The press that brought the controls back owns what happens on `guard` until this time: Infinity while
  // the finger or the button is down, a little longer for its click, -Infinity otherwise.
  let wakeUntil = -Infinity;

  function set(value) {
    idle = value;
    setAttr(root, "data-idle", value ? "true" : "false");
  }

  function arm() {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (hold()) arm();
      else set(true);
    }, idleMs);
  }

  function poke() {
    if (idle) set(false);
    arm();
  }

  // Browsers send a mouse move without movement when something changes under the pointer (the cursor being
  // hidden, a control appearing): only a change of position counts.
  function onMove(e) {
    if (e.screenX === lastX && e.screenY === lastY) return;
    lastX = e.screenX;
    lastY = e.screenY;
    poke();
  }

  // Every press starts a new gesture; only one that finds the controls hidden is a waking one.
  function onPress() {
    wakeUntil = idle ? Infinity : -Infinity;
    poke();
  }

  // (after pointerdown where there are pointer events: the controls are back by then, nothing changes)
  function onTouchStart() {
    if (idle) wakeUntil = Infinity;
    poke();
  }

  function onRelease() {
    if (wakeUntil === Infinity) wakeUntil = clock() + WAKE_CLICK_MS;
  }

  // A key is never part of that press: Enter on a key of the cluster must work at once.
  function onKey() {
    wakeUntil = -Infinity;
    poke();
  }

  const guarded = (node) => !!node && guard.some((g) => g === node || (typeof g.contains === "function" && g.contains(node)));

  function under(e) {
    try {
      return typeof e.clientX === "number" ? document.elementFromPoint(e.clientX, e.clientY) : null;
    } catch {
      return null;
    }
  }

  // The mouse events and the click of the press that woke the controls. A click made by the keyboard or by
  // a script (detail 0) is never one of them.
  function onGesture(e) {
    if (wakeUntil === -Infinity) return;
    if (clock() > wakeUntil) {
      wakeUntil = -Infinity;
      return;
    }
    if (e.type === "click" && e.detail === 0) return;
    // With a mouse the press itself went to the picture (the keys were not there yet): its click then goes to
    // what the two have in common, so the place of the pointer is asked as well.
    if (!guarded(e.target) && !guarded(under(e))) return;
    e.preventDefault(); // (on mousedown: the key under the finger does not take the focus either)
    e.stopImmediatePropagation();
    if (e.type === "click") wakeUntil = -Infinity;
  }

  const passive = { passive: true, capture: true };
  const active = { capture: true };
  const pokes = ["wheel", "focusin"];
  const releases = ["pointerup", "pointercancel", "touchend", "touchcancel"];
  const gesture = guard.length ? ["mousedown", "mouseup", "click", "dblclick"] : [];
  window.addEventListener("pointermove", onMove, passive);
  window.addEventListener("pointerdown", onPress, passive);
  window.addEventListener("touchstart", onTouchStart, passive);
  window.addEventListener("keydown", onKey, passive);
  for (const type of pokes) window.addEventListener(type, poke, passive);
  for (const type of releases) window.addEventListener(type, onRelease, passive);
  for (const type of gesture) window.addEventListener(type, onGesture, active);
  set(false);
  arm();

  return {
    poke,
    get idle() {
      return idle;
    },
    /** True while the press that brought the controls back is not over. */
    get waking() {
      return wakeUntil !== -Infinity && clock() <= wakeUntil;
    },
    destroy() {
      if (timer !== null) clearTimeout(timer);
      window.removeEventListener("pointermove", onMove, passive);
      window.removeEventListener("pointerdown", onPress, passive);
      window.removeEventListener("touchstart", onTouchStart, passive);
      window.removeEventListener("keydown", onKey, passive);
      for (const type of pokes) window.removeEventListener(type, poke, passive);
      for (const type of releases) window.removeEventListener(type, onRelease, passive);
      for (const type of gesture) window.removeEventListener(type, onGesture, active);
    },
  };
}
