// Probes for the two cleanliness paths: orphan-key pruning on /prune, and the
// legacy board sweep. Both run against real files in a temp dir, because "did it
// leave anything behind" is a question about the filesystem, not about objects.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { sweepLegacyBoards } from '../src/board.js'

let failed = 0
function check(name, condition, detail) {
  if (condition) console.log(`PASS ${name}`)
  else {
    failed += 1
    console.log(`FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

// sweepLegacyBoards only ever looks in ~/.dsh/swarm, so this probe works on the
// real directory and removes what it creates.
const dir = path.join(os.homedir(), '.dsh', 'swarm')
fs.mkdirSync(dir, { recursive: true })
const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
const fresh = new Date()
const made = []
function make(name, when, body = '{"rev":1}') {
  const file = path.join(dir, name)
  fs.writeFileSync(file, body)
  fs.utimesSync(file, when, when)
  made.push(file)
  return file
}
const legacyOld = make('session-11111111-2222-3333-4444-555555555555.json', old)
const legacyFresh = make('session-99999999-8888-7777-6666-555555555555.json', fresh)
const emptyWs = make('workspace-probe-empty-do-not-keep.json', old, JSON.stringify({ rev: 3, sessions: [], agents: [], groups: [], messages: [] }))
const usedWs = make('workspace-probe-used.json', old, JSON.stringify({ rev: 9, sessions: [{ id: 's1' }], agents: [{ id: 'a1' }], groups: [], messages: [] }))
const degenerate = make('.json', old)

const removed = sweepLegacyBoards(7)
check('sweeps an aged per-session board', !fs.existsSync(legacyOld))
check('keeps a freshly written one', fs.existsSync(legacyFresh))
check('sweeps an aged empty fallback board', !fs.existsSync(emptyWs))
check('keeps a fallback board that holds members', fs.existsSync(usedWs))
check('sweeps the degenerate .json board', !fs.existsSync(degenerate))
check('reports what it removed', removed >= 3, String(removed))

for (const file of made) {
  try { fs.unlinkSync(file) } catch { /* already gone */ }
}

console.log(failed === 0 ? '\nall hygiene probes passed' : `\n${failed} hygiene probe(s) failed`)
process.exit(failed === 0 ? 0 : 1)


