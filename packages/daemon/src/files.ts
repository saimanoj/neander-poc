import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const exec = promisify(execFile)

/**
 * Watches the master's worktree and produces the file-view events slaves
 * render. Design §Core model: "a slave watching file changes is viewing the
 * master's filesystem remotely — contents and diffs render in the slave's
 * client, never onto the slave's disk."
 *
 * Polls `git status --porcelain` rather than watching inodes. git is already
 * the authority on what changed, respects .gitignore for free, and the design
 * needs change *notification*, not filesystem event fidelity. A missed
 * intermediate state is fine — the next poll reconciles.
 */

export type ChangeType = 'modified' | 'added' | 'deleted' | 'untracked' | 'renamed'

export interface FileChange {
  path: string
  change: ChangeType
  /** Staged and worktree status letters from git, for display. */
  code: string
}

function classify(code: string): ChangeType {
  // Porcelain v1: two status letters, index then worktree.
  if (code === '??') return 'untracked'
  if (code.includes('D')) return 'deleted'
  if (code.includes('R')) return 'renamed'
  if (code.includes('A')) return 'added'
  return 'modified'
}

export class FileWatcher {
  private last = new Map<string, string>()
  private timer: NodeJS.Timeout | null = null

  constructor(
    private readonly worktree: string,
    private readonly onChange: (changes: FileChange[]) => void,
    private readonly intervalMs = 1500,
  ) {}

  async snapshot(): Promise<FileChange[]> {
    try {
      const { stdout } = await exec('git', ['status', '--porcelain=v1'], {
        cwd: this.worktree,
        maxBuffer: 2 * 1024 * 1024,
      })
      return stdout
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const code = line.slice(0, 2)
          // Renames read "R  old -> new"; the new path is what matters.
          const rest = line.slice(3)
          const path = rest.includes(' -> ') ? rest.split(' -> ')[1]! : rest
          return { path, code, change: classify(code) }
        })
        // The agent's own scratch dir is noise, not a change worth showing.
        .filter((c) => !c.path.startsWith('.tmp/'))
    } catch {
      return []
    }
  }

  start(): void {
    const tick = async () => {
      const changes = await this.snapshot()
      const next = new Map(changes.map((c) => [c.path, c.code]))

      // Emit only when the set actually differs, so idle conversations stay
      // quiet rather than republishing the same list every interval.
      let differs = next.size !== this.last.size
      if (!differs) {
        for (const [p, code] of next) {
          if (this.last.get(p) !== code) { differs = true; break }
        }
      }
      if (differs) {
        this.last = next
        this.onChange(changes)
      }
    }
    void tick()
    this.timer = setInterval(tick, this.intervalMs)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /**
   * Content fingerprint of the worktree: path -> blob hash.
   *
   * Deliberately NOT the dirty-file list. A file edited twice stays " M" the
   * whole time, so comparing status letters cannot see the content move — the
   * exact case this exists to detect. `git status` gives change *categories*;
   * hash-object gives change *identity*.
   */
  async fingerprint(): Promise<Record<string, string>> {
    const out: Record<string, string> = {}
    try {
      const changes = await this.snapshot()
      if (!changes.length) return out

      // git status reports an untracked directory as "src/" — a single entry
      // standing for everything inside. hash-object cannot hash a directory
      // and fails the WHOLE batch if one is passed, which silently produced an
      // empty fingerprint and made every staleness check pass. Expand them.
      const paths: string[] = []
      for (const c of changes) {
        if (c.change === 'deleted') continue
        if (c.path.endsWith('/')) {
          const { stdout } = await exec(
            'git', ['ls-files', '--others', '--exclude-standard', '--', c.path],
            { cwd: this.worktree, maxBuffer: 8 * 1024 * 1024 },
          ).catch(() => ({ stdout: '' }))
          paths.push(...stdout.split('\n').filter(Boolean))
        } else {
          paths.push(c.path)
        }
      }
      if (!paths.length) return out

      const { stdout } = await exec('git', ['hash-object', '--', ...paths], {
        cwd: this.worktree, maxBuffer: 8 * 1024 * 1024,
      })
      const hashes = stdout.trim().split('\n')
      paths.forEach((p, i) => { if (hashes[i]) out[p] = hashes[i]! })
    } catch { /* best effort — a missing fingerprint just means no check */ }
    return out
  }

  /**
   * Unified diff for one path, rendered on the master and sent as text.
   * Untracked files have no HEAD version, so they diff against /dev/null.
   */
  async diff(path: string): Promise<string> {
    // Refuse anything that escapes the worktree. The kernel sandbox covers
    // run_command; this is a plain argument check on a daemon-side git call.
    if (path.startsWith('/') || path.includes('..')) {
      return `DENIED: "${path}" is outside the conversation directory.`
    }

    try {
      const { stdout } = await exec('git', ['diff', 'HEAD', '--', path], {
        cwd: this.worktree,
        maxBuffer: 2 * 1024 * 1024,
      })
      if (stdout.trim()) return stdout

      // Empty means untracked (git diff HEAD ignores it) — diff against nothing.
      const { stdout: untracked } = await exec(
        'git',
        ['diff', '--no-index', '--', '/dev/null', path],
        { cwd: this.worktree, maxBuffer: 2 * 1024 * 1024 },
      ).catch((e: any) => ({ stdout: e.stdout ?? '' }))

      return untracked || '(no changes)'
    } catch (e: any) {
      return e.stdout || e.message || 'diff failed'
    }
  }
}
