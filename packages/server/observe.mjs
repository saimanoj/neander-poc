/**
 * Passive observer: joins a conversation and prints every conv-channel frame
 * the server relays. Used to verify a browser client's message reaches other
 * participants, independent of the browser automation.
 */
import WebSocket from 'ws'

const conv = process.argv[2] ?? 'demo'
const ws = new WebSocket(`ws://localhost:8787?conv=${conv}`)

ws.on('open', () => {
  ws.send(JSON.stringify({
    convId: conv, channel: 'control',
    body: { kind: 'hello', participantId: 'observer', label: 'observer', isDaemon: false, haveSeq: 0 },
  }))
  console.log(`[observer] watching ${conv}`)
})

ws.on('message', (raw) => {
  const e = JSON.parse(String(raw))
  if (e.channel === 'conv') {
    const b = e.body
    if (b.kind === 'user_message') console.log(`  seq=${e.seq} ${e.origin}: "${b.text}"`)
    else if (b.kind === 'turn_state') console.log(`  seq=${e.seq} [${b.localId.slice(0, 8)}] -> ${b.state}${b.reason ? ` (${b.reason})` : ''}`)
  }
  if (e.channel === 'control' && e.body.kind === 'room_state') {
    const who = e.body.participants.filter(p => !p.isDaemon).map(p => `${p.label}${p.online ? '' : '(off)'}${e.body.masterId === p.id ? '*' : ''}`).join(' ')
    console.log(`  [room] ${who} | daemon=${e.body.daemonConnected}`)
  }
})

setTimeout(() => process.exit(0), Number(process.env.SECONDS ?? 25) * 1000)
