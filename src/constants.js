/**
 * Names the whole plugin agrees on.
 *
 * They live in their own file because every other module needs at least one of
 * them: the board loader keys members by `HUMAN_ID`, the routes hang off
 * `API_PREFIX`, and the tool layer quotes `SWARM_SOURCE` on the messages it
 * injects.
 */

export const SWARM_PRESET = 'swarm'
export const API_PREFIX = '/swarm/api'
export const HUMAN_ID = 'human'

/*
 * The `source.kind` this plugin stamps on the messages it injects.
 *
 * `MessageSourceMap` is merge-extensible, and format V4 admission keeps an
 * unknown producer kind while refusing only the retired `{ kind: 'plugin' }`
 * wrapper — so one name covers both the mail a woken agent receives and the
 * one-line notices the panel emits. It is deliberately not one of the
 * runner's kinds: `agent-message` hard-codes `form: 'relay'` and the log
 * validator enforces that, which would make a one-line notice inexpressible.
 */
export const SWARM_SOURCE = 'swarm-mode'

export const FACE_PRESETS = [
  'person', 'crown', 'run', 'search', 'shield', 'pen',
  'group', 'bubble', 'task', 'box', 'store', 'doc',
]
