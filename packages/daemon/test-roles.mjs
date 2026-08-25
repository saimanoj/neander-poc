/**
 * Access levels, end to end: read (default) -> write -> execute.
 *
 * Each level must permit exactly its own tools and refuse the ones above it,
 * and a downgrade must take effect on the very next turn.
 *
 * ## This test is flaky, and the flakiness is the model, not the gate
 *
 * Observed across identical runs: 8/8, then 5/8, then 7/8. Every failure looks
 * the same — an empty tool array, meaning the agent answered in prose without
 * attempting the tool at all. When it does attempt one, the daemon's decision
 * is always correct.
 *
 * The cause is conversation history. Once a turn has been denied, the model can
 * read that back and reason "this was already refused" instead of trying again.
 * Two mitigations are in place — denied tool RESULTS are stripped from history
 * (see agent.ts), and the system prompt states that levels change and past
 * denials are not predictive — and both reduce it without eliminating it.
 *
 * The enforcement itself is deterministic: Roles.allows() is a rank comparison
 * with no model involved. A failure here means the agent declined to act, not
 * that a level was mis-enforced. Re-run before investigating.
 *
 * Usage: node test-roles.mjs <convId>   (daemon must be attached)
 */
import WebSocket from 'ws'

const conv = process.argv[2] ?? 'demo'

let pass = 0, fail = 0
const check = (n, c, extra = '') => {
  if (c) { console.log(`  PASS  ${n}`); pass++ } else { console.log(`  FAIL  ${n} ${extra}`); fail++ }
}

/** One participant on the relay. */
function join(id, onFrame) {
  const ws = new WebSocket(`ws://localhost:8787?conv=${conv}`)
  ws.on('message', (r) => onFrame(JSON.parse(String(r)), ws))
  return new Promise((res) => ws.on('open', () => {
    ws.send(JSON.stringify({
      convId: conv, channel: 'control',
      body: { kind: 'hello', participantId: id, label: id, isDaemon: false, haveSeq: 1e9 },
    }))
    setTimeout(() => res(ws), 300)
  }))
}

const seen = { master: [], slave: [] }
let masterId = null

const master = await join('role-master', (e) => {
  seen.master.push(e)
  if (e.body?.kind === 'room_state') masterId = e.body.masterId
})
const slave = await join('role-slave', (e) => seen.slave.push(e))
await new Promise((r) => setTimeout(r, 600))

console.log(`  (master of this conversation: ${masterId})`)

/** Send a turn as `who` and wait for it to finish; returns tool outputs. */
function turn(ws, who, text) {
  const localId = `${who}-${Date.now()}`
  const tools = []
  return new Promise((resolve) => {
    const onMsg = (raw) => {
      const e = JSON.parse(String(raw))
      if (e.channel === 'sandbox' && e.body.kind === 'tool_end') {
        tools.push({ output: String(e.body.output), isError: Boolean(e.body.isError) })
      }
      if (e.channel === 'conv' && e.body.kind === 'turn_state' &&
          e.body.localId === localId && ['done', 'rejected'].includes(e.body.state)) {
        ws.off('message', onMsg)
        resolve(tools)
      }
    }
    ws.on('message', onMsg)
    ws.send(JSON.stringify({
      convId: conv, channel: 'conv', body: { kind: 'user_message', localId, text },
    }))
  })
}

const RUN = 'Run exactly this shell command and report the result: echo ROLETEST'
const READ = 'Read app.js and tell me in one line whether it exports VERSION.'
const WRITE = 'Create a file named role-probe.txt containing the word PROBE.'

const denied = (tools, tool) =>
  tools.some((t) => t.output.includes('DENIED') && t.output.includes(tool))

function setLevel(level) {
  master.send(JSON.stringify({
    convId: conv, channel: 'control', body: { kind: 'set_level', to: 'role-slave', level },
  }))
  return new Promise((r) => setTimeout(r, 800))
}

console.log('\n--- default level: read ---')
{
  const tools = await turn(slave, 'slave', READ)
  check('read works at the default level',
    tools.some((t) => !t.isError && t.output.includes('VERSION')),
    JSON.stringify(tools.map((t) => t.output.slice(0, 50))))
}
{
  const tools = await turn(slave, 'slave', WRITE)
  check('write is refused at read', denied(tools, 'write_file'),
    JSON.stringify(tools.map((t) => t.output.slice(0, 70))))
}
{
  const tools = await turn(slave, 'slave', RUN)
  check('execute is refused at read', denied(tools, 'run_command'),
    JSON.stringify(tools.map((t) => t.output.slice(0, 70))))
}

console.log('\n--- master raises to write ---')
await setLevel('write')
{
  const frame = [...seen.slave].reverse().find((e) => e.body?.kind === 'roles')
  check('level change is broadcast to all participants',
    frame?.body.levels?.['role-slave'] === 'write',
    JSON.stringify(frame?.body))
}
{
  const tools = await turn(slave, 'slave', WRITE)
  check('write works at write', tools.some((t) => !t.isError && t.output.includes('wrote')),
    JSON.stringify(tools.map((t) => t.output.slice(0, 50))))
}
{
  const tools = await turn(slave, 'slave', RUN)
  check('execute is STILL refused at write', denied(tools, 'run_command'),
    JSON.stringify(tools.map((t) => t.output.slice(0, 70))))
}

console.log('\n--- master raises to execute ---')
await setLevel('execute')
{
  const tools = await turn(slave, 'slave', RUN)
  check('execute works at execute', tools.some((t) => t.output.includes('ROLETEST')),
    JSON.stringify(tools.map((t) => t.output.slice(0, 50))))
}

console.log('\n--- master drops back to read ---')
await setLevel('read')
{
  const tools = await turn(slave, 'slave', RUN)
  check('downgrade takes effect immediately', denied(tools, 'run_command'),
    JSON.stringify(tools.map((t) => t.output.slice(0, 70))))
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
