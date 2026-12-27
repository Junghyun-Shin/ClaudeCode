// Conversions between the countdown and the form controls of the settings sheet. Pure functions.

export const MS_PER_SECOND = 1000;
export const SECONDS_PER_DAY = 86400;
/** Largest value the board can show: 99 d 23 h 59 m 59 s. */
export const MAX_DISPLAY_SECONDS = 99 * SECONDS_PER_DAY + 23 * 3600 + 59 * 60 + 59;

/** The four fields of a duration, in the order of the board. */
export const FIELDS = Object.freeze([
  Object.freeze({ name: "days", label: "Days", max: 99, seconds: SECONDS_PER_DAY }),
  Object.freeze({ name: "hours", label: "Hours", max: 23, seconds: 3600 }),
  Object.freeze({ name: "minutes", label: "Minutes", max: 59, seconds: 60 }),
  Object.freeze({ name: "seconds", label: "Seconds", max: 59, seconds: 1 }),
]);

export const pad2 = (n) => String(Math.max(0, Math.floor(Number(n) || 0))).padStart(2, "0");

/** { days, hours, minutes, seconds } -> milliseconds. Each field is clamped to its range first. */
export function joinDuration(parts) {
  let total = 0;
  for (const f of FIELDS) {
    const v = Math.floor(Number(parts && parts[f.name]));
    total += (Number.isFinite(v) ? Math.min(f.max, Math.max(0, v)) : 0) * f.seconds;
  }
  return total * MS_PER_SECOND;
}

/** What a user typed into one duration field -> an integer in the field's range, or null when it is no number. */
export function parseField(text, max) {
  const s = String(text === null || text === undefined ? "" : text).trim();
  if (!/^\d{1,4}$/.test(s)) return null;
  return Math.min(max, Number(s));
}

/**
 * Epoch milliseconds -> the value of an <input type="datetime-local" step="1"> in local time,
 * "YYYY-MM-DDTHH:MM:SS". A target between two seconds is shown as the second in which it lies. Empty string
 * when the time cannot be shown (not finite, or a year outside 0001..9999).
 */
export function toLocalInputValue(epochMs) {
  if (typeof epochMs !== "number" || !Number.isFinite(epochMs)) return "";
  const d = new Date(Math.floor(epochMs / MS_PER_SECOND) * MS_PER_SECOND);
  const y = d.getFullYear();
  if (!Number.isFinite(y) || y < 1 || y > 9999) return "";
  return (
    `${String(y).padStart(4, "0")}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}` +
    `T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
  );
}

/**
 * The value of a datetime-local control -> epoch milliseconds (local time), or NaN. Accepts the forms browsers
 * produce: "YYYY-MM-DDTHH:MM", with ":SS" and with ".sss".
 */
export function fromLocalInputValue(value) {
  const m = /^(\d{4,6})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(String(value || "").trim());
  if (!m) return NaN;
  const [y, mo, d, h, mi] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])];
  const s = m[6] === undefined ? 0 : Number(m[6]);
  const ms = m[7] === undefined ? 0 : Number(m[7].padEnd(3, "0"));
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return NaN;
  const date = new Date(2000, 0, 1, 0, 0, 0, 0);
  date.setFullYear(y, mo - 1, d); // setFullYear: years below 100 are taken literally
  date.setHours(h, mi, s, ms);
  // 31 February and the like roll over into the next month: not what was typed.
  if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d) return NaN;
  return date.getTime();
}

/** "3 days 0 hours 22 minutes 34 seconds", for the text alternative of the picture. */
export function spokenDuration(fields) {
  const unit = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  return [unit(fields.days, "day"), unit(fields.hours, "hour"), unit(fields.minutes, "minute"), unit(fields.seconds, "second")].join(" ");
}

/** A date and time in the user's own notation, or an ISO string where Intl is not available. */
export function spokenDate(epochMs) {
  if (typeof epochMs !== "number" || !Number.isFinite(epochMs)) return "";
  const d = new Date(epochMs);
  try {
    return new Intl.DateTimeFormat(undefined, { dateStyle: "long", timeStyle: "medium" }).format(d);
  } catch {
    try {
      return d.toISOString();
    } catch {
      return "";
    }
  }
}
