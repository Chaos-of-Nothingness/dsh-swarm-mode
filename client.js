/**
 * Swarm mode — the IM.
 *
 * The shape is the original project's: a conversation rail on the left, the
 * transcript over a live node graph in the middle, and the selected member on
 * the right. The graph is the point of it: every message is an edge, and you
 * can see who is talking to whom without reading a word.
 *
 * There is no "create a member" form. In the original an agent is born by
 * another agent's `create` call, and the human asks in the transcript. Adding a
 * form of our own would be a different product.
 *
 * The surface is a Conversation View: it registers into `conversation.view`, so
 * the tab row that already holds Chat / Trajectory / Context grows one more tab
 * and the board fills the conversation body. It is not a floating window.
 */

window.__ModuleLoader__.load({
  id: 'dsh-swarm-mode',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    // The composer dock sits inside the conversation card, which clips and
    // contains fixed children, so the drawer has to leave that subtree entirely.
    // `react-dom` is one of the browser's static modules, so a portal is cheap.
    let createPortal = null
    try {
      createPortal = require('react-dom').createPortal ?? null
    } catch {
      createPortal = null
    }

    function portal(node) {
      if (createPortal === null || typeof document === 'undefined') return node
      return createPortal(node, document.body)
    }

    const NS = 'swarmMode'
    /** Gap between the end of one read and the start of the next. */
    const POLL_MS = 250
    /**
     * How long the Host may hold a read that has nothing new to say.
     *
     * This is the whole point of the loop below: a request that would come back
     * 304 answers the instant the board changes instead, so another pane's
     * write shows up in tens of milliseconds rather than at the next tick.
     *
     * Kept well under every proxy's idle timeout, and short enough that a held
     * socket is not one of the browser's six per-origin connections for long:
     * two open panes park two requests, and the rest of the page still needs
     * room to talk.
     */
    const HOLD_MS = 10000
    /** Backoff while the window is hidden: nothing to show, nothing to ask. */
    const IDLE_MS = 2000

    /* ---------------------------------------------------------- locale --- */

    const en = {
      panel: 'Swarm',
      guideDesc: 'Agents that spawn and message each other, with the traffic drawn as a graph.',
      refresh: 'Refresh the graph',
      stopAll: 'Stop all',
      you: 'Master',
      close: 'Close',
      role: 'role',
      status: 'status',
      silent: 'quiet',
      nodeId: 'node id',
      groups: 'groups',
      allChats: 'All conversations',
      conversations: 'Conversations',
      members: 'members',
      pingTip: 'This member is asking for you. Click the dot to clear it.',
      noGroup: 'none',
      unfold: 'Expand',
      zoom: 'Zoom',
      reset: 'Reset',
  tidy: 'Tidy',
  tidyHint: 'Drop every hand-placed node and re-run the layout. The node you are looking at stays put.',
      // One action per line. Six of them strung together with `·` read as a
      // caption; stacked, they read as a key map you can scan.
      hints: 'How to move around',
      kOpen: 'Left',
      aOpen: 'click a node to open its conversation',
      kWho: 'Right',
      aWho: 'click a node to see who it is',
      kRelease: 'Double',
      aRelease: 'click a node to put it back',
      kZoom: 'Wheel',
      aZoom: 'zoom the canvas',
      kPan: 'Drag',
      aPan: 'empty space to pan',
      kMove: 'Right',
      aMove: 'drag a node to move it',
      notSwarm: 'This conversation is not on the swarm board',
      notSwarmHint: 'Only the conversations listed on the board can open this view. Switch to one of them, or start a new session in Swarm mode.',
      open: 'Open conversation',
      noSession: 'This member has no conversation of its own.',
    }
    const zh = {
      panel: '蜂群',
      guideDesc: '互相生人、互相发消息的代理群，往来画成一张节点图',
      refresh: '刷新图谱',
      stopAll: '全部停下',
      you: 'Master',
      close: '关闭',
      role: '角色',
      status: '状态',
      silent: '安静',
      nodeId: '节点 ID',
      groups: '所在的群',
      allChats: '所有聊天',
      conversations: '对话',
      members: '人',
      pingTip: '这个成员在找你。点圆点可以消掉它。',
      noGroup: '无',
      unfold: '展开',
      zoom: '缩放',
      reset: '回正',
  tidy: '整理',
  tidyHint: '清掉所有手动摆放的位置，重新按关系排布。你正在看的那个节点原地不动。',
      hints: '怎么用',
      kOpen: '左键',
      aOpen: '点击节点进入会话',
      kWho: '右键',
      aWho: '点击节点查看成员',
      kRelease: '双击',
      aRelease: '节点放回原位',
      kZoom: '滚轮',
      aZoom: '缩放画布',
      kPan: '拖动',
      aPan: '空白处平移',
      kMove: '右键',
      aMove: '拖动节点移动位置',
      notSwarm: '这个会话不在蜂群看板上',
      notSwarmHint: '只有看板名册里的会话能打开这个视图。切到其中任意一个，或者新建一个「蜂群」会话。',
      open: '打开对话',
      noSession: '这个成员没有自己的对话。',
    }

    // Bound to the Host's locale face in `apply`. The English table is only the
    // fallback for a bundle that was loaded without one (offline probes, a
    // harness with no locale plugin), not the language the board speaks.
    let t = (key) => (en[key] ?? key)
    let translate = null
    function setTranslator(fn) {
      translate = typeof fn === 'function' ? fn : null
      t = translate === null ? (key) => (en[key] ?? key) : (key, params) => translate(key, params)
    }

    /* ----------------------------------------------------------- theme --- */

    /*
     * Debug switches.
     *
     * Every trace in this file sits behind one of these, and all of them are off
     * unless something turns them on. They used to be unconditional: the fold
     * trace printed on every decision and the chip trace on every state change,
     * which is a console nobody can read.
     *
     * Turning on `swarm.debug` (localStorage key) or setting
     * `globalThis.__SWARM_DEBUG__ = true` enables every topic at once; the
     * per-topic flags are for narrowing that down while working on one of them.
     */
    const DEBUG = (() => {
      const all = (() => {
        try {
          if (globalThis.__SWARM_DEBUG__ === true) return true
          // Optional chaining covers hosts without storage; the catch covers a
          // browser that blocks it (sandboxed iframe, private mode).
          return globalThis.localStorage?.getItem('swarm.debug') === '1'
        } catch {
          return false
        }
      })()
      return { all, fold: all, chip: all, trigger: all, board: all }
    })()

    /** One gated line, prefixed so it can be filtered in DevTools. */
    function debugLog(topic, ...args) {
      if (DEBUG[topic] !== true) return
      console.debug('[swarm]', ...args)
    }


    // Surfaces come from the host's own aliases, so the board sits in whatever
    // theme the app is wearing rather than pinning its own black. `layer-1` is a
    // raised surface: one step lighter than the conversation behind it, which is
    // what keeps the board readable without turning it into a dark slab.
    const C = {
      bg: 'var(--dsw-alias-bg-layer-1, #141417)',
      panel: 'var(--dsw-alias-bg-layer-2, #191a1e)',
      // The plot area sits one step *below* the panel. A board as bright as the
      // chrome around it reads as a page with labels on it; the glows and the
      // grid need something to be brighter than. The fallback is a shade of the
      // panel rather than a second theme, so a host that does not define layer-0
      // still gets a plausible floor.
      deep: 'var(--dsw-alias-bg-layer-0, #0d0e11)',
      raised: 'var(--dsw-alias-bg-overlay, #1e1f24)',
      line: 'var(--dsw-alias-border-l1, #2a2b31)',
      lineSoft: 'var(--dsw-alias-border-l2, #212227)',
      text: 'var(--dsw-alias-label-primary, #f4f4f5)',
      muted: 'var(--dsw-alias-label-secondary, #a8a9b2)',
      faint: 'var(--dsw-alias-label-tertiary, #74757e)',
      accent: 'var(--dsw-alias-brand-primary, #38bdf8)',
      ok: 'var(--dsw-alias-state-success-primary, #22c55e)',
      bad: 'var(--dsw-alias-state-error-primary, #ef4444)',
      hover: 'var(--dsw-alias-interactive-bg-hover, rgba(255,255,255,.055))',
      active: 'var(--dsw-alias-interactive-bg-active, rgba(255,255,255,.085))',
    }

    // Alpha steps of the brand colour. The plain rgba() lines are the fallback;
    // the `@supports` block below rebinds them to the live accent so the board
    // follows a re-themed host instead of dragging a hard-coded cyan along.
    const A = {
      5: 'var(--sw-5, rgba(56,189,248,.05))',
      8: 'var(--sw-8, rgba(56,189,248,.08))',
      12: 'var(--sw-12, rgba(56,189,248,.12))',
      16: 'var(--sw-16, rgba(56,189,248,.16))',
      22: 'var(--sw-22, rgba(56,189,248,.22))',
      32: 'var(--sw-32, rgba(56,189,248,.32))',
      55: 'var(--sw-55, rgba(56,189,248,.55))',
      70: 'var(--sw-70, rgba(56,189,248,.70))',
      90: 'var(--sw-90, rgba(56,189,248,.90))',
      96: 'var(--sw-96, rgba(56,189,248,.96))',
    }

    const MONO = 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace'

    /** Small square control for the graph's zoom pill. */
    function pillButton() {
      return {
        padding: '2px 8px',
        borderRadius: 8,
        border: `1px solid ${C.line}`,
        background: 'transparent',
        color: C.muted,
        fontSize: 12,
        lineHeight: 1.4,
        font: 'inherit',
        cursor: 'pointer',
      }
    }

    /** One line of the gesture legend: input on the left at full strength, what
     *  it does on the right, stepped back. The key column is a fixed width so the
     *  actions line up — that alignment is what makes six rows scannable. */
    function hintRow(key, input, action) {
      return h('div', {
        key,
        style: { display: 'block', fontSize: 10.5, lineHeight: 1.8, whiteSpace: 'nowrap' },
      },
      h('span', {
        key: 'k',
        style: { display: 'inline-block', width: 40, color: C.text },
      }, input),
      h('span', { key: 'a', style: { color: C.muted } }, action))
    }

    /** Stylesheet for the board: brand tints and scrollbars. Built once — the
     *  board never folds the Conversation's composer away, it sits beside it, so
     *  there is no per-render variant to recompute. */
    function sheet() {
      const steps = [5, 8, 12, 16, 22, 32, 55, 70, 90, 96]
        .map((step) => `--sw-${step}:color-mix(in srgb,var(--sw-accent) ${step}%,transparent)`)
        .join(';')
      return [
        '[data-swarm-view]{--sw-accent:var(--dsw-alias-brand-primary,#38bdf8)}',
        `@supports (color:color-mix(in srgb,red 10%,transparent)){[data-swarm-view]{${steps}}}`,
        '[data-swarm-view] ::-webkit-scrollbar{width:9px;height:9px}',
        '[data-swarm-view] ::-webkit-scrollbar-thumb{background:var(--dsw-alias-scrollbar-bg-l1,rgba(255,255,255,.16));border-radius:5px;border:2px solid transparent;background-clip:padding-box}',
        '[data-swarm-view] ::-webkit-scrollbar-thumb:hover{background:var(--dsw-alias-scrollbar-hover-l1,rgba(255,255,255,.28));background-clip:padding-box}',
        '[data-swarm-view] ::-webkit-scrollbar-track{background:transparent}',
        // The folded-turn bar. Deliberately not a dashed box: a border around a
        // one-line control reads as placeholder UI. The patterns worth copying
        // (GitHub's progressive disclosure, ServiceNow's "Show more" in a message
        // thread) keep the affordance to a chevron and a quiet label, and let the
        // hover surface say it is clickable.
        '[data-swarm-fold]{display:flex;align-items:center;gap:6px;margin:2px 0;padding:2px 8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.14));background:transparent;color:var(--dsw-alias-label-tertiary,#8f9299);font-size:11px;line-height:1.6;cursor:pointer;transition:background 120ms ease,border-color 120ms ease,color 120ms ease}',
        '[data-swarm-fold]:hover{border-color:var(--dsw-alias-border-l2,rgba(255,255,255,.22));background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.06));color:var(--dsw-alias-label-secondary,#a8a9b2)}',
        '[data-swarm-fold] [data-swarm-chevron]{color:currentColor;opacity:.75;transition:transform 120ms ease}',
        // Spike: collapse a row to one line. Box only — not one pixel of content
        // is touched. Whether this rule lands decides the whole "redraw history
        // by conversation" question.
        ].join('')
    }

    const SHEET = sheet()

    /* ------------------------------------------------------------ view --- */

    /** The store key the conversation keeps its selected View under. */
    const VIEW_STORE_KEY = 'dsh.conversation'
    const VIEW_ID = 'swarm'

    /** View state per Session, kept outside React: the Sidebar unmounts the
     *  pane on every Session switch, and losing the open conversation, the
     *  selected node and the scroll position each time is the re-render the
     *  eye actually notices. */
    const viewState = new Map()

    let lastSize = null
    // Per Session, which is what the comment above always claimed: a single
    // constant key made every conversation share one another's selected group
    // and read state. `'workspace'` stays as the fallback bucket for a call
    // that arrives without a Session.
    const VIEW_KEY = 'workspace'
    function viewKeyOf(sessionId) {
      const raw = sessionId === null || sessionId === undefined ? '' : String(sessionId)
      if (raw === '') return VIEW_KEY
      // One Session, one key. The Shell spells the same conversation
      // `session-<uuid>` on one path and the bare uuid on another — a node click
      // navigates by address, the sidebar by id — and a key that differs by
      // spelling splits the pane's view state in two. The board's own `keyOf`
      // already collapses the prefix; this is the same rule on the client side,
      // so the panel and the transcript can never disagree about which group a
      // conversation is showing.
      return raw.startsWith('session-') ? raw.slice('session-'.length) : raw
    }
    function recallView(sessionId) {
      const current = viewState.get(viewKeyOf(sessionId))
      return current === undefined ? { activeGroup: null, selected: null, peek: false } : current
    }
    function saveView(sessionId, patch) {
      const key = viewKeyOf(sessionId)
      viewState.set(key, { ...recallView(key), ...patch })
    }

    // "All conversations" is a filter, not a group, so it cannot be a real id.
    // A NUL prefix keeps it from ever colliding with something the Host mints.
    const ALL_CHATS = '\u0000all'

    // Which group a pane is showing lives inside `SwarmBoard`, but the rows that
    // want to change it live in two other trees — the member card and the session
    // panel section. Neither owns that state, so a click has to be a request the
    // board picks up, not a prop shoved through a parent that is not theirs.
    // The last request is kept so a pane that mounts later still lands on it.
    const groupRequests = new Map()
    const requestListeners = new Set()
    const showListeners = new Set()

    function requestGroup(sessionId, groupId) {
      const key = viewKeyOf(sessionId)
      const wanted = String(groupId ?? '')
      if (wanted === '') return
      groupRequests.set(key, wanted)
      for (const listener of requestListeners) listener(key, wanted)
    }

    // Turns the operator reopened by hand, `${sessionId}\u0000${turnId}`. Kept
    // outside React so a remount does not fold the row again, and cleared by
    // `publishGroup` so an expansion only lasts for the selection it was made
    // under. Declared here, next to that map, because that is the code that
    // clears it.
    const reopenedTurns = new Set()

    // What each pane is currently showing, republished so the rows can draw the
    // selection without reading another component's state.
    const groupShowing = new Map()

    function publishGroup(sessionId, groupId) {
      const key = viewKeyOf(sessionId)
      const next = groupId === null || groupId === undefined ? '' : String(groupId)
      if (groupShowing.get(key) === next) return
      if (next === '') groupShowing.delete(key)
      else groupShowing.set(key, next)
      // A manual "show me this turn anyway" lasts for the selection it was made
      // under, not forever: the next group is a different question, and an
      // expansion that survives it leaves turns open in a view they were
      // supposed to be folded out of.
      reopenedTurns.clear()
      for (const listener of showListeners) listener(key, next)
      // Tell the board which group this pane is reading, because that decision
      // also decides the tag the operator's next message carries. The sentinel
      // means "all conversations", which is not a group: it clears the
      // selection, so the message goes out untagged.
      //
      // Raw fetch rather than the `post` helper: this sits above it in the
      // module, and a click that throws would leave the pane half-switched.
      const raw = sessionId === null || sessionId === undefined ? '' : String(sessionId)
      if (raw !== '' && typeof fetch === 'function') {
        const group = next === ALL_CHATS ? '' : next
        fetch(`/swarm/api/select?session=${encodeURIComponent(raw)}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ session: raw, group }),
        }).then((response) => (response.ok ? response.json() : null))
          .then((answer) => {
            if (answer !== null && answer !== undefined && answer.ok === false) {
              console.warn('[swarm] selection not stored:', String(answer.error ?? 'unknown'))
            }
          })
          .catch(() => {})
      }
    }

    function groupOf(sessionId) {
      return groupShowing.get(viewKeyOf(sessionId)) ?? ''
    }

    // Rows in other trees need to repaint when the pane switches. Requests and
    // republishes travel on separate sets on purpose: one event stream carrying
    // both kinds meant a "now showing" notice would be read as a "please show"
    // request, and the board would answer its own echo.
    function useGroupShowing(sessionId) {
      const key = viewKeyOf(sessionId)
      const [value, setValue] = useState(() => groupOf(key))
      useEffect(() => {
        const sync = (who, next) => { if (who === key) setValue(next) }
        showListeners.add(sync)
        setValue(groupOf(key))
        return () => { showListeners.delete(sync) }
      }, [key])
      return value
    }

    let uiWorkspace = null
    let shell = null
    // The pane has no console the operator can read, so camera decisions are
    // reported to the Host's ring buffer and inspected from there. Each report is
    // a POST, so it stays off unless someone turns it on with
    // `__swarmDebug(true)` — a diagnostic must never be a cost in the shipped path.
    let logTarget = null
    function trace(kind, extra) {
      if (logTarget === null) return
      if (typeof window !== 'undefined' && window.__SWARM_TRACE__ !== true) return
      void post(logTarget, 'log', { kind, ...(extra ?? {}) }).catch(() => {})
    }

    /* ----------------------------------------------------------- fetch --- */

    /* ---------------------------------------------------------- camera --- */

    // One camera for the whole client, not one per pane. Panes are rebuilt as
    // the sidebar switches conversations and two live panes coexist, so a
    // per-pane copy meant "pan here, look there" showed two different views.
    // The board is only where this value is persisted, never a second live
    // source that panes race to adopt.
    const CANON_FIT = 0.92

    // Node positions are shared exactly like the camera. Keeping them in a
    // per-pane state meant a node dragged in one pane stayed at its old spot in
    // the other — the same board drawn two different ways.
    //
    // The board owns the coordinates. This map is not a second copy of them: it
    // holds only the node the pointer is on right now (and one it let go of a
    // moment ago, until the write is confirmed). Everything else is read
    // straight from `/state`.
    //
    // It is scoped to one board, and a board is identified by the Session whose
    // pane is showing it. Node ids are only unique inside a board, so an
    // unscoped map carried a coordinate dragged in one Conversation into the
    // next one, where the same id can mean a different agent — the graph then
    // disagreed with itself the moment you switched tabs and dragged again.
    //
    // The scope travels ON each pin rather than in a field beside the map.
    // Clearing the map whenever the scope changed looked tidier, but it had to
    // run during render (the pane only learns its Session then), and with two
    // panes on different boards each render wiped the other's drag and woke
    // every listener: the node never followed the pointer and the selection
    // ring jumped. Stamping the owner means a foreign pin is simply ignored on
    // read, and nothing is mutated while rendering.
    const pose = { pins: {}, listeners: new Set() }

    /** Normalise a Session id into a pin owner. */
    function pinScope(scope) {
      return scope === null || scope === undefined ? null : String(scope)
    }

    function movePose(scope, id, spot) {
      if (id === null || id === undefined || spot === null || spot === undefined) return
      if (!Number.isFinite(spot.x) || !Number.isFinite(spot.y)) return
      // A fresh map, never an in-place edit: the coordinate memo keys off the
      // map's identity, and mutating it left every node frozen where it started.
      pose.pins = { ...pose.pins, [id]: { scope: pinScope(scope), x: spot.x, y: spot.y } }
      for (const listener of pose.listeners) listener()
    }

    function releasePose(id) {
      if (pose.pins[id] === undefined) return
      const next = { ...pose.pins }
      delete next[id]
      pose.pins = next
      for (const listener of pose.listeners) listener()
    }

    function releaseAllPose() {
      if (Object.keys(pose.pins).length === 0) return
      pose.pins = {}
      for (const listener of pose.listeners) listener()
    }

    /** Read the raw pin map; callers decide which pins belong to their board. */
    function usePose() {
      const [, bump] = useState(0)
      useEffect(() => {
        const listener = () => bump((value) => value + 1)
        pose.listeners.add(listener)
        return () => pose.listeners.delete(listener)
      }, [])
      return pose.pins
    }

    const camera = { zoom: 1, pan: { x: 0, y: 0 }, touched: 0, boardRev: -1, listeners: new Set() }
    // What this client last sent, so a settle timer in a second pane does not
    // repeat a write that already happened.
    let lastCameraWrite = { zoom: 0, pan: { x: -1, y: -1 } }

    function cameraSnapshot() {
      return { zoom: camera.zoom, pan: camera.pan }
    }

    /** Move the shared camera. `hard` marks it as a user gesture. */
    function moveCamera(next, hard) {
      const zoom = Number.isFinite(next?.zoom) ? next.zoom : camera.zoom
      const pan = next?.pan ?? camera.pan
      const x = Number.isFinite(pan?.x) ? pan.x : camera.pan.x
      const y = Number.isFinite(pan?.y) ? pan.y : camera.pan.y
      if (camera.zoom === zoom && camera.pan.x === x && camera.pan.y === y) return
      camera.zoom = zoom
      camera.pan = { x, y }
      if (hard !== false) camera.touched = Date.now()
      for (const listener of camera.listeners) listener()
    }

    /**
     * Read the shared camera, and let the board seed it. The board only wins
     * when it is genuinely newer and nobody has touched the camera lately —
     * that is the difference between "another window moved it" and "a poll
     * echoed what we already had".
     */
    function useCamera(boardCamera, boardRev, standing) {
      const [, bump] = useState(0)
      useEffect(() => {
        const listener = () => bump((value) => value + 1)
        camera.listeners.add(listener)
        return () => camera.listeners.delete(listener)
      }, [])
      useEffect(() => {
        if (boardCamera === null || boardCamera === undefined) return
        if (Date.now() - camera.touched < 1500) return
        if (standing) return
        // Adopt by VALUE, never by revision. A pane that mounts after another
        // pane already consumed revision N would otherwise skip the snapshot
        // entirely and keep its default camera — two panes, two views.
        const zoomValue = boardCamera.zoom
        const panX = boardCamera.pan === null || boardCamera.pan === undefined ? NaN : boardCamera.pan.x
        const panY = boardCamera.pan === null || boardCamera.pan === undefined ? NaN : boardCamera.pan.y
        if (!Number.isFinite(zoomValue) || !Number.isFinite(panX) || !Number.isFinite(panY)) return
        moveCamera({ zoom: zoomValue, pan: { x: panX, y: panY } }, false)
      }, [boardCamera, boardRev, standing])
      return cameraSnapshot()
    }

    // Two separate things, deliberately kept apart:
    //
    //   cache — the last full snapshot, so a remount can paint immediately.
    //   tags  — the revision whose *body* this pane actually holds, which is
    //           the only honest thing to send as `if-none-match`.
    //
    // They used to be one object, and a write mutated its `rev` in place. That
    // object is the very snapshot feeding the render, so the pane started
    // claiming "I already have revision N" while its body was still revision
    // N−1. The next poll was answered 304, `pull` returned without a repaint,
    // and the tag never moved again — one local write switched off the only
    // channel this pane had for seeing the board the other panes were editing.
    // Switching Sessions made it obvious: the new pane inherited a tag that no
    // body of its own matched.
    const cache = new Map()

    /**
     * A body for a Session this pane has never opened, borrowed from another
     * Session that shares its board.
     *
     * The board is one document for the whole tree, so moving from one member
     * to another is a move *within* a board this client already holds — but the
     * cache is keyed by Session, so the new pane found nothing, painted an empty
     * frame and waited a round trip. That is the reload felt when clicking a
     * node. Borrowing costs one scan of a handful of snapshots and makes the
     * switch instant, with the poll correcting anything stale a moment later.
     */
    function borrowedBody(sessionId) {
      if (sessionId === null || sessionId === undefined) return null
      const bare = String(sessionId).replace(/^session-/, '')
      for (const value of new Set(cache.values())) {
        const agents = Array.isArray(value?.agents) ? value.agents : []
        const mine = agents.some((row) => String(row.id ?? '').replace(/^session-/, '') === bare)
        if (!mine) continue
        // Only boards that actually list the Session: a board where it is a
        // stranger would paint a tree that does not contain the conversation
        // this pane belongs to, which is worse than an empty frame.
        return value
      }
      return null
    }
    // Session -> the `etag` header of the body this pane is holding, verbatim.
    // It used to be rebuilt as `"swarm-${rev}"` from `value.rev`, which only
    // worked while the Host's tag was the revision and nothing else. The tag
    // also covers occupancy now (a member starting or finishing a turn writes
    // nothing but must still repaint), so guessing at its shape would send a
    // tag the Host never issued and every poll would come back 200.
    const tags = new Map()

    /**
     * A write moved the board forward. This pane does not hold the body for the
     * new revision — it only knows the number — so the tag has to be dropped
     * and the next poll has to fetch. What the write's revision is still good
     * for is refusing to paint anything older, which `pull` checks against the
     * snapshot it already has rather than against this number.
     */
    function forgetTag(sessionId) {
      tags.delete(sessionId)
    }

    async function getState(sessionId, waitMs) {
      if (!sessionId) return null
      // Conditional GET. The board is the same document the whole workspace
      // shares, so its revision is exactly an entity tag; sending the one we
      // already hold turns "nothing changed" into a 304 with no body instead of
      // a full snapshot that the caller has to compare by hand.
      //
      // The cache is keyed by Session, never by a shared constant: two panes in
      // different workspaces hold two different boards, and a shared entry let
      // one of them seed its `if-none-match` from the other one's revision.
      // The tag comes from what this pane last downloaded, never from a number
      // a write reported: reporting `swarm-<new>` here would say "I have the
      // new body" when all we have is the fact that it exists.
      const tag = tags.get(sessionId)
      const headers = { accept: 'application/json' }
      if (typeof tag === 'string' && tag !== '') headers['if-none-match'] = tag
      // `wait` asks the Host to hold a nothing-to-say answer open until the
      // board moves. It is only meaningful together with the tag: without one
      // there is nothing to compare against and the request is a plain read.
      const hold = Number.isFinite(waitMs) && waitMs > 0 && typeof tag === 'string'
      // The revision travels in the body for the conflict checks; only the tag
      // is threaded back through several nested scopes, so it gets a name.
      const query = `session=${encodeURIComponent(sessionId)}${hold ? `&wait=${Math.round(waitMs)}` : ''}`
      const response = await fetch(`/swarm/api/state?${query}`, { headers })
      if (response.status === 304) return null
      if (!response.ok) throw new Error(`state ${response.status}`)
      const value = await response.json()
      // The tag is the tag of the body now held. It is shared, because the
      // condition it encodes — "this client already has this body" — is a fact
      // about the whole client, not about one pane. It is taken from the
      // response and never derived from the body: only the Host knows what
      // else went into it.
      const sent = response.headers.get('etag')
      if (typeof sent === 'string' && sent !== '') tags.set(sessionId, sent)
      cache.set(sessionId, value)
      // The server owns `triggerRow`; this browser only caches the answer. A
      // changed value cannot be applied mid-session — the claim was made at
      // boot — so it reboots once and finds the cache already correct.
      if (rememberTriggerRow(value?.config?.triggerRow)) {
        globalThis.location?.reload()
      }
      return value
    }

    async function post(sessionId, suffix, body) {
      // Optimistic concurrency, the standard way: state the revision this write
      // was based on, and let the Host refuse it with 412 when somebody else
      // moved the board first. `null` means "no precondition" (sends, reads).
      const headers = { 'content-type': 'application/json' }
      let payload = body ?? {}
      if (body !== null && typeof body === 'object' && typeof body.expect === 'string') {
        const { expect, ...rest } = body
        payload = rest
        headers['if-match'] = expect
      }
      const response = await fetch(`/swarm/api/${suffix}?session=${encodeURIComponent(sessionId)}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      })
      if (response.status === 412) {
        const stale = await response.json().catch(() => ({}))
        const conflict = new Error(`${suffix} conflicted`)
        conflict.conflict = true
        conflict.state = stale
        throw conflict
      }
      if (!response.ok) {
        // A rejected request carries its reason in the body; a bare
        // "create 400" tells the operator nothing about which rule was broken.
        const detail = await response.json().catch(() => null)
        const reason = detail !== null && typeof detail === 'object' && typeof detail.error === 'string'
          ? detail.error
          : ''
        throw new Error(reason === '' ? `${suffix} ${response.status}` : reason)
      }
      const value = await response.json()
      // The Host answers 200 for refusals too, so a rejected write must not be
      // mistaken for a saved one: every caller awaits this and would otherwise
      // pull a snapshot that never changed.
      if (value !== null && typeof value === 'object' && value.ok === false) {
        throw new Error(typeof value.error === 'string' ? value.error : `${suffix} rejected`)
      }
      return value
    }

    /**
     * The ping sound.
     *
     * A chime, not an alarm: two sine notes a fourth apart, rising, with a soft
     * attack and a short tail. Anything harsher gets muted within a day, and a
     * muted notification is worse than none — the whole point is that an agent
     * can reach a human who is looking at another window.
     *
     * Synthesised rather than shipped as an asset because the plugin has no
     * audio file and no build step to put one in; four lines of WebAudio is a
     * lot less to carry than a wav. Browsers hold an AudioContext suspended
     * until a gesture, so this resumes it on the way in — by the time a member
     * pings, the operator has almost certainly clicked something.
     */
    let audioContext = null
    function chime() {
      const Audio = globalThis.AudioContext ?? globalThis.webkitAudioContext
      if (typeof Audio !== 'function') return
      try {
        audioContext = audioContext ?? new Audio()
        if (audioContext.state === 'suspended') void audioContext.resume().catch(() => {})
        const started = audioContext.currentTime
        for (const [index, frequency] of [880, 1174.66].entries()) {
          const oscillator = audioContext.createOscillator()
          const envelope = audioContext.createGain()
          oscillator.type = 'sine'
          oscillator.frequency.value = frequency
          const at = started + index * 0.11
          envelope.gain.setValueAtTime(0.0001, at)
          envelope.gain.exponentialRampToValueAtTime(0.14, at + 0.012)
          envelope.gain.exponentialRampToValueAtTime(0.0001, at + 0.34)
          oscillator.connect(envelope)
          envelope.connect(audioContext.destination)
          oscillator.start(at)
          oscillator.stop(at + 0.36)
        }
      } catch {
        /* an audio failure must never take the board down */
      }
    }

    /** Pings already sounded, keyed `id:at`. Survives re-renders and re-mounts. */
    const soundedPings = new Set()

    /**
     * A badge that blinks is exactly what this setting exists to stop. Ask once at
     * module load: `matchMedia` is absent in the offscreen renderer, hence the
     * `typeof` guards rather than a bare call.
     */
    const REDUCE_MOTION = typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches === true

    /**
     * A cheap fingerprint of everything the board renders.
     *
     * Polling replaces the snapshot object every round, so `setState` would
     * re-render the whole graph on a timer even when the board has not moved.
     * Comparing the parts that can actually change the picture keeps a quiet
     * board completely still.
     */
    function digest(view) {
      if (view === null || view === undefined) return ''
      const agents = Array.isArray(view.agents) ? view.agents : []
      const groups = Array.isArray(view.groups) ? view.groups : []
      // `rev` is in the fingerprint because a write that changes nothing visible
      // still moves it, and the panel shows revision-sensitive state (the ping
      // tag and the unread pill) that a coordinate-only digest would miss.
      return [
        view.rev ?? '',
        view.seq ?? '',
        agents.length,
        groups.length,
        agents.map((row) => `${row.id}:${row.live === true ? 1 : 0}:${row.status ?? ''}:${row.role ?? ''}`).join(','),
        groups.map((row) => `${row.id}:${row.unread ?? 0}:${row.label ?? ''}`).join(','),
        JSON.stringify(view.positions ?? {}),
        JSON.stringify(view.camera ?? {}),
        JSON.stringify(view.reads ?? {}),
        JSON.stringify(view.pending ?? null),
        view.focus ?? '',
      ].join('|')
    }

    function useBoard(sessionId) {
      // Seed from the cache so a remount paints the last snapshot instead of an
      // empty board: the pane is rebuilt on every Session switch.
      const [state, setState] = useState(() => {
        if (sessionId === null) return null
        return cache.get(sessionId) ?? borrowedBody(sessionId) ?? null
      })
      const [error, setError] = useState(null)
      const alive = useRef(true)
      const inFlight = useRef(0)
      // The last snapshot this pane actually painted, which the digest compares
      // against so a quiet board stays completely still. It is stored together
      // with the Session it came from: `rev` is a per-board counter, so carrying
      // the mark across a Session switch made a board with fewer writes look
      // "older than what is painted" and get dropped on every poll, leaving the
      // previous conversation's graph on screen.
      const painted = useRef(null)
      const paintedValue = () => (painted.current !== null && painted.current.sessionId === sessionId ? painted.current.value : null)

      // The pane is reused, not rebuilt, when the Sidebar follows the user to
      // another Session: `useState`'s initializer above runs once, so `state`
      // stayed on the previous conversation's board while `pull` was already
      // talking to the new one. If the new Session still had a tag, the poll
      // came back 304, `pull` returned without painting, and the graph of the
      // Conversation you just left stayed on screen — moving a node in it then
      // wrote that board's coordinates and made the mismatch obvious.
      //
      // Handing the cached body over explicitly is what makes the switch real;
      // dropping the tag when there is no body is what keeps a 304 honest.
      useEffect(() => {
        if (sessionId === null) {
          painted.current = null
          setState(null)
          setError(null)
          return
        }
        const heldBody = cache.get(sessionId) ?? borrowedBody(sessionId)
        painted.current = heldBody === null ? null : { sessionId, value: heldBody }
        // No body for this Session means the tag cannot be honoured: it claims
        // we already have a revision we have never downloaded.
        if (heldBody === null) forgetTag(sessionId)
        setState(heldBody)
        setError(null)
      }, [sessionId])

      const pull = useCallback(async (options) => {
        if (!sessionId) return
        const force = options !== null && typeof options === 'object' && options.force === true
        // A forced pull is a read on demand — after a send, a prune, a drop.
        // It asks the Host for an answer right now; an ordinary pull is happy
        // to wait for one.
        const wait = force ? 0 : HOLD_MS
        const ticket = ++inFlight.current
        try {
          const fetched = await getState(sessionId, wait)
          // A slow reply must not overwrite a newer one, and a reply for a
          // board we already navigated away from must not land at all.
          if (!alive.current || ticket !== inFlight.current) return
          // A 304 is not "nothing to do". The tag is shared by every pane, so
          // when one pane downloads revision N the others are answered 304 from
          // then on — and because each pane paints from its own copy, returning
          // here left them stranded on whatever they last downloaded. Their
          // poll was still a success, so the body to paint is the one now in
          // the shared cache.
          const value = fetched === null ? (cache.get(sessionId) ?? null) : fetched
          if (value === null) {
            if (alive.current && ticket === inFlight.current) setError(null)
            return
          }
          // Nothing to paint: this pane is already showing exactly this body.
          // A forced pull (after a send, a prune, a drop) always repaints,
          // because the caller is about to look at the result.
          const last = paintedValue()
          if (!force && last !== null && digest(value) === digest(last)) {
            setError(null)
            return
          }
          painted.current = { sessionId, value }
          setState(value)
          setError(null)
        } catch (cause) {
          if (alive.current && ticket === inFlight.current) setError(String(cause?.message ?? cause))
        }
      }, [sessionId])

      useEffect(() => {
        alive.current = true
        void pull()

        // The poll is a loop, not an interval: a held request already answers
        // the moment the board moves, so the only thing left to schedule is
        // when to park again — and that is "as soon as the last one returned".
        // A fixed interval would have stacked holds on top of each other.
        //
        // Nothing on screen means nothing to poll for; a hidden window would
        // otherwise keep a socket open for as long as it is minimised.
        let timer = 0
        let stopped = false
        const schedule = (delay) => {
          if (stopped || timer !== 0) return
          timer = window.setTimeout(() => {
            timer = 0
            void tick()
          }, delay)
        }
        const tick = async () => {
          if (stopped) return
          if (typeof document !== 'undefined' && document.hidden === true) {
            schedule(IDLE_MS)
            return
          }
          await pull()
          // A notch of delay after a real answer, so a board that is changing
          // constantly cannot turn into a request storm; a held answer that
          // timed out parks again straight away.
          schedule(POLL_MS)
        }
        const onVisible = () => {
          if (typeof document === 'undefined') return
          if (document.hidden === true) return
          if (timer === 0) {
            timer = window.setTimeout(() => {
              timer = 0
              void tick()
            }, 0)
          }
        }

        schedule(0)
        document.addEventListener('visibilitychange', onVisible)
        return () => {
          alive.current = false
          stopped = true
          if (timer !== 0) window.clearTimeout(timer)
          timer = 0
          document.removeEventListener('visibilitychange', onVisible)
        }
      }, [pull])

      return { state, error, pull }
    }

    /* ----------------------------------------------------------- utils --- */

    /**
     * The id without its `session-` prefix.
     *
     * The board stores whatever `startActivation` reported for a child, the
     * Shell keys the same Session as `session-<uuid>`, and the pane is handed
     * whichever spelling the Sidebar happened to adopt. Comparing the raw
     * strings made the ring miss its own node depending on which path the id
     * arrived by, so identity is decided on the bare uuid.
     */
    function bareId(id) {
      const raw = String(id ?? '')
      return raw.startsWith('session-') ? raw.slice('session-'.length) : raw
    }

    /**
     * Is this element actually laid out?
     *
     * The Sidebar keeps a pane per Session, and an inactive tab is usually still
     * mounted — just `display:none`. Such a pane still renders, still polls, and
     * would happily "acknowledge" a ping the operator has never seen; the badge
     * then flashes for exactly one frame in the tab they *are* looking at.
     *
     * A hidden subtree has no client rects, so that is the test. `null` means
     * there is no DOM at all (the offscreen probes), and there we say yes: an
     * absent element is not evidence of an invisible one.
     */
    function onScreen(el) {
      if (el === null || el === undefined) return true
      if (typeof el.getClientRects !== 'function') return true
      return el.getClientRects().length > 0
    }

    /* ---------------------------------------------------------- glyphs --- */

    /**
     * The mark in the middle of a node.
     *
     * A single initial stopped working once the board had more than a handful of
     * members: `r` covered researcher, reviewer and responder, and two leads got
     * the same letter as each other. What a node has to say before anything else
     * is *what kind of thing it is*, so the face carries a glyph and the word
     * under it carries the name.
     *
     * Every path is drawn in a 24×24 box with a 1.6px round stroke, so the whole
     * set can be rendered by one `path` element and one transform — no per-icon
     * attributes, no fill rules to disagree about. The shapes are chosen for
     * legibility at 20px: no detail thinner than a stroke, no enclosed hole
     * smaller than 4px, nothing that turns to mush when the two ends of a
     * quarter arc are 6px wide.
     */
    const GLYPHS = {
      // --- who people are ------------------------------------------------
      // A crown: whoever the others hang off.
      crown: 'M3.5 8.5 L7.5 12.5 L12 5.5 L16.5 12.5 L20.5 8.5 L19 19.5 H5 Z',
      // A person: the conversation you are looking at.
      person: 'M12 11.2 A3.4 3.4 0 1 0 12 4.4 A3.4 3.4 0 1 0 12 11.2 Z M5.5 20.5 C5.5 16.2 8.4 13.8 12 13.8 C15.6 13.8 18.5 16.2 18.5 20.5',
      // A magnifier: goes and looks things up.
      search: 'M10.8 17.1 A6.3 6.3 0 1 0 10.8 4.5 A6.3 6.3 0 1 0 10.8 17.1 Z M15.4 15.4 L20.5 20.5',
      // A gear: turns somebody else's crank until the work is done. Six teeth,
      // not eight — at 19px an eight-tooth outline is a starburst, and the hole
      // in the middle has to stay open for it to read as a wheel at all.
      // A terminal prompt: the one that runs things. It was a gear for two
      // revisions and never survived — six teeth at 19px collapse into a sun,
      // and against a busy node's amber face the rim disappears entirely. Two
      // strokes read at any size.
      run: 'M3.8 6.8 L9.7 12 L3.8 17.2 M12.6 17.2 H20.2',
      // A shield with a tick: reads a draft and passes judgement on it.
      shield: 'M12 3.2 L19.4 6.1 V11.9 C19.4 16.6 16.3 19.7 12 20.9 C7.7 19.7 4.6 16.6 4.6 11.9 V6.1 Z M8.4 11.9 L11 14.5 L16 9.2',
      // A pen: writes the thing rather than checking it.
      pen: 'M4.5 19.5 L5.6 15.2 L15.6 5.2 L18.8 8.4 L8.8 18.4 Z M14.2 6.6 L17.4 9.8',

      // --- what things are -----------------------------------------------
      // A crowd: three units tied to each other. Bare dots read as dice — the
      // triangle is what makes it a group rather than a scatter.
      group: 'M12 3.5 A2.3 2.3 0 0 1 12 8.1 A2.3 2.3 0 0 1 12 3.5 Z M5.4 15.1 A2.3 2.3 0 0 1 5.4 19.7 A2.3 2.3 0 0 1 5.4 15.1 Z M18.6 15.1 A2.3 2.3 0 0 1 18.6 19.7 A2.3 2.3 0 0 1 18.6 15.1 Z M10.9 7.8 L6.5 15.4 M13.1 7.8 L17.5 15.4 M7.7 17.4 H16.3',
      // A speech bubble: this node is a message thread, not a worker.
      bubble: 'M4.6 4.8 H19.4 A1.7 1.7 0 0 1 21.1 6.5 V15 A1.7 1.7 0 0 1 19.4 16.7 H11.2 L6.4 20.6 V16.7 H4.6 A1.7 1.7 0 0 1 2.9 15 V6.5 A1.7 1.7 0 0 1 4.6 4.8 Z',
      // A ticked box: a unit of work.
      task: 'M4.8 4.8 H19.2 V19.2 H4.8 Z M8.4 12.2 L11.2 15 L16 9.4',
      // A cube: something that gets built and shipped.
      box: 'M12 3 L20 7.4 V16.6 L12 21 L4 16.6 V7.4 Z M4 7.4 L12 11.8 L20 7.4 M12 11.8 V21',
      // A stack of discs: memory, an archive, a store.
      store: 'M4 6.6 C4 4.6 7.6 3 12 3 C16.4 3 20 4.6 20 6.6 C20 8.6 16.4 10.2 12 10.2 C7.6 10.2 4 8.6 4 6.6 Z M4 6.6 V17.4 C4 19.4 7.6 21 12 21 C16.4 21 20 19.4 20 17.4 V6.6 M4 12 C4 14 7.6 15.6 12 15.6 C16.4 15.6 20 14 20 12',
      // A page: a document, a spec, a report.
      doc: 'M6 3 H14 L19 8 V21 H6 Z M14 3 V8 H19',
      // Two placeholders, and they mean different things.
      //
      // `broken` is a picture that was asked for and did not arrive: the frame is
      // there, the slash is through it. It has to look like a *failed* picture
      // rather than an absent one, because the answer is different — the URL is
      // wrong, not the node.
      broken: 'M4 5 H20 V19 H4 Z M5.6 16.6 L10.2 11.6 L13.2 15 L15.6 12.4 L18.4 16.6 M4.6 19.6 L19.4 4.4',
      // `unknown` is nothing to draw at all: no picture, and a role that yields
      // neither a mark nor an initial. A question mark is the honest placeholder
      // — it says "there is supposed to be something here" without pretending to
      // know what.
      unknown: 'M6.9 9.1 A5.1 5.1 0 1 1 17.1 9.1 C17.1 12.2 12 12.9 12 16.4 M12 20.2 H12.02',
    }

    /**
     * Which glyph a role gets.
     *
     * Role names are free text — `startActivation` passes through whatever the
     * caller wrote, and people write `researcher`, `research`, `finder`, `scout`
     * for the same job. So this matches substrings, in order, and falls back to
     * the initial letter rather than inventing a mark that means nothing.
     */
    const GLYPH_BY_ROLE = [
      [/human|you|user|我|你/i, 'person'],
      [/lead|leader|boss|chief|owner|head|头|主|队长|指挥/i, 'crown'],
      [/critic|review|judge|审核|评|审/i, 'shield'],
      [/research|search|finder|scout|explore|调研|研究|检索|探/i, 'search'],
      [/write|writer|author|draft|editor|文档|撰写|编/i, 'pen'],
      [/group|team|circle|队伍|群/i, 'group'],
      [/reply|respond|message|chat|答|回/i, 'bubble'],
      [/store|memory|archive|index|db|库|记忆|存/i, 'store'],
      [/doc|file|page|spec|report|报告|文件/i, 'doc'],
      [/build|worker|engine|tool|dev|exec|执行|工程|构建/i, 'run'],
      [/task|job|queue|todo|任务|队列/i, 'task'],
      [/box|package|ship|release|打|发布|包/i, 'box'],
    ]

    /**
     * Which mark a node wears.
     *
     * Two sources, in this order: an explicitly chosen preset, then whatever the
     * role happens to say. The preset exists because the role was doing double
     * duty — it is both the name people read and the string the mark is derived
     * from — so renaming a node silently changed its face. Choosing a mark pins
     * it and leaves the name free.
     */
    // What the browser said about each picture URL. A failed <image> renders
    // nothing at all — no error event reaches the DOM, no placeholder appears —
    // so the only way to find out is to load the same URL separately and
    // remember the answer for every pane to read.
    const faceState = new Map()
    const facePending = new Set()

    function glyphFor(node) {
      if (node.id === 'human') return 'person'
      const preset = node.avatar?.name
      if (typeof preset === 'string' && GLYPHS[preset] !== undefined) return preset
      const role = String(node.role ?? '')
      for (const [pattern, name] of GLYPH_BY_ROLE) {
        // A mapping with no path behind it is a typo, not a choice: fall through
        // to the letter instead of drawing an empty <path> that silently renders
        // a blank face.
        if (pattern.test(role) && GLYPHS[name] !== undefined) return name
      }
      return null
    }

    /* ------------------------------------------------------------ glow --- */

    /** How far a node's light reaches, in world units. The body is 30. */
    const GLOW_R = 96

    /**
     * Normalised falloff, [fraction of GLOW_R, fraction of peak].
     *
     * It used to be sampled every 2% of the radius, fifty-one stops, on the
     * theory that a coarse table makes the polygon's corners visible as rings.
     * Measured, that theory did not hold: 8, 16 and 51 stops all land within
     * 0.12 of a colour level of the analytic gaussian, and all three leave the
     * same 35px flat run in the tail. The stop count was never the artefact —
     * the 8-bit quantisation was, and no number of stops can fix that.
     *
     * So the table is coarse again, eleven stops, and `#grain` does the work
     * the stops were pretending to do: it perturbs each pixel by a level or
     * two so the flat runs break up. Measured, the longest flat run falls from
     * 35px to single digits, which is the difference between a visible edge and
     * a slightly grainy ramp.
     *
     * `sigma` sets how far the light carries: 0.45 puts the body's rim (31% of
     * `GLOW_R`) at ~62% of peak and still leaves ~2% at 90% of the reach.
     */
    const GLOW_FALLOFF = (() => {
      const sigma = 0.45
      const steps = 10
      const table = []
      for (let i = 0; i <= steps; i += 1) {
        const at = i / steps
        // The final stop is forced to 0: a gradient that ends at 0.007 instead of
        // 0 leaves a hairline where the circle simply stops existing.
        table.push([at, i === steps ? 0 : Math.exp(-((at / sigma) ** 2))])
      }
      return table
    })()

    /**
     * A 64x64 tile of +/-1..2 level noise, half lightening and half darkening,
     * stored as a PNG data URI. Generated once with numpy (random sign, random
     * 1-3 alpha, 50/50 split so the mean is untouched) and pasted here because
     * an SVG cannot synthesise noise without a filter, and a filter is exactly
     * the thing that would cost more than the gradient it is dithering.
     */
    const GRAIN_URI = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAADnklEQVR42m1X7Y5rQQgCp+//xqP3xwWXTrrJpic986GAaAngACAAzMwFQJKcmSEJAJwZAmj8/ysAQ3L8rO8J4M7MAXBJQs+t40p7AKBmZgD05/8nLnWbXl6SXgRtHF0yAHpmzt8WcGaaZDlQbZ1fl/vMmWHp0FKWiMwaQPkSZeNMjw4Yo+OASRbJ42C8T+vowGYGJMsQji6kKJjI8KUDzvIHaiMa4GAUXGvtkOyZaQUxRsCRQ1nBz6LHgTIQQQR+AZxA0dS0no/3m1X/V2RirpZnRcu4sJXhHqas6c9HpEfr7swwgvaaLkVfuvwKHvPtgIxI6fsjWC24rRQFN0LEVJmKRYfkATAfEe4qoBbDNLjMjIT+VqhZojprA3XwDiTO8b4qq9EUuD4tVR2I5P7RgbPZO5Rpitu8lxPUOjLKEBH1DT47BGShwvC7pH7w70owCkXyBjXjMiyv8+XK2lDZIyqyvOEdDJV3KL0ef/HlN2htU3BnxgLKMqkwGUN/w6qNgoVbEmfF+0UvnPAo2aKcKjxlD6ygYg0oHc/9Q9/5XZ7VobFFz4iS7ArOb9T6WLlhVh0c2zfskE1yudXa1ntb9tWeTJg+MEUygqjSEcPbKyjq4LkjU4rOvcx1r+cW5fho84nSM343snPJlTJCOF0Kz25oT+gIhjrnht+0RWYeXYqG2+KpEOdXf/fhvvipe/x19EX5uGkBqNLFFRbsFruerXf1NJSO+p/4X4eM+YDhJzeC+4Kf2sTn0g5Zz1vzvtSCDGE6Y4Qdn6DpIqI9OfkEbJnxTj7WQ3ZKXU5VQzawiUFlu6x1QA0eHRe4GvBMScfW+oxbr3kh0Fkrz4Hmz51nFzBGrhXgU1Y7KqlCTCEfikwTSO6gowRy5APJw8jaVGQDmUcTW4opUHfDbLsK/kZfMK+utpsdjFFO/QRgbhOFayvNgTNK8Ets0gXCXxxEZzesZ8xGTEr1QFzxWeEdrqobgjsxsHwNvm7Hrs+JMuyY4w1X/xKYG0sY1jwammduQMyU247N8UJowcfGE2hdtfATMx6eHy+M3j8xlucAS4YZTXi+jaKi3FagjwbOMzUz5oPkO89fQeY049b7/u7r+HGylh1ZdAj4q8YtYI9fbk5RSdtkPIxOKNvY1ztwut8/3fNLxO4xnnxStDK6tgYmIDPUFTXbz9z3NRE/Sv+y7fw1FdR20A4C+NgUAg0+jYUxTmUbPoFKNhxXVoVjpn1b1PgHUTk7jsDq88cAAAAASUVORK5CYII='

    function clockOf(sendTime) {
      const date = new Date(sendTime)
      return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
    }

    function agoOf(sendTime) {
      if (!sendTime) return '—'
      const gap = Date.now() - sendTime
      if (gap < 60000) return `${Math.max(1, Math.round(gap / 1000))}s`
      if (gap < 3600000) return `${Math.round(gap / 60000)}m`
      return `${Math.round(gap / 3600000)}h`
    }

    /* ----------------------------------------------------------- graph --- */

    /** Structure links (parent → child) plus the traffic that is still unanswered. */
    function buildGraph(state) {
      const agents = state?.agents ?? []
      const groups = state?.groups ?? []

      const nodes = [{ id: 'human', role: t('you'), parentId: null, live: true, status: 'idle' }]
      for (const agent of agents) {
        nodes.push({
          id: agent.id,
          role: agent.role,
          parentId: agent.parentId === 'human' ? 'human' : agent.parentId ?? 'human',
          live: agent.live !== false,
          status: agent.status ?? (agent.live === false ? 'asleep' : 'idle'),
          // The graph is a projection, so anything the renderer reads has to be
          // copied through deliberately. An avatar that stops here is a picture
          // the board has and the screen never shows.
          avatar: agent.avatar,
        })
      }
      const known = new Set(nodes.map((node) => node.id))
      const parentOf = new Map(nodes.map((node) => [node.id, node.parentId]))

      // Structure: every child hangs off its parent, and the human sits at the
      // root. These arrows are permanent — they say who made whom.
      const links = []
      for (const node of nodes) {
        if (node.parentId === null || !known.has(node.parentId)) continue
        links.push({ key: `${node.parentId}>${node.id}`, from: node.parentId, to: node.id })
      }

      // Traffic: a hand-off that nobody has taken yet. The Host raises one when a
      // message reaches someone and drops it once that someone has had its turn,
      // so the arrow goes away even when the answer is an action rather than a
      // message.
      const pending = []
      for (const row of Array.isArray(state?.pending) ? state.pending : []) {
        if (!known.has(row.from) || !known.has(row.to)) continue
        pending.push({
          key: `${row.from}>${row.to}`,
          from: row.from,
          to: row.to,
          label: row.label ?? '',
          at: row.at,
          birth: parentOf.get(row.to) === row.from,
        })
      }

      return { nodes, links, pending }
    }

    const W = 1240
    const H = 760

    /** A radial tree: the human sits at the middle, members ring out by depth. */
    function place(nodes, width, height) {
      const W = width
      const H = height
      // Deterministic: siblings are drawn in id order, never in arrival order.
      nodes = [...nodes].sort((a, b) => String(a.id).localeCompare(String(b.id)))
      const known = new Set(nodes.map((node) => node.id))
      const kids = new Map(nodes.map((node) => [node.id, []]))
      const roots = []
      for (const node of nodes) {
        const parent = node.parentId
        if (parent !== null && parent !== node.id && known.has(parent)) kids.get(parent).push(node.id)
        else roots.push(node.id)
      }

      const leaves = new Map()
      const weigh = (id) => {
        const list = kids.get(id) ?? []
        if (list.length === 0) {
          leaves.set(id, 1)
          return 1
        }
        let sum = 0
        for (const child of list) sum += weigh(child)
        leaves.set(id, sum)
        return sum
      }
      for (const root of roots) weigh(root)

      const single = roots.length === 1
      const reach = Math.min(W, H) * 0.44
      const tall = Math.max(1, deepest(nodes, kids))
      const radiusOf = (depth) => (depth === 0 && single ? 0 : reach * (depth / tall))
      const at = new Map()

      const walk = (id, depth, start, end) => {
        const mid = (start + end) / 2
        const angle = -Math.PI / 2 + mid * Math.PI * 2
        const radius = radiusOf(depth)
        at.set(id, {
          x: W / 2 + Math.cos(angle) * radius,
          y: H / 2 + Math.sin(angle) * radius,
        })
        const list = kids.get(id) ?? []
        const total = list.reduce((sum, child) => sum + (leaves.get(child) ?? 1), 0)
        if (total === 0) return
        let cursor = start
        for (const child of list) {
          const span = (end - start) * ((leaves.get(child) ?? 1) / total)
          walk(child, depth + 1, cursor, cursor + span)
          cursor += span
        }
      }

      const total = roots.reduce((sum, id) => sum + (leaves.get(id) ?? 1), 0) || 1
      let cursor = 0
      for (const root of roots) {
        const span = (leaves.get(root) ?? 1) / total
        walk(root, 0, cursor, cursor + span)
        cursor += span
      }
      return fitToFrame(at, width, height, roots)
    }

    /** Blank space kept around the drawing, in world units. */
    const FIT_PAD = 56
    /** How far one axis may be squashed relative to the other. */
    const FIT_SPREAD = 1.9
    /** Ceiling, so a two-node board is not blown up into a poster. */
    const FIT_CAP = 3.4

    /**
     * Spread the finished drawing over the frame it is drawn in.
     *
     * The radial layout sizes itself from the *depth* of the tree, so a board
     * two levels deep came out a third of the panel wide and left the rest of
     * it empty. Scaling the finished coordinates, rather than the radii, keeps
     * the topology and the spacing ratios intact while letting a small swarm
     * fill its frame.
     *
     * The root stays at the middle of the frame instead of the *bounding box*
     * being centred: a single chain running off to one side would otherwise
     * drag the human — the one node that carries the whole picture — out of
     * the middle and towards a corner of its own diagram.
     *
     * Each direction is measured from the root separately. A tree that only
     * grows up and to the right has no claim on the room below and to the left,
     * so charging it for that room was what kept the drawing small.
     */
    function fitToFrame(at, width, height, roots) {
      if (at.size === 0) return at
      const anchor = roots.length === 1 ? at.get(roots[0]) : undefined
      let originX = 0
      let originY = 0
      if (anchor !== undefined) {
        originX = anchor.x
        originY = anchor.y
      } else {
        for (const point of at.values()) {
          originX += point.x
          originY += point.y
        }
        originX /= at.size
        originY /= at.size
      }

      let left = 0
      let right = 0
      let up = 0
      let down = 0
      for (const point of at.values()) {
        left = Math.max(left, originX - point.x)
        right = Math.max(right, point.x - originX)
        up = Math.max(up, originY - point.y)
        down = Math.max(down, point.y - originY)
      }
      // A lone node has no extent: it belongs in the middle, full stop.
      if (left === 0 && right === 0 && up === 0 && down === 0) {
        const only = new Map()
        for (const id of at.keys()) only.set(id, { x: width / 2, y: height / 2 })
        return only
      }

      const halfX = Math.max(left, right)
      const halfY = Math.max(up, down)
      const roomX = Math.max(1, width / 2 - FIT_PAD)
      const roomY = Math.max(1, height / 2 - FIT_PAD)
      let scaleX = halfX > 0 ? roomX / halfX : 0
      let scaleY = halfY > 0 ? roomY / halfY : 0
      // A tree that lies along one axis says nothing about the other; give it
      // the axis it has, so circles stay circles instead of becoming ellipses.
      if (scaleX === 0) scaleX = scaleY
      if (scaleY === 0) scaleY = scaleX
      const skew = Math.max(scaleX / scaleY, scaleY / scaleX)
      if (skew > FIT_SPREAD) {
        const k = Math.sqrt(skew / FIT_SPREAD)
        scaleX /= k
        scaleY /= k
      }
      const biggest = Math.max(scaleX, scaleY)
      if (biggest > FIT_CAP) {
        scaleX *= FIT_CAP / biggest
        scaleY *= FIT_CAP / biggest
      }
      const out = new Map()
      for (const [id, point] of at) {
        out.set(id, {
          x: width / 2 + (point.x - originX) * scaleX,
          y: height / 2 + (point.y - originY) * scaleY,
        })
      }
      return out
    }

    function deepest(nodes, kids) {
      let best = 0
      const visit = (id, depth) => {
        best = Math.max(best, depth)
        for (const child of kids.get(id) ?? []) visit(child, depth + 1)
      }
      for (const node of nodes) {
        if (node.parentId === null) visit(node.id, 0)
      }
      return best
    }

    /* ------------------------------------------------------------- card --- */

    /**
     * What the board knows about one member, expressed for the card.
     *
     * Everything here is derived from the snapshot the pane already holds — no
     * extra request, so the card can never disagree with the graph behind it.
     */
    function memberFacts(state, id) {
      const agents = Array.isArray(state?.agents) ? state.agents : []
      const row = agents.find((agent) => bareId(agent.id) === bareId(id)) ?? null
      // The human is not an agent row, but it is still a node on the board.
      const role = id === 'human' ? t('you') : (row?.role ?? String(id))
      const status = id === 'human'
        ? 'idle'
        : (row?.status ?? (row?.live === false ? 'asleep' : 'idle'))
      // Which conversations this member can actually be reached in. A two-person
      // conversation is named after whoever is on the *other* end of it relative
      // to the member being described — the board's own `label` is named from
      // the viewing session's side, and on a card about somebody else that would
      // answer "who is this node talking to" with the node's own name. Anything
      // wider keeps its own label, because that label is the only name it has.
      // `/state` hands groups a `members: [{ id, role }]` roster, but the board
      // file on disk only carries `memberIds`. Resolve either shape here so the
      // same facts fall out of a file read as out of a poll — the offscreen
      // renderer loads boards straight from disk and would otherwise draw every
      // card with no conversations on it.
      const rosterOf = (group) => {
        if (Array.isArray(group?.members)) return group.members
        const ids = Array.isArray(group?.memberIds) ? group.memberIds : []
        return ids.map((memberId) => ({
          id: String(memberId),
          role: String(agents.find((agent) => bareId(agent.id) === bareId(memberId))?.role ?? ''),
        }))
      }
      // error > waiting > running > idle > asleep — a reader wants to know where
      // something is wrong before where something is busy.
      const STATE_RANK = { error: 0, waiting: 1, running: 2, idle: 3, asleep: 4 }
      const groupState = (list) => {
        let best = 'asleep'
        for (const member of list) {
          const row = agents.find((agent) => bareId(agent.id) === bareId(member.id))
          const status = typeof row?.status === 'string' ? row.status : 'asleep'
          if ((STATE_RANK[status] ?? 4) < (STATE_RANK[best] ?? 4)) best = status
        }
        return best
      }
      const groups = (Array.isArray(state?.groups) ? state.groups : [])
        .filter((row) => rosterOf(row).some((m) => bareId(m.id) === bareId(id)))
        .map((row) => {
          const list = rosterOf(row)
          const people = list.filter((m) => bareId(m.id) !== 'human')
          // The counterpart is whoever is *not* this node, the human included:
          // "researcher — 你" is a true answer, "researcher — researcher" is not.
          const other = list.find((m) => bareId(m.id) !== bareId(id)) ?? people[0] ?? null
          const fallback = String(
            row.label
            ?? row.name
            ?? (people.length > 0 ? people.map((m) => String(m.role ?? '')).filter((name) => name !== '').join(' · ') : '')
            ?? String(row.id ?? '').slice(0, 8),
          ) || String(row.id ?? '').slice(0, 8)
          // The human has no agent row, so its role is empty. Without this the
          // two-person rule below falls through to the stored name and prints
          // "lead · You" — the board's own phrasing, which is written from one
          // particular Session's point of view and reads wrong on any other.
          const named = other === null
            ? ''
            : String(other.role ?? '') || (bareId(other.id) === 'human' ? t('you') : '')
          return {
            id: String(row.id ?? ''),
            label: list.length === 2 && named !== '' ? named : fallback,
            size: list.length,
            // A conversation does not have a state of its own, but the panel's
            // rows all start with a status glyph, so this one carries the most
            // urgent state anywhere inside it. Ranking is error > waiting >
            // running > idle > asleep: the reader wants to know where something
            // is wrong before where something is busy.
            status: groupState(list),
          }
        })
      return {
        id,
        role,
        status,
        groups,
        live: id === 'human' ? true : row?.live !== false,
        known: id === 'human' || row !== null,
        parentId: row?.parentId ?? (id === 'human' ? null : 'human'),
      }
    }

    /**
     * The member card, opened by right-clicking a node.
     *
     * A press on the right used to do exactly what a left click did, so the node
     * had no way to say what it was without navigating away from it. The card is
     * the read-only half — role, state, traffic, last line — and `Open` is the
     * only thing that leaves.
     */
    function MemberCard(props) {
      const { facts, anchor, onClose, onOpen } = props
      const [hover, setHover] = useState(false)
      if (facts === null) return null
      const dot = facts.status === 'error'
        ? '#ef4444'
        : facts.status === 'running'
          ? '#facc15'
          : facts.live
            ? '#22c55e'
            : '#71717a'
      const row = (label, value, mono) => h('div', {
        style: { display: 'flex', gap: 10, alignItems: 'baseline', lineHeight: 1.6 },
      },
      h('span', {
        // 72, not 62: "最后一次出声" is six glyphs and broke onto two lines in the
        // 62px column, which pushed the label clear of its own value.
        style: { flex: 'none', width: 72, color: C.faint, fontSize: 10, letterSpacing: '0.05em', textTransform: 'uppercase' },
      }, label),
      h('span', {
        style: {
          minWidth: 0,
          fontSize: 12,
          color: C.text,
          wordBreak: 'break-word',
          fontFamily: mono ? MONO : 'inherit',
          fontVariantNumeric: 'tabular-nums',
        },
      }, value))
      // One line of the conversation list: title on the left, quiet meta on the
      // right, chevron at the end. It only became a button once something was
      // actually wired to it — a control that looks pressable and does nothing is
      // worse than a line that looks like it will become one.
      const groupRow = (key, label, meta, options) => {
        const usable = typeof options?.onPick === 'function'
        const active = options?.active === true
        return h('div', {
          key,
          title: options?.title,
          'data-swarm-row': key,
          ...(usable ? {
            role: 'button',
            tabIndex: 0,
            onClick: options.onPick,
            onKeyDown: (event) => {
              if (event.key !== 'Enter' && event.key !== ' ') return
              event.preventDefault()
              options.onPick()
            },
          } : {}),
          style: {
            ...ROW_BASE,
            gap: 8,
            minWidth: 0,
            padding: '4px 6px',
            borderRadius: RADIUS_SM,
            // Only the pinned row gets an inline background. Writing
            // `background: transparent` on the others would beat the `:hover` rule
            // in the stylesheet — inline always wins — and the rows would silently
            // never light up.
            ...(active ? { background: C.bg } : {}),
            ...(usable ? { cursor: 'pointer' } : {}),
          },
        },
      h('span', {
        style: {
          flex: 1,
          minWidth: 0,
          font: FONT_XS_13,
          color: active ? C.text : C.muted,
          ...ELLIPSIS,
        },
      }, label),
      meta === ''
        ? null
        : h('span', {
          style: { flex: 'none', color: LABEL_TERTIARY, font: FONT_XXS_12, fontVariantNumeric: 'tabular-nums' },
        }, meta),
      // The same 16px chevron the panel's own rows use, not a '›' character: the
      // glyph varies by font and never quite sits on the text baseline.
      glyphCell(rowChevron()))
      }
      // Anchored to the pointer, nudged back inside the frame when the node sits
      // near an edge — the card is small enough to place outright rather than to
      // measure and flip after layout.
      const CARD_W = 248
      // Tall enough for the widest the card gets: five conversation rows plus a
      // preview. Only used to nudge the card back inside the frame, so an
      // over-estimate costs nothing and an under-estimate lets it hang off the
      // bottom edge.
      const CARD_H = 372
      // How many memberships a card lists before it says +N: enough to show a
      // member's usual places, few enough that the card stays a card.
      const GROUPS_SHOWN = 4
      const left = Math.max(8, Math.min(anchor.x + 14, anchor.width - CARD_W - 8))
      const top = Math.max(8, Math.min(anchor.y + 14, anchor.height - CARD_H - 8))
      return h('div', {
        style: {
          position: 'absolute',
          left,
          top,
          width: CARD_W,
          zIndex: 20,
          ...COL_BASE,
          gap: 8,
          padding: '11px 12px 10px',
          borderRadius: 12,
          border: `1px solid ${C.line}`,
          background: C.raised,
          boxShadow: '0 18px 42px rgba(0,0,0,.55)',
          color: C.text,
          fontSize: 12.5,
        },
        // The card sits over the canvas, so its own presses must not reach the
        // pan gesture underneath and drag the world while the card is read.
        onMouseDown: (event) => {
          if (typeof event.stopPropagation === 'function') event.stopPropagation()
        },
        onContextMenu: (event) => {
          if (typeof event.preventDefault === 'function') event.preventDefault()
          if (typeof event.stopPropagation === 'function') event.stopPropagation()
        },
      },
      rowHoverStyle(),
      h('div', { style: { ...ROW_BASE, gap: 8, minWidth: 0 } },
        h('span', { style: { flex: 'none', width: 8, height: 8, borderRadius: 999, background: dot } }),
        h('span', {
          style: {
            flex: 1,
            minWidth: 0,
            fontWeight: 650,
            fontSize: 13,
            ...ELLIPSIS,
          },
        }, facts.role),
        h('button', {
          type: 'button',
          title: t('close'),
          onClick: onClose,
          style: {
            flex: 'none',
            width: 20,
            height: 20,
            padding: 0,
            border: 'none',
            borderRadius: 6,
            background: 'transparent',
            color: C.faint,
            font: 'inherit',
            fontSize: 14,
            lineHeight: 1,
            cursor: 'pointer',
          },
        }, '×')),
      h('div', { style: { ...COL_BASE, gap: 2 } },
        row(t('role'), facts.role),
        // A node can only be opened from the graph, so a card always has a row
        // behind it; the dash is for the impossible case, and says less than a
        // word that would have to be explained.
        row(t('status'), facts.known ? facts.status : '—'),
        // The id is what `/send`, the board file and every log line actually
        // refer to. A card that only shows the role cannot be matched back to a
        // node once two members share a name — and on a real board they do.
        h('div', {
          style: { display: 'flex', gap: 10, alignItems: 'baseline', lineHeight: 1.45, paddingTop: 2 },
        },
        h('span', {
          style: { flex: 'none', width: 62, color: C.faint, fontSize: 10, letterSpacing: '0.05em', textTransform: 'uppercase' },
        }, t('nodeId')),
        h('span', {
          style: {
            minWidth: 0,
            fontSize: 11,
            lineHeight: 1.45,
            color: C.muted,
            fontFamily: MONO,
            wordBreak: 'break-all',
            userSelect: 'text',
          },
        }, facts.id))),
      // Which conversations this member can actually be reached in. The names
      // follow the strip's rule — a two-person conversation is named after the
      // other party, anything wider by its own label — so a row here and a tab
      // down there read as the same conversation.
      //
      // Rows, not chips. This is going to become the filter for the transcript
      // below: picking a conversation narrows the message list to it, and a pill
      // is a label you cannot press a chevron onto. The rows follow the same
      // shape as the panel's own lists — title, quiet meta at the right, a
      // chevron saying "there is somewhere to go from here" — because that is
      // the vocabulary this card is already sitting inside.
      //
      // `All conversations` is pinned first and never scrolls away: it is the
      // state the panel is in right now (nothing filtered), so a list that began
      // with the groups would be describing a filter that is not applied.
      h('div', { style: { ...COL_BASE } },
        h('div', {
          style: {
            display: 'flex',
            alignItems: 'baseline',
            justifyContent: 'space-between',
            padding: '2px 6px 4px',
          },
        },
        h('span', {
          style: { color: C.faint, fontSize: 10, letterSpacing: '0.05em', textTransform: 'uppercase' },
        }, t('groups')),
        h('span', {
          style: { color: C.faint, fontSize: 10, fontVariantNumeric: 'tabular-nums' },
        }, String(facts.groups.length))),
        h('div', { style: { height: 1, margin: '0 6px 2px', background: C.lineSoft } }),
        groupRow('all', t('allChats'), '', {
          active: typeof props.showing !== 'string' || props.showing === '' || props.showing === ALL_CHATS,
          onPick: () => { if (typeof props.onPickGroup === 'function') props.onPickGroup(ALL_CHATS) },
        }),
        facts.groups.slice(0, GROUPS_SHOWN).map((group) => groupRow(
          group.id,
          group.label,
          group.size > 2 ? `${group.size} ${t('members')}` : '',
          {
            title: group.id,
            active: props.showing === group.id,
            onPick: () => { if (typeof props.onPickGroup === 'function') props.onPickGroup(group.id) },
          },
        )),
        facts.groups.length > GROUPS_SHOWN
          ? h('div', {
            style: { padding: '2px 6px 0', color: C.faint, fontSize: 10.5 },
          }, `+${facts.groups.length - GROUPS_SHOWN}`)
          : null),
      // A member that is not a conversation of its own has nothing to open, so it
      // gets a line rather than a full-width button: a control that is always
      // there, always looks pressable, and always does nothing is the one shape
      // this card should not have.
      props.canOpen
        ? h('button', {
          type: 'button',
          onClick: onOpen,
          onMouseEnter: () => setHover(true),
          onMouseLeave: () => setHover(false),
          style: {
            flex: 'none',
            width: '100%',
            padding: '6px 10px',
            borderRadius: 8,
            border: `1px solid ${A[55]}`,
            background: hover ? A[16] : A[12],
            color: C.text,
            font: 'inherit',
            fontSize: 12,
            fontWeight: 600,
            cursor: 'pointer',
          },
        }, t('open'))
        : h('div', {
          style: {
            flex: 'none',
            padding: '5px 2px 0',
            color: C.faint,
            fontSize: 10.5,
            lineHeight: 1.5,
          },
        }, t('noSession')))
    }

    function Graph(props) {
      const { graph, state, selected, sessionId, onSelect, onContext, positions, onDrop, onClearPing, camera: sharedCamera, onCamera, onTidy } = props
      const frame = useRef(null)
      // The focus ring, i.e. the node this pane is bound to. Its layout box is
      // what "the operator can actually see this" is measured against — see
      // `onScreen`.
      const focusRef = useRef(null)
      // Re-render once per picture that finishes loading, so a face that turns
      // out to be broken is replaced by its placeholder without waiting for the
      // next poll.
      const [faceTick, bumpFace] = useState(0)
      // Ask the browser about every picture URL once. `<image>` gives no signal on
      // failure, so the check is a separate load of the same bytes — which the
      // cache makes nearly free the second time.
      useEffect(() => {
        if (typeof Image !== 'function') return
        for (const row of graph.nodes) {
          const src = row.avatar?.src
          if (typeof src !== 'string' || src === '') continue
          if (faceState.has(src) || facePending.has(src)) continue
          facePending.add(src)
          const probe = new Image()
          const settle = (verdict) => {
            facePending.delete(src)
            faceState.set(src, verdict)
            bumpFace((tick) => tick + 1)
          }
          probe.onload = () => settle('ok')
          probe.onerror = () => settle('bad')
          probe.src = src
        }
      })

      // The board as it was when this pane opened. `null` until the first render
      // has read it, so the very first pass never marks anything fresh.
      const firstSeen = useRef(null)
      if (firstSeen.current === null && Array.isArray(props.graph?.nodes)) {
        firstSeen.current = new Set(props.graph.nodes.map((row) => row.id))
      }
      // The drawing space is the container's own pixel size, so one unit is one
      // screen pixel: dragging moves the picture exactly as far as the pointer
      // travels, at any zoom.
      const uid = useRef(`${Math.random().toString(36).slice(2, 8)}`).current
      const gridId = `swarm-grid-${uid}`
      const glowId = `swarm-glow-${uid}`
    // One circle, reused by every node that draws a picture. A clipPath lives in
    // the user space of whatever references it, and every node group is already
    // translated to its own centre — so a circle at the origin is the node's own
    // face for all of them, and one definition serves the whole board.
    const faceId = `swarm-face-${uid}`
      const grainId = `swarm-grain-${uid}`
      const arrowId = `swarm-arrow-${uid}`
      const arrowLiveId = `swarm-arrow-live-${uid}`
      // Sound exactly once per ping, and never on the snapshot that was already
      // there when the pane mounted: opening the panel onto a board with three
      // stale pings must not fire three chimes. `soundedPings` is module-level, so
      // two panes showing the same board still produce one sound between them.
      const primedPings = useRef(false)
      const pings = state?.pings ?? {}
      useEffect(() => {
        const fresh = []
        for (const [id, ping] of Object.entries(pings)) {
          const key = `${id}:${Number(ping?.at) || 0}`
          if (soundedPings.has(key)) continue
          soundedPings.add(key)
          fresh.push(id)
        }
        if (!primedPings.current) {
          primedPings.current = true
          return
        }
        if (fresh.length > 0) chime()
      }, [state])
      // Focus is the acknowledgement. Opening the conversation the badge points
      // at *is* the user having seen it — making them hunt for the dot after they
      // already went there is asking for the same act twice. `clearedPing` stops
      // the effect from firing again on the refresh that the clear itself causes.
      const activeId = typeof sessionId === 'string' ? bareId(sessionId) : ''
      const clearedPing = useRef('')
      const reportedFocus = useRef('')
      // No dependency list on purpose: this has to re-run on every render, not
      // only when the state changes. The pane may become visible later (tab
      // switch) without any new state arriving, and that is exactly the moment
      // the ping should be acknowledged.
      useEffect(() => {
        if (activeId === '') return
        const found = Object.entries(pings).find(([id]) => bareId(id) === activeId)
        if (found === undefined) return
        // Only acknowledge what is actually on screen, and the focus ring is the
        // thing that knows: a hidden tab keeps this whole tree mounted without
        // layout, so an invisible pane would otherwise acknowledge a ping on a
        // member's behalf. See `onScreen`.
        if (!onScreen(focusRef.current)) return
        // Match on the bare uuid but clear on the *stored* key. The board keeps
        // both spellings — a lead is `session-<uuid>`, a member created through
        // `startActivation` is the bare uuid — and `/ping` deletes whatever key
        // it is handed. Normalising only one side is why the dot survived the
        // switch on lead nodes: `pings['session-abc']` never matched `['abc']`.
        const [key, pending] = found
        const seen = `${key}:${Number(pending?.at) || 0}`
        if (clearedPing.current === seen) return
        clearedPing.current = seen
        if (typeof onClearPing === 'function') onClearPing(key)
      })
      /**
       * Arriving at a conversation is what marks it read. The effect above only
       * fires when there is a ping to clear — it is the acknowledgement of a
       * notification. This one fires on every arrival instead, which is what the
       * unread watermark (`state.seenAt`) is written by.
       *
       * It skips arrivals that DO have a ping: that case is the other effect's,
       * and posting twice for one arrival is how a board ends up saving twice per
       * focus change.
       *
       * The human is skipped. There is nothing to acknowledge there — the operator
       * is not a member anyone forwards to, and posting for it put a stray write on
       * every empty board.
       */
      useEffect(() => {
        if (activeId === '' || activeId === 'human') return
        if (!onScreen(focusRef.current)) return
        if (reportedFocus.current === activeId) return
        const found = Object.entries(pings).find(([id]) => bareId(id) === activeId)
        if (found !== undefined) return
        reportedFocus.current = activeId
        if (typeof onClearPing === 'function') onClearPing(activeId)
      }, [activeId])

      /**
       * A soft light source behind a node, fading to nothing at its edge.
       *
       * The falloff is a table rather than four stops because four stops is what
       * made it look like a plate: sRGB interpolates each segment in a straight
       * line, so a short segment that lands on 0 draws a visible rim — the eye
       * finds where the light "ends". A dozen stops along an exponential curve
       * has no segment long enough to show its own edge.
       *
       * `r: '50%'` inside a circle of radius `GLOW_R` puts offset 100% exactly
       * on the rim, so the offsets below read as a fraction of the reach. The
       * body is 30px, i.e. 31% of `GLOW_R`, so everything under 31% is hidden
       * and `GLOW_R` decides how far the light actually travels.
       */
      const nodeGlow = (name, color, peak) => h('radialGradient', {
        id: `${glowId}-${name}`,
        cx: '50%',
        cy: '50%',
        r: '50%',
      }, GLOW_FALLOFF.map(([at, level]) => h('stop', {
        key: at,
        offset: `${at * 100}%`,
        stopColor: color,
        stopOpacity: Number((peak * level).toFixed(4)),
      })))
      const [size, setSize] = useState(() => lastSize ?? { w: W, h: H })
      // The camera is one value for the whole client, so every pane draws the
      // same view; the board only seeds it when it is genuinely newer.
      const drag = useRef(null)
      const cam = useCamera(sharedCamera, props.boardRev, drag.current !== null)
      const zoom = cam.zoom
      // Which member the card is describing, and where the pointer was when it
      // asked. Local to this pane, because a card is a property of one look at
      // one graph, not of the Session.
      const [card, setCard] = useState(null)
      // A card describes a member of one board. Moving to another conversation
      // makes it a stranger's description, so it goes with the board.
      useEffect(() => {
        setCard(null)
      }, [props.sessionId])
      // Escape closes it, because a card floats over the graph and the hand that
      // opened it is already on the board — reaching for the × is a detour.
      useEffect(() => {
        if (card === null) return undefined
        // The header can be rendered outside a DOM (the layout harnesses do)
        // and a card is not worth a crash there.
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
        const onKey = (event) => {
          if (event.key === 'Escape') setCard(null)
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [card])
      // `moveCamera` takes a number, so an updater has to be resolved here —
      // handing it the function left it unrecognised and the button did nothing.
      const setZoom = (value) => moveCamera({ zoom: typeof value === 'function' ? value(zoom) : value })
      // Gestures arrive in this pane's pixels, and so does the camera: the
      // reference fit is the only fit there is, so no rescale happens on the way
      // in or out. Zoom is the one thing that changes how much world is shown.
      const setPan = (value) => moveCamera({ pan: value })
      // Coordinates the pointer is holding right now. Everything else is read
      // from the board, so this is one source fewer rather than one more.
      // Pins carry the board they belong to, so a pin left over from another
      // Conversation is ignored on read instead of being cleared here — which
      // would mean mutating shared state during render.
      const scope = pinScope(props.sessionId)
      const poseMap = usePose()
      const pinNode = (id, spot) => movePose(scope, id, spot)
      // A pin is released as soon as the board echoes it back, which is what
      // makes a slow poll harmless: the node either already sits there, or the
      // pin is still the truth until it does.
      useEffect(() => {
        if (positions === null || positions === undefined) return
        for (const [id, pin] of Object.entries(poseMap)) {
          if (pin.scope !== scope) continue
          const stored = positions[id]
          if (stored === null || stored === undefined) continue
          if (stored.x === pin.x && stored.y === pin.y) releasePose(id)
        }
      }, [positions, poseMap, scope])
      // The world coordinate produced by the current drag, in the same object
      // the pointer handlers mutate — no React render stands between the move
      // and the drop.
      const spotOf = (current, dx, dy) => ({
        x: current.origin.x + dx / (zoom * fit),
        y: current.origin.y + dy / (zoom * fit),
      })
      // Set by a gesture that travelled, so the click it ends with does not also
      // select or open the member card.
      //
      // The button and the instant are recorded, not just a boolean: a drag on
      // the right button never produces a `click` at all, so an unqualified flag
      // stayed armed after every right drag and was then eaten by the next left
      // click — the pick the user made did nothing, and a moment later it looked
      // fine again. Only a click from the same button, soon after, is swallowed.
      const suppress = useRef(null)
      const SWALLOW_MS = 600
      const swallow = (button) => {
        const armed = suppress.current
        if (armed === null) return false
        suppress.current = null
        return armed.button === button && Date.now() - armed.at < SWALLOW_MS
      }

      useEffect(() => {
        const node = frame.current
        if (node == null || typeof ResizeObserver !== 'function') return undefined
        const ro = new ResizeObserver(() => {
          const w = node.clientWidth
          const h = node.clientHeight
          // A pane that has not been laid out yet reports 0. Taking that would
          // collapse the world for a frame, which reads as a flicker.
          if (w === 0 || h === 0) return
          lastSize = { w, h }
          setSize((prev) => (prev.w === w && prev.h === h ? prev : lastSize))
        })
        ro.observe(node)
        return () => ro.disconnect()
      }, [])

      // The middle of the pane (where the world centre is drawn) and the middle
      // of the world itself are two different points now that the world has a
      // fixed size.
      const centerX = size.w / 2
      const centerY = size.h / 2
      const worldX = W / 2
      const worldY = H / 2
      // The world has a fixed size; the pane does not. The scale is a property of
      // the camera, never of the pane: fitting the world to each pane's own size
      // made two panes of different widths show different views of the same
      // board, so a narrow pane crops instead and the zoom control decides how
      // much of the world is on screen. `fit` is therefore a constant, and both
      // the pan and the node coordinates are already in its units — nothing
      // rescales between the camera and the drawing.
      const fit = CANON_FIT
      const pan = cam.pan
      // Diagnostic: two panes that render the same board must agree here. Each
      // row records what this pane believes about its own geometry.
      //
      // Keyed on the rounded values the row prints, not on the raw ones: a pan
      // gesture changes `pan.x` every mouse move, so the raw dependencies woke
      // this effect sixty times a second during a drag to send bodies identical
      // to the one already sent.
      useEffect(() => {
        trace('view', {
          sid: String(props.sessionId ?? '').slice(0, 14),
          w: size.w,
          h: size.h,
          fit: Number(fit.toFixed(4)),
          z: Number(zoom.toFixed(4)),
          px: Math.round(pan.x),
          py: Math.round(pan.y),
        })
      }, [size.w, size.h, fit, Number(zoom.toFixed(4)), Math.round(pan.x), Math.round(pan.y)])
      // The tree shape, and only the tree shape. `place` reads `id` and
      // `parentId` and nothing else, so a string of those two pairs is a
      // complete description of its input — which turns "did the layout change"
      // into a comparison of two strings instead of two array identities.
      //
      // `graph.nodes` is deliberately not in the dependency list: it is a fresh
      // array every time the board is rebuilt, so keying the memo on it would
      // run the layout on every poll that adds a message.
      const layoutKey = useMemo(
        () => graph.nodes.map((node) => `${node.id}/${node.parentId ?? ''}`).sort().join('\u0001'),
        [graph.nodes],
      )
      const layout = useMemo(() => place(graph.nodes, W, H), [layoutKey])
      const at = useMemo(() => {
        // A copy, because the pins are applied by writing into the map and the
        // memo above must stay the pristine layout.
        const base = new Map(layout)
        // The in-flight pinch wins over the stored coordinate: both are in world
        // units, so they mean the same thing in every conversation.
        const stored = positions ?? {}
        // Anything outside the canonical world is a pane-pixel leftover from an
        // older build: reject it instead of scattering nodes off-canvas.
        const limitX = W + 900
        const limitY = H + 900
        const usable = (spot) =>
          spot !== null && spot !== undefined
          && Number.isFinite(spot.x) && Number.isFinite(spot.y)
          && Math.abs(spot.x) < limitX && Math.abs(spot.y) < limitY
        for (const node of graph.nodes) {
          const pin = poseMap[node.id]
          // Only this board's pins count: the same node id can name a different
          // agent in another Conversation.
          const dragged = pin !== undefined && pin.scope === scope ? pin : undefined
          if (usable(dragged)) base.set(node.id, dragged)
          else if (usable(stored[node.id])) base.set(node.id, stored[node.id])
        }
        // A node nobody has placed yet has a slot in the radial tree — but on a
        // board where people have dragged things that slot is where nothing is
        // any more, so a newcomer lands on top of a sibling that has since moved.
        // Give it the ring around its parent that is farthest from everything
        // hand-placed, and let the rest of the board stay where the operator put
        // it. This is the same "place the newcomer, separate it from the crowd"
        // rule every incremental graph layout ends up with; re-running the whole
        // tree would be tidier and would also move nine things nobody asked to
        // move.
        const pinned = graph.nodes
          .filter((node) => usable(poseMap[node.id]?.scope === scope ? poseMap[node.id] : undefined)
            || usable(stored[node.id]))
          .map((node) => base.get(node.id))
          .filter((spot) => spot !== undefined)
        const RADIAL = 16
        for (const node of graph.nodes) {
          if (pinned.length === 0) break
          const here = base.get(node.id)
          if (here === undefined) continue
          const placed = usable(poseMap[node.id]?.scope === scope ? poseMap[node.id] : undefined)
            || usable(stored[node.id])
          if (placed) continue
          const parent = node.parentId === null ? undefined : base.get(node.parentId)
          if (parent === undefined) continue
          // Grow outwards from the grandparent, so a newcomer continues the line
          // instead of being thrown back through the middle of the board.
          const grand = node.parentId === undefined ? undefined : graph.nodes.find((row) => row.id === node.parentId)?.parentId
          const origin = grand === undefined ? undefined : base.get(grand)
          const bias = origin === undefined ? -Math.PI / 2 : Math.atan2(parent.y - origin.y, parent.x - origin.x)
          const reach = origin === undefined
            ? 170
            : Math.min(230, Math.max(130, Math.hypot(parent.x - origin.x, parent.y - origin.y)))
          let best = null
          let bestGap = -Infinity
          for (let step = 0; step < RADIAL; step += 1) {
            const angle = bias + (step / RADIAL) * Math.PI * 2
            const spot = { x: parent.x + Math.cos(angle) * reach, y: parent.y + Math.sin(angle) * reach }
            let gap = Infinity
            for (const other of pinned) gap = Math.min(gap, Math.hypot(spot.x - other.x, spot.y - other.y))
            // Tie-break on the first step, which is the outward direction: two
            // equally empty sides should not be decided by rounding.
            if (gap > bestGap + 0.5 || (Math.abs(gap - bestGap) <= 0.5 && step === 0)) {
              bestGap = gap
              best = spot
            }
          }
          if (best !== null && bestGap > 70) {
            base.set(node.id, best)
            pinned.push(best)
          }
        }
        return base
      }, [layout, graph.nodes, poseMap, positions, scope])

      // Persist the shared camera once the gesture settles. Only a gesture
      // makes it dirty, so a pane that merely opened never writes, and two
      // panes cannot trade the same value.
      useEffect(() => {
        const timer = window.setTimeout(() => {
          if (typeof onCamera !== 'function') return
          if (Date.now() - camera.touched > 4000) return
          if (camera.zoom === lastCameraWrite.zoom
            && camera.pan.x === lastCameraWrite.pan.x
            && camera.pan.y === lastCameraWrite.pan.y) return
          lastCameraWrite = { zoom: camera.zoom, pan: { x: camera.pan.x, y: camera.pan.y } }
          onCamera(cameraSnapshot())
        }, 240)
        return () => window.clearTimeout(timer)
      }, [zoom, pan, onCamera])

      const onWheel = (event) => {
        event.preventDefault()
        const box = frame.current == null ? null : frame.current.getBoundingClientRect()
        const next = Math.min(3, Math.max(0.4, zoom * (event.deltaY < 0 ? 1.12 : 0.89)))
        const k = next / zoom
        // screen = zoom * (p - centre) + centre + pan, so this keeps the point
        // under the cursor pinned while the scale changes.
        const ux = box === null ? 0 : event.clientX - box.left - centerX
        const uy = box === null ? 0 : event.clientY - box.top - centerY
        camera.touched = Date.now()
        setPan({ x: ux - k * (ux - pan.x), y: uy - k * (uy - pan.y) })
        setZoom(next)
      }

      const onDown = (event) => {
        // Right button manipulates the board (pan here, move a node when the
        // press lands on one); the left button stays for picking members, so a
        // stray left drag never nudges the layout.
        if (event.button !== undefined && event.button !== 0 && event.button !== 2) return
        suppress.current = null
        drag.current = {
          node: null,
          button: event.button,
          x: event.clientX,
          y: event.clientY,
          pan: { ...pan },
          moved: false,
        }
      }

      const onMove = (event) => {
        const current = drag.current
        if (current === null) return
        const dx = event.clientX - current.x
        const dy = event.clientY - current.y
        if (!current.moved && Math.abs(dx) + Math.abs(dy) < 3) return
        current.moved = true
        camera.touched = Date.now()
        if (current.node === null) {
          setPan({ x: current.pan.x + dx, y: current.pan.y + dy })
          return
        }
        // Drags arrive in screen pixels; a pinned node lives in world units, so
        // divide by the current scale to keep it under the pointer.
        const spot = spotOf(current, dx, dy)
        current.spot = spot
        pinNode(current.node, spot)
      }

      // The gesture always ends on mouse up, whatever it was. `suppress` only
      // remembers, for the click that follows, that the pointer travelled.
      // A right drag also ends on `contextmenu`, which lands before or after
      // mouseup depending on the platform — whichever comes first concludes the
      // gesture, and the second call is a no-op.
      const finishDrag = () => {
        const current = drag.current
        if (current === null) return null
        drag.current = null
        // Arm the swallow for the button that just travelled. A right drag ends
        // in `contextmenu`, not `click`, so the record has to be button-aware or
        // it survives to eat an unrelated left click later. A pan over empty
        // canvas is not followed by any click on a node, so only a node drag arms
        // it — otherwise a pan would briefly deafen the node under the cursor.
        if (current.moved && current.node !== null) suppress.current = { button: current.button ?? 0, at: Date.now() }
        // A dropped node hands its coordinate to the board state. The spot
        // comes off the drag object itself; reading `pinned` here would read
        // the last rendered value and drop a stale (or missing) coordinate.
        if (current.moved && current.node !== null && current.spot !== undefined) {
          const spot = current.spot
          if (typeof onDrop === 'function') onDrop(current.node, spot)
          // Keep the local copy: the next poll may land a beat later, and until
          // then the node must stay where it was released.
          pinNode(current.node, spot)
        }
        return current
      }
      const onUp = () => {
        finishDrag()
      }

      const live = graph.pending

      /** Stop a line just short of the target's ring so the arrow head stays visible. */
      function aim(from, to, startGap, endGap) {
        const dx = to.x - from.x
        const dy = to.y - from.y
        const length = Math.hypot(dx, dy) || 1
        return {
          sx: from.x + (dx / length) * startGap,
          sy: from.y + (dy / length) * startGap,
          ex: to.x - (dx / length) * endGap,
          ey: to.y - (dy / length) * endGap,
        }
      }

      const body = [
        h('defs', { key: 'defs' },
            h('clipPath', { id: faceId }, h('circle', { r: 23 })),
        h('radialGradient', { id: glowId, cx: '50%', cy: '50%', r: '60%' },
            h('stop', { offset: '0%', stopColor: 'rgba(56,189,248,.10)' }),
            h('stop', { offset: '100%', stopColor: 'transparent' })),
          // One gradient per state, because the glow has to carry the state
          // colour and fade out of it. A flat disc at low opacity — what this
          // used to be — is a ring of tinted background, not light: the edge is
          // as bright as the middle, so the eye reads the boundary instead of a
          // source. The falloff is deliberately long (the circle is 52 and the
          // body only covers 30) so most of it spills outside the disc.
          nodeGlow('busy', '#facc15', 0.52),
          nodeGlow('waiting', '#60a5fa', 0.34),
          nodeGlow('failed', '#ef4444', 0.48),
          nodeGlow('live', '#22c55e', 0.32),
          nodeGlow('asleep', '#71717a', 0.11),
          // The dither. One 64x64 tile, tiled in world units, laid over each
          // glow and nothing else — the text and the ring stay crisp, and the
          // whole panel pays for a single pattern rather than per-node noise.
          h('pattern', {
            id: grainId,
            width: 32,
            height: 32,
            patternUnits: 'userSpaceOnUse',
          }, h('image', { href: GRAIN_URI, width: 32, height: 32, style: { imageRendering: 'pixelated' } })),
          h('marker', {
            id: arrowId,
            viewBox: '0 0 8 8',
            refX: 7,
            refY: 4,
            markerWidth: 7,
            markerHeight: 7,
            orient: 'auto',
          }, h('path', { d: 'M 0 0 L 8 4 L 0 8 z', fill: 'rgba(203,213,225,.72)' })),
          h('marker', {
            id: arrowLiveId,
            viewBox: '0 0 8 8',
            refX: 7,
            refY: 4,
            markerWidth: 7,
            markerHeight: 7,
            orient: 'auto',
          }, h('path', { d: 'M 0 0 L 8 4 L 0 8 z', fill: 'rgba(241,245,249,.55)' })),
          // The grid lives inside the transformed world, so it travels with the
          // picture instead of sitting still behind it.
          h('pattern', {
            id: gridId,
            width: 24,
            height: 24,
            patternUnits: 'userSpaceOnUse',
            // Same mapping as the world group, expressed for a sheet that is
            // painted in viewport space.
            patternTransform: `translate(${centerX + pan.x} ${centerY + pan.y}) scale(${zoom * fit}) translate(${-worldX} ${-worldY})`,
          },
          h('path', { d: 'M 24 0 L 0 0 0 24', fill: 'none', stroke: 'rgba(148,163,184,.11)', strokeWidth: 1 }))),
        // The sheet is painted in viewport space so it always covers the frame;
        // the camera reaches it through the pattern's own transform.
        h('rect', {
          key: 'grid',
          x: 0,
          y: 0,
          width: size.w,
          height: size.h,
          fill: `url(#${gridId})`,
          pointerEvents: 'none',
        }),
        h('g', {
          key: 'world',
          transform: `translate(${centerX + pan.x} ${centerY + pan.y}) scale(${zoom * fit}) translate(${-worldX} ${-worldY})`,
        },
        h('circle', { key: 'glow', cx: centerX, cy: centerY, r: 380, fill: `url(#${glowId})` }),

        // Ownership: who made whom. A plain straight line with a head, so the
        // skeleton reads before anything else on the board.
        // The skeleton, drawn twice: a dark bedding stroke keeps the line
        // readable where it crosses the grid, and a thin light stroke on top
        // gives it an edge. One flat grey line at 1.6px used to disappear into
        // the grid at the shallow angles where the two run nearly parallel.
        graph.links.reduce((drawn, link) => {
          const from = at.get(link.from)
          const to = at.get(link.to)
          if (from === undefined || to === undefined) return drawn
          const { sx, sy, ex, ey } = aim(from, to, 32, 36)
          drawn.push(h('line', {
            key: `lb-${link.key}`,
            x1: sx,
            y1: sy,
            x2: ex,
            y2: ey,
            stroke: 'rgba(9,9,11,0.85)',
            strokeWidth: 3.4,
            strokeLinecap: 'round',
          }))
          drawn.push(h('line', {
            key: `l-${link.key}`,
            x1: sx,
            y1: sy,
            x2: ex,
            y2: ey,
            stroke: 'rgba(148,163,184,0.62)',
            strokeWidth: 1.2,
            strokeLinecap: 'round',
            markerEnd: `url(#${arrowId})`,
          }))
          return drawn
        }, []),

        // Traffic: one dashed curve per message that has been addressed but not
        // yet answered. Curved so it never hides the straight skeleton under it.
        graph.pending.map((beam) => {
          const from = at.get(beam.from)
          const to = at.get(beam.to)
          if (from === undefined || to === undefined) return null
          const { sx, sy, ex, ey } = aim(from, to, 32, 40)
          const dx = ex - sx
          const dy = ey - sy
          const length = Math.hypot(dx, dy) || 1
          const bow = Math.min(44, length * 0.2)
          const cx = (sx + ex) / 2 + (-dy / length) * bow
          const cy = (sy + ey) / 2 + (dx / length) * bow
          const colour = beam.birth === true ? 'rgba(96,165,250,.55)' : 'rgba(241,245,249,.42)'
          const label = String(beam.label ?? '').replace(/\s+/g, ' ').trim()
          const text = label.length > 16 ? `${label.slice(0, 15)}…` : label
          const width = Math.max(36, Math.min(146, text.length * 6.4 + 12))
          // Midpoint of a quadratic at t = 0.5.
          const mx = 0.25 * sx + 0.5 * cx + 0.25 * ex
          const my = 0.25 * sy + 0.5 * cy + 0.25 * ey
          return h('g', { key: `p-${beam.key}` },
            h('path', {
              d: `M ${sx} ${sy} Q ${cx} ${cy} ${ex} ${ey}`,
              fill: 'none',
              stroke: colour,
              strokeWidth: 1.3,
              strokeDasharray: '7 5',
              opacity: 0.9,
              markerEnd: `url(#${arrowLiveId})`,
            }),
            text === ''
              ? null
              : h('g', { key: 'label', transform: `translate(${mx} ${my})` },
                h('rect', {
                  x: -width / 2,
                  y: -9,
                  width,
                  height: 18,
                  rx: 9,
                  fill: 'rgba(24,24,27,.55)',
                  stroke: 'rgba(148,163,184,.22)',
                  strokeWidth: 1,
                }),
                h('text', {
                  x: 0,
                  y: 3.5,
                  textAnchor: 'middle',
                  fill: 'rgba(203,213,225,.92)',
                  style: { fontSize: 9.5, userSelect: 'none' },
                }, text)))
        }),

        graph.nodes.map((node) => {
          const point = at.get(node.id)
          if (point === undefined) return null
          // Ids are minted by several hands and arrive with and without the
          // `session-` prefix, so the two spellings are the same node here.
          const isSelected = selected !== null
            && selected !== undefined
            && (selected === node.id || bareId(selected) === bareId(node.id))
          const alive = node.live !== false
          // Ring colour is the agent's own state: amber while it is inside a
          // turn, violet when that turn is parked on something that will not
          // clear by itself, green when it is up and resting, grey once it is
          // asleep, and red for a failure the last turn left behind.
          const busy = node.status === 'running'
          const waiting = node.status === 'waiting'
          const failed = node.status === 'error'
          // A ping is not a state — it sits on top of whatever the member is
          // doing, which is the whole reason it is a badge at the corner instead
          // of another ring colour.
          const ping = pings[node.id] ?? null
          const ring = failed
            ? '#ef4444'
            : busy
              ? '#facc15'
              : waiting
                ? '#60a5fa'
                : alive ? '#22c55e' : '#71717a'
          const initial = node.id === 'human' ? 'You' : node.role.slice(0, 1).toUpperCase()
          const glyphName = glyphFor(node)
          // Three ways a face can fail, and they must not collapse into one
          // blank disc: a picture that did not load, a role with no mark and no
          // initial, and everything else.
          const wantsImage = typeof node.avatar?.src === 'string' && node.avatar.src !== ''
          const imageBroken = wantsImage && faceState.get(node.avatar.src) === 'bad'
          const mark = imageBroken
            ? 'broken'
            : glyphName !== null
              ? glyphName
              : (initial === '' ? 'unknown' : null)
          // A picture, when the twelve marks have nothing to say. The board
          // sanitises the value (data URI of a raster format, or http(s)), so
          // whatever arrives here is safe to hand to the browser.
          // Ids that were already on the board when this pane mounted. Anything
          // else arrived later — that is the whole test, and it is stable for the
          // life of the pane because the set only ever grows.
          const fresh = firstSeen.current !== null && !firstSeen.current.has(node.id)
          const avatar = wantsImage && imageBroken === false ? node.avatar.src : null
          return h('g', {
            key: `n-${node.id}`,
            transform: `translate(${point.x} ${point.y})`,
            onMouseDown: (event) => {
              // Right drag moves the node itself: a node sits on top of the
              // canvas, so a press that lands on it belongs to it, not to the
              // pan gesture underneath. The left button stays free for picking
              // the member, so a mis-click never nudges the layout — but it
              // still stops here, otherwise pressing a node would start a pan.
              if (typeof event.stopPropagation === 'function') event.stopPropagation()
              if (event.button !== 2 && event.button !== undefined) {
                suppress.current = null
                return
              }
              if (typeof event.preventDefault === 'function') event.preventDefault()
              drag.current = {
                node: node.id,
                button: event.button,
                x: event.clientX,
                y: event.clientY,
                origin: { x: point.x, y: point.y },
                moved: false,
              }
            },
            onClick: () => {
              if (swallow(0)) return
              onSelect(node.id)
            },
            onDoubleClick: (event) => {
              if (typeof event?.stopPropagation === 'function') event.stopPropagation()
              // Put the node back on the layout. Dropping the local pin makes the
              // picture snap back at once, and posting the layout coordinate is
              // what clears the stored one on the board.
              releasePose(node.id)
              const home = place(graph.nodes, W, H).get(node.id)
              if (home !== undefined) onDrop(node.id, home)
            },
            onContextMenu: (event) => {
              if (typeof event?.preventDefault === 'function') event.preventDefault()
              if (typeof event?.stopPropagation === 'function') event.stopPropagation()
              // This is also where a right drag ends on some platforms, so let
              // the gesture conclude first, then decide by whether it travelled.
              const hadDrag = drag.current !== null
              const current = hadDrag ? finishDrag() : null
              if (hadDrag && current !== null && current.moved) return
              // A drag that travelled already did its job; the card only opens
              // on a press that stayed put.
              if (swallow(2)) return
              // Opened here rather than handed up: the anchor is a point inside
              // this pane's frame, and the member facts come from the same
              // snapshot the node was drawn from.
              const box = frame.current !== null && typeof frame.current.getBoundingClientRect === 'function'
                ? frame.current.getBoundingClientRect()
                : { left: 0, top: 0 }
              setCard({
                id: node.id,
                x: event.clientX - box.left,
                y: event.clientY - box.top,
              })
            },
            style: { cursor: 'grab' },
          },
          // A node that appears between two polls otherwise just *is* there, at
          // the same size as everything else, with no event in between. 300ms of
          // scale is enough to read as arrival and short enough that a board of
          // five newcomers does not turn into a firework. The elements only run
          // when React creates them, i.e. once per node.
          fresh
            ? h('animateTransform', {
              attributeName: 'transform',
              type: 'scale',
              additive: 'sum',
              from: '0.55',
              to: '1',
              dur: '0.3s',
              fill: 'freeze',
            })
            : null,
          fresh ? h('animate', { attributeName: 'opacity', from: '0', to: '1', dur: '0.42s', fill: 'freeze' }) : null,
          // A wider transparent disc so the node is easy to grab.
          h('circle', { r: 46, fill: 'transparent' }),
          // The light. It replaces a flat 38px disc that was filled with the
          // state colour at a low opacity: that disc had a hard edge, so every
          // node wore a visible ring of grey-green and the "glow" never left the
          // body. The gradient behind this one starts bright at the centre,
          // spends its strength under the body where nothing is visible, and
          // fades to zero over the last 20px — so what the eye sees is a soft
          // bloom around the node instead of an outline.
          //
          // Before that there were three concentric circles — a halo, a ring and
          // a second ring just inside it. Three outlines around a 12px letter
          // read as a target rather than as a member. One outline carries the
          // state; the light carries the weight; and nothing else is drawn
          // unless there is something to say.
          h('circle', {
            r: GLOW_R,
            fill: `url(#${glowId}-${failed ? 'failed' : busy ? 'busy' : waiting ? 'waiting' : alive ? 'live' : 'asleep'})`,
          }),
          // Same circle, one layer up, carrying only the grain. Clipped by its
          // own radius, so the dither stops where the light stops.
          h('circle', { key: 'grain', r: GLOW_R, fill: `url(#${grainId})` }),
          // The focus marker used to be a reticle: a ring plus four tick marks
          // at the compass points. The ticks made a selected member look like it
          // was being targeted by a gun sight, which is not what "this is the
          // conversation you have open" should say. One ring, breathing slowly,
          // reads as "here" and nothing more.
          isSelected
            ? h('circle', {
              key: 'focus',
              // Ref because this element answers "is anybody actually looking at
              // this pane?". A hidden tab keeps its nodes mounted without layout,
              // so the ring's own box is the honest test — the ring only exists
              // for the conversation the pane is bound to, which makes it the one
              // element whose presence means what we want it to mean.
              ref: focusRef,
              // Close to the body but clear of it: the working arc lives inside
              // the disc now, so nothing competes for this ring.
              r: 41,
              fill: 'none',
              stroke: 'rgba(56,189,248,.75)',
              strokeWidth: 1.4,
            }, h('animate', { attributeName: 'opacity', values: '1;.45;1', dur: '2.4s', repeatCount: 'indefinite' }))
            : null,
          // A single state ring. The fill is one step off the panel so the disc
          // separates from the background without needing a shadow.
          //
          // The ring is the same line in every state — it only changes colour.
          // Everything that distinguishes one state from another happens either
          // on top of it (busy's arc) or beside it (waiting's dots), so the
          // outline itself never has to be re-learned.
          h('circle', {
            r: 30,
            fill: 'rgba(9,9,11,0.94)',
            stroke: ring,
            strokeOpacity: alive ? 0.85 : 0.55,
            strokeWidth: busy || failed || isSelected || waiting ? 2 : 1.5,
          }),
          // A tinted inner disc instead of a second outline: it gives the face
          // some depth while keeping exactly one line that means anything.
          h('circle', { r: 23, fill: ring, opacity: 0.10 }),
          // The mark. Drawn in the 24×24 glyph box and centred by hand: the box
          // is wider than tall inside the disc, so a plain `translate` would sit
          // the mass of the shape high. 0.8 puts a 24-unit glyph at 19.2px, which
          // leaves 3px of dark between it and the tint disc's edge — enough that
          // a busy node's amber face does not swallow the outline.
          //
          // A picture replaces all of that: it fills the whole face, clipped to
          // the disc so a rectangular photo does not become a square blob with
          // corners poking out. `slice` rather than `meet` — a face cropped at the
          // ears still reads as a face, a face letterboxed into the circle does
          // not.
          avatar !== null
            ? h('image', {
              key: 'avatar',
              href: avatar,
              x: -23,
              y: -23,
              width: 46,
              height: 46,
              preserveAspectRatio: 'xMidYMid slice',
              clipPath: `url(#${faceId})`,
            })
            : mark !== null
              ? h('g', {
                key: 'glyph',
                transform: 'translate(-9.6 -9.6) scale(0.8)',
                fill: 'none',
                // A placeholder is not a mark: it is the absence of one, so it
                // steps back to the muted weight instead of matching the face.
                stroke: node.id === 'human'
                  ? '#f8fafc'
                  : mark === 'broken' || mark === 'unknown' ? '#8b8b94' : '#e4e4e7',
                strokeWidth: 1.7,
                strokeLinecap: 'round',
                strokeLinejoin: 'round',
              }, h('path', { key: 'd', d: GLYPHS[mark] }))
              : h('text', {
                key: 'initial',
                x: 0,
                y: 4.5,
                textAnchor: 'middle',
                fill: node.id === 'human' ? '#f8fafc' : '#e4e4e7',
                style: { fontSize: node.id === 'human' ? 12 : 13, fontWeight: 700, userSelect: 'none' },
              }, initial),
          // Waiting is a hold, not a direction: the node is alive and inside a
          // turn, but it is not going anywhere until something outside answers.
          // Rotation already means "working" — that is the busy arc's word — and
          // a dashed ring reads as "fuzzy" or "disabled", not as "waiting".
          //
          // So this state borrows the one mark every piece of software already
          // uses for "held on you": three dots, lighting in turn. The cycle is
          // 3.6s with one dot per 1.2s, which is deliberately slower than the
          // busy arc's one-second lap — a wait is not progress, and it must not
          // look like it is in a hurry.
          waiting
            ? h('g', { key: 'dots', fill: ring }, [0, 1, 2].map((i) => h('circle', {
              key: `d${i}`,
              cx: (i - 1) * 7,
              // Below the mark, not above it. Children hang under their parents,
              // so an edge arrives at the *top* of a node — putting the dots up
              // there means the arrowhead lands in the middle of them.
              cy: 19.5,
              r: 2.2,
              opacity: i === 0 ? 0.18 : 1,
            }, h('animate', {
              attributeName: 'opacity',
              values: '.18;1;.18;.18',
              keyTimes: '0;.16;.32;1',
              dur: '3.6s',
              begin: `${(i * 1.2).toFixed(1)}s`,
              repeatCount: 'indefinite',
            }))))
            : null,
          // The working arc: one plain quarter sector sweeping the ring, the
          // shape every loading spinner uses. Flat ends on purpose — a round cap
          // adds half a stroke past each end, which reads as two beads chasing
          // each other instead of one wedge of light.
          // It started as a 2px hairline riding the ring's own radius, which
          // read as a dashed border rather than as motion. It belongs *inside*
          // the disc: outside, it fought the selection ring for the same
          // annulus and turned a busy node into a target. So r=27 with a 5px
          // stroke — the wedge now fills the whole face between the tint disc
          // and the ring's inner edge, instead of floating in the middle of it.
          busy
            ? h('path', {
              d: 'M 0 -27 A 27 27 0 0 1 27 0',
              fill: 'none',
              stroke: ring,
              strokeWidth: 5,
              strokeLinecap: 'butt',
            }, h('animateTransform', {
              attributeName: 'transform',
              type: 'rotate',
              from: '0 0 0',
              to: '360 0 0',
              dur: '1s',
              repeatCount: 'indefinite',
            }))
            : null,
          // Waiting is a *paused* run, so it gets no spinner at all: motion would
          // say the opposite of what the state means. The dashed ring above
          // carries it, and this space stays empty.
          h('text', {
            x: 0,
            y: 50,
            textAnchor: 'middle',
            fill: '#e4e4e7',
            style: { fontSize: 11, fontWeight: 700, userSelect: 'none' },
          }, node.role.length > 12 ? `${node.role.slice(0, 11)}…` : node.role),
          // A word under every node saying "nothing is happening" is noise, but
          // only the *absence* of a word is worse: a blank slot under some nodes
          // and BUSY under others makes it impossible to tell "idle" from "this
          // build forgot to draw the label". Every agent states its condition;
          // the human seat has no condition to report.
          h('text', {
            x: 0,
            y: 66,
            textAnchor: 'middle',
            fill: ring,
            style: { fontSize: 9, userSelect: 'none' },
          }, node.id === 'human' ? '' : failed ? 'ERROR' : busy ? 'BUSY' : waiting ? 'WAITING' : alive ? 'IDLE' : 'SLEEP'),
          // The badge: a member asking for the operator, drawn at the disc's
          // bottom-right so it never lands on the glyph or on the working arc.
          // A ping is orthogonal to state, so it must not recolour anything the
          // state owns — this is the one mark that means "someone wants you",
          // and it is the only element on the board that is clickable for a
          // single purpose.
          //
          // White, not a state colour, and ringed in the panel colour so it
          // survives sitting on amber, violet or red without blending in.
          ping === null
            ? null
            : h('g', {
              key: 'ping',
              style: { cursor: 'pointer' },
              onMouseDown: (event) => {
                if (typeof event?.stopPropagation === 'function') event.stopPropagation()
              },
              onClick: (event) => {
                if (typeof event?.stopPropagation === 'function') event.stopPropagation()
                if (typeof onClearPing === 'function') onClearPing(node.id)
              },
            }, [
              h('title', { key: 'tip' }, typeof ping.note === 'string' && ping.note !== ''
                ? ping.note
                : t('pingTip')),
              h('circle', {
                key: 'dot',
                // On the rim, half in and half out — what every avatar badge does.
                // The fill is pink because white is the *type* colour here, not a
                // signal: five states already own green, amber, blue, red and
                // grey, so the badge takes the one strong hue nobody else uses.
                // The light rim keeps an edge on the dark body and on the ring.
                cx: 21.2,
                cy: 21.2,
                r: 4.8,
                fill: '#ec4899',
                stroke: '#fdf2f8',
                strokeWidth: 1.3,
                // Fast enough to read as "come here", shallow enough that the
                // badge never disappears: it dips to 55% once every 0.9s rather
                // than fading three quarters of the way to the panel colour.
              }, REDUCE_MOTION ? null : h('animate', { attributeName: 'opacity', values: '1;.55;1', dur: '0.9s', repeatCount: 'indefinite' })),
            ]))
        })),

        live.length === 0 ? null : h('g', { key: 'live-dot' },
          h('circle', { cx: 12, cy: 14, r: 3, fill: '#f1f5f9' },
            h('animate', { attributeName: 'opacity', values: '1;0.2;1', dur: '2s', repeatCount: 'indefinite' })),
          h('text', { x: 22, y: 18, fill: C.faint, style: { fontSize: 10 } }, `${live.length}`)),
      ]

      return h('div', {
        ref: frame,
        style: { position: 'relative', flex: 1, minHeight: 0, overflow: 'hidden', background: C.deep },
        // Anything that reaches this element missed the card: the card stops
        // propagation on its own mousedown. That is the whole rule — outside is
        // outside, and dragging the board counts, because the press that starts
        // a pan begins here and not on the card.
        onWheel: (event) => {
          setCard(null)
          onWheel(event)
        },
        onMouseDown: (event) => {
          setCard(null)
          onDown(event)
        },
        onMouseMove: onMove,
        onMouseUp: onUp,
        onMouseLeave: onUp,
        onContextMenu: (event) => {
          if (typeof event?.preventDefault === 'function') event.preventDefault()
          // A right pan can end here instead of on mouseup depending on the
          // platform; whichever arrives first ends the gesture, the other is a
          // no-op. Without this the drag stayed armed and the next mouse move
          // kept panning with no button held.
          finishDrag()
        },
      },
      h('svg', {
        viewBox: `0 0 ${size.w} ${size.h}`,
        preserveAspectRatio: 'none',
        style: { position: 'absolute', inset: 0, width: '100%', height: '100%', display: 'block' },
      }, body),
      // Two boxes, stacked. The camera controls are what you press; the list
      // under them is what you read. Side by side, six lines of instruction next
      // to three buttons left the buttons floating halfway down a tall row.
      h('div', {
        style: { position: 'absolute', left: 12, top: 12, maxWidth: Math.max(200, size.w - 24) },
      },
      h('div', {
        style: {
          // Block-level, not inline: two inline boxes share a line and then
          // baseline-align, which put this pill at the bottom of the hint panel
          // instead of above it. Block boxes always stack.
          ...ROW_BASE,
          width: 'fit-content',
          gap: 8,
          padding: '6px 10px',
          borderRadius: 999,
          border: `1px solid ${C.line}`,
          background: 'rgba(9,9,11,.94)',
          fontSize: 12,
          color: '#e4e4e7',
          userSelect: 'none',
        },
      },
      h('span', { style: { fontFamily: MONO } }, `${t('zoom')} ${Math.round(zoom * 100)}%`),
      h('button', {
        type: 'button',
        onClick: (event) => {
          if (typeof event?.stopPropagation === 'function') event.stopPropagation()
          setZoom((value) => Math.min(2, value + 0.1))
        },
        style: pillButton(),
      }, '+'),
      h('button', {
        type: 'button',
        onClick: (event) => {
          if (typeof event?.stopPropagation === 'function') event.stopPropagation()
          setZoom((value) => Math.max(0.5, value - 0.1))
        },
        style: pillButton(),
      }, '−'),
      h('button', {
        type: 'button',
        onClick: (event) => {
          if (typeof event?.stopPropagation === 'function') event.stopPropagation()
          setZoom(1)
          setPan({ x: 0, y: 0 })
          releaseAllPose()
        },
        style: pillButton(),
      }, t('reset')),
      // Tidying is "forget the drags", so it belongs next to the camera controls:
      // both are ways of restoring a view somebody arranged and then spoiled.
      h('button', {
        type: 'button',
        title: t('tidyHint'),
        onClick: (event) => {
          if (typeof event?.stopPropagation === 'function') event.stopPropagation()
          setZoom(1)
          setPan({ x: 0, y: 0 })
          releaseAllPose()
          if (typeof onTidy === 'function') onTidy()
        },
        style: pillButton(),
      }, t('tidy'))),
      // Read-only, so it must not swallow drags meant for the canvas under it.
      //
      // Two columns, the way a legend is set in a manual: the input on the left
      // at full strength, what it does on the right, stepped back. A colon
      // between them would make every row a sentence fragment — six of those read
      // as a paragraph, six aligned pairs read as a table you can scan.
      h('div', {
        style: {
          display: 'block',
          width: 'fit-content',
          marginTop: 6,
          minWidth: 178,
          padding: '8px 12px 9px',
          borderRadius: 12,
          border: `1px solid ${C.lineSoft}`,
          background: 'rgba(15,16,20,.92)',
          boxShadow: '0 10px 28px rgba(0,0,0,.4)',
          fontFamily: MONO,
          userSelect: 'none',
          pointerEvents: 'none',
        },
      },
      h('div', {
        key: 'title',
        style: { color: C.faint, fontSize: 9.5, letterSpacing: '.1em', paddingBottom: 6 },
      }, t('hints')),
      h('div', { key: 'rule', style: { height: 1, margin: '0 -12px 6px', background: C.lineSoft } }),
      hintRow('open', t('kOpen'), t('aOpen')),
      hintRow('who', t('kWho'), t('aWho')),
      hintRow('release', t('kRelease'), t('aRelease')),
      hintRow('zoom', t('kZoom'), t('aZoom')),
      hintRow('pan', t('kPan'), t('aPan')),
      hintRow('move', t('kMove'), t('aMove')))),
      card === null ? null : h(MemberCard, {
        facts: memberFacts(props.state, card.id),
        anchor: { x: card.x, y: card.y, width: size.w, height: size.h },
        canOpen: card.id !== 'human',
        // Which group this pane is showing right now, and the one way this card
        // can change it: a request the board answers. The card closes on the way
        // out, because its job was the question and the answer took effect
        // underneath it.
        showing: groupOf(sessionId),
        onPickGroup: (groupId) => {
          requestGroup(sessionId, groupId)
          // Publish here as well as inside the board. `requestGroup` only reaches
          // the board once it mounts, and the thing that actually filters the
          // conversation is listening to the published map — waiting for a tab to
          // open before the click takes effect would make it look broken.
          publishGroup(sessionId, groupId)
          setCard(null)
          // The messages themselves live in the board tab, not in this card, so a
          // row that only moved a filter inside a tab nobody has open would look
          // like it did nothing. Opening the tab is part of the click.
          openBoard(sessionId)
        },
        onClose: () => setCard(null),
        onOpen: () => {
          setCard(null)
          if (typeof onContext === 'function') onContext(card.id)
          else if (typeof onSelect === 'function') onSelect(card.id)
        },
      }))
    }

    /* --------------------------------------------------------- surfaces --- */

    function Dot(props) {
      return h('span', {
        style: {
          width: 6,
          height: 6,
          borderRadius: 999,
          flex: 'none',
          background: props.on ? C.ok : C.faint,
          boxShadow: props.on ? `0 0 0 3px rgba(34,197,94,.14)` : 'none',
        },
      })
    }

    function Badge(props) {
      if (!props.n) return null
      return h('span', {
        style: {
          minWidth: 18,
          height: 18,
          padding: '0 6px',
          borderRadius: 999,
          background: 'var(--dsw-alias-state-error-primary, #ef4444)',
          color: '#fff',
          fontSize: 10,
          fontWeight: 700,
          // Block-level, not inline: two inline boxes share a line and then
          // baseline-align, which put this pill at the bottom of the hint panel
          // instead of above it. Block boxes always stack.
          ...ROW_BASE,
          width: 'fit-content',
          justifyContent: 'center',
          flex: 'none',
        },
      }, props.n > 99 ? '99+' : String(props.n))
    }

    /* -------------------------------------------------------------- IM --- */

    /**
     * The board sits BESIDE the Conversation, never on top of it: the Conversation
     * keeps its own composer and its own scroll, so switching Sessions and talking
     * to the Session agent behave exactly as they always did. This drawer only adds
     * the roster, the graph and the group transcripts next to it.
     */
    function SwarmBoard(props) {
      const sessionId = props.sessionId ?? null
      const { state, error, pull } = useBoard(sessionId)

      // `logTarget` is the module-level "where does trace() post" pointer. Setting
      // it while rendering made a pure render mutate shared state, so two panes
      // could cross-wire their logs; an effect keeps the write after the commit.
      useEffect(() => {
        if (sessionId === null) return
        logTarget = sessionId
      }, [sessionId])

      const remembered = recallView(sessionId)
      // Opening a conversation starts at "all conversations", not at whichever
      // group was selected last time. The selection is a lens on *this* visit,
      // and carrying it across conversations made every newly opened tab look
      // already filtered by something the reader never chose there.
      const [activeGroup, setActiveGroup] = useState(ALL_CHATS)
      // Only drives the spin of the refresh glyph: a click that visibly does
      // nothing is indistinguishable from a broken button.
      const [refreshing, setRefreshing] = useState(false)
      // The ring is where you are, not what you last clicked: it is the node of
      // the Conversation this pane belongs to, full stop. There is nothing to
      // remember, so a click that fails to navigate cannot leave the ring
      // stranded on a node you are not actually looking at. `Graph` compares the
      // two ids by identity, so the `session-` spelling does not matter.
      const selected = sessionId

      const groups = Array.isArray(state?.groups) ? state.groups : []
      const agents = Array.isArray(state?.agents) ? state.agents : []
      const allChats = activeGroup === ALL_CHATS
      const group = allChats
        ? null
        : groups.find((row) => row.id === activeGroup) ?? groups[0] ?? null

      const graph = useMemo(() => buildGraph(state), [state])


      // The card and the panel section ask for a group; this is the only place
      // that can answer. The request is taken once, so a stale one does not
      // reassert itself after the user picks something else in the pane.
      useEffect(() => {
        if (sessionId === null) return
        const key = viewKeyOf(sessionId)
        const take = () => {
          const wanted = groupRequests.get(key)
          if (wanted === undefined) return
          groupRequests.delete(key)
          setActiveGroup(wanted)
        }
        take()
        requestListeners.add(take)
        return () => { requestListeners.delete(take) }
      }, [sessionId])

      // Republish what this pane is showing so the rows elsewhere can draw the
      // selection without reaching into another component's state.
      useEffect(() => {
        publishGroup(sessionId, allChats ? ALL_CHATS : group === null ? '' : group.id)
      }, [sessionId, allChats, group === null ? '' : group.id])


      const awake = agents.filter((agent) => agent.live === true).length
      const unread = groups.reduce((sum, row) => sum + (row.unread ?? 0), 0)
      const close = () => {
        if (sessionId === null) return
        // `×` has to close the real Sidebar tab. A local flag would be a copy of
        // a fact the Sidebar already owns, and a copy is what goes stale.
        try {
          const sidebar = shell !== null && typeof shell.get === 'function' ? shell.get('sidebarRight') : undefined
          if (sidebar === undefined) return
          const tabs = typeof sidebar.tabsIn === 'function' ? sidebar.tabsIn(sessionId) : []
          const mine = tabs.find((tab) => tab.kind === SWARM_KIND)
          if (mine !== undefined && typeof sidebar.closeIn === 'function') sidebar.closeIn(sessionId, mine.id)
        } catch {
          /* the panel stays open; the button is not worse than before */
        }
      }
      const saveCamera = (camera) => {
        if (sessionId === null) return
        logTarget = sessionId
        trace('write', { z: camera.zoom, px: camera.pan.x, py: camera.pan.y })
        void post(sessionId, 'camera', { session: sessionId, zoom: camera.zoom, pan: camera.pan })
          .then(() => {
            // The board moved, but this pane does not hold the new body. Drop
            // the tag so the next poll fetches instead of being answered 304.
            forgetTag(sessionId)
          })
          .catch((error) => {
            if (DEBUG.board) console.warn('[swarm-mode] camera was not saved:', error?.message ?? error)
          })
      }

      const moveNode = (id, spot) => {
        if (sessionId === null) return
        void post(sessionId, 'position', { session: sessionId, id, x: spot.x, y: spot.y })
          .then(() => {
            // Same rule as the camera: the body we hold is now behind the
            // board, so the tag goes and the pull below actually transfers.
            forgetTag(sessionId)
            return pull({ force: true })
          })
          .catch((error) => {
            // The local pin stays, so the node does not jump back; the write is
            // simply reported instead of disappearing into an empty catch.
            if (DEBUG.board) console.warn('[swarm-mode] position was not saved:', error?.message ?? error)
          })
      }

      const focusAgent = (id) => {
        // Nothing is remembered here. Clicking a node navigates the Shell, and
        // the ring is the Session this pane is bound to — so it moves when the
        // navigation actually lands, which is also the only honest thing to
        // show. Every node but the human is a real Session: the human is this
        // one, and every agent below is a subagent Session DSH already opens on
        // its own. Handing off to the Shell beats drawing a private transcript,
        // because the Conversation the user lands on is the genuine thing — its
        // tools, its history, its composer.
        //
        // Resolved lazily: this bundle can apply before the Shell's workspace
        // service exists, and caching `undefined` once made the click a no-op.
        let workspace = uiWorkspace
        try {
          const now = shell !== null && typeof shell.get === 'function' ? shell.get('uiWorkspace') : undefined
          if (now !== undefined) {
            uiWorkspace = now
            workspace = now
          }
        } catch {
          /* keep the last known service */
        }
        if (id !== 'human' && workspace !== null && typeof workspace.openSession === 'function') {
          // A child id is stored the way `startActivation` reported it, which is
          // the bare uuid; the Shell keys Sessions as `session-<uuid>`.
          const qualified = String(id).startsWith('session-') ? String(id) : `session-${id}`
          // `openSession` is fire-and-forget: it never throws and says nothing
          // when the target is unknown, so a wrong id fails silently. The Agent
          // Sessions are subagents, and those are addressed by their durable
          // subagent address rather than by id.
          let canonical = qualified
          let address
          // True unless a live session list says otherwise. A board outlives the
          // Sessions it names, so a node can point at one whose conversation was
          // already deleted; `openSession` swallows that and the click reads as
          // "the button is broken". With no snapshot the old behaviour stands —
          // guessing "unknown" from a missing list would break the normal case.
          let known = true
          try {
            const sessions = shell !== null && typeof shell.get === 'function' ? shell.get('sessions') : undefined
            // The board stores the id `startActivation` reported; the Shell may
            // key the same Session with or without the `session-` prefix, so the
            // live list is the authority on the canonical spelling.
            const snapshot = typeof sessions?.list?.getSnapshot === 'function' ? sessions.list.getSnapshot() : undefined
            const ids = Array.isArray(snapshot?.ids) ? snapshot.ids : null
            if (ids !== null) {
              const hit = ids.find((row) => row === qualified) ?? ids.find((row) => row === id) ?? ids.find((row) => String(row).endsWith(String(id)))
              known = hit !== undefined
              if (hit !== undefined) canonical = hit
            }
            if (typeof sessions?.subagentAddress === 'function') {
              address = sessions.subagentAddress(canonical) ?? sessions.subagentAddress(qualified) ?? sessions.subagentAddress(id)
            }
          } catch {
            address = undefined
          }
          // Paint the new ring first: navigation is a layout change and would
          // otherwise swallow the frame that shows the selection.
          const go = () => {
            try {
              workspace.openSession(address ?? qualified)
            } catch {
              /* the graph stays usable when the Shell refuses the switch */
            }
          }
          if (!known) {
            // Nothing to open: leave the selection on the graph instead of
            // firing a call that cannot do anything.
          } else if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => setTimeout(go, 0))
          else go()
        }
        const members = (row) => (Array.isArray(row.members) ? row.members : [])
        const direct = groups.find((row) => members(row).length === 2 && members(row).some((m) => m.id === id))
        const shared = groups.find((row) => members(row).some((m) => m.id === id))
        const target = direct ?? shared
        if (target !== undefined) {
          // Navigation only. This used to also run `setActiveGroup(target.id)`,
          // which made the click a filter change as well — and the Host keeps a
          // pane per Session alive, so the group a node click selected was still
          // there the next time that conversation came back. First switch
          // looked right, every later one opened on a group nobody chose.
          if (sessionId !== null && (target.unread ?? 0) > 0) {
            // `session` is a body field here as well as a query parameter: the
            // routes read the body, and a POST that carried only the query string
            // was answered "not on the board" every time — silently, because the
            // rejection is a 200 and the caller swallows it.
            void post(sessionId, 'read', { session: sessionId, groupId: target.id }).then(pull).catch(() => {})
          }
        }
      }

      const head = h('div', {
        style: {
          height: 42,
          flex: 'none',
          ...ROW_BASE,
          gap: 8,
          padding: '0 12px',
          borderBottom: `1px solid ${C.line}`,
          background: C.panel,
        },
      },
      h(Dot, { on: awake > 0 }),
      h('span', { style: { fontSize: 12, fontWeight: 600 } }, t('panel')),
      h('span', { style: { color: C.faint, fontSize: 11 } }, `${awake}/${agents.length}`),
      unread > 0 ? h(Badge, { n: unread }) : null,
      group === null ? null : h('span', {
        style: {
          display: 'inline-flex', alignItems: 'center', gap: 4, minWidth: 0,
          maxWidth: 118, padding: '2px 7px', borderRadius: 999,
          border: `1px solid ${A[32]}`, color: C.muted, fontSize: 10.5,
        },
      },
      h('span', { style: { color: C.faint } }, '\u2192'),
      h('span', { style: { ...ELLIPSIS } },
        group.label ?? group.name)),
      h('span', { style: { flex: 1 } }),
      h('button', {
        type: 'button',
        title: t('refresh'),
        onClick: () => {
          if (sessionId === null) return
          setRefreshing(true)
          // A refresh paints, it does not delete. This used to call `prune`
          // first, and `prune` treats "not in any workspace's session list" as
          // "the conversation is gone" — but that list only holds the Sessions
          // open right now, so after a reload every dormant member was deleted
          // by the very click meant to redraw them. Cleaning up stays on the
          // explicit `prune` action instead.
          void pull({ force: true })
            .then(() => { setRefreshing(false) })
            .catch(() => { setRefreshing(false) })
        },
        style: {
          width: 24,
          height: 24,
          borderRadius: 7,
          border: `1px solid ${C.line}`,
          background: 'transparent',
          color: refreshing ? A[90] : C.muted,
          fontSize: 12,
          lineHeight: 1,
          fontFamily: 'inherit',
          cursor: 'pointer',
          opacity: refreshing ? 0.6 : 1,
        },
      }, '↻'),
      // The trigger-row preference lives in `cordis.patch.yml` (`triggerRow`),
      // not here. It has to: the claim is made at boot, so a button could only
      // ever promise a reload it cannot perform on its own.
      h('button', {
        type: 'button',
        onClick: () => { if (sessionId !== null) void post(sessionId, 'interrupt', { session: sessionId }).catch(() => null).then(() => pull({ force: true })) },
        style: {
          height: 24,
          padding: '0 9px',
          borderRadius: 7,
          border: '1px solid rgba(239,68,68,.30)',
          background: 'transparent',
          color: 'rgba(252,165,165,1)',
          fontSize: 11,
          fontFamily: 'inherit',
          cursor: 'pointer',
        },
      }, t('stopAll')),
      h('button', {
        type: 'button',
        title: t('close'),
        onClick: close,
        style: {
          width: 24,
          height: 24,
          borderRadius: 7,
          border: 'none',
          background: 'transparent',
          color: C.faint,
          fontSize: 14,
          fontFamily: 'inherit',
          cursor: 'pointer',
        },
      }, '\u00d7'))

      // Switching used to be a row of pills that scrolled sideways, and the
      // overlay never drew it at all — the only way to read another conversation
      // was to leave, pick it somewhere else, and come back. A rail keeps every
      // conversation on screen and turns the current one into a place you can
      // see rather than a value you have to remember.
      const openGroup = (id) => {
        setActiveGroup(id)
        if (sessionId === null) return
        // Reading is what clears a badge: opening the conversation is the claim
        // that you looked at it. "All conversations" shows every group, so it
        // clears them all.
        const ids = id === ALL_CHATS ? groups.map((row) => row.id) : [id]
        for (const groupId of ids) {
          void post(sessionId, 'read', { session: sessionId, groupId }).catch(() => {})
        }
      }
      // Same urgency order the card and the panel use: error > waiting > running
      // > idle > asleep. A dot you have to decode is worse than no dot.
      const toneOf = (status) => status === 'error'
        ? '#ef4444'
        : status === 'waiting'
          ? '#60a5fa'
          : status === 'running'
            ? '#facc15'
            : status === 'idle' ? '#22c55e' : '#52525b'
      // Local copy of the urgency order: `STATE_RANK` lives inside `memberFacts`'
      // closure and nothing outside it can reach that.
      const RANK = { error: 0, waiting: 1, running: 2, idle: 3, asleep: 4 }
      const stateOf = (list) => {
        let best = 'asleep'
        for (const member of list) {
          const row = agents.find((agent) => bareId(agent.id) === bareId(member.id))
          const status = typeof row?.status === 'string' ? row.status : 'asleep'
          if ((RANK[status] ?? 4) < (RANK[best] ?? 4)) best = status
        }
        return best
      }
      const railRow = (key, label, unread, status, active) => h('div', {
        key,
        title: label,
        'data-swarm-row': `rail-${key}`,
        onClick: () => openGroup(key),
        style: {
          ...ROW_BASE,
          gap: 8,
          minHeight: 30,
          padding: '0 8px',
          borderRadius: 8,
          background: active ? C.bg : 'transparent',
          cursor: 'pointer',
        },
      },
      h('span', {
        key: 'dot',
        style: { flex: 'none', width: 6, height: 6, borderRadius: 999, background: toneOf(status) },
      }),
      h('span', {
        key: 'label',
        style: {
          flex: '1 1 0',
          minWidth: 0,
          ...ELLIPSIS,
          fontSize: 12,
          color: active ? C.text : C.muted,
        },
      }, label),
      unread > 0 ? h(Badge, { n: unread }) : null)



      // With every conversation in one stream, "who" is no longer enough to place
      // a message — the same two people can appear in a direct thread and in a
      // three-person room. Naming the conversation is only noise when the stream
      // is already that one conversation, so it appears only when mixed.
      //
      // The name is the *other* side, for the same reason the card names a
      // two-person conversation after the person you are not: the board's own
      // label is written from one particular Session's point of view and reads as
      // "lead · responder · lead" once it is printed next to a sender.
      const viewer = String(sessionId ?? '').replace(/^session-/, '')
      // Bared on both sides: the board stores `session-` ids for some members and
      // bare uuids for others, so comparing `agent.id === viewer` found nothing
      // and the viewer's own role stayed inside the printed label.
      const viewerRole = String(agents.find((agent) => bareId(agent.id) === viewer)?.role ?? '')
      const rosterOf = (row) => (Array.isArray(row?.members)
        ? row.members
        : (Array.isArray(row?.memberIds) ? row.memberIds.map((id) => ({ id: String(id) })) : []))
      const nameOf = (row) => {
        const list = rosterOf(row)
        const other = list.find((m) => bareId(m.id) !== viewer) ?? null
        if (list.length === 2) {
          if (other !== null) {
            const role = String(other.role ?? '')
            if (role !== '') return role
            if (bareId(other.id) === 'human') return t('you')
          }
        }
        const stored = String(row?.label ?? row?.name ?? '')
        if (stored === '') return String(row?.id ?? '')
        const parts = stored.split(' · ').filter((part) => part !== viewerRole && part !== '')
        return parts.length > 0 ? parts.join(' · ') : stored
      }

      const viz = h('div', {
        style: {
          flex: '1 1 0',
          minHeight: 0,
          display: 'flex',
          background: C.panel,
        },
      }, h(Graph, {
        graph,
        state,
        selected,
        sessionId,
        positions: state?.positions ?? null,
        camera: state?.camera ?? null,
        boardRev: state?.rev ?? -1,
        onCamera: saveCamera,
        onDrop: moveNode,
        // A left click picks a node by leaving it. Both callbacks end up in
        // `focusAgent`, but they start from different places: `onSelect` runs on
        // a click, `onContext` only when the member card's Open button is
        // pressed. Wiring them to the same handler is not the same thing as
        // wiring both gestures to the same handler, which is what made the right
        // button navigate away from the node it was meant to describe.
        onSelect: focusAgent,
        onContext: focusAgent,
        // Clearing a ping is the operator saying "seen". There is no optimistic
        // local state for it: the round trip is a few milliseconds on a local
        // Host, and a dot that disappears when the clear actually landed cannot
        // drift out of sync with the board.
        onClearPing: (nodeId) => {
          if (sessionId === null) return
          void post(sessionId, 'ping', { session: sessionId, agent: nodeId })
            .then(() => pull({ force: true }))
            .catch(() => {})
        },
        // Keep the node the operator is looking at where it is: tidying should
        // not move the one thing on screen they were reading.
        onTidy: () => {
          if (sessionId === null) return
          void post(sessionId, 'arrange', { session: sessionId, leave: selected ?? '' })
            .then(() => pull({ force: true }))
            .catch(() => {})
        },
      }))

      if (state !== null && state.swarmMode === false) {
        return h('div', {
          style: {
            height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column',
            alignItems: 'center', justifyContent: 'center', gap: 10, padding: 24,
            textAlign: 'center', background: C.bg, color: C.text, boxSizing: 'border-box',
          },
        },
        h('div', { style: { fontSize: 13, fontWeight: 600 } }, t('notSwarm')),
        h('div', { style: { color: C.faint, fontSize: 12, lineHeight: 1.7, maxWidth: 300 } }, t('notSwarmHint')))
      }

      return h('div', {
        'data-swarm-board': 'true',
        style: {
          position: 'absolute',
          inset: 0,
          width: '100%',
          height: '100%',
          ...COL_BASE,
          overflow: 'hidden',
          background: C.bg,
          color: C.text,
          fontSize: 13,
          fontFamily: 'inherit',
          boxSizing: 'border-box',
        },
      },
      h('style', null, SHEET),
      head,
      h('div', { style: { position: 'relative', flex: '1 1 0', minHeight: 0, display: 'flex' } }, viz),
      error === null ? null : h('div', {
        style: {
          flex: 'none',
          padding: '7px 12px',
          borderTop: '1px solid rgba(239,68,68,.35)',
          background: 'rgba(127,29,29,.20)',
          color: 'rgba(254,202,202,1)',
          fontSize: 11,
        },
      }, error))
    }

    /* ------------------------------------------------------------- seat --- */

    /**
     * Header toggle: one small control beside the Conversation's own header
     * actions, present only in a Session that actually runs in Swarm mode.
     */
    const SWARM_KIND = 'swarm'

    /** Open the board tab in a Session that has a surface for it. `openTabIn`
     *  takes the Session explicitly, which is what this header button needs: the
     *  Header slot is rendered outside the tab body, so the unqualified
     *  `openTab` would throw ("no Session to open a tab in") and the click would
     *  look like a dead button. */
    function openBoard(drawerSessionId) {
      if (drawerSessionId === null) return
      // The tab body publishes the flag itself on mount, which is the only
      // honest evidence that the board is on screen. Claiming it here would
      // leave the composer's send button showing for a tab that never opened.
      try {
        const sidebar = shell !== null && typeof shell.get === 'function' ? shell.get('sidebarRight') : undefined
        if (sidebar === undefined) return
        if (typeof sidebar.openTabIn === 'function') sidebar.openTabIn(drawerSessionId, SWARM_KIND)
        else if (typeof sidebar.openTab === 'function') sidebar.openTab(SWARM_KIND)
      } catch {
        /* the panel stays however the Sidebar left it */
      }
    }

    function SwarmToggle(props) {
      const sessionId = props.sessionId ?? null
      const { state } = useBoard(sessionId)
      if (sessionId === null || state === null || state.swarmMode !== true) return null
      const groups = Array.isArray(state.groups) ? state.groups : []
      const agents = Array.isArray(state.agents) ? state.agents : []
      const unread = groups.reduce((sum, row) => sum + (row.unread ?? 0), 0)
      const awake = agents.filter((agent) => agent.live === true).length
      const toggle = h('button', {
        type: 'button',
        title: t('panel'),
        onClick: () => openBoard(sessionId),
        style: {
          // Block-level, not inline: two inline boxes share a line and then
          // baseline-align, which put this pill at the bottom of the hint panel
          // instead of above it. Block boxes always stack.
          ...ROW_BASE,
          width: 'fit-content',
          gap: 6,
          height: 26,
          padding: '0 9px',
          borderRadius: 8,
          border: `1px solid ${C.line}`,
          background: 'transparent',
          color: C.muted,
          fontSize: 11.5,
          fontWeight: 600,
          fontFamily: 'inherit',
          cursor: 'pointer',
          whiteSpace: 'nowrap',
        },
      },
      h('span', { style: { color: A[90] } }, '\u25c9'),
      h('span', null, t('panel')),
      h('span', { style: { color: C.faint, fontSize: 10.5 } }, `${awake}`),
      unread > 0 ? h(Badge, { n: unread }) : null)
      return toggle
    }

    /**
     * Keeps the board open in whichever Session is on screen.
     *
     * The Sidebar keeps one surface per Session and drops the panel when that
     * surface has nothing to show — which is why switching conversations closed
     * it. Once a board exists this seat re-opens its tab in the Session you
     * arrive at, so the panel simply stays open. It never closes anything.
     */
    function SwarmKeeper(props) {
      const sessionId = props.sessionId ?? null
      const { state } = useBoard(sessionId)
      const swarm = state !== null && state.swarmMode === true

      useEffect(() => {
        if (sessionId === null) return undefined
        if (!swarm) return undefined

        let alive = true
        const attempt = () => {
          if (!alive) return
          try {
            const sidebar = shell !== null && typeof shell.get === 'function' ? shell.get('sidebarRight') : undefined
            if (sidebar === undefined) return
            // openTabIn takes the Session explicitly and stays quiet when that
            // Session has no surface yet; openTab() would throw in that state.
            if (typeof sidebar.openTabIn === 'function') sidebar.openTabIn(sessionId, 'swarm')
            else if (typeof sidebar.openTab === 'function') sidebar.openTab('swarm')
          } catch {
            /* the panel stays however the Sidebar left it */
          }
        }

        attempt()
        // The surface for a freshly entered Session is adopted a beat after the
        // mount, so knock twice more before giving up for this switch.
        const timers = [120, 420, 900].map((ms) => window.setTimeout(attempt, ms))
        return () => {
          alive = false
          for (const timer of timers) window.clearTimeout(timer)
        }
      }, [sessionId, swarm])

      return null
    }

    /**
     * A thrown render would otherwise unmount the whole tab body and read as
     * "the view does not load". Showing the message keeps a bug diagnosable from
     * a screenshot instead of from a debugger.
     */
    // Off-screen harnesses load this bundle with a bare React stub that has no
    // Component class, so the class is only built when the real one exists.
    const SwarmBoundary = typeof React.Component === 'function'
      ? class extends React.Component {
        constructor(props) {
          super(props)
          this.state = { error: null }
        }

        static getDerivedStateFromError(error) {
          return { error }
        }

        render() {
          if (this.state.error === null) return this.props.children
          return h('div', {
            style: {
              padding: 16,
              color: 'rgba(252,165,165,1)',
              fontSize: 12,
              lineHeight: 1.6,
              fontFamily: MONO,
              whiteSpace: 'pre-wrap',
              overflow: 'auto',
            },
          }, String(this.state.error?.stack ?? this.state.error))
        }
      }
      : null

    function SwarmPane(props) {
      const sessionId = props.sessionId ?? null
      if (sessionId === null) return null
      // The board is the workspace's own file, so the conversation in front of
      // you decides which one you see — and a conversation that is not on the
      // roster answers `allowed: false` and gets an explanation, not a graph.
      // The key is the session, and it is what makes "a new conversation opens
      // at all conversations" true for the node-click path as well. Without it
      // React reuses this instance across a switch, `useState(ALL_CHATS)` never
      // runs again, and the next conversation inherits the group of the last one
      // — a group id that usually does not exist there. The board then falls
      // back to `groups[0]` and publishes an id no row matches, which is what
      // "点节点切过去之后群面板一行都不亮" looked like.
      const content = h(SwarmBoard, { key: sessionId, sessionId })
      // Off-screen harnesses load this bundle with a bare React stub that has no
      // Component class; the boundary is a diagnostic, never a requirement.
      return typeof React.Component === 'function' ? h(SwarmBoundary, null, content) : content
    }

    function SwarmPaneTitle() {
      return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
        h('span', { style: { color: A[90] } }, '\u25c9'),
        h('span', null, t('panel')))
    }

    /** The same kind the Host stamps on every relayed message. */
    const SWARM_SOURCE = 'swarm-mode'

    /**
     * Where this message came from, drawn above the native bubble.
     *
     * The native conversation already shows every message this Session received —
     * the problem was that they all look alike. A member reading its own window
     * could not tell a group message from a direct one, and the only way to find
     * out was to open another window and cross-check. One tag removes the reason
     * that second window exists.
     *
     * `matched` is the value our `select` returned. It now carries
     * `{ source }` for *every* user row — a message with no swarm source gets
     * `source: null` and still gets the fold key. Testing the mechanism on a
     * screen with no group traffic was the whole point: the old `select` filtered
     * by source, so the key only appeared on messages most people never see.
     */
    /**
     * One name, drawn as a chip.
     *
     * Shared by the reply footer and the inbound notice tag so a group reads the
     * same wherever it is named: same border, same tint, same `#` prefix. The
     * prefix is a parameter because the notice also names a node, and a node is
     * not a group.
     */
    /**
     * A name, set the way the host sets a label.
     *
     * The shape follows Linear's status badge — 12px caption type, 2px/8px of
     * padding, a neutral fill and a hairline edge — because a chip here is
     * metadata, not a button: it names where a message came from and must lose
     * every stare to the reply beside it. The brand colour is deliberately not
     * used as the fill; Linear keeps its accent for the mark, the CTA and focus
     * rings, and a cyan-tinted pill for every group would turn a quiet byline
     * into decoration.
     */
    /**
     * Categorical hues for group chips.
     *
     * Every chip in the transcript used to share one neutral surface, so two
     * conversations looked like the same conversation twice — the tag named a
     * group without saying which one at a glance. A group now picks one hue and
     * keeps it: the number only routes, the reader recognizes.
     *
     * Eight hues is the whole palette on purpose. Past that, adjacent entries in
     * a row stop being distinguishable, which turns "which group" back into
     * "count the chips". They are spread around the wheel from blue through
     * amber to violet so any two that land next to each other separate, and they
     * sit at one fixed lightness each rather than chasing brand colour.
     */
    const SWARM_HUES = [214, 190, 152, 96, 38, 18, 330, 268]

    /** Whether the renderer can blend a hue with the theme's own label colour. */
    const MIX_OK = (() => {
      try {
        return globalThis.CSS?.supports?.('color', 'color-mix(in srgb, red 10%, transparent)') === true
      } catch {
        return false
      }
    })()

    function hueOf(key) {
      const text = String(key ?? '')
      // FNV-1a: the same group must land on the same hue in every Session and
      // after every reload, which a random or index-based pick would not do.
      let hash = 2166136261
      for (let i = 0; i < text.length; i += 1) {
        hash ^= text.charCodeAt(i)
        hash = Math.imul(hash, 16777619)
      }
      return SWARM_HUES[Math.abs(hash) % SWARM_HUES.length]
    }

    /**
     * One hue, three tones, all derived from the reading theme.
     *
     * The label colour mixes the hue with the theme's own primary label at 84/16,
     * so it brightens on a dark surface and darkens on a light one without a
     * second palette to keep in sync — the same trick the host's alias layer
     * uses. Background and border are the hue at low alpha instead of solid
     * fills: a row of solid chips is a wall of colour, while a tinted hairline
     * reads as a label and still separates two groups at a glance.
     */
    function groupTint(key) {
      const hue = hueOf(key)
      // 52% saturation at 56% lightness: enough chroma that two groups separate
      // at a glance, little enough that a row of three reads as labels rather
      // than as three highlighters. Solid brand fills were rejected for exactly
      // that reason and this is the same judgement one step quieter.
      const accent = `hsl(${hue} 52% 56%)`
      // `color-mix` is what makes one hue adapt to both reading themes; a build
      // without it must still get a legible chip rather than a transparent one
      // whose border and fill both resolve to nothing.
      if (!MIX_OK) {
        return {
          accent: 'var(--dsw-alias-label-secondary, #a8a9b2)',
          bg: 'var(--dsw-alias-markdown-tag, rgba(255,255,255,.06))',
          border: 'var(--dsw-alias-border-l3, rgba(255,255,255,.16))',
          fg: 'var(--dsw-alias-label-secondary, #a8a9b2)',
        }
      }
      return {
        accent,
        bg: `color-mix(in srgb, ${accent} 16%, transparent)`,
        border: `color-mix(in srgb, ${accent} 34%, transparent)`,
        // Mixed a little toward the theme's own label colour so the text reads
        // as a label that happens to be coloured, not as coloured text — pure
        // hue at this size turns into a highlight pen.
        fg: `color-mix(in srgb, ${accent} 75%, var(--dsw-alias-label-primary, #e8e9ee))`,
      }
    }

    function SwarmGroupChip(props) {
      const label = String(props?.name ?? '').trim() || String(props?.id ?? '')
      if (label === '') return null
      const tint = groupTint(props?.id ?? label)
      return h('span', {
        title: label,
        ...(props?.attrs ?? {}),
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: 3,
          padding: '1px 7px 2px',
          borderRadius: 5,
          border: `1px solid ${tint.border}`,
          background: tint.bg,
          color: tint.fg,
          fontSize: 12,
          fontWeight: 500,
          lineHeight: 1.35,
          letterSpacing: '0.01em',
          whiteSpace: 'nowrap',
        },
      },
      h('span', {
        key: 'h',
        style: { color: tint.accent, fontWeight: 600, fontSize: 12, lineHeight: 1.35 },
      }, props?.prefix ?? '#'),
      label)
    }

    /**
     * The row the host draws above a waking message.
     *
     * Its title comes from a closed set of source kinds, so a relayed group
     * message can only ever say "received a request": the group and the sender
     * never reach that line. The envelope header is the one thing the delivery
     * carries, so the title is built from it here.
     *
     * This takes the host's node over, which is why it is behind a preference.
     * Everything else the trigger can mean is mapped back to its own label below,
     * so the only visible difference when it is on is whose name is in the title.
     */
    const TRIGGER_TITLES = {
      'agent-message': '收到任务消息',
      'team-message': '收到团队消息',
      goal: '继续执行目标',
      webhook: '收到外部事件',
      schedule: '自动化任务',
      'tool-jobs': '收到后台任务',
      'cordis-host-runner': '收到插件指令',
      'subagent-settled': '子任务状态更新',
    }

    // One line per page load, so "did our view draw this row" has an answer
    // outside the pixels. A host row and ours can look identical when no group
    // is found, which is what made the switch look broken.
    let triggerRenderLogged = false

    // The claim on `turn-trigger` may be made once per page load.
    //
    // `apply` can run again without a reload when the client re-mounts, and each
    // run registers in its own `host.effect`. The second registration asks for a
    // key the first one already holds, loses, and leaves the slot with neither
    // entry — the host then draws its own row, which is exactly "切两下之后停在
    // 原生，回不去了". Disposing the old claim and re-registering would work too;
    // refusing to register twice is the smaller promise.
    let triggerClaim = null

    function SwarmTurnTrigger(props) {
      const [open, setOpen] = useState(false)
      // The host builds a turn-trigger from the waking user message's own state
      // (`{kind, messageId, seq, time, content, source}`) and hands it over as
      // `node.data`; a build that hands the node itself instead must not turn
      // every field into `undefined`, which reads as "no source" and silently
      // falls back to the generic title. Accept both shapes.
      const node = props?.node ?? {}
      const data = node.data !== null && typeof node.data === 'object' && !Array.isArray(node.data) ? node.data : node
      const blocks = Array.isArray(data.content) ? data.content : []
      const text = blocks
        .filter((block) => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('\n')
      const parsed = /^\[([^\]\n]{1,40})\]\s*([^:\n]{1,40})[:：]/.exec(text)
      const kind = typeof data.source?.kind === 'string' ? data.source.kind : ''
      // The delivery carries its provenance on `source` (`groupName` / `group` /
      // `sender`); the body prefix is only a fallback for messages relayed
      // before those fields existed. Reading the body first left the row generic
      // for every normal delivery, because `deliver` sends the reply text alone.
      const sourceGroup = typeof data.source?.groupName === 'string' && data.source.groupName !== ''
        ? data.source.groupName
        : (typeof data.source?.group === 'string' ? data.source.group : '')
      const sourceSender = typeof data.source?.sender === 'string' ? data.source.sender : ''
      const group = sourceGroup !== '' ? sourceGroup : (parsed === null ? '' : parsed[1].trim())
      const sender = sourceSender !== '' ? sourceSender : (parsed === null ? '' : parsed[2].trim())
      const label = TRIGGER_TITLES[kind] ?? '收到执行请求'
      if (!triggerRenderLogged) {
        triggerRenderLogged = true
        if (DEBUG.trigger) globalThis.console?.warn('[swarm] trigger row drawn by plugin', {
          kind,
          group,
          sender,
          hasSource: data.source !== null && data.source !== undefined,
        })
      }
      const at = Number(data.time)
      const clock = Number.isFinite(at)
        ? new Date(at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
        : ''
      // Geometry copied from the host's own TurnTriggerNodeView.module.css, value
      // for value: 0.5px border-l1, radius-xl, the code-block surface, 12px/16px
      // padding, 10px gap, tertiary label that lifts to secondary on hover, 14px
      // title, xx s-12 clock pushed right, 40px body indent. Only the title's
      // content is ours — everything a reader reads as "the app drew this" is
      // the host's spec, because hand-rolled spacing is what read as amateur.
      return h('section', {
        'data-turn-trigger': '',
        style: {
          minWidth: 0,
          border: '0.5px solid var(--dsw-alias-border-l1, #2a2b31)',
          borderRadius: 'var(--dsw-radius-xl, 20px)',
          background: 'var(--dsw-alias-turn-trigger-bg, var(--dsw-alias-markdown-code-block, #191a1e))',
          transition: 'background-color 100ms ease',
        },
      },
      h('button', {
        type: 'button',
        'aria-expanded': open,
        onClick: () => { setOpen(!open) },
        style: {
          width: '100%',
          ...ROW_BASE,
          gap: 10,
          padding: '12px 16px',
          border: 0,
          background: 'none',
          color: 'var(--dsw-alias-label-tertiary, #74757e)',
          font: 'inherit',
          textAlign: 'left',
          cursor: 'pointer',
          transition: 'color 100ms ease',
        },
      },
      // The icon seat keeps its 14px box even though we have no glyph to put in
      // it: that box plus the 10px gap is what puts the body's 40px indent
      // exactly under the title.
      h('span', {
        key: 'icon',
        'aria-hidden': 'true',
        style: { display: 'inline-flex', flex: 'none', width: 14, height: 14, alignItems: 'center', justifyContent: 'center', color: 'inherit' },
      }, h('span', { style: { width: 6, height: 6, borderRadius: '50%', background: 'currentColor', opacity: 0.9 } })),
      h('span', {
        key: 'title',
        style: { flex: 1, minWidth: 0, overflowWrap: 'anywhere', fontSize: 'var(--dsh-content-font-size, 14px)', display: 'inline-flex', alignItems: 'center', gap: 8 },
      },
      group === '' && sender === ''
        ? h('span', { key: 'label' }, label)
        : [
          // The group keeps the same hue it carries everywhere else in the
          // transcript (the reply chips, the waking message above), so one
          // glance links "this row woke" to "that conversation". Painting it as
          // plain text here would have made the row's own provenance the one
          // place a group has no colour.
          group !== '' ? h(SwarmGroupChip, { key: 'g', id: group, name: group, prefix: '#' }) : null,
          // The host separates a role from its producer with a 2px dot and 8px
          // of air (ContextInjectionRow .sep); a middot would be a different
          // separator language inside the same transcript.
          group !== '' && sender !== '' ? h('span', { key: 'sep', 'aria-hidden': 'true', style: { flex: 'none', width: 2, height: 2, borderRadius: 1, background: 'var(--dsw-alias-label-caption, #81858c)' } }) : null,
          sender !== '' ? h('span', { key: 's', style: { color: 'var(--dsw-alias-label-tertiary, #74757e)' } }, sender) : null,
        ].filter(Boolean)),
      clock === '' ? null : h('time', {
        key: 'clock',
        style: { flex: 'none', marginLeft: 'auto', color: 'inherit', font: 'var(--dsw-font-xxs-12, 400 12px/16px inherit)' },
      }, clock),
      h('span', {
        key: 'chevron',
        'aria-hidden': 'true',
        style: { flex: 'none', color: 'inherit', transform: open ? 'rotate(180deg)' : 'none', transition: 'transform 100ms ease' },
      }, '▼')),
      open
        ? h('div', { style: { padding: '0 16px 12px 40px' } },
          text === '' ? null : h('div', {
            style: {
              maxHeight: 240,
              overflow: 'auto',
              whiteSpace: 'pre-wrap',
              overflowWrap: 'anywhere',
              font: 'var(--dsw-font-xxs-12, 400 12px/16px inherit)',
              color: 'var(--dsw-alias-label-secondary, #a8a9b2)',
            },
          }, text))
        : null)
    }

    /**
     * Whether the trigger row is ours to draw.
     *
     * The answer is not a browser preference any more: it comes from the plugin
     * config (`cordis.patch.yml` → `triggerRow`), because the claim is made while
     * the client boots and a button could never take effect without a reload. The
     * cache below is only a copy of the server's answer, written by
     * `rememberTriggerRow` when the board arrives, so that the next boot knows
     * what to do before the first state request comes back.
     */
    const OVERRIDE_KEY = 'swarm.triggerRow'

    function overrideTriggerRow() {
      try {
        return globalThis.localStorage?.getItem(OVERRIDE_KEY) !== 'native'
      } catch {
        return true
      }
    }

    /**
     * Adopt the server's `triggerRow`, reloading once if it moved.
     *
     * Returns whether the page has to boot again for the new answer to be
     * honoured. A reload writes the same value a second time and finds it
     * already equal, so this settles after one round trip.
     */
    function rememberTriggerRow(value) {
      if (value !== 'swarm' && value !== 'native') return false
      try {
        if (globalThis.localStorage?.getItem(OVERRIDE_KEY) === value) return false
        globalThis.localStorage?.setItem(OVERRIDE_KEY, value)
        return true
      } catch {
        return false
      }
    }

    function SwarmSourceTag(props) {
      const source = props?.matched?.source ?? null
      // Only our own relayed messages carry a source worth naming, so a row
      // without one draws nothing at all. It used to also carry the fold key,
      // which is why it could never return early; that key is gone.
      const tagged = source !== null && typeof source === "object" && source.kind === SWARM_SOURCE
      const group = tagged && typeof source.group === "string" ? source.group : ""
      // The tag names the group the way the graph does; `group` stays as the
      // fallback for messages relayed before `groupName` was written.
      const groupName = tagged && typeof source.groupName === "string" && source.groupName !== "" ? source.groupName : group
      const sender = tagged && typeof source.sender === "string" ? source.sender : ""
      if (groupName === "" && sender === "") return null

      // One badge per row, the rest as plain text. Geist's badge guidance is
      // explicit that two badges side by side mean the row should have been two
      // columns — so the group gets the label and the sender reads as the name
      // beside it, which is also how a byline is set in print.
      return h('div', {
        style: { ...ROW_BASE, justifyContent: 'flex-end', gap: 6, padding: '0 2px 3px' },
      },
      groupName !== ""
        ? h(SwarmGroupChip, {
          key: 'g',
          id: group,
          name: groupName,
          prefix: '#',
          attrs: { 'data-swarm-src': '1', 'data-swarm-group': group },
        })
        : null,
      sender !== ""
        ? h('span', {
          key: 's',
          style: { color: 'var(--dsw-alias-label-caption, #81858c)', fontSize: 12, lineHeight: 1.4, whiteSpace: 'nowrap' },
        }, sender)
        : null)
    }

    /**
     * The same fold key, for assistant replies.
     *
     * Assistant rows do not have the `user.before` chain — that slot is declared
     * only on the `user` node view. What they do have is the `turnTail` list
     * slot, which renders inside the row that closes a turn. So this is an
     * additive entry, not a replacement: the reply keeps its own renderer.
     *
     * Folding therefore cannot clip the row (that would clip this button too).
     * It hides the row's other children instead and shows the summary here.
     */
    /**
     * The groups a reply was tagged into, drawn in the message's bottom bar.
     *
     * The turn is read from the DOM, not from props: the slot does not hand a
     * turn id down, and the tail's own `data-turn-tail` is the only place it
     * exists. So the chips appear one frame after mount — which is invisible next
     * to the message they belong to, and avoids adding a second DOM walk to the
     * fold key's click path.
     */
    /**
     * Collapse turns that belong to some other conversation.
     *
     * Same mechanism the fold key used — clip the row to its first line with two
     * inline styles — but the decision comes from the tag rather than a click, so
     * it can run on its own. A turn is kept when its tags include whatever group
     * the pane is showing; untagged turns are kept too, because everything that
     * predates tagging would otherwise vanish.
     */
    /* ------------------------------------------------- tag filter --- */

    // When a group is selected, the turns tagged for some other group are folded
    // down to their last line: narrowing the transcript is useful, throwing away
    // what was said is not.
    //
    // Two earlier shapes of this failed for reasons worth keeping in the file:
    //
    //  * CSS was the previous attempt. Rules were written against
    //    `data-chat-turn` and scoped by a `data-swarm-pane` stamp, which meant
    //    the stamp had to land before the rules could match, and the stamp was
    //    written from a mount-only effect — if the list was re-created or the
    //    rows were not in the DOM yet, the stamp never landed and the whole
    //    feature silently did nothing. A stylesheet is also invisible to
    //    debugging: "no rule matched" and "rule matched, nothing hid" look the
    //    same from outside.
    //
    //  * Inline styles under a document-wide query were the attempt before that.
    //    `document.querySelectorAll('[data-chat-turn]')` finds the last turn of
    //    *every* pane, so the turn it decided on usually was not the one under
    //    the cursor.
    //
    // This version starts from the row it is mounted in (`closest`), so the turn
    // and the pane both come from the node itself — there is nothing to look up
    // and nothing to scope.
    // `data-chat-paging-anchor` is NOT a marker worth keeping rows for: the
    // Host sets it on every flow row except `turn-process`
    // (`"data-chat-paging-anchor": routedNode.kind !== "turn-process" || void 0`).
    // Treating it as "do not hide" therefore excluded the entire transcript and
    // left only the tool fold — which is what the first live run looked like. The
    // scroll manager re-picks an anchor from the rows that survive, so hiding is
    // safe.
    // The operator's own message is part of the Turn now that a Turn carries the
    // group it was sent to: folding used to keep every `user` row so the reader
    // kept an anchor, but that anchor is now the bar itself, and keeping the
    // question while hiding the answer reads as two different filters fighting.
    const KEEP_KINDS = new Set(['turn-tail', 'turn-trigger', 'steering'])

    // The transcript scroller is whatever ancestor actually scrolls. Asking for
    // `overflow-y: auto` rather than a class name keeps this independent of the
    // Host's own CSS-module hashes.
    function findScroller(from) {
      if (from === null || from === undefined) return null
      let node = from.parentElement
      let hops = 0
      while (node !== null && node !== undefined && hops < 40) {
        const style = typeof getComputedStyle === 'function' ? getComputedStyle(node) : null
        const overflow = style === null ? '' : String(style.overflowY ?? '')
        if ((overflow === 'auto' || overflow === 'scroll') && node.scrollHeight > node.clientHeight) return node
        node = node.parentElement
        hops += 1
      }
      return null
    }

    function SwarmTurnFilter(props) {
      const sessionId = typeof props?.sessionId === 'string' ? props.sessionId : null
      // Same unwrapping as the chip: the tail slot hands over a Turn node, and
      // `String()` on it yields "[object Object]" for every Turn on the page.
      const rawTurn = props?.turn
      const fromProps = typeof rawTurn === 'number'
        ? rawTurn
        : (rawTurn !== null && typeof rawTurn === 'object' && typeof rawTurn.turn === 'number' ? rawTurn.turn : null)
      const ownTurn = fromProps === null ? null : String(fromProps)
      const node = useRef(null)
      const folded = useRef([])
      // What the last run decided. A change here means the reader switched
      // groups (or a tag arrived and one of the two halves changed side), which
      // is the moment the transcript may jump — not every render.
      const decision = useRef(null)
      const [seenTurn, setSeenTurn] = useState(null)
      const [version, setVersion] = useState(0)

      // A build before this one filtered by writing a stylesheet; if a page is
      // still carrying it, its rules would keep hiding rows with nothing on
      // screen to explain why. Removing it once is cheaper than reasoning about
      // who might still have it.
      useEffect(() => {
        if (typeof document === 'undefined') return
        const stale = document.getElementById('swarm-mode/filter')
        if (stale !== null) stale.remove()
      }, [])

      useEffect(() => {
        let el = node.current
        while (el !== null && el !== undefined) {
          if (el.dataset !== undefined && el.dataset.turnTail !== undefined) {
            setSeenTurn(el.dataset.turnTail)
            return
          }
          el = el.parentElement
        }
        setSeenTurn(null)
      }, [ownTurn])

      const turnId = seenTurn ?? ownTurn
      const { state } = useBoard(sessionId)
      const showing = useGroupShowing(sessionId)
      const groups = Array.isArray(state?.groups) ? state.groups : []
      const knownIds = new Set(groups.map((group) => String(group?.id ?? '')))
      // One source: the published selection. It used to fall back to the board's
      // remembered group, but now that a conversation *opens* at "all
      // conversations", that remembered value is a leftover from an earlier
      // visit — a lens nobody chose, applied to a transcript that was supposed
      // to be unfiltered.
      const asText = (value) => (value === null || value === undefined ? '' : String(value))
      const wantedRaw = asText(showing)
      const active = wantedRaw !== '' && wantedRaw !== ALL_CHATS && knownIds.has(wantedRaw) ? wantedRaw : null

      /*
       * Two units, not one Turn.
       *
       * The question and the answer carry their own tags: the operator's message
       * is tagged with the group they were reading when they sent it, the reply
       * with whatever the member chose to post it into. Those are independent
       * decisions — "I said this in 闲聊搭子, the answer went to 前端组" is a real
       * state — so folding them as a single unit would drag the question into a
       * group it was never said in.
       *
       * `source === 'auto'` is the operator's half; everything else is the
       * reply's. A row naming a group that no longer exists is dropped: the
       * operator cannot select it, so treating it as a reason to fold would
       * leave a bar that explains nothing.
       */
      const tagged = (Array.isArray(state?.tags) ? state.tags : [])
        .filter((row) => row !== null && typeof row === 'object')
        .filter((row) => row.sessionId === sessionId && row.turnId === turnId && row.empty !== true)
      const groupsOf = (rows) => rows
        .flatMap((row) => (Array.isArray(row.groups) ? row.groups : []))
        .map((id) => String(id))
        .filter((id) => knownIds.has(id))
      const mineUser = groupsOf(tagged.filter((row) => row.source === 'auto'))
      const mineReply = groupsOf(tagged.filter((row) => row.source !== 'auto'))

      const key = turnId === null ? null : `${sessionId}\u0000${turnId}`
      const reopenedUser = key !== null && reopenedTurns.has(`${key}\u0000u`)
      const reopenedReply = key !== null && reopenedTurns.has(`${key}\u0000r`)
      // A half nobody tagged belongs to no group, so it is not part of a group's
      // transcript either: selecting a group has to shrink it as well, or the
      // filter would keep showing conversations the chosen group never had.
      const foldUser = active !== null && !mineUser.includes(active) && !reopenedUser
      const foldReply = active !== null && !mineReply.includes(active) && !reopenedReply
      const fold = foldUser || foldReply

      // Fold from the row this component is mounted in. `turn-tail` itself is
      // always kept — it holds this bar and the tag chip — and so is every row
      // the Host uses as a paging anchor.
      useEffect(() => {
        const restore = () => {
          for (const [row, prev] of folded.current) row.style.display = prev
          folded.current = []
        }
        const el = node.current
        // Folding and unfolding both change the transcript height above the
        // reader. If they were parked at the bottom — the usual place — leave
        // them there, or switching back to "all conversations" drops them
        // hundreds of pixels up the history and they have to find their place
        // again. If they were reading scrollback, touch nothing.
        const scroller = findScroller(el)
        const pinned = scroller !== null
          && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 8
        const marker = `${active === null ? '' : active}|${foldUser ? 'u' : ''}${foldReply ? 'r' : ''}`
        const switched = decision.current !== marker
        decision.current = marker
        const settle = () => {
          if (scroller === null) return
          // A switch always lands at the bottom, wherever the reader was: the
          // transcript under them is a different one, and keeping an offset
          // across that change is the jump this was added to remove.
          if (switched || pinned) scroller.scrollTop = scroller.scrollHeight
        }
        restore()
        if (!fold) {
          settle()
          return undefined
        }
        // The slot is normally mounted inside the turn's own flow row, so
        // `closest` answers both "which turn is this" and "which list holds the
        // rows". If a renderer change ever mounts it beside the row instead, the
        // fallback walks up to the first ancestor that contains flow rows — the
        // point is to never depend on one nesting shape.
        const host = el !== null && el !== undefined && typeof el.closest === 'function'
          ? el.closest('[data-chat-turn]')
          : null
        let candidates = []
        if (host !== null && host !== undefined) {
          const list = host.parentElement
          if (list !== null && list !== undefined && typeof list.children !== 'undefined') {
            candidates = Array.from(list.children)
          }
        } else {
          let scope = el === null || el === undefined ? null : el.parentElement
          let hops = 0
          while (scope !== null && scope !== undefined && hops < 40) {
            if (typeof scope.querySelector === 'function' && scope.querySelector('[data-chat-turn]') !== null) break
            scope = scope.parentElement
            hops += 1
          }
          if (scope !== null && scope !== undefined && typeof scope.querySelectorAll === 'function') {
            candidates = Array.from(scope.querySelectorAll('[data-chat-turn]'))
          }
        }
        const rows = candidates.filter((row) => {
          if (row === host) return false
          if (row.dataset === undefined || row.dataset.chatTurn !== turnId) return false
          const kind = String(row.dataset.chatFlowKind ?? '')
          if (KEEP_KINDS.has(kind)) return false
          // The question and the answer fold on their own tags.
          return kind === 'user' ? foldUser : foldReply
        })
        debugLog('fold', { sessionId, turnId, active, mineUser, mineReply, rows: rows.length, version })
        for (const row of rows) {
          folded.current.push([row, row.style.display])
          row.style.display = 'none'
        }
        // The bottom bar — copy button, rating, share, token count, timestamp —
        // belongs to the reply. Leaving it floating under a folded turn reads as
        // a broken message: a toolbar with nothing above it. The wrapper this
        // slot lives in keeps one child: the chain that holds this bar.
        if (foldReply) {
          const chrome = typeof el.closest === 'function' ? el.closest('[data-turn-tail]') : null
          if (chrome !== null && chrome !== undefined && chrome.children !== undefined) {
            let keep = el
            while (keep !== null && keep !== undefined && keep.parentElement !== chrome) keep = keep.parentElement
            // A null keep means our own node is not under that wrapper; hiding
            // every child would take the bar down with it.
            if (keep !== null && keep !== undefined) {
              for (const child of Array.from(chrome.children)) {
                if (child === keep) continue
                folded.current.push([child, child.style.display])
                child.style.display = 'none'
              }
            }
          }
          // The tag chip is the reply's own footnote, and it does not always live
          // under that wrapper: the slot renders it in its own row. Hiding the
          // tail's children alone left it standing under a folded turn, which is
          // what "消息的 tag 没折叠进去" looked like.
          const row = host !== null && host !== undefined ? host : el
          if (row !== null && row !== undefined && typeof row.querySelectorAll === 'function') {
            for (const chip of Array.from(row.querySelectorAll('[data-swarm-tags]'))) {
              if (folded.current.some(([node]) => node === chip)) continue
              folded.current.push([chip, chip.style.display])
              chip.style.display = 'none'
            }
          }
        }
        settle()
        return restore
      })

      if (!fold) return h('span', { ref: node, style: { display: 'contents' } })

      const activeName = active === null
        ? ''
        : String(groups.find((group) => String(group?.id ?? '') === active)?.name ?? active)
      const anyTags = mineUser.length > 0 || mineReply.length > 0
      const barText = foldUser && foldReply
        ? (anyTags ? `不属于「${activeName}」` : '未归入任何群')
        : foldUser
          ? `提问不属于「${activeName}」`
          : `回复不属于「${activeName}」`
      return h('div', {
        ref: node,
        'data-swarm-fold': '1',
        role: 'button',
        tabIndex: 0,
        title: '展开这一回合',
        onClick: () => {
          if (key === null) return
          // Expanding is per Turn, not per half: a reader who asks to see what
          // was folded wants the exchange, not half of it.
          reopenedTurns.add(`${key}\u0000u`)
          reopenedTurns.add(`${key}\u0000r`)
          setVersion((prev) => prev + 1)
        },
        onKeyDown: (event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return
          event.preventDefault()
          if (key === null) return
          reopenedTurns.add(`${key}\u0000u`)
          reopenedTurns.add(`${key}\u0000r`)
          setVersion((prev) => prev + 1)
        },
      },
      h('span', { key: 'chev', 'data-swarm-chevron': '1', style: { fontSize: 9 } }, '\u25b8'),
      h('span', { key: 'text' }, barText),
      h('span', { key: 'hint', style: { marginLeft: 'auto', opacity: 0.7 } }, '展开'))
    }

    function SwarmMsgTags(props) {
      const sessionId = typeof props?.sessionId === 'string' ? props.sessionId : null
      // The message id is the primary key: a tag marks one reply, not a whole
      // Turn. The tail slot has no message id and falls back to the Turn; the
      // assistant-actions slot has one and uses it.
      const messageId = typeof props?.messageId === 'string' && props.messageId !== '' ? props.messageId : null
      // The tail slot hands over the Turn node's location, and `location.turn`
      // is not always the bare number: it can be the Turn object that carries
      // it. `String()` on that yields "[object Object]" for every Turn on the
      // page, so every chip matched the same tag row — the label never changed
      // and even an untagged Turn showed one. Unwrap the number first; anything
      // that is still not a number is treated as absent rather than stringified.
      const rawTurn = props?.turn
      const fromProps = typeof rawTurn === 'number'
        ? rawTurn
        : (rawTurn !== null && typeof rawTurn === 'object' && typeof rawTurn.turn === 'number' ? rawTurn.turn : null)
      const ownTurn = fromProps === null ? null : String(fromProps)
      const node = useRef(null)
      const [seenTurn, setSeenTurn] = useState(null)

      // The host stamps `data-turn-tail` itself from `data.turn`, so the DOM is
      // the more reliable of the two sources. It is read first; the props value
      // only answers when the ancestor chain has no stamped node.
      useEffect(() => {
        let el = node.current
        while (el !== null && el !== undefined) {
          if (el.dataset !== undefined && el.dataset.turnTail !== undefined) {
            setSeenTurn(el.dataset.turnTail)
            return
          }
          el = el.parentElement
        }
        setSeenTurn(null)
      }, [ownTurn])

      const turnId = seenTurn ?? ownTurn

      // Confirming every visible Turn is safe: `tag-confirm` writes a row only
      // for a Turn that was really tagged, and a repeated confirm is a no-op.
      // Restricting it to the last Turn was the reason a chip never appeared on
      // a reply that had already scrolled up.
      useEffect(() => {
        if (turnId === null || sessionId === null) return
        // The reply is logged, not swallowed: "no chip" has two very different
        // causes — the request never left, or it came back empty — and only this
        // line tells them apart.
        void post(sessionId, 'tag-confirm', { session: sessionId, turn: turnId, messageId: messageId ?? '' })
          .catch((error) => console.warn('[swarm] tag-confirm failed', String(error?.message ?? error)))
      }, [turnId, sessionId])

      const { state } = useBoard(sessionId)
      // A row is shown only against the exact message it settled on. Matching by
      // Turn instead paints every assistant message of that turn — a turn holds
      // one message per tool step, not one message — so an untagged message
      // inside a tagged turn grew a chip it never earned.
      const list = state === null
        ? []
        : (Array.isArray(state.tags) ? state.tags : [])
          .filter((row) => {
            if (!Array.isArray(row.groups) || row.groups.length === 0) return false
            // A row can record a tag whose Turn produced no reply (`empty`). There
            // is no message to hang a chip on, and drawing one would put a group
            // on a reply that never mentioned it.
            if (row.empty === true) return false
            if (turnId === null) return false
            // Turns are numbered per Session while the board is shared by every
            // Session in the workspace, so a bare turn number collides the moment
            // two members are on the same count — that is what drew a chip on a
            // reply nobody tagged. New rows name their Session in the same
            // spelling the browser receives; rows written before that are not
            // attachable and stay invisible.
            const mine = typeof sessionId === 'string' ? sessionId : ''
            if (row.sessionId !== mine) return false
            return row.turnId === turnId
          })
          .flatMap((row) => (Array.isArray(row.groups) ? row.groups : []))

      // Why nothing is drawn is otherwise invisible: an empty chip and a chip
      // whose keys resolve to nothing look identical from outside. One line per
      // change of keys tells "board never loaded", "id never resolved" and "row
      // has no id yet" apart.
      useEffect(() => {
        if (list.length > 0) return
        debugLog('chip', {
          sessionId,
          messageId,
          turnId,
          rows: Array.isArray(state?.tags) ? state.tags.length : 0,
        })
      }, [list.length, sessionId, messageId, turnId, state])

      if (list.length === 0) {
        // The wrapper has to exist even when there is nothing to show: the effect
        // climbs from this node to find the turn, and returning null leaves the
        // ref empty, so the turn is never found and nothing can ever appear.
        // `display: contents` keeps an empty box from taking any space.
        return h('span', { ref: node, style: { display: 'contents' } })
      }
      const names = (Array.isArray(state?.groups) ? state.groups : [])
      return h('span', {
        ref: node,
        // Named so the fold can find it: the chip belongs to the reply, so a
        // folded reply must not leave its group standing on its own.
        'data-swarm-tags': '1',
        // Its own line under the reply, so it reads as a footnote to the message
        // rather than a control: small, quiet, and pushed to the right edge where
        // the meta line lives. A reply can name several groups, and each one now
        // carries its own hue, so the row wraps instead of shrinking: an unread
        // chip is noise, a squeezed one is unreadable.
        style: {
          ...ROW_BASE,
          flexWrap: 'wrap',
          justifyContent: 'flex-end',
          gap: 6,
          marginTop: 4,
          marginBottom: 1,
          lineHeight: 1,
        },
      }, [...new Set(list)].map((id) => {
        const group = names.find((row) => String(row.id) === id)
        return h(SwarmGroupChip, { key: id, id, name: group?.name, prefix: '#' })
      }))
    }

    /**
     * Which conversations on the board this Session can be reached in, as a
     * section of the session panel.
     *
     * The panel already answers "where am I" with the workspace and the
     * subagents this Session owns. This is the other half of that answer: the
     * conversations. `All conversations` is pinned on top because it describes
     * the state the transcript is in right now — nothing filtered — and a list
     * that began with the groups would be describing a filter that is not
     * applied.
     *
     * Rows only. Nothing is wired to them: the filter lands with the transcript
     * view, and until then a row that looks pressable but does nothing is worse
     * than a row that looks like it will become one.
     */
    // Hover cannot be written inline, and the alternative — a hover state per row
    // in React — makes every pointer move a re-render of the whole list. One style
    // element carries the rule instead, with the panel's own hover token and the
    // same `@media (hover:hover)` guard the native rows use, so a touch device
    // does not leave a row stuck in the hovered state after a tap.
    // A fallback matters more here than elsewhere: an undefined custom property
    // makes the whole declaration invalid, so the row would go flat with no
    // visible symptom in the markup — only a screenshot would catch it.
    const ROW_HOVER_CSS = '@media (hover:hover){[data-swarm-row]:hover{background:var(--dsw-alias-interactive-bg-hover, rgba(255,255,255,.06))}}'
    const rowHoverStyle = () => h('style', { key: 'row-hover' }, ROW_HOVER_CSS)

    // Native panel rows are 28px tall on a 13/20 type scale, with a 16x20 glyph
    // cell at each end: the status glyph's centre lands 14px from the row start,
    // the title starts at 30px, and the chevron's centre sits 14px from the row
    // end. Those numbers are not a taste call — they are the columns the subagent
    // rows above already sit on, and matching them is the difference between a
    // section that belongs to the panel and one that is merely next to it.
    const FONT_XS_13 = 'var(--dsw-font-xs-13, 13px/20px var(--dsw-font-family))'
    const FONT_XXS_12 = 'var(--dsw-font-xxs-12, 12px/18px var(--dsw-font-family))'
    const RADIUS_SM = 'var(--dsw-radius-sm, 8px)'
    const LABEL_PRIMARY = 'var(--dsw-alias-label-primary, #f4f4f5)'
    const LABEL_TERTIARY = 'var(--dsw-alias-label-tertiary, #74757e)'
    /*
     * The three shapes that recur across the panel, named once.
     *
     * Almost every inline style in this file is unique geometry — measured
     * against the host's own rows — so there is nothing to deduplicate there.
     * What does repeat is the *container* shape: a row that centres its
     * children, a column that lets a flex child shrink, and the three-property
     * truncation. Writing those as `...ROW_BASE` keeps the part that varies
     * (gap, padding, colour) on the same line as the element instead of burying
     * it under five properties that are identical everywhere.
     */
    const ROW_BASE = { display: 'flex', alignItems: 'center' }
    const COL_BASE = { display: 'flex', flexDirection: 'column' }
    const ELLIPSIS = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }
    const STATE_TONE = {
      error: '#ef4444',
      waiting: '#60a5fa',
      running: '#facc15',
      idle: '#22c55e',
      asleep: '#52525b',
    }

    const glyphCell = (child) => h('span', {
      style: {
        display: 'grid',
        placeItems: 'center',
        width: 16,
        height: 20,
        flex: 'none',
        color: LABEL_TERTIARY,
      },
    }, child)

    const rowChevron = () => h('svg', {
      width: 16,
      height: 16,
      viewBox: '0 0 16 16',
      fill: 'none',
      style: { display: 'block' },
    }, h('path', {
      d: 'M6.4 4.3 L10 8 L6.4 11.7',
      stroke: 'currentColor',
      strokeWidth: 1.4,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
    }))

    const rowDot = (status) => h('span', {
      style: {
        display: 'block',
        width: 7,
        height: 7,
        borderRadius: '50%',
        background: STATE_TONE[status] ?? STATE_TONE.asleep,
      },
    })

    function SwarmGroups(props) {
      const given = typeof props?.sessionId === 'string' && props.sessionId !== '' ? props.sessionId : null
      // A conversation that is being reloaded reports no id for a frame or two
      // (the whole pane goes through a null state while the new Session is put in
      // place). Returning null on that frame is what made the section blink out
      // and the panel jump — so hold the last id we were given and keep drawing
      // the same board until a real one arrives.
      const held = useRef(null)
      if (given !== null) held.current = given
      const sessionId = given ?? held.current
      const { state } = useBoard(sessionId)
      // Every hook runs on every render, guards come after. `state` is null on the
      // very first paint of a cold client (nothing cached yet) and non-null one
      // frame later; returning between the two would change the number of hooks
      // between renders, which React treats as a fatal error — it unmounts the
      // subtree and every section in the panel with it, until the app restarts.
      // That is why the whole 群 block (and the built-in 子智能体 one next to it)
      // stayed gone after a reload instead of flickering back.
      const showing = useGroupShowing(sessionId)
      const facts = sessionId === null || state === null ? null : memberFacts(state, sessionId)
      if (facts === null) return null
      // The panel draws its own section title; this is only the body.
      const pick = (groupId) => {
        requestGroup(sessionId, groupId)
        // Publish as well as request. `requestGroup` only lands inside the board
        // component, and the transcript filter reads the published map — waiting
        // for the board tab to mount made the click look like it did nothing.
        publishGroup(sessionId, groupId)
        openBoard(sessionId)
      }
      // `pickId` exists because the "all conversations" row is keyed `all` for
      // its DOM/test name, while the value it has to send is the sentinel.
      // Passing the key sent the literal string "all", which is not a group and
      // not the sentinel either: the board fell through to `groups[0]`, so the
      // click selected the first group and the row never lit up.
      const line = (key, label, meta, status, active, pickId = key) => h('div', {
        key,
        'data-swarm-row': key,
        role: 'button',
        tabIndex: 0,
        onClick: () => pick(pickId),
        onKeyDown: (event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return
          event.preventDefault()
          pick(pickId)
        },
        style: {
          boxSizing: 'border-box',
          ...ROW_BASE,
          gap: 8,
          minWidth: 0,
          minHeight: 28,
          padding: '4px 6px',
          borderRadius: RADIUS_SM,
          font: FONT_XS_13,
          color: LABEL_PRIMARY,
          cursor: 'pointer',
          // Selected steps *up* on the panel (layer-1 surface) and *down* on the
          // card (layer-2 surface) — same idea, opposite sign, so the row is
          // always one step away from whatever it is printed on.
          ...(active === true ? { background: C.panel } : {}),
        },
      },
      glyphCell(rowDot(status)),
      h('span', {
        style: { ...ELLIPSIS, flex: 1, minWidth: 0 },
      }, label),
      meta === ''
        ? null
        : h('span', {
          style: { flex: 'none', color: LABEL_TERTIARY, font: FONT_XXS_12, fontVariantNumeric: 'tabular-nums' },
        }, meta),
      glyphCell(rowChevron()))
      return h('div', { style: { ...COL_BASE, minWidth: 0 } },
        rowHoverStyle(),
        // `undefined` means "this pane has not published a selection yet" —
        // which is the state every fresh mount starts in, and it is exactly
        // "all conversations". Testing only '' and the sentinel left the panel
        // with no row lit until something else happened to publish.
        line('all', t('allChats'), '', facts.status,
          showing === undefined || showing === '' || showing === ALL_CHATS, ALL_CHATS),
        facts.groups.map((group) => line(
          group.id,
          group.label,
          group.size > 2 ? `${group.size} ${t('members')}` : '',
          group.status,
          showing === group.id,
        )))
    }


    /** The collaboration row belongs to another package, so it is not replaced
     *  here — replacing it loses its exact type, spacing and focus behaviour.
     *  Instead a flag on the document hides that one row while a swarm Session
     *  is open, and the native row returns untouched everywhere else. */
    function SwarmMark(props) {
      const sessionId = props.sessionId ?? null
      const { state } = useBoard(sessionId)
      const on = state !== null && state.swarmMode === true
      useEffect(() => {
        if (typeof document === 'undefined') return undefined
        const body = document.body
        if (on) body.setAttribute('data-swarm-mode', '1')
        else body.removeAttribute('data-swarm-mode')
        return () => { body.removeAttribute('data-swarm-mode') }
      }, [on])
      if (!on) return null
      return h('style', null, '[data-swarm-mode="1"] [data-model-menu-pane="agent-team"]{display:none!important}')
    }

    function apply(host) {
      try {
        const workspace = typeof host.get === 'function' ? host.get('uiWorkspace') : undefined
        if (workspace !== undefined) uiWorkspace = workspace
        shell = host
      } catch {
        uiWorkspace = null
      }
      // Ask again once the Shell's workspace service is actually there.
      if (typeof host.inject === 'function') {
        try {
          host.inject(['uiWorkspace'], (scope) => {
            const workspace = typeof scope?.get === 'function' ? scope.get('uiWorkspace') : undefined
            if (workspace !== undefined) uiWorkspace = workspace
          })
        } catch {
          /* the lazy lookup in focusAgent covers this */
        }
      }
      host.effect(() => {
        try {
          return host.locale.register(NS, { en, zh })
        } catch {
          return undefined
        }
      })

      // Bind the dictionary. Without this the whole panel reads the English
      // table by hand — `zh` was registered and then never reached, so a Chinese
      // client saw English labels forever. The store re-renders every locale
      // slot when the language changes, so a fresh `t` is picked up on the next
      // paint; the fallback keeps the panel legible if the Host has no locale.
      const bindLocale = () => {
        try {
          const bound = typeof host.locale?.bind === 'function' ? host.locale.bind(NS) : null
          setTranslator(bound)
          return true
        } catch {
          setTranslator(null)
          return false
        }
      }
      if (!bindLocale() && typeof host.inject === 'function') {
        try {
          host.inject(['locale'], () => { bindLocale() })
        } catch {
          /* the English table stays */
        }
      }

      host.effect(() => host.slots.inject('conversation.session.header.utilities', () => host.slots.register({
        name: 'conversation.session.header.utilities',
        id: 'swarm-mode/toggle',
        order: 70,
        locale: NS,
      }, SwarmToggle)))

      host.effect(() => host.slots.inject('conversation.session.header.utilities', () => host.slots.register({
        name: 'conversation.session.header.utilities',
        id: 'swarm-mode/mark',
        order: 71,
        locale: NS,
      }, SwarmMark)))

      // The message-source seat of the native user bubble. This is the whole
      // point of the tag: the conversation window a member already has should say
      // which conversation a message came from, instead of sending the reader off
      // to a second window to find out.
      //
      // `select` is the chain slot's router — entries are tried in ascending
      // `order` and the first non-null result reaches the chosen component as
      // `matched`. Returning null means "not mine", and no content is drawn.
      try {
        host.effect(() => host.slots.inject('conversation.chat.user.before', () => host.slots.register({
          name: 'conversation.chat.user.before',
          id: 'swarm-source',
          order: 100,
          // Matches every user row, not just ours. The chain elects the first
          // non-null entry, so this makes the fold key universal — which is what
          // a mechanism test needs. If another plugin also lives in this chain it
          // would now lose the election; nothing else in this profile does.
          // The host hands this slot exactly `{source: node.data.source, kind:
          // node.kind}` — no message body — so the envelope header cannot be
          // read from here. The source object only exists when the sender put it
          // in the message data, which `sendMessage` does not carry.
          select: (owner) => ({ source: owner?.source ?? null }),
        }, SwarmSourceTag)))
      } catch { /* a build without the chat row: the tag is an improvement, not a requirement */ }

      // Claiming the host's trigger row. This has rendered before in this build,
      // so it is not a dead path — the open question is only whether the claim
      // still wins after the switch is flipped, which the log below answers
      // instead of guessing. `console.warn` because a silent loss is exactly
      // what made two switch positions look identical.
      if (overrideTriggerRow()) {
        if (triggerClaim !== null) {
          if (DEBUG.trigger) globalThis.console?.warn('[swarm] trigger claim already held; not asking twice')
        } else {
          try {
            triggerClaim = host.slots.inject('conversation.chat.node', () => host.slots.register({
              name: 'conversation.chat.node',
              key: 'turn-trigger',
              locale: NS,
            }, SwarmTurnTrigger))
            if (DEBUG.trigger) globalThis.console?.warn('[swarm] trigger claim accepted', { handle: typeof triggerClaim })
          } catch (error) {
            triggerClaim = null
            if (DEBUG.trigger) globalThis.console?.warn('[swarm] trigger claim rejected', String(error?.message ?? error))
          }
        }
      } else {
        if (DEBUG.trigger) globalThis.console?.warn('[swarm] trigger claim off (triggerRow = native in cordis.patch.yml)')
      }

      // The transcript filter, one entry per Turn. It draws nothing unless the
      // Turn was tagged for a group other than the selected one, in which case it
      // draws a bar there and hides that Turn's rows through a pane-scoped
      // stylesheet. `order: 20` keeps the bar above the chip (`order: 30`), so a
      // collapsed Turn still ends with the chip that explains where it went.
      try {
        host.effect(() => host.slots.inject('conversation.chat.turnTail', () => host.slots.register({
          name: 'conversation.chat.turnTail',
          id: 'swarm-turn-filter',
          order: 20,
          locale: NS,
          // Same omission as the chip: the tail slot is handed `{turn, seq,
          // openFile}` and no session, and without one the filter cannot tell
          // whose tags to read and quietly does nothing.
          inject: (sessionId) => ({ sessionId }),
        }, SwarmTurnFilter)))
      } catch { /* same: additive, not required */ }

      try {
        // The chip sits where the reply ends and the action row begins: the host
        // draws `turnTail` between the body and `MessageIconActions`, which is
        // exactly the spot a tag belongs. One per Turn is also the real shape of
        // the feature — `swarm_tag` names where an entire reply goes, so a Turn
        // carries at most one such row.
        host.effect(() => host.slots.inject('conversation.chat.turnTail', () => host.slots.register({
          name: 'conversation.chat.turnTail',
          id: 'swarm-mode/tags',
          order: 30,
          locale: NS,
          // The tail slot receives `{ turn, seq, openFile }` and no session.
          inject: (sessionId) => ({ sessionId }),
        }, SwarmMsgTags)))
      } catch { /* same: additive, not required */ }

      host.effect(() => host.slots.inject('conversation.session.header.utilities', () => host.slots.register({
        name: 'conversation.session.header.utilities',
        id: 'swarm-mode/keeper',
        order: 72,
        locale: NS,
      }, SwarmKeeper)))



      // The session panel (the card behind the header's environment button) takes
      // whole sections, not rows: since v0.2.2-rc.3 the old subagent footer slot
      // is gone and everything moved in here. `order` keeps this above the
      // built-in "shared tasks" section at 250.
      //
      // Wrapped because a build without the session panel would otherwise throw
      // out of `apply` and take every other registration down with it.
      try {
        host.effect(() => host.slots.inject('conversation.session.panel.section', () => host.slots.register({
          name: 'conversation.session.panel.section',
          id: 'swarm-groups',
          order: 240,
          label: () => t('groups'),
          locale: NS,
        }, SwarmGroups)))
      } catch {
        /* no session panel in this build */
      }

      host.effect(() => host.slots.inject('sidebar.right.pane.tab', () => host.slots.register({
        name: 'sidebar.right.pane.tab',
        key: 'swarm-mode',
        locale: NS,
      }, SwarmPane)))

      host.effect(() => host.slots.inject('sidebar.right.pane.tab.title', () => host.slots.register({
        name: 'sidebar.right.pane.tab.title',
        key: 'swarm-mode',
        locale: NS,
      }, SwarmPaneTitle)))

      // The tab type registry may not have been created yet when this bundle
      // applies — asking once and giving up left the Sidebar without a Swarm
      // entry for the rest of the session. `inject` waits for the service.
      const declareTab = (scope) => {
        const read = (holder) => (holder !== null && holder !== undefined && typeof holder.get === 'function'
          ? holder.get('sidebarRightTabs')
          : undefined)
        const tabs = read(scope) ?? read(host)
        if (tabs === undefined) return
        const run = typeof scope?.effect === 'function' ? scope : host
        run.effect(() => {
          try {
            const off = tabs.register({
              id: 'swarm-mode',
              kind: 'swarm',
              keepMounted: true,
              title: () => t('panel'),
              guide: [{
                id: 'swarm-mode',
                order: 40,
                title: () => t('panel'),
                description: () => t('guideDesc'),
              }],
            })
            return () => { off() }
          } catch (error) {
            console.error('[swarm-mode] tab type registration failed', error)
            return () => {}
          }
        })
      }
      if (typeof host.inject === 'function') host.inject(['sidebarRightTabs'], declareTab)
      else host.effect(() => { declareTab(host) })

      return { name: 'swarm-mode-client' }
    }

    return { name: 'swarm-mode-client', inject: ['slots', 'locale'], apply }
  },
})


