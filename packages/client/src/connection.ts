import type { Envelope, Outbound, RoomState } from '@neander/shared'
import type { ConvStore } from './store.js'

export interface ConnectionOpts {
  url: string
  convId: string
  participantId: string
  label: string
  store: ConvStore
  onRoomState(s: RoomState): void
  onRoles(levels: Record<string, string>): void
  onStatus(s: 'connecting' | 'open' | 'closed'): void
  onError(code: string, message: string): void
}

/**
 * WebSocket to the relay. Clients never connect to each other — the server is
 * the only peer, which is what keeps membership and role state in one place.
 */
export class Connection {
  private ws: WebSocket | null = null
  private retry = 0

  constructor(private readonly o: ConnectionOpts) {}

  connect(): void {
    this.o.onStatus('connecting')
    const ws = new WebSocket(`${this.o.url}?conv=${encodeURIComponent(this.o.convId)}`)
    this.ws = ws

    ws.onopen = () => {
      this.retry = 0
      this.o.onStatus('open')
      // haveSeq drives replay: the server sends only what we're missing.
      this.send({
        convId: this.o.convId,
        channel: 'control',
        body: {
          kind: 'hello',
          participantId: this.o.participantId,
          label: this.o.label,
          isDaemon: false,
          haveSeq: this.o.store.headSeq,
        },
      })
      this.requestFileList()
    }

    ws.onmessage = (ev) => {
      const e = JSON.parse(ev.data as string) as Envelope
      const body = e.body as Record<string, unknown>

      if (e.channel === 'control') {
        switch (body?.kind) {
          case 'room_state':
            this.o.onRoomState(body as unknown as RoomState); return
          case 'welcome':
            // Replay arrives immediately after; once it has, anything still
            // pending locally never made it to the server.
            queueMicrotask(() => this.o.store.reconcileAfterReplay())
            return
          case 'roles':
            this.o.onRoles((body.levels as Record<string, string>) ?? {}); return
          case 'error':
            this.o.onError(body.code as string, body.message as string); return
          default: return
        }
      }
      if (e.channel === 'sandbox') {
        this.o.store.applySandbox(e)
        return
      }
      if (e.channel === 'files') {
        this.o.store.applyFiles(e)
        return
      }
      this.o.store.apply(e)
    }

    ws.onclose = () => {
      this.o.onStatus('closed')
      // Reconnect with backoff. On reconnect we replay from headSeq; partial
      // agent messages are discarded rather than half-rendered.
      const delay = Math.min(1000 * 2 ** this.retry++, 10_000)
      setTimeout(() => this.connect(), delay)
    }
  }

  send(frame: Outbound): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(frame))
    }
  }

  /** Resolve a turn parked on a staleness conflict. Sender only. */
  confirmTurn(localId: string, proceed: boolean): void {
    this.send({
      convId: this.o.convId, channel: 'conv',
      body: { kind: 'confirm_turn', localId, proceed },
    })
  }

  /** Master sets a participant's access level for this session. */
  setLevel(to: string, level: string): void {
    this.send({ convId: this.o.convId, channel: 'control', body: { kind: 'set_level', to, level } })
  }

  /** A slave asks the master to hand over. Never forces a move. */
  requestHandoff(): void {
    this.send({ convId: this.o.convId, channel: 'control', body: { kind: 'handoff_request' } })
  }

  /** The master starts the sequence toward a specific daemon. */
  beginHandoff(to: string): void {
    this.send({ convId: this.o.convId, channel: 'control', body: { kind: 'handoff_begin', to } })
  }

  /** Ask the master for the current change list. Sent on connect. */
  requestFileList(): void {
    this.send({ convId: this.o.convId, channel: 'files', body: { kind: 'file_list_request' } })
  }

  /** Ask the master to render a diff. Nothing is fetched to this disk. */
  requestDiff(path: string): void {
    this.o.store.requestDiff(path)
    this.send({
      convId: this.o.convId,
      channel: 'files',
      body: { kind: 'diff_request', path },
    })
  }

  sendUserMessage(localId: string, text: string): void {
    this.send({
      convId: this.o.convId,
      channel: 'conv',
      body: { kind: 'user_message', localId, text },
    })
  }
}
