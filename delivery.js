// Delivery: turn settlement, wake-up, and the board notice that carries a
// tagged sentence into the other members' conversations. Nothing here reads
// the filesystem directly — every write goes through board.js.
import { debugLog, runtime } from './runtime.js'
import {
  join,
  keyOf,
  knownMembers,
  liveAgent,
  loadState,
  markSeen,
  nameOf,
  saveState,
  turnWatch,
  bumpUnread,
  watchMiss,
} from './board.js'
import { HUMAN_ID, SWARM_SOURCE } from './constants.js'
/* --------------------------------------------------------------- delivery -- */

/*
 * One swarm message, attributed to the agent that sent it.
 *
 * Two separate things live on this object:
 *
 * `role` says how the message reaches the model, and it has to stay `user` —
 * that is the only role the model reads mail from, and it is what makes the
 * delivery wake its addressee. Changing it would change the wake path.
 *
 * `source` says how the Conversation UI draws the row. The trajectory builder
 * branches on `source.kind !== 'user'` and files the message under its own
 * `context` node instead of the operator's `user` bubble, which is the whole
 * point: swarm traffic should not masquerade as something the human typed.
 *
 * The kind is the plugin's own, and the form is `notice`.
 *
 * `agent-message` would be the obvious choice — it is what the runner uses for
 * one agent addressing another, and it draws a proper trigger row. But that
 * kind hard-codes `readonly form: 'relay'`, and the log validator enforces it
 * ("agent-message source requires relay form and senderSessionId"), so a
 * notice is simply not expressible through it.
 *
 * The documented way out is to declare a producer kind of our own:
 * `MessageSourceMap` is merge-extensible, and format V4 admission preserves
 * unknown attribution while refusing only the retired `{kind:'plugin'}` wrapper
 * — "Declare that `kind` through `MessageSourceMap` in your plugin". A form is
 * orthogonal to the kind, so `{ kind: SWARM_SOURCE, form: 'notice', summary }`
 * is a legal notice: the client collapses the row to `summary` instead of
 * printing the whole body, and both kinds of traffic this plugin emits — agent
 * mail and panel notices — carry the same producer name.
 *
 * The human is the exception. When the operator speaks it really is a user
 * turn, so it keeps `kind: 'user'` and looks like one.
 */
// The twelve built-in marks. A face is either one of these names or a picture,
// and both live in the same field: "which face does this node wear" is one
// question, so it should be one field with two shapes, not a picture slot with a
// separate override next to it.
// A ping's note is a tooltip, not a paragraph. Long enough for a sentence with
// the ask in it, short enough that it cannot become a second message channel.

/* wake limit ------------------------------------------------------------- */

/**
 * How many times one member may wake the same other member, per window.
 *
 * `0` — the default — means no limit, and it is the right default: the address
 * book is what decides who can reach whom, and a second opinion at the delivery
 * point could only ever disagree with it. But a published plugin has to give the
 * operator a handle for the one failure the address book cannot prevent: two
 * agents that answer each other's receipts forever, each step pointing politely
 * at the other.
 *
 * When it is set, the limit is a **rate**, not a lifetime allowance. A lifetime
 * allowance is a time bomb — a parent and a long-lived child would eventually
 * hit it and could never speak again for the rest of the board's life — so the
 * counter is a sliding window instead: at most N wakes per pair per
 * `settings.wakeWindowMs`, after which the message is still written to the group but
 * nobody is woken. Breaking a burst is the point; cutting a conversation in half
 * halfway through a day is not.
 */

/**
 * Read the plugin config.
 *
 * `config` is whatever the bundle patch passes (`cordis.patch.yml` → `config:`).
 * Anything unrecognised falls back to the documented default rather than
 * throwing: a typo in a config file must not take the whole mode down.
 */
export function readConfig(raw) {
  const limit = Number(raw?.wakeLimit ?? 0)
  // Who draws the "收到执行请求" row. `swarm` claims the host's turn-trigger
  // node and shows the group and sender; `native` leaves the host's own row
  // alone. This used to be a button in the panel, which is the wrong place for
  // a preference that cannot take effect until the client reloads — a config
  // file says that once, to everyone.
  const triggerRow = raw?.triggerRow === 'native' ? 'native' : 'swarm'
  const settings = readSettings(raw)
  if (!Number.isFinite(limit) || limit <= 0) {
    if (raw?.wakeLimit !== undefined && Number(raw.wakeLimit) !== 0) {
      // eslint-disable-next-line no-console
      console.warn(`[swarm-mode] wakeLimit=${JSON.stringify(raw.wakeLimit)} is not a positive number; treating it as 0 (no limit).`)
    }
    return { wakeLimit: 0, triggerRow, settings }
  }
  return { wakeLimit: Math.max(1, Math.floor(limit)), triggerRow, settings }
}

/*
 * Every tunable that used to be a module constant, resolved once.
 *
 * A bad value is a warning and the default, never a throw: a typo in
 * `cordis.patch.yml` should cost one number, not the whole mode. `Number(true)`
 * is already `1`, and `0.5` floors to `0`, so the guard is "floor(parsed) >=
 * 1" rather than "is a positive number" — otherwise `0.5` silently becomes the
 * stricter-than-intended bound of 1 instead of the documented default.
 */
function readSettings(raw) {
  const base = runtime.settings
  const out = { ...base }
  const warn = (key, value, fallback, unit) => {
    // eslint-disable-next-line no-console
    console.warn(`[swarm-mode] ${key}=${JSON.stringify(value)} is not usable; using ${fallback}${unit}.`)
  }
  /*
   * One number, with a unit conversion and a floor.
   *
   * `scale` turns the config unit (seconds, KB) into the internal one; `min`
   * is the smallest internally meaningful value. Two things this deliberately
   * does not do: floor silently (`0.5` becomes 0, not 1 — "at least once per
   * second" is not what a fractional value asked for) and accept a value below
   * the floor (`sweepMs: 1` would sweep in a busy loop). Both are warnings and
   * the default, because a typo should cost one number, not the mode.
   */
  const int = (key, fallback, { scale = 1, min = 1, unit = '' } = {}) => {
    const value = raw?.[key]
    if (value === undefined) return fallback
    const parsed = Number(value)
    const scaled = Math.floor(parsed * scale)
    if (!Number.isFinite(parsed) || parsed <= 0 || !Number.isFinite(scaled) || scaled < min) {
      warn(key, value, fallback / scale === Math.floor(fallback / scale) ? fallback / scale : fallback, unit)
      return fallback
    }
    return scaled
  }
  out.wakeWindowMs = int('wakeWindowSec', base.wakeWindowMs, { scale: 1000, min: 1000, unit: 's' })
  out.wakeGraceMs = int('wakeGraceSec', base.wakeGraceMs, { scale: 1000, min: 1000, unit: 's' })
  // 50ms is below a frame at 60Hz; anything faster is a busy loop on a value
  // that only decides how quickly a ring follows the running member.
  out.statusTickMs = int('statusTickMs', base.statusTickMs, { min: 50, unit: 'ms' })
  out.sweepMs = int('sweepMs', base.sweepMs, { min: 200, unit: 'ms' })
  out.noteMax = int('noteMax', base.noteMax, { unit: ' chars' })
  out.noticeSummaryMax = int('noticeSummaryMax', base.noticeSummaryMax, { unit: ' chars' })
  out.avatarUriMax = int('avatarKb', base.avatarUriMax, { scale: 1024, min: 1024, unit: 'KB' })
  out.tailEvents = int('tailEvents', base.tailEvents, { unit: ' events' })
  out.replayCap = int('replayCap', base.replayCap, { unit: ' events' })
  out.debug = raw?.debug === true
  return out
}

/** Claim one wake for this pair inside the current window. */
export function spendWake(state, senderId, targetId) {
  if (runtime.wakeLimit <= 0) return { allowed: true, used: 0 }
  const map = (state.wakes ??= {})
  const key = `${senderId}\u0000${targetId}`
  const now = Date.now()
  const recent = (Array.isArray(map[key]) ? map[key] : []).filter((at) => now - at < runtime.settings.wakeWindowMs)
  if (recent.length >= runtime.wakeLimit) {
    map[key] = recent
    return { allowed: false, used: recent.length }
  }
  recent.push(now)
  map[key] = recent
  return { allowed: true, used: recent.length }
}

export function relayText(state, senderId, text, groupId) {
  const message = {
    id: `swarm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    role: 'user',
    content: [{ type: 'text', text }],
  }
  if (senderId === HUMAN_ID) {
    message.source = { kind: 'user' }
    return message
  }
  // The same two blocks the runner writes for its own agent mail, so the
  // model sees one convention whether a message came from the swarm board or
  // from a plain `send_message`. The notice summary is what the row shows;
  // the blocks are what the model reads.
  message.content = [
    { type: 'text', text: `Agent ${nameOf(state, senderId)} sent a message: ` },
    { type: 'text', text },
  ]
  // A one-line account of what arrived. The client collapses a notice to this
  // string, so it is what a reader actually sees; the body below is what the
  // model reads once the row is opened or sent. Bounded here so the collapsed
  // line is one line — mirrors @deepseek-ai/dsh-llm's CONTEXT_SUMMARY_MAX_CHARS,
  // which is what boundContextSummary() enforces on a settlement notice.
  // `group` and `sender` ride along for one reason: the client decorates the
  // native bubble above this message with a small tag naming where it came from,
  // so a member never has to open a second window to know which conversation it
  // is reading. What a reader reads is still `summary`; these two are for a
  // machine. If a future Host strips unknown source fields the tag simply stops
  // appearing — nothing else breaks.
  const group = state.groups.find((row) => row.id === groupId)
  message.source = {
    kind: SWARM_SOURCE,
    form: 'notice',
    summary: summarise(text),
    group: groupId,
    // The id routes; the name is what the reader recognizes. Both ride along so
    // the tag can say "前端组 · 小明" and a future click can still resolve the id.
    groupName: group?.name ?? '',
    sender: nameOf(state, senderId),
  }
  return message
}

/** Fold a message body into one bounded line for a collapsed notice row. */
export function summarise(text) {
  const line = String(text).replace(/\s+/g, ' ').trim()
  return line.length > runtime.settings.noticeSummaryMax ? `${line.slice(0, runtime.settings.noticeSummaryMax - 1)}…` : line
}


/**
 * Stop a member we just cold-resumed from reporting its completion to its
 * parent.
 *
 * `swarm_create` starts every child with `delivery: 'caller'`, which is the
 * runner's own way of saying "this result belongs to whoever asked for it, do
 * not post a settlement notice to a parent session" — `notifySettlement`
 * returns early on exactly that field:
 *
 *     if (!activation.accepted || activation.delivery === "caller") return
 *
 * The cold-resume path does not carry it. `restoreTarget` calls `materialize`
 * with kind/childId/provider/root/ancestors/path/agentOptions/composition and
 * no `delivery`, and `materialize` ends with `delivery: inputs.delivery ??
 * "parent"`. So a member woken by a peer comes back thinking it was launched
 * the ordinary way, and the moment it finishes its turn it announces itself to
 * the parent — which is the wake the direction gate and the budget were
 * supposed to prevent, arriving by a road neither of them watches.
 *
 * **Where the activation actually lives.** `ctx.subagents` is the subagent
 * *service*; the resident map belongs to its *manager* (`this.resident` inside
 * the class whose `settle()` calls `notifySettlement`), reachable as
 * `service.manager` / `service.requireManager()`. Reading `service.resident`
 * finds nothing, the write is silently skipped, and every cold resume keeps
 * waking its parent — which is exactly what went wrong the first time this was
 * fixed. Hence the chain below and the read-back in `silenceSettlementOrWarn`.
 *
 * The activation outlives this call, and `notifySettlement` runs after the map
 * entry is deleted but on the same object, so writing the field now is both safe
 * and permanent for that activation.
 */
export function residentMapOf(ctx) {
  const service = ctx?.subagents
  if (service === null || service === undefined) return null
  // The service has no `resident` of its own; the manager does. Both spellings
  // are tried because `manager` is a plain property and `requireManager()`
  // throws when the agents service is absent.
  const candidates = [service.resident, service.manager?.resident]
  if (typeof service.requireManager === 'function') {
    try {
      candidates.push(service.requireManager()?.resident)
    } catch {
      // CONTINUATION_UNAVAILABLE: no manager, so no activation to disarm.
    }
  }
  for (const candidate of candidates) {
    if (candidate !== null && typeof candidate?.get === 'function') return candidate
  }
  return null
}

/** @returns the activation we disarmed, or null when it could not be found. */
export function silenceSettlement(ctx, childId) {
  const resident = residentMapOf(ctx)
  if (resident === null) return null
  const activation = resident.get(childId)
  if (activation === undefined || activation === null) return null
  if (typeof activation !== 'object') return null
  activation.delivery = 'caller'
  return activation
}

export const WATCHED = Symbol.for('swarm-mode.settlement-watched')

/**
 * Disarm one activation object, if it belongs to a member.
 *
 * The membership test matters: this same runtime hosts every subagent in the
 * process, including ones this plugin has nothing to do with, and silencing
 * those would swallow notices their creators are waiting for.
 */
export function disarmActivation(activation, key) {
  if (activation === null || typeof activation !== 'object') return false
  const childId = String(activation.childId ?? key ?? '')
  if (childId === '' || !knownMembers.has(childId)) return false
  if (activation.delivery === 'caller') return false
  activation.delivery = 'caller'
  return true
}

/**
 * Disarm a member's activation **at the moment it enters the runtime**.
 *
 * The delivery-time disarm only covers messages that travel through this
 * plugin. It does not cover the case that actually bit us: the human opens a
 * member's own conversation and types into it. That turn has no swarm message in
 * it at all — `deliver()` never runs, no direction check ever sees it — and when
 * the turn ends the runtime posts a completion notice to the member's parent,
 * waking it. The gate, the budget and the disarm-on-delivery are all looking the
 * other way.
 *
 * So the field has to be wrong for exactly zero milliseconds, not "wrong until
 * the next time we happen to send something". Wrapping `resident.set` is the one
 * place where every activation — restored, resumed, whatever the reason — must
 * pass, and it is the same place the settle path later reads from.
 *
 * @returns an unhook that restores the original method.
 */
export function watchSettlements(ctx) {
  const resident = residentMapOf(ctx)
  if (resident === null) return () => {}
  if (resident[WATCHED] === true) return () => {}
  Object.defineProperty(resident, WATCHED, { value: true, configurable: true })
  const original = resident.set.bind(resident)
  resident.set = (key, activation) => {
    try {
      disarmActivation(activation, key)
    } catch {
      // A hostile activation shape must not break the runtime's own bookkeeping.
    }
    return original(key, activation)
  }
  return () => {
    try {
      delete resident.set
      delete resident[WATCHED]
    } catch {
      // Frozen map: nothing to undo.
    }
  }
}

/**
 * Walk the members that are already resident and disarm them.
 *
 * The watcher catches everything that arrives after it arms; this catches what
 * was already there — a member resumed before this build loaded, still carrying
 * `delivery: 'parent'` and still able to announce itself.
 */
export function sweepResidents(ctx) {
  const resident = residentMapOf(ctx)
  if (resident === null) return 0
  let swept = 0
  for (const [key, activation] of resident) {
    if (disarmActivation(activation, key)) swept += 1
  }
  return swept
}

export let warnedSilence = false

/** Last cold-resume disarm attempt, for `/diag`. Read-only diagnostic. */
export let lastSilence = null

/**
 * Call `silenceSettlement`, then **read the field back**.
 *
 * A write that lands on the wrong object looks exactly like a write that
 * worked: no error, no symptom until a conversation answers itself some turns
 * later. The read-back is the only thing that distinguishes them, and it is
 * reported rather than trusted.
 */
export function silenceSettlementOrWarn(ctx, childId) {
  const activation = silenceSettlement(ctx, childId)
  const readBack = activation === null ? null : activation.delivery
  const silenced = readBack === 'caller'
  const resolved = activation === null ? null : residentMapOf(ctx)
  lastSilence = {
    at: Date.now(),
    childId,
    found: activation !== null,
    readBack,
    silenced,
    via: resolved === (ctx?.subagents?.resident) ? 'service.resident'
      : resolved === ctx?.subagents?.manager?.resident ? 'service.manager.resident'
        : resolved === null ? 'none' : 'service.requireManager().resident',
  }
  if (!silenced && !warnedSilence) {
    warnedSilence = true
    console.warn(
      '[swarm-mode] could not disarm the settlement notice for a cold-resumed member: '
      + (activation === null
        ? 'no activation found on the subagent manager\'s resident map.'
        : `the field did not stick (delivery=${String(readBack)}).`)
      + ' That member will wake its parent when it finishes.',
    )
  }
  return silenced
}

/**
 * Wake one member with the message it has not read yet.
 *
 * A live Agent is poked through its own inbox, and which slot it goes in depends
 * on whether it is busy: running → `steer` (`next-step`), idle → `followup`
 * (`next-turn`). The idle case is the "unread starts a turn" rule the IM assumes;
 * the running case exists because a member in an eight-second sleep has not
 * finished anything, and queueing behind it means the message waits for the whole
 * turn. A member that is not live here falls back to the subagent tree's cold
 * resume.
 *
 * The message is still written to the group when delivery fails: the board is a
 * log of what was said, and refusing to record it would lose the reply while a
 * reader is looking at that very group.
 *
 * **No direction gate, no budget.** Whether a member may reach another one is
 * decided by the address book (`state.expose`, `parentId`, group membership) —
 * that is the topology, and it is the only place that should shape it. A second
 * opinion here could only ever disagree with it: the gate that used to live on
 * this line refused every upward reply, which silently made conversations
 * one-way, and the budget behind it capped pairs that were behaving. Both are
 * gone; the settlement notice, which was the one link that could go round
 * without a message, is disarmed at its source instead (see `watchSettlements`).
 */
export async function deliver(ctx, sessionId, state, groupId, targetId, senderId, content) {
  // The human is not an Agent: the board itself is how they are reached.
  if (targetId === HUMAN_ID) return { delivered: true, via: 'board' }
  // A configured rate limit is the operator's circuit breaker for a pair that
  // answers each other without end. The message still lands on the board — the
  // board is the record of what was said — only the wake is skipped.
  const slot = spendWake(state, senderId, targetId)
  if (!slot.allowed) {
    return {
      delivered: false,
      via: 'wake-limit',
      reason: `wake limit reached (${runtime.wakeLimit} per ${Math.round(runtime.settings.wakeWindowMs / 1000)}s for this pair); `
        + 'the message is on the board but nobody was woken',
    }
  }
  const text = buildRelay(state, groupId, senderId, content)
  const target = ctx.agents.get(targetId)
  if (target !== undefined) {
    // A message is not a queue ticket. `followup` parks it in `next-turn`, and a
    // member sitting in a `Start-Sleep -Seconds 8` — or a two-minute build — has
    // not ended anything, so the message waits for the whole turn to unwind.
    // `steer` puts it in `next-step` of the turn already running: the member
    // reads it at the first step it can, which is after that one tool returns.
    // Idle members keep `followup`, which is what actually starts their turn.
    const running = target.status === 'running'
    const relay = relayText(state, senderId, text, groupId)
    if (running) target.steer(relay)
    else target.followup(relay)
    // An alive member can still be carrying `delivery: 'parent'` — either it was
    // cold-resumed before this plugin started disarming, or it was resumed by
    // something else. `followup` never touches that field, so a member that woke
    // up wrong stays wrong for as long as it lives. Disarm here too; the only
    // reader of the field is the settlement gate, and a member we nudge has no
    // business announcing itself.
    silenceSettlementOrWarn(ctx, targetId)
    // Marked read only once the message actually reached someone: a failed
    // delivery must leave the line unread so the next attempt still carries it.
    markSeen(state, targetId)
    notePending(state, groupId, senderId, targetId, content)
    // `silenced: null` means the target is not a subagent activation at all
    // (the human, or the root of a tree) — nothing to disarm, not a failure.
    return { delivered: true, via: running ? 'steer' : 'followup', silenced: lastSilence?.found === true ? lastSilence.silenced : null }
  }
  const root = ctx.agents.get(sessionId)
  if (root === undefined) return { delivered: false, via: 'none', reason: 'no live root' }
  try {
    await ctx.subagents.sendMessage(root, targetId, [{ type: 'text', text }], {
      signal: new AbortController().signal,
    })
    // Before anything else: the resume must not leave a notice switch on.
    const silenced = silenceSettlementOrWarn(ctx, targetId)
    markSeen(state, targetId)
    notePending(state, groupId, senderId, targetId, content)
    return { delivered: true, via: 'sendMessage', silenced }
  } catch (error) {
    return { delivered: false, via: 'sendMessage', reason: String(error?.message ?? error) }
  }
}

/*
 * The text each turn's steps produced, kept as the events go by.
 *
 * The reply is read from the settled session's projection, which is the
 * documented place to look — but it is still a projection, and a host that clears it or
 * stops carrying assistant messages at close leaves nothing to read. The events
 * themselves pass through this listener in order, so the same text is collected
 * here as it arrives: a few bytes per step, dropped at the turn's end.
 *
 * Keys are `sessionId\0turn`. A turn that never settles keeps its entry until
 * the map is trimmed — bounded, so a long session cannot grow it forever.
 */
export const turnText = new Map()

export function rememberTurnText(session, event) {
  if (event?.type !== 'assistant/message') return
  const turn = event.data?.turn
  if (typeof turn !== 'number') return
  const blocks = event.data?.message?.content
  if (!Array.isArray(blocks)) return
  const text = blocks
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim()
  if (text === '') return
  turnText.set(`${String(session?.id ?? '')}\u0000${turn}`, text)
  while (turnText.size > 512) turnText.delete(turnText.keys().next().value)
}

export function takeTurnText(session, event) {
  const turn = event?.data?.turn
  if (typeof turn !== 'number') return ''
  const key = `${String(session?.id ?? '')}\u0000${turn}`
  const text = turnText.get(key) ?? ''
  turnText.delete(key)
  return text
}

/*
 * The reply a turn ended with, and the message it came from.
 *
 * A turn commits one `assistant/message` per step: the steps that call tools
 * carry nothing but `tool-call` blocks, and the step that closes the turn
 * carries what the member actually said. `turn` rides on every one of those
 * payloads, so the log can be filtered down to this turn without knowing its
 * step numbers. The last non-empty text wins — a closing step that only runs a
 * tool must not make the previous step's narration look like the reply.
 *
 * The log is read through `eventsSnapshot` because the events are gone from
 * every other place by the time a turn ends: this is a settled session, and the
 * snapshot is the projection that still has them.
 */
export function turnReplyWithId(session, turn) {
  const events = session?.eventsSnapshot
  if (!Array.isArray(events)) return { text: '', messageId: '' }
  let text = ''
  let messageId = ''
  for (const event of events) {
    if (event?.type !== 'assistant/message') continue
    if (event.data?.turn !== turn) continue
    const blocks = event.data?.message?.content
    if (!Array.isArray(blocks)) continue
    const joined = blocks
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
      .trim()
    if (joined !== '') {
      text = joined
      messageId = String(event.data?.message?.id ?? '')
    }
  }
  return { text, messageId }
}

/*
 * What `turnReplyWithId` was looking at when it came up empty.
 *
 * The shape of `eventsSnapshot` is the one thing this file assumes without
 * being able to prove it: the event type, `data.turn`, and the blocks under
 * `data.message.content`. A host that disagrees with any of those makes every
 * reply read as empty, and from the board that is indistinguishable from a lost
 * tag. Recording the mismatch is cheaper than guessing it twice.
 */
export function turnSample(session, turn) {
  const events = session?.eventsSnapshot
  if (!Array.isArray(events)) return { snapshot: typeof events }
  const messages = events.filter((event) => event?.type === 'assistant/message')
  const matched = messages.filter((event) => event.data?.turn === turn)
  const last = matched.at(-1) ?? messages.at(-1)
  const blocks = last?.data?.message?.content
  return {
    snapshot: events.length,
    assistant: messages.length,
    matched: matched.length,
    turns: [...new Set(messages.map((event) => event.data?.turn))].slice(-6),
    lastTurn: last?.data?.turn ?? null,
    blockTypes: Array.isArray(blocks) ? blocks.map((block) => block?.type ?? 'null') : null,
    textLen: Array.isArray(blocks)
      ? blocks.filter((block) => block?.type === 'text').map((block) => String(block?.text ?? '').length)
      : null,
  }
}

/*
 * Turn a tagged turn into messages in the groups it named.
 *
 * `swarm_tag` runs inside the turn, before the reply exists, so all it can
 * record is intent. The turn id is named when the turn ends, and that is also
 * the first moment "this reply" is a thing that can be addressed — so the
 * intent is consumed here, in one place, and the groups it names are where the
 * reply lands. Waking the other members is the point: nobody reads the board
 * unless something is delivered to them.
 *
 * The intent is dropped whether or not anything could be posted. Leaving it in
 * place would make the next tagged turn deliver this turn's text as well, and
 * a stale tag is harder to notice than a missing message.
 */
/*
 * The tag lands on the message, not on the Turn.
 *
 * A Turn holds one assistant message per tool step, and only the one the member
 * actually wrote is the reply. `swarm_tag` runs mid-turn, so all it can record
 * is intent; this is the first moment a durable message id exists. Writing the
 * row here means the chip never has to guess a Turn and never waits for the
 * browser to confirm what it happened to render. Sending stays at `turn/end`,
 * so marking a message and delivering it are two separate acts.
 */
/*
 * Tag the message the operator is about to send with the group they are reading.
 *
 * The operator does not choose a tag: they choose a group, and whatever they say
 * belongs to it. Writing that here — when the turn opens — means the tag exists
 * before the reply does, and it exists even if the reply never comes.
 *
 * "All conversations" is not a group, so it stores no selection and leaves the
 * message untagged; an untagged Turn then belongs to no group at all, which is
 * what the transcript filter already assumes.
 *
 * Only the Session that has a selection recorded is affected, and only the
 * operator's own pane ever records one.
 */
export function autoTagRow(state, sessionId, turn, at = Date.now()) {
  if (state === null || typeof state !== 'object') return null
  const groupId = state.selection?.[keyOf(sessionId)]
  if (typeof groupId !== 'string' || groupId === '') return null
  const turnId = String(turn)
  const existing = Array.isArray(state.tags) ? state.tags : []
  // Re-opening a turn (retry, continuation) must not stack duplicates.
  const exists = existing.some((row) => row !== null && typeof row === 'object'
    && row.source === 'auto' && row.sessionId === sessionId && row.turnId === turnId
    && Array.isArray(row.groups) && row.groups.includes(groupId))
  if (exists) return null
  return { turnId, sessionId, messageId: '', groups: [groupId], at, source: 'auto' }
}

export function autotagTurn(ctx, session, event) {
  const turn = typeof event?.data?.turn === 'number' ? event.data.turn : null
  if (turn === null) return
  const sessionId = typeof session?.id === 'string' ? session.id : ''
  if (sessionId === '') return
  const state = loadState(sessionId, session)
  if (state === null) return
  const row = autoTagRow(state, sessionId, turn)
  if (row === null) return
  state.tags = Array.isArray(state.tags) ? state.tags : []
  state.tags.push(row)
  saveState(state)
}

export function noteTaggedMessage(ctx, session, event) {
  const turn = event?.data?.turn
  const messageId = typeof event?.data?.message?.id === 'string' ? event.data.message.id : ''
  if (turn === undefined || messageId === '') return
  const blocks = event?.data?.message?.content
  // A step that only called tools carries no reply; tagging it would put the
  // chip on a message nobody wrote.
  const hasText = Array.isArray(blocks)
    && blocks.some((block) => block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '')
  if (!hasText) return
  const sessionId = session?.id
  if (typeof sessionId !== 'string') return
  const state = loadState(sessionId, session)
  if (state === null) return
  const key = keyOf(sessionId)
  const pending = state.tagPending?.[key]
  if (pending === undefined) return
  // Remember which message this Turn's reply ended on; the row and the send
  // both happen at `turn/end`, so marking and delivering stay one act. A later
  // step overwrites it: the reply is the message the member finished on, not
  // the first step that wrote something. Nothing is deleted here — a pending
  // entry that survived a tool-only Turn must not be spent by the next Turn's
  // first paragraph, which is exactly how an untagged reply grew a chip.
  //
  // Deliberately not persisted. `settleTaggedTurn` reads this off the same live
  // document (`stores` holds the instance), and the value is worthless to a
  // later process: the turn watcher that would spend it is memory-only, so a
  // restart drops the intent anyway. Writing here cost one full board file per
  // text step of every tagged turn, each write waking every parked pane.
  pending.messageId = messageId
}

export async function settleTaggedTurn(ctx, session, event, cached = '') {
  const turn = event?.data?.turn
  if (typeof turn !== 'number') {
    watchMiss('event-without-turn')
    return
  }
  const sessionId = String(session?.id ?? '')
  if (sessionId === '') {
    watchMiss('event-without-session')
    return
  }
  // The board is looked up through the workspace, so a session that never
  // joined one answers with its own empty document — no pending tag on it,
  // and this returns without touching a file. The Session rides along because
  // its cwd is a second way in for a subagent member.
  const state = loadState(sessionId, session)
  const key = keyOf(sessionId)
  const pending = state.tagPending?.[key]
  if (pending === undefined) {
    watchMiss(`no-pending:${key || 'blank'}`)
    return
  }
  delete state.tagPending[key]
  // The Turn clears its intent whether or not it produced a reply. Without this
  // guard a tool-only Turn leaves `pending` alive, and the next Turn's first
  // paragraph spends it — the reply then shows a group it never tagged, which is
  // what "renders a tag when none was given" looks like from outside.
  const taggedMessageId = typeof pending.messageId === 'string' ? pending.messageId : ''
  if (taggedMessageId === '') {
    watchMiss('no-reply-message', {
      agentId: keyOf(sessionId),
      tagged: Array.isArray(pending.groups) ? pending.groups : [],
    })
    saveState(state)
    return
  }
  const agent = liveAgent(ctx, sessionId)
  // A turn can end while the member is being removed. The tag is real, but
  // there is no id to speak as and no roster entry to deliver to.
  if (agent === undefined) {
    watchMiss('no-live-agent')
    saveState(state)
    return
  }
  const mine = keyOf(agent.id)
  // Both sides are compared through `keyOf`. The live agent and the roster do
  // not have to spell the same member the same way — one carries the Session
  // prefix, the other may not — and an exact match here silently turns a tagged
  // turn into "no group I belong to".
  const belongs = (group) => group.memberIds.some((member) => keyOf(member) === mine)
  const groups = (Array.isArray(pending.groups) ? pending.groups : [])
    .filter((id) => state.groups.some((group) => group.id === id && belongs(group)))
  debugLog('settle', { session: key, turn, groups: groups.map((g) => g.id), tagged: pending.groups ?? [] })
  const solved = turnReplyWithId(session, turn)
  const body = cached !== '' ? cached : solved.text
  const messageId = taggedMessageId
  const turnId = String(turn)
  // A tag naming no group this member belongs to has nowhere to appear; a tag
  // that did find its group gets its chip row even when the reply came out
  // empty. Dropping the row too would make a tag disappear with no trace, and
  // "the tag stopped rendering" is exactly what that looks like from outside.
  if (groups.length === 0) {
    watchMiss('no-matching-group', {
      agentId: agent.id,
      rosterId: key,
      tagged: Array.isArray(pending.groups) ? pending.groups : [],
      known: state.groups.slice(0, 8).map((group) => ({
        id: group.id,
        members: group.memberIds.slice(0, 6),
      })),
    })
    saveState(state)
    return
  }
  // An auto tag (the operator's own message) is not this writer's to drop: it
  // belongs to the question, this row belongs to the answer.
  state.tags = Array.isArray(state.tags)
    ? state.tags.filter((row) => row.turnId !== turnId || (row !== null && row.source === 'auto'))
    : []
  // The row carries its Session exactly as the host spells it, and the chip
  // compares the same spelling. Normalising here while the browser keeps the raw
  // id is how a filter silently rejects every row it was meant to accept.
  state.tags.push({ turnId, sessionId, messageId, groups, at: pending.at ?? Date.now(), empty: body === '' })
  if (body === '') {
    watchMiss('empty-reply', {
      agentId: agent.id,
      rosterId: key,
      tagged: pending.groups,
      sample: turnSample(session, turn),
    })
    saveState(state)
    return
  }
  const deliveries = []
  for (const groupId of groups) {
    const group = state.groups.find((row) => row.id === groupId)
    if (group === undefined) continue
    // The board records the traffic, not the text: one count per member who did
    // not send it. `buildRelay` used to replay the group's unread lines from a
    // stored transcript; the reader's own Session already holds what it received,
    // and the sentence that started this delivery is passed in explicitly.
    bumpUnread(state, group.id, group.memberIds, agent.id)
    // A question the operator asked is answered by this delivery, so its arrow
    // comes down now — at forward time, where the fact is known, instead of by
    // scanning a transcript on every sweep.
    settleHumanPending(state, group.id)
    for (const member of group.memberIds) {
      if (keyOf(member) === mine) continue
      try {
        const result = await deliver(ctx, sessionId, state, group.id, member, agent.id, body)
        deliveries.push({ group: group.id, member: keyOf(member), ...result })
      } catch (error) {
        const reason = String(error?.message ?? error)
        deliveries.push({ group: group.id, member: keyOf(member), delivered: false, via: 'throw', reason })
        console.warn('[swarm-mode] forward to', member, 'failed:', reason)
      }
    }
  }
  // A settlement that posted the message but woke nobody looks exactly like a
  // successful one from the board: the line is there, the other member's
  // session is not. Keeping the per-member outcome is what makes those two
  // separable without reproducing the run by hand.
  turnWatch.deliveries = deliveries.slice(-12)
  // Speaking counts as reading: the member has the whole group in context by
  // the time this runs, and an unanswered arrow would misread as "never saw it".
  markSeen(state, agent.id)
  saveState(state)
  turnWatch.settlements += 1
}

/**
 * Consume tagged turns as they end.
 *
 * This is the only listener the plugin adds to the session log. It is cheap on
 * purpose: a turn with no pending tag is one map lookup and a return, which is
 * every turn of every session that is not a swarm member.
 *
 * Deliberately not awaited — the turn has already ended, and a member that was
 * woken by this message must not be able to hold the closing one open.
 */
export function watchTurns(ctx) {
  // Hosts built for the tests carry only what the plugin pinged at the time, so
  // a missing bus is not an error — it means this build cannot see turn ends,
  // and tags then behave exactly as they did before this listener existed.
  if (typeof ctx.on !== 'function') return
  // Wrapped in `effect` so the subscription is released with the plugin. `on`
  // returns its own unsubscribe on the real host; a host that returns nothing
  // simply leaves the disposer undefined, which `effect` already tolerates.
  ctx.effect(() => {
    turnWatch.watched = true
    turnWatch.via = 'ctx'
    return ctx.on('session/event', (session, event) => {
      rememberTurnText(session, event)
      // Marking a message and sending it are two separate acts: the tag is
      // written the moment the message it names is durable, and the delivery
      // waits for the turn to close.
      // The operator's own message is tagged the moment its Turn opens: the group
      // on screen is the group it belongs to, and waiting for a reply would leave
      // a turn untagged whenever the model never answers.
      if (event?.type === 'turn/start' || event?.type === 'user/message') {
        try {
          autotagTurn(ctx, session, event)
        } catch (error) {
          if (watchMiss !== undefined) watchMiss('autotag-threw')
          console.warn('[swarm-mode] autotag failed:', error?.message ?? error)
        }
        return
      }
      if (event?.type === 'assistant/message') {
        noteTaggedMessage(ctx, session, event)
        return
      }
      if (event?.type !== 'turn/end') return
      turnWatch.ends += 1
      const cached = takeTurnText(session, event)
      settleTaggedTurn(ctx, session, event, cached).catch((error) => {
        watchMiss('threw')
        console.warn('[swarm-mode] turn settle failed:', error?.message ?? error)
      })
    })
  })
}

/*
 * An outstanding delivery, drawn as a traffic arrow.
 *
 * The arrow is not "waiting for a reply" — most agents answer by acting, not by
 * writing back. It tracks the hand-off itself: raised when the message reaches
 * the addressee, dropped once that addressee has had its turn (or, if it never
 * wakes, after a grace period). See sweepPending().
 */
export function notePending(state, groupId, senderId, targetId, content) {
  if (targetId === HUMAN_ID) return
  const list = (state.pending ??= [])
  state.pending = list.filter((row) => !(row.groupId === groupId && row.to === targetId))
  state.pending.push({
    groupId,
    from: senderId,
    to: targetId,
    label: typeof content === 'string' ? content : '',
    at: Date.now(),
    ran: false,
  })
}

/*
 * Drop deliveries whose addressee has already dealt with them.
 *
 * Runs on every /state read, so it costs nothing extra: an agent that took the
 * turn (status went running) clears its arrow when it settles back to idle, and
 * one that never woke clears after settings.wakeGraceMs. A sleeping addressee
 * keeps the arrow only until then, so a dead end does not stay on the picture
 * forever.
 */

/**
 * How often a parked `/state` hold re-reads occupancy.
 *
 * A member entering or leaving a turn is not a write, so `wakeWaiters` never
 * fires for it. This is the only thing that turns that change into a response.
 * It only runs while somebody is parked, and it is a handful of Map reads, so
 * it can afford to be a few hundred milliseconds, which keeps the ring and the
 * status word close enough that the panel never looks stuck on the old state.
 */

/**
 * The operator asked something in this group and somebody has now spoken in it.
 *
 * Recorded where the fact is known — at forward time — instead of by scanning a
 * transcript on every sweep. The arrow means "nobody has answered this yet", and
 * the moment a message is forwarded into that room, somebody has.
 */
function settleHumanPending(state, groupId) {
  if (!Array.isArray(state.pending)) return
  state.pending = state.pending.filter(
    (row) => !(row.from === HUMAN_ID && row.groupId === groupId),
  )
}

export function sweepPending(ctx, state) {  const now = Date.now()
  const rows = Array.isArray(state.pending) ? state.pending : []
  const kept = []
  for (const row of rows) {
    // A question the human asked stays on the picture until someone actually
    // says something back in that group — a human reads an unanswered question,
    // not a finished turn. The answer is noticed when it is forwarded (see
    // `settleHumanPending`), so this sweep only keeps the row alive.
    if (row.from === HUMAN_ID) {
      kept.push(row)
      continue
    }
    const agent = liveAgent(ctx, row.to)
    if (agent === undefined) {
      if (now - row.at > runtime.settings.wakeGraceMs) continue
      kept.push(row)
      continue
    }
    if (agent.status === 'running') {
      row.ran = true
      kept.push(row)
      continue
    }
    // Settled back to idle: the turn happened, the arrow has served its purpose.
    if (row.ran === true) continue
    if (now - row.at > runtime.settings.wakeGraceMs) continue
    kept.push(row)
  }
  state.pending = kept
  return kept
}

/*
 * One line about something that just happened, in the runner's notice shape.
 *
 * `form: 'notice'` is the same channel a subagent settlement uses, and the
 * summary is what a collapsed row shows — so a birth or a refusal costs one
 * line on the picture instead of a user bubble the reader has to expand.
 */
export function noteText(summary) {
  return {
    id: `swarm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    role: 'user',
    content: [{ type: 'text', text: summary }],
    source: { kind: SWARM_SOURCE, form: 'notice', summary },
  }
}

/*
 * What the addressee reads. Two lines, no instructions.
 *
 * The old version appended "You are <uuid> in group g36. Reply with
 * a tool call; your ordinary answer is not
 * delivered to anyone." to every single delivery. That text is already in
 * the system prompt (AGENT_TOOLS_TEXT), it repeats on every message, and it
 * is the part that made a two-line reply look like a wall. Keeping the tag
 * one line and the attribution to the sender's name is enough to read the
 * thread; the speaking rules belong to the prompt, not to each envelope.
 */
export function buildRelay(state, groupId, senderId, content) {
  // One line: who said it, in which room. The backlog that used to be prepended
  // here came from the board's own copy of the transcript, which no longer
  // exists — every member already has the messages it was sent in its own
  // Session, and re-sending them was a second copy of the same conversation.
  const group = state.groups.find((row) => row.id === groupId)
  const head = `[${group?.name ?? groupId}]`
  return `${head} ${nameOf(state, senderId)}: ${content}`
}
