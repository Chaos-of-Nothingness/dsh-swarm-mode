import { blankState, normalizeState, unreadFor, bumpUnread, clearUnread, pruneUnread } from '../src/board.js'

let bad = 0
const ok = (cond, label) => { if (!cond) { bad++; console.log('FAIL', label) } else console.log('PASS', label) }

const s = blankState()
ok(!('messages' in s), 'blank state has no messages')
ok(!('seenAt' in s), 'blank state has no seenAt')
ok(typeof s.unread === 'object' && s.unread !== null, 'blank state has unread table')

bumpUnread(s, 'g1', ['h', 'a1', 'a2'], 'human')
ok(unreadFor(s, 'a1', 'g1') === 1, 'sender never counts itself')
ok(unreadFor(s, 'a2', 'g1') === 1, 'other member counted')
ok(unreadFor(s, 'a1', 'g2') === 0, 'other group untouched')

clearUnread(s, 'a1')
ok(unreadFor(s, 'a1', 'g1') === 0, 'clearUnread zeroes it')

bumpUnread(s, 'g1', ['h', 'a1'], 'human')
pruneUnread(s, new Set(['a1']))
ok(unreadFor(s, 'a1', 'g1') === 0, 'pruneUnread drops gone members')
ok(unreadFor(s, 'h', 'g1') === 2, 'pruneUnread keeps live members, counts accumulate')

const legacy = normalizeState({ seq: 4, groups: [{ id: 'g1' }], messages: [{ id: 'm', groupId: 'g1' }], seenAt: { a: 1 }, reads: {} })
ok(!('messages' in legacy) && !('seenAt' in legacy) && !('reads' in legacy), 'legacy fields stripped on load')
ok(legacy.seq === 4, 'seq survives normalization')

console.log(bad === 0 ? 'all storage probes passed' : `${bad} failed`)
process.exit(bad === 0 ? 0 : 1)





