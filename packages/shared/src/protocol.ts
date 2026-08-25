/**
 * Wire protocol for collaborative agent sessions.
 *
 * Design ref: docs/superpowers/specs/2026-08-25-collaborative-agent-sessions-design.md
 *
 * Everything on the wire is an Envelope. The server assigns `seq` on arrival
 * and that assignment is the ordering authority — clients converge on it
 * rather than trusting their own optimistic insert.
 */

export type ParticipantId = string
export type ConversationId = string

/**
 * Three logical channels plus control, per design §Communication layer.
 * They share one socket but have different volume, latency tolerance, and
 * failure handling: a dropped `sandbox` frame is recoverable, a dropped
 * `conv` frame breaks history.
 */
export type Channel = 'conv' | 'sandbox' | 'files' | 'control'

export interface Envelope<B = unknown> {
  convId: ConversationId
  /** Server-assigned, monotonic per conversation. -1 means not yet acked. */
  seq: number
  /** The participant whose action caused this. Travels into every tool call. */
  origin: ParticipantId
  channel: Channel
  ts: number
  body: B
}

/** Sentinel for a client-side optimistic insert the server has not yet ordered. */
export const UNACKED_SEQ = -1

// ---------------------------------------------------------------------------
// conv channel
// ---------------------------------------------------------------------------

/**
 * Visible message states. The design is explicit that a bare spinner is
 * dishonest — a queued message shows its position.
 */
export type MessageState =
  | 'pending'   // local only, server has not acked
  | 'queued'    // server-acked, waiting behind another turn
  | 'running'   // agent is working on it
  | 'done'
  | 'needs_confirm' // stale: the tree moved under it, sender must decide
  | 'rejected'  // no daemon connected, or withdrawn
  | 'failed'    // never got an echo; surfaced rather than silently dropped

export interface UserMessage {
  kind: 'user_message'
  /** Client-generated. Echoed back so the client can match ack to optimistic insert. */
  localId: string
  text: string
}

export interface AgentMessageDelta {
  kind: 'agent_delta'
  msgId: string
  /** Sequence within this message, so clients render progressively and detect gaps. */
  chunkSeq: number
  text: string
}

export interface AgentMessageEnd {
  kind: 'agent_end'
  msgId: string
  /** Total chunks sent, so a client can tell whether it saw them all. */
  chunkCount: number
}

export interface TurnState {
  kind: 'turn_state'
  localId: string
  state: MessageState
  /** 1-based position when queued; absent otherwise. */
  queuePosition?: number
  reason?: string
}

export type ConvBody =
  | UserMessage
  | AgentMessageDelta
  | AgentMessageEnd
  | TurnState

// ---------------------------------------------------------------------------
// control channel
// ---------------------------------------------------------------------------

export interface Participant {
  id: ParticipantId
  label: string
  isDaemon: boolean
  /** For display only. The server never acts on liveness — invariant 3. */
  online: boolean
}

export interface RoomState {
  kind: 'room_state'
  convId: ConversationId
  masterId: ParticipantId | null
  participants: Participant[]
  /** Whether a daemon is attached; without one, user messages are rejected. */
  daemonConnected: boolean
}

export interface Hello {
  kind: 'hello'
  participantId: ParticipantId
  label: string
  isDaemon: boolean
  /** Highest seq the client already has locally, for replay. */
  haveSeq: number
}

/** Server -> client, in response to hello. Replay follows. */
export interface Welcome {
  kind: 'welcome'
  participantId: ParticipantId
  convId: ConversationId
  /** Server's current high-water mark. */
  headSeq: number
}

export interface ErrorBody {
  kind: 'error'
  code: 'no_daemon' | 'queue_full' | 'not_permitted' | 'bad_request'
  message: string
}

export type ControlBody = RoomState | Hello | Welcome | ErrorBody

// ---------------------------------------------------------------------------
// Client -> server frames (pre-sequencing)
// ---------------------------------------------------------------------------

/**
 * What a client actually sends. No `seq` — the server assigns it. This is the
 * type-level expression of "ordering authority is the server".
 */
export interface Outbound<B = unknown> {
  convId: ConversationId
  channel: Channel
  body: B
}

export function isConvBody(e: Envelope): e is Envelope<ConvBody> {
  return e.channel === 'conv'
}

export function isControlBody(e: Envelope): e is Envelope<ControlBody> {
  return e.channel === 'control'
}
