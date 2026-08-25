import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import WebSocket from 'ws'
import type { Outbound } from '@neander/shared'
import { AgentRun, type Msg } from './agent.js'
import { buildProfile, sandboxAvailable } from './sandbox.js'
import { FileWatcher } from './files.js'
import { advertiseRefs, createSnapshot, applySnapshot, releaseSnapshot } from './handoff.js'
import { TurnQueue, type Turn } from './queue.js'
import { Roles } from './roles.js'
import { preflight } from './preflight.js'

/**
 * The daemon runs on the master's machine. It holds the worktree, owns the
 * turn queue, and is the only thing that spawns an agent.
 *
 * Usage: node dist/index.js <worktree> [convId]
 */

// Load .env from the repo root if present, so the API key survives restarts
// without re-exporting. Env vars already set always win.
try {
  const { readFileSync } = await import('node:fs')
  for (const line of readFileSync(resolve('.env'), 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line)
    if (m?.[1] && !process.env[m[1]]) {
      process.env[m[1]] = m[2]!.replace(/^["']|["']$/g, '')
    }
  }
} catch { /* no .env, fine */ }

const WORKTREE = resolve(process.argv[2] ?? process.env.WORKTREE ?? process.cwd())
const CONV = process.argv[3] ?? process.env.CONV ?? 'demo'
const SERVER = process.env.SERVER ?? 'ws://localhost:8787'
/**
 * Distinct per daemon. During a handoff two daemons are in the same
 * conversation, so a shared 'daemon' id would make them indistinguishable and
 * the role could not be addressed.
 */
const DAEMON_ID = process.env.DAEMON_ID ?? `daemon-${process.pid}`

/**
 * Seatbelt profile, generated per conversation against *this* machine's
 * worktree path. Regenerated on start and never transferred — design §Handoff
 * step 6: "the sandbox profile is reconstructed, not transferred".
 */
const { writeFileSync, mkdtempSync } = await import('node:fs')
const { tmpdir } = await import('node:os')
const { join } = await import('node:path')

const sb = sandboxAvailable()
let PROFILE_PATH: string | undefined
let SANDBOX_NOTE: string

if (sb.available) {
  PROFILE_PATH = join(mkdtempSync(join(tmpdir(), 'neander-sb-')), 'profile.sb')
  writeFileSync(PROFILE_PATH, buildProfile(WORKTREE))
  SANDBOX_NOTE = `Seatbelt active — writes confined to worktree (reads are NOT confined)`
} else {
  SANDBOX_NOTE = `UNCONFINED — ${sb.reason}`
}

const watcher = new FileWatcher(WORKTREE, (changes) => {
  files({ kind: 'file_list', changes })
})

const roles = new Roles()
const queue = new TurnQueue()
let ws: WebSocket | null = null
/**
 * Conversation history, carried across turns so the agent has continuity.
 * Every participant's messages land in the same history — there is one agent
 * and one conversation, regardless of who spoke.
 */
let history: Msg[] = []

let dropped = 0

function send(frame: Outbound): void {
  if (ws?.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(frame))
  } else {
    // Silently dropping frames here would look exactly like the agent hanging.
    dropped++
    console.log(`  [drop #${dropped}] socket not open (state=${ws?.readyState ?? 'null'})`)
  }
}

function conv(body: unknown): void {
  send({ convId: CONV, channel: 'conv', body })
}

function sandbox(body: unknown): void {
  send({ convId: CONV, channel: 'sandbox', body })
}

function files(body: unknown): void {
  send({ convId: CONV, channel: 'files', body })
}

function control(body: unknown): void {
  send({ convId: CONV, channel: 'control', body })
}

function turnState(localId: string, state: string, extra: Record<string, unknown> = {}): void {
  conv({ kind: 'turn_state', localId, state, ...extra })
}

/** Push current queue positions so every client shows honest state. */
function broadcastPositions(): void {
  for (const { localId, position } of queue.positions()) {
    turnState(localId, 'queued', { queuePosition: position })
  }
}

/** One-line summary of the most recent completed turn, for preflight. */
let lastWork = ''

/** Turns paused awaiting their sender's confirmation, keyed by localId. */
const awaitingConfirm = new Map<string, { turn: Turn; timer: NodeJS.Timeout }>()

/**
 * How long a paused turn waits for its sender before proceeding anyway.
 *
 * Waiting forever would let one absent participant freeze the conversation for
 * everyone — the same failure mode the design works to avoid with an offline
 * master. Proceeding with a visible warning is the lesser harm: the work is
 * recoverable through git, an indefinite stall is not.
 */
const CONFIRM_TIMEOUT_MS = 60_000

/**
 * Runs before a turn starts. Returns true to proceed now, false if the turn
 * has been parked awaiting confirmation.
 */
async function checkBeforeRun(turn: Turn): Promise<boolean> {
  const now = await watcher.fingerprint()
  const stale = queue.staleness(turn, now)
  if (stale.changedFiles.length === 0) return true

  const verdict = await preflight(turn.text, stale, lastWork)
  if (!verdict) return true

  // Always report what moved, conflict or not — the sender composed against a
  // tree that no longer exists and deserves to know either way.
  conv({
    kind: 'staleness',
    localId: turn.localId,
    turnsAhead: stale.turnsAhead,
    changedFiles: stale.changedFiles,
    conflict: verdict.conflict,
    reason: verdict.reason,
  })

  if (!verdict.conflict) return true

  console.log(`  CONFLICT on ${turn.localId}: ${verdict.reason}`)
  turnState(turn.localId, 'needs_confirm', { reason: verdict.reason })

  const timer = setTimeout(() => {
    if (!awaitingConfirm.has(turn.localId)) return
    awaitingConfirm.delete(turn.localId)
    console.log(`  ${turn.localId}: no answer in ${CONFIRM_TIMEOUT_MS / 1000}s — proceeding`)
    conv({
      kind: 'staleness', localId: turn.localId,
      turnsAhead: stale.turnsAhead, changedFiles: stale.changedFiles,
      conflict: false,
      reason: 'Sender did not respond in time; proceeding despite the conflict.',
    })
    runTurn(turn)
  }, CONFIRM_TIMEOUT_MS)

  awaitingConfirm.set(turn.localId, { turn, timer })
  return false
}

function runTurn(turn: Turn): void {
  turnState(turn.localId, 'running')

  const msgId = randomUUID()
  let chunkSeq = 0
  let sawText = false

  const run = new AgentRun(WORKTREE, {
    onDelta(text) {
      sawText = true
      // Per-message chunk sequence lets clients render progressively and
      // detect gaps independently of the server's global ordering.
      conv({ kind: 'agent_delta', msgId, chunkSeq: chunkSeq++, text })
    },

    onToolStart(toolId, name, input) {
      // Tool activity goes to the sandbox channel: different volume and
      // different failure tolerance than conversation.
      sandbox({ kind: 'tool_start', procId: toolId, name, input })
    },

    onToolEnd(toolId, output, isError) {
      sandbox({ kind: 'tool_end', procId: toolId, output: truncate(output), isError })
    },

    onDone(result, isError) {
      // If the agent produced no streamed text, emit the final result so the
      // transcript is not left empty.
      if (!sawText && result) {
        conv({ kind: 'agent_delta', msgId, chunkSeq: chunkSeq++, text: result })
      }
      conv({ kind: 'agent_end', msgId, chunkCount: chunkSeq })
      // Kept for the next turn's staleness summary: what actually happened.
      lastWork = `${turn.origin}: "${turn.text.slice(0, 120)}" -> ${result.slice(0, 400)}`
      turnState(turn.localId, isError ? 'rejected' : 'done')
      console.log(`  turn done (${chunkSeq} chunks)`)
      advance()
    },

    onError(message) {
      conv({ kind: 'agent_delta', msgId, chunkSeq: chunkSeq++, text: `\n[agent error] ${message}` })
      turnState(turn.localId, 'rejected', { reason: message })
      console.log(`  agent error: ${message}`)
    },
  }, PROFILE_PATH, turn.origin, () => roles.levelOf(turn.origin))

  current = run
  run.start(turn.text, history).then((updated) => {
    history = updated
  })
}

let current: AgentRun | null = null

function advance(): void {
  current = null
  const next = queue.finish()
  broadcastPositions()
  if (next) void checkBeforeRun(next).then((go) => { if (go) runTurn(next) })
}

/**
 * Sandbox output can be megabytes from a verbose build. Truncate rather than
 * implement backpressure — the design leaves flow control open, and dropping
 * output is recoverable in a way dropping conversation is not.
 */
function truncate(s: string, max = 4000): string {
  if (s.length <= max) return s
  return s.slice(0, max) + `\n… [${s.length - max} bytes dropped]`
}

/** Set on the outgoing side while a handoff is in flight. */
let handoffTarget: string | null = null
/** Mirrored from room_state; the server owns the role registry. */
let currentMaster: string | null = null

/**
 * Outgoing master, steps 1–3.
 *
 * Quiesce first: the agent must be idle and the queue drained. Handoff cannot
 * begin mid-turn, because the snapshot would catch the tree mid-write.
 */
async function runHandoffOut(to: string): Promise<void> {
  handoffTarget = to
  queue.draining = true
  console.log(`[daemon] handoff -> ${to}: quiescing`)

  // Step 1: wait for the in-flight turn. New sends are already rejected.
  while (!queue.isIdle) {
    await new Promise((r) => setTimeout(r, 200))
  }

  // Step 2: teardown. Stop the agent and let its sandbox die with it. The
  // profile is machine-local and is never transferred — the receiver builds
  // its own against its own path.
  current?.stop()
  current = null
  watcher.stop()
  console.log('[daemon] agent stopped, sandbox torn down')

  // Step 0 (of the real sequence): ask what the receiver already has. Without
  // this we would have to bundle full history.
  control({ kind: 'handoff_need_refs', to })
}

/** Outgoing master, step 3–4: snapshot against the receiver's refs and send. */
async function continueHandoffOut(receiverHas: string[]): Promise<void> {
  const to = handoffTarget
  if (!to) return
  try {
    console.log(`[daemon] receiver advertised ${receiverHas.length} ref(s)`)
    const snapshot = await createSnapshot(WORKTREE, receiverHas)
    console.log(
      `[daemon] snapshot: bundle ${snapshot.manifest.bundleBytes}b, ` +
      `${snapshot.manifest.untrackedCount} untracked, tar ${snapshot.manifest.tarBytes}b`,
    )
    // Nothing local is deleted here. refs/handoff/state stays on disk as the
    // recovery path until the flip is acknowledged.
    control({ kind: 'handoff_payload', to, snapshot })
  } catch (e: any) {
    control({ kind: 'handoff_failed', reason: `snapshot failed: ${e?.message ?? e}` })
    handoffTarget = null
    queue.draining = false
    watcher.start()
  }
}

/**
 * Incoming master, steps 4 and 6. Verify everything before writing anything,
 * then materialize and only then tell the server to flip.
 */
async function runHandoffIn(snapshot: any): Promise<void> {
  console.log('[daemon] receiving handoff — verifying')

  // Stop polling before touching the index. The watcher runs `git status`
  // every 1.5s, and it will collide with checkout/stash-apply on .git/index.lock
  // — an intermittent failure that looks like a corrupt transfer but is just
  // this daemon competing with itself.
  watcher.stop()

  const r = await applySnapshot(WORKTREE, snapshot)

  if (!r.ok) {
    // The role does NOT move. The outgoing master still holds everything.
    console.log(`[daemon] verify/apply FAILED: ${r.error}`)
    watcher.start()
    control({ kind: 'handoff_failed', reason: r.error ?? 'apply failed' })
    return
  }

  console.log('[daemon] verified and materialized — requesting flip')
  // Step 5: only now.
  control({ kind: 'handoff_verified', to: DAEMON_ID })

  // Step 6: a fresh sandbox profile against THIS machine's path.
  if (sb.available && PROFILE_PATH) {
    writeFileSync(PROFILE_PATH, buildProfile(WORKTREE))
    console.log('[daemon] sandbox profile regenerated for this worktree')
  }
  watcher.start()
}

function connect(): void {
  const sock = new WebSocket(`${SERVER}?conv=${encodeURIComponent(CONV)}`)
  ws = sock

  sock.on('open', () => {
    sock.send(JSON.stringify({
      convId: CONV,
      channel: 'control',
      body: {
        kind: 'hello',
        participantId: DAEMON_ID,
        label: DAEMON_ID,
        isDaemon: true,
        haveSeq: 0,
      },
    }))
    console.log(`[daemon] attached to "${CONV}" as ${DAEMON_ID}`)
    console.log(`[daemon] worktree: ${WORKTREE}`)
    console.log(`[daemon] sandbox: ${SANDBOX_NOTE}`)
    watcher.start()
  })

  sock.on('message', (raw) => {
    let e: any
    try { e = JSON.parse(String(raw)) } catch { return }
    // Diff requests come from clients on the files channel. The diff is
    // rendered here, on the master, and sent as text — nothing lands on the
    // requesting client's disk.
    // A client joining mid-session has no file list — the watcher only emits
    // on change, so a stable tree would leave the pane empty forever.
    if (e.channel === 'files' && e.body?.kind === 'file_list_request') {
      void watcher.snapshot().then((changes) => files({ kind: 'file_list', changes }))
      return
    }

    if (e.channel === 'files' && e.body?.kind === 'diff_request') {
      const path = String(e.body.path ?? '')
      void watcher.diff(path).then((text) => {
        files({ kind: 'diff', path, text: truncate(text, 20_000) })
      })
      return
    }

    // --- handoff ---------------------------------------------------------
    if (e.channel === 'control') {
      const b = e.body

      // Outgoing side: the flip has been announced. Quiesce, tear down, snapshot.
      if (b?.kind === 'handoff_begin' && b.to !== DAEMON_ID) {
        void runHandoffOut(String(b.to))
        return
      }

      // Incoming side: the sender advertises nothing; we advertise to them.
      if (b?.kind === 'handoff_need_refs' && b.to === DAEMON_ID) {
        void advertiseRefs(WORKTREE).then((refs) => {
          control({ kind: 'handoff_refs', to: DAEMON_ID, refs })
        })
        return
      }

      if (b?.kind === 'handoff_refs' && handoffTarget) {
        void continueHandoffOut(b.refs ?? [])
        return
      }

      // Incoming side: the payload arrived. Verify, then materialize.
      if (b?.kind === 'handoff_payload' && b.to === DAEMON_ID) {
        void runHandoffIn(b.snapshot)
        return
      }

      // The master decides. The server relays; it never grants on its own.
      if (b?.kind === 'set_level' && e.origin === currentMaster) {
        if (roles.set(String(b.to), b.level)) {
          console.log(`[daemon] level ${b.level} set for ${b.to} by ${e.origin}`)
          control({ kind: 'roles', levels: roles.list() })
        }
        return
      }
      if (b?.kind === 'room_state') {
        currentMaster = b.masterId ?? null
        roles.setMaster(currentMaster)
        return
      }

      if (b?.kind === 'handoff_complete') {
        // Grants were decisions about THIS machine and session. They must not
        // silently follow the role to another — design §Handoff step 2.
        roles.clear()
        control({ kind: 'roles', levels: {} })
        // Safe to drop the recovery ref only once the role has actually moved.
        void releaseSnapshot(WORKTREE)
        handoffTarget = null
        queue.draining = false
        console.log(`[daemon] handoff complete — master is now ${b.master}`)
        return
      }

      if (b?.kind === 'handoff_failed') {
        handoffTarget = null
        queue.draining = false
        console.log(`[daemon] handoff FAILED (${b.reason}) — role did not move, state intact`)
        return
      }
      return
    }

    if (e.channel !== 'conv') return

    const b = e.body
    if (b?.kind === 'user_message') {
      const turn: Turn = { localId: b.localId, origin: e.origin, text: b.text, seq: e.seq }

      // Fingerprint BEFORE enqueueing. Doing this asynchronously alongside
      // enqueue races: a turn that starts immediately would run with no
      // baseline and every staleness check would silently pass.
      void watcher.fingerprint().then((baseline) => {
        turn.baseline = baseline
        const r = queue.enqueue(turn)

        if (!r.ok) {
          turnState(turn.localId, 'rejected', { reason: r.reason })
          console.log(`  rejected ${turn.origin}: ${r.reason}`)
          return
        }

        console.log(`  queued seq=${e.seq} ${e.origin}: "${b.text.slice(0, 60)}"`)
        if (r.position === 0) {
          void checkBeforeRun(turn).then((go) => { if (go) runTurn(turn) })
        } else {
          turnState(turn.localId, 'queued', { queuePosition: r.position })
        }
      })
      return
    }

    // Only the sender resolves their own parked turn — they are the one who
    // knows whether their instruction still makes sense.
    if (b?.kind === 'confirm_turn') {
      const entry = awaitingConfirm.get(b.localId)
      if (entry && entry.turn.origin === e.origin) {
        clearTimeout(entry.timer)
        awaitingConfirm.delete(b.localId)
        if (b.proceed) {
          console.log(`  ${b.localId}: sender confirmed — running`)
          runTurn(entry.turn)
        } else {
          console.log(`  ${b.localId}: sender withdrew`)
          turnState(b.localId, 'rejected', { reason: 'withdrawn after conflict' })
          advance()
        }
      }
      return
    }

    if (b?.kind === 'withdraw') {
      if (queue.withdraw(b.localId, e.origin)) {
        turnState(b.localId, 'rejected', { reason: 'withdrawn' })
        broadcastPositions()
      }
    }
  })

  sock.on('error', () => { /* handled by close */ })
  sock.on('close', () => {
    ws = null
    setTimeout(connect, 500)
  })
}

process.on('SIGINT', () => {
  current?.stop()
  process.exit(0)
})

connect()
