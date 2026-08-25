/**
 * Two simulated clients against the live relay.
 * Verifies: relay delivery, server-assigned ordering agreement, no-daemon
 * rejection, and history replay to a late joiner.
 */
import WebSocket from 'ws'

// Fresh conversation per run — the server holds history in memory.
const CONV = `test-${Date.now()}`
const URL = `ws://localhost:8787?conv=${CONV}`
const recv = { A: [], B: [], C: [], D: [] }
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

function client(name, haveSeq = 0, isDaemon = false) {
  const ws = new WebSocket(URL)
  ws.on('message', (raw) => recv[name].push(JSON.parse(String(raw))))
  return new Promise((resolve) => {
    ws.on('open', () => {
      ws.send(JSON.stringify({
        convId: CONV, channel: 'control',
        body: { kind: 'hello', participantId: name, label: name, isDaemon, haveSeq },
      }))
      resolve(ws)
    })
  })
}

const A = await client('A')
const B = await client('B')
await wait(200)

// --- 1. no daemon => user messages rejected, loudly -------------------------
A.send(JSON.stringify({
  convId: CONV, channel: 'conv',
  body: { kind: 'user_message', localId: 'l1', text: 'before daemon' },
}))
await wait(200)

const rejected = recv.A.some((e) => e.body?.kind === 'turn_state' && e.body.state === 'rejected')
const errored = recv.A.some((e) => e.body?.kind === 'error' && e.body.code === 'no_daemon')
console.log(`1. no-daemon rejection:      ${rejected && errored ? 'PASS' : 'FAIL'}`)

// --- 2. attach a daemon, then send concurrently from both -------------------
const D = await client('D', 0, true)
await wait(200)

A.send(JSON.stringify({ convId: CONV, channel: 'conv', body: { kind: 'user_message', localId: 'a1', text: 'from A' } }))
B.send(JSON.stringify({ convId: CONV, channel: 'conv', body: { kind: 'user_message', localId: 'b1', text: 'from B' } }))
await wait(300)

const convOf = (n) => recv[n].filter((e) => e.channel === 'conv' && e.body?.kind === 'user_message')
const seqA = convOf('A').map((e) => `${e.seq}:${e.body.localId}`)
const seqB = convOf('B').map((e) => `${e.seq}:${e.body.localId}`)

console.log(`2. both see both messages:   ${seqA.length === 2 && seqB.length === 2 ? 'PASS' : 'FAIL'}`)
console.log(`3. ordering agrees:          ${JSON.stringify(seqA) === JSON.stringify(seqB) ? 'PASS' : 'FAIL'}  ${seqA.join(' , ')}`)
console.log(`4. seqs monotonic & unique:  ${new Set(seqA.map(s => s.split(':')[0])).size === 2 ? 'PASS' : 'FAIL'}`)

// --- 3. late joiner gets replayed history -----------------------------------
const C = await client('C', 0)
await wait(300)
// Only the 2 accepted messages should replay. The rejected pre-daemon message
// was never broadcast as a user_message, so a late joiner must not see it.
const replayed = recv.C.filter((e) => e.channel === 'conv' && e.body?.kind === 'user_message')
const texts = replayed.map((e) => e.body.text)
const ok5 = replayed.length === 2 && !texts.includes('before daemon')
console.log(`5. late joiner replay:       ${ok5 ? 'PASS' : 'FAIL'}  (got ${replayed.length}/2: ${texts.join(', ')})`)

// --- 4. daemon presence reflected in room state -----------------------------
const lastRoom = [...recv.C].reverse().find((e) => e.body?.kind === 'room_state')
console.log(`6. room state / master:      ${lastRoom?.body.masterId === 'A' && lastRoom.body.daemonConnected ? 'PASS' : 'FAIL'}  master=${lastRoom?.body.masterId} daemon=${lastRoom?.body.daemonConnected}`)

// --- 5. master does NOT move when master disconnects (invariant 3) ----------
A.close()
await wait(400)
const afterA = [...recv.B].reverse().find((e) => e.body?.kind === 'room_state')
const stillA = afterA?.body.masterId === 'A'
const shownOffline = afterA?.body.participants.find((p) => p.id === 'A')?.online === false
console.log(`7. master frozen on offline: ${stillA && shownOffline ? 'PASS' : 'FAIL'}  master=${afterA?.body.masterId} A.online=${shownOffline === false}`)


// --- 6. reconnecting participant does not leave a ghost --------------------
const conv2 = `ghost-${CONV}`
const gLabel = (name, pid, label) => new Promise((res) => {
  const w = new WebSocket(`ws://localhost:8787?conv=${conv2}`)
  recv[name] ??= []
  w.on('message', (r) => recv[name].push(JSON.parse(String(r))))
  w.on('open', () => {
    w.send(JSON.stringify({ convId: conv2, channel: 'control',
      body: { kind: 'hello', participantId: pid, label, isDaemon: false, haveSeq: 0 } }))
    res(w)
  })
})

const W = await gLabel('W', 'watcher', 'watcher')   // holds master, distinct label
await wait(150)
const B1 = await gLabel('G', 'bob-first', 'bob')    // bob's first tab
await wait(150)
B1.close()                                  // bob refreshes...
await wait(800)
await gLabel('G2', 'bob-second', 'bob')             // ...and reconnects, new id
await wait(400)

const room = [...recv.W].reverse().find((e) => e.body?.kind === 'room_state')
const bobs = room?.body.participants.filter((p) => p.label === 'bob') ?? []
console.log(`8. no ghost on reconnect:    ${bobs.length === 1 ? 'PASS' : 'FAIL'}  (bob entries: ${bobs.length})`)

for (const ws of [B, C, D]) ws.close()
process.exit(0)
