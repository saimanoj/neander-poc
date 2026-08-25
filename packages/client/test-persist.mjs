/**
 * Tests the real IndexedDB persistence layer against a real IDB implementation
 * (fake-indexeddb), not a stub.
 *
 * This is what proves the Phase 5 claim: after a "refresh" — a brand new
 * ConvStore with no server available — the transcript comes back from disk.
 * Browser-based checking could not distinguish that from the server's replay,
 * so the server is simply absent here.
 */
import 'fake-indexeddb/auto'
import { Persist } from './src/persist.ts'
import { ConvStore } from './src/store.ts'

let pass = 0, fail = 0
const check = (name, cond, extra = '') => {
  if (cond) { console.log(`  PASS  ${name}`); pass++ }
  else { console.log(`  FAIL  ${name} ${extra}`); fail++ }
}

const env = (body, seq, origin = 'alice') =>
  ({ convId: 'c1', seq, origin, channel: 'conv', ts: Date.now(), body })

const settle = () => new Promise((r) => setTimeout(r, 30))

// --- session 1: send, get acked, receive an agent reply --------------------
{
  const store = new ConvStore(new Persist('c1'))
  store.insertOptimistic('L1', 'alice', 'hello there')
  await settle()

  store.apply(env({ kind: 'user_message', localId: 'L1', text: 'hello there' }, 10))
  store.apply(env({ kind: 'agent_delta', msgId: 'm1', chunkSeq: 0, text: 'Hi ' }, 11, 'daemon'))
  store.apply(env({ kind: 'agent_delta', msgId: 'm1', chunkSeq: 1, text: 'there!' }, 12, 'daemon'))
  store.apply(env({ kind: 'agent_end', msgId: 'm1', chunkCount: 2 }, 13, 'daemon'))
  await settle()

  check('session 1 shows both messages', store.snapshot().length === 2,
    `got ${store.snapshot().length}`)
}

// --- session 2: a fresh store, no server contact at all --------------------
{
  const store = new ConvStore(new Persist('c1'))
  await store.hydrate()
  const rows = store.snapshot()

  check('transcript survives a refresh (from disk, no server)', rows.length === 2,
    `got ${rows.length}`)
  check('user message restored', rows.some((r) => r.text === 'hello there'))
  check('agent reply restored with accumulated text',
    rows.some((r) => r.text === 'Hi there!'),
    `got: ${JSON.stringify(rows.map((r) => r.text))}`)
  check('headSeq restored so replay asks only for the delta', store.headSeq === 13,
    `got ${store.headSeq}`)
}

// --- conversations are isolated -------------------------------------------
{
  const other = new ConvStore(new Persist('c2'))
  await other.hydrate()
  check('a different conversation is empty', other.snapshot().length === 0,
    `got ${other.snapshot().length}`)
}

// --- an unacked message must not resurrect forever -------------------------
{
  const s1 = new ConvStore(new Persist('c3'))
  s1.insertOptimistic('L9', 'alice', 'never reached the server')
  await settle()

  // Reload while it is still pending: it should come back, still pending.
  const s2 = new ConvStore(new Persist('c3'))
  await s2.hydrate()
  check('pending message survives reload', s2.snapshot().some((r) => r.state === 'pending'))

  // The server replays without it → it is marked failed and dropped from disk.
  s2.reconcileAfterReplay()
  await settle()

  const s3 = new ConvStore(new Persist('c3'))
  await s3.hydrate()
  check('failed message does not resurrect on next load', s3.snapshot().length === 0,
    `got ${s3.snapshot().length}`)
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
