// Loading indicator, short notices and the message that replaces the picture when it cannot be shown
// (docs/RUNTIME_SPEC.md section 9: "a thin progress line and a short text", "Errors are shown as text, never
// as a blank page").

import { h, replace, setAttr, setText } from "./dom.js";

/** How long a notice stays, milliseconds. */
export const NOTICE_MS = 2600;
export const ERROR_NOTICE_MS = 9000;
/**
 * A notice comes up from nothing at most once in this time (docs/RUNTIME_SPEC.md section 7: nothing in the
 * app flashes faster than 3 times per second). A text that replaces one that is standing is not held back.
 */
export const NOTICE_MIN_INTERVAL_MS = 350;

/**
 * The text of the loading indicator for a progress report of the engine, e.g. "Loading 2k plate, 43%".
 * @param {object|null} p { tier, fraction | bytesLoaded + bytesTotal | loaded + total, failed, tilesDone, tilesTotal }
 */
export function loadingText(p) {
  if (!p) return "";
  const name = typeof p.tier === "string" && p.tier ? `${p.tier} plate` : "plate";
  const failed = Number(p.failed) || 0;
  if (failed > 0 && Number(p.tilesDone) >= Number(p.tilesTotal)) {
    return `The ${name} is incomplete: ${failed} of ${p.tilesTotal} layers could not be loaded`;
  }
  const f = loadingFraction(p);
  return f === null ? `Loading ${name}` : `Loading ${name}, ${Math.floor(f * 100)}%`;
}

/** The name of the Quality key for a tier setting: "Auto", or the name of the tier. */
export const tierKeyName = (setting) => (setting === "auto" ? "Auto" : String(setting));

/**
 * The notice for a plate that could not be loaded: what, why (a few words, no addresses), what is shown
 * instead, and what can be done about it.
 * @param {object} e { tier, reason, showing, transient, code } as the engine reports it
 * @param {string|null} [asked] the tier setting somebody just pressed ("auto" or a name): that key tries again
 */
/**
 * The loading line before there is a picture, after an attempt to load the plate failed and while the
 * next one runs: why it takes long, in the engine's few words ("connection stalled", "network error",
 * "HTTP 503").
 */
export function startHintText(reason) {
  const why = typeof reason === "string" && reason ? reason : "no answer";
  return `Loading\u2026 the server does not deliver the plate (${why}). Trying again.`;
}

export function tierFailureText(e, asked = null) {
  const name = e && typeof e.tier === "string" && e.tier ? `${e.tier} plate` : "plate";
  const why = e && typeof e.reason === "string" && e.reason ? ` (${e.reason})` : "";
  let text = `The ${name} could not be loaded${why}.`;
  if (e && typeof e.showing === "string" && e.showing) text += ` Showing ${e.showing}.`;
  // Memory does not come back by asking again; everything else may.
  if (e && e.code === "oom") return text;
  if (asked) text += ` Press ${tierKeyName(asked)} again to retry.`;
  else if (e && e.transient) text += " It will be tried again.";
  return text;
}

/** "2k", "2k and 4k", "1k, 2k and 4k". */
const listOf = (names) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`);

/**
 * The tiers that Auto leaves out although the screen would show them, small to large, each with what keeps
 * it out: info.tierLeftOut, or from an engine that gives the name alone (info.tierHeld) that one tier.
 */
function leftOutTiers(info, sizes, shown) {
  let list = Array.isArray(info.tierLeftOut) ? info.tierLeftOut.filter((x) => x && typeof x.tier === "string" && x.tier) : [];
  if (!list.length && typeof info.tierHeld === "string" && info.tierHeld) list = [{ tier: info.tierHeld, by: "limit" }];
  return list.filter((x) => (sizes.get(x.tier) || 0) > shown).map((x) => ({ tier: x.tier, by: x.by === "budget" ? "budget" : "limit" }));
}

/**
 * "Auto leaves out 4k on this device to save memory; press 4k to load it."
 * A tier that the limit on the automatic choice keeps out is there to save memory too, unless a plate did
 * not finish loading in an earlier page (`failed`, the load guard): then that is why. What the memory budget
 * keeps out is never the guard's doing.
 */
function leftOutText(out, failed) {
  const guard = failed ? out.filter((x) => x.by === "limit").map((x) => x.tier) : [];
  const memory = out.filter((x) => !guard.includes(x.tier)).map((x) => x.tier);
  const it = guard.length === 1 && guard[0] === failed ? "it" : failed;
  let text = "Auto leaves out ";
  if (!guard.length) text += `${listOf(memory)} on this device to save memory`;
  else if (!memory.length) text += `${listOf(guard)} on this device because ${it} did not finish loading last time`;
  else text += `${listOf(memory)} on this device to save memory, and ${listOf(guard)} because ${it} did not finish loading last time`;
  if (out.length > 1) return `${text}; press one of them to load it.`;
  return `${text}; press ${out[0].tier} to ${guard.length && failed === out[0].tier ? "try again" : "load it"}.`;
}

/**
 * The line under the Quality keys: what is on screen, what is on its way, what could not be had, and what
 * Auto leaves out on this device although the screen would show it.
 * @param {object|null} info engine.info: tier, plate, tierTarget, tierLeftOut (or tierHeld), unusableTiers
 * @param {string} chosen the tier setting ("auto" or a name)
 * @param {string|null} [failedBefore] the tier that did not finish loading in an earlier page (load guard)
 */
export function tierNoteText(info, chosen, failedBefore = null) {
  if (!info || !info.tier) return "";
  const size = info.plate ? `, ${info.plate.width} \u00d7 ${info.plate.height}` : "";
  let note = `Showing ${info.tier}${size}.`;
  const want = info.tierTarget;
  if (want && want !== info.tier) return `${note} Loading ${want}.`;
  const unusable = Array.isArray(info.unusableTiers) ? info.unusableTiers : [];
  // What was asked for and is not there: the chosen tier, or with Auto any larger one than the one on screen.
  const sizes = new Map((Array.isArray(info.tiers) ? info.tiers : []).map((t) => [t.tier, t.width * t.height]));
  const shown = sizes.get(info.tier) || 0;
  const missing = unusable.filter((u) => (chosen === "auto" ? (sizes.get(u.tier) || 0) > shown : u.tier === chosen));
  if (!missing.length) {
    // Auto took less than the screen asks for, for the device's sake: say which larger tiers exist and why
    // they are left out.
    const out = chosen === "auto" ? leftOutTiers(info, sizes, shown) : [];
    if (out.length) note += ` ${leftOutText(out, typeof failedBefore === "string" && failedBefore ? failedBefore : "")}`;
    return note;
  }
  const m = missing[missing.length - 1];
  note += ` ${m.tier} could not be loaded${m.reason ? ` (${m.reason})` : ""}`;
  note += m.reason === "not enough GPU memory" ? "." : `; press ${tierKeyName(chosen)} to try again.`;
  return note;
}

/** "3 of its 11 files could not be loaded (network error)": what a sound that is on lacks, and why. */
export function soundFilesText(p) {
  const n = Number(p && p.failed) || 0;
  const of = Number(p && p.wanted) || 0;
  const why = p && typeof p.reason === "string" && p.reason ? ` (${p.reason})` : "";
  return `${n} of its ${of} ${of === 1 ? "file" : "files"} could not be loaded${why}`;
}

/**
 * The notice for a sound that is on although files of it are missing.
 * @param {object} p { wanted, failed, reason, again }; again: a press just asked for them once more, in vain
 */
export function soundProblemText(p) {
  return p && p.again ? `The sound is on, but ${soundFilesText(p)} this time either.` : `The sound is on, but ${soundFilesText(p)}. Press the sound key to try again.`;
}

/** The title of the sound key in that state: what is wrong, and what a press does about it. */
export function soundKeyTitle(p) {
  return `Sound is on, but ${soundFilesText(p)}. ${p && p.again ? "Press to turn it off" : "Press to try again"} (M mutes)`;
}

/** Progress 0..1 of a report, or null when it does not say. */
export function loadingFraction(p) {
  if (!p) return null;
  let f = Number(p.fraction);
  if (!Number.isFinite(f)) {
    const loaded = Number(p.bytesLoaded !== undefined ? p.bytesLoaded : p.loaded);
    const total = Number(p.bytesTotal !== undefined ? p.bytesTotal : p.total);
    f = total > 0 ? loaded / total : NaN;
  }
  if (!Number.isFinite(f)) return null;
  return Math.min(1, Math.max(0, f));
}

/**
 * @param {object} o
 * @param {HTMLElement} o.stage    the element that holds the picture
 * @param {HTMLElement} o.progress the progress line (role="progressbar") with one child, the bar
 * @param {HTMLElement} o.loading  the loading text
 * @param {HTMLElement} o.message  the block for the message that replaces the picture
 */
export function createStatus(o) {
  const { stage, progress, loading, message } = o;
  const bar = progress.firstElementChild || progress.appendChild(h("span"));
  const notice = h("p", { class: "chip notice", id: "notice", role: "status", "aria-live": "polite", hidden: true });
  // In the same corner as the loading text, above it.
  if (loading.parentNode) loading.parentNode.insertBefore(notice, loading);
  else stage.appendChild(notice);
  let noticeTimer = null;
  let noticeKey = null;
  let repeats = 0;
  let lastLoadingText = null;

  function setLoading(p, text) {
    if (!p && !text) {
      progress.hidden = true;
      loading.hidden = true;
      lastLoadingText = null;
      return;
    }
    const f = loadingFraction(p);
    const label = text || loadingText(p);
    const stuck = !!p && Number(p.failed) > 0 && Number(p.tilesDone) >= Number(p.tilesTotal);
    progress.hidden = false;
    loading.hidden = false;
    setAttr(progress, "data-state", stuck ? "stuck" : f === null ? "busy" : "known");
    if (f === null || stuck) {
      setAttr(progress, "aria-valuenow", null);
      bar.style.removeProperty("transform");
    } else {
      setAttr(progress, "aria-valuenow", Math.floor(f * 100));
      bar.style.setProperty("transform", `scaleX(${f.toFixed(4)})`);
    }
    if (label !== lastLoadingText) {
      lastLoadingText = label;
      setText(loading, label);
      setAttr(progress, "aria-valuetext", label);
      setAttr(loading, "data-kind", stuck ? "error" : null);
    }
  }

  let appearedAt = -Infinity; // when the notice last came up from nothing (performance.now())
  let waiting = null; // { text, opts }: a notice that may not come up yet
  let waitTimer = null;

  function hideNotice() {
    if (noticeTimer !== null) clearTimeout(noticeTimer);
    noticeTimer = null;
    noticeKey = null;
    repeats = 0;
    notice.hidden = true;
  }

  function dropWaiting() {
    waiting = null;
    if (waitTimer !== null) clearTimeout(waitTimer);
    waitTimer = null;
  }

  /**
   * Show a short text over the picture.
   * @param {string} text
   * @param {object} [opts] kind: "info" | "error"; sticky: stays until clearNotice(key); key: a name for
   *        clearNotice and for counting repeats; ms: how long it stays
   */
  function showNotice(text, opts = {}) {
    const kind = opts.kind === "error" ? "error" : "info";
    const key = opts.key || text;
    if (notice.hidden) {
      // A notice that left a moment ago and comes again would flash, however good the reason of each one is
      // (a key that is hammered while its request fails every time): the next one waits for its turn, the
      // latest text wins, and an error is not pushed aside by a remark.
      const wait = appearedAt + NOTICE_MIN_INTERVAL_MS - performance.now();
      if (wait > 0) {
        if (!waiting || kind === "error" || waiting.opts.kind !== "error") waiting = { text, opts };
        if (waitTimer === null) {
          waitTimer = setTimeout(() => {
            waitTimer = null;
            const w = waiting;
            waiting = null;
            if (w) showNotice(w.text, w.opts); // (asks again how long is left: a timer may fire early)
          }, Math.ceil(wait));
        }
        return;
      }
      appearedAt = performance.now();
    }
    dropWaiting(); // what is said now is newer than what waited
    // Errors of the same kind in a row (forty tiles that cannot be loaded) are counted, not listed.
    repeats = key === noticeKey && !notice.hidden ? repeats + 1 : 0;
    noticeKey = key;
    setText(notice, repeats > 0 && opts.count ? `${text} (and ${repeats} more)` : text);
    setAttr(notice, "data-kind", kind === "error" ? "error" : null);
    notice.hidden = false;
    if (noticeTimer !== null) clearTimeout(noticeTimer);
    noticeTimer = null;
    if (!opts.sticky) {
      const ms = opts.ms > 0 ? opts.ms : kind === "error" ? ERROR_NOTICE_MS : NOTICE_MS;
      noticeTimer = setTimeout(hideNotice, ms);
    }
  }

  function clearNotice(key) {
    if (waiting && (key === undefined || key === (waiting.opts.key || waiting.text))) dropWaiting();
    if (key === undefined || key === noticeKey) hideNotice();
  }

  /**
   * Replace the picture by a message.
   * @param {object} m { title, text, hint, actions: [{ label, onClick }], detail: Node }
   */
  function showMessage(m) {
    replace(
      message,
      h("h1", { class: "message-title", text: m.title }),
      h("p", { class: "message-text", text: m.text }),
      m.hint ? h("p", { class: "message-hint", text: m.hint }) : null,
      m.actions && m.actions.length
        ? h(
            "div",
            { class: "message-actions" },
            m.actions.map((a) => h("button", { type: "button", class: "key momentary", text: a.label, on: { click: a.onClick } })),
          )
        : null,
      m.detail || null,
    );
    message.hidden = false;
    setAttr(stage, "data-message", "true");
  }

  function hideMessage() {
    message.hidden = true;
    replace(message);
    setAttr(stage, "data-message", null);
  }

  return {
    setLoading,
    notice: showNotice,
    clearNotice,
    showMessage,
    hideMessage,
    get messageShown() {
      return !message.hidden;
    },
  };
}
