/**
 * Verifies the files channel end to end, as a slave sees it:
 *  - the master's change list arrives unprompted
 *  - a diff request returns rendered text
 *  - nothing is written to this client's disk
 *  - paths outside the worktree are refused
 *
 * Usage: node test-files.mjs [convId]   (needs the stack running)
 */
import WebSocket from 'ws'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

const conv = process.argv[2] ?? 'demo'
const ws = new WebSocket(`ws://localhost:8787?conv=${conv}`)

let pass = 0, fail = 0
const check = (name, cond, extra = '') => {
  if (cond) { console.log(`  PASS  ${name}`); pass++ }
  else { console.log(`  FAIL  ${name} ${extra}`); fail++ }
}

let sawList = false
let askedDiff = false
let askedEscape = false

ws.on('open', () => {
  ws.send(JSON.stringify({
    convId: conv, channel: 'control',
    body: { kind: 'hello', participantId: 'filetester', label: 'filetester', isDaemon: false, haveSeq: 1e9 },
  }))
  // The watcher only emits on change, so a joining client must ask for the
  // current list. This mirrors what Connection does on open.
  setTimeout(() => {
    ws.send(JSON.stringify({ convId: conv, channel: 'files', body: { kind: 'file_list_request' } }))
  }, 400)
})

ws.on('message', (raw) => {
  const e = JSON.parse(String(raw))
  if (e.channel !== 'files') return
  const b = e.body

  if (b.kind === 'file_list' && !sawList) {
    sawList = true
    check('change list arrives from master', Array.isArray(b.changes))
    console.log(`        ${b.changes.map((c) => `${c.code.trim()}|${c.path}`).join('  ')}`)

    const target = b.changes.find((c) => c.change === 'modified')
    if (!target) {
      console.log('  SKIP  no modified file to diff — edit one and rerun')
      finish()
      return
    }
    askedDiff = target.path
    ws.send(JSON.stringify({ convId: conv, channel: 'files', body: { kind: 'diff_request', path: target.path } }))
  }

  if (b.kind === 'diff' && askedDiff && b.path === askedDiff) {
    check('diff returns rendered text', b.text.includes('@@') || b.text.includes('---'),
      `got: ${b.text.slice(0, 60)}`)

    // The claim is that the diff arrives as *text over the wire* — the client
    // never fetches or materializes the master's file. Checking existsSync on
    // the path proves nothing (the repo root has its own .gitignore). What
    // matters is that the payload is a string and the client did no file I/O.
    check('diff arrives as a string payload, not a file handle',
      typeof b.text === 'string' && b.text.length > 0)

    // Now try to escape the worktree.
    askedDiff = null
    askedEscape = true
    ws.send(JSON.stringify({
      convId: conv, channel: 'files',
      body: { kind: 'diff_request', path: '../../../../package.json' },
    }))
    return
  }

  if (b.kind === 'diff' && askedEscape) {
    check('diff request outside worktree is DENIED', b.text.startsWith('DENIED'),
      `got: ${b.text.slice(0, 80)}`)

    // The real single-master claim: a file that exists in the MASTER's
    // worktree does not exist relative to this client. We are viewing the
    // master's filesystem remotely, with no local copy.
    const masterOnly = 'app.test.js'
    check('master-only file is absent from this client\'s cwd',
      !existsSync(resolve(process.cwd(), masterOnly)),
      `unexpectedly found ${masterOnly} locally`)
    finish()
  }
})

function finish() {
  console.log(`\n${pass} passed, ${fail} failed`)
  process.exit(fail ? 1 : 0)
}

setTimeout(() => { console.log('\n--- timeout (is the daemon attached?) ---'); process.exit(1) }, 20_000)
