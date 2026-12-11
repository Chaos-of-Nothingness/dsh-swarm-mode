/**
 * The one piece of state every module needs: the plugin context.
 *
 * Everything else that used to sit at module scope in `index.js` belongs to a
 * single concern and now lives beside it — the board caches in `board.js`, the
 * delivery budget and wake bookkeeping in `delivery.js`, the HTTP caches in
 * `http.js`. Only `root` is shared across all of them: the board loader resolves
 * a Session to a workspace through it, delivery reaches the subagent runtime
 * through it, and the routes read the live Session list through it.
 *
 * It is assigned once from `apply()` and read everywhere else. Keeping it in an
 * object rather than a module-level `let` is what lets those reads survive the
 * move into separate files — an ES module cannot re-export a binding that a
 * sibling is expected to reassign.
 */

export const runtime = {
  root: null,
  // Wake budget. Read by `normalizeState` when it decides whether a stale
  // `wakes` table should be dropped, written by the config loader.
  wakeLimit: 0,
  // `swarm` = this plugin draws the trigger row with the group and sender;
  // `native` = the host's own row stays. Config-backed, served to the client so
  // it stops being a per-browser button that only took effect after a reload.
  triggerRow: 'swarm',
  /*
   * Everything that used to be a module constant, in one object the config
   * loader overwrites at `apply()`.
   *
   * These are read at call time, never captured at import time, so a value here
   * is a default rather than a decision: `readConfig` replaces the whole object
   * before any request is served. Kept numeric and unit-suffixed (`…Ms`, `…Sec`)
   * because every one of them ends up in a `setTimeout` or a comparison and a
   * bare `60` is the kind of number that gets mistaken for sixty seconds when it
   * is sixty milliseconds.
   */
  settings: {
    // Delivery budget window: how long one member's wake of another counts
    // against `wakeLimit`.
    wakeWindowMs: 60_000,
    // How long an unanswered arrow stays "being answered" before it is swept.
    wakeGraceMs: 90_000,
    // How often a running Session's status is re-read while a pane is open.
    statusTickMs: 350,
    // How often the resident map is swept for members that left a turn.
    sweepMs: 1500,
    // Free-form note length cap, in characters.
    noteMax: 160,
    // One-line notice cap, in characters.
    noticeSummaryMax: 120,
    // Avatar data-URI cap, in bytes. A 64KB upload cannot reach this; it exists
    // to keep a hand-edited board bounded.
    avatarUriMax: 200_000,
    // How many trailing events a status read replays to reconstruct a turn.
    tailEvents: 24,
    // Bound on the per-agent event replay buffer.
    replayCap: 400,
    // Verbose logging. Off by default: the panel is the interface, and a chat
    // window that prints on every state change is not more informative, just
    // noisier. See `DEBUG` in client.js for the browser half.
    debug: false,
  },
}

/*
 * Verbose trace for the Host half.
 *
 * The server side has no console worth reading either: a busy board settles a
 * turn every few seconds, and every one of them would print. Callers that have
 * something worth saying behind this switch say it through here instead of
 * deciding for themselves, so `config.debug` is the only place the decision is
 * made. Errors and data-loss warnings stay on `console.error` — those are not
 * debug output.
 */
export function debugLog(...args) {
  if (runtime.settings?.debug !== true) return
  // eslint-disable-next-line no-console
  console.debug('[swarm-mode]', ...args)
}
