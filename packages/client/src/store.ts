import type { Envelope, MessageState } from '@neander/shared'
import type { Persist } from './persist.js'

/**
 * Conversation store with optimistic local echo.
 *
 * Phase 1 keeps this in memory. Phase 5 swaps the two `persist` hooks for
 * IndexedDB — the reconciliation logic here is the part that matters and does
 * not change, per design §Communication layer (local-first persistence).
 *
 * The rule: instant local render, but the server's ordering wins on conflict.
 */

export interface Row {
  /** Server seq, or UNACKED_SEQ while pending. */
  seq: number
  /** Present for locally-originated messages, so acks can be matched. */
  localId?: string
  origin: string
  text: string
  state: MessageState
  queuePosition?: number
  ts: number
  /** Set when the tree moved under this message while it was queued. */
  stale?: { turnsAhead: number; changedFiles: string[]; conflict: boolean; reason: string }
  /** Agent messages accumulate deltas under one id. */
  msgId?: string
}

export interface FileChange {
  path: string
  change: 'modified' | 'added' | 'deleted' | 'untracked' | 'renamed'
  code: string
}

export interface FileView {
  changes: FileChange[]
  /** Path whose diff is open, if any. */
  openPath: string | null
  /** null while the diff is in flight. */
  diff: string | null
}

/** One tool invocation, as seen on the sandbox channel. */
export interface ProcRow {
  procId: string
  name: string
  input: string
  output?: string
  isError?: boolean
  running: boolean
}

export class ConvStore {
  /**
   * Optional local store. When absent the store is pure in-memory, which is
   * what the unit tests use — the reconciliation logic is identical either way.
   */
  constructor(private readonly persist?: Persist) {}

  private rows: Row[] = []
  /** Optimistic inserts awaiting an echo, keyed by localId. */
  private pending = new Map<string, Row>()
  private chunkSeen = new Map<string, number>()
  private procs: ProcRow[] = []
  private cachedProcs: ProcRow[] | null = null
  private changes: FileChange[] = []
  private openPath: string | null = null
  private diff: string | null = null
  private cachedFiles: FileView | null = null
  headSeq = 0

  private listeners = new Set<() => void>()

  /**
   * Cached ordered view. useSyncExternalStore requires getSnapshot to return
   * a referentially stable value between mutations — recomputing on every call
   * makes React loop forever. Invalidated in emit().
   */
  private cached: Row[] | null = null

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  private emit(): void {
    this.cached = null
    this.cachedProcs = null
    this.cachedFiles = null
    for (const fn of this.listeners) fn()
  }

  /** Sandbox-channel view. Same caching requirement as snapshot(). */
  procSnapshot(): ProcRow[] {
    if (!this.cachedProcs) this.cachedProcs = [...this.procs]
    return this.cachedProcs
  }

  /** File-changes view: what changed on the *master's* disk. */
  fileSnapshot(): FileView {
    if (!this.cachedFiles) {
      this.cachedFiles = { changes: [...this.changes], openPath: this.openPath, diff: this.diff }
    }
    return this.cachedFiles
  }

  /**
   * Files channel. Contents and diffs render here and never touch this
   * client's disk — design §Core model.
   */
  applyFiles(e: Envelope): void {
    const b = e.body as Record<string, unknown>
    if (b?.kind === 'file_list') {
      this.changes = (b.changes as FileChange[]) ?? []
      // A file that stopped being changed should not keep a stale diff open.
      if (this.openPath && !this.changes.some((c) => c.path === this.openPath)) {
        this.openPath = null
        this.diff = null
      }
    } else if (b?.kind === 'diff') {
      // Ignore a diff for a file the user has since navigated away from.
      if (b.path !== this.openPath) return
      this.diff = b.text as string
    } else return
    this.emit()
  }

  /** Mark a path as open and clear the previous diff while the new one loads. */
  requestDiff(path: string): void {
    this.openPath = path
    this.diff = null
    this.emit()
  }

  closeDiff(): void {
    this.openPath = null
    this.diff = null
    this.emit()
  }

  /**
   * Sandbox channel: tool activity from the master's machine, read-only.
   * Output is already truncated by the daemon.
   */
  applySandbox(e: Envelope): void {
    const b = e.body as Record<string, unknown>
    if (b?.kind === 'tool_start') {
      this.procs.push({
        procId: b.procId as string,
        name: b.name as string,
        input: JSON.stringify(b.input),
        running: true,
      })
    } else if (b?.kind === 'tool_end') {
      const p = this.procs.find((x) => x.procId === b.procId)
      if (p) {
        p.output = b.output as string
        p.isError = Boolean(b.isError)
        p.running = false
      }
    } else return
    this.emit()
  }

  /** Ordered view: acked rows by seq, then pending rows at the tail. */
  snapshot(): Row[] {
    if (this.cached) return this.cached
    const acked = this.rows.filter((r) => r.seq >= 0).sort((a, b) => a.seq - b.seq)
    const pend = [...this.pending.values()].sort((a, b) => a.ts - b.ts)
    this.cached = [...acked, ...pend]
    return this.cached
  }

  /**
   * Load whatever this client already has, before the socket opens. This is
   * what makes a refresh show the transcript instantly instead of waiting on
   * the server's replay.
   */
  async hydrate(): Promise<void> {
    if (!this.persist) return
    const { rows, pending } = await this.persist.load()
    for (const r of rows) {
      this.upsert(r)
      if (r.seq > this.headSeq) this.headSeq = r.seq
    }
    // Stored separately: row keys understate it, since an agent message is
    // keyed by its first delta's seq.
    const storedHead = await this.persist.getHead()
    if (storedHead > this.headSeq) this.headSeq = storedHead
    for (const p of pending) if (p.localId) this.pending.set(p.localId, p)
    this.emit()
  }

  /** Step 1: local write on send. Renders immediately, before any round trip. */
  insertOptimistic(localId: string, origin: string, text: string): void {
    const row: Row = { seq: -1, localId, origin, text, state: 'pending', ts: Date.now() }
    this.pending.set(localId, row)
    void this.persist?.putPending(row)
    this.emit()
  }

  /**
   * Step 2/3: reconcile an incoming envelope.
   * If it matches a pending localId, the optimistic row is replaced by the
   * server's version at the server's seq. If a row already exists at that seq
   * with different content, the server's copy overwrites it.
   */
  apply(e: Envelope): void {
    if (e.seq > this.headSeq) {
      this.headSeq = e.seq
      void this.persist?.putHead(e.seq)
    }
    const body = e.body as Record<string, unknown>

    switch (body?.kind) {
      case 'user_message': {
        const localId = body.localId as string
        this.pending.delete(localId)
        const row: Row = {
          seq: e.seq, localId, origin: e.origin,
          text: body.text as string, state: 'queued', ts: e.ts,
        }
        this.upsert(row)
        // Server's seq is the key, so a re-delivery overwrites rather than
        // duplicating. This is "server wins" expressed in storage.
        void this.persist?.putRow(row)
        break
      }

      case 'agent_delta': {
        const msgId = body.msgId as string
        const chunkSeq = body.chunkSeq as number
        // Gap detection: chunks are per-message sequential, so a jump means
        // we missed one. Phase 2 will request replay; for now, flag it.
        const last = this.chunkSeen.get(msgId) ?? -1
        if (chunkSeq !== last + 1) {
          console.warn(`gap in ${msgId}: expected ${last + 1}, got ${chunkSeq}`)
        }
        this.chunkSeen.set(msgId, chunkSeq)

        const existing = this.rows.find((r) => r.msgId === msgId)
        if (existing) {
          existing.text += body.text as string
        } else {
          this.upsert({
            seq: e.seq, origin: e.origin, msgId,
            text: body.text as string, state: 'running', ts: e.ts,
          })
        }
        break
      }

      case 'agent_end': {
        const row = this.rows.find((r) => r.msgId === body.msgId)
        if (row) {
          row.state = 'done'
          // Persist once the message is complete rather than on every delta —
          // a write per token would be pointless churn.
          void this.persist?.putRow(row)
        }
        break
      }

      case 'staleness': {
        const row = this.rows.find((r) => r.localId === body.localId)
          ?? this.pending.get(body.localId as string)
        if (row) {
          row.stale = {
            turnsAhead: body.turnsAhead as number,
            changedFiles: (body.changedFiles as string[]) ?? [],
            conflict: Boolean(body.conflict),
            reason: String(body.reason ?? ''),
          }
        }
        break
      }

      case 'turn_state': {
        const localId = body.localId as string
        const state = body.state as MessageState
        const row = this.rows.find((r) => r.localId === localId)
          ?? this.pending.get(localId)
        if (row) {
          row.state = state
          row.queuePosition = body.queuePosition as number | undefined
        }
        break
      }

      default:
        return // control frames handled elsewhere
    }
    this.emit()
  }

  /**
   * Step 4: after replay, any still-pending local insert never got an echo.
   * Surfaced as failed rather than silently dropped.
   */
  reconcileAfterReplay(): void {
    for (const [localId, row] of this.pending) {
      row.state = 'failed'
      // It never reached the server; keeping it pending on disk would
      // resurrect it as pending on every future load.
      void this.persist?.dropPending(localId)
    }
    this.emit()
  }

  private upsert(row: Row): void {
    const at = this.rows.findIndex((r) => r.seq === row.seq)
    if (at >= 0) this.rows[at] = row   // server wins on conflict
    else this.rows.push(row)
  }
}
