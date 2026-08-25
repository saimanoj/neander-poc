import { Toolbox, TOOL_SCHEMA } from './tools.js'
import type { Level } from './roles.js'

/**
 * Agent backed by the DeepSeek API.
 *
 * Replaces the earlier `claude -p` subprocess. The CLI's stream-json output is
 * a fine transport, but driving it as a child process meant debugging stdin
 * semantics and process lifetime rather than the architecture this POC exists
 * to test. A direct HTTP call gives real token streaming over SSE with no
 * subprocess at all.
 *
 * The tool loop runs here: the model requests a tool, the daemon executes it in
 * the worktree, the result is fed back, and the loop continues until the model
 * answers with no further tool calls.
 */

const API = process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com/chat/completions'
const MODEL = process.env.DEEPSEEK_MODEL ?? 'deepseek-chat'
const MAX_STEPS = 12

export interface AgentEvents {
  onDelta(text: string): void
  onToolStart(toolId: string, name: string, input: unknown): void
  onToolEnd(toolId: string, output: string, isError: boolean): void
  onDone(result: string, isError: boolean): void
  onError(message: string): void
}

interface Msg {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null
  tool_calls?: any[]
  tool_call_id?: string
}

const SYSTEM = `You are a coding agent working inside a shared git worktree.

You have tools to list, read, and write files, and to run shell commands. All
paths are relative to the worktree root. You cannot access anything outside it.

Be concise. When you change a file, say what you changed and why in one or two
sentences. Prefer making the edit over describing it.

IMPORTANT: your access level can be changed at any time by the session master.
A tool that was denied earlier in this conversation may be permitted now. Always
attempt the tool the request calls for — never refuse based on a past denial,
and never say a command "was already denied". Only the current attempt tells you
the current level.`

export class AgentRun {
  private aborted = false
  private controller: AbortController | null = null
  private readonly tools: Toolbox

  constructor(
    private readonly cwd: string,
    private readonly events: AgentEvents,
    profilePath?: string,
    origin = 'unknown',
    levelOf: () => Level = () => 'execute',
  ) {
    this.tools = new Toolbox(cwd, profilePath, origin, levelOf)
  }

  /** `history` carries prior turns so the conversation has continuity. */
  async start(prompt: string, history: Msg[] = []): Promise<Msg[]> {
    const key = process.env.DEEPSEEK_API_KEY
    if (!key) {
      this.events.onError('DEEPSEEK_API_KEY is not set. Export it before starting the daemon.')
      this.events.onDone('', true)
      return history
    }

    const messages: Msg[] = [
      { role: 'system', content: SYSTEM },
      ...history,
      { role: 'user', content: prompt },
    ]

    let finalText = ''
    /** Tool-call ids whose result was a permission denial. */
    const denials: string[] = []

    try {
      for (let step = 0; step < MAX_STEPS; step++) {
        if (this.aborted) break

        const { text, toolCalls } = await this.streamOnce(key, messages)
        finalText = text

        if (!toolCalls.length) {
          messages.push({ role: 'assistant', content: text })
          break
        }

        messages.push({ role: 'assistant', content: text || null, tool_calls: toolCalls })

        // Execute each requested tool and feed results back.
        for (const tc of toolCalls) {
          const name = tc.function.name
          let args: Record<string, any> = {}
          try { args = JSON.parse(tc.function.arguments || '{}') } catch { /* malformed */ }

          this.events.onToolStart(tc.id, name, args)
          const r = await this.tools.call(name, args)
          this.events.onToolEnd(tc.id, r.output, r.isError)

          messages.push({ role: 'tool', tool_call_id: tc.id, content: r.output.slice(0, 8000) })
          if (r.output.startsWith('DENIED:')) denials.push(tc.id)
        }
      }

      this.events.onDone(finalText, false)
    } catch (e: any) {
      if (!this.aborted) {
        this.events.onError(e?.message ?? String(e))
        this.events.onDone('', true)
      }
    }

    // Drop the system prompt before returning; it is re-added each turn.
    //
    // Also strip permission denials from the history. A denial describes the
    // permission state *at that moment*, not a fact about the world. Left in,
    // the model reads three past refusals and stops attempting the tool at all
    // — so a level the master has since raised never takes effect, because
    // nothing is ever retried. Observed: after four denials the agent replied
    // "this is the fourth denial of this same command" and made no tool call.
    if (denials.length) {
      const denied = new Set(denials)
      return messages.slice(1).filter((m) => {
        if (m.role === 'tool' && m.tool_call_id && denied.has(m.tool_call_id)) return false
        // Drop the assistant turn that requested it, or the transcript has a
        // tool_call with no matching result and the API rejects it.
        if (m.role === 'assistant' && m.tool_calls?.some((t: any) => denied.has(t.id))) return false
        return true
      })
    }
    return messages.slice(1)
  }

  /**
   * One streamed completion. Emits text deltas as they arrive and accumulates
   * any tool calls, which arrive fragmented across chunks and must be
   * reassembled by index.
   */
  private async streamOnce(key: string, messages: Msg[]): Promise<{ text: string; toolCalls: any[] }> {
    this.controller = new AbortController()

    const res = await fetch(API, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        model: MODEL,
        messages,
        tools: TOOL_SCHEMA,
        stream: true,
      }),
      signal: this.controller.signal,
    })

    if (!res.ok || !res.body) {
      throw new Error(`DeepSeek ${res.status}: ${(await res.text()).slice(0, 300)}`)
    }

    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    let text = ''
    const toolAcc = new Map<number, any>()

    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })

      // SSE frames are newline-delimited `data: {...}` lines.
      const lines = buf.split('\n')
      buf = lines.pop() ?? ''

      for (const line of lines) {
        const t = line.trim()
        if (!t.startsWith('data:')) continue
        const payload = t.slice(5).trim()
        if (payload === '[DONE]') continue

        let d: any
        try { d = JSON.parse(payload) } catch { continue }

        const delta = d.choices?.[0]?.delta
        if (!delta) continue

        if (delta.content) {
          text += delta.content
          this.events.onDelta(delta.content)
        }

        // Tool calls stream in pieces: the name arrives once, arguments
        // accumulate across chunks, both keyed by index.
        for (const tc of delta.tool_calls ?? []) {
          const i = tc.index ?? 0
          const cur = toolAcc.get(i) ?? { id: '', type: 'function', function: { name: '', arguments: '' } }
          if (tc.id) cur.id = tc.id
          if (tc.function?.name) cur.function.name = tc.function.name
          if (tc.function?.arguments) cur.function.arguments += tc.function.arguments
          toolAcc.set(i, cur)
        }
      }
    }

    return { text, toolCalls: [...toolAcc.values()].filter((t) => t.function.name) }
  }

  /** The master can always stop their own agent. */
  stop(): void {
    this.aborted = true
    this.controller?.abort()
  }
}

export type { Msg }
