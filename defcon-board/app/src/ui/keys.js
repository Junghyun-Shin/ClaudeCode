// Keyboard shortcuts (docs/RUNTIME_SPEC.md section 9): 1..5 level, Space hold / resume, F fullscreen,
// S settings, M mute, Esc closes panels. Pure functions: the caller passes the event.
//
// A key is a shortcut only when it cannot mean something else: never together with Ctrl, Alt or Meta (those
// are the browser's), never while text is being typed or composed, and Space only when no control has the
// focus (on a button Space presses the button). A held key is one command, for the shortcuts (shortcutOf)
// and for the keys that press a focused control (isHeldPress).

/**
 * What kind of element has the focus.
 *   "text"     keys are input here: text and number fields, date fields, selects, editable content
 *   "control"  letters and digits are free, Space and Enter belong to the element: buttons, checkboxes,
 *              radio buttons, faders, links, summaries
 *   "none"     nothing that takes keys (the page itself, the picture)
 * @param {Element|null|undefined} el event.target
 * @returns {"text"|"control"|"none"}
 */
export function targetKind(el) {
  if (!el || typeof el !== "object") return "none";
  if (el.isContentEditable) return "text";
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  if (tag === "TEXTAREA" || tag === "SELECT") return "text";
  if (tag === "INPUT") {
    const type = String(el.type || "text").toLowerCase();
    if (type === "checkbox" || type === "radio" || type === "range" || type === "button" || type === "submit" || type === "reset") {
      return "control";
    }
    return "text";
  }
  if (tag === "BUTTON" || tag === "SUMMARY" || tag === "A" || tag === "AUDIO" || tag === "VIDEO") return "control";
  const role = typeof el.getAttribute === "function" ? el.getAttribute("role") : null;
  if (role === "textbox" || role === "spinbutton" || role === "combobox" || role === "searchbox") return "text";
  if (role === "button" || role === "switch" || role === "slider" || role === "checkbox" || role === "radio" || role === "tab") {
    return "control";
  }
  return "none";
}

/**
 * Whether a keydown event is the repeat of a key that presses the control it is on.
 *
 * A key that is held down repeats some thirty times a second, and on a button, a link or the head of a
 * disclosure every repeated Enter is another click: a held Enter would switch whatever the button switches
 * thirty times a second. The page cancels these events (preventDefault on the keydown stops the click that
 * the browser would derive from it), so a held key is one press, as it is for the shortcuts. Space is
 * included for browsers that repeat it; where it presses on release, cancelling the repeats changes nothing.
 * Faders and fields keep their repeats: there a held arrow key steps through values.
 * @param {KeyboardEvent|object} e needs key, code, repeat, target
 */
export function isHeldPress(e) {
  if (!e || !e.repeat) return false;
  const key = typeof e.key === "string" ? e.key : "";
  const code = typeof e.code === "string" ? e.code : "";
  const enter = key === "Enter" || (key === "" && (code === "Enter" || code === "NumpadEnter"));
  const space = key === " " || key === "Spacebar" || (key === "" && code === "Space");
  if (!enter && !space) return false;
  const el = e.target;
  if (!el || typeof el !== "object") return false;
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  if (tag === "BUTTON" || tag === "SUMMARY" || tag === "A") return true;
  if (tag === "INPUT") {
    const type = String(el.type || "text").toLowerCase();
    return type === "checkbox" || type === "radio" || type === "button" || type === "submit" || type === "reset";
  }
  const role = typeof el.getAttribute === "function" ? el.getAttribute("role") : null;
  return role === "button" || role === "switch" || role === "checkbox" || role === "radio" || role === "tab" || role === "link" || role === "menuitem";
}

const LETTERS = { f: "fullscreen", s: "settings", m: "mute" };
const CODES = { KeyF: "fullscreen", KeyS: "settings", KeyM: "mute" };

/**
 * The shortcut a keydown event stands for, or null.
 * @param {KeyboardEvent|object} e needs key, code, ctrlKey, altKey, metaKey, repeat, isComposing, target
 * @returns {null | {type: "level", level: number} | {type: "hold"|"fullscreen"|"settings"|"mute"|"escape"}}
 */
export function shortcutOf(e) {
  if (!e || e.ctrlKey || e.altKey || e.metaKey) return null;
  if (e.isComposing || e.key === "Process" || e.keyCode === 229) return null;
  const key = typeof e.key === "string" ? e.key : "";
  const code = typeof e.code === "string" ? e.code : "";
  if (key === "Escape" || key === "Esc") return e.repeat ? null : { type: "escape" };
  const kind = targetKind(e.target);
  if (kind === "text") return null;
  if (e.repeat) return null; // a held key is one command
  if (key === " " || key === "Spacebar" || (key === "" && code === "Space")) {
    return kind === "none" ? { type: "hold" } : null;
  }
  if (key.length === 1 && key >= "1" && key <= "5") return { type: "level", level: Number(key) };
  const lower = key.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(LETTERS, lower)) return { type: LETTERS[lower] };
  // Layouts on which the key does not produce the Latin letter or the digit (Cyrillic, Greek, the digit row
  // of AZERTY): fall back to the position of the key. Only for keys that typed a single character which is
  // no ASCII letter or digit: "End" on a number pad without NumLock is not a 1, and "q" is not another letter.
  if (key.length !== 1 || /[a-z0-9]/i.test(key)) return null;
  const m = /^(?:Digit|Numpad)([1-5])$/.exec(code);
  if (m && !e.shiftKey) return { type: "level", level: Number(m[1]) };
  if (key.charCodeAt(0) > 0x7f && Object.prototype.hasOwnProperty.call(CODES, code)) return { type: CODES[code] };
  return null;
}
