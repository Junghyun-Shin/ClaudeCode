// The interface of the DEFCON board (docs/RUNTIME_SPEC.md section 9): the picture is the interface, everything
// here stays out of its way. This module owns the DOM around the canvas: hit testing on the picture, the
// control cluster, the settings sheet and where it goes, keyboard shortcuts, loading indicator and messages.
// It knows nothing about engines; it talks to the application object that main.js passes in:
//
//   app.settings, app.defaults         effective values and defaults of all settings (settings.js)
//   app.view()                         sim.view(now), or null before the simulation exists
//   app.hitRegion(x, y)                region id of the plate under a client position, or null
//   app.soundState()                   "unsupported" | "off" | "starting" | "on" | "incomplete" | "muted" |
//                                      "suspended" | "error" ("incomplete": on, but files of it are missing)
//   app.soundError()                   why the sound could not start, or ""
//   app.soundProblem()                 what an "incomplete" sound lacks: { wanted, failed, reason, again }, or
//                                      null (again: a press has asked for the files once more, in vain)
//   app.tiers()                        [{ tier, width, height }] of the plate
//   app.engineInfo()                   engine.info or null
//   app.hdrAvailable()                 whether HDR output can be switched on
//   app.fullscreen()                   { active, available }
//   app.diagnostics()                  sources for diagnosticRows()
//   app.safeAspect()                   width / height of the rectangle of the plate that must stay visible
//   app.stripOn                        whether the HDR test strip is shown
//   app.act                            setLevel(n), toggleHold(), reset(), setTarget(ms),
//                                      setRemainingField(name, value), setSetting(key, value, commit),
//                                      resetSetting(key), restoreDefaults(), setSound(on), toggleSound(),
//                                      toggleMute(), toggleFullscreen(), copyResultCode(), setStrip(on)
//
// and the application calls ui.sync(topic) when something changed.

import { h, setAttr, setText } from "./dom.js";
import { createCluster, createIdleWatch } from "./cluster.js";
import { createSheet } from "./sheet.js";
import { createStatus } from "./status.js";
import { isHeldPress, shortcutOf } from "./keys.js";
import { sheetPlacement } from "./layout.js";
import { spokenDate, spokenDuration } from "./timefmt.js";

/** Text alternative of the picture for a simulation view. */
export function describeBoard(v) {
  if (!v) return "DEFCON status board";
  let countdown;
  if (v.expired) countdown = "The countdown has reached zero.";
  else if (v.running) countdown = `Counting down to ${spokenDate(v.targetEpochMs)}.`;
  else countdown = `Countdown on hold at ${spokenDuration(v)}.`;
  return `DEFCON status board at level ${v.level}. ${countdown}`;
}

/** Labels of the HDR test strip patches. */
const STRIP_LABELS = ["1\u00d7", "1.5\u00d7", "2\u00d7", "3\u00d7", "4\u00d7", "6\u00d7", "8\u00d7"];

/**
 * @param {object} app see above
 * @param {object} [els] elements of the page shell (default: looked up by id)
 */
export function createUI(app, els = {}) {
  const root = els.root || document.getElementById("app");
  const stage = els.stage || document.getElementById("stage");
  const canvas = els.canvas || document.getElementById("board");
  const act = app.act;

  const status = createStatus({
    stage,
    progress: els.progress || document.getElementById("progress"),
    loading: els.loading || document.getElementById("loading"),
    message: els.message || document.getElementById("message"),
  });

  // Level changes are visible in the picture; this line tells them to people who cannot see it.
  const announcer = h("p", { class: "visually-hidden", role: "status", "aria-live": "polite", id: "announcer" });
  stage.appendChild(announcer);

  const stripLegend = h(
    "div",
    { class: "strip-legend", id: "strip-legend", "aria-hidden": "true", hidden: true },
    STRIP_LABELS.map((t) => h("span", { text: t })),
  );
  stage.appendChild(stripLegend);

  // ---- settings sheet and its place -------------------------------------------------------------------

  let sheetOpen = false;
  const sheet = createSheet({ app, onClose: () => closeSheet() });
  root.appendChild(sheet.el);

  function placeSheet() {
    if (!sheetOpen) {
      setAttr(root, "data-sheet", "closed");
      root.style.removeProperty("--sheet-size");
      return;
    }
    let em = 14;
    try {
      em = parseFloat(getComputedStyle(root).fontSize) || 14;
    } catch {
      /* keep the default */
    }
    const place = sheetPlacement({ width: root.clientWidth, height: root.clientHeight, em, safeAspect: app.safeAspect() });
    setAttr(root, "data-sheet", place.mode);
    root.style.setProperty("--sheet-size", `${place.size}px`);
  }

  function openSheet(focus) {
    if (!sheetOpen) {
      sheetOpen = true;
      placeSheet();
    }
    sheet.open(focus);
    syncCluster();
    idle.poke();
  }

  function closeSheet() {
    if (!sheetOpen) return;
    const hadFocus = sheet.el.contains(document.activeElement);
    sheetOpen = false;
    sheet.close();
    placeSheet();
    if (app.stripOn) act.setStrip(false); // its switch is in the sheet
    syncCluster();
    if (hadFocus) {
      try {
        cluster.settingsButton.focus({ preventScroll: true });
      } catch {
        /* focus is a convenience */
      }
    }
    idle.poke();
  }

  const toggleSheet = () => (sheetOpen ? closeSheet() : openSheet());

  // ---- control cluster, idle state ----------------------------------------------------------------------

  const cluster = createCluster({
    stage,
    actions: { toggleSheet, toggleSound: () => act.toggleSound(), toggleFullscreen: () => act.toggleFullscreen() },
  });
  let pointerOnCluster = false;
  cluster.el.addEventListener("pointerenter", (e) => {
    if (e.pointerType !== "touch") pointerOnCluster = true;
  });
  cluster.el.addEventListener("pointerleave", () => {
    pointerOnCluster = false;
  });

  function keyboardFocusOnCluster() {
    const a = document.activeElement;
    if (!a || !cluster.el.contains(a)) return false;
    try {
      return a.matches(":focus-visible");
    } catch {
      return true; // a browser without :focus-visible: keep focused controls on screen
    }
  }

  const idle = createIdleWatch({
    root,
    hold: () => sheetOpen || pointerOnCluster || keyboardFocusOnCluster() || status.messageShown,
    guard: [cluster.el], // what is hidden while idle: the press that brings it back does not press it
  });

  function syncCluster() {
    const fs = app.fullscreen();
    cluster.update({ sheetOpen, sound: app.soundState(), soundProblem: app.soundProblem(), fullscreen: fs.active, fullscreenAvailable: fs.available });
  }

  // ---- the picture: hit testing -------------------------------------------------------------------------

  const levelOf = (region) => {
    const m = /^level\.([1-5])$/.exec(region || "");
    return m ? Number(m[1]) : 0;
  };
  const opensCountdown = (region) => typeof region === "string" && region.startsWith("module.");

  canvas.addEventListener("click", (e) => {
    if (e.button !== 0) return;
    const region = app.hitRegion(e.clientX, e.clientY);
    const level = levelOf(region);
    if (level) act.setLevel(level);
    else if (opensCountdown(region)) openSheet("countdown");
  });

  // Hover shows a pointer cursor, nothing else: no highlight is ever drawn over the picture.
  let cursor = "";
  function setCursor(value) {
    if (value === cursor) return;
    cursor = value;
    setAttr(stage, "data-cursor", value || null);
  }
  canvas.addEventListener(
    "pointermove",
    (e) => {
      if (e.pointerType === "touch") return;
      const region = app.hitRegion(e.clientX, e.clientY);
      setCursor(levelOf(region) || opensCountdown(region) ? "pointer" : "");
    },
    { passive: true },
  );
  canvas.addEventListener("pointerleave", () => setCursor(""), { passive: true });

  // ---- keyboard -----------------------------------------------------------------------------------------

  function onKeyDown(e) {
    if (e.defaultPrevented) return;
    const s = shortcutOf(e);
    if (!s) return;
    if (s.type === "escape") {
      if (sheetOpen) closeSheet();
      else if (app.stripOn) act.setStrip(false);
      else return;
    } else if (s.type === "level") act.setLevel(s.level);
    else if (s.type === "hold") act.toggleHold();
    else if (s.type === "fullscreen") act.toggleFullscreen();
    else if (s.type === "settings") toggleSheet();
    else if (s.type === "mute") act.toggleMute();
    e.preventDefault();
  }
  document.addEventListener("keydown", onKeyDown);

  // A key held down on a button is one press, not thirty a second (see isHeldPress). Capture phase: before
  // any handler of the page, and before the browser turns the repeated key into another click.
  function onHeldKey(e) {
    if (isHeldPress(e)) e.preventDefault();
  }
  document.addEventListener("keydown", onHeldKey, true);

  // ---- window size --------------------------------------------------------------------------------------

  function onResize() {
    if (sheetOpen) placeSheet();
    if (app.stripOn) act.setStrip(true); // the strip moved with the canvas: fetch its new position
  }
  window.addEventListener("resize", onResize);
  let stageObserver = null;
  if (typeof ResizeObserver === "function") {
    stageObserver = new ResizeObserver(() => {
      if (app.stripOn) act.setStrip(true);
    });
    stageObserver.observe(stage);
  }

  // ---- what the application tells us --------------------------------------------------------------------

  let lastLevel = 0;
  function syncPicture(announce) {
    const v = app.view();
    setAttr(canvas, "aria-label", describeBoard(v));
    if (v && v.level !== lastLevel) {
      if (lastLevel && announce) setText(announcer, `DEFCON ${v.level}`);
      lastLevel = v.level;
    }
  }

  /**
   * Position the labels of the HDR test strip. `layout`: what engine.showHdrStrip(true) returned
   * ({ x, y, width, height } in CSS pixels relative to the canvas), or null to hide them.
   */
  function setStripLayout(layout) {
    const ok = layout && [layout.x, layout.y, layout.width, layout.height].every((n) => typeof n === "number" && Number.isFinite(n));
    stripLegend.hidden = !ok;
    if (!ok) return;
    stripLegend.style.setProperty("left", `${layout.x}px`);
    stripLegend.style.setProperty("top", `${layout.y + layout.height}px`);
    stripLegend.style.setProperty("width", `${layout.width}px`);
  }

  /**
   * Topics: "all", "level", "countdown", "tick", "settings", "audio", "engine", "fullscreen", "strip".
   */
  function sync(topic = "all") {
    const all = topic === "all";
    if (all || topic === "level" || topic === "countdown") syncPicture(topic === "level");
    if (all || topic === "audio" || topic === "fullscreen") syncCluster();
    if (all || topic === "engine") {
      if (sheetOpen) placeSheet(); // the plate, and with it the shape of the board, is known now
    }
    if (topic !== "fullscreen") sheet.sync(topic);
  }

  syncPicture(false);
  syncCluster();
  placeSheet();

  return {
    status,
    sync,
    openSheet,
    closeSheet,
    toggleSheet,
    setStripLayout,
    get sheetOpen() {
      return sheetOpen;
    },
    get idle() {
      return idle.idle;
    },
    /** Tell assistive technology something that is only visible in the picture. */
    announce(text) {
      setText(announcer, text);
    },
    destroy() {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("keydown", onHeldKey, true);
      window.removeEventListener("resize", onResize);
      if (stageObserver) stageObserver.disconnect();
      idle.destroy();
    },
  };
}
