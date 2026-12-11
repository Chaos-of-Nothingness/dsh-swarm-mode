// Probe for the tail-chrome fold: when the reply half folds, the message footer
// (copy/rating/share/tokens/timestamp) goes with it — our own bar must survive.
import fs from 'node:fs'

const src = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const start = src.indexOf('function SwarmTurnFilter(')
if (start < 0) throw new Error('SwarmTurnFilter not found')
let depth = 0, end = -1
for (let k = src.indexOf('{', start); k < src.length; k += 1) {
  const c = src[k]
  if (c === '{') depth += 1
  else if (c === '}') { depth -= 1; if (depth === 0) { end = k + 1; break } }
}
const body = src.slice(start, end)

function el(tag, { cls = '', attrs = {}, children = [] } = {}) {
  const node = {
    tag, children: [], parentElement: null, style: {}, dataset: {}, className: cls,
    classList: { add() {}, remove() {}, contains(c) { return cls.split(' ').includes(c) } },
    setAttribute(k, v) { this.dataset[k.replace(/^data-/, '')] = v },
    closest(sel) {
      const m = /^\[data-([a-z-]+)\]$/.exec(sel)
      const key = m === null ? null : m[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase())
      let p = this
      while (p) { if (key !== null && p.dataset?.[key] !== undefined) return p; p = p.parentElement }
      return null
    },
  }
  for (const [k, v] of Object.entries(attrs)) node.dataset[k] = v
  for (const child of children) { child.parentElement = node; node.children.push(child) }
  return node
}

const TURN = '4'
const groups = [{ id: '前端组', name: '前端组' }, { id: '闲聊搭子', name: '闲聊搭子' }]
const tags = [
  { turnId: TURN, sessionId: 'S', messageId: 'm1', groups: ['前端组'], source: 'auto' },
  { turnId: TURN, sessionId: 'S', messageId: 'm2', groups: ['闲聊搭子'], source: 'tag' },
]

const h = (type, props, ...kids) => ({ type, props: { ...props, children: kids } })
const calls = []
let currentShowing = null
const React = {
  useState(initial) { return [typeof initial === 'function' ? initial() : initial, () => {}] },
  useRef(initial) { return { current: initial ?? null } },
  useEffect(fn) { calls.push(fn) },
}

const preamble = `
const LOCAL_SESSION = 'S'
const ALL_CHATS = '\\u0000all'
const SWARM_MODE_CONFIG = { debug: false }
const C = { line: '#333', muted: '#888' }
const KEEP_KINDS = new Set(['turn-tail', 'turn-process', 'turn-error'])
const reopenedTurns = new Set()
const foldTurns = 1
const debugLog = () => {}
const readTurnId = () => null
const sessionKey = (x) => x
const findScroller = () => null
const h = ARGS.h
const useBoard = () => ({ state: ARGS.state })
const useGroupShowing = () => ARGS.showing
${body}
return SwarmTurnFilter
`

function mount(showing) {
  const factory = new Function('React', 'ARGS', 'useState', 'useEffect', 'useRef', preamble)
  return factory(React, { h, state: { groups, tags, sessions: [] }, showing }, React.useState, React.useEffect, React.useRef)
}

function visible(node) { return node.style.display !== 'none' }

let failures = 0
const check = (ok, label) => { if (!ok) failures += 1; console.log(`${ok ? 'PASS' : 'FAIL'} ${label}`) }

function build() {
  const ourNode = el('div', { attrs: { swarmFilter: TURN } })
  const tailContent = el('div', { cls: 'tail' })
  const actions = el('div', { cls: 'actions' })
  const nodeWrap = el('div', { cls: 'slot', children: [ourNode] })
  const chrome = el('div', { attrs: { turnTail: TURN }, children: [tailContent, actions, nodeWrap] })
  const tailRow = el('div', { attrs: { chatTurn: TURN, chatFlowKind: 'turn-tail' }, children: [chrome] })
  const contentRow = el('div', { attrs: { chatTurn: TURN, chatFlowKind: 'assistant-step' } })
  const userRow = el('div', { attrs: { chatTurn: TURN, chatFlowKind: 'user' } })
  const list = el('div', { children: [contentRow, tailRow, userRow] })
  return { ourNode, tailContent, actions, nodeWrap, chrome, tailRow, contentRow, userRow, list }
}

// 1. reply folds (active = 前端组, reply tagged 闲聊搭子): footer hidden, bar kept
{
  const dom = build()
  calls.length = 0
  const Component = mount('前端组')
  // collect effects from the mount call, then run them with our node attached
  const vnode = Component({ sessionId: 'S', turn: { turn: Number(TURN) }, seq: 0 })
  if (vnode.props?.ref) vnode.props.ref.current = dom.ourNode
  const errors = []
  for (const effect of calls) { try { effect() } catch (error) { errors.push(error) } }
  check(errors.length === 0, `reply folded: no effect threw${errors.length ? ` (${errors[0].message})` : ''}`)
  check(!visible(dom.tailContent), 'reply folded: tail content hidden')
  check(!visible(dom.actions), 'reply folded: action bar hidden')
  check(visible(dom.nodeWrap), 'reply folded: our bar stays')
  check(!visible(dom.contentRow), 'reply folded: the content row is hidden')
  check(visible(dom.tailRow), 'reply folded: the tail row stays (it holds the bar)')
  check(visible(dom.userRow), 'reply folded: the question row stays (it was asked here)')
}

// 2. question folds, reply stays (active = 闲聊搭子): footer untouched
{
  const dom = build()
  calls.length = 0
  const Component = mount('闲聊搭子')
  const vnode = Component({ sessionId: 'S', turn: { turn: Number(TURN) }, seq: 0 })
  if (vnode.props?.ref) vnode.props.ref.current = dom.ourNode
  for (const effect of calls) { try { effect() } catch {} }
  check(visible(dom.tailContent), 'question folded: tail content kept')
  check(visible(dom.actions), 'question folded: action bar kept')
}

// 3. all conversations: nothing hides at all
{
  const dom = build()
  calls.length = 0
  const Component = mount('\u0000all')
  const vnode = Component({ sessionId: 'S', turn: { turn: Number(TURN) }, seq: 0 })
  if (vnode.props?.ref) vnode.props.ref.current = dom.ourNode
  for (const effect of calls) { try { effect() } catch {} }
  check(visible(dom.tailContent) && visible(dom.actions) && visible(dom.contentRow), 'all conversations: nothing folds')
}

console.log(failures === 0 ? '\nall chrome probes passed' : `\n${failures} chrome probe(s) failed`)
process.exit(failures === 0 ? 0 : 1)





