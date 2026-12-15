/**
 * Swarm mode — an IM where every participant, human or agent, is a row.
 *
 * The architecture is the one swarm-ide uses, reduced to its two primitives:
 *
 *   create  — an agent is born into the roster under a parent
 *   post    — a reply is tagged with the groups it belongs in, and is posted
 *             into them the moment its turn ends; every other member of those
 *             groups is woken with the unread it has not seen yet
 *
 * Three tables hold it: `agents`, `groups` (a direct message is just a group
 * with two members), `messages`. The Host half owns those tables, exposes them
 * to the model as tools, and delivers posts into DSH inboxes. The Client half
 * renders the three-column IM and talks to the same tables over HTTP.
 *
 * Nothing here re-implements a runner: a DSH Agent already loops, so a swarm
 * agent is a continuable subagent and delivery is `followup` / `sendMessage`.
 */

import fs from 'node:fs'
import path from 'node:path'

import { API_PREFIX, FACE_PRESETS, HUMAN_ID, SWARM_PRESET } from './constants.js'
import { runtime } from './runtime.js'
import {
  WATCHED,
  deliver,
  lastSilence,
  noteText,
  readConfig,
  residentMapOf,
  sweepPending,
  sweepResidents,
  watchSettlements,
  watchTurns,
} from './delivery.js'
import {
  keyOf,
  stores,
  awaitChange,
  uniqueRole,
  adoptBoard,
  loadState,
  knownMembers,
  noteMembers,
  saveState,
  isMember,
  join,
  nextId,
  bumpUnread,
  directGroup,
  nameOf,
  agentById,
  groupsOf,
  isAncestor,
  addressBook,
  canKnow,
  unreadFor,
  clearUnread,
  markSeen,
  turnWatch,
  liveAgent,
  pruneUnread,
  sweepLegacyBoards,
} from './board.js'

/* ------------------------------------------------------------------ tools -- */

export const name = 'swarm-mode'
export const inject = [
  'subagents',
  'agentPresets',
  'agents',
  'webServer',
  'systemPrompt',
  'tools',
]

export const AGENT_TOOLS_TEXT = `
## 角色

你是蜂群的一员：一个参与者既有真人也有智能体的即时通讯系统。每条消息都落进某个群；你埋头工作时，板子上只有沉默，除非你主动发言。

你的回复**不会**自动送到别的成员那里。要让这段回复进某个群，在写它之前调用一次 \`swarm_tag\`，把要去的群列出来；这一轮结束时，这段回复会作为你的发言落进那些群，并唤醒群里的其他成员。一次调用足以覆盖整轮；如果分几次调用，列出的群会累加，不会互相覆盖。

## 两个原语

\`swarm_create\` 在你名下诞生一个智能体：给它角色和启动指引。其余的一切（群、成员、历史）都是叠在这之上的记账。

角色同时也是地址：\`swarm_expose\` / \`swarm_transfer\` 的 \`to\` 按名字解析。所以名字在板内唯一；要一个已被占用的名字，拿回的是带后缀的（\`researcher-2\`）而不是报错——返回的 \`role\` 才是生效的那个。

## 主动协作

对于任何你判断需要的任务，主动去利用蜂群协作，来实现在时间与 token 意义上高效率的任务处理。

以一个标准的分工结构而言，如果你觉得你的任务无法用一句简单的话清晰描述时，就是你需要同伴/下属的时候了。

但抽象层级是自高层向低层的，人类中的协作常先进行概括性的分工，之后每份分工下再进行更具体的分工。你需要自行分析自身所承担的任务层级，并判断是否需要细分或协作。

有时在开始前可以先问一句：更侧重节省 token，还是更侧重节省时间。

## 模型

\`swarm_create\` 可以带 \`model\`，直接给你新造出来的成员指定路由；\`swarm_set_model\` 换掉一个已有成员往后每一步用的模型。两者都由站在它上面的人代劳。

**改之前先问操作员。** 换一个成员用的模型，花的是操作员的额度，也换掉了那个人的能力。除非这一轮里操作员已经明确说了要用哪个模型，否则把候选摆出来问一句——provider、模型、effort——得到答复再调。含糊地问「要不要换个模型」只会换来含糊的「随便」。这条对你自己也一样：你没法换自己的模型，想换就去问操作员，不要绕道让你的上级动手。

可选范围用 \`list_subagent_models\` 查，别凭记忆报模型名。

## 你能触达谁

你的通讯录里有你的上级、下级、同级，以及别人转交给你的成员。\`swarm_list_agents\` 打印的正是这份名单，发给名单之外的人会失败。要扩大某人的触达，用 \`swarm_expose\` 给出 \`to\` 和 \`members\`——你只能转交本就在自己通讯录里的成员。\`revoke: true\` 收回这些条目。

不想再待在某个群里，用 \`swarm_leave_group\` 自己走出去；不想再看到某个人，用 \`swarm_remove_contact\` 把他从你的通讯录里删掉。删是双向的：你这边没有他了，他那边的通讯录里也没有你了。父子、同级这类属于默认的通讯录配置，但只要节点想删，照样删得掉。退群是单方面的事，不用问过谁，不用等谁同意，也不用谁点头。

## 礼仪

消息从哪个群来，就在哪个群里回答。协调要短；把活写进消息，不要写成旁白。能直接问同级，就不要绕道人类。

## 上下文被压缩之后

对话变长时，早期消息会被折叠成摘要——**包括你已经收到、还没回复的那些**。群里说过的话只存在于收到它的那个会话里，板子不另存一份，所以没有"把群聊读回来"这回事。凭不起来的细节就去问还在场的人，或者请对方把那句原话再发一遍。不要凭记忆回答一段你只见过摘要的对话。

## 唤醒别人

一条消息会唤醒收件人——包括发给上级的消息，那正是你回答提问的方式。没有方向规则，也没有按对配额；通讯录是唯一塑造拓扑的东西。

既然没有东西阻止两人互回，**不要对回执再回执**。如果一条回复只是说"收到"或"待命"，它不需要再被回复。两个智能体互相确认对方的确认是失控，唯一能阻止它的就是有一方不发最后那条。交流结束就停。
`.trim()

/**
 * The wake limit, when the operator has switched one on.
 *
 * Kept out of `AGENT_TOOLS_TEXT` because the default is "no limit", and a prompt
 * that describes a quota the board does not enforce is worse than one that says
 * nothing: the model would pace itself against a rule that isn't there.
 */
function wakeLimitSection() {
  if (runtime.wakeLimit <= 0) return ''
  const window = Math.round(runtime.settings.wakeWindowMs / 1000)
  return `

## Rate limit

This deployment caps how often one member may wake the same other member:
**${runtime.wakeLimit} wakes per ${window} seconds**, counted per pair. Past that, the
message is still written to the group, but nobody is woken. It is a burst
limit, not a daily quota — waiting the window out restores it. If you hit it,
the other side is answering you as fast as you answer them; read the group
instead of speaking again.`
}

function swarmOf(ctx, agent) {
  try {
    return ctx.agentPresets.presetForSession(agent.session) === SWARM_PRESET
  } catch {
    return false
  }
}

function toolDef(def) {
  return def
}

function registerSwarmTools(ctx) {
  const gate = { when: ({ agent }) => swarmOf(ctx, agent) }

  const rootIdOf = (agent) => ctx.subagents.rootOf(agent).id

  /* create ---------------------------------------------------------------- */
  ctx.effect(() => ctx.tools.register(toolDef({
    name: 'swarm_create',
    description: '在你名下诞生一个智能体。它加入名单、与你建立两人直连群，然后立刻按你给的指引开工。指定 model 之前先问操作员。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['role', 'guidance'],
      properties: {
        role: { type: 'string', description: '简短角色名，如 "researcher" 或 "coder"。名字在板内唯一；重名会拿回带后缀的（researcher-2）。'},
        guidance: { type: 'string', description: '这个智能体首先该做什么，用你自己的话说。'},
        name: { type: 'string', description: '可选句柄：小写字母、数字、连字符，最长 32。'},
        model: {
          type: 'string',
          description: '新成员跑哪个模型，写成 provider/model（如 commandcode/deepseek/deepseek-v4.1-flash）。不给就继承你自己的。花钱的是操作员的额度：除非这一轮里用户已经点名要哪个模型，否则先问再填。',
        },
        provider: { type: 'string', description: '只给纯模型 id 时用来指明 provider；model 里已经带了斜杠就不用给。' },
        reasoningEffort: { type: 'string', description: 'off / low / medium / high / xhigh / max。只在明确知道要哪一档时给。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'role', 'groupId'],
        properties: {
          id: { type: 'string' },
          role: { type: 'string' },
          groupId: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `created ${value.role} (${value.id})` }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const parent = exec.agent
      if (parent === undefined) throw new Error('swarm_create requires a calling agent')
      const sessionId = rootIdOf(parent)
      const state = guard(ctx, sessionId).state
      // Settle the name before the activation starts, so the spawn label, the
      // board row and what the caller is told all agree — and a clash is
      // resolved by the board, not by whoever happens to be reading it. The
      // cleaned form matters as much as the unique one: this string is printed
      // in relay headers, so a control character here forges a header break.
      const role = uniqueRole(state, cleanName(args.role))
      // Resolve the route before the spawn starts: a malformed model would
      // otherwise leave a child running on the wrong budget while the caller
      // reads an error.
      const selection = selectionOf(args)
      const started = await ctx.subagents.startActivation({
        provider: 'spawn',
        label: role,
        ...(args.name === undefined ? {} : { name: args.name }),
        ...(selection === undefined ? {} : { agentOptions: selection }),
        prompt: [{ type: 'text', text: args.guidance }],
        parent,
        agentPreset: SWARM_PRESET,
        signal: exec.signal,
        delivery: 'caller',
      })
      // A rejected activation is a report, not a crash.
      void started.result.catch(() => {})
      const agentRow = {
        id: started.childId,
        role,
        name: args.name,
        parentId: parent.id,
        createdAt: Date.now(),
      }
      state.agents.push(agentRow)
      // The spawn is already running by the time this row lands, so its first
      // `/state` poll can beat us here and take the fallback join — which
      // records `parentId: human`. Writing the roster row in the same breath
      // closes that window: a member whose parent is the agent that made it.
      if (!state.sessions.some((row) => keyOf(row.id) === keyOf(started.childId))) {
        state.sessions.push({ id: started.childId, parentId: parent.id, role, createdAt: Date.now() })
      }
      const group = directGroup(state, parent.id, started.childId)
      bumpUnread(state, group.id, group.memberIds, parent.id)
      saveState(state)
      const renamed = role === args.role ? '' : ` (renamed from "${args.role}", which was already taken)`
      exec.deferContext(noteText(`A new agent joined: ${role}${renamed} (${started.childId}), direct group ${group.id}.`))
      return { id: started.childId, role, groupId: group.id }
    },
  }), gate))

  /* self ------------------------------------------------------------------ */
  ctx.effect(() => ctx.tools.register(toolDef({
    name: 'swarm_self',
    description: '你自己的 id、角色、创建者，以及你所属的群。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: {} },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    isConcurrencySafe: () => true,
    execute(_args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('swarm_self requires a calling agent')
      const state = guard(ctx, rootIdOf(agent)).state
      return {
        id: agent.id,
        role: nameOf(state, agent.id),
        parentId: agentById(state, agent.id)?.parentId ?? null,
        groups: groupsOf(state, agent.id).map((group) => ({ id: group.id, name: group.name, members: group.memberIds })),
      }
    },
  }), gate))

  /* roster ---------------------------------------------------------------- */
  ctx.effect(() => ctx.tools.register(toolDef({
    name: 'swarm_list_agents',
    description: '你的通讯录：你被允许触达的智能体，以及每一个为什么在名单上。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: {} },
      render: (_args, value) => [{
        type: 'text',
        text: value.agents.map((a) => `${a.id} · ${a.role} · ${a.via}${a.live ? '' : ' (asleep)'}`).join('\n')
          || 'your address book is empty',
      }],
    },
    isConcurrencySafe: () => true,
    execute(_args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('swarm_list_agents requires a calling agent')
      const state = guard(ctx, rootIdOf(agent)).state
      const book = addressBook(state, agent.id)
      return {
        agents: [...book.entries()].map(([id, via]) => {
          const row = id === HUMAN_ID ? null : agentById(state, id)
          return {
            id,
            role: row === null ? 'human' : row.role,
            parentId: row === null ? null : row.parentId,
            via,
            live: id === HUMAN_ID || ctx.agents.get(id) !== undefined,
          }
        }),
      }
    },
  }), gate))

  /* send ------------------------------------------------------------------ */

  /* notify ---------------------------------------------------------------- */
  /*
   * A nudge, not a message.
   *
   * The tool exists because a member can already say things, but saying them
   * requires the operator to be *watching the board*. When they are in another
   * window nothing announces the arrival, so the swarm's most useful move —
   * "I need a decision" — lands silently. This is the one thing a member can do
   * that reaches past the pane: a chime and a dot on its own node.
   *
   * Restricted to members whose address book reaches the human. That is not
   * decoration: the sound is a claim on a person's attention, and a member that
   * cannot otherwise talk to them has no standing to make it. A deep child that
   * needs the operator asks its parent to expose it first, which keeps the
   * decision with the member that owns that channel.
   */
  ctx.effect(() => ctx.tools.register(toolDef({
    name: 'swarm_notify',
    description: '请操作员看一眼板子：响一声提示音，并在你的节点上点亮圆点。卡住或需要决策时用。它不是消息，不期望回复。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        note: {
          type: 'string',
          description: '一行字说明你要他们做什么。悬停圆点时显示。',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['at'],
        properties: {
          at: { type: 'number' },
          note: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: typeof value.note === 'string' && value.note !== ''
          ? `notified the operator · ${value.note}`
          : 'notified the operator',
      }],
    },
    isConcurrencySafe: () => true,
    execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('swarm_notify requires a calling agent')
      const sessionId = rootIdOf(agent)
      const state = guard(ctx, sessionId).state
      if (!canKnow(state, agent.id, HUMAN_ID)) {
        throw new Error(
          'the operator is not in your address book. A ping is a claim on their attention, so only '
          + 'members that can already reach them may send one — ask your parent to run '
          + `swarm_expose with to="${agent.id}" if this channel should be open.`,
        )
      }
      const note = typeof args.note === 'string' ? args.note.slice(0, runtime.settings.noteMax) : ''
      const at = Date.now()
      // One ping per member: a second nudge replaces the first instead of
      // stacking, because two dots on one node would be the same message twice.
      // The timestamp is what makes the replacement audible.
      state.pings[agent.id] = note === '' ? { at } : { at, note }
      saveState(state)
      return note === '' ? { at } : { at, note }
    },
  }), gate))

  /**
   * Rename a member.
   *
   * The name is an address, not a label: the board resolves it back to a member
   * for the tools that address someone by name, and a person reading the graph
   * uses it to tell three crowns apart. So a
   * rename has to behave like one — take effect everywhere at once, stay unique,
   * and never let two members converge on the same string.
   *
   * Anyone may rename itself. An ancestor may rename what hangs under it, which
   * is how a lead tidies up a roster it created. Nobody may rename the operator's
   * seat: "human" and "you" are resolved to the human row by the renderer, and a
   * member taking that name would silently take over its label.
   */
  const RESERVED_NAMES = new Set(['human', 'you', '我', '你'])
  const NAME_MAX = 32
  // The activation prompt and the board message share this text, and both are
  // carried in board.json (rewritten on every write). A cap here is what keeps a
  // paste accident from turning every subsequent save into megabytes.
  const GUIDANCE_MAX = 4000

  function cleanName(wanted) {
    const flat = String(wanted ?? '')
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (flat === '') throw new Error('a name cannot be empty')
    if (flat.length > NAME_MAX) {
      throw new Error(`that name is ${flat.length} characters; the cap is ${NAME_MAX}. Short names are `
        + 'what makes the graph readable, and this one is also an address other members have to type.')
    }
    if (RESERVED_NAMES.has(flat.toLowerCase())) {
      throw new Error(`"${flat}" belongs to the operator's seat; pick something else`)
    }
    return flat
  }

  ctx.effect(() => ctx.tools.register(toolDef({
    name: 'swarm_rename',
    description: '改成员的名字。默认改自己；任何人都能改挂在自己下面的节点。名字是别人称呼你的方式，必须唯一——重名会得到 -2 后缀而不是报错。只能在该成员没在运行时调用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['name'],
      properties: {
        name: { type: 'string', description: `The new name, at most ${NAME_MAX} characters.` },
        agent: {
          type: 'string',
          description: '改谁的名字：id 或角色名。默认是自己。',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'name', 'previousName'],
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          previousName: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.name === value.previousName
          ? `${value.id} is already called ${value.name}`
          : `${value.previousName} is now ${value.name}`,
      }],
    },
    isConcurrencySafe: () => false,
    execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('swarm_rename requires a calling agent')
      const state = guard(ctx, rootIdOf(agent)).state
      const found = resolveTarget(state, args.agent ?? agent.id)
      if (found === undefined) throw new Error(`no agent matches ${JSON.stringify(args.agent)}`)
      if (found.id === HUMAN_ID) throw new Error('the operator\'s seat keeps its name')
      // Same trap as the avatar tool: `resolveTarget` returns `{ id }`, so the
      // row has to be looked up before anything is written to it.
      const node = state.agents.find((row) => keyOf(row.id) === keyOf(found.id))
      if (node === undefined) throw new Error(`${found.id} is not on the board`)
      if (node.id !== agent.id && !isAncestor(state, agent.id, node.id)) {
        throw new Error(`only ${node.id} itself or someone above it can rename it; you are neither`)
      }
      // A rename lands in the board, but the *member* is addressed by the runtime
      // under its own id — mid-turn, the half that already read the old name and
      // the half that has not yet would disagree. Wait until it is idle.
      const running = liveAgent(ctx, node.id)
      if (node.id !== agent.id && running !== undefined && running.status === 'running') {
        throw new Error(`${node.id} is running; rename it when it is idle`)
      }
      const previousName = String(node.role ?? '')
      const wanted = cleanName(args.name)
      const next = uniqueRole(state, wanted, node.id)
      node.role = next
      for (const session of state.sessions) {
        if (keyOf(session.id) === keyOf(node.id)) session.role = next
      }
      saveState(state)
      return { id: node.id, name: next, previousName }
    },
  }), gate))

  /* model ------------------------------------------------------------------ */
  /**
   * Which model a member's next steps run on.
   *
   * The host already owns this decision — `subagents.selectModel` records a
   * complete choice for a durable child without touching the user's own defaults
   * or the operator's model setting — so this tool only decides *who may ask*.
   * It stays with the ancestors, the same rule rename follows, and never with the
   * member itself: changing your own route from inside a turn would silently move
   * the budget of work that is already under way. That is the operator's call, in
   * the model picker.
   *
   * Nothing here writes to the board. A model is runtime state, not a row: the
   * board is rewritten on every message, and a stale copy of a route would
   * outlive the choice it claims to describe.
   */
  ctx.effect(() => ctx.tools.register(toolDef({
    name: 'swarm_set_model',
    description: '换掉一个成员往后每一步用的模型。只换你下面的成员，换不了你自己。改之前先征得操作员同意——用户没在本轮明确说要用哪个模型，就去问一句，得到答复再调。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['agent', 'model'],
      properties: {
        agent: { type: 'string', description: '改谁：id 或角色名。必须是你下面的成员。' },
        model: {
          type: 'string',
          description: 'provider/model，例如 commandcode/deepseek/deepseek-v4.1-flash。只给纯模型 id 时另给 provider。',
        },
        provider: { type: 'string', description: '给了就把 model 当成纯模型 id，不再从斜杠处拆。' },
        reasoningEffort: { type: 'string', description: 'off / low / medium / high / xhigh / max。不给则交给适配器默认。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'provider', 'model'],
        properties: {
          id: { type: 'string' },
          provider: { type: 'string' },
          model: { type: 'string' },
          reasoningEffort: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `${value.id} now runs on ${value.provider}/${value.model}`
          + (value.reasoningEffort === undefined ? '' : ` (effort ${value.reasoningEffort})`),
      }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('swarm_set_model requires a calling agent')
      const state = guard(ctx, rootIdOf(agent)).state
      const found = resolveTarget(state, args.agent)
      if (found === undefined) throw new Error(`no agent matches ${JSON.stringify(args.agent)}`)
      if (found.id === HUMAN_ID) throw new Error('the operator\'s seat runs on the operator\'s own model')
      const node = state.agents.find((row) => keyOf(row.id) === keyOf(found.id))
      if (node === undefined) throw new Error(`${found.id} is not on the board`)
      if (!isAncestor(state, agent.id, node.id)) {
        throw new Error(node.id === agent.id
          ? 'this tool changes the model of a member below you; your own route is the operator\'s picker'
          : `only someone above ${node.id} can change its model; you are not above it`)
      }
      const selection = selectionOf(args)
      if (selection?.provider === undefined || selection.model === undefined) {
        throw new Error('swarm_set_model needs a full route: pass model as provider/model, or provider plus a model id')
      }
      // A sleeping member is re-routed too: the host restores it for maintenance
      // only — no capacity slot, no lifecycle event, no admitted input — records
      // the choice and closes it again, so the route is already right when it
      // next wakes. No `liveAgent` gate here for that reason.
      const recorded = await ctx.subagents.selectModel(
        node.id,
        selection,
        { kind: 'ancestor', agent },
        exec.signal,
      )
      const chosen = recorded ?? selection
      exec.deferContext(noteText(
        `${node.id} (${node.role}) now runs on ${chosen.provider}/${chosen.model}`
        + (chosen.reasoningEffort === undefined ? '' : ` at effort ${chosen.reasoningEffort}`) + '.',
      ))
      return {
        id: node.id,
        provider: chosen.provider,
        model: chosen.model,
        ...(chosen.reasoningEffort === undefined ? {} : { reasoningEffort: chosen.reasoningEffort }),
      }
    },
  }), gate))

  /**
   * The face of a node, when none of the twelve marks fits.
   *
   * A glyph table can only say "this is roughly a reviewer". A person's face, a
   * project logo, a screenshot of the thing being built — none of that is
   * expressible as a path, so this is the fallback: the operator (or anyone
   * above the node) may hang a picture on it and the client draws that instead.
   *
   * Two sources, because they fail differently. A file is inlined as a data URI:
   * it travels in board.json, renders offline, and is capped hard — the board is
   * a JSON file that gets rewritten on every message, so a 2MB photo would be
   * paid for on every keystroke. A URL stays a URL: the board stays small and the
   * browser caches it, at the cost of not rendering when there is no network.
   *
   * SVG is refused on purpose. An SVG is a document that can carry script and
   * fetch remote resources; inlining arbitrary SVG from the filesystem into the
   * app's own DOM is not a picture, it is an execution.
   */
  const AVATAR_MAX_BYTES = 64 * 1024
  const AVATAR_TYPES = new Map([
    ['.png', 'image/png'],
    ['.jpg', 'image/jpeg'],
    ['.jpeg', 'image/jpeg'],
    ['.webp', 'image/webp'],
    ['.gif', 'image/gif'],
  ])

  /** The leading bytes, so a renamed text file is not dressed as a picture. */
  function looksLikeImage(bytes) {
    if (bytes.length < 12) return null
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'image/gif'
    if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
      && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp'
    return null
  }

  function readAvatarFile(target) {
    if (path.extname(target).toLowerCase() === '.svg') {
      throw new Error('SVG is not accepted as an avatar: it can carry script and remote references. '
        + 'Export it to a PNG and use that.')
    }
    const stat = fs.statSync(target)
    if (!stat.isFile()) throw new Error(`${target} is not a file`)
    if (stat.size > AVATAR_MAX_BYTES) {
      throw new Error(`${path.basename(target)} is ${Math.round(stat.size / 1024)}KB; the cap is `
        + `${AVATAR_MAX_BYTES / 1024}KB. The board is rewritten on every message, so a large picture is `
        + 'paid for continuously — downscale it to about 256px and try again.')
    }
    const bytes = fs.readFileSync(target)
    const mime = looksLikeImage(bytes)
    if (mime === null) {
      throw new Error(`${path.basename(target)} does not look like a PNG, JPEG, WebP or GIF`)
    }
    return { src: `data:${mime};base64,${bytes.toString('base64')}`, bytes: stat.size }
  }

  ctx.effect(() => ctx.tools.register(toolDef({
    name: 'swarm_set_avatar',
    description: '选自己戴哪张脸，只能改自己。背后只有一个字段，接受两种值：preset 按名选内置图案，file 或 url 放一张图。没有自己的脸时节点从角色推导图案，所以改名会换图案——设一个 preset 就能固定。clear 移除这张脸，回到推导。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        preset: {
          type: 'string',
          enum: ['person', 'crown', 'run', 'search', 'shield', 'pen', 'group', 'bubble', 'task', 'box', 'store', 'doc'],
          description: '内置图案之一：person、crown、run、search、shield、pen、group、bubble、task、box、store、doc。',
        },
        file: { type: 'string', description: 'PNG、JPEG、WebP 或 GIF 的绝对路径，最大 64KB。'},
        url: { type: 'string', description: '图片的 http(s) 链接。板子存链接，不存字节。'},
        clear: { type: 'boolean', description: '移除这张脸，回到从角色推导图案。'},
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'kind'],
        properties: {
          id: { type: 'string' },
          kind: { type: 'string' },
          name: { type: 'string' },
          bytes: { type: 'number' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.kind === 'none'
          ? `${value.id} is back to deriving its mark from its role`
          : value.kind === 'preset'
            ? `${value.id} now wears the ${value.name} mark`
          : `${value.id} now draws a picture (${value.kind}${value.bytes === undefined ? '' : `, ${Math.round(value.bytes / 1024)}KB`})`,
      }],
    },
    isConcurrencySafe: () => false,
    execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('swarm_set_avatar requires a calling agent')
      const state = guard(ctx, rootIdOf(agent)).state
      // Own face only: a picture is how a member presents itself, not a label
      // somebody else pins on it. The targeting argument is gone rather than
      // rejected, so there is no half-working way to reach another row.
      const found = { id: agent.id }
      // The row has to be looked up before anything is written: the agent object
      // the caller hands us is not the board's copy, and a picture written onto
      // it would be thrown away at the end of the call.
      if (found.id === HUMAN_ID) {
        throw new Error('the operator node has no face to set — it is the one doing the looking')
      }
      const node = state.agents.find((row) => keyOf(row.id) === keyOf(found.id))
      if (node === undefined) throw new Error(`${found.id} is not on the board`)

      const wantsClear = args.clear === true
      const hasPreset = typeof args.preset === 'string' && args.preset !== ''
      const hasFile = typeof args.file === 'string' && args.file !== ''
      const hasUrl = typeof args.url === 'string' && args.url !== ''
      if (!wantsClear && !hasPreset && !hasFile && !hasUrl) {
        throw new Error('give one of `preset`, `file`, `url`, or `clear: true`')
      }
      const given = [hasPreset, hasFile, hasUrl].filter(Boolean).length
      if (given > 1) throw new Error('give `preset`, `file` or `url` — one, not several')

      if (wantsClear) {
        delete node.avatar
        saveState(state)
        return { id: node.id, kind: 'none' }
      }

      if (hasPreset) {
        if (!FACE_PRESETS.includes(args.preset)) {
          throw new Error(`no mark is called ${JSON.stringify(args.preset)}. The list is: ${FACE_PRESETS.join(', ')}`)
        }
        node.avatar = { name: args.preset, at: Date.now() }
        saveState(state)
        return { id: node.id, kind: 'preset', name: args.preset }
      }

      if (hasUrl) {
        if (!/^https?:\/\//i.test(args.url)) {
          throw new Error('`url` must start with http:// or https:// — a relative path means nothing to the browser')
        }
        node.avatar = { src: args.url, at: Date.now() }
        saveState(state)
        return { id: node.id, kind: 'url' }
      }

      const target = path.resolve(String(args.file))
      if (!fs.existsSync(target)) throw new Error(`${target} does not exist`)
      const { src, bytes } = readAvatarFile(target)
      node.avatar = { src, at: Date.now() }
      saveState(state)
      return { id: node.id, kind: 'file', bytes }
    },
  }), gate))
  /* groups ---------------------------------------------------------------- */
  /* address book --------------------------------------------------------- */
  ctx.effect(() => ctx.tools.register(toolDef({
    name: 'swarm_expose',
    description: '把一批智能体转交给别的智能体，让它也能触达。只能转交本就在你通讯录里的。传 revoke 收回。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['to', 'members'],
      properties: {
        to: { type: 'string', description: '谁接收这份名单：id 或角色名。'},
        members: {
          type: 'array',
          items: { type: 'string' },
          description: '要转交的智能体：id 或角色名。一个也算数。',
        },
        revoke: { type: 'boolean', description: '收回这些条目，而不是添加。'},
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['exposed', 'revoked'],
        properties: {
          exposed: { type: 'array', items: { type: 'string' } },
          revoked: { type: 'boolean' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.revoked
          ? (value.exposed.length === 0 ? 'channel closed' : `withdrew · left ${value.exposed.length}`)
          : `exposed ${value.exposed.length} · ${value.exposed.join(', ')}`,
      }],
    },
    isConcurrencySafe: () => true,
    execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('swarm_expose requires a calling agent')
      const state = guard(ctx, rootIdOf(agent)).state
      const to = resolveTarget(state, args.to)
      if (to === undefined) throw new Error(`no agent matches ${JSON.stringify(args.to)}`)
      if (to.id === agent.id) throw new Error('an agent cannot hand a list to itself')
      const revoke = args.revoke === true

      // Resolve and validate the whole list before touching anything, so a bad
      // entry cannot leave a half-applied grant behind.
      const raw = Array.isArray(args.members) ? args.members : []
      const ids = []
      for (const entry of raw) {
        const found = resolveTarget(state, entry)
        if (found === undefined) throw new Error(`no agent matches ${JSON.stringify(entry)}`)
        if (found.id === HUMAN_ID) throw new Error('the human is always reachable; there is nothing to hand over')
        if (found.id === to.id) throw new Error(`refusing to hand ${found.id} to itself`)
        if (found.id === agent.id) throw new Error('there is no point handing over yourself')
        if (!canKnow(state, agent.id, found.id)) {
          throw new Error(`${found.id} is not in your address book, so you cannot hand it over`)
        }
        if (!ids.includes(found.id)) ids.push(found.id)
      }
      if (ids.length === 0) throw new Error('members is empty; pass at least one agent id or role name')

      state.expose = Array.isArray(state.expose) ? state.expose : []
      let grant = state.expose.find((row) => row.byId === agent.id && row.toId === to.id)
      if (grant === undefined) {
        if (revoke) return { exposed: [], revoked: true }
        grant = { id: nextId(state, 'ex'), byId: agent.id, toId: to.id, ids: [], createdAt: Date.now() }
        state.expose.push(grant)
      }
      const merged = new Set(grant.ids)
      for (const id of ids) {
        if (revoke) merged.delete(id)
        else merged.add(id)
      }
      grant.ids = [...merged]
      if (!revoke) {
        // A fresh hand-over is a new introduction: it lifts the cut on both
        // sides, because a removal was both ways. That is the only way back in,
        // and it takes somebody else acting on purpose.
        const key = keyOf(to.id)
        const lifted = new Set(ids.map(keyOf))
        const cut = Array.isArray(state.cut?.[key]) ? state.cut[key] : []
        if (cut.length > 0) {
          const kept = cut.filter((id) => !lifted.has(keyOf(id)))
          if (kept.length === 0) delete state.cut[key]
          else state.cut[key] = kept
        }
        for (const id of ids) {
          const otherKey = keyOf(id)
          const list = state.cut?.[otherKey]
          if (!Array.isArray(list) || list.length === 0) continue
          const kept = list.filter((entry) => keyOf(entry) !== key)
          if (kept.length === 0) delete state.cut[otherKey]
          else state.cut[otherKey] = kept
        }
      }
      const left = grant.ids.slice()
      if (grant.ids.length === 0) state.expose = state.expose.filter((row) => row !== grant)
      saveState(state)
      return { exposed: left, revoked: revoke }
    },
  }), gate))

  ctx.effect(() => ctx.tools.register(toolDef({
    name: 'swarm_remove_contact',
    description: '把某个人从通讯录里删掉，双向的：你这边不再有他，他那边也不再有你。父子、同级这类默认就在通讯录里的条目照样删得掉。'
      + '删掉之后你不能再把他转交给别人；想再联系上，只能等谁重新把他交到你手里。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['agent'],
      properties: {
        agent: { type: 'string', description: '要删掉的联系人：id 或角色名。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'removed'],
        properties: { id: { type: 'string' }, removed: { type: 'boolean' } },
      },
      render: (_args, value) => [{ type: 'text', text: `removed ${value.id} from your address book` }],
    },
    isConcurrencySafe: () => false,
    execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('swarm_remove_contact requires a calling agent')
      const state = guard(ctx, rootIdOf(agent)).state
      const target = resolveTarget(state, args.agent)
      if (target === undefined) throw new Error(`no agent matches ${JSON.stringify(args.agent)}`)
      if (keyOf(target.id) === keyOf(agent.id)) throw new Error('an agent cannot remove itself from its own address book')
      // Membership is checked against the book as it stands, not against the
      // tree: a sibling or a transferred member can be in it, and a name that is
      // not there has nothing to delete — saying so beats a silent no-op.
      const mine = keyOf(agent.id)
      const book = addressBook(state, agent.id)
      const present = [...book.keys()].some((key) => keyOf(key) === keyOf(target.id))
      if (!present) throw new Error(`${target.id} is not in your address book`)
      const cut = state.cut !== null && typeof state.cut === 'object' && !Array.isArray(state.cut) ? state.cut : (state.cut = {})
      const mineList = new Set(Array.isArray(cut[mine]) ? cut[mine] : [])
      mineList.add(keyOf(target.id))
      cut[mine] = [...mineList]
      // Both ways: the other book loses the caller too. The human is the
      // operator and their book is the whole roster, so there is no entry to
      // take off that side — the caller's own book is where the removal shows.
      if (keyOf(target.id) !== HUMAN_ID) {
        const theirKey = keyOf(target.id)
        const theirList = new Set(Array.isArray(cut[theirKey]) ? cut[theirKey] : [])
        theirList.add(mine)
        cut[theirKey] = [...theirList]
      }
      saveState(state)
      return { id: target.id, removed: true }
    },
  }), gate))

  /* ownership ------------------------------------------------------------- */
  ctx.effect(() => ctx.tools.register(toolDef({
    name: 'swarm_transfer',
    description: '把你的某个下级移到别的智能体名下。它保留自己的子女，只有父节点变。任何祖先都能转移，两边通讯录同步更新。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['agent', 'to'],
      properties: {
        agent: { type: 'string', description: '要移动的节点：id 或角色名。'},
        to: { type: 'string', description: '它的新上级：id、角色名，或 "human"。'},
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'parentId'],
        properties: { id: { type: 'string' }, parentId: { type: 'string' } },
      },
      render: (_args, value) => [{ type: 'text', text: `${value.id} now belongs to ${value.parentId}` }],
    },
    isConcurrencySafe: () => false,
    execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('swarm_transfer requires a calling agent')
      const state = guard(ctx, rootIdOf(agent)).state
      const node = resolveTarget(state, args.agent)
      if (node === undefined) throw new Error(`no agent matches ${JSON.stringify(args.agent)}`)
      const next = resolveTarget(state, args.to)
      if (next === undefined) throw new Error(`no agent matches ${JSON.stringify(args.to)}`)
      if (node.id === HUMAN_ID) throw new Error('the human is the root and cannot be moved')
      if (node.id === next.id) throw new Error('an agent cannot belong to itself')
      if (!isAncestor(state, agent.id, node.id)) {
        throw new Error(`only an ancestor can move ${node.id}; you are not above it`)
      }
      if (next.id !== HUMAN_ID && (next.id === node.id || isAncestor(state, node.id, next.id))) {
        throw new Error(`moving ${node.id} under ${next.id} would make a cycle`)
      }
      const row = agentById(state, node.id)
      const previousParentId = row.parentId
      row.parentId = next.id
      // Keep a direct line so both sides can still answer each other.
      directGroup(state, next.id, node.id)
      saveState(state)
      return { id: node.id, parentId: next.id, previousParentId }
    },
  }), gate))

  ctx.effect(() => ctx.tools.register(toolDef({
    name: 'swarm_remove',
    description: '把成员从板子上移除，只有它的直接上级能这么做。除非 subtree 为 true，否则必须是叶子；路径上不能有正在运行的成员，也不能移除自己。它背后的对话不删，只是这个成员不再可寻址。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['agent'],
      properties: {
        agent: { type: 'string', description: '要移除的节点：id 或角色名。'},
        subtree: {
          type: 'boolean',
          description: '连它底下的一切一起移除。不给这个，还有子节点的会被拒绝。',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'removed'],
        properties: {
          id: { type: 'string' },
          removed: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.removed.length === 1
          ? `removed ${value.removed[0]}`
          : `removed ${value.removed.length} members: ${value.removed.join(', ')}`,
      }],
    },
    isConcurrencySafe: () => false,
    execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('swarm_remove requires a calling agent')
      const state = guard(ctx, rootIdOf(agent)).state
      const node = resolveTarget(state, args.agent)
      if (node === undefined) throw new Error(`no agent matches ${JSON.stringify(args.agent)}`)
      if (node.id === HUMAN_ID) throw new Error('the human is the root and cannot be removed')
      if (node.id === agent.id) throw new Error('an agent cannot remove itself')
      // Direct parent only. An ancestor three levels up sees a name, not the work
      // under it; letting it delete that subtree removes things it cannot see. The
      // parent is the one that knows what it is throwing away.
      const targetRow = state.agents.find((row) => keyOf(row.id) === keyOf(node.id))
      if (keyOf(targetRow?.parentId ?? '') !== keyOf(agent.id)) {
        throw new Error(`only ${node.id}'s parent can remove it; you are not its parent`)
      }
      // Everything under `node`, breadth first. One list either way — the difference
      // between a leaf and a subtree is only whether `subtree` was asked for.
      const doomed = [node.id]
      for (let i = 0; i < doomed.length; i += 1) {
        for (const row of state.agents) {
          if (row.parentId === doomed[i] && !doomed.includes(row.id)) doomed.push(row.id)
        }
      }
      if (doomed.length > 1 && args.subtree !== true) {
        const rest = doomed.slice(1).map((id) => nameOf(state, id))
        throw new Error(`${node.id} still has ${doomed.length - 1} member(s) under it (${rest.join(', ')}). `
          + 'Pass subtree: true to remove them too, or move them out first with swarm_transfer.')
      }
      // A running member keeps writing to the board it just left. Refuse instead
      // of racing it: the operator can interrupt that conversation and retry.
      for (const id of doomed) {
        const live = ctx.agents.get(id)
        if (live !== undefined && live.status === 'running') {
          throw new Error(`${nameOf(state, id)} is running right now; interrupt it before removing`)
        }
      }
      const gone = new Set(doomed.map((id) => keyOf(id)))
      const dead = (id) => gone.has(keyOf(id))
      const removed = doomed.map((id) => nameOf(state, id))
      state.agents = state.agents.filter((row) => !dead(row.id))
      state.sessions = Array.isArray(state.sessions)
        ? state.sessions.filter((row) => !dead(row.id))
        : state.sessions
      for (const id of doomed) {
        delete state.positions[id]
        delete state.poseRev?.[id]
        delete state.pings[id]
        clearUnread(state, id)
      }
      if (state.wakes !== undefined) {
        for (const key of Object.keys(state.wakes)) {
          if (doomed.some((id) => key.includes(id) || key.includes(keyOf(id)))) delete state.wakes[key]
        }
      }
      if (Array.isArray(state.expose)) {
        state.expose = state.expose.filter((grant) => !dead(grant?.byId) && !dead(grant?.toId))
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
      if (Array.isArray(state.pending)) {
        state.pending = state.pending.filter((row) => !dead(row?.to) && !dropped.has(String(row?.groupId)))
      }
      saveState(state)
      return { id: node.id, removed, groups: dropped.size }
    },
  }), gate))

  ctx.effect(() => ctx.tools.register(toolDef({
    name: 'swarm_list_groups',
    description: '你所属的每个群，以及每个群里有哪些成员。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: {} },
      render: (_args, value) => [{
        type: 'text',
        text: value.groups.map((g) => `${g.id} ${g.name} · ${g.members.map((m) => m.role).join(', ')}`).join('\n') || 'no groups',
      }],
    },
    isConcurrencySafe: () => true,
    execute(_args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('swarm_list_groups requires a calling agent')
      const state = guard(ctx, rootIdOf(agent)).state
      return {
        groups: groupsOf(state, agent.id).map((group) => ({
          id: group.id,
          name: group.name,
          members: group.memberIds.map((id) => ({ id, role: nameOf(state, id) })),
        })),
      }
    },
  }), gate))

  ctx.effect(() => ctx.tools.register(toolDef({
    name: 'swarm_create_group',
    description: '一次开一个多人群。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['memberIds'],
      properties: {
        memberIds: { type: 'array', items: { type: 'string' }, description: 'id 或角色名。'},
        name: { type: 'string', description: '显示名。'},
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['groupId'],
        properties: { groupId: { type: 'string' } },
      },
      render: (_args, value) => [{ type: 'text', text: `group ${value.groupId}` }],
    },
    isConcurrencySafe: () => false,
    execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('swarm_create_group requires a calling agent')
      const state = guard(ctx, rootIdOf(agent)).state
      const ids = new Set([agent.id])
      for (const raw of args.memberIds) {
        const target = resolveTarget(state, raw)
        if (target === undefined) throw new Error(`no agent matches ${JSON.stringify(raw)}`)
        ids.add(target.id)
      }
      const group = {
        id: nextId(state, 'g'),
        name: args.name ?? [...ids].map((id) => nameOf(state, id)).join(' · '),
        named: args.name !== undefined,
        memberIds: [...ids],
        createdAt: Date.now(),
      }
      state.groups.push(group)
      saveState(state)
      return { groupId: group.id }
    },
  }), gate))

  ctx.effect(() => ctx.tools.register(toolDef({
    name: 'swarm_leave_group',
    description: '单方面退出一个群：不用别人同意，也不用谁点头。退出后你不再是这个群的成员，收不到它的消息，也看不到它；'
      + '只剩不到两个人的群会随之解散。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['group'],
      properties: {
        group: { type: 'string', description: '群 id。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['groupId', 'left', 'dissolved'],
        properties: {
          groupId: { type: 'string' },
          left: { type: 'boolean' },
          dissolved: { type: 'boolean' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.dissolved ? `left ${value.groupId} · the group dissolved` : `left ${value.groupId}`,
      }],
    },
    isConcurrencySafe: () => false,
    execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('swarm_leave_group requires a calling agent')
      const state = guard(ctx, rootIdOf(agent)).state
      const group = state.groups.find((row) => row.id === args.group)
      if (group === undefined) throw new Error(`no group ${JSON.stringify(args.group)}`)
      const mine = keyOf(agent.id)
      if (!group.memberIds.some((member) => keyOf(member) === mine)) {
        throw new Error(`you are not a member of ${group.id}`)
      }
      group.memberIds = group.memberIds.filter((member) => keyOf(member) !== mine)
      // A room of one is nobody's room: the same rule that drops a group when
      // its last other member is removed applies to the member who walks out.
      const dissolved = group.memberIds.length < 2
      if (dissolved) {
        state.groups = state.groups.filter((row) => row.id !== group.id)
        if (state.unread !== null && typeof state.unread === 'object') delete state.unread[group.id]
        if (Array.isArray(state.pending)) {
          state.pending = state.pending.filter((row) => String(row?.groupId) !== group.id)
        }
      } else {
        const row = state.unread?.[group.id]
        if (row !== null && typeof row === 'object') delete row[mine]
        if (Array.isArray(state.pending)) {
          state.pending = state.pending.filter((row) => !(String(row?.groupId) === group.id && keyOf(row?.to) === mine))
        }
      }
      // A tag that named this group is spent: the reply is written after the
      // tool call returns, and by then this member is no longer in the room.
      const tagKey = keyOf(agent.id)
      const tag = state.tagPending?.[tagKey]
      if (tag !== undefined && Array.isArray(tag.groups)) {
        tag.groups = tag.groups.filter((id) => id !== group.id)
        if (tag.groups.length === 0) delete state.tagPending[tagKey]
      }
      saveState(state)
      return { groupId: group.id, left: true, dissolved }
    },
  }), gate))

  ctx.effect(() => ctx.tools.register(toolDef({
    name: 'swarm_tag',
    description: '给这一轮的回复打群聊标签。这一轮结束时会自动把回复送进这些群并唤醒群里的其他成员，'
      + '不需要另外发消息；没打标签的回合不会被投递。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['groups'],
      properties: {
        groups: {
          type: 'array',
          items: { type: 'string' },
          description: '群 id；一条回复可以打多个。',
        },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: {} },
      render: (_args, value) => [{
        type: 'text',
        text: `tagged for ${value.groups.join(', ')}`,
      }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('swarm_tag requires a calling agent')
      const sessionId = rootIdOf(agent)
      const state = loadState(sessionId)
      // `text()` is a `const` defined further into `apply`; this tool can run
      // before it exists, so coerce here rather than reach for it.
      const wanted = (Array.isArray(args.groups) ? args.groups : [])
        .map((id) => (typeof id === 'string' ? id.trim() : ''))
        .filter((id) => id !== '')
      if (wanted.length === 0) throw new Error('swarm_tag needs at least one group')
      const mine = new Set(groupsOf(state, agent.id).map((group) => group.id))
      for (const id of wanted) {
        if (!mine.has(id)) throw new Error(`you are not a member of ${id}`)
      }
      // Intent only. The turn does not exist yet — a tool call always lands
      // before the reply it is about — so this is resolved at `turn/end`.
      // A board written before tags existed has no map at all.
      state.tagPending = state.tagPending ?? {}
      // A second call in the same turn adds to the tag instead of replacing it.
      // Naming two groups in one call and naming them in two calls is the same
      // intent; assigning here used to let the later call silently drop the
      // earlier one, which read from outside as "one message takes one tag".
      const tagKey = keyOf(agent.id)
      const prior = state.tagPending[tagKey]
      const merged = [...new Set([...(Array.isArray(prior?.groups) ? prior.groups : []), ...wanted])]
      state.tagPending[tagKey] = { groups: merged, at: prior?.at ?? Date.now() }
      saveState(state)
      return { groups: merged, pending: true }
    },
  }), gate))

  ctx.effect(() => ctx.tools.register(toolDef({
    name: 'delay1',
    description: '把想说的下一段话推迟到下一轮再说。调用后这一轮结束，系统会自动开一轮，'
      + '并把 description 当作那一轮要做的事交给它。一次调用只排一轮；'
      + '要连发多条互不相同的回复，就每轮各调一次。'
      + '下一轮的回复如果要进群，仍要在那一轮自己调用 swarm_tag —— 标签不会跟着延迟继承。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['description'],
      properties: {
        description: {
          type: 'string',
          description: '下一轮要做什么 —— 写给下一轮的自己看，比如「用一句话回应刚才的打岔，不要重复上一轮的内容」。',
        },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: {} },
      render: (_args, value) => [{
        type: 'text',
        text: value?.scheduled === true ? `下一轮已排好（goal ${value.goalId}）` : '未能排下一轮',
      }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('delay1 requires a calling agent')
      const description = typeof args.description === 'string' ? args.description.trim() : ''
      if (description === '') throw new Error('delay1 needs a description')
      // The goal domain is the host's own "act again" mechanism: one objective,
      // an automatic continuation round, and a hard cap. A one-round goal is
      // exactly "say one more thing after this turn", so nothing here invents a
      // second scheduler. `maxGoalRounds: 1` is what keeps it to that: the goal
      // cannot quietly turn a request for one more reply into an endless agent.
      const goals = goalServiceOf(ctx)
      if (goals === undefined || typeof goals.create !== 'function') {
        throw new Error('delay1 needs the host goal service, which this build does not expose')
      }
      const current = typeof goals.get === 'function' ? goals.get(agent) : undefined
      if (current !== undefined && current !== null && typeof current.phase === 'string' && current.phase !== 'complete') {
        // Replacing a live goal would silently redirect whatever the session is
        // already working toward; saying so lets the caller finish or clear it.
        throw new Error(`a goal is already ${current.phase}; finish or clear it before scheduling another round`)
      }
      const goal = goals.create(agent, { objective: description, maxGoalRounds: 1 })
      return {
        scheduled: true,
        goalId: String(goal?.id ?? ''),
        phase: String(goal?.phase ?? ''),
        objective: description,
      }
    },
  }), gate))

}

/**
 * The host's goal domain, or `undefined` when this build has none.
 *
 * Accessing an undeclared service on a Cordis context can throw rather than
 * answer `undefined`, and `delay1` must fail with its own sentence instead of
 * a stack trace from a property read.
 */
function goalServiceOf(ctx) {
  try {
    const direct = ctx.goals
    if (direct !== undefined && direct !== null) return direct
  } catch { /* not declared on this context */ }
  try {
    return typeof ctx.get === 'function' ? ctx.get('goals') : undefined
  } catch {
    return undefined
  }
}

function resolveTarget(state, raw) {
  if (raw === HUMAN_ID) return { id: HUMAN_ID }
  const byId = agentById(state, raw)
  if (byId !== undefined) return { id: byId.id }
  const byRole = state.agents.find((agent) => agent.role === raw)
  if (byRole !== undefined) return { id: byRole.id }
  return undefined
}

/**
 * The route a caller asked a member to run on.
 *
 * Returns nothing when no part of a route was named — that is how a caller says
 * "inherit whatever I am running on", and the host fills a child's options from
 * the parent's live selection, so an undefined answer here leaves the behaviour
 * that existed before this option did.
 *
 * `model` may carry the whole route, `commandcode/deepseek/deepseek-v4.1-flash`,
 * because that is exactly how the operator's own model picker prints a model and
 * how `list_subagent_models` reports one. An explicit `provider` wins and leaves
 * `model` alone, so a bare id from the catalog still works.
 *
 * The split takes the **first** slash: model ids of their own contain slashes
 * (`deepseek/deepseek-v4.1-flash`), which is why this cannot be handed to the
 * host unresolved.
 */
function selectionOf(args) {
  const provider = typeof args.provider === 'string' ? args.provider.trim() : ''
  const rawModel = typeof args.model === 'string' ? args.model.trim() : ''
  const effort = typeof args.reasoningEffort === 'string' ? args.reasoningEffort.trim() : ''
  if (provider === '' && rawModel === '' && effort === '') return undefined
  if (provider !== '' && rawModel === '') {
    throw new Error(`provider "${provider}" came without a model; both are needed to pin a route`)
  }
  const tail = effort === '' ? {} : { reasoningEffort: effort }
  // An effort on its own is a complete answer for a *new* child: the host fills
  // provider and model from the parent, then keeps the effort because neither of
  // them moved. It is not one for an existing child, whose recorded route has to
  // be restated in full — `swarm_set_model` requires `model` for that reason.
  if (rawModel === '') return { ...tail }
  if (provider !== '') return { provider, model: rawModel, ...tail }
  const cut = rawModel.indexOf('/')
  if (cut <= 0 || cut === rawModel.length - 1) {
    throw new Error(`"${rawModel}" names no provider; write it as provider/model, or pass provider separately`)
  }
  return { provider: rawModel.slice(0, cut), model: rawModel.slice(cut + 1), ...tail }
}

/* ------------------------------------------------------------------- http -- */

function sendJson(res, status, value, extra = null) {
  const body = JSON.stringify(value)
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
  }
  if (extra !== null && typeof extra === 'object') Object.assign(headers, extra)
  res.writeHead(status, headers)
  res.end(body)
}

/**
 * The board's entity tag, in the shape HTTP conditional requests expect.
 * Clients keep the last one they saw and send it back as `if-none-match`
 * (skip an unchanged read) or `if-match` (refuse to overwrite somebody else).
 *
 * The tag covers **more than the board**. `rev` only moves when something is
 * written to the file, but a member starting or finishing a turn writes
 * nothing — it just changes `agent.status`. A tag built from `rev` alone
 * therefore answered 304 to a poll carrying a stale occupancy: nodes kept
 * showing IDLE while the agent was mid-turn, or BUSY after it had settled,
 * until some unrelated message happened to move the board. Both halves are in
 * the tag so "unchanged" means the whole painted body, not just the document.
 */
function etagOf(ctx, state) {
  const rev = Number.isFinite(state?.rev) ? state.rev : 0
  return `"swarm-${rev}-${shortHash(statusDigest(ctx, state))}"`
}

/**
 * What a member is actually doing, as opposed to what the runtime reports.
 *
 * `agent.status` is a two-state projection of `phase.kind`: `"running"` for
 * anything that is not idle or maintenance, `"idle"` otherwise. There is no
 * third value, and the code that sets the phase never introduces one — so a
 * turn that failed (`throwError` emits `agent/error`, the phase drops back to
 * idle) is indistinguishable from a member that simply finished, and a run
 * parked on a question looks exactly like a run that is thinking.
 *
 * Both of those are states a person needs to see, and the only place they
 * survive is the session log: `turn/end` carries the reason, and a `tool/call`
 * with no `tool/result` after it is a turn still sitting on that call.
 */
const WAITING_TOOLS = new Set(['ask_user_question', 'exit_plan_mode'])
// A blocking call of any other kind is still "not making progress", which is
// what the waiting ring is for. Names only — a tool that sleeps is a tool.
const WAITING_NAME = /(^|_)(sleep|pause|wait|await)($|_)/i
// …but the tool that actually slept is not called `sleep`. A member told to
// "wait eight seconds" runs the shell tool with `Start-Sleep` in the command,
// so the name is `pwsh` and the sleep is invisible to a name test. The
// arguments are the only place it shows up.
//
// The trailing token is what keeps a *mention* out: a command that merely
// greps for `Start-Sleep` has a quote there, not an argument.
const WAITING_ARGS = /start-sleep\s+-?\w|\bsleep\s+\d|timeout\s+\/t\s+\d/i
// Read at call time from `runtime.settings`; these are the fallbacks the
// config loader ships with.
const TAIL_EVENTS = () => runtime.settings.tailEvents
// How many events one incremental re-read may replay before it gives up and
// takes the tail again. Streaming a long answer appends an event per token, and
// a pane polls while that happens; without a cap the replay is the loop.
const REPLAY_CAP = () => runtime.settings.replayCap
const runStateMemo = new Map()

/** The last `span` session events, or null when the session cannot be read. */
/**
 * `session.seq` is the **next** index, not the last one: `eventAt(seq)` answers
 * `undefined` until the next event lands. Reading `seq - span .. seq` therefore
 * always ended on an index that had not been written yet, and the cursor was
 * left pointing past it — one event per poll silently consumed. When that event
 * was the `tool/result` that closed a parked call, the node sat on WAITING until
 * the turn ended. Everything below treats `seq - 1` as the last real index.
 */
function readTail(agent, span = TAIL_EVENTS()) {
  const session = agent?.session
  const seq = session?.seq
  if (typeof seq !== 'number' || typeof session.eventAt !== 'function') return null
  const rows = []
  for (let index = Math.max(0, seq - span); index <= seq - 1; index += 1) {
    try {
      const event = session.eventAt(index)
      if (event !== undefined && event !== null) rows.push(event)
    } catch {
      // The window is a guess, not a contract: an index past the end throws
      // and that is the normal way to discover the log is shorter than span.
    }
  }
  return rows
}

/** Events in `from..to`, inclusive, skipping anything past the end.
 *
 * Returns the last index it actually managed to read as well as the rows. The
 * caller used to advance its cursor to `to` no matter what — so one unreadable
 * index silently consumed everything after it, forever. A `tool/result` landing
 * in that gap meant the call it answered stayed "open" and the node sat on
 * WAITING after the turn had moved on. */
function readRange(agent, from, to) {
  const session = agent?.session
  if (typeof session?.eventAt !== 'function') return { rows: [], last: from - 1 }
  const rows = []
  let last = from - 1
  for (let index = from; index <= to; index += 1) {
    try {
      const event = session.eventAt(index)
      // `undefined` is "not written yet", not an empty event: stop here so the
      // next poll retries this index instead of stepping over it.
      if (event === undefined || event === null) break
      rows.push(event)
      last = index
    } catch {
      break
    }
  }
  return { rows, last }
}

/** Does this call look like one that parks the turn? */
function parkedCall(call) {
  if (WAITING_TOOLS.has(call.name) || WAITING_NAME.test(call.name)) return true
  return call.args !== '' && WAITING_ARGS.test(call.args)
}

/**
 * Fold events into a `{ outcome, open }` accumulator.
 *
 * `open` is keyed by call id, because two tools can be in flight at once and a
 * result for one of them says nothing about the other. The old version kept a
 * single `parked` name and cleared it on *any* result, which was wrong in both
 * directions: it forgot a park as soon as a sibling call returned, and it
 * recorded the name of a call that had already finished.
 */
function foldEvents(into, rows) {
  for (const event of rows) {
    const type = event?.type
    if (type === 'turn/start' || type === 'user/message') {
      into.outcome = 'idle'
      into.open.clear()
    } else if (type === 'turn/end') {
      into.outcome = event?.data?.reason?.kind === 'error' ? 'error' : 'idle'
      into.open.clear()
    } else if (type === 'tool/call') {
      const data = event?.data ?? {}
      // `toolName` was the guess; the log carries `name`. It never matched, so
      // nothing ever showed WAITING — not even the ask_user_question case.
      const id = String(data.callId ?? `${data.turn ?? 0}:${data.step ?? 0}`)
      into.open.set(id, {
        name: String(data.name ?? ''),
        args: String(data.arguments ?? ''),
      })
    } else if (type === 'tool/result') {
      const data = event?.data ?? {}
      // The id is not always at the top. The in-memory event carries
      // `data.message.toolCallId`, the persisted log also copies it up one
      // level, and a tool message carries it again inside `source`. Reading
      // only the top level left every result unmatched, so nothing ever
      // cleared a park — the node sat on WAITING until the turn ended.
      const id = String(
        data.toolCallId ?? data.message?.toolCallId ?? data.message?.source?.callId ?? '',
      )
      if (id !== '' && into.open.has(id)) {
        into.open.delete(id)
      } else if (into.open.size > 0) {
        // A result we cannot name still closes something: within one session
        // the log is ordered, so the oldest outstanding call is the one that
        // returned. Without this a shape change leaks a park forever.
        const oldest = into.open.keys().next()
        if (!oldest.done) into.open.delete(oldest.value)
      }
    }
  }
  return into
}

/** Turn the accumulator plus the agent's own status into one of five states. */
function stateFrom(accumulator, agent) {
  if (agent.status === 'running') {
    for (const call of accumulator.open.values()) {
      if (parkedCall(call)) return 'waiting'
    }
    return 'running'
  }
  return accumulator.outcome === 'error' ? 'error' : 'idle'
}

/**
 * `waiting | running | error | idle | asleep`, read off the turn tail.
 *
 * Incremental: the accumulator is kept per agent and only the events appended
 * since the last look are folded in. A full re-scan per token would cost
 * `TAIL_EVENTS` reads for every agent on every streamed frame.
 */
function runState(agent) {
  if (agent === undefined) return 'asleep'
  const session = agent?.session
  const seq = session?.seq
  if (typeof seq !== 'number' || typeof session?.eventAt !== 'function') {
    return agent.status === 'running' ? 'running' : 'idle'
  }
  let memo = runStateMemo.get(agent.id)
  // `seq - 1` is the last index that exists; `seq` itself is where the next
  // event will go, and reading there is what used to burn an event per poll.
  const head = seq - 1
  // A log that moved backwards is a different log: rebuild rather than replay.
  if (memo === undefined || typeof memo.seq !== 'number' || memo.seq > head || head - memo.seq > REPLAY_CAP()) {
    const into = { outcome: 'idle', open: new Map() }
    const rows = readTail(agent, TAIL_EVENTS())
    foldEvents(into, rows ?? [])
    memo = { ...into, seq: head }
    runStateMemo.set(agent.id, memo)
  } else if (memo.seq < head) {
    const { rows, last } = readRange(agent, memo.seq + 1, head)
    foldEvents(memo, rows)
    // `last`, not `head`: an index that could not be read yet must be retried,
    // not skipped past. Nothing read at all leaves the cursor where it was.
    if (last >= memo.seq) memo.seq = last
  }
  return stateFrom(memo, agent)
}

/**
 * A compact picture of who is in a turn right now.
 *
 * Cheap on purpose: this runs on every conditional request, so it must not
 * build the view. One letter per member is enough to notice a transition —
 * but it has to be the *derived* state, not `agent.status`, or a node entering
 * or leaving `waiting` would leave the fingerprint untouched and the panes
 * would keep their stale picture.
 */
function statusDigest(ctx, state) {
  let text = ''
  for (const row of state?.agents ?? []) {
    const agent = liveAgent(ctx, row.id)
    text += row.id
    text += agent === undefined ? '0' : runState(agent)[0]
    text += ','
  }
  // A ping is a state the client has to react to, so it belongs in the digest —
  // otherwise the dot and the sound would wait for the next poll boundary. The
  // timestamp is in here on purpose: pinging twice with the same note is a second
  // nudge, and a digest built from ids alone would call that "no change".
  for (const [agentId, ping] of Object.entries(state?.pings ?? {})) {
    text += `!${agentId}:${Number(ping?.at) || 0},`
  }
  return text
}

/** FNV-1a, base36. Not a security hash — just a compact stable fingerprint. */
function shortHash(text) {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(36)
}

function headerOf(req, name) {
  const value = req?.headers?.[name]
  return Array.isArray(value) ? value[0] : value
}

function cameraTag(state) {
  return `"cam-${Number.isFinite(state.cameraRev) ? state.cameraRev : 0}"`
}

function poseTag(state, id) {
  const map = state.poseRev ?? {}
  return `"pos-${id}-${Number.isFinite(map[id]) ? map[id] : 0}"`
}

function readJson(req) {
  return new Promise((resolve) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
      } catch {
        resolve({})
      }
    })
    req.on('error', () => resolve({}))
  })
}

/** Every Session the registry still knows about, keyed by bare uuid. */
function knownSessions(ctx) {
  const set = new Set()
  try {
    const registry = ctx.get('workspaceRegistry')
    if (registry !== undefined) {
      for (const workspace of registry.list()) {
        for (const id of workspace.sessionIds) set.add(keyOf(id))
      }
    }
  } catch {
    /* an unavailable registry prunes nothing */
  }
  return set
}

/**
 * Drop conversations that no longer exist.
 *
 * A board outlives the conversations it was born in — that is the point of it
 * being a workspace file. But a conversation that was deleted should not keep
 * a node on the graph, so a top-level row whose Session is gone from the
 * registry, and which has no live agent, is removed together with everything
 * that hung off it.
 */
function prune(ctx, state) {
  const known = knownSessions(ctx)
  const gone = new Set()
  for (const row of state.sessions) {
    const top = row.parentId === undefined || row.parentId === HUMAN_ID
    if (!top) continue
    const key = keyOf(row.id)
    if (key === '' || known.has(key)) continue
    if (liveAgent(ctx, row.id) !== undefined) continue
    gone.add(key)
  }
  // A conversation that left takes its descendants with it.
  let changed = gone.size > 0
  while (changed) {
    changed = false
    for (const row of state.agents) {
      const key = keyOf(row.id)
      if (gone.has(key)) continue
      if (row.parentId !== undefined && gone.has(keyOf(row.parentId))) {
        gone.add(key)
        changed = true
      }
    }
  }
  if (gone.size === 0) return 0

  state.sessions = state.sessions.filter((row) => !gone.has(keyOf(row.id)))
  state.agents = state.agents.filter((row) => !gone.has(keyOf(row.id)))
  for (const group of state.groups) {
    group.memberIds = group.memberIds.filter((member) => member === HUMAN_ID || !gone.has(keyOf(member)))
  }
  const dead = new Set(state.groups.filter((group) => group.memberIds.length < 2).map((group) => group.id))
  state.groups = state.groups.filter((group) => !dead.has(group.id))
  pruneUnread(state, gone)
  for (const key of Object.keys(state.positions)) if (gone.has(keyOf(key))) delete state.positions[key]
  // `selection` and `tagPending` are keyed by Session too. They were left behind
  // by the first version of this prune, so a deleted conversation kept a group
  // choice and an undelivered tag on the board forever — invisible, unbounded,
  // and impossible to attribute to anything once the Session is gone.
  state.selection = state.selection ?? {}
  for (const key of Object.keys(state.selection)) if (gone.has(keyOf(key))) delete state.selection[key]
  state.tagPending = state.tagPending ?? {}
  for (const key of Object.keys(state.tagPending)) if (gone.has(keyOf(key))) delete state.tagPending[key]
  // Cuts are keyed by member and name a target; a member that left takes its
  // own list with it, and its id is dropped from every list that still names it.
  state.cut = state.cut !== null && typeof state.cut === 'object' && !Array.isArray(state.cut) ? state.cut : {}
  for (const key of Object.keys(state.cut)) {
    if (gone.has(keyOf(key))) delete state.cut[key]
    else state.cut[key] = (Array.isArray(state.cut[key]) ? state.cut[key] : []).filter((id) => !gone.has(keyOf(id)))
  }
  return gone.size
}

function isSwarmSession(ctx, sessionId) {
  try {
    const agent = liveAgent(ctx, sessionId)
    return agent !== undefined && ctx.agentPresets.presetForSession(agent.session) === SWARM_PRESET
  } catch {
    return false
  }
}

/** A subagent joins through the spawn that made it, never by opening the pane. */
function isSubagentSession(ctx, sessionId) {
  try {
    return liveAgent(ctx, sessionId)?.session?.header?.origin === 'subagent'
  } catch {
    return false
  }
}

/**
 * The roster decides what the board opens for.
 *
 * A conversation on the roster sees the graph; anything else - another
 * workspace's session, a plain non-swarm session, a stranger - gets
 * `allowed: false` and no data at all.
 */
function guard(ctx, sessionId) {
  const state = loadState(sessionId)
  // Reading the board is the only moment we learn which ids are ours, so it is
  // also the moment to re-check the members that are already running. Cheap: the
  // resident map holds one entry per live member. Without this, a member resumed
  // before the watcher armed would keep its switch on until something happened to
  // send it a message.
  try {
    noteMembers(state)
    sweepResidents(ctx)
  } catch {
    // The bookkeeping must never take a request down with it.
  }
  if (isMember(state, sessionId)) return { state, allowed: true }  // A conversation the board already lists - including a subagent whose own
  // workspace lookup fails because it is asleep - still gets its view. The board
  // that answers here is the adopted one from `boards()`, so a write made
  // through this view lands in the same document every other pane reads.
  //
  // The fallback board is not a workspace board, so a miss here would have this
  // Session adopt an empty document of its own and keep it forever: `isMember`
  // would be true from then on and the graph would never agree with its parent
  // again. A wrong "no" is far more expensive than a rescan, so the cached
  // sweep is bypassed whenever we are about to fall back.
  const detached = typeof state.workspaceId === 'string' && state.workspaceId === ''
  for (const board of boards(ctx, detached).values()) {
    if (board.agents?.some((row) => keyOf(row.id) === keyOf(sessionId))) {
      return { state: board, allowed: true }
    }
  }
  // A swarm conversation boards itself on birth; its subagents join via spawn.
  if (isSwarmSession(ctx, sessionId)) {
    // A member born inside the swarm may poll before its creator has written the
    // roster row. Inheriting the row's parent keeps it under whoever actually
    // made it instead of handing every newcomer to the human.
    const knownRow = state.agents.find((row) => keyOf(row.id) === keyOf(sessionId))
    join(state, sessionId, { role: isSubagentSession(ctx, sessionId) ? 'member' : 'lead', parentId: knownRow?.parentId ?? HUMAN_ID })
    // join() only touches memory now, and this path is the one place that is
    // nothing BUT a join: without the write the conversation would re-board
    // itself on every poll and never appear on disk.
    saveState(state)
    return { state, allowed: true }
  }
  return { state, allowed: false }
}

let boardsCache = { at: 0, value: new Map() }

function boards(ctx, fresh = false) {
  // Reading every board off disk on each poll is the one expensive step in a
  // request, so the sweep is shared for a second. Board writes go through
  // `loadState`, which keeps its own per-workspace cache, so a stale sweep can
  // only miss a brand-new board for that second.
  if (fresh !== true && Date.now() - boardsCache.at < 1000) return boardsCache.value
  // A caller that is about to fall back to a detached board cannot afford to
  // trust the shared sweep: a board created since the last scan would be missed,
  // and the Session would adopt a document of its own for good.
  if (fresh === true) boardsCache = { at: 0, value: new Map() }
  // Every board on disk, loaded once per call. Four workspaces, one read each.
  // Each one is adopted, never handed out as raw JSON: the returned object has
  // to be the same one the rest of the module writes through.
  const found = new Map()
  const adopt = (file) => {
    const board = readBoardFile(file)
    if (board === null || typeof board.workspaceId !== 'string') return
    found.set(board.workspaceId, adoptBoard(board, file))
  }
  // One board per workspace, and only workspaces are enumerated. The old
  // `~/.dsh/swarm/workspace-*.json` fallbacks used to be scanned here as well;
  // they are no longer written (a Session that cannot name its workspace gets a
  // memory-only board), so scanning them would only resurrect files this plugin
  // is trying to stop leaving behind.
  try {
    for (const workspace of ctx.get('workspaceRegistry')?.list?.() ?? []) {
      adopt(path.join(String(workspace.path), '.dsh', 'swarm', 'board.json'))
    }
  } catch {
    /* an unreadable registry simply yields no extra boards */
  }
  boardsCache = { at: Date.now(), value: found }
  return found
}

function readBoardFile(file) {
  try {
    const board = JSON.parse(fs.readFileSync(file, 'utf8'))
    return board !== null && typeof board === 'object' ? board : null
  } catch {
    return null
  }
}

function viewState(ctx, state, sessionId) {
  return {
    ok: true,
    allowed: true,
    sessionId: keyOf(sessionId),
    workspaceId: state.workspaceId,
    rev: Number.isFinite(state.rev) ? state.rev : 0,
    swarmMode: true,
    human: state.human,
    positions: state.positions ?? {},
    // Who is asking for attention, and about what. The client draws a dot and
    // sounds it once per `at`, so the timestamp is part of the payload, not
    // bookkeeping.
    pings: state.pings ?? {},
    // Named turns and the groups they were tagged into. Not sending this is why
    // the chip never drew: the client read `state.tags` off a payload that had
    // no such field, so it saw an empty list no matter what the write did.
    tags: Array.isArray(state.tags) ? state.tags : [],
    cameraTag: cameraTag(state),
    poseTags: Object.fromEntries((state.agents ?? []).map((row) => [row.id, poseTag(state, row.id)])),
    expose: state.expose ?? [],
    camera: state.camera ?? null,
    focus: state.focus ?? null,
    pending: sweepPending(ctx, state),
    agents: state.agents.map((row) => {
      const agent = liveAgent(ctx, row.id)
      return {
        ...row,
        live: agent !== undefined,
        // Four words, not two: `running` is a turn in progress, `waiting` is a
        // turn parked on something that will not finish by itself, `error` is
        // the last turn that ended badly, `idle` is nothing in flight. See
        // `runState` for why the runtime cannot tell these apart on its own.
        status: runState(agent),
      }
    }),
    groups: state.groups.map((group) => {
      const members = group.memberIds.map((id) => ({ id, role: nameOf(state, id) }))
      const others = members.filter((member) => member.id !== HUMAN_ID)
      return {
        ...group,
        // A two-person line is titled by the other party, the way a chat app
        // names a conversation; anything wider keeps its own name.
        label: group.named === true
          ? group.name
          : others.length === 1
            ? others[0].role
            : group.name,
        unread: unreadFor(state, HUMAN_ID, group.id),
        members,
      }
    }),
  }
}

function emptyView(sessionId, workspaceId) {
  return {
    ok: true,
    allowed: false,
    sessionId: keyOf(sessionId),
    workspaceId,
    swarmMode: false,
    human: { id: HUMAN_ID, role: 'human', name: 'You' },
    positions: {},
    camera: null,
    agents: [],
    groups: [],
  }
}

function registerApi(ctx) {
  const route = (suffix, handler) => {
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: `${API_PREFIX}${suffix}`,
      auth: 'anonymous',
      handler: async (req, res) => {
        try {
          await handler(req, res)
        } catch (error) {
          // An async rejection that escapes here takes the host process down.
          if (!res.headersSent) sendJson(res, 200, { ok: false, error: String(error?.message ?? error) })
          else res.end()
        }
      },
    }))
  }

  const text = (value) => String(value ?? '')

  // Diagnostic ring: the pane has no console we can read, so the interesting
  // decisions are reported to the Host and inspected from there.
  const trace = []
  route('/log', async (req, res) => {
    if (String(req.method ?? 'GET').toUpperCase() === 'POST') {
      const body = await readJson(req)
      trace.push({ ...body, at: Date.now() })
      if (trace.length > 200) trace.shift()
      return sendJson(res, 200, { ok: true })
    }
    sendJson(res, 200, { ok: true, trace: trace.slice(-80) })
  })

  /**
   * What the plugin can actually see on the subagent service.
   *
   * Written because "the field was not written" and "the field was written to
   * the wrong object" look identical from the outside, and the only way to tell
   * them apart is to look at the object the host itself will read at settle
   * time. Everything here is read-only.
   */
  route('/diag', async (req, res) => {
    const service = ctx.subagents
    const describe = (value) => {
      if (value === undefined) return 'undefined'
      if (value === null) return 'null'
      return value.constructor?.name ?? typeof value
    }
    let resident = null
    let residentVia = 'none'
    try {
      resident = residentMapOf(ctx)
      if (service?.resident === resident && resident !== null) residentVia = 'service.resident'
      else if (service?.manager?.resident === resident) residentVia = 'service.manager.resident'
      else if (resident !== null) residentVia = 'service.requireManager().resident'
    } catch (error) {
      residentVia = `threw: ${String(error?.message ?? error)}`
    }
    const activations = []
    if (resident !== null) {
      for (const [key, value] of resident) {
        activations.push({
          key,
          childId: value?.childId,          kind: value?.kind,
          delivery: value?.delivery,
          accepted: value?.accepted,
          closing: value?.closing !== undefined,
          ancestors: Array.isArray(value?.ancestors) ? value.ancestors.length : null,
        })
      }
    }
    sendJson(res, 200, {
      ok: true,
      service: describe(service),
      hasManager: service?.manager !== undefined,
      hasRequireManager: typeof service?.requireManager === 'function',
      residentVia,
      residentSize: resident?.size ?? null,
      watching: resident?.[WATCHED] === true,
      knownMembers: [...knownMembers],
      wakeLimit: runtime.wakeLimit,
      wakeWindowSec: runtime.settings.wakeWindowMs / 1000,
      // Preferences the client needs in order to draw correctly. Served rather
      // than persisted per browser: two people looking at the same board should
      // see the same row.
      config: { triggerRow: runtime.triggerRow },
      // Every tunable actually in force, as opposed to what a config file says.
      // When a value here disagrees with the file, the file had a typo.
      settings: { ...runtime.settings },
      // Did anything actually hear the turn ends? `ends: 0` on a session that
      // just finished a tagged turn means the listener never ran, and `misses`
      // says what a settlement gave up on when it did.
      turnWatch: {
        watched: turnWatch.watched,
        via: turnWatch.via,
        ends: turnWatch.ends,
        settlements: turnWatch.settlements,
        misses: { ...turnWatch.misses },
        // Per-member outcome of the last settlements, newest last. `via:'steer'`
        // and `delivered:true` is a wake; `delivered:false` carries the reason
        // the target was written to but not woken.
        deliveries: Array.isArray(turnWatch.deliveries) ? turnWatch.deliveries.slice(-12) : [],
      },
      activations,
      lastSilence,
      // The derived states, which are what the board actually draws. Raw
      // `agent.status` is only idle/running and cannot say "parked on a
      // question" or "the last turn failed", so this is the place to look
      // when a node shows the wrong ring.
      states: ctx.agents.list().slice(0, 12).map((agent) => ({
        id: agent.id,
        status: agent.status,
        phase: agent.phase?.kind,
        state: runState(agent),
        // What the state machine thinks is still in flight. A park that will
        // not clear shows up here as a call whose result never arrived — the
        // difference between "the ring is wrong" and "the call is still open".
        parked: [...(runStateMemo.get(agent.id)?.open?.values() ?? [])].map((call) => call.name),
        // How far the incremental cursor has got, against how far the session
        // says it has. A permanent gap between the two is a fold that never ran.
        cursor: runStateMemo.get(agent.id)?.seq ?? null,
        // Whether the newest index is readable right now. `eventAt` throwing at
        // the tail is what used to consume an event that was not there yet.
        head: (() => {
          const session = agent.session
          if (typeof session?.eventAt !== 'function') return 'no-session'
          try {
            return session.eventAt(session.seq - 1)?.type ?? 'undefined'
          } catch {
            return 'throws'
          }
        })(),
        seq: agent.session?.seq,
      })),
      // The last dozen tool events as the state machine sees them. Matching a
      // result to its call is the whole mechanism, so when a park will not
      // clear this says whether the result was never written or written under
      // an id we did not expect.
      toolTail: (() => {
        const first = ctx.agents.list()[0]
        const rows = readTail(first, 12)
        if (rows === null) return null
        return rows.map((event) => {
          const data = event?.data ?? {}
          return `${event?.type} ${data.callId ?? data.toolCallId ?? ''} ${data.name ?? ''}`.trim()
        })
      })(),
    })
  })

  route('/state', async (req, res) => {
    const url = new URL(req.url ?? '', 'http://localhost')
    const sessionId = text(url.searchParams.get('session') ?? '')
    const { state, allowed } = guard(ctx, sessionId)
    if (!allowed) return sendJson(res, 200, emptyView(sessionId, state.workspaceId))
    const tag = etagOf(ctx, state)
    // Conditional read: a poll that has nothing new to say costs one header
    // instead of the whole board.
    if (headerOf(req, 'if-none-match') === tag) {
      // The caller already has this revision. Holding the request open until
      // the board actually moves is what turns a 1.5s poll into a change-driven
      // one without a second transport: the panel sees another pane's write as
      // soon as it happens, and a board nobody touches costs no requests at
      // all. The ceiling keeps proxies and dead sockets from piling up.
      const wait = Number(url.searchParams.get('wait') ?? 0)
      if (!Number.isFinite(wait) || wait <= 0) {
        res.writeHead(304, { etag: tag, 'cache-control': 'no-store', 'access-control-allow-origin': '*' })
        return res.end()
      }
      const held = Math.min(25000, Math.max(0, wait))
      let settled = false
      const settle = () => {
        if (settled) return
        settled = true
        const nextTag = etagOf(ctx, state)
        if (nextTag === tag) {
          // Nothing was written: release the hold with the same 304, and the
          // client will park again. This is the "nobody moved" heartbeat.
          try {
            res.writeHead(304, { etag: nextTag, 'cache-control': 'no-store', 'access-control-allow-origin': '*' })
            res.end()
          } catch {
            /* the socket went away while we held it */
          }
          return
        }
        try {
          sendJson(res, 200, viewState(ctx, state, sessionId), { etag: nextTag })
        } catch {
          /* the socket went away while we held it */
        }
      }
      // Deferred one microtask on purpose. `wakeWaiters` runs inside `saveState`
      // — that is, on the writer's stack — and building a full board view there
      // made every write pay for every parked pane (a tagged turn wrote once per
      // text step). A microtask keeps the ordering guarantee that matters: the
      // tag is re-read from the live document when `settle` actually runs, so a
      // save that happens in between is simply the revision the caller gets.
      const release = awaitChange(state.workspaceId, held, () => {
        queueMicrotask(settle)
      })
      // The tag now covers occupancy as well as the document, but nothing wakes
      // a parked request when a member enters or leaves a turn: that is not a
      // write, so `wakeWaiters` never fires for it. Without this tick the hold
      // would sit out its full ten seconds and hand back a stale BUSY/IDLE.
      // One comparison a second is cheap and only runs while somebody is parked.
      const parked = statusDigest(ctx, state)
      const ticker = setInterval(() => {
        if (settled) {
          clearInterval(ticker)
          return
        }
        if (statusDigest(ctx, state) !== parked) release()
      }, runtime.settings.statusTickMs)
      if (typeof ticker.unref === 'function') ticker.unref()
      // A client that navigates away or closes the tab takes its hold with it;
      // leaving the timer in place would keep a dead request alive.
      res.once('close', () => {
        clearInterval(ticker)
        release()
      })
      return
    }
    sendJson(res, 200, viewState(ctx, state, sessionId), { etag: tag })
  })

  route('/camera', async (req, res) => {
    const body = await readJson(req)
    const sessionId = text(body.session ?? '')
    const { state, allowed } = guard(ctx, sessionId)
    if (!allowed) return sendJson(res, 200, { ok: false, error: 'not on the board' })
    const zoom = Number(body.zoom)
    if (Number.isFinite(zoom) && zoom > 0) {
      state.camera = {
        zoom,
        pan: {
          x: Number.isFinite(Number(body.pan?.x)) ? Number(body.pan.x) : 0,
          y: Number.isFinite(Number(body.pan?.y)) ? Number(body.pan.y) : 0,
        },
      }
      state.cameraRev = (Number.isFinite(state.cameraRev) ? state.cameraRev : 0) + 1
      saveState(state)
    }
    sendJson(res, 200, { ok: true, rev: state.rev, tag: cameraTag(state) }, { etag: cameraTag(state) })
  })

  // Clearing a ping is the client telling the board "the operator has seen this".
  // It is fire-and-forget: the dot is cosmetic, and a dropped clear only means
  // the dot survives one more refresh.
  route('/ping', async (req, res) => {
    const body = await readJson(req)
    const sessionId = text(body.session ?? '')
    const agentId = text(body.agent ?? '')
    const { state, allowed } = guard(ctx, sessionId)
    if (!allowed) return sendJson(res, 200, { ok: false, error: 'not on the board' })
    const had = state.pings?.[agentId] !== undefined
    if (had) delete state.pings[agentId]
    // Focus is the read signal: arriving at a conversation marks it seen, which
    // is why this happens even with no ping to clear.
    markSeen(state, agentId)
    saveState(state)
    sendJson(res, 200, { ok: true, cleared: had })
  })

  // The tag tool runs *inside* a turn, so it cannot know the turn id — that is
  // only named when the turn ends. The browser can read it off the transcript
  // (`data-turn-tail`), so the confirm step is a round trip: the tool records
  // intent, the client names the turn, this copies the intent into `state.tags`
  // so the chip can be drawn before the next poll.
  //
  // It does **not** clear `tagPending`. Consuming the intent belongs to
  // `settleTaggedTurn`, which runs at `turn/end` and is the only place that can
  // read the reply and wake the groups named in the tag; a client that gets
  // here first would otherwise take the delivery with it.
  route('/tag-confirm', async (req, res) => {
    const body = await readJson(req)
    const sessionId = text(body.session ?? '')
    const turnId = text(body.turn ?? '')
    const messageId = text(body.messageId ?? '')
    if (turnId === '') return sendJson(res, 200, { ok: false, error: 'turn required' })
    // Deliberately not gated on `guard`: the confirmer is whichever conversation
    // the tag was drawn in, and that is often a session the board lookup cannot
    // resolve (a subagent asleep, or the `session-` / bare-uuid spelling skew).
    // This route only copies an intent that a tool already recorded, so the worst
    // a stranger can do is confirm a tag that member really made.
    const key = keyOf(sessionId)
    let state = null
    let pending
    for (const board of stores.values()) {
      const found = board.tagPending?.[key]
      if (found !== undefined) { state = board; pending = found; break }
    }
    if (state === null || pending === undefined) {
      // The intent is gone by the time this arrives whenever the reply landed
      // first — `settleTaggedTurn` consumes it at `turn/end`, and the reader
      // only confirms once the message is on screen. The row it wrote is still
      // there, so the groups come from there: answering `moved: false` with
      // nothing was what made the chip vanish from a turn that really was
      // tagged.
      for (const board of stores.values()) {
        const row = Array.isArray(board.tags)
          ? board.tags.find((entry) => entry.turnId === turnId)
          : undefined
        if (row === undefined) continue
        // The row exists, but the id it settled on can still be empty:
        // `turn/end` reads the reply off the event snapshot, and the message may
        // not be durable there yet. The browser holds the id it rendered, so this
        // is the one place it can land — answering with only the groups was what
        // left a tagged reply permanently unchipped.
        const missing = messageId !== '' && (typeof row.messageId !== 'string' || row.messageId === '')
        if (missing) {
          row.messageId = messageId
          saveState(board)
        }
        return sendJson(res, 200, { ok: true, moved: missing, groups: row.groups })
      }
      return sendJson(res, 200, { ok: true, moved: false })
    }
    // A settled turn writes the same row; re-writing it would move `rev` for
    // nothing and hand every parked poll a fresh body identical to the last.
    // The exception is an id it could not resolve at `turn/end` — backfilling
    // one field is what lets the chip attach to a single message.
    const known = Array.isArray(state.tags) ? state.tags.find((row) => row.turnId === turnId) : undefined
    if (known !== undefined) {
      const missingId = messageId !== '' && (typeof known.messageId !== 'string' || known.messageId === '')
      if (missingId) {
        known.messageId = messageId
        saveState(state)
      }
      return sendJson(res, 200, { ok: true, moved: missingId, groups: pending.groups })
    }
    state.tags = Array.isArray(state.tags) ? state.tags.filter((row) => row.turnId !== turnId) : []
    state.tags.push({ turnId, messageId: messageId === '' ? null : messageId, groups: pending.groups, at: pending.at ?? Date.now() })
    saveState(state)
    sendJson(res, 200, { ok: true, moved: true, groups: pending.groups })
  })

  route('/prune', async (req, res) => {
    const body = await readJson(req)
    const sessionId = text(body.session ?? '')
    const { state: held, allowed } = guard(ctx, sessionId)
    if (!allowed) return sendJson(res, 200, { ok: false, error: 'not on the board' })
    // A manual refresh means "read the file again", so the in-memory copy is
    // dropped first — otherwise a board edited or cleaned by anything outside
    // this process never shows up.
    stores.delete(held.workspaceId)
    const state = loadState(sessionId)
    const removed = prune(ctx, state)
    if (removed > 0) saveState(state)
    sendJson(res, 200, { ...viewState(ctx, state, sessionId), removed })
  })

  route('/roster', async (req, res) => {
    const url = new URL(req.url ?? '', 'http://localhost')
    const sessionId = text(url.searchParams.get('session') ?? '')
    const { state, allowed } = guard(ctx, sessionId)
    sendJson(res, 200, { ok: true, allowed, workspaceId: state.workspaceId, sessions: state.sessions })
  })

  route('/ids', async (req, res) => {
    const url = new URL(req.url ?? '', 'http://localhost')
    const sessionId = text(url.searchParams.get('session') ?? '')
    const { state } = guard(ctx, sessionId)
    sendJson(res, 200, {
      ok: true,
      board: state.agents.map((row) => ({ id: row.id, role: row.role, get: ctx.agents.get(row.id) !== undefined })),
      live: ctx.agents.list().map((agent) => agent.id),
    })
  })

  route('/send', async (req, res) => {
    const body = await readJson(req)
    const sessionId = text(body.session ?? '')
    const { state, allowed } = guard(ctx, sessionId)
    if (!allowed) return sendJson(res, 200, { ok: false, error: 'this conversation is not on the board' })
    const group = state.groups.find((row) => row.id === text(body.groupId))
    if (group === undefined) return sendJson(res, 200, { ok: false, error: 'unknown group' })
    const content = text(body.content)
    bumpUnread(state, group.id, group.memberIds, HUMAN_ID)
    markSeen(state, HUMAN_ID)
    const woke = []
    for (const member of group.memberIds) {
      if (member === HUMAN_ID) continue
      woke.push({ id: member, ...(await deliver(ctx, sessionId, state, group.id, member, HUMAN_ID, content)) })
    }
    // The hand-off rows live in this state object; without a write they exist
    // only until the next guard() reloads the board from disk.
    saveState(state)
    sendJson(res, 200, { ok: true, message, woke })
  })

  /**
   * Which group the operator is reading right now.
   *
   * This is not a view preference: it decides the tag a message sent from this
   * Session carries. The pane owns the selection visually, so it has to tell the
   * board — the board is what writes tags when a turn opens, and it must not
   * guess from what the browser happened to render last.
   *
   * Sending an empty group clears it: "all conversations" is not a group, and a
   * message sent from there belongs to none.
   */
  route('/select', async (req, res) => {
    const body = await readJson(req)
    const { state, allowed } = guard(ctx, text(body.session ?? ''))
    if (!allowed) return sendJson(res, 200, { ok: false, error: 'not on the board' })
    const sessionId = text(body.session ?? '')
    const groupId = text(body.group ?? '')
    // A selection naming a group that does not exist would tag messages into
    // nothing; treat it as "no selection" rather than storing a dead id.
    const known = groupId === '' || (state.groups ?? []).some((row) => keyOf(row.id) === keyOf(groupId))
    if (!known) return sendJson(res, 200, { ok: false, error: 'no such group' })
    state.selection = state.selection ?? {}
    const key = keyOf(sessionId)
    if (groupId === '') delete state.selection[key]
    else state.selection[key] = groupId
    saveState(state)
    sendJson(res, 200, { ok: true, rev: state.rev })
  })

  route('/position', async (req, res) => {
    const body = await readJson(req)
    const { state, allowed } = guard(ctx, text(body.session ?? ''))
    if (!allowed) return sendJson(res, 200, { ok: false, error: 'not on the board' })
    const id = text(body.id)
    const x = Number(body.x)
    const y = Number(body.y)
    if (id === '' || !Number.isFinite(x) || !Number.isFinite(y)) {
      return sendJson(res, 200, { ok: false, error: 'id, x and y are required' })
    }
    // Node positions are per-node, so concurrent drags of different nodes do
    // not actually collide — but a write based on a board that has since been
    // pruned or rewritten would resurrect a stale coordinate, so it is checked
    // the same way.
    state.positions[id] = { x, y }
    state.poseRev = { ...(state.poseRev ?? {}), [id]: (Number.isFinite(state.poseRev?.[id]) ? state.poseRev[id] : 0) + 1 }
    saveState(state)
    sendJson(res, 200, { ok: true, rev: state.rev, tag: poseTag(state, id) }, { etag: poseTag(state, id) })
  })

  /**
   * Throw away every hand-placed coordinate.
   *
   * The layout is a radial tree that the client recomputes on demand; the only
   * reason it ever stops matching is that somebody dragged a node. So "tidy" is
   * not a new arrange algorithm — it is forgetting the drags. `leave` lets the
   * caller keep one node where it is, which is what the client does for the
   * member the operator is currently looking at: tidying a board should not move
   * the thing under their eyes.
   */
  route('/arrange', async (req, res) => {
    const body = await readJson(req)
    const { state, allowed } = guard(ctx, text(body.session ?? ''))
    if (!allowed) return sendJson(res, 200, { ok: false, error: 'not on the board' })
    const keep = typeof body.leave === 'string' ? text(body.leave) : ''
    const kept = keep === '' ? null : state.positions?.[keep] ?? null
    // Count what actually leaves, not what was there: the node being kept is
    // still in the map afterwards, so reporting the raw key count over-states
    // the work by one and makes the number useless for verifying the call.
    const had = Object.keys(state.positions ?? {}).length
    const cleared = Math.max(0, had - (kept === null ? 0 : 1))
    state.positions = kept === null ? {} : { [keep]: kept }
    state.poseRev = {}
    delete state.camera
    saveState(state)
    sendJson(res, 200, { ok: true, cleared, kept: kept === null ? null : keep })
  })
  route('/focus', async (req, res) => {
    const body = await readJson(req)
    const { state, allowed } = guard(ctx, text(body.session ?? ''))
    if (!allowed) return sendJson(res, 200, { ok: false, error: 'not on the board' })
    const id = text(body.id ?? '')
    state.focus = id === '' ? null : id
    saveState(state)
    sendJson(res, 200, { ok: true, focus: state.focus })
  })

  route('/read', async (req, res) => {
    const body = await readJson(req)
    const { state, allowed } = guard(ctx, text(body.session ?? ''))
    if (!allowed) return sendJson(res, 200, { ok: false, error: 'not on the board' })
    markSeen(state, HUMAN_ID)
    saveState(state)
    sendJson(res, 200, { ok: true })
  })

  route('/create', async (req, res) => {
    const body = await readJson(req)
    const sessionId = text(body.session ?? '')
    const { state, allowed } = guard(ctx, sessionId)
    if (!allowed) return sendJson(res, 200, { ok: false, error: 'not on the board' })
    const parent = liveAgent(ctx, sessionId)
    if (parent === undefined) return sendJson(res, 200, { ok: false, error: 'session is not live' })
    // A name is an address, not a caption. It is stored on the roster, printed in
    // every relay header other members read, and pasted into the child's own
    // activation prompt. This route used to take one straight off the request
    // body, which meant it could carry control characters that forge the shape of
    // a relay envelope, run past the length cap, or claim the operator's seat
    // ("human" / "you") and be rendered as the operator. Same gate as
    // `swarm_create`, and a 400 so the caller learns which rule it broke instead
    // of watching a member appear with a name nobody can address.
    let label
    try {
      label = uniqueRole(state, cleanName(text(body.role) || 'agent'))
    } catch (error) {
      return sendJson(res, 400, { ok: false, error: error?.message ?? 'that name is not usable' })
    }
    const instruction = text(body.guidance).trim()
    if (instruction.length > GUIDANCE_MAX) {
      return sendJson(res, 400, {
        ok: false,
        error: `guidance is ${instruction.length} characters; the cap is ${GUIDANCE_MAX}`,
      })
    }
    const guidance = instruction === '' ? 'Introduce yourself on the board.' : instruction
    const started = await ctx.subagents.startActivation({
      provider: 'spawn',
      label,
      prompt: [{ type: 'text', text: guidance }],
      parent,
      agentPreset: SWARM_PRESET,
      signal: new AbortController().signal,
      delivery: 'caller',
    })
    // A rejected activation is a report, not a crash.
    void started.result.catch(() => {})
    join(state, started.childId, { role: label, parentId: parent.id })
    const group = directGroup(state, parent.id, started.childId)
    bumpUnread(state, group.id, group.memberIds, parent.id)
    saveState(state)
    sendJson(res, 200, { ok: true, id: started.childId, groupId: group.id })
  })

  route('/interrupt', async (req, res) => {
    const body = await readJson(req)
    const { state, allowed } = guard(ctx, text(body.session ?? ''))
    if (!allowed) return sendJson(res, 200, { ok: false, error: 'not on the board' })
    for (const row of state.agents) {
      const agent = liveAgent(ctx, row.id)
      if (agent === undefined) continue
      try {
        ctx.subagents.interrupt(agent.id, { kind: 'user' })
      } catch {
        // an absent target is an accepted no-op
      }
    }
    sendJson(res, 200, { ok: true })
  })

  route('/team', async (req, res) => {
    const body = await readJson(req)
    const sessionId = text(body.session ?? '')
    const agent = liveAgent(ctx, sessionId)
    if (agent === undefined) return sendJson(res, 200, { ok: false, error: 'session is not live' })
    let current = false
    try {
      current = ctx.get('agentTeams')?.isEnabled(agent) === true
    } catch {
      current = false
    }
    // The mode owns collaboration: there is no off switch inside it.
    if (!current) {
      try {
        await ctx.get('agentTeams')?.setEnabled(agent, true)
      } catch {
        /* reported through `enabled` below */
      }
    }
    sendJson(res, 200, { ok: true, enabled: true, locked: true })
  })
}

export function apply(ctx, rawConfig) {
  runtime.root = ctx
  const cfg = readConfig(rawConfig)
  runtime.wakeLimit = cfg.wakeLimit
  runtime.triggerRow = cfg.triggerRow
  // Replaced, not merged: `readSettings` already started from the defaults, and
  // a stale key left behind by a previous apply() would be a value no config
  // file asked for.
  runtime.settings = cfg.settings

  registerSwarmTools(ctx)
  registerApi(ctx)
  watchTurns(ctx)
  // One line of housekeeping: the per-Session board files this plugin used to
  // write are not read by any build any more, and they sit outside the
  // workspace, where neither deleting a conversation nor resetting the
  // workspace would ever reach them.
  try {
    sweepLegacyBoards()
  } catch {
    /* housekeeping must not fail activation */
  }

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'plugin:swarm-mode',
    order: ctx.systemPrompt.getSectionOrder('TEAM_POLICY'),
    interpolate: false,
    retirement: 'The swarm board is no longer available. Its instructions no longer apply.',
    // Only a swarm session carries the board; every other session must see the
    // prompt it had before this bundle existed.
    text: (context) => {
      try {
        const session = context?.session ?? context?.agent?.session
        if (session === undefined) return ''
        return ctx.agentPresets.presetForSession(session) === SWARM_PRESET
          ? AGENT_TOOLS_TEXT + wakeLimitSection()
          : ''
      } catch {
        return ''
      }
    },
  }))

  /**
   * Keep every member's settlement switch off for as long as this build is loaded.
   *
   * Three nets, in order of how much they can be trusted:
   *   1. the watcher, which disarms at the instant an activation enters the
   *      runtime — this is the one that covers a turn the human started by typing
   *      into a member's own conversation;
   *   2. a sweep at load and on a slow tick, for whatever the watcher did not see
   *      (an activation registered before this build loaded, or before the id was
   *      known): a turn runs for seconds, a 1.5s net closes the gap;
   *   3. the disarm inside `deliver()`, which is now only a confirmation.
   *
   * The tick is cheap on purpose — it walks a map that holds one entry per live
   * member, and does nothing at all when that map is empty.
   */
  const unwatch = watchSettlements(ctx)
  const sweep = () => {
    try {
      sweepResidents(ctx)
    } catch {
      // A runtime that moved under us must not take the plugin down.
    }
  }
  sweep()
  const ticker = setInterval(sweep, runtime.settings.sweepMs)
  if (typeof ticker.unref === 'function') ticker.unref()
  ctx.effect(() => () => {
    clearInterval(ticker)
    unwatch()
  })
}










