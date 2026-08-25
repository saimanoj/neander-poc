/**
 * Turn queue.
 *
 * Design §Turn queueing: one turn in flight per conversation, always. There is
 * one agent and one worktree; two concurrent turns would interleave edits from
 * two independent reasoning processes into one filesystem.
 *
 * The queue lives here rather than in the server because only the daemon knows
 * when the agent is genuinely idle. The server's job is just to assign a
 * definite order, which it already did — items arrive here pre-sequenced.
 *
 * ## Depth, and the staleness trade
 *
 * The design specifies a *shallow* queue with explicit rejection, because "a
 * deep queue means messages composed against a codebase state that no longer
 * exists by the time they run." That reasoning is sound and the problem is
 * real — it is the design's named "turn staleness" characteristic.
 *
 * This implementation takes the other branch: unbounded depth, with staleness
 * made *visible* rather than prevented. Each queued turn records the worktree
 * state when it was composed, so by the time it runs we can say exactly what
 * changed underneath it and let a human decide.
 *
 * The trade: nobody is ever refused for being third in line, but a turn can now
 * be arbitrarily stale. Making that legible is the whole point of `staleness()`
 * and the pre-flight check in preflight.ts — without those this would simply be
 * the failure mode the design warned about.
 */

export interface Turn {
  localId: string
  origin: string
  text: string
  /** Server-assigned. Preserves the order every client already agreed on. */
  seq: number
  /**
   * Content fingerprint (path -> blob hash) when this turn was composed.
   * Hashes, not status letters: a file edited twice stays " M" throughout, so
   * only content identity reveals that it actually moved.
   */
  baseline?: Record<string, string>
  /** Turns that completed between composing this one and running it. */
  turnsAhead?: number
}

export interface Staleness {
  /** Turns that ran after this one was queued. 0 means it is fresh. */
  turnsAhead: number
  /** Paths that changed since it was composed. */
  changedFiles: string[]
}

export class TurnQueue {
  private running: Turn | null = null
  private pending: Turn[] = []

  /** Blocks new work during handoff quiesce. */
  draining = false

  /** Completed since the process started; used to compute turnsAhead. */
  private completed = 0

  get isIdle(): boolean {
    return this.running === null && this.pending.length === 0
  }

  get current(): Turn | null {
    return this.running
  }

  get depth(): number {
    return this.pending.length
  }

  /**
   * Returns the 1-based queue position. Position 0 means it starts immediately.
   *
   * Unlike the design's shallow queue, this never rejects for depth — only
   * during handoff, when there is genuinely no agent to run it.
   */
  enqueue(turn: Turn): { ok: true; position: number } | { ok: false; reason: string } {
    if (this.draining) {
      return { ok: false, reason: 'handoff in progress' }
    }

    // Stamp the point in time this turn was composed against.
    turn.turnsAhead = this.completed

    if (!this.running) {
      this.running = turn
      return { ok: true, position: 0 }
    }
    this.pending.push(turn)
    return { ok: true, position: this.pending.length }
  }

  /**
   * How much moved under a turn since it was queued. `now` is the current
   * dirty-file set; the caller supplies it because the queue does not touch
   * the filesystem.
   */
  staleness(turn: Turn, now: Record<string, string>): Staleness {
    const before = turn.baseline
    // No baseline means the turn started before one could be taken — treat it
    // as fresh rather than inventing a conflict.
    if (!before) return { turnsAhead: 0, changedFiles: [] }

    const changed: string[] = []
    for (const [path, hash] of Object.entries(now)) {
      if (before[path] !== hash) changed.push(path)     // new or edited
    }
    for (const path of Object.keys(before)) {
      if (!(path in now)) changed.push(path)            // removed
    }
    return {
      turnsAhead: this.completed - (turn.turnsAhead ?? this.completed),
      changedFiles: changed,
    }
  }

  /** Called when the running turn completes. Returns the next to start. */
  finish(): Turn | null {
    this.completed++
    this.running = this.pending.shift() ?? null
    return this.running
  }

  /**
   * A queued turn that has not started is withdrawable by its sender.
   * The running turn is not cancellable this way — a slave may request a stop,
   * but the master stops their own agent.
   */
  withdraw(localId: string, origin: string): boolean {
    const i = this.pending.findIndex((t) => t.localId === localId && t.origin === origin)
    if (i < 0) return false
    this.pending.splice(i, 1)
    return true
  }

  /** Current positions, so every client can show honest queue state. */
  positions(): Array<{ localId: string; position: number }> {
    return this.pending.map((t, i) => ({ localId: t.localId, position: i + 1 }))
  }

  clear(): Turn[] {
    const dropped = [...this.pending]
    this.pending = []
    return dropped
  }
}
