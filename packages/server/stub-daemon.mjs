/**
 * Stub daemon for Phase 1.
 *
 * Attaches to a conversation as `isDaemon: true` so the server will accept
 * user messages. It does NOT run an agent — that is Phase 2. Its only job is
 * to make the accepted path reachable in the UI.
 *
 * Usage: node stub-daemon.mjs [convId]
 */
import WebSocket from 'ws'

const conv = process.argv[2] ?? process.env.CONV ?? 'demo'

/**
 * Retry until the relay is up. Under `pnpm dev` all three processes start at
 * once, so the daemon will lose the race — reconnecting is more reliable than
 * guessing a startup delay.
 */
function connect() {
  const ws = new WebSocket('ws://localhost:8787?conv=' + conv)

  ws.on('open', () => {
    ws.send(JSON.stringify({
      convId: conv,
      channel: 'control',
      body: {
        kind: 'hello',
        participantId: 'daemon',
        label: 'daemon',
        isDaemon: true,
        haveSeq: 0,
      },
    }))
    console.log(`[daemon] attached to "${conv}" — messages will be accepted`)
    console.log('[daemon] stub: no agent yet (Phase 2)')
  })

  ws.on('message', (raw) => {
    const e = JSON.parse(String(raw))
    if (e.channel === 'conv' && e.body?.kind === 'user_message') {
      console.log(`  <- seq=${e.seq} ${e.origin}: "${e.body.text}"`)
    }
  })

  ws.on('error', () => { /* handled by close */ })

  ws.on('close', () => {
    setTimeout(connect, 500)
  })
}

connect()
