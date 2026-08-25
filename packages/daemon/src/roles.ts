/**
 * Per-participant access level.
 *
 * ## Why this exists, and how it differs from the design
 *
 * Design §The directory rule says slave and master have *identical* access
 * inside the conversation directory, and explicitly rejects per-collaborator
 * policy: "There is no per-collaborator policy to author... Nothing to
 * misconfigure."
 *
 * This is a deliberate departure. The reasoning: the design's own §Irreducible
 * risk notes that sharing as master "grants the other participant the ability
 * to cause code execution on your machine", and Phases 2/3 showed concretely
 * that `run_command` is where that lands — it is the one tool whose effects the
 * daemon cannot inspect, and the reason the kernel sandbox was needed at all.
 *
 * ## The levels
 *
 * Cumulative, lowest to highest:
 *
 *   read     list_files, read_file. The default for a new participant.
 *   write    + write_file. Bounded by the directory rule and recoverable
 *            through git, so it is a smaller step than it looks.
 *   execute  + run_command. Arbitrary shell inside the worktree is a different
 *            kind of authority than editing a file in it.
 *
 * What this does NOT do: it is not a boundary against a *malicious*
 * participant. Someone with write can author a script and ask a participant
 * with execute to run it. It is a boundary against unconsidered access — the
 * same category as the design's escalation prompts, moved from per-path to
 * per-participant. The kernel sandbox remains the actual containment.
 *
 * Grants are session-scoped and die with the daemon, mirroring the design's
 * treatment of grants at handoff: "Those grants were decisions about *that*
 * machine and must not survive onto another."
 */

export type Level = 'read' | 'write' | 'execute'

export const LEVELS: Level[] = ['read', 'write', 'execute']

/** New participants start here. Deny-by-default for anything beyond reading. */
export const DEFAULT_LEVEL: Level = 'read'

const RANK: Record<Level, number> = { read: 0, write: 1, execute: 2 }

/** Which level each tool requires. */
export const TOOL_LEVEL: Record<string, Level> = {
  list_files: 'read',
  read_file: 'read',
  write_file: 'write',
  run_command: 'execute',
}

export class Roles {
  private levels = new Map<string, Level>()

  constructor(private masterId: string | null = null) {}

  /** The server owns the role registry; the daemon mirrors it for decisions. */
  setMaster(id: string | null): void {
    this.masterId = id
  }

  /**
   * The master always has execute: it is their machine and their worktree, and
   * they can run anything in a terminal regardless of what this says. Gating
   * them would be theatre.
   */
  levelOf(participantId: string): Level {
    if (participantId === this.masterId) return 'execute'
    return this.levels.get(participantId) ?? DEFAULT_LEVEL
  }

  allows(participantId: string, needed: Level): boolean {
    return RANK[this.levelOf(participantId)] >= RANK[needed]
  }

  /** Returns false for an unknown level rather than silently defaulting. */
  set(participantId: string, level: Level): boolean {
    if (!LEVELS.includes(level)) return false
    this.levels.set(participantId, level)
    return true
  }

  /** Cleared on handoff — a grant was a decision about this machine. */
  clear(): void {
    this.levels.clear()
  }

  /** Explicit assignments only; anyone absent is at DEFAULT_LEVEL. */
  list(): Record<string, Level> {
    return Object.fromEntries(this.levels)
  }
}

/** Shown to the agent, and to the participant, when a tool is refused. */
export function levelDenied(origin: string, tool: string, needed: Level, has: Level): string {
  return (
    `DENIED: "${tool}" requires the "${needed}" level, but participant ` +
    `"${origin}" has "${has}". The master can raise this for the session. ` +
    `Tools at or below "${has}" remain available.`
  )
}
