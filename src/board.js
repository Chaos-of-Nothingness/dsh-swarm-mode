/**
 * The board: one JSON file per workspace, and the table operations on it.
 *
 * `agents` are the graph nodes, `groups` are the conversations (a direct
 * message is just a group with two members), `tags` say which of them a turn
 * belongs to, and `unread` counts what is waiting. The file outlives the
 * Sessions it was born in: a conversation that is deleted leaves a row behind
 * until `prune` in `board-maintenance` takes it out, which is deliberate — the
 * roster is history, not a mirror.
 *
 * Everything here is pure except `loadState`/`saveState`, which touch the
 * filesystem through the paths resolved at the top.
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

import { HUMAN_ID } from './constants.js'
import { runtime } from './runtime.js'
/* ------------------------------------------------------------------ store -- */


// Session ids arrive with and without the `session-` spelling; one key for both.
export function keyOf(sessionId) {
  const raw = String(sessionId ?? '')
  return raw.startsWith('session-') ? raw.slice('session-'.length) : raw
}

/**
 * The board is a file inside the workspace it describes:
 * `<workspace>/.dsh/swarm/board.json`. One workspace, one file, so every
 * conversation in it looks at the same picture, and the picture travels with
 * the directory instead of with whichever session happened to open first.
 */
export function boardFile(workspace) {
  const dir = path.join(String(workspace.path), '.dsh', 'swarm')
  fs.mkdirSync(dir, { recursive: true })
  return path.join(dir, 'board.json')
}

/**
 * Where a board lives when its Session cannot name a workspace.
 *
 * It does not. A board outside a workspace is data the user cannot find, cannot
 * back up and cannot delete by getting rid of the workspace, so the fallback is
 * now "memory only": `loadState` returns a board bound to no file, and the next
 * process starts from a blank one. Returning null here is what makes that path
 * explicit rather than a missing directory.
 */
export function fallbackFile() {
  return null
}

/**
 * Delete boards written by the per-Session layout this plugin no longer uses.
 *
 * Before boards moved to `<workspace>/.dsh/swarm/board.json`, each Session got
 * its own `~/.dsh/swarm/session-<uuid>.json`. Nothing reads that name any more,
 * so on an upgraded machine they are pure residue — invisible to the user,
 * outside the workspace, and never touched by deleting the workspace. Swept on
 * activation, with an age guard so a file another build still writes is not
 * pulled out from under it mid-session.
 *
 * Returns the number of files removed.
 */
export function sweepLegacyBoards(days = 7) {
  const dir = path.join(os.homedir(), '.dsh', 'swarm')
  let names
  try {
    names = fs.readdirSync(dir)
  } catch {
    return 0
  }
  const cutoff = Date.now() - Math.max(1, days) * 24 * 60 * 60 * 1000
  const aged = (file) => {
    try {
      return fs.statSync(file).mtimeMs <= cutoff
    } catch {
      return false
    }
  }
  const emptyBoard = (file) => {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (parsed === null || typeof parsed !== 'object') return false
      return (parsed.sessions?.length ?? 0) === 0
        && (parsed.agents?.length ?? 0) === 0
        && (parsed.groups?.length ?? 0) === 0
    } catch {
      return false
    }
  }
  let removed = 0
  for (const name of names) {
    const file = path.join(dir, name)
    let doomed = false
    if (/^session-[A-Za-z0-9-]+\.json$/.test(name)) {
      doomed = aged(file)
    } else if (name === '.json') {
      // A board written with an empty workspace id used to land on this name.
      // Nothing reads it; it is whatever a corrupted lookup produced.
      doomed = aged(file)
    } else if (/^workspace-.+\.json$/.test(name)) {
      // The fallback board is only a staging copy for a Session whose workspace
      // could not be resolved. One that never received a member is residue, and
      // an emptied one comes back the next time it is needed.
      doomed = aged(file) && emptyBoard(file)
    }
    if (!doomed) continue
    try {
      fs.unlinkSync(file)
      removed += 1
    } catch {
      /* a file we cannot stat or remove is left alone */
    }
  }
  if (removed > 0) console.info(`[swarm-mode] removed ${removed} stale board file(s) from ${dir}`)
  return removed
}

/**
 * The workspace a Session belongs to.
 *
 * `hint` is the Session itself, when the caller already holds one. The live
 * Agent is the usual way in for a subagent, but at `turn/end` the caller has the
 * Session object in hand and the Agent may already be on its way out — reading
 * the cwd off whichever is present keeps the board lookup from falling back to
 * a detached file and silently finding no pending tag.
 */
/** Live agents are keyed `session-<uuid>`; board rows are keyed either way. */
export function liveAgent(ctx, sessionId) {
  try {
    const direct = ctx.agents.get(sessionId)
    if (direct !== undefined) return direct
    const key = keyOf(sessionId)
    if (key === '') return undefined
    for (const agent of ctx.agents.list()) {
      if (keyOf(agent.id) === key) return agent
    }
  } catch {
    /* a cold Session has no agent */
  }
  return undefined
}

/** Workspaces already matched to a Session, so the file scan runs once. */
const owners = new Map()

export function workspaceOf(ctx, sessionId, hint) {
  const key = keyOf(sessionId)
  // Membership is stable for a Session's lifetime, and a hit here skips a full
  // registry scan — which every assistant message used to pay, because the
  // loader resolves the workspace before it looks in `stores`. Only hits are
  // remembered: a miss may simply mean the workspace is not registered yet, and
  // caching that would freeze a Session out of its board for the process life.
  if (key !== '') {
    const known = owners.get(key)
    if (known !== undefined) return known
  }
  let found
  try {
    const registry = ctx.get('workspaceRegistry')
    if (registry === undefined) return undefined
    const list = registry.list()
    for (const workspace of list) {
      if (workspace.sessionIds.some((id) => keyOf(id) === key)) {
        found = workspace
        break
      }
    }
    // A subagent Session is never listed by its workspace; its cwd is the way in.
    if (found === undefined) {
      const agent = liveAgent(ctx, sessionId)
      const cwd = agent?.session?.header?.cwd ?? hint?.header?.cwd
      if (typeof cwd === 'string' && cwd !== '') {
        for (const workspace of list) {
          if (String(workspace.path).toLowerCase() === cwd.toLowerCase()) {
            found = workspace
            break
          }
        }
      }
    }
  } catch {
    /* an unregistered Session has no workspace */
  }
  if (found !== undefined && key !== '') owners.set(key, found)
  return found
}

/** Drop a remembered workspace — used when a Session is re-homed or pruned. */
export function forgetWorkspaceOf(sessionId) {
  const key = keyOf(sessionId)
  if (key !== '') owners.delete(key)
}

export function blankState(workspaceId) {
  return {
    version: 2,
    // `sessionId` mirrors the workspace id so older readers keep working.
    sessionId: workspaceId,
    workspaceId,
    sessions: [],
    human: { id: HUMAN_ID, role: 'human', name: 'You' },
    agents: [],
    groups: [],
    // Which turns belong to which group. No message bodies — a turn lives in its
    // own session, and this is only the routing table for forwarding.
    tags: [],
    // A tool call always lands before the reply it is about, so the tag is
    // recorded here and resolved to a turn at `turn/end`.
    tagPending: {},
    // Unread as a count, not as a replay of the messages that produced it. The
    // board used to keep every message body so it could answer "what did this
    // node miss"; that made the file the only copy of the transcript and made
    // every write rewrite it. A number per member per group answers the same
    // question — the red dot is a count, and a count is all it ever needed.
    unread: {},
    // Address-book grants: a parent hands its own peers to one of its children.
    expose: [],
    // `cut[memberKey] = [agentId...]` — contacts this member removed from its
    // own address book. The other side's book is edited at the same time.
    cut: {},
    // `retired = [bareKey...]` — Sessions that were taken off the board by
    // `swarm_remove`. Their DSH conversation may still be opened from the
    // host's own panel (its catalog is append-only), but a retired Session is
    // never boarded again by the auto-join in `guard`, and its swarm tools stay
    // switched off. Without this, opening a removed child's conversation put it
    // straight back on the board.
    retired: [],
    positions: {},
    camera: null,
    // Per-field revisions. The camera and each node position are independent
    // resources: panning does not invalidate a node's tag, and moving one node
    // does not invalidate another's. A single document-wide tag made the two
    // writers race each other, so one of them always lost and snapped back.
    cameraRev: 0,
    poseRev: {},
    // Which node the board is focused on. Kept in the board, not in the pane,
    // so switching conversations keeps the same ring lit.
    focus: null,
    seq: 0,
  }
}

export const stores = new Map()

/**
 * What the turn listener has actually seen.
 *
 * The listener is the only thing that turns a tag into a message, and when it
 * is silent there is nothing on the board to say why — no error, no row, just
 * a reply that never arrived. These counters ride along on `/diag` so a host
 * where tags do not land can be told apart from a tag that was never written:
 * `ends` counts the turn ends the bus handed us, `misses` counts the reasons a
 * settlement gave up, and `via` names the bus that delivered them.
 */
export const turnWatch = {
  watched: false,
  via: 'none',
  ends: 0,
  settlements: 0,
  misses: Object.create(null),
  // The last settlements' per-member outcomes. A settlement that posted the
  // message but woke nobody looks exactly like a successful one from the board
  // — the line is there, the other member's session is not — so this is the
  // only field that separates "sent and woke" from "sent and nobody listened".
  // Served on `/diag`; see `settleTaggedTurn`.
  deliveries: [],
}

export function watchMiss(reason, detail) {
  turnWatch.misses[reason] = (turnWatch.misses[reason] ?? 0) + 1
  // The last refusal keeps its inputs. A count alone can say "nothing matched"
  // without saying what was being compared, and the two ids in that comparison
  // are spelled differently on purpose — `agent.id` is the live handle, the
  // roster stores the Session id — so the miss is where that difference shows.
  turnWatch.lastMiss = { reason, at: Date.now(), ...(detail ?? {}) }
}

/**
 * Who is waiting for a board to change.
 *
 * Keyed by workspace, because that is what a board is: two Sessions in the same
 * workspace read the same document, and a write through either of them has to
 * wake both. The value is the set of callbacks to run once.
 *
 * This exists because polling alone could not deliver the latency the panel
 * needs. The Host answers a `/state` request in about 7ms, but a client that
 * asks every 1.5s still shows another pane's change up to 1.5s late, and a
 * client that asks every 50ms would spend the whole session asking questions
 * whose answer is "no". So the request parks here when the board has not moved
 * and is answered the moment it does.
 */
const waiting = new Map()

/** Run every waiter for this workspace, then forget them. */
export function wakeWaiters(workspaceId) {
  const set = waiting.get(workspaceId)
  if (set === undefined) return
  waiting.delete(workspaceId)
  for (const notify of [...set]) {
    try {
      notify()
    } catch {
      /* a waiter that has gone away must not stop the others */
    }
  }
}

/** Park a callback until this workspace's board changes, or until `ms` pass. */
export function awaitChange(workspaceId, ms, notify) {
  const key = typeof workspaceId === 'string' && workspaceId !== '' ? workspaceId : ''
  let set = waiting.get(key)
  if (set === undefined) {
    set = new Set()
    waiting.set(key, set)
  }
  let done = false
  const finish = () => {
    if (done) return
    done = true
    set.delete(once)
    if (set.size === 0 && waiting.get(key) === set) waiting.delete(key)
    notify()
  }
  // The timer is the floor on how long a request may be held; the callback is
  // the ceiling on how fast it can be answered.
  const timer = setTimeout(finish, ms)
  if (typeof timer.unref === 'function') timer.unref()
  function once() {
    clearTimeout(timer)
    finish()
  }
  set.add(once)
  return finish
}

/**
 * Fill in the shape every reader relies on. Identity is preserved, and `__path`
 * is deliberately NOT set here: a board that has no file yet is a different
 * thing from one that does.
 */
/**
 * Which layout algorithm produced the stored node coordinates.
 *
 * `positions` holds whatever a pane last dropped a node at, and a node never
 * dropped has no entry at all. But an entry written by an older layout is worse
 * than no entry: it pins the node to a coordinate the current algorithm would
 * never choose, so the board keeps the shape of a layout nobody can reproduce
 * and the fit-to-frame pass never gets to run for that node. Bumping this drops
 * those coordinates once, on read, and they are recomputed on the next paint.
 *
 * Bump it whenever `place()`/`fitToFrame()` changes the coordinate space.
 */
const LAYOUT_REV = 2

/**
 * A role is an address, not just a label.
 *
 * The board resolves a name back to a member (`byRole` below) for
 * `swarm_expose` / `swarm_transfer`, and the first match wins — silently. Two
 * members sharing a name therefore means one of them is unreachable by name and
 * the other gets addressed instead. So every name that enters the board goes
 * through this, and a clash gets a numeric suffix.
 *
 * Suffixed stems keep their stem: a second clash on `lead-2` must not produce
 * `lead-2-2`.
 */
export function uniqueRole(state, wanted, selfId) {
  const base = String(wanted ?? '').trim() || 'lead'
  const stem = base.replace(/-\d+$/, '') || base
  const taken = new Set()
  for (const row of state.agents) {
    if (selfId !== undefined && keyOf(row.id) === keyOf(selfId)) continue
    taken.add(String(row.role ?? '').toLowerCase())
  }
  if (!taken.has(base.toLowerCase())) return base
  for (let n = 2; n < 1000; n += 1) {
    const candidate = `${stem}-${n}`
    if (!taken.has(candidate.toLowerCase())) return candidate
  }
  return `${stem}-${taken.size + 1}`
}

/**
 * Rename whatever is already on the board. Idempotent: the first board written
 * after this shipped is the only one that changes, and every later load finds
 * nothing to do.
 *
 * Creation order decides who keeps the plain name — the oldest member was the
 * one people were already addressing.
 */
export function dedupeRoles(state) {
  const seen = new Set()
  const renamed = []
  const rows = [...state.agents].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
  for (const row of rows) {
    const role = String(row.role ?? '').trim()
    const key = role.toLowerCase()
    if (role !== '' && !seen.has(key)) { seen.add(key); continue }
    const next = uniqueRole(state, role === '' ? 'lead' : role, row.id)
    renamed.push({ id: row.id, from: role, to: next })
    row.role = next
    seen.add(next.toLowerCase())
    // The sessions table carries its own copy of the name; leaving it stale
    // means a member is called one thing in the graph and another in the list.
    for (const session of state.sessions) {
      if (keyOf(session.id) === keyOf(row.id)) session.role = next
    }
  }
  return renamed
}

export function normalizeState(state, key) {
  state.version = 2
  state.workspaceId = key
  state.sessionId = key
  if (!Array.isArray(state.sessions)) state.sessions = []
  if (!Array.isArray(state.agents)) state.agents = []
  if (!Array.isArray(state.groups)) state.groups = []
  if (!Array.isArray(state.tags)) state.tags = []
  if (state.tagPending === null || typeof state.tagPending !== 'object') state.tagPending = {}
  if (state.unread === null || typeof state.unread !== 'object') state.unread = {}
  // Boards written before `swarm_remove_contact` existed have no cut list at
  // all; an array or a string there would make `addressBook` throw on every
  // read, so anything that is not a plain object becomes an empty one.
  if (state.cut === null || typeof state.cut !== 'object' || Array.isArray(state.cut)) state.cut = {}
  // Boards written before `retired` existed have none; anything that is not a
  // list of non-empty strings would make `isRetired` throw on every read.
  state.retired = Array.isArray(state.retired) ? state.retired.filter((id) => typeof id === 'string' && id !== '') : []
  // Boards written by every build before this one carry a transcript and a
  // seen-watermark per member. Neither is read any more; dropping them here is
  // what actually takes the bytes off a user's disk, since the next save writes
  // the normalized object back.
  delete state.messages
  delete state.seenAt
  delete state.reads
  // Group ids are `g<n>` off one counter. A board that was written without it
  // (or written by hand) would restart the counter at 1 and collide with ids
  // already in its own history, so recover it from the ids that are there
  // instead of trusting the field.
  if (!Number.isFinite(state.seq)) {
    let high = 0
    for (const row of state.groups) {
      const n = Number(String(row?.id ?? '').slice(1))
      if (Number.isFinite(n) && n > high) high = n
    }
    state.seq = high
  }
  // `pings[agentId] = { at, note }` is a member asking for the operator's
  // attention. It is deliberately not a message: a message lands in a transcript
  // and makes the sender wait for a reply, while a ping is one nudge that the
  // human clears. Nothing here expires on its own — a nudge nobody saw is still
  // unsent information, and a timer would quietly delete it.
  state.pings = state.pings ?? {}
  // The operator's own seat. `nameOf` reads `state.human.name` for every id that
  // resolves to the human, so a board written before this field existed — or
  // written by hand — takes `/state` down with "cannot read properties of
  // undefined" instead of just rendering without a label.
  state.human = state.human ?? { id: HUMAN_ID, role: 'human', name: 'You' }
  // A picture is a URL or an inlined data URI, and nothing else. The board is
  // JSON that other things read, so a hand-edited `avatar: 42` or a `javascript:`
  // URL must not reach the client — the browser would happily try to draw it.
  for (const row of state.agents) {
    const face = row?.avatar
    if (face === undefined) continue
    if (face === null || typeof face !== 'object') {
      delete row.avatar
      continue
    }
    // Shape one: a preset name. Anything not in the list is dropped, so a typo
    // shows up as "back to the mark" instead of a permanently blank face.
    if (typeof face.name === 'string' && face.name !== '') {
      if (FACE_PRESETS.includes(face.name)) row.avatar = { name: face.name, at: Number(face.at) || 0 }
      else delete row.avatar
      continue
    }
    // Shape two: a picture, a URL or an inlined data URI and nothing else.
    const src = face.src
    const ok = typeof src === 'string'
      && src.length > 0
      && src.length <= runtime.settings.avatarUriMax
      && (/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(src) || /^https?:\/\//i.test(src))
    if (!ok) delete row.avatar
  }
  state.positions = state.positions ?? {}
  state.camera = state.camera ?? null
  // `state.wakes` only exists while a wake limit is configured. With the default
  // of 0 (no limit) a board that still carries it was written by an older build
  // or by a run that had a limit switched on; leaving it there makes the next
  // reader look for the code that fills it.
  if (runtime.wakeLimit <= 0 && state.wakes !== undefined) delete state.wakes
  // Two members with one name is a broken address book, not a cosmetic flaw.
  // Boards written before names were unique carry the clash; this repairs them
  // on the way in, and does nothing at all on every later load. The file itself
  // is rewritten by the next save rather than here, because normalize runs on
  // read as well as on adopt and a read must not write.
  const renamed = dedupeRoles(state)
  if (renamed.length > 0) {
    console.warn(`[swarm-mode] renamed ${renamed.length} duplicate member name(s): ${renamed.map((row) => `${row.from} -> ${row.to}`).join(', ')}`)
  }
  if (state.layoutRev !== LAYOUT_REV) {
    // Old coordinates describe a layout this build no longer draws. Keeping
    // them would mix two geometries on one canvas; the next read repaints from
    // the layout instead.
    state.positions = {}
    state.poseRev = {}
    state.layoutRev = LAYOUT_REV
  }
  return state
}

/** Point a board at the file it came from, so `saveState` can write it back. */
export function bindPath(state, file) {
  Object.defineProperty(state, '__path', { value: file, writable: true, enumerable: false, configurable: true })
  return state
}

/**
 * Take a board read straight off disk and make it the one the process uses.
 *
 * A board discovered by a directory scan used to be handed back as the raw
 * parsed JSON: no `__path`, and not the instance `loadState` caches. Every write
 * made through it — drag a node, move the camera — therefore reached
 * `saveState`, found no file to write, and was dropped without an error while
 * the other panes kept reading the real board from disk. Two panes, two
 * documents, and a graph that never agreed with itself.
 */
export function adoptBoard(board, file) {
  const key = typeof board.workspaceId === 'string' ? board.workspaceId : ''
  const held = stores.get(key)
  // The live copy wins: it may already carry writes the file does not have yet.
  if (held !== undefined) return held
  normalizeState(board, key)
  bindPath(board, file)
  stores.set(key, board)
  return board
}

/** Load the workspace board a Session belongs to. Membership is decided elsewhere. */
export function loadState(sessionId, hint) {
  const workspace = workspaceOf(runtime.root, sessionId, hint)
  const key = workspace === undefined ? '' : String(workspace.id)
  const cached = stores.get(key)
  if (cached !== undefined) return cached
  let state = null
  let file = null
  if (workspace !== undefined) {
    try {
      file = boardFile(workspace)
      state = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      state = null
    }
  }
  if (file === null) {
    try {
      file = fallbackFile(key)
    } catch {
      file = null
    }
  }
  if (state === null || typeof state !== 'object' || Array.isArray(state)) state = blankState(key)
  normalizeState(state, key)
  bindPath(state, file)
  noteMembers(state)
  stores.set(key, state)
  return state
}

/**
 * Every id this plugin has ever seen on a board.
 *
 * The settlement watcher runs against the subagent runtime, which knows nothing
 * about boards: it is handed a child id and has to decide whether that child is
 * one of ours. This set is how it answers. It only grows within a process, and
 * a stale id is harmless — the activation for it is long gone.
 */
export const knownMembers = new Set()

export function noteMembers(state) {
  for (const row of state.agents ?? []) knownMembers.add(String(row.id))
}

export function saveState(state) {
  // Every persisted change bumps a monotonic counter. Clients keep the highest
  // one they have seen and discard anything older, so a poll that was issued
  // before a write can never repaint the board with the value from before it.
  state.rev = (Number.isFinite(state.rev) ? state.rev : 0) + 1
  const file = state.__path ?? null
  if (file !== null) {
    try {
      fs.writeFileSync(file, JSON.stringify(state, null, 2))
    } catch (error) {
      // A failed write must never take the host down; the table stays in memory.
      console.error('[swarm-mode] persist failed:', error?.message ?? error)
    }
  }
  // Held requests are answered here, after the write, so the client that was
  // parked for this board is handed the revision it was waiting for.
  wakeWaiters(typeof state.workspaceId === 'string' ? state.workspaceId : '')
}

/** Is this Session on the board's roster? */
export function isMember(state, sessionId) {
  const key = keyOf(sessionId)
  return key !== '' && state.sessions.some((row) => keyOf(row.id) === key)
}

/**
 * Put a Session on the roster, with the agent it stands for.
 *
 * The roster is what the board will open for: a conversation that is not on it
 * cannot show the graph at all.
 */
/**
 * Mutators below change the in-memory board only.
 *
 * They used to each call saveState(), so one `/create` request wrote the whole
 * JSON file five or six times and walked `rev` the same number of steps. The
 * caller now owns the single write: every one of them ends with one saveState(),
 * and a tool that forgets it loses the change the moment guard() reloads.
 */
export function join(state, sessionId, options = {}) {
  const id = String(sessionId ?? '')
  const key = keyOf(id)
  if (key === '') return state
  const parentId = options.parentId ?? HUMAN_ID
  const known = state.agents.find((row) => keyOf(row.id) === key)
  // A member already on the board keeps the name it was given; only a new one
  // has to clear the uniqueness check. Re-joining is not a rename.
  const role = known === undefined
    ? uniqueRole(state, options.role ?? 'lead', id)
    : String(known.role ?? options.role ?? 'lead')
  if (!state.sessions.some((row) => keyOf(row.id) === key)) {
    state.sessions.push({ id, parentId, role, createdAt: Date.now() })
  }
  if (known === undefined) {
    state.agents.push({ id, role, parentId, createdAt: Date.now() })
  }
  // Whoever was just born needs a line from the human, otherwise the board
  // opens with a node nobody can talk to.
  directGroup(state, parentId === HUMAN_ID ? HUMAN_ID : parentId, id)
  return state
}

export function nextId(state, prefix) {
  // A board written without `seq` used to hand out `gNaN` for every new group —
  // and two groups sharing an id is not a cosmetic flaw, it is one room with two
  // names. Start from 0 rather than propagate NaN.
  const current = Number.isFinite(state.seq) ? state.seq : 0
  state.seq = current + 1
  return `${prefix}${state.seq}`
}

/**
 * Count one arriving message against every member who did not send it.
 *
 * This is the whole of what the board remembers about traffic. The transcript
 * itself lives in the Session that produced it — the board only needs to know
 * that a member has something waiting, and one integer per member per group
 * answers that. It also keeps the file small: a count is four bytes where the
 * body it replaced was a paragraph, rewritten on every change.
 */
export function bumpUnread(state, groupId, memberIds, senderId) {
  state.unread = state.unread ?? {}
  const row = state.unread[groupId] ?? {}
  for (const memberId of memberIds) {
    if (memberId === senderId) continue
    const key = keyOf(memberId)
    if (key === '') continue
    row[key] = (row[key] ?? 0) + 1
  }
  state.unread[groupId] = row
}

/** Clear one member's unread counts across every group. */
export function clearUnread(state, id) {
  const key = keyOf(id)
  if (key === '' || state.unread === null || typeof state.unread !== 'object') return
  for (const groupKey of Object.keys(state.unread)) {
    const row = state.unread[groupKey]
    if (row === null || typeof row !== 'object') continue
    if (row[key] !== undefined) row[key] = 0
  }
}

/** Drop every count that belongs to a member who is no longer on the board. */
export function pruneUnread(state, gone) {
  if (state.unread === null || typeof state.unread !== 'object') return
  for (const groupKey of Object.keys(state.unread)) {
    const row = state.unread[groupKey]
    if (row === null || typeof row !== 'object') {
      delete state.unread[groupKey]
      continue
    }
    for (const memberKey of Object.keys(row)) {
      if (gone.has(memberKey)) delete row[memberKey]
    }
    if (Object.keys(row).length === 0) delete state.unread[groupKey]
  }
}

/** Is this Session retired — removed on purpose and never to return? */
export function isRetired(state, id) {
  const key = keyOf(id)
  if (key === '') return false
  return Array.isArray(state?.retired) && state.retired.some((row) => keyOf(row) === key)
}

/**
 * Strip every trace of the members in `gone` from a board.
 *
 * `gone` holds bare keys (`keyOf`). Both paths that remove members — an
 * operator-ordered `swarm_remove` and the registry-driven `prune` — go through
 * here, so neither can forget a field the other cleaned. Earlier versions left
 * `expose.ids`, `tags`, `tagPending`, `pending.from`, `selection` and zeroed
 * unread keys behind, and the dead ids kept turning up in `/state` and in the
 * board file.
 *
 * Returns the ids of the groups that lost too many members to stay groups.
 */
export function forgetMembers(state, gone) {
  if (!(gone instanceof Set) || gone.size === 0) return new Set()
  const dead = (id) => gone.has(keyOf(id))
  const pruneKeys = (map) => {
    if (map === null || typeof map !== 'object' || Array.isArray(map)) return
    for (const key of Object.keys(map)) if (dead(key)) delete map[key]
  }
  state.agents = Array.isArray(state.agents) ? state.agents.filter((row) => !dead(row?.id)) : []
  state.sessions = Array.isArray(state.sessions)
    ? state.sessions.filter((row) => !dead(row?.id))
    : state.sessions
  pruneKeys(state.positions)
  pruneKeys(state.poseRev)
  pruneKeys(state.pings)
  if (state.wakes !== null && typeof state.wakes === 'object' && !Array.isArray(state.wakes)) {
    for (const key of Object.keys(state.wakes)) {
      if ([...gone].some((bare) => bare !== '' && key.includes(bare))) delete state.wakes[key]
    }
  }
  pruneUnread(state, gone)
  // Address-book grants name a giver, a receiver and a list of contacts. All
  // three can carry the dead id; filtering only the first two is how the id
  // survived inside `ids` long after its owner was gone.
  if (Array.isArray(state.expose)) {
    state.expose = state.expose
      .filter((grant) => !dead(grant?.byId) && !dead(grant?.toId))
      .map((grant) => Array.isArray(grant?.ids)
        ? { ...grant, ids: grant.ids.filter((id) => !dead(id)) }
        : grant)
  }
  if (state.cut !== null && typeof state.cut === 'object' && !Array.isArray(state.cut)) {
    for (const key of Object.keys(state.cut)) {
      if (dead(key)) delete state.cut[key]
      else state.cut[key] = (Array.isArray(state.cut[key]) ? state.cut[key] : []).filter((id) => !dead(id))
    }
  }
  // Groups with one member left are not groups; drop them rather than leave a
  // room nobody can be in.
  const dropped = new Set()
  for (const group of Array.isArray(state.groups) ? state.groups : []) {
    group.memberIds = (Array.isArray(group.memberIds) ? group.memberIds : []).filter((id) => !dead(id))
    if (group.memberIds.length < 2) dropped.add(group.id)
  }
  state.groups = (Array.isArray(state.groups) ? state.groups : []).filter((group) => !dropped.has(group.id))
  // A dropped room's unread counters belong to no room that exists any more.
  if (state.unread !== null && typeof state.unread === 'object' && !Array.isArray(state.unread)) {
    for (const id of dropped) delete state.unread[id]
  }
  // Deliveries: a dead sender or receiver has nobody to answer, and a dead room
  // has nowhere to land.
  if (Array.isArray(state.pending)) {
    state.pending = state.pending.filter(
      (row) => !dead(row?.to) && !dead(row?.from) && !dropped.has(String(row?.groupId)),
    )
  }
  // Tags are rows about turns. The member's own replies go with the member; a
  // room that no longer exists is struck from the rows that named it, and a row
  // left with no room at all goes too.
  if (Array.isArray(state.tags)) {
    const kept = []
    for (const row of state.tags) {
      if (row === null || typeof row !== 'object') { kept.push(row); continue }
      if (dead(row.sessionId)) continue
      if (Array.isArray(row.groups)) {
        const groups = row.groups.filter((id) => !dropped.has(String(id)))
        // A row that started with no room at all is a record of an untagged
        // turn (`empty` flags it); only a row this cleanup emptied is a row
        // with nothing left to say.
        if (groups.length === 0) {
          if (row.groups.length === 0) kept.push(row)
          continue
        }
        kept.push(groups.length === row.groups.length ? row : { ...row, groups })
        continue
      }
      kept.push(row)
    }
    state.tags = kept
  }
  // A pending tag is keyed by the member about to speak; it also names rooms
  // that may have just been dropped.
  if (state.tagPending !== null && typeof state.tagPending === 'object' && !Array.isArray(state.tagPending)) {
    for (const key of Object.keys(state.tagPending)) {
      if (dead(key)) { delete state.tagPending[key]; continue }
      const row = state.tagPending[key]
      if (row !== null && typeof row === 'object' && Array.isArray(row.groups)) {
        row.groups = row.groups.filter((id) => !dropped.has(String(id)))
        if (row.groups.length === 0) delete state.tagPending[key]
      }
    }
  }
  // A room choice that belongs to a dead member, or names a room that is gone,
  // points the pane at nothing.
  if (state.selection !== null && typeof state.selection === 'object' && !Array.isArray(state.selection)) {
    for (const key of Object.keys(state.selection)) {
      if (dead(key) || dropped.has(String(state.selection[key]))) delete state.selection[key]
    }
  }
  if (state.focus !== null && state.focus !== undefined
    && (dead(state.focus) || dropped.has(String(state.focus)))) {
    state.focus = null
  }
  return dropped
}

export function directGroup(state, a, b) {
  const found = state.groups.find(
    (group) => group.memberIds.length === 2 && group.memberIds.includes(a) && group.memberIds.includes(b),
  )
  if (found !== undefined) return found
  const group = {
    id: nextId(state, 'g'),
    name: `${nameOf(state, b)} · ${nameOf(state, a)}`,
    named: false,
    memberIds: [a, b],
    createdAt: Date.now(),
  }
  state.groups.push(group)
  return group
}

export function nameOf(state, id) {
  if (id === HUMAN_ID) return state.human.name
  return state.agents.find((agent) => agent.id === id)?.role ?? id.slice(0, 8)
}

export function agentById(state, id) {
  return state.agents.find((agent) => agent.id === id)
}

export function groupsOf(state, id) {
  return state.groups.filter((group) => group.memberIds.includes(id))
}

/* ------------------------------------------------------------- visibility -- */

/*
 * Who an agent is allowed to know about.
 *
 * The rule is deliberately narrow: your own parent, your own children, and
 * the agents that share that parent — nothing else. Everything beyond that
 * has to be handed over explicitly by a parent through `swarm_expose`, which
 * is how a branch reaches sideways without the whole tree becoming public.
 *
 * The human is the exception: they are the operator and see the whole board.
 */
export function parentOf(state, id) {
  return agentById(state, id)?.parentId ?? null
}

export function childrenOf(state, id) {
  return state.agents.filter((agent) => agent.parentId === id)
}

export function siblingsOf(state, id) {
  const parent = parentOf(state, id)
  if (parent === null) return []
  return state.agents.filter((agent) => agent.parentId === parent && agent.id !== id)
}

/** Walk up from `id`; returns the chain of ancestors, nearest first. */
export function ancestryOf(state, id) {
  const chain = []
  let cursor = parentOf(state, id)
  let guardCount = 0
  while (cursor !== null && cursor !== undefined && guardCount < 64) {
    chain.push(cursor)
    cursor = parentOf(state, cursor)
    guardCount += 1
  }
  return chain
}

export function isAncestor(state, maybeAncestor, id) {
  return ancestryOf(state, id).includes(maybeAncestor)
}

/** Everything anyone has handed to this agent, whoever handed it over. */
export function exposedTo(state, toId) {
  const ids = new Set()
  for (const grant of state.expose ?? []) {
    if (grant.toId !== toId) continue
    for (const id of grant.ids) ids.add(id)
  }
  return ids
}

/**
 * The address book of one agent, as `id -> why`.
 *
 * `why` is shown to the model so it understands the shape of the tree rather
 * than seeing a flat list of ids.
 */
export function addressBook(state, id) {
  const book = new Map()
  if (id === HUMAN_ID) {
    book.set(HUMAN_ID, 'self')
    for (const agent of state.agents) book.set(agent.id, 'roster')
    return book
  }
  book.set(id, 'self')
  const parent = parentOf(state, id)
  if (parent !== null) book.set(parent, parent === HUMAN_ID ? 'human' : 'parent')
  for (const child of childrenOf(state, id)) book.set(child.id, 'child')
  for (const sibling of siblingsOf(state, id)) book.set(sibling.id, 'sibling')
  for (const agentId of exposedTo(state, id)) {
    if (!book.has(agentId)) book.set(agentId, 'exposed')
  }
  // A direct line opened before an ownership change still needs to work both
  // ways, otherwise an old parent could never be answered.
  for (const group of groupsOf(state, id)) {
    if (group.memberIds.length !== 2) continue
    const other = group.memberIds.find((member) => member !== id)
    if (other !== undefined && !book.has(other)) book.set(other, 'linked')
  }
  // Contacts this member removed are hidden from this book and nobody else's.
  // The filter runs last so a relation that still exists on the board (a parent
  // link, a direct line) does not quietly put the name back.
  const cut = state.cut?.[keyOf(id)]
  if (Array.isArray(cut) && cut.length > 0) {
    const gone = new Set(cut.map(keyOf))
    for (const key of [...book.keys()]) {
      if (keyOf(key) !== keyOf(id) && gone.has(keyOf(key))) book.delete(key)
    }
  }
  return book
}

export function canKnow(state, viewerId, targetId) {
  if (viewerId === HUMAN_ID) return true
  return addressBook(state, viewerId).has(targetId)
}

/**
 * How many messages this member has waiting in this group.
 *
 * A count, not the messages: the transcript lives in the Session that produced
 * it, and the only question the board has ever asked of it here is "how many".
 * The dot is the whole interface.
 */
export function unreadFor(state, id, groupId) {
  const key = keyOf(id)
  if (key === '') return 0
  const row = state.unread?.[groupId]
  if (row === null || typeof row !== 'object') return 0
  const count = Number(row[key])
  return Number.isFinite(count) && count > 0 ? count : 0
}

/** Fresh focus on this node — everything waiting for it counts as seen. */
export function markSeen(state, id) {
  clearUnread(state, id)
}

