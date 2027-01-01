// The load guard (docs/RUNTIME_SPEC.md section 9). A phone or a tablet closes a tab that takes too much
// memory, and nothing in a page can see that coming or catch it. What a page can do is not to walk into the
// same wall twice: it writes down that a large plate is on its way, and takes the note away when the plate
// has arrived, when it is no longer on its way or when the page is left in the ordinary way. A note that is
// still there at the next start, with no page behind it, says that its page ended in between. That is
// recorded, and from then on the automatic choice leaves such plates out on this device, and a stored
// setting that names the one that did not arrive is not followed by itself, until a large plate has arrived
// whole (which takes a press of its Quality key).
//
// What is stored, each under a key of its own (store.js):
//   the record of a failure   { tier, state: "failed" }    one for the site
//   the note of a page        { tier, state: "loading" }   one per page, under the id the page gave itself
//
// Several pages of this site can be open at once, so every page has its own note and never touches that of
// another page that is alive. Whether a note has a page behind it is told by a lock (Web Locks): a page
// holds the lock that carries its id for as long as its note exists, and the browser gives a lock back when
// its page ends, however it ends. A starting page only asks which locks are held; it takes none. Where
// there are no Web Locks a note found at the start counts as a failure: the careful reading.
//
// This file is the logic only: what the notes mean, and what follows from what the engine is doing. Storage
// is store.js, the wiring is main.js.

/** Longest tier name that is kept from storage. */
const MAX_NAME = 16;
const ID = /^[a-z0-9]{8,24}$/;

/** Whether `tier` is a name that the guard stores. */
export const guardTierOk = (tier) => typeof tier === "string" && tier.length >= 1 && tier.length <= MAX_NAME && /^[A-Za-z0-9._-]+$/.test(tier);

/** Whether `id` is the id of a page's note. */
export const guardIdOk = (id) => typeof id === "string" && ID.test(id);

/** A stored value made safe: { tier, state: "loading" | "failed" }, or null for anything else. */
export function normalizeGuard(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const { tier, state } = v;
  if (!guardTierOk(tier)) return null;
  if (state !== "loading" && state !== "failed") return null;
  return { tier, state };
}

/** An id for the note of one page: 16 letters and digits, different for every page that is open. */
export function newGuardId(random = Math.random) {
  let id = "";
  while (id.length < 16) id += Math.floor(random() * 36 ** 6).toString(36);
  return id.slice(0, 16);
}

/**
 * What a page makes of what it finds at its start.
 * @param {{failed: {tier: string}|null, notes: Array<{id: string, tier: string}>}} found store.guardNotes()
 * @param {Set<string>|null} alive ids of the pages that hold their lock now; null: that cannot be known
 * @returns {{failed: string|null, fresh: boolean, dead: string[]}} failed: the tier that did not finish
 *          loading in an earlier page; fresh: this page is the one that finds that out; dead: the ids of the
 *          notes without a page behind them (they are taken away)
 */
export function guardAtStart(found, alive) {
  const notes = found && Array.isArray(found.notes) ? found.notes.filter((n) => n && guardIdOk(n.id) && guardTierOk(n.tier)) : [];
  const dead = notes.filter((n) => !(alive && typeof alive.has === "function" && alive.has(n.id)));
  if (dead.length) return { failed: dead[0].tier, fresh: true, dead: dead.map((n) => n.id) };
  const before = found && found.failed && guardTierOk(found.failed.tier) ? found.failed.tier : null;
  return { failed: before, fresh: false, dead: [] };
}

/**
 * What the engine's state means for the note of this page.
 *
 * A tier counts as large when it has more than `heavyPixels` plate pixels. While one is the engine's target
 * and not whole on screen, the page's note names it. In every other state there is no note: a smaller tier
 * is the target (the large one was never asked for, was given up by the setting or by the automatic choice,
 * or the engine waits to try again). When a large tier is whole on screen, the device holds it: whatever was
 * recorded before is forgiven.
 *
 * @param {object|null} info engine.info: tiers [{tier, width, height}], tier, tierTarget, tierComplete
 * @param {number} heavyPixels
 * @returns {{loading: string|null, whole: boolean}}
 */
export function guardFor(info, heavyPixels) {
  if (!info || !Array.isArray(info.tiers) || !(heavyPixels > 0)) return { loading: null, whole: false };
  const heavy = (name) => {
    const t = typeof name === "string" ? info.tiers.find((x) => x && x.tier === name) : null;
    return !!t && t.width * t.height > heavyPixels;
  };
  const shown = info.tierComplete === true ? info.tier : null;
  const target = info.tierTarget;
  return {
    loading: heavy(target) && target !== shown && guardTierOk(target) ? target : null,
    whole: heavy(shown),
  };
}

/** What the page says once, at the start after a large plate did not arrive. */
export function guardNoticeText(tier) {
  return `The ${tier} plate did not finish loading last time, so Auto leaves it out now. Press ${tier} to try again.`;
}

/** The name of the lock a page holds while its note exists: this, a slash and the id of the page. */
export const GUARD_LOCK = "defcon-board/loading-a-large-plate";

/**
 * The ids of the pages that hold their lock right now, or have asked for it. Nothing is taken: the lock
 * manager is only asked what it has. Resolves null where that cannot be known: no Web Locks (`locks` null),
 * an error, or no answer within `patienceMs`.
 * @param {LockManager|null} locks navigator.locks
 * @returns {Promise<Set<string>|null>}
 */
export function aliveGuardIds(locks, patienceMs = 250, setTimer = (fn, ms) => setTimeout(fn, ms)) {
  return new Promise((resolve) => {
    let over = false;
    const finish = (ids) => {
      if (over) return;
      over = true;
      resolve(ids);
    };
    try {
      if (!locks || typeof locks.query !== "function") return finish(null);
      setTimer(() => finish(null), patienceMs);
      Promise.resolve(locks.query()).then(
        (state) => {
          const ids = new Set();
          const prefix = `${GUARD_LOCK}/`;
          for (const list of [state && state.held, state && state.pending]) {
            for (const lock of Array.isArray(list) ? list : []) {
              if (lock && typeof lock.name === "string" && lock.name.startsWith(prefix)) ids.add(lock.name.slice(prefix.length));
            }
          }
          finish(ids);
        },
        () => finish(null),
      );
    } catch {
      finish(null);
    }
    return undefined;
  });
}

/**
 * Take the lock of the page `id` and hold it until the returned function is called. `onHeld` is called once,
 * as soon as the lock is held: only then does the page write its note, so that a note in storage always has
 * a lock behind it while its page is alive. Without Web Locks, on an error, or when the lock manager has not
 * answered within `patienceMs`, `onHeld` is called all the same: the note matters more than the lock (another
 * page then reads it as a failure, the careful way round). Not called after the release.
 */
export function holdGuardLock(locks, id, onHeld, patienceMs = 250, setTimer = (fn, ms) => setTimeout(fn, ms)) {
  let release = null;
  let released = false;
  let told = false;
  const tell = () => {
    if (told || released) return;
    told = true;
    try {
      onHeld();
    } catch {
      /* the page's own business */
    }
  };
  try {
    if (locks && typeof locks.request === "function") {
      setTimer(tell, patienceMs);
      const held = locks.request(`${GUARD_LOCK}/${id}`, () => {
        if (released) return undefined;
        return new Promise((resolve) => {
          release = resolve; // (first: what onHeld does may end in the release)
          tell();
        });
      });
      Promise.resolve(held).catch(tell);
    } else {
      tell();
    }
  } catch {
    tell();
  }
  return () => {
    released = true;
    if (release) release();
    release = null;
  };
}
