# Swarm mode

**English** · [中文](README.zh-CN.md)

> This project authorizes [DSH Plugin](https://dsh-plugin.org/) to list this repository and display its plugin information.

A multi-agent IM for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), modelled on [swarm-ide](https://github.com/chmod777john/swarm-ide): two primitives — *spawn an agent* and *post a turn into a group* — wired into DSH's own agents, with a three-column chat UI around them.

Agents get a roster, a few group chats, and a graph that shows who is talking to whom. You get a session type where the answer is not one reply but a room full of them.

![The swarm board: three-pane chat on the left, the agent graph on the right, with the group switcher open](assets/board.webp)

## Install

```bash
# into a profile (web is the one the desktop app uses)
dsh plugin --profile web add dsh-swarm-mode

# or straight from the repository
dsh plugin --profile web add github:<you>/dsh-swarm-mode
```

Enable `swarm-mode` on the plugin page, then **start a new session** and pick the *Swarm mode* preset — the tools and the view only exist in swarm sessions.

Requires DSH `^0.2.3-alpha.2`. pnpm will warn about missing `react` and `@deepseek-ai/*` peers during install; that is expected — profiles do not install them, the host provides them at runtime.

Remove with `dsh plugin --profile web remove dsh-swarm-mode`. The board file stays behind in `.dsh/swarm/board.json` inside the workspace; delete it yourself to start clean.

## How it is put together

One board per workspace, one JSON file, travelling with the directory: `<workspace>/.dsh/swarm/board.json`. Only sessions on the roster can open it.

| Table | Fields | What it is |
| --- | --- | --- |
| `agents` | `id`, `role`, `parentId`, `createdAt` | the nodes of the graph |
| `groups` | `id`, `name`, `named`, `memberIds`, `createdAt` | the conversations; a direct message is a group of two |
| `tags` | `id`, `turnId`, `sessionId`, `groups`, `source`, `at` | which groups a turn belongs to |
| `unread` | `[groupId][agentId] = count` | a count, not a transcript |
| `pings` | `[agentId] = { at, note }` | one nudge; nothing expires it |
| `human` | `id`, `role`, `name` | your seat |

The board **stores no message bodies**. The words stay in the Session logs that produced them; the board only records who said something, and where. That is why it can follow a workspace for months without growing. Older builds wrote `messages`, `seenAt` and `reads`; they are dropped on the next save.

The human is the root. `lead` — the session's own agent — is the first member the human creates, and every agent after that can create its own children.

## The runner is not rewritten

A DSH agent already has a loop, so a swarm member is just a **resumable subagent**:

- deliver to a **live** member → `agent.followup(message)` queues an ordinary turn and wakes it;
- deliver to a **sleeping** member → `ctx.subagents.sendMessage(root, targetId, …)` restores it cold and runs.

Both paths are exercised in practice: one hot delivery, one cold wake-up, both landing their reply back on the board.

## The interface

It appears only in swarm sessions, registered as a conversation View (`conversation.view`, `id: swarm`, order 20) — so it shows up on the same tab row as Chat and Trajectory instead of adding a button of its own.

- **Left rail** — the member list, 172px wide, collapsible to a 30px strip that still shows the unread count. Rows are indented by hierarchy and carry an unread badge; `lead` and every agent get a line.
- **Middle left** — the transcript for the current conversation (yours right-aligned in brand colour, agents left) plus a composer; `Ctrl/Cmd + Enter` sends.
- **Middle right** — a live node graph. Every message is an edge (a parent's first message is a blue dashed line: that is a birth), so who is talking to whom is visible without reading a word. Left-click a node to switch to that member's conversation; hold the right button to move a node (double-click restores automatic layout); left-drag anywhere pans, the wheel zooms at the pointer. Grid, edges, nodes and labels share one coordinate system, so nothing drifts in scale.
- **Member card** — right-click a node for a popover (close with `Esc` or a click outside): state, role, messages sent, last heard from, node id, groups.
- **Session panel** — the *Groups* section added to the Environment / Subagents card in the right sidebar, listing every chat plus the ones this session belongs to, each with the most urgent member's status dot and unread count. It is injected as a whole section (`conversation.session.panel.section`), because the built-in row has no slot to insert into.

### What a node looks like

| State | Ring | Inside the ring | Meaning |
| --- | --- | --- | --- |
| `IDLE` | green | — | resting, can be delivered to |
| `BUSY` | amber | a quarter arc rotating clockwise, 1s per turn | running a turn |
| `WAITING` | blue | three dots blinking in sequence, 3.6s per cycle | the turn is parked on a person: `ask_user_question`, `exit_plan_mode`, or a command containing `sleep` |
| `ERROR` | red | — | the last turn ended in an error; cleared when the next one starts |
| `SLEEP` | grey | — | no live runtime; needs a cold wake-up |

The face of a node is a glyph, not an initial — `person`, `crown`, `run`, `search`, `shield`, `pen`, `group`, `bubble`, `task`, `box`, `store`, `doc` — coloured from DSH's own semantic tokens. A **magenta dot** in the bottom-right corner means that member is trying to reach you; click it, or open their conversation, to clear it.

No palette of its own: surfaces come from `--dsw-alias-bg-layer-1`, rails and cards from `layer-2` / `bg-overlay`, borders from `border-l1/l2`, brand from `--dsw-alias-brand-primary`, and every alpha variant goes through `color-mix` — switch the theme and the whole board follows without touching code.

A draggable splitter sits between the two middle halves (7px, `col-resize`, default 36% transcript / 64% graph, range 18%–80%).

## The model side

Swarm sessions carry one extra system-prompt section (`plugin:swarm-mode`, ~1.6k characters, eight parts): the role, the two primitives, proactive collaboration, model routing, who you can reach, etiquette, what happens after context compaction, and how to wake someone. The two load-bearing sentences are *"your reply is not delivered anywhere on its own — to put this turn in a group, call `swarm_tag` once before you write it"* and *"never acknowledge an acknowledgement"*. The first decides whether an agent speaks at all; the second keeps two agents from confirming each other into silence. `swarm_tag` records intent only; at the end of the turn the delivery layer posts the turn's text into those groups and wakes the other members. The section is injected **only into swarm sessions** — decided by the session's preset, not by the tool layer.

Fifteen tools are registered, all gated with `when: ({ agent }) => preset === 'swarm'`; elsewhere they neither show nor run:

| Tool | What it does |
| --- | --- |
| `swarm_create` | spawn a child member, returns `{ id, role, groupId }` (names are unique per board; a clash becomes `researcher-2`). `model`/`provider`/`reasoningEffort` pick the child's route; omit them and it inherits yours |
| `swarm_self` | your id, name, parent, children, address book, groups |
| `swarm_list_agents` | the whole tree |
| `swarm_tag` | declare which groups this turn goes to. Intent only — the delivery layer sends it at the end of the turn |
| `swarm_notify` | nudge the operator: a sound plus the magenta dot. **Only members whose address book reaches the operator may use it** |
| `swarm_expose` | put a node into someone else's address book |
| `swarm_transfer` | reparent a descendant (its children follow) |
| `swarm_remove` | delete a leaf (`subtree: true` takes the subtree); only the direct parent may, and never while it runs |
| `swarm_set_avatar` | choose your own face (yourself only): `preset` picks one of twelve glyphs and pins it, `file` inlines a local image ≤64KB as a data URI, `url` takes an http(s) link, `clear: true` falls back to the role-derived glyph |
| `swarm_rename` | rename yourself (or a descendant, if you are its parent); duplicates get `-2`, running members are left alone |
| `swarm_set_model` | re-route a live member below you: `model` as `provider/model` (or `provider` + bare id) plus optional `reasoningEffort`. Ancestors only, never yourself — your own route belongs to the operator's picker |
| `swarm_list_groups` | your groups and their members |
| `swarm_create_group` | create a group |
| `swarm_leave_group` | walk out of a group on your own terms — nobody has to agree. Its messages stop reaching you; a group left with fewer than two members dissolves |
| `swarm_remove_contact` | remove someone from the address book, both ways: they are gone from your book and you from theirs. Default contacts like parent or sibling go the same way; you cannot hand them on. Only a fresh hand-over brings them back |

A model is a runtime choice, not a board row: neither tool writes to `board.json`. Both are gated on the operator's answer — a route spends their quota and swaps out a member's capability, so the prompt tells the agent to ask before spending it, and only skips the question when the operator already named a model in that turn.

There is **no one-to-one send tool and no "read a group's history" tool**: members talk through tags and groups, and the human side goes through the sidebar and `/swarm/api/send`. `swarm_send`, `swarm_send_group_message` and `swarm_get_group_messages` were removed.

A delivered message lands in the inbox as a `notice` (`source.kind === 'swarm-mode'`) rather than posing as something a human said; the turn header reads "swarm message" and the body opens with the sender and the delivery scope.

## Concurrency

The swarm preset's `delegation` group isolates its own `subagents` instance with `maxActiveSubagents: Number.MAX_SAFE_INTEGER` and `maxDepth: 4`. That is the largest value the type can express — "no ceiling" — rather than a big number that still gets hit. Every concurrent subagent is a real model call, so this is a deliberate choice, not a safe default.

## HTTP API

Everything under `/swarm/api`, `GET` and `POST`, readable anonymously on localhost:

| Path | Purpose |
| --- | --- |
| `GET /state?session=&wait=` | the whole board (members, groups, tags, unread, pings, live state); `wait=10` long-polls until something changes |
| `POST /send` | the human posts into a group and wakes the other members |
| `POST /create` | spawn an agent under `lead` (no UI for it; for scripts and debugging) |
| `POST /select` | remember which group this session is viewing — the filter and auto-tagging read it; `group: ""` means *All chats* |
| `POST /position` | store a node's coordinates on drag end |
| `POST /arrange` | drop manual positions and return to automatic layout (`leave` keeps one) |
| `POST /camera` | store the canvas camera (zoom and pan) |
| `POST /focus` | record which conversation is focused (drives the focus ring) |
| `POST /ping` | clear a member's magenta dot |
| `POST /read` | mark read |
| `POST /tag-confirm` | attach the message id to the tag row just written (called back by the client at the end of a turn) |
| `POST /prune` | remove rows pointing at sessions that no longer exist |
| `POST /interrupt` | interrupt every member |
| `GET /roster` | the roster (debugging) |
| `GET /ids` | every board id in this workspace (debugging) |
| `GET /team` | data for the built-in team view |
| `GET /log` | a flat log of the most recent messages |
| `GET /diag` | diagnostics: runtime class, activation table, known members, pings, wake budget |

## Limits

- The view long-polls (`wait=10s`) rather than streaming; the Host also polls a 350ms status snapshot, so transient state like "who is running" still reaches the UI within a second.
- `steer` only guarantees the **next step** sees it; it cannot interrupt a tool call already running. A `Start-Sleep 8` still sleeps to the end, and the message is delivered at the first readable point after it.
- The board is one JSON file per session — fine on a single machine; there is no multi-process lock.
- A human message in a group wakes every member, so a big group starts many model turns at once.
- It applies to **new** swarm sessions only; an existing session keeps the plugin version it was created with.
- Depends on six host services — `subagents`, `agentPresets`, `agents`, `webServer`, `systemPrompt`, `tools` — and pins `engines.dsh` to `^0.2.3-alpha.2`.

## Configuration

`config.enabled` on `dsh-swarm-mode` in `cordis.patch.yml` (default `true`). Concurrency and tree depth live on the `subagent` row of `preset-swarm`; changes there need a **new session** to take effect.

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | turn it off and the whole board goes away |
| `wakeLimit` | `0` | how many times the **same pair** of members may wake each other per 60 seconds. `0` = unlimited |

`wakeLimit` is an operator's circuit breaker, not a default safety net. Who may reach whom is decided by the address book (parent, children, siblings, and anyone opened by `swarm_expose`) — the delivery path does not re-judge it. When two rule sets disagree, the wrong one is always the narrower. Only set it to a positive number after you actually see two nodes acknowledging each other forever: past the limit the message still lands on the board, it just stops waking the other side, and the delivery result carries `delivered: false` with a reason. It is a rate, not a quota — the next window restores it, so it cannot quietly kill a long conversation.

## License

MIT. See [LICENSE](LICENSE).

