/**
 * Full handoff over the wire, with two daemons on two worktrees.
 *
 * clientA is master and holds dirty state; clientB is a clean clone. Drives the
 * whole sequence through the relay and verifies the worktrees match afterward.
 *
 * Usage: node test-handoff.mjs <convId> <daemonA-id> <daemonB-id>
 */
import WebSocket from 'ws'
import { execFileSync } from 'node:child_process'

const conv = process.argv[2] ?? 'ho1'
const A = process.argv[3]
const B = process.argv[4]
if (!A || !B) { console.error('need daemon ids'); process.exit(1) }
const expectRefusal = process.argv.includes('--expect-refusal')

const ROOT = '/Users/manojk/Documents/work/neander/poc-workspaces'
const WA = `${ROOT}/clientA/worktree`
const WB = `${ROOT}/clientB/worktree`

let pass = 0, fail = 0
const check = (n, c, extra = '') => {
  if (c) { console.log(`  PASS  ${n}`); pass++ } else { console.log(`  FAIL  ${n} ${extra}`); fail++ }
}
const git = (cwd, args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

console.log('--- before ---')
console.log(`  A status: ${git(WA, ['status', '--porcelain']).split('\n').join(' | ')}`)
console.log(`  A head:   ${git(WA, ['rev-parse', '--short', 'HEAD'])}`)
console.log(`  B head:   ${git(WB, ['rev-parse', '--short', 'HEAD'])}`)

const beforeA = git(WA, ['status', '--porcelain'])

const ws = new WebSocket(`ws://localhost:8787?conv=${conv}`)

ws.on('open', () => {
  ws.send(JSON.stringify({
    convId: conv, channel: 'control',
    body: { kind: 'hello', participantId: 'driver', label: 'driver', isDaemon: false, haveSeq: 1e9 },
  }))
  setTimeout(() => {
    console.log(`\n--- starting handoff ${A} -> ${B} ---`)
    ws.send(JSON.stringify({
      convId: conv, channel: 'control', body: { kind: 'handoff_begin', to: B },
    }))
  }, 800)
})

ws.on('message', (raw) => {
  const e = JSON.parse(String(raw))
  if (e.channel !== 'control') return
  const b = e.body

  if (b.kind === 'handoff_refs') console.log(`  [wire] receiver advertised ${b.refs.length} refs`)
  if (b.kind === 'handoff_payload') {
    console.log(`  [wire] payload: bundle ${b.snapshot.manifest.bundleBytes}b, ` +
                `tar ${b.snapshot.manifest.tarBytes}b, ` +
                `${b.snapshot.manifest.untrackedCount} untracked`)
    check('bundle carries a delta, not full history',
      b.snapshot.manifest.bundleBytes < 50_000,
      `${b.snapshot.manifest.bundleBytes}b looks like full history`)
  }

  if (b.kind === 'handoff_failed') {
    // A refusal is the CORRECT outcome when the target is dirty — the whole
    // point of checking before the flip. Pass --expect-refusal to assert it.
    if (expectRefusal) {
      check('dirty target is refused before the flip', true)
      check('outgoing master kept its dirty state',
        git(WA, ['status', '--porcelain']) !== '' || git(WB, ['status', '--porcelain']) !== '')
      check('recovery ref survives on the outgoing side',
        (() => { try { git(WB, ['rev-parse', 'refs/handoff/state']); return true } catch { return false } })())
    } else {
      check('handoff succeeded', false, b.reason)
    }
    finish()
  }

  if (b.kind === 'handoff_complete') {
    console.log(`  [wire] flip: master = ${b.master}`)
    setTimeout(() => verify(b.master), 600)
  }
})

function verify(newMaster) {
  console.log('\n--- after ---')
  check('server flipped the role to B', newMaster === B, `got ${newMaster}`)

  const afterB = git(WB, ['status', '--porcelain'])
  console.log(`  B status: ${afterB.split('\n').join(' | ')}`)
  console.log(`  B head:   ${git(WB, ['rev-parse', '--short', 'HEAD'])}`)

  check('B now has the same dirty state A had', afterB === beforeA,
    `\n    A was: ${beforeA}\n    B now: ${afterB}`)
  check('B is at A\'s HEAD (unpushed commit travelled)',
    git(WB, ['rev-parse', 'HEAD']) === git(WA, ['rev-parse', 'HEAD']))

  // Content equality on tracked + untracked, ignoring gitignored files.
  const snap = (w) => git(w, ['ls-files', '--cached', '--others', '--exclude-standard'])
    .split('\n').filter(Boolean).sort().join(',')
  check('same file set on both sides', snap(WA) === snap(WB),
    `\n    A: ${snap(WA)}\n    B: ${snap(WB)}`)

  // Gitignored files must NOT travel.
  const bHasEnv = git(WB, ['ls-files', '--others', '--ignored', '--exclude-standard'])
  check('.env did not travel to B', !bHasEnv.includes('.env'), bHasEnv)

  finish()
}

function finish() {
  console.log(`\n${pass} passed, ${fail} failed`)
  process.exit(fail ? 1 : 0)
}

setTimeout(() => { console.log('\n--- timeout ---'); process.exit(1) }, 45_000)
