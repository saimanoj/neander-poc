import { execFile } from 'node:child_process'
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)

/**
 * Handoff: moving the master role, and the working state with it.
 *
 * Ported from the shell scripts in poc-workspaces/, which proved the mechanism
 * end to end (see README §Handoff). Three findings from that work are baked in
 * here and are easy to lose if this is ever rewritten:
 *
 *  1. The receiver must advertise its refs FIRST, or the sender cannot compute
 *     a delta and has to bundle full history. Handoff is not a one-way push.
 *  2. `git bundle verify` does NOT detect truncation — it only checks that the
 *     refs are self-consistent. The byte-count manifest is what catches a
 *     short transfer.
 *  3. The receiving worktree must be clean, checked before anything else, so
 *     every failure lands on the safe side of the role flip.
 */

export interface Manifest {
  stash: string
  head: string
  branch: string
  untrackedCount: number
  bundleBytes: number
  tarBytes: number
}

export interface Snapshot {
  manifest: Manifest
  /** base64 — POC scale. A real implementation would chunk these. */
  bundle: string
  tar: string
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await exec('git', args, { cwd, maxBuffer: 64 * 1024 * 1024 })
  return stdout.trim()
}

/** What this machine already has, so the sender can bundle only the delta. */
export async function advertiseRefs(worktree: string): Promise<string[]> {
  const out = await git(worktree, ['rev-parse', '--all'])
  return out.split('\n').filter(Boolean)
}

/**
 * Steps 2–3: teardown happens in the caller (stop the agent), then snapshot.
 * Produces everything the receiver needs, and leaves this machine's state
 * completely intact — nothing is deleted until the flip is acknowledged.
 */
export async function createSnapshot(worktree: string, receiverHas: string[]): Promise<Snapshot> {
  // A stash commit holds dirty tracked state without touching any branch or
  // the working tree. This is why no auto-commit is needed.
  let stash = await git(worktree, ['stash', 'create']).catch(() => '')
  if (!stash) {
    // Nothing dirty — snapshot HEAD so unpushed commits still travel.
    stash = await git(worktree, ['rev-parse', 'HEAD'])
  }

  const head = await git(worktree, ['rev-parse', 'HEAD'])
  const branch = await git(worktree, ['rev-parse', '--abbrev-ref', 'HEAD'])

  // The stash commit is on no ref, so bundle would garbage-collect it away.
  // Anchor it so it is reachable and named on the far side.
  await git(worktree, ['update-ref', 'refs/handoff/state', stash])

  const dir = await mkdtemp(join(tmpdir(), 'neander-handoff-'))
  const bundlePath = join(dir, 'state.bundle')
  const tarPath = join(dir, 'untracked.tar.gz')

  // Delta only, against what the receiver advertised.
  const notArgs = receiverHas.flatMap((sha) => ['--not', sha])
  await exec('git', ['bundle', 'create', bundlePath, 'refs/handoff/state', ...notArgs],
    { cwd: worktree, maxBuffer: 64 * 1024 * 1024 })

  // Untracked files travel: agent-created files are untracked, and an agent
  // creating files is the most common thing it does. --exclude-standard means
  // .gitignore is respected, so .env and node_modules do NOT travel.
  const untracked = (await git(worktree, ['ls-files', '--others', '--exclude-standard']))
    .split('\n').filter(Boolean)

  if (untracked.length) {
    const listFile = join(dir, 'list.txt')
    await writeFile(listFile, untracked.join('\n') + '\n')
    await exec('tar', ['-czf', tarPath, '-T', listFile], { cwd: worktree })
  } else {
    await exec('tar', ['-czf', tarPath, '-T', '/dev/null'], { cwd: worktree })
  }

  const bundle = await readFile(bundlePath)
  const tar = await readFile(tarPath)
  await rm(dir, { recursive: true, force: true })

  return {
    manifest: {
      stash, head, branch,
      untrackedCount: untracked.length,
      bundleBytes: bundle.length,
      tarBytes: tar.length,
    },
    bundle: bundle.toString('base64'),
    tar: tar.toString('base64'),
  }
}

export interface ApplyResult {
  ok: boolean
  /** Present on failure. The role must NOT flip when ok is false. */
  error?: string
}

/**
 * Steps 4 and 6: verify everything, then materialize.
 *
 * Returns ok:false rather than throwing, because the caller's decision is
 * binary: flip the role, or leave it with the outgoing master. Every check
 * here runs BEFORE anything is written to the worktree.
 */
export async function applySnapshot(worktree: string, snap: Snapshot): Promise<ApplyResult> {
  const { manifest: m } = snap

  // 4a. Precondition: a dirty target can conflict mid-apply, leaving the
  // receiver half-populated with the role not yet moved.
  const status = await git(worktree, ['status', '--porcelain']).catch(() => 'ERR')
  if (status === 'ERR') return { ok: false, error: 'target is not a git repository' }
  if (status) return { ok: false, error: `target worktree is dirty:\n${status}` }

  const dir = await mkdtemp(join(tmpdir(), 'neander-recv-'))
  const bundlePath = join(dir, 'state.bundle')
  const tarPath = join(dir, 'untracked.tar.gz')

  try {
    const bundle = Buffer.from(snap.bundle, 'base64')
    const tar = Buffer.from(snap.tar, 'base64')

    // 4c. Byte counts. `git bundle verify` passes on a TRUNCATED bundle — it
    // only checks ref self-consistency — so this is the check that actually
    // catches a short transfer. Verified against a bundle cut to 400/947 bytes.
    if (bundle.length !== m.bundleBytes || tar.length !== m.tarBytes) {
      return {
        ok: false,
        error: `byte count mismatch (truncated transfer): ` +
          `bundle ${bundle.length}/${m.bundleBytes}, tar ${tar.length}/${m.tarBytes}`,
      }
    }

    await writeFile(bundlePath, bundle)
    await writeFile(tarPath, tar)

    // 4b. Structural check.
    await exec('git', ['bundle', 'verify', bundlePath], { cwd: worktree })
      .catch(() => { throw new Error('bundle did not verify') })

    // 6a. Fetch objects.
    await git(worktree, ['fetch', bundlePath, 'refs/handoff/*:refs/handoff/*'])
    await git(worktree, ['cat-file', '-e', m.stash])
      .catch(() => { throw new Error(`stash object ${m.stash} missing after fetch`) })

    // 6b. Move to the sender's HEAD — unpushed commits arrive in the bundle and
    // must be checked out before the stash (whose parent is that HEAD) applies.
    await git(worktree, ['checkout', '-q', m.head])
    await git(worktree, ['branch', '-q', '-f', m.branch, m.head]).catch(() => {})
    await git(worktree, ['checkout', '-q', m.branch])

    // 6c. Dirty tracked state.
    await git(worktree, ['stash', 'apply', '-q', m.stash])
      .catch(() => { throw new Error('stash did not apply cleanly') })

    // 6d. Untracked files.
    if (m.untrackedCount > 0) {
      await exec('tar', ['-xzf', tarPath, '-C', worktree], { cwd: worktree })
    }

    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message ?? String(e) }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** Released only after the flip is acknowledged — it is the recovery path. */
export async function releaseSnapshot(worktree: string): Promise<void> {
  await git(worktree, ['update-ref', '-d', 'refs/handoff/state']).catch(() => {})
}
