import { execFile } from 'node:child_process'
import { readFile, writeFile, readdir, stat, mkdir } from 'node:fs/promises'
import { resolve, relative, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { wrapCommand } from './sandbox.js'
import { TOOL_LEVEL, levelDenied, type Level } from './roles.js'

const exec = promisify(execFile)

/**
 * Tools the agent can call, executed by the daemon inside the worktree.
 *
 * Every path is resolved against the worktree root and checked before use.
 * This is the *daemon-level* directory rule — and per design §Enforcement it
 * is explicitly NOT a security boundary: it inspects the calls the agent
 * chooses to make, and `run_command` is one call whose effects it never sees.
 * Phase 3's Seatbelt profile is what actually enforces the boundary. This
 * layer exists to give a clear error and a visible denial, not containment.
 */

export interface ToolResult {
  output: string
  isError: boolean
}

export const TOOL_SCHEMA = [
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List files in a directory within the worktree.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Directory relative to worktree root. Use "." for root.' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a file within the worktree.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path relative to worktree root.' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Write (create or overwrite) a file within the worktree.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path relative to worktree root.' },
          content: { type: 'string', description: 'Full file contents.' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: 'Run a shell command in the worktree root. Output is streamed to all participants.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command to run.' },
        },
        required: ['command'],
      },
    },
  },
] as const

export class Toolbox {
  /**
   * @param profilePath Seatbelt profile for run_command. When absent, commands
   *   run unconfined — the daemon logs that at startup rather than hiding it.
   */
  constructor(
    private readonly worktree: string,
    private readonly profilePath?: string,
    /**
     * Origin of the turn these tools are running for, and whether that
     * participant may execute. Design §Permissions: "origin travels with the
     * turn through the queue and into every tool call, so the daemon can
     * always answer 'on whose behalf is this?'"
     */
    private readonly origin: string = 'unknown',
    /** Current level of the participant this turn is running for. */
    private readonly levelOf: () => Level = () => 'execute',
  ) {}

  /**
   * Resolve a path and refuse anything that escapes the worktree.
   * Returns null when the path is outside — the caller surfaces the denial.
   */
  private safe(p: string): string | null {
    const abs = isAbsolute(p) ? resolve(p) : resolve(join(this.worktree, p))
    const rel = relative(this.worktree, abs)
    if (rel.startsWith('..') || isAbsolute(rel)) return null
    return abs
  }

  async call(name: string, args: Record<string, any>): Promise<ToolResult> {
    // Level check first, before any argument is touched. The agent sees the
    // refusal as a tool result and can explain or route around it, rather than
    // the turn dying.
    const needed = TOOL_LEVEL[name]
    if (needed) {
      const has = this.levelOf()
      const rank = { read: 0, write: 1, execute: 2 }
      if (rank[has] < rank[needed]) {
        return { output: levelDenied(this.origin, name, needed, has), isError: true }
      }
    }

    try {
      switch (name) {
        case 'list_files': return await this.listFiles(args.path ?? '.')
        case 'read_file': return await this.readFile(args.path)
        case 'write_file': return await this.writeFile(args.path, args.content)
        case 'run_command': return await this.runCommand(args.command)
        default: return { output: `unknown tool: ${name}`, isError: true }
      }
    } catch (e: any) {
      return { output: e?.message ?? String(e), isError: true }
    }
  }

  private denied(p: string): ToolResult {
    return {
      output: `DENIED: "${p}" is outside the conversation directory. Slave-originated turns have no access outside it.`,
      isError: true,
    }
  }

  private async listFiles(p: string): Promise<ToolResult> {
    const abs = this.safe(p)
    if (!abs) return this.denied(p)
    const entries = await readdir(abs, { withFileTypes: true })
    const lines = await Promise.all(entries
      .filter((e) => e.name !== '.git' && e.name !== 'node_modules')
      .map(async (e) => {
        if (e.isDirectory()) return `${e.name}/`
        const s = await stat(join(abs, e.name))
        return `${e.name}  (${s.size}b)`
      }))
    return { output: lines.join('\n') || '(empty)', isError: false }
  }

  private async readFile(p: string): Promise<ToolResult> {
    const abs = this.safe(p)
    if (!abs) return this.denied(p)
    const content = await readFile(abs, 'utf8')
    return { output: content, isError: false }
  }

  private async writeFile(p: string, content: string): Promise<ToolResult> {
    const abs = this.safe(p)
    if (!abs) return this.denied(p)
    await writeFile(abs, content, 'utf8')
    return { output: `wrote ${content.length} bytes to ${p}`, isError: false }
  }

  private async runCommand(command: string): Promise<ToolResult> {
    // TMPDIR must exist before anything tries to use it.
    const tmp = join(this.worktree, '.tmp')
    await mkdir(tmp, { recursive: true }).catch(() => {})

    // The daemon cannot see what a shell does with paths — it has one opaque
    // string. The kernel sandbox is what constrains this, not any check here.
    const [bin, args] = this.profilePath
      ? wrapCommand(this.worktree, this.profilePath, '/bin/sh', ['-c', command])
      : ['/bin/sh', ['-c', command]] as [string, string[]]

    try {
      const { stdout, stderr } = await exec(bin, args, {
        cwd: this.worktree,
        timeout: 60_000,
        maxBuffer: 4 * 1024 * 1024,
        // Point temp files inside the worktree. The sandbox profile does not
        // allow writes to the system temp root, so a toolchain that needs
        // scratch space gets it here rather than through a hole in the profile.
        env: { ...process.env, TMPDIR: tmp },
      })
      return { output: (stdout + stderr).trim() || '(no output)', isError: false }
    } catch (e: any) {
      const out = ((e.stdout ?? '') + (e.stderr ?? '')).trim()
      return { output: out || e.message, isError: true }
    }
  }
}
