import { realpathSync } from 'node:fs'
import { platform } from 'node:process'

/**
 * macOS Seatbelt confinement for agent-spawned processes.
 *
 * Design ref: §Permissions and sandboxing — "Enforcement is at the OS level."
 * This closes the escape demonstrated in Phase 2, where `run_command` walked
 * straight past the daemon's path check because the daemon only ever sees an
 * opaque command string.
 *
 * ## What this profile guarantees, and what it does not
 *
 * **Writes are confined to the worktree.** Verified: a write outside fails with
 * "Operation not permitted" regardless of what the shell does.
 *
 * **Reads are NOT confined.** The profile allows `file-read*` globally.
 *
 * This is a deliberate, load-bearing compromise, not an oversight. Every
 * attempt to scope reads — even generous allowlists covering /usr/lib,
 * /System/Library, and the dyld cache — killed process startup with SIGABRT
 * (exit 134). A process needs to read more of the system than can be
 * practically enumerated, so a read-scoped profile that still runs real
 * toolchains was not reachable.
 *
 * The consequence, stated plainly: a slave-originated turn can read any file
 * the master's user can read and stream it back through the transcript. The
 * design's directory rule says reads outside should be denied precisely to
 * prevent that. This POC does not deliver that half of the rule.
 *
 * Closing it needs the broker (design §Crossing the boundary): the agent runs
 * with no filesystem read access at all and asks the broker for each path.
 * That is real work and is exactly the design's open question 2.
 */

/** Seatbelt matches real paths; /tmp and /var are symlinks on macOS. */
function realPath(p: string): string {
  try { return realpathSync(p) } catch { return p }
}

/**
 * Build a profile scoped to one worktree.
 *
 * Note the explicit write-operation list. Plain `file-write*` is not enough to
 * create a file — `file-write-create` and friends must be named, or writes
 * inside the worktree fail too.
 */
export function buildProfile(worktree: string): string {
  const root = realPath(worktree)
  return `(version 1)
(deny default)

; Processes must be able to spawn and signal each other, or nothing runs.
(allow process*)
(allow sysctl-read mach-lookup signal ipc-posix-shm)

; Reads are open. See the note in sandbox.ts: scoping these breaks startup.
(allow file-read*)

; Writes are confined to the worktree. This is the enforced boundary.
(allow file-write* file-write-create file-write-data file-write-flags
       file-write-mode file-write-owner file-write-setugid
       file-write-times file-write-unlink
       (subpath "${root}"))

; Device writes real toolchains assume. Deliberately literals, not a subpath.
;
; An earlier version allowed (subpath "/private/var/folders") as "scratch
; space". That is the per-user temp root — broad enough that a write there is
; not meaningfully confined, and it is exactly the "system-paths exception
; list" the design rejects, where the exception quietly becomes the real
; boundary. It was caught only because a test using mkdtemp() landed inside it
; and the boundary silently did not hold.
;
; If a toolchain genuinely needs a temp directory, the right answer is a
; worktree-local one (TMPDIR pointed inside the worktree), not a hole here.
(allow file-write-data
       (literal "/dev/null") (literal "/dev/dtracehelper")
       (literal "/dev/tty") (literal "/dev/stdout") (literal "/dev/stderr"))

; The agent calls an HTTP API; without this every turn fails.
(allow network*)
`
}

export interface SandboxInfo {
  available: boolean
  reason?: string
}

/**
 * Whether real kernel enforcement is available here.
 *
 * Design open question 1 asks what happens on platforms without it. This POC
 * answers: the daemon still runs, but says so loudly rather than implying a
 * guarantee it cannot make.
 */
export function sandboxAvailable(): SandboxInfo {
  if (platform !== 'darwin') {
    return { available: false, reason: `no Seatbelt on ${platform}; writes are NOT confined` }
  }
  return { available: true }
}

/**
 * Wrap a command so it runs confined. Returns the original command unchanged
 * when confinement is unavailable — the caller is responsible for surfacing
 * that, not silently pretending.
 */
export function wrapCommand(
  worktree: string,
  profilePath: string,
  cmd: string,
  args: string[],
): [string, string[]] {
  if (!sandboxAvailable().available) return [cmd, args]
  return ['/usr/bin/sandbox-exec', ['-f', profilePath, cmd, ...args]]
}
