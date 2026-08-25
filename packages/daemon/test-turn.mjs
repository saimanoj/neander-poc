/**
 * Drives one agent turn through the relay and prints what a participant sees.
 * Usage: node test-turn.mjs <convId> "<prompt>"
 */
import WebSocket from 'ws'

const conv = process.argv[2] ?? 'demo'
const prompt = process.argv[3] ?? 'Read app.js and tell me the value of VERSION. One short sentence.'

const ws = new WebSocket(`ws://localhost:8787?conv=${conv}`)

const myLocalId = 'test-' + Date.now()
/** Ignore replayed history — only frames after our own send count. */
let live = false

ws.on('open', () => {
  // haveSeq: huge => server replays nothing.
  ws.send(JSON.stringify({
    convId: conv, channel: 'control',
    body: { kind: 'hello', participantId: 'tester', label: 'tester', isDaemon: false, haveSeq: 1e9 },
  }))
  setTimeout(() => {
    console.log(`\n>>> sending: "${prompt}"\n`)
    live = true
    ws.send(JSON.stringify({
      convId: conv, channel: 'conv',
      body: { kind: 'user_message', localId: myLocalId, text: prompt },
    }))
  }, 500)
})

ws.on('message', (raw) => {
  const e = JSON.parse(String(raw))
  const b = e.body
  if (!live) return
  if (e.channel === 'conv' && b.kind === 'agent_delta') process.stdout.write(b.text)
  if (e.channel === 'conv' && b.kind === 'agent_end') console.log(`\n\n[agent_end] ${b.chunkCount} chunks`)
  if (e.channel === 'conv' && b.kind === 'turn_state' && b.state !== 'queued') {
    console.log(`[state] ${b.state} ${b.reason ?? ''}`)
    if (b.state === 'done' || b.state === 'rejected') setTimeout(() => process.exit(0), 300)
  }
  if (e.channel === 'sandbox' && b.kind === 'tool_start') console.log(`\n[tool] ${b.name} ${JSON.stringify(b.input).slice(0, 100)}`)
  if (e.channel === 'sandbox' && b.kind === 'tool_end') console.log(`[tool done]${b.isError ? ' ERROR' : ''} ${String(b.output).slice(0, 120).replace(/\n/g, ' ')}`)
})

setTimeout(() => { console.log('\n--- timeout ---'); process.exit(1) }, 90_000)
