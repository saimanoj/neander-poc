import type {
  ConversationId,
  Envelope,
  Participant,
  ParticipantId,
  RoomState,
} from '@neander/shared'

/**
 * In-memory conversation state.
 *
 * The server is deliberately thin (design §Communication layer): it assigns
 * order, tracks membership and who holds master, and relays. It holds no
 * working files and runs no agent.
 */
export class Conversation {
  readonly id: ConversationId
  /** Display only. The server never touches this path. */
  worktreePath: string
  masterId: ParticipantId | null = null

  private seqCounter = 0
  private readonly members = new Map<ParticipantId, Member>()

  /**
   * Conversation history for replay. Only the `conv` channel is retained:
   * sandbox output and file views are re-requestable, conversation is not.
   * Capped — this is a POC, not a durable store.
   */
  private readonly history: Envelope[] = []
  private static readonly HISTORY_CAP = 1000

  constructor(id: ConversationId, worktreePath: string) {
    this.id = id
    this.worktreePath = worktreePath
  }

  /** Assign the next sequence number. The single source of ordering truth. */
  nextSeq(): number {
    return ++this.seqCounter
  }

  get headSeq(): number {
    return this.seqCounter
  }

  join(m: Member): void {
    // Drop stale offline entries for the same label. A reconnecting tab gets a
    // new participant id, and without this the roster accumulates ghosts —
    // "bob (offline), bob, you" for what is one person.
    //
    // Never evicts the master, even when offline: that entry is what makes the
    // frozen-conversation state visible, and dropping it would silently look
    // like the role moved (invariant 3).
    for (const [id, existing] of this.members) {
      if (!existing.online && id !== m.id && id !== this.masterId) {
        this.members.delete(id)
      }
    }

    this.members.set(m.id, m)
    // First non-daemon participant becomes master by default. Explicit human
    // action moves it after that — never the server (invariant 3).
    if (!this.masterId && !m.isDaemon) this.masterId = m.id
  }

  leave(id: ParticipantId): void {
    const m = this.members.get(id)
    if (!m) return
    m.online = false
    // Deliberately NOT reassigning master. The role moves only by explicit
    // human action; an offline master freezes the conversation, which is the
    // design's accepted limitation, not a bug to route around.
  }

  get(id: ParticipantId): Member | undefined {
    return this.members.get(id)
  }

  get daemonConnected(): boolean {
    for (const m of this.members.values()) {
      if (m.isDaemon && m.online) return true
    }
    return false
  }

  record(e: Envelope): void {
    if (e.channel !== 'conv') return
    this.history.push(e)
    if (this.history.length > Conversation.HISTORY_CAP) this.history.shift()
  }

  /** Everything after `afterSeq`, for a reconnecting or newly-joining client. */
  replay(afterSeq: number): Envelope[] {
    return this.history.filter((e) => e.seq > afterSeq)
  }

  roomState(): RoomState {
    const participants: Participant[] = [...this.members.values()].map((m) => ({
      id: m.id,
      label: m.label,
      isDaemon: m.isDaemon,
      online: m.online,
    }))
    return {
      kind: 'room_state',
      convId: this.id,
      masterId: this.masterId,
      participants,
      daemonConnected: this.daemonConnected,
    }
  }

  /**
   * Guard so two concurrent handoffs cannot interleave. Set when one starts,
   * cleared when it flips or fails.
   */
  private handoffInFlight: string | null = null

  beginHandoff(to: ParticipantId): { ok: true } | { ok: false; reason: string } {
    if (this.handoffInFlight) {
      return { ok: false, reason: `handoff to ${this.handoffInFlight} already in progress` }
    }
    if (!this.members.has(to)) return { ok: false, reason: `${to} is not in this conversation` }
    if (to === this.masterId) return { ok: false, reason: 'already master' }
    this.handoffInFlight = to
    return { ok: true }
  }

  abortHandoff(): void {
    this.handoffInFlight = null
  }

  /**
   * The flip. Invariant 4: this runs ONLY after the incoming master has
   * confirmed it holds and verified every byte. Single assignment, guarded, so
   * a concurrent request rejects rather than interleaving.
   *
   * Never flip first — the inverse ordering produces a master that cannot work
   * and an ex-master no longer permitted to.
   */
  completeHandoff(to: ParticipantId): { ok: true } | { ok: false; reason: string } {
    if (this.handoffInFlight !== to) {
      return { ok: false, reason: 'no handoff in progress for that participant' }
    }
    this.masterId = to
    this.handoffInFlight = null
    return { ok: true }
  }

  get pendingHandoff(): ParticipantId | null {
    return this.handoffInFlight
  }

  /** All live sockets, for broadcast. */
  *liveMembers(): Iterable<Member> {
    for (const m of this.members.values()) {
      if (m.online) yield m
    }
  }
}

export interface Member {
  id: ParticipantId
  label: string
  isDaemon: boolean
  online: boolean
  send(data: string): void
}
