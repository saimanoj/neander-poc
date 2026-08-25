import { createServer } from 'node:http'
import { WebSocketServer, type WebSocket } from 'ws'
import type {
  ControlBody,
  Envelope,
  Hello,
  Outbound,
  UserMessage,
} from '@neander/shared'
import { Conversation, type Member } from './conversation.js'

const PORT = Number(process.env.PORT ?? 8787)

/** POC: one conversation, created on first join. */
const conversations = new Map<string, Conversation>()

function getConversation(id: string): Conversation {
  let c = conversations.get(id)
  if (!c) {
    c = new Conversation(id, process.env.WORKTREE ?? '(unset)')
    conversations.set(id, c)
  }
  return c
}

const http = createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain' })
  res.end('neander relay\n')
})

const wss = new WebSocketServer({ server: http })

wss.on('connection', (ws: WebSocket, req) => {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const convId = url.searchParams.get('conv') ?? 'demo'
  const conv = getConversation(convId)

  let member: Member | null = null

  ws.on('message', (raw) => {
    let frame: Outbound
    try {
      frame = JSON.parse(String(raw)) as Outbound
    } catch {
      return sendError(ws, convId, 'bad_request', 'malformed JSON')
    }

    // --- hello: the only frame accepted before membership -----------------
    if (frame.channel === 'control' && (frame.body as ControlBody)?.kind === 'hello') {
      const hello = frame.body as Hello
      member = {
        id: hello.participantId,
        label: hello.label,
        isDaemon: hello.isDaemon,
        online: true,
        send: (d) => { if (ws.readyState === ws.OPEN) ws.send(d) },
      }
      conv.join(member)

      // Welcome carries the current high-water mark, then we replay whatever
      // this client is missing. Local-first clients reconcile against this.
      emitTo(member, conv, 'control', member.id, {
        kind: 'welcome',
        participantId: member.id,
        convId: conv.id,
        headSeq: conv.headSeq,
      })
      for (const e of conv.replay(hello.haveSeq)) {
        member.send(JSON.stringify(e))
      }
      broadcastRoomState(conv)
      return
    }

    if (!member) {
      return sendError(ws, convId, 'bad_request', 'hello required first')
    }

    // --- handoff: the role registry is the server's job --------------------
    if (frame.channel === 'control') {
      const b = frame.body as Record<string, unknown>

      // A slave asks the current master to hand over. Relayed as a request —
      // the server never initiates or forces a move (invariant 3).
      if (b?.kind === 'handoff_request') {
        broadcast(conv, seal(conv, 'control', member.id, {
          kind: 'handoff_request', from: member.id,
        }))
        return
      }

      // The master (or its daemon) starts the sequence.
      if (b?.kind === 'handoff_begin') {
        const to = String(b.to ?? '')
        const r = conv.beginHandoff(to)
        if (!r.ok) {
          return sendError(ws, convId, 'not_permitted', r.reason)
        }
        broadcast(conv, seal(conv, 'control', member.id, { kind: 'handoff_begin', to }))
        return
      }

      // The incoming master confirms it holds and verified every byte.
      // ONLY now does the role move.
      if (b?.kind === 'handoff_verified') {
        const to = String(b.to ?? '')
        const r = conv.completeHandoff(to)
        if (!r.ok) return sendError(ws, convId, 'not_permitted', r.reason)
        broadcast(conv, seal(conv, 'control', 'server', { kind: 'handoff_complete', master: to }))
        broadcastRoomState(conv)
        return
      }

      if (b?.kind === 'handoff_failed') {
        conv.abortHandoff()
        broadcast(conv, seal(conv, 'control', member.id, {
          kind: 'handoff_failed', reason: String(b.reason ?? 'unknown'),
        }))
        return
      }
    }

    // --- conv: agent output from the daemon --------------------------------
    // The daemon is the only source of agent_delta / agent_end / turn_state.
    // These are relayed, not validated as user input — an earlier version fell
    // through to the user_message check below and silently rejected every
    // frame the agent produced, which looked exactly like the agent hanging.
    if (frame.channel === 'conv' && member.isDaemon) {
      broadcast(conv, seal(conv, 'conv', member.id, frame.body))
      return
    }

    // --- conv: turn control from a client ----------------------------------
    // Withdrawing a queued turn, or resolving one paused on a staleness
    // conflict. These are relayed to the daemon, which owns the queue — the
    // server does not interpret them.
    //
    // This must come BEFORE the user_message check below. An earlier version
    // fell through to it and rejected these as "unsupported conv body", so the
    // buttons silently did nothing.
    if (frame.channel === 'conv') {
      const kind = (frame.body as Record<string, unknown>)?.kind
      if (kind === 'confirm_turn' || kind === 'withdraw') {
        broadcast(conv, seal(conv, 'conv', member.id, frame.body))
        return
      }
    }

    // --- conv: user messages ----------------------------------------------
    if (frame.channel === 'conv') {
      const body = frame.body as UserMessage
      if (body?.kind !== 'user_message') {
        return sendError(ws, convId, 'bad_request', 'unsupported conv body')
      }

      // No daemon means nothing can execute. Reject loudly rather than
      // queueing silently — the design's failure mode to avoid is a
      // participant typing into what looks like a normal chat and getting
      // nothing back.
      if (!conv.daemonConnected) {
        const e = seal(conv, 'control', member.id, {
          kind: 'error',
          code: 'no_daemon',
          message: 'No daemon attached — nothing can execute yet.',
        })
        member.send(JSON.stringify(e))
        // Also mark the optimistic insert rejected so the UI can resolve it.
        broadcast(conv, seal(conv, 'conv', member.id, {
          kind: 'turn_state',
          localId: body.localId,
          state: 'rejected',
          reason: 'no daemon attached',
        }))
        return
      }

      // Assign order and fan out. The sender's own message echoes back through
      // the same path, so every client converges on the server's ordering
      // rather than trusting its local insert.
      broadcast(conv, seal(conv, 'conv', member.id, body))
      return
    }

    // --- everything else: relay verbatim with a sequence number -----------
    broadcast(conv, seal(conv, frame.channel, member.id, frame.body))
  })

  ws.on('close', () => {
    if (member) {
      conv.leave(member.id)
      broadcastRoomState(conv)
    }
  })
})

/** Stamp an outbound body with sequence, origin, and time. */
function seal(
  conv: Conversation,
  channel: Envelope['channel'],
  origin: string,
  body: unknown,
): Envelope {
  return {
    convId: conv.id,
    seq: conv.nextSeq(),
    origin,
    channel,
    ts: Date.now(),
    body,
  }
}

function broadcast(conv: Conversation, e: Envelope): void {
  conv.record(e)
  const data = JSON.stringify(e)
  for (const m of conv.liveMembers()) m.send(data)
}

function broadcastRoomState(conv: Conversation): void {
  // Room state is ephemeral display data; it gets a seq for consistency but is
  // not retained in history (record() only keeps `conv`).
  broadcast(conv, seal(conv, 'control', 'server', conv.roomState()))
}

function emitTo(m: Member, conv: Conversation, channel: Envelope['channel'], origin: string, body: unknown): void {
  m.send(JSON.stringify(seal(conv, channel, origin, body)))
}

function sendError(ws: WebSocket, convId: string, code: string, message: string): void {
  ws.send(JSON.stringify({
    convId, seq: -1, origin: 'server', channel: 'control', ts: Date.now(),
    body: { kind: 'error', code, message },
  }))
}

http.listen(PORT, () => {
  console.log(`neander relay on :${PORT}`)
})
