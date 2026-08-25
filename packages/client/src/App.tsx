import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { RoomState } from '@neander/shared'
import { ConvStore, type ProcRow, type FileView } from './store.js'
import { Connection } from './connection.js'
import { Persist } from './persist.js'

const SERVER = import.meta.env.VITE_SERVER ?? 'ws://localhost:8787'

/**
 * Identity comes from the `?as=` label, so two tabs are two participants.
 *
 * Deliberately NOT sessionStorage-only: that is shared across tabs of the same
 * origin, so both tabs would claim the same participant id and the two-person
 * demo would silently collapse into one. Keying the stored id by label keeps
 * `?as=alice` and `?as=bob` distinct while still surviving a refresh.
 */
function useIdentity() {
  return useMemo(() => {
    const qs = new URLSearchParams(location.search)
    const label = qs.get('as') ?? 'anon'
    const key = `pid:${label}`
    let id = sessionStorage.getItem(key)
    if (!id) {
      id = `${label}-${Math.random().toString(36).slice(2, 8)}`
      sessionStorage.setItem(key, id)
    }
    return { id, label, convId: qs.get('conv') ?? 'demo' }
  }, [])
}

export function App() {
  const me = useIdentity()
  const store = useMemo(() => new ConvStore(new Persist(me.convId)), [me.convId])
  const [room, setRoom] = useState<RoomState | null>(null)
  const [status, setStatus] = useState<'connecting' | 'open' | 'closed'>('connecting')
  const [banner, setBanner] = useState<string | null>(null)
  /** Explicit level assignments. Anyone absent is at the default, 'read'. */
  const [levels, setLevels] = useState<Record<string, string>>({})
  const connRef = useRef<Connection | null>(null)

  const rows = useSyncExternalStore(
    (cb) => store.subscribe(cb),
    () => store.snapshot(),
  )
  const procs = useSyncExternalStore(
    (cb) => store.subscribe(cb),
    () => store.procSnapshot(),
  )
  const fileView = useSyncExternalStore(
    (cb) => store.subscribe(cb),
    () => store.fileSnapshot(),
  )

  useEffect(() => {
    const conn = new Connection({
      url: SERVER,
      convId: me.convId,
      participantId: me.id,
      label: me.label,
      store,
      onRoomState: setRoom,
      onRoles: setLevels,
      onStatus: setStatus,
      onError: (_code, message) => {
        setBanner(message)
        setTimeout(() => setBanner(null), 4000)
      },
    })
    connRef.current = conn
    // Hydrate from IndexedDB first so a refresh renders the transcript
    // immediately, then connect and let the server's ordering correct it.
    void store.hydrate().finally(() => conn.connect())
  }, [me, store])

  const isMaster = room?.masterId === me.id

  function send(text: string) {
    const localId = crypto.randomUUID()
    store.insertOptimistic(localId, me.id, text)   // instant, before any round trip
    connRef.current?.sendUserMessage(localId, text)
  }

  return (
    <div className="app">
      <Header me={me.id} room={room} status={status} isMaster={isMaster} conn={connRef} levels={levels} />
      {banner && <div className="banner">{banner}</div>}
      <div className="panes">
        <Conversation
          rows={rows} me={me.id} onSend={send}
          onConfirm={(id, go) => connRef.current?.confirmTurn(id, go)}
        />
        <div className="right">
          <SandboxPane procs={procs} />
          <FilesPane
            view={fileView}
            onOpen={(p) => connRef.current?.requestDiff(p)}
            onClose={() => store.closeDiff()}
          />
        </div>
      </div>
    </div>
  )
}

function Header({ me, room, status, isMaster, conn, levels }: {
  me: string; room: RoomState | null; status: string; isMaster: boolean
  conn: React.RefObject<Connection | null>
  levels: Record<string, string>
}) {
  return (
    <header>
      <span className="conv">conv: {room?.convId ?? '…'}</span>
      <span className={`status ${status}`}>{status}</span>
      <div className="people">
        {room?.participants.filter(p => !p.isDaemon).map((p) => {
          const isTheMaster = room.masterId === p.id
          // The master is always at execute — it is their machine.
          const level = isTheMaster ? 'execute' : (levels[p.id] ?? 'read')
          return (
            <span key={p.id} className={`chip ${p.online ? 'on' : 'off'}`}>
              <i className="dot" />
              {p.id === me ? 'you' : p.label}
              {isTheMaster && <b> master</b>}
              {!isTheMaster && (
                isMaster ? (
                  <select
                    className={`lvl ${level}`}
                    value={level}
                    title="Access level for this participant, this session only"
                    onChange={(e) => conn.current?.setLevel(p.id, e.target.value)}
                  >
                    <option value="read">read</option>
                    <option value="write">write</option>
                    <option value="execute">execute</option>
                  </select>
                ) : (
                  <span className={`lvl ${level}`}>{level}</span>
                )
              )}
            </span>
          )
        })}
      </div>
      <span className={`daemon ${room?.daemonConnected ? 'on' : 'off'}`}>
        daemon {room?.daemonConnected ? 'attached' : 'absent'}
      </span>
      <HandoffControl room={room} isMaster={isMaster} conn={conn} />
    </header>
  )
}

function Conversation({ rows, me, onSend, onConfirm }: {
  rows: ReturnType<ConvStore['snapshot']>; me: string; onSend(t: string): void
  onConfirm(localId: string, proceed: boolean): void
}) {
  const [draft, setDraft] = useState('')
  const endRef = useRef<HTMLDivElement>(null)
  useEffect(() => { endRef.current?.scrollIntoView({ behavior: 'smooth' }) }, [rows.length])

  return (
    <section className="pane conv">
      <h2>Conversation</h2>
      <div className="rows">
        {rows.map((r, i) => (
          <div key={r.localId ?? r.msgId ?? `${r.seq}-${i}`} className={`row ${r.state}`}>
            <span className="who">{r.msgId ? 'agent' : r.origin === me ? 'you' : r.origin}</span>
            <div className="body">
              <span className="text">{r.text}</span>
              {r.stale && <StaleNote
                stale={r.stale}
                mine={r.origin === me}
                awaiting={r.state === 'needs_confirm'}
                onConfirm={(go) => r.localId && onConfirm(r.localId, go)}
              />}
            </div>
            <StateTag state={r.state} pos={r.queuePosition} seq={r.seq} />
          </div>
        ))}
        <div ref={endRef} />
      </div>
      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault()
          const t = draft.trim()
          if (!t) return
          onSend(t)
          setDraft('')
        }}
      >
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="type a message…"
        />
        <button type="submit">send</button>
      </form>
    </section>
  )
}

/**
 * The role moves only by explicit human action — never a timeout, never the
 * server (invariant 3). A slave can only *request*; the master chooses.
 */
function HandoffControl({ room, isMaster, conn }: {
  room: RoomState | null; isMaster: boolean
  conn: React.RefObject<Connection | null>
}) {
  // Daemons are the handoff targets: the role follows the worktree, and the
  // daemon is what holds it.
  const targets = (room?.participants ?? []).filter((p) => p.isDaemon && p.online)

  if (!isMaster) {
    return (
      <button onClick={() => conn.current?.requestHandoff()} title="Ask the master to hand over">
        Request handoff
      </button>
    )
  }

  if (targets.length < 2) {
    return <button disabled title="No other daemon attached to hand off to">Hand off ▾</button>
  }

  return (
    <select
      className="handoff"
      defaultValue=""
      onChange={(e) => { if (e.target.value) conn.current?.beginHandoff(e.target.value) }}
    >
      <option value="">Hand off to…</option>
      {targets.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
    </select>
  )
}

/**
 * Shown when the worktree moved under a queued message.
 *
 * Design §Turn queueing names turn staleness as inherent to shared serialized
 * execution — "there is no clean fix within single-master". So this does not
 * try to resolve it: it reports what changed and, when the check flagged a
 * likely conflict, asks the person who wrote the message. Only they know
 * whether they were building on the change or unaware of it.
 */
function StaleNote({ stale, mine, awaiting, onConfirm }: {
  stale: NonNullable<ReturnType<ConvStore['snapshot']>[number]['stale']>
  mine: boolean
  awaiting: boolean
  onConfirm(proceed: boolean): void
}) {
  return (
    <div className={`stale ${stale.conflict ? 'conflict' : 'info'}`}>
      <div className="stale-head">
        {stale.conflict ? '⚠ possible conflict' : 'ⓘ tree moved'}
        {stale.turnsAhead > 0 && ` · ${stale.turnsAhead} turn${stale.turnsAhead > 1 ? 's' : ''} ran first`}
      </div>
      <div className="stale-reason">{stale.reason}</div>
      {stale.changedFiles.length > 0 && (
        <div className="stale-files">{stale.changedFiles.join(', ')}</div>
      )}
      {awaiting && (
        mine ? (
          <div className="stale-actions">
            <button onClick={() => onConfirm(true)}>Run anyway</button>
            <button onClick={() => onConfirm(false)}>Withdraw</button>
          </div>
        ) : (
          <div className="stale-waiting">waiting for sender to decide…</div>
        )
      )}
    </div>
  )
}

/**
 * Queue position is shown explicitly. The design calls out that a bare spinner
 * is dishonest when someone may wait ninety seconds behind another turn.
 */
function StateTag({ state, pos, seq }: { state: string; pos?: number; seq: number }) {
  const label =
    state === 'pending' ? 'pending'
    : state === 'queued' ? (pos ? `queued · #${pos}` : `seq ${seq}`)
    : state
  return <span className={`tag ${state}`}>{label}</span>
}

/**
 * Read-only view of what the agent is running on the master's machine.
 * A slave watching this is the difference between "send message, silence,
 * summary" and being able to tell a slow build from a hang.
 */
function SandboxPane({ procs }: { procs: ProcRow[] }) {
  const endRef = useRef<HTMLDivElement>(null)
  useEffect(() => { endRef.current?.scrollIntoView() }, [procs.length])

  return (
    <section className="pane sandbox">
      <h2>Sandbox output</h2>
      <div className="procs">
        {procs.length === 0 && <div className="empty">No activity yet.</div>}
        {procs.map((p) => (
          <div key={p.procId} className={`proc ${p.running ? 'running' : p.isError ? 'err' : 'ok'}`}>
            <div className="proc-head">
              <span className="proc-name">{p.name}</span>
              <span className="proc-input">{p.input.slice(0, 90)}</span>
              <span className="proc-state">{p.running ? '…' : p.isError ? 'error' : 'ok'}</span>
            </div>
            {p.output && <pre className="proc-out">{p.output.slice(0, 1200)}</pre>}
          </div>
        ))}
        <div ref={endRef} />
      </div>
    </section>
  )
}

const CHANGE_MARK: Record<string, string> = {
  modified: 'M', added: 'A', deleted: 'D', untracked: '?', renamed: 'R',
}

/**
 * What changed on the *master's* disk. Clicking a file asks the master to
 * render its diff and sends back text — nothing is ever written to this
 * client's filesystem, which is the whole point of single-master.
 */
function FilesPane({ view, onOpen, onClose }: {
  view: FileView
  onOpen(path: string): void
  onClose(): void
}) {
  const { changes, openPath, diff } = view

  if (openPath) {
    return (
      <section className="pane files">
        <h2>
          <button className="back" onClick={onClose}>←</button>
          {openPath}
        </h2>
        {diff === null
          ? <div className="empty">loading diff from master…</div>
          : <pre className="diff">{diff.split('\n').map((l, i) => (
              <div key={i} className={
                l.startsWith('+') && !l.startsWith('+++') ? 'add'
                : l.startsWith('-') && !l.startsWith('---') ? 'del'
                : l.startsWith('@@') ? 'hunk' : ''
              }>{l || ' '}</div>
            ))}</pre>}
      </section>
    )
  }

  return (
    <section className="pane files">
      <h2>File changes</h2>
      <div className="filelist">
        {changes.length === 0 && <div className="empty">Worktree is clean.</div>}
        {changes.map((c) => (
          <button key={c.path} className={`filerow ${c.change}`} onClick={() => onOpen(c.path)}>
            <span className="mark">{CHANGE_MARK[c.change] ?? '•'}</span>
            <span className="path">{c.path}</span>
            <span className="arrow">diff →</span>
          </button>
        ))}
      </div>
    </section>
  )
}
