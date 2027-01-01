// The settings sheet (docs/RUNTIME_SPEC.md sections 9 and 9a): countdown, DEFCON level, display, sound,
// indicators, diagnostics. A plain panel beside the picture; the page decides where it goes (index.js).
//
// Vocabulary of the controls, taken from the board itself: things that are on or off are keys that are lit
// or unlit like the number panels; things with a range are faders with a numeric readout in real units.

import { h, replace, setAttr, setText } from "./dom.js";
import { SETTINGS, formatSetting } from "./settings.js";
import { FIELDS, MAX_DISPLAY_SECONDS, fromLocalInputValue, pad2, parseField, toLocalInputValue } from "./timefmt.js";
import { diagnosticRows } from "./diagnostics.js";
import { soundFilesText, tierNoteText } from "./status.js";

/** Element ids of the controls (stable: the tests and the labels use them). */
export const CONTROL_IDS = Object.freeze({
  exposureEV: "exposure",
  roomLights: "room-lights",
  sign: "sign-backlight",
  glare: "glare",
  hdr: "hdr",
  headroom: "headroom",
  volume: "volume",
  relay: "relay",
  tick: "tick",
  roomTone: "room-tone",
  indicators: "indicators",
});

/** The diagnostics rows are refreshed this often while they are open. */
const DIAGNOSTICS_REFRESH_MS = 2000;

/**
 * @param {object} o
 * @param {object} o.app      the application (see createUI in index.js for what the interface uses)
 * @param {() => void} o.onClose
 */
export function createSheet(o) {
  const { app } = o;
  const act = app.act;

  // ---- building blocks ------------------------------------------------------------------------------------

  function section(name, title, ...content) {
    return h(
      "section",
      { class: "section", "aria-labelledby": `legend-${name}`, dataset: { section: name } },
      h("h2", { class: "legend", id: `legend-${name}`, tabindex: "-1", text: title }),
      ...content,
    );
  }

  const faders = {};
  function fader(key, label) {
    const spec = SETTINGS[key];
    const id = CONTROL_IDS[key];
    const out = h("output", { class: "readout", for: id });
    const input = h("input", { type: "range", class: "fader", id, min: spec.min, max: spec.max, step: spec.step });
    const show = (v) => {
      const text = formatSetting(key, v);
      setText(out, text);
      setAttr(input, "aria-valuetext", text);
    };
    input.addEventListener("input", () => {
      const v = Number(input.value);
      show(v);
      act.setSetting(key, v, false);
    });
    input.addEventListener("change", () => act.setSetting(key, Number(input.value), true));
    // Double click (or double tap) puts a fader back to its default, as on a mixing desk.
    input.addEventListener("dblclick", () => act.resetSetting(key));
    const row = h("div", { class: "row", dataset: { setting: key } }, h("label", { class: "row-label", for: id, text: label }), input, out);
    let detent = null;
    faders[key] = {
      row,
      input,
      set(v) {
        const s = String(v);
        if (input.value !== s) input.value = s;
        show(Number(input.value));
        // A tick on the groove marks the default (where a double click puts the fader).
        const d = Number(app.defaults[key]);
        const at = Number.isFinite(d) ? Math.min(1, Math.max(0, (d - spec.min) / (spec.max - spec.min))) : 0.5;
        if (at !== detent) {
          detent = at;
          input.style.setProperty("--detent", at.toFixed(4));
        }
      },
    };
    return row;
  }

  const toggles = {};
  function toggle(key, label, id, onChange) {
    const input = h("input", { type: "checkbox", role: "switch", class: "switch-input", id });
    input.addEventListener("change", () => onChange(input.checked));
    const row = h(
      "div",
      { class: "row", dataset: { setting: key } },
      h("label", { class: "row-label", for: id, text: label }),
      h("span", { class: "switch" }, input, h("span", { class: "key switch-face", "aria-hidden": "true" })),
    );
    toggles[key] = {
      row,
      input,
      set(v) {
        if (input.checked !== !!v) input.checked = !!v;
      },
    };
    return row;
  }
  const settingToggle = (key, label) => toggle(key, label, CONTROL_IDS[key], (on) => act.setSetting(key, on, true));

  function key(id, text, onClick, extra = {}) {
    return h("button", { type: "button", class: "key momentary", id, text, on: { click: onClick }, ...extra });
  }

  // ---- countdown ----------------------------------------------------------------------------------------

  const target = h("input", { type: "datetime-local", class: "well", id: "target", step: "1" });
  target.addEventListener("change", () => {
    const ms = fromLocalInputValue(target.value);
    if (Number.isFinite(ms)) act.setTarget(ms);
    else syncCountdown(true); // an emptied or half-typed field goes back to what the board counts down to
  });

  const fields = FIELDS.map((f) => {
    const id = `remaining-${f.name}`;
    const input = h("input", {
      type: "text",
      class: "well digits",
      id,
      inputmode: "numeric",
      pattern: "[0-9]*",
      maxlength: "2",
      size: "2",
      autocomplete: "off",
      spellcheck: "false",
      enterkeyhint: "done",
      role: "spinbutton",
      "aria-valuemin": "0",
      "aria-valuemax": String(f.max),
    });
    const field = { ...f, input, dirty: false };
    const commit = (atOnce = true) => {
      if (!field.dirty) return;
      field.dirty = false;
      const v = parseField(input.value, f.max);
      if (v === null) syncCountdown(true);
      else act.setRemainingField(f.name, v, atOnce);
    };
    input.addEventListener("focus", () => {
      try {
        input.select();
      } catch {
        /* not selectable in this state */
      }
    });
    input.addEventListener("input", () => {
      const digits = input.value.replace(/\D+/g, "").slice(0, 2);
      if (digits !== input.value) input.value = digits;
      field.dirty = true;
    });
    input.addEventListener("change", () => commit());
    input.addEventListener("blur", () => {
      commit();
      syncCountdown(true);
    });
    input.addEventListener("keydown", (e) => {
      if (e.ctrlKey || e.altKey || e.metaKey) return;
      if (e.key === "Enter") {
        commit();
        syncCountdown(true);
        e.preventDefault();
      } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
        const now = parseField(input.value, f.max);
        const v = Math.min(f.max, Math.max(0, (now === null ? 0 : now) + (e.key === "ArrowUp" ? 1 : -1)));
        input.value = pad2(v);
        field.dirty = true;
        commit(!e.repeat); // a held arrow key: storage is written once, not per repeat
        e.preventDefault();
      }
    });
    field.el = h("div", { class: "module" }, h("label", { class: "module-legend", for: id, text: f.label }), input);
    return field;
  });

  const holdButton = key("hold-button", "Hold", () => act.toggleHold(), { "aria-keyshortcuts": "Space" });
  const resetButton = key("reset-button", "Reset", () => act.reset(), { title: "Count down 3 days 00:22:34 from now" });
  const countdownNote = h("p", { class: "hint", id: "countdown-note", hidden: true });

  function syncCountdown(force) {
    const v = app.view();
    if (!v) return;
    const active = document.activeElement;
    for (const f of fields) {
      setAttr(f.input, "aria-valuenow", v[f.name]);
      if ((active === f.input && !force) || f.dirty) continue;
      const s = pad2(v[f.name]);
      if (f.input.value !== s) f.input.value = s;
    }
    if (active !== target || force) {
      const s = toLocalInputValue(v.targetEpochMs);
      // Compared as times: browsers leave ":00" out of the value they report when the seconds are zero.
      if (target.value !== s && fromLocalInputValue(target.value) !== fromLocalInputValue(s)) target.value = s;
    }
    const canStart = !v.running;
    setText(holdButton, v.running ? "Hold" : "Start");
    holdButton.disabled = v.running && v.expired;
    setAttr(holdButton, "title", v.running ? (v.expired ? "Set a time to count down first" : "Hold the countdown (Space)") : "Start the countdown (Space)");
    setAttr(holdButton, "data-armed", canStart ? "true" : null);
    let note = "";
    if (v.expired) note = "The countdown has reached zero.";
    else if (!v.running) note = "On hold.";
    else if (v.remainingMs > MAX_DISPLAY_SECONDS * 1000) note = "Further away than the board can show (99 days 23:59:59).";
    setText(countdownNote, note);
    countdownNote.hidden = !note;
  }

  // ---- DEFCON -------------------------------------------------------------------------------------------

  const levelKeys = [5, 4, 3, 2, 1].map((n) =>
    h("button", {
      type: "button",
      class: "key level-key",
      "aria-pressed": "false",
      "aria-label": `DEFCON ${n}`,
      "aria-keyshortcuts": String(n),
      dataset: { level: String(n) },
      text: String(n),
      on: { click: () => act.setLevel(n) },
    }),
  );

  function syncLevel() {
    const v = app.view();
    if (!v) return;
    for (const k of levelKeys) setAttr(k, "aria-pressed", Number(k.dataset.level) === v.level ? "true" : "false");
  }

  // ---- display ------------------------------------------------------------------------------------------

  const tierKeys = h("div", { class: "keys", role: "group", "aria-labelledby": "tier-label", id: "tier" });
  const tierNote = h("p", { class: "hint", id: "tier-note", hidden: true });
  let tierList = null;

  function syncTiers() {
    const tiers = app.tiers();
    const names = ["auto", ...tiers.map((t) => t.tier)];
    const sig = names.join("|");
    if (sig !== tierList) {
      tierList = sig;
      replace(
        tierKeys,
        names.map((name) =>
          h("button", {
            type: "button",
            class: "key",
            "aria-pressed": "false",
            dataset: { tier: name },
            text: name === "auto" ? "Auto" : name,
            on: { click: () => act.setSetting("tier", name, true) },
          }),
        ),
      );
    }
    const chosen = names.includes(app.settings.tier) ? app.settings.tier : "auto";
    for (const k of tierKeys.children) setAttr(k, "aria-pressed", k.dataset.tier === chosen ? "true" : "false");
    const note = tierNoteText(app.engineInfo(), chosen, typeof app.tierFailedBefore === "function" ? app.tierFailedBefore() : null);
    setText(tierNote, note);
    tierNote.hidden = !note;
  }

  const stripKeys = [];
  function stripKey(id) {
    const k = h("button", {
      type: "button",
      class: "key",
      id,
      "aria-pressed": "false",
      text: "Test strip",
      title: "Show patches at 1, 1.5, 2, 3, 4, 6 and 8 times white on the picture",
      on: { click: () => act.setStrip(!app.stripOn) },
    });
    stripKeys.push(k);
    return k;
  }

  const hdrRows = h(
    "div",
    { class: "group", id: "hdr-controls", hidden: true },
    settingToggle("hdr", "HDR"),
    fader("headroom", "Headroom"),
    h("div", { class: "row" }, h("span", { class: "row-label" }), stripKey("strip-button-hdr")),
    h("p", {
      class: "hint",
      text: "Headroom is how far above white the display can go. Show the test strip and set it to the last patch whose inner square you can still tell apart.",
    }),
  );

  // ---- sound --------------------------------------------------------------------------------------------

  const soundNote = h("p", { class: "hint", id: "sound-note", hidden: true });

  function syncSound() {
    const s = app.soundState();
    const on = s === "on" || s === "incomplete" || s === "starting" || s === "muted" || s === "suspended";
    toggles.sound.set(on);
    toggles.sound.input.disabled = s === "unsupported";
    let note = "";
    if (s === "unsupported") note = "This browser cannot play the sound.";
    else if (s === "muted") note = "Muted. Press M to hear it again.";
    else if (s === "suspended") note = "The browser paused the sound. It resumes at the next click or key press.";
    else if (s === "error") note = app.soundError() || "The sound could not be started.";
    else if (s === "incomplete") {
      const p = app.soundProblem();
      // (switching it on asks for the missing files again; so does the browser when the network is back)
      note = `${p ? `The sound is on, but ${soundFilesText(p)}.` : "The sound is on, but files of it could not be loaded."} Switch it off and on to try again.`;
    }
    setText(soundNote, note);
    soundNote.hidden = !note;
    setAttr(soundNote, "data-kind", s === "error" || s === "incomplete" ? "error" : null);
  }

  // ---- diagnostics --------------------------------------------------------------------------------------

  const rowsEl = h("dl", { class: "facts", id: "diagnostic-rows" });
  const codeField = h("textarea", {
    class: "well code",
    id: "result-code",
    rows: "4",
    readOnly: true,
    spellcheck: "false",
    "aria-label": "Result code",
    hidden: true,
  });
  codeField.addEventListener("focus", () => {
    try {
      codeField.select();
    } catch {
      /* nothing to select */
    }
  });
  const codeNote = h("p", { class: "hint", id: "result-note", role: "status", hidden: true });
  const copyButton = key("copy-code", "Copy result code", () => {
    // In the click handler, so that the clipboard accepts it.
    const pending = act.copyResultCode();
    codeField.value = pending.code;
    codeField.hidden = false;
    setText(codeNote, "Copying\u2026");
    codeNote.hidden = false;
    pending.done.then((ok) => {
      setText(
        codeNote,
        ok
          ? `Copied (${pending.code.length} characters). Send it to the developer.`
          : "This page may not write to the clipboard here. Select the code above and copy it.",
      );
      if (!ok) {
        try {
          codeField.focus();
          codeField.select();
        } catch {
          /* the field may be gone */
        }
      }
    });
  });

  let diagnosticsTimer = null;
  function syncDiagnostics() {
    if (!details.open || el.hidden) return;
    const rows = diagnosticRows(app.diagnostics());
    // Rewrite only what changed: the list is read by screen readers and may be selected for copying.
    while (rowsEl.children.length > rows.length * 2) rowsEl.removeChild(rowsEl.lastChild);
    rows.forEach((r, i) => {
      let dt = rowsEl.children[i * 2];
      let dd = rowsEl.children[i * 2 + 1];
      if (!dt) {
        dt = rowsEl.appendChild(h("dt"));
        dd = rowsEl.appendChild(h("dd"));
      }
      setText(dt, r.label);
      setText(dd, r.value);
      setAttr(dd, "data-kind", r.alarm ? "error" : null);
    });
  }

  const details = h(
    "details",
    { class: "section diagnostics", id: "diagnostics" },
    h("summary", { class: "legend", text: "Diagnostics" }),
    h("p", { class: "hint", text: "What this device and browser gave the picture engine. The result code holds the same in one line." }),
    rowsEl,
    h("div", { class: "actions" }, copyButton, stripKey("strip-button")),
    codeField,
    codeNote,
  );
  details.addEventListener("toggle", () => {
    if (diagnosticsTimer !== null) clearInterval(diagnosticsTimer);
    diagnosticsTimer = null;
    if (details.open) {
      syncDiagnostics();
      diagnosticsTimer = setInterval(syncDiagnostics, DIAGNOSTICS_REFRESH_MS);
    }
  });

  // ---- the sheet ----------------------------------------------------------------------------------------

  const closeButton = h(
    "button",
    { type: "button", class: "sheet-close", id: "sheet-close", "aria-label": "Close settings", title: "Close (Esc)", on: { click: () => o.onClose() } },
    h("span", { "aria-hidden": "true", text: "\u00d7" }),
  );

  const shortcut = (keys, what) => h("li", null, keys.map((k, i) => [i ? "\u2013" : null, h("kbd", { text: k })]), ` ${what}`);

  const el = h(
    "aside",
    { class: "sheet", id: "sheet", role: "dialog", "aria-labelledby": "sheet-title", tabindex: "-1", hidden: true },
    h("header", { class: "sheet-head" }, h("h1", { class: "sheet-title", id: "sheet-title", text: "Settings" }), closeButton),
    h(
      "div",
      { class: "sheet-body" },
      // The inner box: on a wide bottom sheet its sections stand in columns that are as long as they need
      // to be, and the body scrolls down. (Columns in a box of fixed height would grow sideways, out of reach.)
      h(
        "div",
        { class: "sheet-columns" },
        section(
          "countdown",
          "Countdown",
          h("div", { class: "row wide" }, h("label", { class: "row-label", for: "target", text: "Ends at" }), target),
          h("div", { class: "modules", role: "group", "aria-label": "Time remaining" }, fields.map((f) => f.el)),
          h("div", { class: "actions" }, holdButton, resetButton),
          countdownNote,
        ),
        section("defcon", "DEFCON", h("div", { class: "keys level-keys", role: "group", "aria-label": "DEFCON level" }, levelKeys)),
        section(
          "display",
          "Display",
          fader("exposureEV", "Exposure"),
          fader("roomLights", "Room lights"),
          fader("sign", "Sign backlight"),
          settingToggle("glare", "Glare"),
          hdrRows,
          // a wide row: Auto and three tiers stand in one line beside the label, down to a width of 320 px
          h("div", { class: "row wide" }, h("span", { class: "row-label", id: "tier-label", text: "Quality" }), tierKeys),
          tierNote,
        ),
        section(
          "sound",
          "Sound",
          toggle("sound", "Sound", "sound-on", (on) => act.setSound(on)),
          fader("volume", "Volume"),
          settingToggle("relay", "Relay clicks"),
          settingToggle("tick", "Second tick"),
          settingToggle("roomTone", "Room tone"),
          soundNote,
        ),
        section(
          "indicators",
          "Indicators",
          settingToggle("indicators", "Indicator lamps"),
          h("p", { class: "hint", text: "A red lamp blinks with every second. Green means running, blue on hold, red zero." }),
        ),
        h(
          "div",
          { class: "section actions" },
          key("defaults-button", "Restore defaults", () => act.restoreDefaults(), { title: "Display, sound and indicator settings as delivered. The countdown stays." }),
        ),
        details,
        h(
          "ul",
          { class: "shortcuts", "aria-label": "Keyboard shortcuts" },
          shortcut(["1", "5"], "level"),
          shortcut(["Space"], "hold or start"),
          shortcut(["F"], "fullscreen"),
          shortcut(["S"], "settings"),
          shortcut(["M"], "mute"),
          shortcut(["Esc"], "close"),
        ),
      ),
    ),
  );

  function syncSettings() {
    for (const k of Object.keys(faders)) faders[k].set(app.settings[k]);
    for (const k of Object.keys(toggles)) if (k !== "sound") toggles[k].set(app.settings[k]);
  }

  function syncEngine() {
    hdrRows.hidden = !app.hdrAvailable();
    syncTiers();
    syncDiagnostics();
  }

  function syncStrip() {
    for (const k of stripKeys) setAttr(k, "aria-pressed", app.stripOn ? "true" : "false");
  }

  /**
   * Bring the controls in line with the application. Topics: "all", "level", "countdown", "tick" (a second
   * passed), "settings", "audio", "engine", "strip".
   */
  function sync(topic = "all") {
    if (el.hidden) return; // everything is read again when the sheet opens
    const all = topic === "all";
    if (all || topic === "level") syncLevel();
    if (all || topic === "countdown" || topic === "tick") syncCountdown(false);
    if (all || topic === "settings") syncSettings();
    if (all || topic === "settings" || topic === "engine") syncEngine();
    if (all || topic === "audio") syncSound();
    if (all || topic === "strip") syncStrip();
    if (topic === "audio" || topic === "settings") syncDiagnostics();
  }

  return {
    el,
    closeButton,
    sync,
    get isOpen() {
      return !el.hidden;
    },
    /** Show the sheet. `focus`: a section name ("countdown") whose legend receives the focus, else the sheet. */
    open(focus) {
      el.hidden = false;
      for (const f of fields) f.dirty = false;
      sync("all");
      const legend = focus ? el.querySelector(`#legend-${focus}`) : null;
      const where = legend || el;
      try {
        where.focus({ preventScroll: !legend });
        if (legend && typeof legend.scrollIntoView === "function") legend.scrollIntoView({ block: "start" });
      } catch {
        /* focus is a convenience */
      }
    },
    close() {
      for (const f of fields) f.dirty = false; // a half-typed number is dropped, not applied, when the sheet closes
      el.hidden = true;
      if (diagnosticsTimer !== null) clearInterval(diagnosticsTimer);
      diagnosticsTimer = null;
      if (details.open) details.open = false;
    },
  };
}
