/**
 * Contradicting concurrent turns.
 *
 * Two participants send instructions that touch the same file, back to back.
 * The second is composed against a tree that the first is about to change, so
 * by the time it runs the ground has moved — design §Turn queueing's "turn
 * staleness", made visible instead of silent.
 *
 * Checks: the queue accepts both (no depth limit), the second turn is flagged
 * with what changed, a real contradiction pauses for its sender, and a
 * withdraw actually stops it.
 *
 * Usage: node test-queue.mjs <convId>   (daemon must be attached)
 */
import WebSocket from 'ws'

const conv = process.argv[2] ?? 'q1'

let pass = 0, fail = 0
const check = (n, c, extra = '') => {
  if (c) { console.log(`  PASS  ${n}`); pass++ } else { console.log(`  FAIL  ${n} ${extra}`); fail++ }
}

const frames = []
function join(id) {
  const ws = new WebSocket(`ws://localhost:8787?conv=${conv}`)
  ws.on('message', (r) => frames.push({ who: id, e: JSON.parse(String(r)) }))
  return new Promise((res) => ws.on('open', () => {
    ws.send(JSON.stringify({
      convId: conv, channel: 'control',
      body: { kind: 'hello', participantId: id, label: id, isDaemon: false, haveSeq: 1e9 },
    }))
    setTimeout(() => res(ws), 300)
  }))
}

const alice = await join('q-alice')
const bob = await join('q-bob')
await new Promise((r) => setTimeout(r, 500))

const send = (ws, localId, text) => {
  ws.send(JSON.stringify({
    convId: conv, channel: 'conv', body: { kind: 'user_message', localId, text },
  }))
  return localId
}

const stateOf = (localId) =>
  [...frames].reverse()
    .find((f) => f.e.body?.kind === 'turn_state' && f.e.body.localId === localId)?.e.body
const staleOf = (localId) =>
  [...frames].reverse()
    .find((f) => f.e.body?.kind === 'staleness' && f.e.body.localId === localId)?.e.body

const wait = (ms) => new Promise((r) => setTimeout(r, ms))

// Bob must compose against the tree as it exists BEFORE alice's edit lands,
// and his turn must run AFTER it. Sending both instantly does not test that:
// both baselines would be taken pre-edit, and nothing would have moved
// relative to bob's own baseline — which is correct behaviour, just not the
// case under test.
//
// Order matters. A1 must run BEFORE B1 so the edit lands underneath it, and
// B1's baseline must be taken before that edit exists. So: alice sends first
// (starts running immediately), bob sends while it is still in flight.
console.log('\n--- alice starts editing; bob queues behind her on the same file ---')
send(alice, 'A1', 'Edit app.js: change the greet function to return an UPPERCASE greeting. Just do it.')
await wait(700)
send(bob, 'B1', 'Edit app.js: change the greet function to return a lowercase greeting. Just do it.')
await wait(600)

const b1 = stateOf('B1')
check('both turns accepted, none rejected for depth',
  stateOf('A1') && b1 && b1.state !== 'rejected',
  `A1=${stateOf('A1')?.state} B1=${b1?.state}`)
console.log(`        A1=${stateOf('A1')?.state}  B1=${b1?.state}${b1?.queuePosition ? ' #' + b1.queuePosition : ''}`)

// Let alice's turn finish and bob's preflight run.
console.log('\n--- waiting for the first turn, then the check on the second ---')
for (let i = 0; i < 60 && !staleOf('B1'); i++) await wait(1000)

const stale = staleOf('B1')
check('second turn is flagged as stale', Boolean(stale),
  'no staleness frame arrived within 60s')

if (stale) {
  console.log(`        turnsAhead=${stale.turnsAhead} changed=[${stale.changedFiles.join(', ')}]`)
  console.log(`        conflict=${stale.conflict}  "${stale.reason}"`)
  check('staleness names the file that changed',
    stale.changedFiles.length > 0, JSON.stringify(stale.changedFiles))
  check('contradiction is detected as a conflict', stale.conflict === true,
    `judged conflict=${stale.conflict}: ${stale.reason}`)
}

// A flagged conflict must park for its sender.
await wait(1500)
const parked = stateOf('B1')
check('conflicting turn pauses for its sender', parked?.state === 'needs_confirm',
  `state=${parked?.state}`)

// The sender withdraws; the turn must not run.
console.log('\n--- bob withdraws ---')
bob.send(JSON.stringify({
  convId: conv, channel: 'conv', body: { kind: 'confirm_turn', localId: 'B1', proceed: false },
}))
await wait(1500)
check('withdraw stops the turn', stateOf('B1')?.state === 'rejected',
  `state=${stateOf('B1')?.state}`)

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
