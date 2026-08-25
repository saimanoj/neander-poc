import type { Staleness } from './queue.js'

/**
 * Pre-turn conflict check.
 *
 * The problem this addresses: two participants share one serialized agent, so
 * alice's turn can land while bob's message is still queued. By the time bob's
 * turn runs, the tree it was composed against has moved. Design §Turn queueing
 * names this and says there is no clean fix within single-master — so the goal
 * here is not to prevent it but to make it visible before work happens.
 *
 * ## What this can and cannot do
 *
 * It CAN tell that bob wrote "add validation to the login form" while alice
 * just rewrote that same file, and surface the collision.
 *
 * It CANNOT know whether that is a conflict or a continuation. Bob may have
 * seen alice's change and be building on it. Only bob knows, which is why a
 * detected conflict pauses and asks *the sender* rather than being resolved
 * automatically.
 *
 * ## Cost control
 *
 * The model is only consulted when files actually overlapped. A turn that runs
 * against an unchanged tree costs nothing extra. That keeps the common case
 * free and reserves the API call for the case that might matter.
 */

const API = process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com/chat/completions'
const MODEL = process.env.DEEPSEEK_MODEL ?? 'deepseek-chat'

export interface Verdict {
  conflict: boolean
  /** One sentence, shown to the sender. */
  reason: string
}

const SYSTEM = `You judge whether a queued instruction is still safe to run.

You are given: an instruction a person wrote earlier, and a summary of what
changed in the codebase since they wrote it.

Answer with JSON only: {"conflict": boolean, "reason": "one sentence"}

Set conflict=true ONLY if running the instruction now would likely undo,
duplicate, or contradict the recent change. Set conflict=false if the
instruction is unrelated to what changed, or plainly builds on it.

Bias toward false. A false alarm interrupts a person for nothing; the person
can always see the diff themselves. Be specific in the reason — name the file
or the behaviour, not "there may be a conflict".`

/**
 * Returns null when no check was needed (nothing changed underneath), so the
 * caller can distinguish "checked and clear" from "did not need checking".
 */
export async function preflight(
  instruction: string,
  stale: Staleness,
  recentWork: string,
): Promise<Verdict | null> {
  // Nothing moved underneath — no conflict is possible.
  if (stale.changedFiles.length === 0) return null

  const key = process.env.DEEPSEEK_API_KEY
  if (!key) {
    // Without a model we can still report the mechanical fact. Not a conflict
    // claim — just the observation, so the sender is not silently ignored.
    return {
      conflict: false,
      reason: `${stale.changedFiles.join(', ')} changed since this was written (no model available to judge).`,
    }
  }

  const user = [
    `Queued instruction:\n"${instruction}"`,
    ``,
    `Since it was written, ${stale.turnsAhead} turn(s) ran and these files changed:`,
    stale.changedFiles.map((f) => `  - ${f}`).join('\n'),
    ``,
    `What those turns did:\n${recentWork.slice(0, 2000) || '(no summary available)'}`,
  ].join('\n')

  try {
    const res = await fetch(API, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: MODEL,
        messages: [
          { role: 'system', content: SYSTEM },
          { role: 'user', content: user },
        ],
        // Judgement only — no tools, and short.
        max_tokens: 200,
        temperature: 0,
      }),
    })
    if (!res.ok) throw new Error(`preflight ${res.status}`)

    const data = await res.json() as any
    const text: string = data.choices?.[0]?.message?.content ?? ''
    const m = /\{[\s\S]*\}/.exec(text)
    if (!m) throw new Error('no JSON in preflight response')

    const parsed = JSON.parse(m[0])
    return {
      conflict: Boolean(parsed.conflict),
      reason: String(parsed.reason ?? '').slice(0, 300),
    }
  } catch (e: any) {
    // A failed check must never block a turn. Report the mechanical fact and
    // let it proceed — failing closed here would let an API blip freeze the
    // conversation, which is worse than a missed warning.
    return {
      conflict: false,
      reason: `${stale.changedFiles.join(', ')} changed since this was written (check failed: ${e?.message ?? e}).`,
    }
  }
}
