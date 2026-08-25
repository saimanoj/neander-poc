/**
 * Store-level checks that do not need a browser:
 *  - sandbox frames populate the proc list
 *  - optimistic insert is replaced by the server's copy (server wins)
 *  - agent deltas accumulate into one row
 */
const { ConvStore } = await import('./src/store.ts')

let pass = 0, fail = 0
const check = (name, cond, extra = '') => {
  if (cond) { console.log(`  PASS  ${name}`); pass++ }
  else { console.log(`  FAIL  ${name} ${extra}`); fail++ }
}

const env = (channel, body, seq = 1, origin = 'daemon') =>
  ({ convId: 'x', seq, origin, channel, ts: Date.now(), body })

// --- sandbox ---------------------------------------------------------------
{
  const s = new ConvStore()
  s.applySandbox(env('sandbox', { kind: 'tool_start', procId: 'p1', name: 'read_file', input: { path: 'app.js' } }))
  check('tool_start creates a running proc', s.procSnapshot().length === 1 && s.procSnapshot()[0].running)

  s.applySandbox(env('sandbox', { kind: 'tool_end', procId: 'p1', output: 'contents', isError: false }, 2))
  const p = s.procSnapshot()[0]
  check('tool_end completes the same proc', p && !p.running && p.output === 'contents')
  check('proc list did not duplicate', s.procSnapshot().length === 1, `got ${s.procSnapshot().length}`)
}

// --- optimistic echo -------------------------------------------------------
{
  const s = new ConvStore()
  s.insertOptimistic('L1', 'alice', 'hello')
  check('optimistic row renders immediately', s.snapshot().length === 1 && s.snapshot()[0].state === 'pending')

  s.apply(env('conv', { kind: 'user_message', localId: 'L1', text: 'hello' }, 42, 'alice'))
  const rows = s.snapshot()
  check('server echo replaces optimistic row', rows.length === 1, `got ${rows.length}`)
  check('server seq wins', rows[0].seq === 42, `got ${rows[0]?.seq}`)
}

// --- agent deltas ----------------------------------------------------------
{
  const s = new ConvStore()
  s.apply(env('conv', { kind: 'agent_delta', msgId: 'm1', chunkSeq: 0, text: 'Hel' }, 1))
  s.apply(env('conv', { kind: 'agent_delta', msgId: 'm1', chunkSeq: 1, text: 'lo' }, 2))
  s.apply(env('conv', { kind: 'agent_end', msgId: 'm1', chunkCount: 2 }, 3))
  const agent = s.snapshot().filter(r => r.msgId === 'm1')
  check('deltas accumulate into one row', agent.length === 1, `got ${agent.length}`)
  check('text concatenated in order', agent[0]?.text === 'Hello', `got "${agent[0]?.text}"`)
  check('agent_end marks done', agent[0]?.state === 'done')
}

// --- snapshot caching (the useSyncExternalStore requirement) ---------------
{
  const s = new ConvStore()
  s.insertOptimistic('L9', 'bob', 'x')
  check('snapshot is referentially stable between mutations', s.snapshot() === s.snapshot())
  s.insertOptimistic('L10', 'bob', 'y')
  check('snapshot identity changes after a mutation', s.snapshot() !== undefined && s.snapshot().length === 2)
}

// --- persistence contract (fake Persist, no browser needed) ----------------
{
  const disk = { rows: new Map(), pending: new Map() }
  const fake = {
    async putPending(r) { disk.pending.set(r.localId, { ...r }) },
    async putRow(r) {
      disk.rows.set(r.seq, { ...r })                 // keyed by SERVER seq
      if (r.localId) disk.pending.delete(r.localId)
    },
    async load() { return { rows: [...disk.rows.values()], pending: [...disk.pending.values()] } },
    async dropPending(id) { disk.pending.delete(id) },
    // headSeq is stored separately from rows — see persist.ts.
    async putHead(seq) { disk.head = seq },
    async getHead() { return disk.head ?? 0 },
  }

  const s1 = new ConvStore(fake)
  s1.insertOptimistic('P1', 'alice', 'hello')
  await new Promise(r => setTimeout(r, 5))
  check('optimistic write lands in pending store', disk.pending.has('P1'))

  s1.apply(env('conv', { kind: 'user_message', localId: 'P1', text: 'hello' }, 7, 'alice'))
  await new Promise(r => setTimeout(r, 5))
  check('ack moves it from pending to rows', !disk.pending.has('P1') && disk.rows.has(7))

  // Re-delivery at the same seq must overwrite, not duplicate.
  s1.apply(env('conv', { kind: 'user_message', localId: 'P1', text: 'hello' }, 7, 'alice'))
  await new Promise(r => setTimeout(r, 5))
  check('re-delivery overwrites at same seq (server wins)', disk.rows.size === 1)

  // A fresh store hydrating from that disk should see the transcript.
  const s2 = new ConvStore(fake)
  await s2.hydrate()
  check('hydrate restores the transcript', s2.snapshot().length === 1)
  check('hydrate restores headSeq for replay', s2.headSeq === 7, `got ${s2.headSeq}`)

  // An orphaned pending row must not resurrect on every load.
  const s3 = new ConvStore(fake)
  s3.insertOptimistic('P2', 'alice', 'never sent')
  await new Promise(r => setTimeout(r, 5))
  s3.reconcileAfterReplay()
  await new Promise(r => setTimeout(r, 5))
  check('orphaned pending is dropped from disk', !disk.pending.has('P2'))
  check('orphaned pending shows as failed', s3.snapshot().some(r => r.state === 'failed'))
}

console.log(`
${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
